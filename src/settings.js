'use strict'
const { Component, Inject } = require('@angular/core')
const { hash } = require('./model')
const { proxyAddress } = require('./network')
const { template, styles } = require('./layout')
const { compareConfigs } = require('./diff')

function settingsComponent(Service) {
    class Settings {
        constructor(service) {
            this.s = service
            this.m = service.sync
            this.token = this.password = this.id = ''
            this.confirmPassword = ''
            this.showPasswords = false
            this.strategy = 'merge'
            this.name = this.state?.source?.name || ''
            this.proxy = this.state?.proxy || ''
        }
        get state() { return this.s.device.read() }
        ngOnInit() { if (this.state && !this.s.busy) this.inspect(false) }
        inspect(showDiff = true) {
            return this.s.perform(async () => {
                if (showDiff) this.comparison = null
                await this.m.run({ type: 'inspect' })
                if (showDiff && this.m.remoteVersion) this.compare(this.m.cache.archive.entries[0])
                if (showDiff && !this.m.remoteVersion) this.m.message = '云端尚无版本可比较'
            })
        }
        compare(entry, historical = false) {
            const local = this.m.local()
            this.comparison = { version: entry.version, historical, localHash: hash(local), rows: compareConfigs(local, entry.data), limit: 20 }
            this.detail = null
        }
        toggleDifference(row) {
            this.detail = this.detail?.row === row ? null : { row, local: row.localContext(), cloud: row.cloudContext() }
        }
        viewVersion(id) {
            if (this.comparison?.historical) this.comparison = this.detail = null
            if (this.preview?.entry.id === id) { this.preview = null; return }
            const entry = this.m.cache?.archive?.entries.find(item => item.id === id)
            this.preview = entry && { entry, text: this.display(entry.data) }
        }
        connect() {
            return this.s.perform(async () => {
                if (this.password !== this.confirmPassword) throw new Error('两次输入的加密密码不一致。')
                await this.m.connect({ id: this.id, password: this.password, token: this.token, name: this.name, proxy: this.proxy })
                this.name = this.state.source.name
                this.proxy = this.state.proxy
                this.password = this.confirmPassword = this.token = ''
                this.showPasswords = false
            })
        }
        saveProxy() {
            return this.s.perform(async () => {
                const proxy = proxyAddress(this.proxy)
                this.s.device.save({ ...this.state, proxy })
                this.proxy = proxy
                await this.m.run({ type: 'inspect' })
            })
        }
        rename() {
            return this.s.perform(() => {
                this.m.rename(this.name)
                this.name = this.state.source.name
            })
        }
        async confirm(message) {
            const result = await this.s.platform.showMessageBox({ type: 'question', message,
                buttons: ['继续', '取消'], defaultId: 1, cancelId: 1 })
            return result.response === 0
        }
        async disconnect() {
            const id = this.state.id
            if (!await this.confirm('断开本机连接，清除本机保存的凭据和同步记录？')) return
            return this.s.perform(() => {
                if (this.state?.id !== id) throw new Error('连接已改变。')
                localStorage.removeItem(this.s.key)
                this.editor = null
                this.comparison = this.detail = this.preview = null
                this.allEvents = false
                this.strategy = 'merge'
                this.m.reset()
            })
        }
        async setAutoSync(enabled) {
            const before = this.state
            return this.s.perform(async () => {
                const state = this.state
                if (state?.id !== before.id) throw new Error('连接已改变。')
                this.s.device.save({ ...state, enabled })
                if (enabled) await this.m.run()
            })
        }
        async act(type, version) {
            const strategy = this.strategy
            const observed = type === 'sync' && strategy === 'merge' ? {} : { ...this.m.observed, local: hash(this.m.local()) }
            const action = { ...observed, type, strategy, version, count: this.newCount ?? this.m.keep }
            const effective = type === 'sync' ? strategy : type
            const prompts = { push: '以本机配置覆盖云端？', pull: '以云端配置覆盖本机？', restore: '恢复这个版本并同步到本机？' }
            if (type === 'sync') this.strategy = 'merge'
            if (prompts[effective] && !await this.confirm(prompts[effective])) return
            if (type === 'keep' && action.count < this.m.keep && !await this.confirm('减少保留数量将裁剪可恢复版本，继续？')) return
            return this.s.perform(async () => {
                await this.m.run(action)
                this.newCount = undefined
                this.editor = null
                this.comparison = this.detail = this.preview = null
            })
        }
        review() {
            this.editor = { observed: { ...this.m.observed }, rows: this.m.conflicts.map(c => ({
                key: c.key, path: c.path.map(v => typeof v === 'string' ? v : '[' + v.id + ']').join(' › '),
                original: this.display(c.original), local: this.display(c.left), cloud: this.display(c.right),
                side: '', text: JSON.stringify(c.left ?? c.right, null, 2)
            })) }
        }
        display(v) { return v === undefined ? '（不存在）' : JSON.stringify(v, null, 2) }
        async resolve() {
            const { observed, rows } = this.editor
            const choices = Object.fromEntries(rows.map(r => [r.key, { side: r.side, text: r.text }]))
            return this.s.perform(async () => {
                if (rows.some(r => !r.side)) throw new Error('请处理每一项冲突。')
                await this.m.run({ ...observed, type: 'resolve', choices })
                this.editor = null
                this.comparison = this.detail = null
            })
        }
    }
    Inject(Service)(Settings, undefined, 0)
    Component({ selector: 'gist-auto-sync-settings', template, styles: [styles] })(Settings)
    return Settings
}
module.exports = { settingsComponent }
