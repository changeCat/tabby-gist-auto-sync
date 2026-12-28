'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Sync } = require('../src/sync')
const { hash, portable, seal, unseal, snapshot, applyToLocal, requiresRestart } = require('../src/model')
const yaml = require('js-yaml')
const { compareConfigs } = require('../src/diff')
const { tabbyPasswords } = require('../src/ssh')

test('参数差异按 ID 对齐，标明两侧 JSON 行号、上下文及独立顺序变化', () => {
    const profile = port => ({ id: 'p', options: { host: 'server', port, user: 'demo' } })
    const local = { version: 4, profiles: [profile(22), { id: 'q' }] }
    const cloud = { profiles: [{ id: 'q' }, profile(2200)], version: 4 }
    const rows = compareConfigs(local, cloud)
    assert.deepEqual(rows.map(r => [r.path, r.kind]), [
        ['profiles', '顺序不同'], ['profiles[id="p"].options.port', '值不同'],
    ])
    const port = rows[1]
    const lines = value => JSON.stringify(value, null, 2).split('\n')
    for (const [value, line, context] of [[local, port.localLine, port.localContext()], [cloud, port.cloudLine, port.cloudContext()]]) {
        assert.match(lines(value)[line - 1], /"port":/)
        assert.equal(context.split('\n').length, 5)
        assert.ok(context.includes('› ' + line + ' │ ' + lines(value)[line - 1]))
        assert.match(context, /"host": "server"/)
        assert.match(context, /"user": "demo"/)
    }
    assert.deepEqual(compareConfigs(local, { profiles: local.profiles, version: 4 }), [])
})

test('比较标示新增、删除、普通数组索引及只有符号区别的参数名', () => {
    const rows = compareConfigs({ profiles: [{ id: 'p' }], a: [null, 3], 'a.b': true },
        { profiles: [{ id: 'q' }], a: [null, 4], 'a.b': {} })
    assert.deepEqual(rows.map(r => [r.path, r.kind]), [
        ['profiles[id="p"]', '仅本机'], ['profiles[id="q"]', '仅云端'], ['a[1]', '值不同'], ['["a.b"]', '值不同'],
    ])
    assert.equal(rows[0].cloudContext(), '（不存在）')
    assert.equal(rows[1].localLine, undefined)
})

const password = 'example-sync-password'
const data = n => ({ version: 4, profiles: [{ id: 'demo', name: n }] })
const inputs = { token: 'demo-token', password, id: 'a'.repeat(32) }
function cloud() {
    return {
        head: 0, writes: 0, content: null,
        async read(id, etag) {
            if (etag === String(this.head)) return null
            return { head: this.head, content: this.content, etag: String(this.head) }
        },
        async write(id, expected, content) {
            assert.equal(expected, this.head)
            this.content = content; this.writes++
            return ++this.head
        }
    }
}
function client(api, initial = 'A') {
    const config = {
        data: { ...data(initial), configSync: { token: 'local-token' }, vault: 'only-here' },
        readRaw() { return yaml.dump(this.data) },
        async writeRaw(raw) { this.data = yaml.load(raw) },
        getDefaults() { return { language: null, pluginBlacklist: [] } },
        restartRequests: 0,
        requestRestart() { this.restartRequests++ }
    }
    const device = { read() { return this.state }, save(s) { this.state = s }, protect: JSON.stringify, unlock: JSON.parse }
    return new Sync(config, device, () => api)
}
async function start(device) {
    await device.connect(inputs)
    device.device.state.enabled = true
    if (!device.remoteVersion) await device.run({ type: 'keep', count: 2 })
    await device.run()
}
test('普通配置同步无需重启，混合变更和历史恢复按接收端实际改动提示一次', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await start(a); await start(b)
    a.config.data.profiles = data('renamed').profiles
    a.config.data.groups = [{ id: 'dev', name: '测试' }]
    a.config.data.hotkeys = { copy: ['Ctrl-C'] }
    a.config.data.pluginBlacklist = []
    await a.run(); await b.run()
    assert.deepEqual(b.local(), a.local())
    assert.equal(b.config.restartRequests, 0)

    const previous = b.remoteVersion.id
    a.config.data.profiles = data('another').profiles
    a.config.data.language = 'zh-CN'
    a.config.data.pluginBlacklist = ['some-plugin']
    await a.run(); await b.run(); await b.run()
    assert.equal(a.config.restartRequests, 0)
    assert.equal(b.config.restartRequests, 1)
    await b.run({ ...b.observed, type: 'restore', version: previous })
    assert.equal(b.config.restartRequests, 2)
    assert.equal(b.local().language, undefined)
})

