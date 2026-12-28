'use strict'
const { hash } = require('./model')

// Tabby identifies a saved login by its endpoint, not by the profile ID.
function loginKey({ host, port, user }) {
    if (typeof host !== 'string' || !host.trim() || typeof user !== 'string' || !user.trim() ||
        !Number.isInteger(port) || port < 1 || port > 65535) return null
    return JSON.stringify([host, port, user])
}

function logins(data, profiles) {
    const result = new Map()
    for (const profile of data.profiles ?? []) {
        if (profile.type !== 'ssh' || profile.isBuiltin || profile.isTemplate) continue
        const { host, port, user } = profiles.getConfigProxyForProfile(profile).options
        const options = { host, port, user }
        const key = loginKey(options)
        if (key) result.set(key, options)
    }
    return result
}

async function vaultStorage(vault, accounts, automatic) {
    if (automatic && !vault.isOpen()) return null
    const store = vault.store
    const content = await vault.load()
    if (!content) throw new Error('Vault 不可用')
    // Match only explicit host entries. Tabby's generic lookup can also
    // return a vault-wide fallback password for a user on any host.
    const saved = new Map()
    for (const secret of content.secrets) {
        if (secret.type !== 'ssh:password') continue
        const key = loginKey(secret.key)
        if (accounts.has(key)) saved.set(key, secret.value)
    }
    return {
        saved,
        async write(changes) {
            if (store !== vault.store) throw new Error('Vault 已变化')
            const secrets = content.secrets.filter(s => s.type !== 'ssh:password' || !changes.has(loginKey(s.key)))
            for (const [key, value] of changes) {
                secrets.push({ type: 'ssh:password', key: accounts.get(key), value })
            }
            // Save once so concurrent per-profile updates cannot replace one another.
            await vault.save({ ...content, secrets })
        }
    }
}

async function keychainStorage(storage, accounts) {
    const saved = new Map()
    for (const [key, options] of accounts) {
        const value = await storage.loadPassword({ options })
        if (typeof value === 'string') saved.set(key, value)
    }
    return {
        saved,
        async write(changes) {
            for (const [key, value] of changes) {
                const profile = { options: accounts.get(key) }
                const current = await storage.loadPassword(profile)
                if ((current ?? undefined) !== saved.get(key)) throw new Error('本机密码已变化')
                await storage.savePassword(profile, value)
            }
        }
    }
}

function tabbyPasswords(getProfiles, getVault, getKeychain) {
    return async (data, automatic) => {
        const accounts = logins(data, getProfiles())
        if (!accounts.size) return { accounts, saved: new Map() }
        const vault = getVault()
        const storage = vault.isEnabled()
            ? await vaultStorage(vault, accounts, automatic)
            : await keychainStorage(getKeychain(), accounts)
        return storage && { accounts, ...storage }
    }
}

// The password set lives outside config snapshots, diffs and conflict editors.
// Missing entries never delete passwords on another device.
function planPasswords({ accounts, saved }, remote, previous, policy) {
    const cloud = new Map(Object.entries(remote ?? {}))
    const downloads = new Map(), base = new Map()
    let uploads = 0
    for (const key of accounts.keys()) {
        const local = saved.get(key), other = cloud.get(key), before = previous?.[key]
        const localHash = local === undefined ? undefined : hash(local)
        const cloudHash = other === undefined ? undefined : hash(other)
        if (local === other) {
            if (local !== undefined) base.set(key, localHash)
            continue
        }
        const forced = policy === 'push' || policy === 'pull'
        if ((policy === 'push' && local === undefined) || (policy === 'pull' && other === undefined) ||
            (!forced && before !== undefined && (local === undefined || other === undefined))) {
            if (before !== undefined) base.set(key, before)
            continue
        }
        if (!forced && localHash !== before && cloudHash !== before) {
            throw new Error('两端 SSH 登录密码不同，请选择强制上传或强制下载来确定使用哪一端。')
        }
        if (policy === 'push' || (!forced && cloudHash === before)) {
            cloud.set(key, local)
            base.set(key, localHash)
            uploads++
        } else {
            downloads.set(key, other)
            base.set(key, cloudHash)
        }
    }
    return { uploads, downloads, passwords: Object.fromEntries(cloud), base: Object.fromEntries(base) }
}

module.exports = { tabbyPasswords, planPasswords }
