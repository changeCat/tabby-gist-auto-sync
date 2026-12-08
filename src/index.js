'use strict'
const { Injectable, Inject, NgModule, NgZone } = require('@angular/core')
const { CommonModule } = require('@angular/common')
const { FormsModule } = require('@angular/forms')
const { ConfigService, PlatformService, NotificationsService } = require('tabby-core')
const { SettingsTabProvider } = require('tabby-settings')
const { Sync } = require('./sync')
const { hash } = require('./model')

function secureStorage() {
    const remote = require('@electron/remote')
    const storage = remote.safeStorage || remote.require('electron').safeStorage
    if (!storage?.isEncryptionAvailable() || (process.platform === 'linux' && storage.getSelectedStorageBackend?.() === 'basic_text')) {
        throw new Error('请先启用系统密钥环，再保存同步凭据。')
    }
    return storage
}
class SyncService {
    constructor(config, platform, notifications, zone) {
        this.zone = zone
        this.platform = platform
        this.notifications = notifications
        this.key = 'tabby-gist-auto-sync:v1:' + platform.getConfigPath()
        this.device = {
            read: () => JSON.parse(localStorage.getItem(this.key)),
            save: state => localStorage.setItem(this.key, JSON.stringify(state)),
            protect: value => Buffer.from(secureStorage().encryptString(JSON.stringify(value))).toString('base64'),
            unlock: value => JSON.parse(secureStorage().decryptString(Buffer.from(value, 'base64')))
        }
        this.sync = new Sync(config, this.device)
        config.ready$.subscribe(() => {
            config.changed$.subscribe(() => { this.configHash = hash(this.sync.local()); this.schedule(2000) })
            window.addEventListener('focus', () => this.schedule(250))
            window.addEventListener('storage', e => {
                if (e.key === this.key && JSON.parse(e.oldValue)?.enabled !== JSON.parse(e.newValue)?.enabled) this.schedule(250)
            })
            setInterval(() => this.schedule(250), 60000)
            this.schedule(0)
        })
    }
    schedule(ms) {
        clearTimeout(this.timer)
        if (!this.device.read()?.enabled) return
        this.timer = setTimeout(() => {
            if (!this.busy) this.perform(() => this.sync.run())
            else this.schedule(2000)
        }, ms)
    }
    async perform(task) {
        if (this.busy) return
        this.busy = true
        try {
            await navigator.locks.request(this.key, task)
            if (this.sync.conflicts.length && !this.warned) this.notifications.info('Gist 自动同步需要选择方向，请打开插件设置。')
            this.warned = this.sync.conflicts.length > 0
            this.configHash = hash(this.sync.local())
            this.error = ''
        } catch (e) {
            this.sync.message = '同步未完成'
            if (this.error !== e.message) this.notifications.error('Gist 自动同步', e.message)
            this.error = e.message
        } finally {
            // Web Locks and Electron callbacks can finish outside Angular's zone.
            this.zone.run(() => { this.busy = false })
        }
    }
}
Inject(ConfigService)(SyncService, undefined, 0)
Inject(PlatformService)(SyncService, undefined, 1)
Inject(NotificationsService)(SyncService, undefined, 2)
Inject(NgZone)(SyncService, undefined, 3)
Injectable()(SyncService)

const { settingsComponent } = require('./settings')
const Settings = settingsComponent(SyncService)

class Tab extends SettingsTabProvider {
    constructor() { super(); this.id = 'gist-auto-sync'; this.title = 'Gist 自动同步'; this.icon = 'cloud' }
    getComponentType() { return Settings }
}
Injectable()(Tab)
class GistModule { constructor(service) {} }
Inject(SyncService)(GistModule, undefined, 0)
NgModule({ imports: [CommonModule, FormsModule], declarations: [Settings],
    providers: [SyncService, { provide: SettingsTabProvider, useClass: Tab, multi: true }] })(GistModule)
exports.default = GistModule
