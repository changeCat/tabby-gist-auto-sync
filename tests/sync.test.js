'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Sync } = require('../src/sync')
const { hash, portable, seal, unseal, snapshot, applyToLocal, requiresRestart } = require('../src/model')
const yaml = require('js-yaml')
const { compareConfigs } = require('../src/diff')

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

test('设置页查看历史与比较只读取选中的快照，保留本机、云端和同步基线', async () => {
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