test('按本机平台与默认值判断是否重启，忽略禁用插件列表的顺序', () => {
    const changed = (config, platform) => requiresRestart({}, config, {}, platform)
    assert.equal(changed({ appearance: { opacity: 0.8 } }, 'linux'), true)
    assert.equal(changed({ appearance: { opacity: 0.8 } }, 'win32'), false)
    assert.equal(changed({ hideTray: true }, 'linux'), false)
    assert.equal(changed({ hideTray: true }, 'darwin'), true)
    assert.equal(changed({ hacks: { disableVibrancyWhileDragging: true } }, 'darwin'), false)
    assert.equal(changed({ hacks: { disableVibrancyWhileDragging: true } }, 'win32'), true)
    const touchBar = { hacks: { disableTouchBar: true } }
    assert.equal(changed(touchBar, 'darwin'), false)
    assert.equal(requiresRestart({}, touchBar, { hacks: { disableTouchBar: false } }, 'darwin'), true)
    assert.equal(changed({ terminal: { sixel: true } }, 'linux'), true)
    const defaults = { appearance: { frame: 'native' } }
    assert.equal(requiresRestart({ appearance: { frame: 'native' } }, {}, defaults), false)
    assert.equal(requiresRestart({ appearance: { frame: 'thin' } }, {}, defaults), true)
    assert.equal(requiresRestart({ pluginBlacklist: ['a', 'b'] }, { pluginBlacklist: ['b', 'a'] }, {}), false)
})

function settingsClass() {
    const Module = require('node:module')
    const load = Module._load
    let Settings
    try {
        Module._load = function (id, ...args) {
            if (id === '@angular/core') return { Component: () => () => {}, Inject: () => () => {} }
            return load.call(this, id, ...args)
        }
        Settings = require('../src/settings').settingsComponent(class {})
    } finally { Module._load = load }
    return Settings
}
test('设置页查看历史与比较只读取选中的快照，保留本机、云端和同步基线', async () => {
    const Settings = settingsClass()
    const api = cloud(), sync = client(api)
    await start(sync)
    sync.config.data.profiles = data('B').profiles
    await sync.run()
    sync.config.data.profiles = data('C').profiles
    const state = JSON.stringify(sync.device.read())
    const settings = new Settings({ device: sync.device, sync, perform: fn => fn() })
    await settings.inspect()
    assert.equal(settings.comparison.version, 2)
    const historical = sync.history[1]
    settings.viewVersion(historical.id)
    assert.deepEqual(JSON.parse(settings.preview.text), data('A'))
    settings.compare(settings.preview.entry, true)
    assert.equal(settings.comparison.version, 1)
    const [row] = settings.comparison.rows
    settings.toggleDifference(row)
    assert.match(settings.detail.local, /"name": "C"/)
    assert.match(settings.detail.cloud, /"name": "A"/)
    settings.viewVersion(historical.id)
    assert.equal(settings.preview, null)
    assert.equal(settings.comparison, null)
    assert.equal(api.writes, 2)
    assert.equal(JSON.stringify(sync.device.read()), state)
    assert.deepEqual(sync.local(), data('C'))
})
const nextPassword = 'different-sync-password'
test('设置页改密校验三次输入，重加密全部历史，其他设备仅更新本机凭据', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await start(a); await start(b)
    a.config.data.profiles = data('v2').profiles
    await a.run()
    const before = await unseal(api.content, password), writes = api.writes
    const Settings = settingsClass()
    const settings = new Settings({ device: a.device, sync: a, perform: fn => fn() })
    settings.editPassword()
    const form = settings.passwordEdit
    form.original = 'incorrect'
    form.next = form.confirmation = nextPassword
    await assert.rejects(settings.changePassword(), /原加密密码/)
    form.original = password
    form.next = 'short'
    await assert.rejects(settings.changePassword(), /12/)
    form.next = password
    await assert.rejects(settings.changePassword(), /不一致/)
    form.confirmation = password
    await assert.rejects(settings.changePassword(), /相同/)
    assert.equal(api.writes, writes)
    form.next = form.confirmation = nextPassword
    await settings.changePassword()
    assert.equal(settings.passwordEdit, null)
    assert.equal(api.writes, writes + 1)
    assert.deepEqual(await unseal(api.content, nextPassword), before)
    await assert.rejects(unseal(api.content, password))
    await assert.rejects(b.run(), /无法解密/)
    await b.changePassword(inputs.id, password, nextPassword, nextPassword)
    await b.run(); await a.run()
    assert.equal(api.writes, writes + 1)
    assert.deepEqual(a.local(), b.local())
    assert.deepEqual(b.device.unlock(b.device.state.secrets), { token: inputs.token, password: nextPassword })
})

