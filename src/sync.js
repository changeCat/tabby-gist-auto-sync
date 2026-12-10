'use strict'
const { gzipSync, gunzipSync } = require('zlib')
const { portable, applyToLocal, requiresRestart, hash, limit, advance, seal, unseal, direction } = require('./model')
const { Github } = require('./github')
const { proxyAddress } = require('./network')
const { merge } = require('./merge')
const { randomUUID } = require('crypto')

const defaultHistoryCount = 30

function deviceName(value) {
    const name = value.trim()
    if (!name || name.length > 64) throw new Error('设备显示名须为 1–64 个字符。')
    return name
}

class Sync {
    constructor(config, device, apiFactory = (token, proxy) => new Github(token, undefined, proxy)) {
        this.config = config
        this.device = device
        this.apiFactory = apiFactory
        this.reset()
    }
    reset() {
        this.message = '尚未绑定'
        this.cache = this.observed = this.remoteVersion = null
        this.conflicts = []
        this.history = []
        this.keep = defaultHistoryCount
    }
    local() { return portable(this.config.readRaw()) }
    async connect({ token, password, id, name = '', proxy = '' }) {
        if (this.device.read()) throw new Error('请先断开已有连接。')
        id = id.trim()
        if (!id || !token.trim() || password.length < 12) throw new Error('请填写已有 Gist ID、令牌和至少 12 位的加密密码。')
        proxy = proxyAddress(proxy)
        const api = this.apiFactory(token.trim(), proxy)
        const remote = await api.read(id)
        const archive = remote.content === null ? null : await unseal(remote.content, password)
        const secrets = this.device.protect({ token: token.trim(), password })
        const deviceId = randomUUID()
        const platform = { win32: 'Windows', darwin: 'macOS', linux: 'Linux' }[process.platform] || 'Tabby'
        const source = { id: deviceId, name: deviceName(name.trim() || platform + '-' + deviceId.slice(0, 6)) }
        const state = { id, secrets, source, proxy, enabled: false, keep: defaultHistoryCount, events: [] }
        this.device.save(state)
        this.show({ ...remote, id, secrets, archive }, hash(this.local()), state)
        this.message = '已绑定 · 自动同步已关闭'
    }
    rename(value) {
        const state = this.device.read()
        this.device.save({ ...state, source: { ...state.source, name: deviceName(value) } })
    }
    show(view, localHash, state) {
        this.cache = view
        this.observed = { head: view.head, local: localHash, id: state.id }
        const entries = view.archive?.entries || []
        this.history = entries.map(({ id, time, operation, version, deviceName }) => ({ id, time, operation, version, deviceName }))
        this.remoteVersion = this.history[0] || null
        this.keep = view.archive?.keep ?? state.keep
    }
    async read(api, state, password) {
        const cached = this.cache?.id === state.id && this.cache.secrets === state.secrets ? this.cache : null
        const remote = await api.read(state.id, cached?.etag)
        if (!remote && !cached) throw new Error('缺少云端版本，请重新检查。')
        if (!remote) return cached
        const archive = remote.content === null ? null : await unseal(remote.content, password)
        return { id: state.id, secrets: state.secrets, etag: remote.etag, head: remote.head, archive }
    }
    ancestor(state) {
        if (!state.base) return undefined
        const bytes = Buffer.from(this.device.unlock(state.ancestor), 'base64')
        return JSON.parse(gunzipSync(bytes).toString())
    }
    async run(action = { type: 'auto' }) {
        const state = this.device.read()
        if (!state) { this.reset(); return }
        if (action.type === 'auto' && !state.enabled) return
        const { token, password } = this.device.unlock(state.secrets)
        const api = this.apiFactory(token, state.proxy)
        const view = await this.read(api, state, password)
        const local = this.local(), localHash = hash(local)
        this.show(view, localHash, state)
        const current = view.archive?.entries[0]
        const cloudHash = current && hash(current.data)
        const mode = current ? direction(state.base, localHash, cloudHash) : 'empty'
        this.conflicts = []
        if (action.head !== undefined && (action.head !== view.head || action.local !== localHash || action.id !== state.id)) {
            throw new Error('本机或云端已变化，请重新检查冲突后再操作。')
        }
        const type = action.type
        if (type === 'keep') {
            const count = limit(action.count)
            if (view.archive && count !== this.keep) {
                await this.publish(api, state, view, { ...view.archive, keep: count, entries: view.archive.entries.slice(0, count + 1) }, password)
            }
            this.device.save({ ...state, keep: count })
            this.keep = count
            this.message = '已保存历史数量'
            return
        }
        let policy = 'merge'
        if (type === 'sync') policy = action.strategy ?? 'merge'
        if (type === 'resolve') policy = 'resolve'
        if (!['merge', 'push', 'pull', 'resolve'].includes(policy)) throw new Error('请选择同步策略。')
        let merged
        if (mode === 'conflict' && (policy === 'merge' || policy === 'resolve' || type === 'inspect')) {
            merged = merge(this.ancestor(state), local, current.data, type === 'resolve' ? action.choices : {})
            this.conflicts = merged.conflicts
        }
        if (type === 'inspect') {
            this.message = this.conflicts.length ? '有冲突待检查' : '已读取云端状态'
            return
        }
        let target = local, label = '上传'
        if (type === 'restore') {
            if (mode !== 'equal') throw new Error('请先同步当前修改，再恢复历史。')
            const entry = view.archive.entries.slice(1).find(e => e.id === action.version)
            if (!entry) throw new Error('该版本已移出历史，请重新检查。')
            target = entry.data; label = '恢复'
        } else if (mode === 'empty') {
            if (policy === 'pull') throw new Error('云端尚未初始化，没有可下载的配置。')
            if (state.base && policy !== 'push') throw new Error('云端存档已重置，请确认后强制上传。')
        } else if (mode === 'equal') {
            target = current.data
        } else if (policy === 'pull' || (policy === 'merge' && mode === 'pull')) {
            target = current.data; label = '下载'
        } else if ((policy === 'merge' || policy === 'resolve') && mode === 'conflict') {
            if (this.conflicts.length) { this.message = '请检查 ' + this.conflicts.length + ' 处冲突'; return }
            target = merged.data; label = '合并'
        }
        const targetHash = hash(target)
        const upload = targetHash !== cloudHash
        const download = (type === 'restore' || mode !== 'equal') && targetHash !== localHash
        // Validate import compatibility before changing either side.
        if (download) applyToLocal(target, this.config.readRaw())
        const nextAncestor = state.ancestor && state.base?.cloud === targetHash ? state.ancestor :
            this.device.protect(gzipSync(Buffer.from(JSON.stringify(target))).toString('base64'))
        if (upload) {
            const archive = view.archive || { format: 1, keep: this.keep, entries: [] }
            await this.publish(api, state, view, advance(archive, target, state.source, label), password)
        }
        if (download) {
            const raw = this.config.readRaw()
            if (hash(portable(raw)) !== localHash) throw new Error('同步期间本机配置已修改，请重新合并。')
            await this.config.writeRaw(applyToLocal(target, raw))
            if (requiresRestart(local, target, this.config.getDefaults())) this.config.requestRestart()
        }
        const base = { cloud: targetHash, local: download ? hash(this.local()) : localHash }
        const version = this.remoteVersion
        if (upload || download || !state.ancestor || state.synced?.id !== version.id || state.base?.local !== base.local) {
            const event = { operation: upload || download ? label : '一致', version: version.version,
                deviceName: version.deviceName, time: new Date().toISOString() }
            this.device.save({ ...state, base, ancestor: nextAncestor, synced: version,
                events: [event, ...(state.events || [])].slice(0, 100) })
        }
        this.observed.local = hash(this.local())
        this.message = upload || download ? '已' + label : '两端已同步'
    }
    async publish(api, state, view, archive, password) {
        const head = await api.write(state.id, view.head, await seal(archive, password, state.source))
        this.show({ ...view, head, archive, etag: undefined }, this.observed.local, state)
    }
}
module.exports = { Sync }
