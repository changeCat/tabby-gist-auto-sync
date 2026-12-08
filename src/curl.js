'use strict'
const { spawn } = require('child_process')
const fs = require('fs').promises
const path = require('path')
const os = require('os')
const { maxFile } = require('./model')

// Pass the secret Gist URL and Authorization header through stdin.
function executeCurl(args, config) {
    return new Promise((resolve, reject) => {
        const exe = path.join(process.env.SystemRoot, 'System32', 'curl.exe')
        const child = spawn(exe, args, { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] })
        const chunks = []
        let size = 0
        child.on('error', () => reject(new Error('无法启动 Windows 系统 curl。')))
        child.stdin.on('error', () => { /* close reports the transfer result */ })
        child.stdout.on('data', bytes => {
            size += bytes.length
            if (size > maxFile + 1024 * 1024) {
                child.kill()
                reject(new Error('Gist 响应过大。'))
            } else chunks.push(bytes)
        })
        child.on('close', code => {
            if (code !== 0) reject(new Error('Windows 直连 gist.github.com 失败（curl ' + code + '）。'))
            else resolve(Buffer.concat(chunks))
        })
        child.stdin.end(config)
    })
}

async function curlGit(url, method, headers, body, execute = executeCurl) {
    const args = ['--disable', '--silent', '--http1.1', '--proto', '=https', '--noproxy', '*',
        '--connect-timeout', '10', '--max-time', '30', '--request', method,
        '--user-agent', 'Tabby-Gist-Auto-Sync', '--config', '-', '--write-out', '\n%{http_code}']
    function quote(value) {
        if (/[\x00-\x1f\x7f]/.test(value)) throw new Error('Git 请求参数无效。')
        return '"' + value.replace(/["\\]/g, '\\$&') + '"'
    }
    const config = ['url = ' + quote(url), ...Object.entries(headers).map(([key, value]) =>
        'header = ' + quote(key + ': ' + value))].join('\n') + '\n'
    let dir
    try {
        if (body !== undefined) {
            // Only the already encrypted Git pack is staged. Keep stdin for credentials.
            dir = await fs.mkdtemp(path.join(os.tmpdir(), 'tabby-gist-pack-'))
            const pack = path.join(dir, 'request.pack')
            await fs.writeFile(pack, body, { flag: 'wx', mode: 0o600 })
            args.push('--data-binary', '@' + pack)
        }
        const output = await execute(args, config)
        const trailer = output.subarray(-4).toString('ascii')
        if (!/^\n\d{3}$/.test(trailer)) throw new Error('Windows 直连返回了无效的 HTTP 状态。')
        const status = Number(trailer.trim())
        if (status < 200 || status >= 300) throw new Error('Windows 直连 gist.github.com 返回 HTTP ' + status + '。')
        return { status, bytes: output.subarray(0, -4), headers: {} }
    } finally {
        if (dir) await fs.rm(dir, { recursive: true, force: true })
    }
}
module.exports = { curlGit }
