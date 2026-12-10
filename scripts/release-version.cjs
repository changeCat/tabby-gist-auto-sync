const { execFileSync } = require('node:child_process')
const { appendFileSync, readFileSync } = require('node:fs')
const { join } = require('node:path')
const { isDeepStrictEqual } = require('node:util')

const stableTag = /^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/

function compareTags (a, b) {
    const left = a.slice(1).split('.').map(Number)
    const right = b.slice(1).split('.').map(Number)
    return left[0] - right[0] || left[1] - right[1] || left[2] - right[2]
}

function releaseTag (tags, tagsAtCommit, requested = '') {
    if (requested && !stableTag.test(requested)) { throw Error('请使用 vX.Y.Z 格式的发布标签') }
    const existing = tagsAtCommit.filter(tag => stableTag.test(tag)).sort(compareTags).at(-1)
    if (existing) {
        if (requested && requested !== existing) { throw Error('该提交已有版本 ' + existing) }
        return existing
    }
    const latest = tags.filter(tag => stableTag.test(tag)).sort(compareTags).at(-1)
    if (!latest) {
        const first = 'v' + require('../package.json').version
        if (requested && requested !== first) { throw Error('首次发布使用项目版本 ' + first) }
        return first
    }
    if (requested) {
        if (compareTags(requested, latest) <= 0) { throw Error('指定版本必须高于 ' + latest) }
        return requested
    }
    const [major, minor, patch] = latest.split('.')
    return [major, minor, Number(patch) + 1].join('.')
}

function git (cwd, ...args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
}

// Building stamps only the project's own version fields. Rebuilding that same
// checkout must still recognize its published tag.
function hasLocalChanges (cwd) {
    const manifests = ['package.json', 'package-lock.json']
    const otherChanges = git(cwd, 'status', '--porcelain', '--', '.', ...manifests.map(name => ':(exclude)' + name))
    if (otherChanges) return true
    return manifests.some(name => {
        const committed = JSON.parse(git(cwd, 'show', 'HEAD:' + name))
        const current = JSON.parse(readFileSync(join(cwd, name), 'utf8'))
        current.version = committed.version
        if (current.packages?.[''] && committed.packages?.['']) {
            current.packages[''].version = committed.packages[''].version
        }
        return !isDeepStrictEqual(current, committed)
    })
}

function buildVersion (cwd, requested = '') {
    const refs = git(cwd, 'ls-remote', '--tags', 'origin', 'v*')
    const head = git(cwd, 'rev-parse', 'HEAD')
    const tags = [], tagsAtHead = []
    for (const line of refs.split(/\r?\n/)) {
        const match = /^(\S+)\s+refs\/tags\/(v[\d.]+)(?:\^\{\})?$/.exec(line)
        if (!match || !stableTag.test(match[2])) continue
        tags.push(match[2])
        if (match[1] === head) tagsAtHead.push(match[2])
    }
    const existing = tagsAtHead.length && !hasLocalChanges(cwd) ? tagsAtHead : []
    return releaseTag(tags, existing, requested).slice(1)
}

function stampVersion () {
    const cwd = join(__dirname, '..')
    const version = process.env.TABBY_BUILD_VERSION ?? buildVersion(cwd)
    if (!stableTag.test('v' + version)) throw Error('无效构建版本 ' + version)
    if (require('../package.json').version !== version) {
        execFileSync(process.execPath, [process.env.npm_execpath, 'version', version,
            '--no-git-tag-version', '--allow-same-version', '--ignore-scripts'], { cwd, stdio: 'inherit' })
    }
    console.log('构建版本 v' + version)
    return version
}

if (require.main === module) {
    if (process.argv.includes('--stamp')) {
        stampVersion()
    } else {
        const version = buildVersion(join(__dirname, '..'), process.env.REQUESTED_TAG?.trim())
        if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'version=' + version + '\n')
        console.log('发布版本 v' + version)
    }
}

module.exports = { releaseTag, buildVersion, stampVersion }
