const { test } = require('node:test')
const assert = require('node:assert/strict')
const { releaseTag, buildVersion } = require('../scripts/release-version.cjs')

test('the first push uses the project version', () => {
    const first = 'v' + require('../package.json').version
    assert.equal(releaseTag([], []), first)
    assert.equal(releaseTag([], [], first), first)
    assert.throws(() => releaseTag([], [], first === 'v1.0.0' ? 'v2.0.0' : 'v1.0.0'), /首次发布/)
})

test('one subsequent push takes one patch number from stable Git tags', () => {
    const history = ['v0.0.8', 'v0.0.10', 'v0.0.9', 'v1.0.0-beta.1', 'experimental']
    assert.equal(releaseTag(history, []), 'v0.0.11')
    assert.equal(releaseTag(['v0.1.0'], []), 'v0.1.1')
})

test('reruns retain their commit version, including after a later release', () => {
    assert.equal(releaseTag(['v0.1.0', 'v0.1.1'], ['v0.1.0']), 'v0.1.0')
    assert.throws(() => releaseTag(['v0.1.0'], ['v0.1.0'], 'v0.2.0'), /已有版本/)
})

test('manual releases may choose a newer stable tag', () => {
    assert.equal(releaseTag(['v0.1.0'], [], 'v0.2.0'), 'v0.2.0')
    assert.throws(() => releaseTag(['v0.1.0'], [], 'v0.1.0'), /高于/)
    assert.throws(() => releaseTag([], [], 'next'), /格式/)
})

test('本地改动预览下一版，提交后 CI 一致，发布后重复构建复用该版本', t => {
    const fs = require('node:fs')
    const { tmpdir } = require('node:os')
    const path = require('node:path')
    const { execFileSync } = require('node:child_process')
    const root = fs.mkdtempSync(path.join(tmpdir(), 'tabby-build-version-'))
    t.after(() => fs.rmSync(root, { recursive: true, force: true }))
    const remote = path.join(root, 'remote.git'), cwd = path.join(root, 'work')
    fs.mkdirSync(cwd)
    const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.org',
        '-c', 'commit.gpgsign=false', '-c', 'tag.gpgSign=false', ...args], { cwd, stdio: 'pipe' })
    const write = (file, data) => fs.writeFileSync(path.join(cwd, file), JSON.stringify(data))
    git('init', '--bare', remote)
    git('init')
    git('remote', 'add', 'origin', remote)
    write('package.json', { name: 'fixture', version: '0.1.0' })
    write('package-lock.json', { version: '0.1.0', packages: { '': { version: '0.1.0' } } })
    git('add', '.')
    git('commit', '-m', 'first')
    git('tag', '-a', 'v1.2.3', '-m', 'published')
    git('push', 'origin', 'refs/tags/v1.2.3')
    git('tag', 'v9.9.9')
    assert.equal(buildVersion(cwd), '1.2.3')
    write('package.json', { name: 'fixture', version: '1.2.3' })
    write('package-lock.json', { version: '1.2.3', packages: { '': { version: '1.2.3' } } })
    assert.equal(buildVersion(cwd), '1.2.3')
    write('package.json', { name: 'fixture', version: '1.2.3', description: 'changed' })
    assert.equal(buildVersion(cwd), '1.2.4')
    write('package.json', { name: 'fixture', version: '1.2.4' })
    write('feature.js', 'new file')
    assert.equal(buildVersion(cwd), '1.2.4')
    git('add', '.')
    git('commit', '-m', 'feature')
    assert.equal(buildVersion(cwd), '1.2.4')
    git('push', 'origin', 'HEAD:refs/tags/v1.2.4')
    assert.equal(buildVersion(cwd), '1.2.4')
})