test('空 Gist 改密不初始化，远端改写失败保留原密码，云端保存后本机失败可重试', async () => {
    const api = cloud(), a = client(api)
    await a.connect(inputs)
    await a.changePassword(inputs.id, password, nextPassword, nextPassword)
    assert.equal(api.writes, 0)
    await a.run({ type: 'sync' })
    const write = api.write, save = a.device.save
    const rotate = () => a.changePassword(inputs.id, nextPassword, password, password)
    api.write = () => { throw new Error('offline') }
    await assert.rejects(rotate(), /offline/)
    assert.equal(a.device.unlock(a.device.state.secrets).password, nextPassword)
    api.write = write
    a.device.save = () => { throw new Error('disk') }
    await assert.rejects(rotate(), /本机保存失败/)
    a.device.save = save
    await rotate()
    assert.equal(api.writes, 2)
    assert.equal(a.device.unlock(a.device.state.secrets).password, password)
})

const sshOptions = { host: 'demo.example', user: 'tester', port: 22 }
const sshProfile = { type: 'ssh', id: 'ssh:demo', options: { host: sshOptions.host } }
const sshProfiles = { getConfigProxyForProfile: p => ({ options: { ...sshOptions, ...p.options } }) }
test('手填 SSH 密码不会上传或出现在旧快照预览，本机保留匹配连接的密码', async () => {
    const api = cloud(), a = client(api)
    const options = { ...sshOptions, password: 'inline-secret' }
    a.config.data.profiles = [{ ...sshProfile, options }]
    a.config.data.groups = [{ id: 'demo', defaults: { ssh: { options: { ...options } } } }]
    a.config.data.profileDefaults = { ssh: { options: { ...options } } }
    await start(a)
    assert.ok(!JSON.stringify(await unseal(api.content, password)).includes('inline-secret'))
    const local = a.local(), raw = a.config.readRaw()
    const applied = yaml.load(applyToLocal({ ...local, language: 'en' }, raw))
    assert.equal(applied.profiles[0].options.password, 'inline-secret')
    local.profiles[0].options.host = 'different.example'
    assert.equal(yaml.load(applyToLocal(local, raw)).profiles[0].options.password, undefined)
    const Settings = settingsClass()
    const settings = new Settings({ device: a.device, sync: a })
    const old = a.cache.archive.entries[0]
    old.data.profiles[0].options.password = 'legacy-secret'
    settings.viewVersion(old.id)
    assert.ok(!settings.preview.text.includes('legacy-secret'))
    settings.compare(old)
    assert.deepEqual(settings.comparison.rows, [])
})

