'use strict'
const { keyed } = require('./merge')

// In indented JSON each property or array element starts on its own line.
// Store both ends so selecting a difference can reveal its surrounding lines.
function document(data) {
    const text = JSON.stringify(data, null, 2)
    let line = 0
    function index(value) {
        const start = ++line
        const children = new Map()
        if (value !== null && typeof value === 'object') {
            for (const [key, child] of Object.entries(value)) children.set(key, index(child))
            if (children.size) line++
        }
        return { value, start, end: line, children }
    }
    return { lines: text.split('\n'), root: index(JSON.parse(text)) }
}

function excerpt(lines, node) {
    if (!node) return '（不存在）'
    const result = []
    const append = n => result.push((n >= node.start && n <= node.end ? '› ' : '  ') + n + ' │ ' + lines[n - 1])
    for (let n = Math.max(1, node.start - 2); n <= Math.min(lines.length, node.end + 2); n++) {
        if (n === node.start + 3 && node.end - node.start > 6) {
            result.push('    …')
            n = node.end - 3
        } else append(n)
    }
    return result.join('\n')
}

function compareConfigs(local, cloud) {
    const left = document(local), right = document(cloud)
    const rows = []
    function add(path, a, b, kind) {
        rows.push({ path, kind, localLine: a?.start, cloudLine: b?.start,
            localContext: () => excerpt(left.lines, a), cloudContext: () => excerpt(right.lines, b) })
    }
    function visit(path, a, b) {
        if (!a || !b) return add(path, a, b, a ? '仅本机' : '仅云端')
        const x = a.value, y = b.value
        if (x === y) return
        if (keyed(x) && keyed(y)) {
            const byId = node => new Map(Array.from(node.children.values(), child => [child.value.id, child]))
            const old = byId(a), next = byId(b)
            const common = [...old.keys()].filter(id => next.has(id))
            const reordered = [...next.keys()].filter(id => old.has(id))
            const moved = common.findIndex((id, i) => id !== reordered[i])
            if (moved >= 0) add(path, old.get(common[moved]), next.get(reordered[moved]), '顺序不同')
            for (const id of new Set([...old.keys(), ...next.keys()])) {
                visit(path + '[id=' + JSON.stringify(id) + ']', old.get(id), next.get(id))
            }
        } else if (x !== null && y !== null && typeof x === 'object' && typeof y === 'object' && Array.isArray(x) === Array.isArray(y)) {
            for (const key of new Set([...a.children.keys(), ...b.children.keys()])) {
                const field = Array.isArray(x) ? '[' + key + ']' : /^[\w$-]+$/u.test(key) ? (path ? '.' : '') + key : '[' + JSON.stringify(key) + ']'
                visit(path + field, a.children.get(key), b.children.get(key))
            }
        } else add(path, a, b, '值不同')
    }
    visit('', left.root, right.root)
    return rows
}

module.exports = { compareConfigs }
