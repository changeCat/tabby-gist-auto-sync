'use strict'
const crypto = require('crypto')
const { promisify, isDeepStrictEqual } = require('util')
const { gzipSync, gunzipSync } = require('zlib')
const yaml = require('js-yaml')
const derive = promisify(crypto.scrypt)
const pluginVersion = require('../package.json').version
const scryptParams = Object.freeze({ N: 16384, r: 8, p: 1 })
const localKeys = ['configSync', 'encrypted', 'vault']
const maxPlain = 32 * 1024 * 1024
const maxFile = 8 * 1024 * 1024

function configObject(value) {
    if (!value || Array.isArray(value) || !Number.isInteger(value.version)) {
        throw new Error('配置缺少有效的 Tabby 版本。')
    }
    return value
}
// Some manually imported SSH profiles have inline passwords instead of
// entries in Tabby's password store. Keep those local, including on restore.
function sshOptions(data) {
    const result = []
    const add = (scope, options) => {
        if (!options) return
        const { host, port, user } = options
        result.push([JSON.stringify([...scope, host, port, user]), options])
    }
    add(['global'], data.profileDefaults?.ssh?.options)
    for (const group of Array.isArray(data.groups) ? data.groups : []) {
        if (group) add(['group', group.id], group.defaults?.ssh?.options)
    }
    for (const profile of Array.isArray(data.profiles) ? data.profiles : []) {
        if (profile?.type === 'ssh') add(['profile', profile.id, profile.group], profile.options)
    }
    return result
}
function syncConfig(config) {
    const data = structuredClone(configObject(config))
    for (const key of localKeys) delete data[key]
    for (const [, options] of sshOptions(data)) {
        if (typeof options.password === 'string') delete options.password
    }
    return data
}
function portable(raw) {
    return syncConfig(yaml.load(raw))
}
function applyToLocal(data, raw) {
    const current = configObject(yaml.load(raw))
    if (data.version > current.version) throw new Error('请先将本机 Tabby 升级到与来源设备兼容的版本。')
    const merged = syncConfig(data)
    const passwords = new Map(sshOptions(current))
    for (const [key, options] of sshOptions(merged)) {
        const password = passwords.get(key)?.password
        if (typeof password === 'string') options.password = password
    }
    for (const key of localKeys) {
        if (Object.hasOwn(current, key)) merged[key] = current[key]
    }
    return yaml.dump(merged)
}