function sshClient(api, initial) {
    const sync = client(api)
    sync.config.data.profiles = [sshProfile]
    const keychain = {
        value: initial, reads: 0,
        async loadPassword({ options }) {
            assert.deepEqual(options, sshOptions)
            this.reads++
            return this.value ?? null
        },
        async savePassword({ options }, value) {
            assert.deepEqual(options, sshOptions)
            this.value = value
        }
    }
    sync.openPasswords = tabbyPasswords(() => sshProfiles, () => ({ isEnabled: () => false }), () => keychain)
    sync.keychain = keychain
    return sync
}

test('密码同步按设备启用，配置不变也双向同步，密码不进入历史、配置、界面和本机基线明文', async () => {
    const api = cloud(), a = sshClient(api, 'ssh-demo-secret'), b = sshClient(api)
    await start(a); await start(b)
    assert.equal(a.keychain.reads, 0)
    a.setSSH(inputs.id, true)
    await a.run({ type: 'inspect' })
    assert.equal(a.keychain.reads, 0)
    await a.run()
    const archive = await unseal(api.content, password)
    assert.deepEqual(Object.values(archive.sshPasswords), ['ssh-demo-secret'])
    for (const item of [api.content, archive.entries, a.history, a.device.state, a.local()]) {
        assert.ok(!JSON.stringify(item).includes('ssh-demo-secret'))
    }
    b.config.data.language = 'en'
    await b.run()
    assert.equal(b.keychain.reads, 0)
    b.setSSH(inputs.id, true)
    await b.run()
    assert.equal(b.keychain.value, 'ssh-demo-secret')
    b.keychain.value = 'updated-secret'
    await b.run(); await a.run()
    assert.equal(a.keychain.value, 'updated-secret')
    const writes = api.writes
    await a.run(); await b.run()
    assert.equal(api.writes, writes)
    await a.changePassword(inputs.id, password, nextPassword, nextPassword)
    assert.deepEqual(Object.values((await unseal(api.content, nextPassword)).sshPasswords), ['updated-secret'])
    await a.run({ type: 'restore', version: a.history[1].id })
    assert.deepEqual(Object.values((await unseal(api.content, nextPassword)).sshPasswords), ['updated-secret'])
})

test('SSH 密码冲突不泄漏、不覆盖，强制方向生效，密码删除不传播，写入失败可重试', async () => {
    const api = cloud(), a = sshClient(api, 'left'), b = sshClient(api, 'right')
    await start(a); await start(b)
    a.setSSH(inputs.id, true); b.setSSH(inputs.id, true)
    await a.run()
    const writes = api.writes
    await assert.rejects(b.run(), /SSH 登录密码不同/)
    assert.equal(api.writes, writes)
    assert.equal(b.keychain.value, 'right')
    await b.run({ type: 'sync', strategy: 'push' })
    a.keychain.value = 'changed'
    await assert.rejects(a.run(), /SSH 登录密码不同/)
    const save = a.keychain.savePassword
    a.keychain.savePassword = () => { throw new Error('sensitive details') }
    await assert.rejects(a.run({ type: 'sync', strategy: 'pull' }), e => !e.message.includes('sensitive details'))
    a.keychain.savePassword = save
    await a.run({ type: 'sync', strategy: 'pull' })
    assert.equal(a.keychain.value, 'right')
    a.keychain.value = null
    await a.run(); await b.run()
    assert.equal(a.keychain.value, null)
    assert.equal(b.keychain.value, 'right')
})

