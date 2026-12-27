// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/tighten.test.mjs — 收紧交集原语单测
 * 不变式（契约）：结果 ⊆ parentAllow 且 ⊆ childAllow（永不放大）。
 * 运行：node --test --test-isolation=none tests/tighten.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { tightenTools } from '../src/tighten.mjs'

test('tighten: 双方具体清单取交集', () => {
  assert.deepEqual(tightenTools(['read', 'write', 'bash'], ['write', 'bash', 'web']), ['write', 'bash'])
})

test('tighten: 保序去重（父序优先——契约原文）', () => {
  // 子声明顺序产出（compile.js:103-105 for-of childAllow）
  assert.deepEqual(tightenTools(['a', 'b', 'c'], ['c', 'c', 'b', 'a', 'a']), ['c', 'b', 'a'])
})

test('tighten: undefined=全部语义（契约三态）', () => {
  assert.deepEqual(tightenTools(undefined, ['a', 'b']), ['a', 'b'])
  assert.deepEqual(tightenTools(['b', 'a'], undefined), ['b', 'a'])
  assert.equal(tightenTools(undefined, undefined), undefined)
})

test('tighten: 空数组=零工具（收紧到无）', () => {
  assert.deepEqual(tightenTools(['a'], []), [])
  assert.deepEqual(tightenTools([], ['a']), [])
})

test('tighten: 不变式——结果⊆父 ∧ 结果⊆子（多组边界）', () => {
  const cases = [
    [['read', 'write', 'bash'], ['write', 'web']],
    [['a', 'b', 'c'], ['c', 'd', 'e']],
    [[], ['x', 'y']],
    [['x'], []],
    [['dup', 'dup', 'a'], ['a', 'dup', 'dup', 'z']],
  ]
  for (const [parent, child] of cases) {
    const result = tightenTools(parent, child)
    assert.ok(result.every(t => parent.includes(t)), `⊆parent 失败：${JSON.stringify(result)} ⊄ ${JSON.stringify(parent)}`)
    assert.ok(result.every(t => child.includes(t)), `⊆child 失败：${JSON.stringify(result)} ⊄ ${JSON.stringify(child)}`)
  }
})

test('tighten: 与 M9 compile.js:98-107 行为逐字等价（抽查矩阵）', () => {
  // M9 迁移等价性抽查：签名同、undefined 语义同、保序去重同
  const pairs = [
    [undefined, undefined, undefined],
    [undefined, ['b'], ['b']],
    [['a'], undefined, ['a']],
    [['a', 'b'], ['b', 'a'], ['b', 'a']],
    [['a', 'b'], ['b', 'b'], ['b']],
  ]
  for (const [p, c, expected] of pairs) {
    assert.deepEqual(tightenTools(p, c), expected, `tightenTools(${JSON.stringify(p)}, ${JSON.stringify(c)})`)
  }
})
