'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('fs')
const os = require('os')
const path = require('path')
const { spawnSync } = require('child_process')
const { Github, filename } = require('../src/github')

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
