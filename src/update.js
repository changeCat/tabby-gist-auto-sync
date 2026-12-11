'use strict'
const fs = require('fs/promises')
const path = require('path')
const { createHash } = require('crypto')
const { promisify } = require('util')
const execFile = promisify(require('child_process').execFile)
const { unzipSync } = require('fflate')
const { name, version } = require('../package.json')
const { stableTag, compareTags } = require('./version')
const { getReleaseFile } = require('./network')

const repository = 'changeCat/tabby-gist-auto-sync'
const latestURL = 'https://api.github.com/repos/' + repository + '/releases/latest'
const maxArchive = 32 * 1024 * 1024
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

const isNewer = (tag, current) => compareTags(tag, 'v' + current) > 0

async function checkReleasePage(current, readPage) {
    const base = 'https://github.com/' + repository + '/releases'
    const page = await readPage(base + '/latest')
    const head = page.split(/<\/head>/i, 1)[0]
    const href = /<meta\b[^>]*\bproperty="og:url"[^>]*\bcontent="([^"]+)"/i.exec(head)?.[1]
    const tag = href?.split('/').pop()
    if (!tag || !stableTag.test(tag) || new URL(href, base).href !== base + '/tag/' + tag) {
        throw new Error('无法从 GitHub 发布页确认正式版本。')
    }
    if (!isNewer(tag, current)) return null
    const assetPath = '/' + repository + '/releases/download/' + tag + '/' + name + '-' + tag.slice(1) + '.zip'
    const assets = await readPage(base + '/expanded_assets/' + tag)
    const rows = assets.match(/<li\b[^>]*>[\s\S]*?<\/li>/gi) || []
    const row = rows.find(item => item.includes('href="' + assetPath + '"'))
    const digest = row && /<clipboard-copy\b[^>]*\bvalue="(sha256:[a-f0-9]{64})"/i.exec(row)?.[1]
    if (!digest) throw new Error('发布页缺少该安装包的 SHA-256，请稍后重试。')
    return { version: tag.slice(1), url: 'https://github.com' + assetPath, digest }
}

async function checkUpdate(proxy, current = version, get = getReleaseFile) {
    let release
    try {
        const { bytes } = await get(latestURL, proxy)
        release = JSON.parse(bytes)
    } catch (error) {
        if (error.status !== 403 && error.status !== 429) throw error
        return checkReleasePage(current, async url => (await get(url, proxy, 'page')).bytes.toString('utf8'))
    }
    const tag = release.tag_name
    if (release.draft || release.prerelease || !stableTag.test(tag)) throw new Error('GitHub 返回的插件正式版本无效。')
    if (!isNewer(tag, current)) return null
    const filename = name + '-' + tag.slice(1) + '.zip'
    const asset = release.assets?.find(item => item.name === filename && item.state === 'uploaded')
    const url = 'https://github.com/' + repository + '/releases/download/' + tag + '/' + filename
    if (asset?.browser_download_url !== url || !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
        !Number.isSafeInteger(asset.size) || asset.size <= 0 || asset.size > maxArchive) {
        throw new Error('该版本缺少可校验的插件安装包，请稍后重新检查。')
    }
    return { version: tag.slice(1), url, size: asset.size, digest: asset.digest }
}

async function readManifest(directory) {
    return JSON.parse((await fs.readFile(path.join(directory, 'package.json'), 'utf8')).replace(/^\uFEFF/, ''))
}

async function installUpdate(plugins, release, proxy, get = getReleaseFile, runningDir = path.resolve(__dirname, '..')) {
    const target = path.join(plugins, 'node_modules', name)
    if (!(await fs.lstat(target)).isDirectory() || await fs.realpath(target) !== await fs.realpath(runningDir)) {
        throw new Error('当前运行的插件来自其他位置，请在原安装目录更新。')
    }
    const { bytes } = await get(release.url, proxy, true)
    if ((release.size !== undefined && bytes.length !== release.size) || 'sha256:' + sha256(bytes) !== release.digest) {
        throw new Error('安装包 SHA-256 校验失败，请重新检查更新。')
    }
    const filename = name + '.tgz'
    const payload = unzipSync(bytes, { filter: entry => entry.name === filename && entry.originalSize <= maxArchive })[filename]
    if (!payload?.length) throw new Error('发布包缺少插件安装文件。')

    // Use the manual installers' lock and content-addressed npm dependency cache.
    const stage = path.join(plugins, '.gist-sync-installing')
    const incoming = path.join(stage, 'package')
    const previous = path.join(stage, 'previous')
    const archive = path.join(stage, filename)
    await fs.mkdir(stage).catch(error => {
        if (error.code === 'EEXIST') throw new Error('已有插件安装任务，请稍后重试。')
        throw error
    })
    let preserveBackup = false
    try {
        const installed = await readManifest(target)
        if (installed.name !== name || !stableTag.test('v' + installed.version)) throw new Error('已安装的插件信息无效。')
        if (compareTags('v' + release.version, 'v' + installed.version) <= 0) return installed.version
        await fs.writeFile(archive, payload)
        const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot, 'System32', 'tar.exe') : '/usr/bin/tar'
        await execFile(tar, ['-xzf', archive, '-C', stage], { windowsHide: true })
        const manifest = await readManifest(incoming)
        if (manifest.name !== name || manifest.version !== release.version || manifest.main !== 'dist/index.js') {
            throw new Error('安装包与所选插件版本不一致。')
        }
        for (const file of ['dist/index.js', 'dist/sync.js', 'dist/model.js', 'dist/github.js', 'node_modules/js-yaml/package.json', 'node_modules/argparse/package.json']) {
            if (!(await fs.stat(path.join(incoming, file))).isFile()) throw new Error('插件安装包不完整。')
        }
        const root = await readManifest(plugins).catch(error => {
            if (error.code === 'ENOENT') return {}
            throw error
        })
        if (!root || typeof root !== 'object' || Array.isArray(root) ||
            (root.dependencies !== undefined && (!root.dependencies || typeof root.dependencies !== 'object' || Array.isArray(root.dependencies)))) {
            throw new Error('Tabby 插件清单格式无效。')
        }
        const cached = '.gist-sync-packages/' + sha256(payload) + '.tgz'
        root.dependencies = { ...root.dependencies, [name]: 'file:' + cached }
        const draft = path.join(stage, 'manifest.json')
        await fs.writeFile(draft, JSON.stringify(root, null, 2) + '\n')
        await fs.mkdir(path.dirname(path.join(plugins, cached)), { recursive: true })
        await fs.rename(archive, path.join(plugins, cached))
        await fs.rename(target, previous)
        preserveBackup = true
        try {
            await fs.rename(incoming, target)
            try {
                await fs.rename(draft, path.join(plugins, 'package.json'))
            } catch (error) {
                await fs.rename(target, incoming)
                throw error
            }
        } catch (error) {
            await fs.rename(previous, target)
            preserveBackup = false
            throw error
        }
        preserveBackup = false
        return release.version
    } finally {
        if (!preserveBackup) await fs.rm(stage, { recursive: true, force: true })
    }
}

module.exports = { checkUpdate, installUpdate }
