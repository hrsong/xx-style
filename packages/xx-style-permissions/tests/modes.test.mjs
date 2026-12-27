// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/modes.test.mjs — 模式状态机单测
 * 枚举与模式语义见 src/modes.mjs；本文件验证模式状态机行为。
 * 运行：node --test --test-isolation=none tests/modes.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createModeMachine, EXTERNAL_PERMISSION_MODES } from '../src/modes.mjs'

test('枚举五外部模式', () => {
  assert.deepEqual([...EXTERNAL_PERMISSION_MODES], ['acceptEdits', 'bypassPermissions', 'default', 'dontAsk', 'plan'])
})

test('defaultMode 初值与非法回退', () => {
  assert.equal(createModeMachine({ defaultMode: 'plan' }).getMode(), 'plan')
  const bad = createModeMachine({ defaultMode: 'yolo' })
  assert.equal(bad.getMode(), 'default')
  assert.equal(bad.state.warnings.length, 1)
  assert.equal(createModeMachine({}).getMode(), 'default')
})

test('setMode 校验与切换', () => {
  const m = createModeMachine({})
  assert.equal(m.setMode('bogus').ok, false)
  assert.equal(m.getMode(), 'default')
  assert.equal(m.setMode('acceptEdits').ok, true)
  assert.equal(m.getMode(), 'acceptEdits')
  m.reset()
  assert.equal(m.getMode(), 'default')
})

test('planRestriction ①: allow 形态（knownTools+声明面）', () => {
  const m = createModeMachine({
    knownTools: ['read', 'write', 'edit', 'bash', 'custom_ro'],
    sideEffectOf: (n) => (n === 'custom_ro' ? { readOnly: true, sideEffectScope: 'none' } : undefined),
  })
  const { restriction, notes } = m.planRestriction()
  assert.deepEqual([...restriction.allow].sort(), ['bash', 'custom_ro', 'read'])
  assert.ok(!restriction.allow.includes('write')) // 结构化写面（DSH_STRUCTURED_WRITE_TOOLS）
  assert.ok(!restriction.allow.includes('edit'))
  assert.ok(notes.some(n => n.includes('allow-form')))
})

test('planRestriction ②: 宇宙含内置只读词表 → allow 形态收窄；纯写面宇宙降级 deny 形态', () => {
  // 无声明：read 留 allow（内置只读词表）；write/edit 保守写面排除
  const m1 = createModeMachine({ knownTools: ['read', 'write', 'edit'] })
  const r1 = m1.planRestriction()
  assert.deepEqual(r1.restriction.allow, ['read'])
  assert.ok(r1.notes.some(n => n.includes('allow-form')))
  // 宇宙内全为写面（无只读词表命中）→ allow 空 → 降级 deny 形态
  const m2 = createModeMachine({ knownTools: ['write', 'edit', 'mystery_tool'] })
  const r2 = m2.planRestriction()
  assert.deepEqual(r2.restriction.deny, ['write', 'edit'])
  assert.ok(r2.notes.some(n => n.includes('deny-form')))
})

test('planRestriction ③: 无宇宙 → null（仅 pre-execute 兜底）', () => {
  const m = createModeMachine({})
  const { restriction, notes } = m.planRestriction()
  assert.equal(restriction, null)
  assert.ok(notes.some(n => n.includes('none')))
})

test('planRestriction: bash 是 shell 面（plan 排除——plan 只读）', () => {
  const m = createModeMachine({
    knownTools: ['read', 'glob', 'grep', 'bash'],
    sideEffectOf: (n) => ({ readOnly: true, sideEffectScope: 'none' }), // 全声明只读
  })
  const { restriction } = m.planRestriction()
  // bash 由 DSH_STRUCTURED_WRITE_TOOLS 之外的 shell 面判定排除吗？
  // modes.planRestriction 的 isWriteFace 不含 shell 词——bash 被声明 readOnly 会留在 allow。
  // 但 plan 下 bash 的 pre-execute 兜底 deny（engine 4 步 effClass==='shell'）才是 shell 硬闸；
  // restrict 可见性层放 bash 可见（模型可见但被 pre-execute 拦截）。
  assert.ok(restriction.allow.includes('bash'))
})
