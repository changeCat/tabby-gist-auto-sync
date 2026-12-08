'use strict'

const { maxFile } = require('./model')
const { createHash } = require('crypto')
const { curlGit } = require('./curl')
const proxySessions = new Map()

function proxyAddress(input = '') {
    if (!input.trim()) return ''
    let url
    try { url = new URL(input.trim()) } catch {}
    if (!url || !['http:', 'https:', 'socks5:'].includes(url.protocol) || !url.hostname ||
        url.username || url.password || (url.pathname && url.pathname !== '/') || url.search || url.hash) {
        throw new Error('请填写代理地址，例如 http://127.0.0.1:10808 或 socks5://127.0.0.1:1080。')
    }
    return url.protocol + '//' + url.host
}

async function networkSession(address, electron) {
    if (!address) return electron.getCurrentWebContents().session
    if (!proxySessions.has(address)) {
        const key = createHash('sha256').update(address).digest('hex')
        const session = electron.session.fromPartition('tabby-gist-' + key)
        const ready = session.setProxy({ mode: 'fixed_servers', proxyRules: address })
            .then(() => session).catch(error => { proxySessions.delete(address); throw error })
        proxySessions.set(address, ready)
    }
    return proxySessions.get(address)
}

async function request(url, method, headers, body, address, electron = require('@electron/remote')) {
    const dest = new URL(url)
    const stage = method === 'POST' ? '提交 Gist' : dest.hostname === 'api.github.com' ? '读取 Gist' :
        dest.hostname === 'gist.githubusercontent.com' ? '下载存档' : '读取 Git 分支'
    const label = stage + '（' + dest.hostname + '）'
    const session = await networkSession(proxyAddress(address), electron)
    const req = electron.net.request({ url: dest.href, method, session, redirect: 'error', credentials: 'omit',
        cache: 'no-store', headers: { 'User-Agent': 'Tabby-Gist-Auto-Sync', ...headers } })
    let timer
    try {
        return await new Promise((resolve, reject) => {
            const fail = reason => {
                const error = new Error(label + '失败：' + reason + '。请检查本机网络或插件的同步代理。')
                error.code = reason
                reject(error)
            }
            const onError = e => fail(String(e?.message || e).match(/(?:net::)?ERR_[A-Z_]+|ECONNRESET/)?.[0] || '连接中断')
            timer = setTimeout(() => { fail('连接超时'); req.abort() }, 30000)
            req.on('error', onError)
            req.on('response', res => {
                const chunks = []
                let size = 0
                const status = res.statusCode
                const etag = res.headers.etag
                res.on('error', onError)
                res.on('aborted', () => fail('连接中断'))
                res.on('end', () => {
                    if ((status < 200 || status >= 300) && status !== 304) {
                        reject(new Error(label + '返回 HTTP ' + status + '，请检查令牌权限、Gist ID 或请求限额。'))
                    } else resolve({ bytes: Buffer.concat(chunks), headers: { etag: Array.isArray(etag) ? etag[0] : etag }, status })
                })
                res.on('data', chunk => {
                    size += chunk.length
                    if (size <= maxFile + 1024 * 1024) chunks.push(Buffer.from(chunk))
                    else { reject(new Error(label + '响应过大。')); req.abort() }
                })
            })
            req.end(body)
        })
    } finally { clearTimeout(timer) }
}

async function windowsDirect(url) {
    if (process.platform !== 'win32') return false
    const session = require('@electron/remote').getCurrentWebContents().session
    return await session.resolveProxy(url) === 'DIRECT'
}

function createTransport(proxy, primary = request, native = curlGit, direct = windowsDirect) {
    let nativePost
    return async (url, method, headers, body) => {
        if (method === 'POST' && url === nativePost) {
            nativePost = undefined
            // Respect a system proxy change between discovery and upload.
            if (await direct(url)) return native(url, method, headers, body)
        }
        try {
            return await primary(url, method, headers, body, proxy)
        } catch (error) {
            const dest = new URL(url)
            const reset = ['net::ERR_CONNECTION_RESET', 'ERR_CONNECTION_RESET', 'ECONNRESET'].includes(error.code)
            if (!reset || proxy || method !== 'GET' || dest.origin !== 'https://gist.github.com' ||
                !/^\/[a-f\d]{20,64}\.git\/info\/refs$/i.test(dest.pathname) ||
                dest.search !== '?service=git-receive-pack' || !await direct(dest.href)) throw error
            const result = await native(dest.href, method, headers, body)
            nativePost = new URL('../git-receive-pack', dest).href
            return result
        }
    }
}
module.exports = { request, proxyAddress, createTransport }