test('Vault 仅处理匹配的 SSH 登录密码，跳过通用密码、私钥口令、非 SSH 与锁定的后台读取', async () => {
    const untouched = [
        { type: 'ssh:key-passphrase', key: { hash: 'key' }, value: 'private' },
        { type: 'ssh:password', key: { ...sshOptions, host: '' }, value: 'fallback' },
        { type: 'ssh:password', key: { ...sshOptions, port: 1234 }, value: 'other' },
    ]
    const vault = {
        isEnabled: () => true, isOpen: () => false, loads: 0, saves: 0,
        async load() {
            this.loads++
            return { config: { original: true }, secrets: [...untouched, { type: 'ssh:password', key: sshOptions, value: 'login' }] }
        },
        async save(data) { this.saves++; this.saved = data }
    }
    const open = tabbyPasswords(() => sshProfiles, () => vault, () => assert.fail())
    const profile = (port, fields) => ({ ...sshProfile, options: { ...sshOptions, port }, ...fields })
    const config = { profiles: [sshProfile, sshProfile, profile(2200), profile(1234, { isTemplate: true }), profile(1234, { type: 'telnet' })] }
    assert.equal(await open(config, true), null)
    assert.equal(vault.loads, 0)
    const storage = await open(config, false)
    assert.deepEqual([...storage.saved.values()], ['login'])
    assert.equal(storage.accounts.size, 2)
    await storage.write(new Map([...storage.accounts.keys()].map(k => [k, 'new'])))
    assert.equal(vault.saves, 1)
    assert.deepEqual(vault.saved.config, { original: true })
    assert.deepEqual(vault.saved.secrets.slice(0, 3), untouched)
    assert.deepEqual(vault.saved.secrets.slice(3).map(s => s.value), ['new', 'new'])
})

test('新存档默认保留 30 个旧版本，绑定已有存档沿用云端数量', async () => {
    const api = cloud(), a = client(api)
    await a.connect(inputs)
    assert.equal(a.keep, 30)
    await a.run({ type: 'sync' })
    assert.equal((await unseal(api.content, password)).keep, 30)
    await a.run({ type: 'keep', count: 7 })
    const b = client(api)
    await b.connect(inputs)
    assert.equal(b.keep, 7)
})

