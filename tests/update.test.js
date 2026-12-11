'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const { Readable } = require('node:stream')
const { checkUpdate } = require('../src/update')
const { getReleaseFile } = require('../src/network')

const name = 'tabby-gist-auto-sync-0.1.10.zip'
const url = 'https://github.com/changeCat/tabby-gist-auto-sync/releases/download/v0.1.10/' + name
const asset = { name, state: 'uploaded', digest: 'sha256:' + 'a'.repeat(64), size: 42, browser_download_url: url }

test('限流时从正式发布页检查，只接受匹配 ZIP 的 SHA-256', async () => {
    const base = 'https://github.com/changeCat/tabby-gist-auto-sync/releases'
    const latest = base + '/latest'
    const assets = base + '/expanded_assets/v0.1.10'
    const page = '<head><meta property="og:url" content="/changeCat/tabby-gist-auto-sync/releases/tag/v0.1.10"></head>'
    const checksum = '<clipboard-copy value="' + asset.digest + '"></clipboard-copy>'
    const zip = '<a href="' + new URL(url).pathname + '">ZIP</a>'
    const other = '<li><a href="/other.zip">Other</a>' + checksum + '</li>'
    let rows = other + '<li>' + zip + checksum + '</li>'
    let status = 403
    const calls = []
    const get = async (endpoint, proxy, kind) => {
        if (endpoint.startsWith('https://api.github.com/')) throw Object.assign(new Error('HTTP ' + status), { status })
        assert.equal(proxy, 'http://localhost:8080')
        assert.equal(kind, 'page')
        calls.push(endpoint)
        assert.ok(endpoint === latest || endpoint === assets)
        const bytes = Buffer.from(endpoint === latest ? page : rows)
        return { bytes }
    }
    const check = current => checkUpdate('http://localhost:8080', current, get)
    assert.deepEqual(await check('0.0.1'), { version: '0.1.10', url, digest: asset.digest })
    assert.deepEqual(calls, [latest, assets])
    calls.length = 0
    status = 429
    assert.equal(await check('0.1.10'), null)
    assert.deepEqual(calls, [latest])
    rows = other + '<li>' + zip + '</li>'
    await assert.rejects(check('0.0.1'), /SHA-256/)
    status = 500
    await assert.rejects(check('0.0.1'), /HTTP 500/)
})

function check(current, overrides = {}) {
    return checkUpdate('http://localhost:8080', current, async (endpoint, proxy) => {
        assert.equal(endpoint, 'https://api.github.com/repos/changeCat/tabby-gist-auto-sync/releases/latest')
        assert.equal(proxy, 'http://localhost:8080')
        return { bytes: Buffer.from(JSON.stringify({ tag_name: 'v0.1.10', assets: [asset], ...overrides })) }
    })
}

test('检查正式版按数字比较，跳过相同版本和降级', async () => {
    assert.deepEqual(await check('0.1.9'), { version: '0.1.10', url, size: 42, digest: asset.digest })
    assert.equal(await check('0.1.10'), null)
    assert.equal(await check('0.2.0'), null)
    for (const overrides of [{ draft: true }, { prerelease: true }, { tag_name: 'v1.0.0-beta' }]) {
        await assert.rejects(check('0.1.9', overrides), /正式版本/)
    }
})

test('只有本仓库内名称匹配且有摘要的发布包可以安装', async () => {
    for (const assets of [[], [{ ...asset, digest: null }], [{ ...asset, state: 'new' }],
        [{ ...asset, size: 0 }], [{ ...asset, browser_download_url: 'https://example.com/package.zip' }]]) {
        await assert.rejects(check('0.1.9', { assets }), /安装包/)
    }
})

test('发布请求无凭据，仅下载发布包时允许 GitHub 重定向', async () => {
    for (const download of [false, true]) {
        const session = {}
        const electron = { getCurrentWebContents: () => ({ session }), net: { request(options) {
            assert.equal(options.session, session)
            assert.equal(options.credentials, 'omit')
            assert.equal(options.headers.Authorization, undefined)
            assert.equal(options.redirect, download ? 'follow' : 'error')
            const req = new EventEmitter()
            req.end = () => {
                const response = Readable.from([Buffer.from('ok')])
                response.statusCode = 200
                response.headers = {}
                req.emit('response', response)
            }
            return req
        } } }
        assert.equal((await getReleaseFile(url, '', download, electron)).bytes.toString(), 'ok')
    }
})
