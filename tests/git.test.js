'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { Github, filename } = require('../src/github')
const network = require('../src/network')
const { EventEmitter } = require('events')
const { Readable } = require('stream')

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
    await assert.rejects(network.request('https://api.github.com/gists/secret-id',
        'PATCH', {}, '{}', '', fail), error =>
        /上传 Gist.*api.github.com.*ERR_CONNECTION_RESET/.test(error.message) && !error.message.includes('secret-id'))
})
test('传输层保留条件请求的 304 状态和 ETag', async () => {
    const session = electronFixture((req, options) => {
        assert.equal(options.redirect, 'error')
        const stream = Readable.from([])
        stream.statusCode = 304
        stream.headers = { etag: ['"v1"'] }
        req.emit('response', stream)
    })
    const cached = await network.request('https://api.github.com/gists/example', 'GET', {}, undefined, '', session)
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.etag, '"v1"')
})
test('上传只走 Gist REST，写前复核版本，返回新提交', async () => {
    const id = 'a'.repeat(32), base = 'b'.repeat(40), next = 'c'.repeat(40)
    const calls = []
    const api = new Github('fixture', async (url, method, headers, body) => {
        calls.push(method)
        assert.equal(url, 'https://api.github.com/gists/' + id)
        assert.equal(headers.Authorization, 'Bearer fixture')
        const upload = method === 'PATCH'
        if (upload) assert.deepEqual(JSON.parse(body), { files: { [filename]: { content: 'encrypted' } } })
        const gist = { public: false, files: { [filename]: { content: upload ? 'encrypted' : '{}' } },
            history: upload ? [{ version: next }, { version: base }] : [{ version: base }] }
        return { status: 200, headers: {}, bytes: Buffer.from(JSON.stringify(gist)) }
    })
    assert.equal(await api.write(id, base, 'encrypted'), next)
    await assert.rejects(api.write(id, next, 'stale'), /云端版本已变化/)
    assert.deepEqual(calls, ['GET', 'PATCH', 'GET'])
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