test('首次绑定、双向同步、无改动检查和离线重启', async () => {
    const api = cloud(), a = client(api), b = client(api, 'B')
    await start(a)
    await start(b)
    assert.ok(b.conflicts.length)
    assert.deepEqual(b.local(), data('B'))
    await b.run({ ...b.observed, type: 'sync', strategy: 'pull' })
    assert.deepEqual(b.local(), data('A'))
    assert.equal(b.config.data.vault, 'only-here')
    assert.equal(b.config.data.configSync.token, 'local-token')
    b.config.data.profiles = data('C').profiles
    await b.run()
    await a.run()
    await a.run()
    assert.equal(api.writes, 2)
    assert.deepEqual(a.local(), data('C'))
    a.config.data.profiles = data('offline').profiles
    const restarted = new Sync(a.config, a.device, () => api)
    await restarted.run()
    await b.run()
    assert.deepEqual(b.local(), data('offline'))
})
test('双方有修改时暂停，旧确认失效，保留本机可显式解决', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await start(a)
    await start(b)
    a.config.data.profiles = data('A1').profiles
    b.config.data.profiles = data('B1').profiles
    await a.run(); await b.run()
    assert.ok(b.conflicts.length)
    const old = { ...b.observed, type: 'sync', strategy: 'push' }
    b.config.data.profiles = data('B2').profiles
    await assert.rejects(b.run(old), /已变化/)
    await b.run({ ...b.observed, type: 'sync', strategy: 'push' })
    await a.run()
    assert.deepEqual(a.local(), data('B2'))
})
test('版本上限、恢复并传播、设为零、暂停同步', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await start(a); await start(b)
    for (const v of ['B', 'C', 'D']) { a.config.data.profiles = data(v).profiles; await a.run() }
    assert.equal(a.history.length, 3)
    await a.run({ ...a.observed, type: 'restore', version: a.history[2].id })
    assert.deepEqual(a.local(), data('B'))
    await b.run()
    assert.deepEqual(b.local(), data('B'))
    await a.run({ ...a.observed, type: 'keep', count: 0 })
    await b.run()
    assert.equal(b.keep, 0); assert.equal(b.history.length, 1)
    b.device.state.enabled = false
    b.config.data.profiles = data('paused').profiles
    const before = api.head
    await b.run(); assert.equal(api.head, before)
})
test('传输失败不推进基线，重试保留待上传修改', async () => {
    const api = cloud(), a = client(api)
    await start(a)
    const base = a.device.state.base, write = api.write
    a.config.data.profiles = data('offline').profiles
    api.write = () => { throw new Error('offline') }
    await assert.rejects(a.run(), /offline/)
    assert.deepEqual(a.device.state.base, base)
    api.write = write
    await a.run()
    assert.equal(api.writes, 2)
})
test('存档加密与认证、拒绝错误口令和跨版本降级', async () => {
    const source = { id: 'device-a', name: '办公电脑' }
    const archive = { format: 1, keep: 0, entries: [snapshot(data('secret profile'), source)] }
    const cipher = await seal(archive, password, source)
    assert.ok(!cipher.includes('secret profile'))
    assert.deepEqual(await unseal(cipher, password), archive)
    await assert.rejects(unseal(cipher, 'incorrect'))
    const envelope = JSON.parse(cipher)
    assert.equal(envelope.meta.deviceName, source.name)
    assert.ok(Number.isFinite(Date.parse(envelope.meta.updatedAt)))
    for (const edit of [{ deviceName: '其他电脑' }, { updatedAt: '2020-01-01T00:00:00Z' }, { kdfParams: { N: 2**29, r: 8, p: 1 } }]) {
        await assert.rejects(unseal(JSON.stringify({ ...envelope, meta: { ...envelope.meta, ...edit } }), password))
    }
    const bytes = Buffer.from(envelope.payload, 'base64')
    bytes[bytes.length - 1] ^= 1
    await assert.rejects(unseal(JSON.stringify({ ...envelope, payload: bytes.toString('base64') }), password))
    await assert.rejects(unseal(JSON.stringify({ ...envelope, tag: '' }), password))
    assert.throws(() => applyToLocal({ version: 6 }, 'version: 4'))
    assert.deepEqual(portable('version: 4\nconfigSync: {}\nvault: x\nencrypted: true'), { version: 4 })
    assert.equal(hash({ a: 1, b: 2 }), hash({ b: 2, a: 1 }))
})
test('JSON 记录实际写入设备，重命名不改旧快照或立即上传', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await a.connect({ ...inputs, name: '办公电脑' })
    await a.run({ type:'sync' })
    const first = JSON.parse(api.content).meta
    await b.connect({ ...inputs, name: '家中电脑' })
    await b.run({ type:'sync' })
    b.rename('笔记本')
    assert.equal(api.writes, 1)
    b.config.data.profiles = data('new').profiles
    await b.run({ type:'sync' })
    const second = JSON.parse(api.content).meta
    assert.notEqual(first.deviceId, second.deviceId)
    assert.equal(second.deviceName, '笔记本')
    await a.run({ type:'sync' })
    assert.deepEqual(a.history.map(v => v.deviceName), ['笔记本', '办公电脑'])
    assert.equal(a.device.state.events[0].deviceName, '笔记本')
    await a.run({ type:'keep', count:0 })
    const trimmed = JSON.parse(api.content).meta
    assert.equal(trimmed.deviceId, first.deviceId)
    assert.equal(a.remoteVersion.deviceName, '笔记本')
})
test('只修改本机同步设置后，三种手动策略均不写入云端或增加版本', async () => {
    const api = cloud(), a = client(api)
    await a.connect({ ...inputs, name: '工作电脑', proxy: 'http://localhost:1080' })
    await a.run({ type: 'sync' })
    const original = api.content
    const archive = await unseal(original, password)
    assert.deepEqual(archive.entries[0].data, data('A'))
    a.rename('新名称')
    for (const strategy of ['merge', 'push', 'pull']) {
        a.device.save({ ...a.device.read(), strategy, enabled: true, proxy: '' })
        await a.run({ ...a.observed, type: 'sync', strategy })
        assert.equal(a.message, '两端已同步')
        assert.equal(a.device.read().synced.version, 1)
        assert.equal(api.writes, 1)
        assert.equal(api.content, original)
    }
})
test('手动 Gist、必填密码、绑定零写入，关闭自动同步仍可手动初始化', async () => {
    const api = cloud(), a = client(api)
    await assert.rejects(a.connect({ ...inputs, id:'' }))
    await assert.rejects(a.connect({ ...inputs, password:'' }))
    await a.connect(inputs)
    assert.equal(a.device.state.enabled, false)
    await a.run(); await a.run({ type:'inspect' })
    assert.equal(api.writes, 0)
    await assert.rejects(a.run({ type:'sync', strategy:'pull' }), /尚未初始化/)
    await a.run({ type:'sync' })
    assert.equal(api.writes, 1)
    assert.equal(a.device.state.synced.version, 1)
    assert.ok(!api.content.includes('profiles'))
    const b = client(api)
    await assert.rejects(b.connect({ ...inputs, password:'wrong-but-long-password' }), /无法解密/)
    assert.equal(b.device.read(), undefined)
})
test('历史保留为零且重启后仍可三方合并，逐项处理后两端一致', async () => {
    const api = cloud(), a = client(api), b = client(api)
    await start(a); await start(b)
    await a.run({ type:'keep', count:0 })
    a.config.data.profiles[0].port = 2222
    b.config.data.profiles[0].host = 'host.example'
    await a.run()
    const restart = new Sync(b.config, b.device, () => api)
    await restart.run(); await a.run()
    assert.deepEqual(a.local(), b.local())
    assert.deepEqual(a.local().profiles[0], { id:'demo', name:'A', port:2222, host:'host.example' })
    a.config.data.profiles[0].port = 80
    b.config.data.profiles[0].port = 443
    b.config.data.extra = true
    await a.run()
    const before = api.head
    await restart.run()
    const conflict = restart.conflicts[0]
    assert.deepEqual([conflict.original, conflict.left, conflict.right], [2222,443,80])
    assert.equal(api.head, before)
    await restart.run({ ...restart.observed, type:'resolve', choices:{ [conflict.key]:{side:'custom',text:'8080'} } })
    await a.run()
    assert.deepEqual(a.local(), b.local()); assert.equal(a.local().profiles[0].port,8080)
    assert.equal(a.local().extra,true); assert.equal(restart.history.length,1)
})
for (const strategy of ['push', 'pull']) {
    for (const enabled of [false, true]) {
        test('仅立即同步执行 ' + strategy + '，自动同步开关 ' + enabled, async () => {
            const api = cloud(), a = client(api), b = client(api)
            await start(a); await start(b)
            a.device.state.enabled = enabled
            a.device.state.strategy = strategy
            a.config.data.profiles = data('local').profiles
            b.config.data.profiles = data('cloud').profiles
            await b.run()
            const head = api.head
            await a.run()
            assert.equal(api.head, head)
            assert.deepEqual(a.local(), data('local'))
            if (enabled) assert.ok(a.conflicts.length)
            await a.run({ type:'sync' })
            assert.equal(api.head, head)
            assert.deepEqual(a.local(), data('local'))
            assert.ok(a.conflicts.length)
            await a.run({ type:'inspect' })
            assert.equal(api.head, head)
            await a.run({ ...a.observed, type:'sync', strategy })
            await b.run()
            assert.deepEqual(a.local(), data(strategy === 'push' ? 'local' : 'cloud'))
            assert.deepEqual(a.local(), b.local())
        })
    }
}
