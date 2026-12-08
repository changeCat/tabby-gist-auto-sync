const { test } = require('node:test')
const assert = require('node:assert/strict')
const { merge } = require('../src/merge')

test('稳定 ID 列表中的独立字段、增加、删除和单侧重排', () => {
    const base = [{ id:'a', host:'h', port:22 }, { id:'b' }, { id:'c' }]
    const local = [{ id:'c' }, { id:'a', host:'new', port:22 }]
    const cloud = [{ id:'a', host:'h', port:80 }, { id:'b' }, { id:'c' }, { id:'d' }]
    assert.deepEqual(merge(base, local, cloud), { data:[{ id:'c' }, { id:'a', host:'new', port:80 }, { id:'d' }], conflicts:[] })
})
test('删除与编辑、无法按 ID 匹配的数组都能逐项审阅或编辑', () => {
    const base = { x:{ a:1 }, k:[1,2] }, local = { k:[1,3] }, cloud = { x:{ a:2 }, k:[4] }
    const first = merge(base, local, cloud)
    assert.equal(first.conflicts.length, 2)
    const choices = Object.fromEntries(first.conflicts.map(c => [c.key, c.path[0] === 'x' ? { side:'local' } : { side:'custom', text:'[2,3]' }]))
    assert.deepEqual(merge(base, local, cloud, choices), { data:{ k:[2,3] }, conflicts:[] })
})
test('无共同基线时保留两侧独有值，冲突字段需要选择', () => {
    const r = merge(undefined, { a:1, shared:2 }, { b:2, shared:3 })
    assert.deepEqual(r.conflicts.map(c=>c.path), [['shared']])
    assert.deepEqual(merge(undefined,{ a:1,shared:2 },{ b:2,shared:3 },{ [r.conflicts[0].key]:{side:'cloud'} }).data,{a:1,b:2,shared:3})
})