// Settings for which Tabby's built-in settings pages request an application restart.
function requiresRestart(before, after, defaults, platform = process.platform) {
    const paths = ['language', 'enableAnalytics', 'pluginBlacklist', 'appearance.frame',
        'terminal.focusFollowsMouse', 'terminal.sixel', 'hacks.disableGPU']
    if (platform === 'linux') paths.push('appearance.opacity')
    else paths.push('hideTray')
    if (platform === 'win32') paths.push('hacks.disableVibrancyWhileDragging')
    if (platform === 'darwin' && defaults.hacks?.disableTouchBar !== undefined) paths.push('hacks.disableTouchBar')

    return paths.some(path => {
        const keys = path.split('.')
        const read = config => keys.reduce((value, key) => value?.[key], config)
        const effective = config => {
            const raw = read(config)
            const value = raw === undefined ? read(defaults) : raw
            // Only membership changes which plugins Tabby loads.
            return path === 'pluginBlacklist' && Array.isArray(value) ? new Set(value) : value
        }
        return !isDeepStrictEqual(effective(before), effective(after))
    })
}
function stableJSON(data) {
    return JSON.stringify(data, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
}
function hash(data) {
    return crypto.createHash('sha256').update(stableJSON(data)).digest('hex')
}
function limit(value) {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('历史数量须为 0 到 100 的整数。')
    return value
}
function snapshot(data, device, version = 1, operation = '上传') {
    return { id: crypto.randomUUID(), version, operation, deviceId: device.id, deviceName: device.name,
        time: new Date().toISOString(), data }
}
function advance(archive, data, device, operation = '上传') {
    const version = archive.entries.length ? archive.entries[0].version + 1 : 1
    return { ...archive, entries: [snapshot(data, device, version, operation), ...archive.entries.slice(0, archive.keep)] }
}
function validate(a) {
    if (a?.sshPasswords !== undefined && (!a.sshPasswords || typeof a.sshPasswords !== 'object' ||
        Array.isArray(a.sshPasswords) || Object.values(a.sshPasswords).some(v => typeof v !== 'string'))) {
        throw new Error('无法识别 SSH 密码存档。')
    }
    if (a?.format !== 1 || !Array.isArray(a.entries) || !a.entries.length ||
        a.entries.length > limit(a.keep) + 1 || a.entries.some(e =>
            !e || typeof e.id !== 'string' || !Number.isSafeInteger(e.version) || e.version < 1 ||
            typeof e.operation !== 'string' || !Number.isFinite(Date.parse(e.time)) || !configObject(e.data))) {
        throw new Error('无法识别同步存档。')
    }
    return a
}
async function seal(archive, password, device) {
    const plain = Buffer.from(JSON.stringify(validate(archive)))
    if (plain.length > maxPlain) throw new Error('配置和历史超过 32 MiB，请减少历史数量。')
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12)
    const meta = { version: 1, appVersion: pluginVersion, deviceId: device.id, deviceName: device.name,
        updatedAt: new Date().toISOString(), algorithm: 'AES-256-GCM', kdf: 'scrypt', kdfParams: scryptParams,
        salt: salt.toString('base64'), iv: iv.toString('base64') }
    const cipher = crypto.createCipheriv('aes-256-gcm', await derive(password, salt, 32, scryptParams), iv)
    cipher.setAAD(Buffer.from(stableJSON(meta)))
    const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()])
    const file = JSON.stringify({ meta, tag: cipher.getAuthTag().toString('base64'), payload: body.toString('base64') }, null, 2)
    if (Buffer.byteLength(file) > maxFile) throw new Error('加密存档超过 8 MiB，请减少历史数量。')
    return file
}
async function unseal(file, password) {
    if (typeof file !== 'string' || Buffer.byteLength(file) > maxFile) throw new Error('Gist 存档格式或大小异常。')
    try {
        const { meta, tag, payload } = JSON.parse(file)
        if (meta.version !== 1 || meta.algorithm !== 'AES-256-GCM' || meta.kdf !== 'scrypt' ||
            stableJSON(meta.kdfParams) !== stableJSON(scryptParams)) throw new Error('不支持的加密参数')
        const salt = Buffer.from(meta.salt, 'base64'), iv = Buffer.from(meta.iv, 'base64')
        const authTag = Buffer.from(tag, 'base64')
        if (salt.length !== 16 || iv.length !== 12 || authTag.length !== 16) throw new Error('加密参数长度错误')
        const key = await derive(password, salt, 32, scryptParams)
        const cipher = crypto.createDecipheriv('aes-256-gcm', key, iv)
        cipher.setAAD(Buffer.from(stableJSON(meta)))
        cipher.setAuthTag(authTag)
        const compressed = Buffer.concat([cipher.update(Buffer.from(payload, 'base64')), cipher.final()])
        return validate(JSON.parse(gunzipSync(compressed, { maxOutputLength: maxPlain })))
    } catch { throw new Error('无法解密或读取存档，请核对同步口令。') }
}
function direction(base, local, cloud) {
    if (local === cloud) return 'equal'
    if (!base) return 'conflict'
    if (base.cloud === cloud) return base.local === local ? 'equal' : 'push'
    return base.local === local ? 'pull' : 'conflict'
}
module.exports = { portable, syncConfig, applyToLocal, requiresRestart, hash, limit, snapshot, advance, seal, unseal, direction, maxFile }
