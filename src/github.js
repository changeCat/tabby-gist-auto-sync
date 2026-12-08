'use strict'
const { maxFile } = require('./model')
const { request } = require('./network')
const filename = 'tabby-vault.json'

function describe(gist) {
    const file = gist.files?.[filename], head = gist.history?.[0]?.version
    if (gist.public !== false || !file || gist.truncated || Object.keys(gist.files).length !== 1 ||
        !/^[0-9a-f]{40}$/.test(head)) throw new Error('请使用仅含 tabby-vault.json 的 Secret Gist，新建时填写空对象 {}。')
    if (file.size > maxFile) throw new Error('Gist 存档过大。')
    return { file, head }
}

class Github {
    constructor(token, transport, proxy = '') {
        this.token = token
        this.request = transport || ((url, method, headers, body) => request(url, method, headers, body, proxy))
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
        const { file, head } = describe(JSON.parse(res.bytes))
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
        const path = '/' + this.id(id)
        const latest = describe(JSON.parse((await this.api(path)).bytes))
        if (latest.head !== expected) throw new Error('云端版本已变化，本次写入已取消。请重新检查同步。')
        const response = await this.api(path, 'PATCH', { files: { [filename]: { content } } })
        const gist = JSON.parse(response.bytes)
        const { file, head } = describe(gist)
        if (head === expected || (!file.truncated && file.content !== content)) {
            throw new Error('未能确认上传后的版本，请重新检查同步。')
        }
        if (gist.history[1] && gist.history[1].version !== expected) {
            throw new Error('上传期间另一台设备也写入了 Gist，请检查 Gist 修订历史和两端配置。')
        }
        return head
    }
}
module.exports = { Github, filename }
