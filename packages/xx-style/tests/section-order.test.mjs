// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { apply } from '../src/index.mjs'
import {
  STYLE_ORDER,
  MEMORY_ORDER,
  MAINLINE_ORDER,
  KILLSWITCH_NOTICE_ORDER,
  STYLE_SECTION,
  MEMORY_SECTION,
  MAINLINE_SECTION,
  KILLSWITCH_NOTICE_SECTION,
  THIRD_PARTY_TEST_SECTION,
  THIRD_PARTY_TEST_ORDER,
} from '../src/defaults.mjs'
import { ISSUES_SECTION, WISHLIST_SECTION, GOALS_SECTION } from '../src/mainline.mjs'
import { SUBAGENT_NOTES_SECTION } from '../src/subagent-notes.mjs'
import { CLOSURE_NOTICE_SECTION, CLOSURE_NOTICE_ORDER } from '../src/closure-notice.mjs'
import { ASKBACK_SECTION_NAME, ASKBACK_SECTION_ORDER } from '../src/askback.mjs'
// 派发卫生段：快照期望集合随新段同步更新
import { DISPATCH_HYGIENE_SECTION, DISPATCH_HYGIENE_ORDER } from '../src/dispatch-hygiene.mjs'
// 压缩次数事实段（不含指令句）
import { STRATEGY_NOTICE_SECTION, STRATEGY_NOTICE_ORDER } from '../src/strategy-notice.mjs'
// 槽2：身份分流纪律段（快照期望集合随新段同步更新）
import { IDENTITY_NOTES_SECTION, IDENTITY_NOTES_ORDER } from '../src/identity-notes.mjs'
import { makeCtx, tmpDir, write, MEM } from './_helpers.mjs'

function configWithMemory() {
  const ws = tmpDir()
  write(path.join(ws, 'AGENTS.md'), MEM + '- 记忆\n')
  return { ws, cfg: { stateDir: path.join(ws, 'state'), memoryRoot: ws, includeCompatSources: false } }
}

test('段名/order：本包十二段精确对照表（急停段已移交 facade；含第三方测试、派发卫生、压缩次数事实段与身份分流段）', () => {
  const { cfg } = configWithMemory()
  const { ctx, record } = makeCtx()
  apply(ctx, cfg)
  const got = Object.fromEntries(record.sections.map((s) => [s.name, s.order]))
  assert.deepEqual(got, {
    // KILLSWITCH_NOTICE 段已移交 facade，本包不注册
    [STYLE_SECTION]: STYLE_ORDER,
    [MEMORY_SECTION]: MEMORY_ORDER,
    [MAINLINE_SECTION]: MAINLINE_ORDER,
    [WISHLIST_SECTION]: MAINLINE_ORDER + 0.5,
    [ISSUES_SECTION]: MAINLINE_ORDER + 1,
    [GOALS_SECTION]: MAINLINE_ORDER + 2,
    [THIRD_PARTY_TEST_SECTION]: THIRD_PARTY_TEST_ORDER,
    [DISPATCH_HYGIENE_SECTION]: DISPATCH_HYGIENE_ORDER, // 派发卫生段（主会话限定）
    [STRATEGY_NOTICE_SECTION]: STRATEGY_NOTICE_ORDER, // 压缩次数事实段
    [CLOSURE_NOTICE_SECTION]: CLOSURE_NOTICE_ORDER,
    [SUBAGENT_NOTES_SECTION]: 60,
    [IDENTITY_NOTES_SECTION]: IDENTITY_NOTES_ORDER, // 槽2：身份分流纪律段
  })
})

test('段名/order：数值与固定契约逐项相等', () => {
  // 固定契约（各段注册顺序与取值）
  assert.equal(STYLE_ORDER, -998)
  assert.equal(MEMORY_ORDER, -997)
  assert.equal(KILLSWITCH_NOTICE_ORDER, -997.5)
  assert.equal(MAINLINE_ORDER, -996)
  assert.equal(CLOSURE_NOTICE_ORDER, -996.2)
  assert.equal(ASKBACK_SECTION_ORDER, -996.4)
  assert.equal(MAINLINE_ORDER + 0.5, -995.5)
  assert.equal(MAINLINE_ORDER + 1, -995)
  assert.equal(MAINLINE_ORDER + 2, -994)
})

test('段名：全部使用 xx-style/ 前缀，askback 段名固定', () => {
  for (const n of [
    STYLE_SECTION,
    MEMORY_SECTION,
    MAINLINE_SECTION,
    KILLSWITCH_NOTICE_SECTION,
    ISSUES_SECTION,
    WISHLIST_SECTION,
    GOALS_SECTION,
    CLOSURE_NOTICE_SECTION,
    STRATEGY_NOTICE_SECTION,
    SUBAGENT_NOTES_SECTION,
    IDENTITY_NOTES_SECTION,
    ASKBACK_SECTION_NAME,
  ]) {
    assert.ok(n.startsWith('xx-style/'), `${n} 须用 xx-style/ 前缀`)
  }
})

test('段名：十段无重名（同 profile 不互相覆盖）', () => {
  const { cfg } = configWithMemory()
  const { ctx, record } = makeCtx()
  apply(ctx, cfg)
  const names = record.sections.map((s) => s.name)
  assert.equal(new Set(names).size, names.length)
  assert.ok(new Set(names).has(SUBAGENT_NOTES_SECTION))
  assert.ok(new Set(names).has(IDENTITY_NOTES_SECTION))
  assert.ok(new Set(names).has(CLOSURE_NOTICE_SECTION))
})

test('段名：askback 段按会话注册（apply 期不注册）', () => {
  const { cfg } = configWithMemory()
  const { ctx, record } = makeCtx()
  apply(ctx, cfg)
  assert.ok(!record.sections.some((s) => s.name === ASKBACK_SECTION_NAME), 'askback 段只在 agent/created 时注册')
})
