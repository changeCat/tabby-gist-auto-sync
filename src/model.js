'use strict'
const crypto = require('crypto')
const { promisify } = require('util')
const { gzipSync, gunzipSync } = require('zlib')
const yaml = require('js-yaml')
const derive = promisify(crypto.scrypt)
const localKeys = ['configSync', 'encrypted', 'vault']
const maxPlain = 32 * 1024 * 1024
const maxFile = 8 * 1024 * 1024

function configObject(value) {
    if (!value || Array.isArray(value) || !Number.isInteger(value.version)) {
        throw new Error('配置缺少有效的 Tabby 版本。')
    }
    return value
}
function portable(raw) {
    const data = configObject(yaml.load(raw))
    for (const key of localKeys) delete data[key]
    return data
}
function applyToLocal(data, raw) {
    const current = configObject(yaml.load(raw))
    if (data.version > current.version) throw new Error('请先将本机 Tabby 升级到与来源设备兼容的版本。')
    const merged = { ...configObject(data) }
    for (const key of localKeys) {
        delete merged[key]
        if (Object.hasOwn(current, key)) merged[key] = current[key]
    }
    return yaml.dump(merged)
}
function hash(data) {
    const stable = JSON.stringify(data, (_, v) => v && typeof v === 'object' && !Array.isArray(v)
        ? Object.fromEntries(Object.keys(v).sort().map(k => [k, v[k]])) : v)
    return crypto.createHash('sha256').update(stable).digest('hex')
}
function limit(value) {
    if (!Number.isInteger(value) || value < 0 || value > 100) throw new Error('历史数量须为 0 到 100 的整数。')
    return value
}
function snapshot(data, version = 1, operation = '上传') {
    return { id: crypto.randomUUID(), version, operation, platform: process.platform, time: new Date().toISOString(), data }
}
function advance(archive, data, operation = '上传') {
    return { ...archive, entries: [snapshot(data, (archive.entries[0]?.version ?? archive.entries.length) + 1, operation), ...archive.entries.slice(0, archive.keep)] }
}
function validate(a) {
    if (a?.format !== 1 || !Array.isArray(a.entries) || !a.entries.length ||
        a.entries.length > limit(a.keep) + 1 || a.entries.some(e =>
            !e || typeof e.id !== 'string' || !Number.isFinite(Date.parse(e.time)) || !configObject(e.data))) {
        throw new Error('无法识别同步存档。')
    }
    // Give older snapshots stable display numbers before the next retention change.
    for (const [i, entry] of a.entries.entries()) entry.version ??= a.entries.length - i
    return a
}
async function seal(archive, password) {
    const plain = Buffer.from(JSON.stringify(validate(archive)))
    if (plain.length > maxPlain) throw new Error('配置和历史超过 32 MiB，请减少历史数量。')
    const salt = crypto.randomBytes(16), iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', await derive(password, salt, 32), iv)
    const body = Buffer.concat([cipher.update(gzipSync(plain)), cipher.final()])
    const file = 'tabby-sync-v1\n' + Buffer.concat([salt, iv, cipher.getAuthTag(), body]).toString('base64')
    if (Buffer.byteLength(file) > maxFile) throw new Error('加密存档超过 8 MiB，请减少历史数量。')
    return file
}
async function unseal(file, password) {
    if (typeof file !== 'string' || file.length > maxFile || !file.startsWith('tabby-sync-v1\n')) throw new Error('Gist 存档格式或大小异常。')
    const b = Buffer.from(file.slice(file.indexOf('\n') + 1), 'base64')
    try {
        const key = await derive(password, b.subarray(0, 16), 32)
        const cipher = crypto.createDecipheriv('aes-256-gcm', key, b.subarray(16, 28))
        cipher.setAuthTag(b.subarray(28, 44))
        const compressed = Buffer.concat([cipher.update(b.subarray(44)), cipher.final()])
        return validate(JSON.parse(gunzipSync(compressed, { maxOutputLength: maxPlain })))
    } catch { throw new Error('无法解密或读取存档，请核对同步口令。') }
}
function direction(base, local, cloud) {
    if (local === cloud) return 'equal'
    if (!base) return 'conflict'
    if (base.cloud === cloud) return base.local === local ? 'equal' : 'push'
    return base.local === local ? 'pull' : 'conflict'
}
module.exports = { portable, applyToLocal, hash, limit, snapshot, advance, seal, unseal, direction, maxFile }
