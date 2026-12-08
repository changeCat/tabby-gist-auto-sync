'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { Github, filename } = require('../src/github')
const network = require('../src/network')
const { EventEmitter } = require('events')
const { Readable } = require('stream')
const { curlGit } = require('../src/curl')

const gitRoot = 'https://gist.github.com/' + 'e'.repeat(32) + '.git'
const discover = gitRoot + '/info/refs?service=git-receive-pack'
const submit = gitRoot + '/git-receive-pack'

test('Windows direct discovery reset selects native transport for this Gist upload only', async () => {
    const reset = Object.assign(Error('fixture reset'), {code:'net::ERR_CONNECTION_RESET'})
    const calls = []
    const primary = async () => { throw reset }
    const native = async (url, method, headers, body) => { calls.push([url, method, headers, body]); return { status:200 } }
    const auth = { Authorization:'Basic FIXTURE' }, data = Buffer.from([0,1,255])
    const send = network.createTransport('', primary, native, async () => true)
    await send(discover, 'GET', auth)
    await send(submit, 'POST', auth, data)
    await assert.rejects(send(submit, 'POST', auth, data), reset)
    assert.deepEqual(calls, [[discover,'GET',auth,undefined], [submit,'POST',auth,data]])
    for (const [proxy, direct] of [['http://localhost:1080',true], ['',false]]) {
        await assert.rejects(network.createTransport(proxy, primary, native, async () => direct)(discover,'GET',auth), reset)
    }
    assert.equal(calls.length, 2)
})
test('native Git transport keeps credentials and Gist ID out of argv and preserves binary bytes', async () => {
    const secret = 'Basic SAMPLE', body = Buffer.from([0,10,255])
    let filename
    const execute = async (args, config) => {
        assert.ok(!args.join(' ').includes(secret))
        assert.ok(!args.join(' ').includes(gitRoot))
        assert.ok(config.includes(submit) && config.includes('Authorization: ' + secret))
        filename = args[args.indexOf('--data-binary') + 1].slice(1)
        assert.deepEqual(fs.readFileSync(filename), body)
        return Buffer.concat([body, Buffer.from('\n200')])
    }
    assert.deepEqual((await curlGit(submit, 'POST', { Authorization:secret }, body, execute)).bytes, body)
    assert.equal(fs.existsSync(filename), false)
    await assert.rejects(curlGit(discover,'GET',{},undefined,async () => Buffer.from('\n401')), /HTTP 401/)
})

function electronFixture(send) {
    return { getCurrentWebContents: () => ({ session: {} }), net: { request(options) {
        const req = new EventEmitter()
        req.end = body => send(req, options, body)
        return req
    } } }
}

test('同步代理校验，以及网络错误定位到域名并隐藏 Gist ID', async () => {
    assert.equal(network.proxyAddress('  '), '')
    assert.equal(network.proxyAddress(' socks5://localhost:1080 '), 'socks5://localhost:1080')
    assert.throws(() => network.proxyAddress('http://user:pw@localhost:8080'))
    const fail = electronFixture(req => req.emit('error', Error('net::ERR_CONNECTION_RESET')))
    await assert.rejects(network.request('https://gist.github.com/secret-id.git/git-receive-pack',
        'POST', {}, Buffer.from('body'), '', fail), error =>
        /提交 Gist.*gist.github.com.*ERR_CONNECTION_RESET/.test(error.message) && !error.message.includes('secret-id'))
})
test('传输层保留二进制 Git 请求和响应，保留 304 状态', async () => {
    const body = Buffer.from([0,255,127])
    const session = electronFixture((req, options, sent) => {
        assert.equal(options.redirect, 'error')
        if (options.method === 'POST') assert.deepEqual(sent, body)
        const stream = Readable.from(sent ? [sent] : [])
        stream.statusCode = sent ? 200 : 304
        stream.headers = { etag: ['"v1"'] }
        req.emit('response', stream)
    })
    const url = 'https://gist.github.com/example'
    const result = await network.request(url, 'POST', {}, body, '', session)
    assert.deepEqual(result.bytes, body)
    const cached = await network.request(url, 'GET', {}, undefined, '', session)
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.etag, '"v1"')
})

test('真实 Git receive-pack 接受同步提交并拒绝两个设备同时写同一版本', async t => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tabby-sync-git-'))
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }))
    function git(args, input) {
        const res = spawnSync('git', args, { cwd: dir, input, windowsHide: true })
        assert.equal(res.status, 0, res.error?.message || String(res.stderr))
        return res.stdout
    }
    git(['init', '--bare', '.'])
    const blob = git(['hash-object', '-w', '--stdin'], 'first').toString().trim()
    const tree = git(['mktree'], '100644 blob ' + blob + '\t' + filename + '\n').toString().trim()
    const base = git(['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit-tree', tree, '-m', 'initial']).toString().trim()
    git(['update-ref', 'refs/heads/main', base])
    function receive(url, method, headers, body) {
        return { bytes: method === 'POST'
            ? git(['receive-pack', '--stateless-rpc', '.'], body)
            : git(['receive-pack', '--stateless-rpc', '--advertise-refs', '.']) }
    }
    const id = 'a'.repeat(32)
    const a = new Github('demo', receive)
    // B sees the same advertised ref. A completes after advertisement and before B sends its update.
    const b = new Github('demo', async (...args) => {
        if (args[1] === 'POST') await a.write(id, base, 'winner')
        return receive(...args)
    })
    await assert.rejects(b.write(id, base, 'stale'), /云端版本/)
    assert.equal(String(git(['show', 'main:' + filename])), 'winner')
    await assert.rejects(a.write(id, base, 'stale'), /云端版本/)
})
test('GitHub 适配器拒绝公开、混用和不完整的 Gist', async () => {
    const id = 'a'.repeat(32)
    const gist = { public: false, files: { [filename]: { content: 'fixture' } }, history: [{ version: 'f'.repeat(40) }] }
    const api = new Github('test', async () => ({ status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(gist)) }))
    assert.equal((await api.read(id)).content, 'fixture')
    assert.equal(filename, 'tabby-vault.json')
    gist.files[filename].content = '{\n  }'
    assert.equal((await api.read(id)).content, null)
    gist.public = true
    await assert.rejects(api.read(id))
    gist.public = false; gist.files.extra = {}
    await assert.rejects(api.read(id))
    delete gist.files.extra; gist.truncated = true
    await assert.rejects(api.read(id))
})
