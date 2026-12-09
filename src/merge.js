'use strict'
const { isDeepStrictEqual: same } = require('util')
const object = v => v !== null && typeof v === 'object' && !Array.isArray(v)
function keyed(items) {
    return Array.isArray(items) && items.every(x => object(x) && typeof x.id === 'string') &&
        items.length === new Set(items.map(x => x.id)).size
}
// Configurations are JSON-shaped. Undefined represents an absent field or a deleted entry.
function merge(base, local, cloud, choices = {}) {
    const conflicts = []
    function choose(path, original, left, right) {
        const key = JSON.stringify(path)
        const resolution = choices[key]
        if (resolution?.side === 'local') return left
        if (resolution?.side === 'cloud') return right
        if (resolution?.side === 'custom') return JSON.parse(resolution.text)
        conflicts.push({ key, path, original, left, right })
        return left
    }
    function visit(path, original, left, right) {
        if (same(left, right)) return left
        if (same(original, left)) return right
        if (same(original, right)) return left
        if (object(left) && object(right) && (original === undefined || object(original))) {
            const pairs = []
            for (const k of new Set([...Object.keys(left), ...Object.keys(right)])) {
                const field = o => o && Object.hasOwn(o, k) ? o[k] : undefined
                const v = visit([...path, k], field(original), field(left), field(right))
                if (v !== undefined) pairs.push([k, v])
            }
            return Object.fromEntries(pairs)
        }
        if (keyed(left) && keyed(right) && (original === undefined || keyed(original))) {
            const map = rows => new Map(rows.map(x => [x.id, x]))
            const before = map(original || []), a = map(left), b = map(right)
            const common = [...before.keys()].filter(k => a.has(k) && b.has(k))
            const present = new Set(common)
            const orderA = [...a.keys()].filter(k => present.has(k))
            const orderB = [...b.keys()].filter(k => present.has(k))
            if (!same(orderA, common) && !same(orderB, common) && !same(orderA, orderB)) {
                return choose(path, original, left, right)
            }
            const sharedA = [...a.keys()].filter(k => b.has(k))
            const sharedB = [...b.keys()].filter(k => a.has(k))
            for (const id of sharedA.filter(k => !before.has(k))) {
                const aheadA = sharedA.slice(0, sharedA.indexOf(id)).sort()
                const aheadB = sharedB.slice(0, sharedB.indexOf(id)).sort()
                if (!same(aheadA, aheadB)) return choose(path, original, left, right)
            }
            const [primary, secondary] = same(orderA, common) && !same(orderB, common) ? [b, a] : [a, b]
            const order = [...primary.keys()]
            // Insert items unique to the other side alongside their nearest neighbour.
            let next
            for (const k of [...secondary.keys()].reverse()) {
                if (!primary.has(k)) order.splice(next === undefined ? order.length : order.indexOf(next), 0, k)
                next = k
            }
            return order.map(k => visit([...path, { id: k }], before.get(k), a.get(k), b.get(k)))
                .filter(v => v !== undefined)
        }
        return choose(path, original, left, right)
    }
    return { data: visit([], base, local, cloud), conflicts }
}
module.exports = { merge, keyed }
