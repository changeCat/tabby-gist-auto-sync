'use strict'
const https = require('https')
const { createHash } = require('crypto')
const { deflateSync } = require('zlib')
const { maxFile } = require('./model')
const filename = 'tabby-vault.json'
const sha = bytes => createHash('sha1').update(bytes).digest()
const stale = () => new Error('云端版本已变化，本次写入已取消。请重新检查同步。')

function request(url, method, headers, body) {
    return new Promise((resolve, reject) => {
        const req = https.request(url, { method, headers: { 'User-Agent': 'Tabby-Gist-Auto-Sync', ...headers } }, res => {
            const chunks = []
            let size = 0
            res.on('error', reject)
            res.on('data', chunk => {
                size += chunk.length
                if (size > maxFile + 1024 * 1024) req.destroy(new Error('GitHub 返回的数据过大。'))
                else chunks.push(chunk)
            })
            res.on('end', () => {
                if (res.statusCode >= 200 && res.statusCode < 300 || res.statusCode === 304) {
                    resolve({ bytes: Buffer.concat(chunks), headers: res.headers, status: res.statusCode })
                } else {
                    reject(new Error('GitHub HTTP ' + res.statusCode + '，请检查令牌权限、Gist ID 或请求限额。'))
                }
            })
        })
        const timeout = setTimeout(() => req.destroy(new Error('连接 GitHub 超时。')), 30000)
        req.on('close', () => clearTimeout(timeout))
        req.on('error', reject)
        req.end(body)
    })
}
function packet(bytes) {
    return Buffer.concat([Buffer.from((bytes.length + 4).toString(16).padStart(4, '0')), bytes])
}
function lines(buffer) {
    const out = []
    for (let i = 0; i < buffer.length;) {
        const header = buffer.toString('ascii', i, i + 4)
        const n = parseInt(header, 16)
        if (!/^[a-f0-9]{4}$/i.test(header) || n && n < 4 || i + n > buffer.length) throw new Error('Git 响应格式异常。')
        if (n) out.push(buffer.toString('utf8', i + 4, i + n).replace(/\n$/, ''))
        i += n || 4
    }
    return out
}
function gitObject(type, code, bytes) {
    const id = sha(Buffer.concat([Buffer.from(type + ' ' + bytes.length + '\0'), bytes]))
    const header = [code << 4 | bytes.length & 15]
    for (let n = Math.floor(bytes.length / 16); n; n = Math.floor(n / 128)) {
        header[header.length - 1] |= 128
        header.push(n & 127)
    }
    return { id, packed: Buffer.concat([Buffer.from(header), deflateSync(bytes)]) }
}
function updateBody(old, ref, content) {
    const blob = gitObject('blob', 3, Buffer.from(content))
    const tree = gitObject('tree', 2, Buffer.concat([Buffer.from('100644 ' + filename + '\0'), blob.id]))
    const author = 'Tabby Sync <tabby@users.noreply.github.com> ' + Math.floor(Date.now() / 1000) + ' +0000'
    const commit = gitObject('commit', 1, Buffer.from([
        'tree ' + tree.id.toString('hex'), 'parent ' + old, 'author ' + author, 'committer ' + author, '', 'Sync Tabby configuration', ''
    ].join('\n')))
    const head = commit.id.toString('hex')
    const header = Buffer.alloc(12)
    header.write('PACK'); header.writeUInt32BE(2, 4); header.writeUInt32BE(3, 8)
    const pack = Buffer.concat([header, blob.packed, tree.packed, commit.packed])
    const command = packet(Buffer.from(old + ' ' + head + ' ' + ref + '\0report-status\n'))
    return { head, bytes: Buffer.concat([command, Buffer.from('0000'), pack, sha(pack)]) }
}
class Github {
    constructor(token, transport = request) {
        this.token = token
        this.request = transport
    }
    api(path, method = 'GET', body, headers = {}) {
        return this.request('https://api.github.com/gists' + path, method, {
            Authorization: 'Bearer ' + this.token, Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json', ...headers
        }, body && JSON.stringify(body))
    }
    id(value) {
        if (!/^[0-9a-f]{20,64}$/i.test(value)) throw new Error('请输入 Gist ID。')
        return value
    }
    async read(id, etag) {
        const res = await this.api('/' + this.id(id), 'GET', undefined, etag ? { 'If-None-Match': etag } : {})
        if (res.status === 304) return null
        const gist = JSON.parse(res.bytes)
        const file = gist.files?.[filename], head = gist.history?.[0]?.version
        if (gist.public !== false || !file || gist.truncated || Object.keys(gist.files).length !== 1 ||
            !/^[0-9a-f]{40}$/.test(head)) throw new Error('请使用仅含 tabby-vault.json 的 Secret Gist，新建时填写空对象 {}。')
        if (file.size > maxFile) throw new Error('Gist 存档过大。')
        let content = file.content
        if (file.truncated) {
            const raw = new URL(file.raw_url)
            if (raw.origin !== 'https://gist.githubusercontent.com' || !raw.pathname.includes('/' + id + '/raw/')) throw new Error('原始存档地址异常。')
            content = (await this.request(raw, 'GET', {})).bytes.toString()
        }
        if (typeof content !== 'string') throw new Error('无法读取 Gist 文件内容。')
        return { head, content: /^\s*\{\s*\}\s*$/.test(content) ? null : content, etag: res.headers.etag }
    }
    async write(id, expected, content) {
        const git = 'https://gist.github.com/' + this.id(id) + '.git'
        const auth = { Authorization: 'Basic ' + Buffer.from('x-access-token:' + this.token).toString('base64') }
        const ad = await this.request(git + '/info/refs?service=git-receive-pack', 'GET', auth)
        const refs = lines(ad.bytes).filter(x => /^[0-9a-f]{40} refs\/heads\//.test(x))
        if (refs.length !== 1 || !refs[0].split('\0')[1]?.split(' ').includes('report-status')) throw new Error('无法获取可写的 Gist 分支。')
        if (refs[0].slice(0, 40) !== expected) throw stale()
        const ref = refs[0].slice(41).split('\0')[0]
        const next = updateBody(expected, ref, content)
        const result = await this.request(git + '/git-receive-pack', 'POST', {
            ...auth, 'Content-Type': 'application/x-git-receive-pack-request', Accept: 'application/x-git-receive-pack-result'
        }, next.bytes)
        const status = lines(result.bytes)
        if (!status.includes('unpack ok') || !status.includes('ok ' + ref)) throw stale()
        return next.head
    }
}
module.exports = { Github, filename }
