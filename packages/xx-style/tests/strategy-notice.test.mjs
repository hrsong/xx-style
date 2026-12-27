// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style/tests/strategy-notice.test.mjs — 压缩次数事实段测试
 *
 * 定位：本件只提供环境事实「本会话已发生压缩 N 次。」，**不含任何指令句**。
 * 覆盖：文案纯净度反向锁（出现指令词必须红）、事件识别、投递口径（每条任务报一次）、
 * 四种边界（①无任务不报②同任务多次压缩报一次③压缩在两任务之间不报④第二任务跨压缩再报）、
 * 急停不投递且不消费、子代理不计入父段、多会话隔离、compactionId 去重。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  wireCompactionFacts,
  STRATEGY_NOTICE_SECTION,
  STRATEGY_NOTICE_ORDER,
  formatCompactionFact,
  isCompactCheckpointEvent,
  isUserTaskEvent,
} from '../src/strategy-notice.mjs'
import { makeCtx, section } from './_helpers.mjs'

const FACT1 = '本会话已发生压缩 1 次。'
const FACT2 = '本会话已发生压缩 2 次。'
const FACT3 = '本会话已发生压缩 3 次。'

function makeCheckpointEvent(compactionId = 'cmp-1', seq = 10) {
  return {
    type: 'user/message',
    seq,
    data: {
      role: 'user',
      source: { kind: 'compact-checkpoint', compactionId },
      surfaceOp: { op: 'replace', startSeq: 2, endSeq: 8 },
      content: [{ type: 'text', text: 'checkpoint' }],
    },
  }
}

function makeUserTaskEvent(text = '做一个新任务', seq = 20) {
  return {
    type: 'user/message',
    seq,
    data: { role: 'user', source: { kind: 'user', rpcId: `rpc-${seq}` }, content: [{ type: 'text', text }] },
  }
}

test('事实段：段名、次序与文案（只报事实，无任何指令句）——反向锁', () => {
  assert.equal(STRATEGY_NOTICE_SECTION, 'xx-style/compaction-facts')
  assert.equal(STRATEGY_NOTICE_ORDER, -992.3)
  const msg = formatCompactionFact(1)
  assert.equal(msg, FACT1)
  assert.ok(msg.length <= 80, `事实行须 ≤80 字，实际 ${msg.length}`)
  // 反向锁：任何指令性措辞出现即红
  for (const banned of ['升格', '你该', '应当', '请', '建议', '按…处理', '复杂档', '只提醒', '处理']) {
    assert.ok(!msg.includes(banned), `事实句不得含指令性措辞「${banned}」`)
  }
})

test('事实段：只认各自形态的 user/message', () => {
  assert.equal(isCompactCheckpointEvent(makeCheckpointEvent()), true)
  assert.equal(isCompactCheckpointEvent({ type: 'compaction/start', data: { compactionId: 'c1' } }), false)
  assert.equal(isCompactCheckpointEvent({ type: 'compaction/summary', data: { compactionId: 'c1' } }), false)
  assert.equal(isCompactCheckpointEvent({ type: 'compaction/end', data: { compactionId: 'c1' } }), false)
  assert.equal(isCompactCheckpointEvent({ type: 'user/message', data: { source: { kind: 'user' } } }), false)
  assert.equal(isCompactCheckpointEvent(null), false)
  assert.equal(isUserTaskEvent(makeUserTaskEvent()), true)
  for (const kind of ['compact-checkpoint', 'agent-instructions', 'runtime-context', 'skill-catalog', 'time-context', 'user-rpc', 'retry-rpc']) {
    assert.equal(isUserTaskEvent({ type: 'user/message', data: { source: { kind } } }), false, `kind=${kind} 不得算真人任务`)
  }
  assert.equal(isUserTaskEvent(null), false)
})

test('事实段：①无任务不报——首个任务前的压缩不触发；任务后不补报旧压缩', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn
  const s = { id: 's-case1', header: { id: 's-case1' } }
  const ctxArg = { agent: { session: s } }
  fire(s, makeCheckpointEvent('c1', 5))
  fire(s, makeCheckpointEvent('c2', 8))
  assert.equal(spec.text(ctxArg), '', '无任务时压缩不报')
  fire(s, makeUserTaskEvent('任务甲', 12))
  assert.equal(spec.text(ctxArg), '', '任务后无新压缩不报（旧压缩不补）')
  fire(s, makeCheckpointEvent('c3', 15))
  assert.equal(spec.text(ctxArg), FACT3, '任务后的新压缩报数')
})

test('事实段：②同一任务内多次压缩只报一次', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn
  const s = { id: 's-case2', header: { id: 's-case2' } }
  const ctxArg = { agent: { session: s } }
  fire(s, makeUserTaskEvent('任务乙', 5))
  fire(s, makeCheckpointEvent('c1', 10))
  assert.equal(spec.text(ctxArg), FACT1)
  fire(s, makeCheckpointEvent('c2', 20))
  fire(s, makeCheckpointEvent('c3', 25))
  assert.equal(spec.text(ctxArg), '', '同一任务内后续压缩不再报')
})

test('事实段：③压缩在两任务之间不报，新任务后的首次压缩才报', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn
  const s = { id: 's-case3', header: { id: 's-case3' } }
  const ctxArg = { agent: { session: s } }
  fire(s, makeUserTaskEvent('任务一', 5))
  fire(s, makeCheckpointEvent('c1', 10))
  assert.equal(spec.text(ctxArg), FACT1)
  fire(s, makeCheckpointEvent('c2', 15))
  assert.equal(spec.text(ctxArg), '', '任务间隙的压缩不报')
  fire(s, makeUserTaskEvent('任务二', 20))
  fire(s, makeCheckpointEvent('c3', 25))
  assert.equal(spec.text(ctxArg), FACT3, '新任务后的首次压缩报数')
})

test('事实段：④第二个任务跨压缩再报一次', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn
  const s = { id: 's-case4', header: { id: 's-case4' } }
  const ctxArg = { agent: { session: s } }
  fire(s, makeUserTaskEvent('任务一', 5))
  fire(s, makeCheckpointEvent('c1', 10))
  assert.equal(spec.text(ctxArg), FACT1)
  fire(s, makeUserTaskEvent('任务二', 20))
  fire(s, makeCheckpointEvent('c2', 30))
  assert.equal(spec.text(ctxArg), FACT2, '第二个任务跨压缩再报一次')
})

test('事实段：急停时不投递（不消费），急停解除后正常投递', () => {
  const { ctx, record } = makeCtx()
  let enabled = false
  wireCompactionFacts(ctx, { gate: () => enabled })
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn
  const s = { id: 'sess-gate-1', header: { id: 'sess-gate-1' } }
  const ctxArg = { agent: { session: s } }

  fire(s, makeUserTaskEvent('任务', 5))
  fire(s, makeCheckpointEvent('cmp-g1', 12))
  assert.equal(spec.text(ctxArg), '', '急停命中时须返空串')

  enabled = true
  assert.equal(spec.text(ctxArg), FACT1)
  assert.equal(spec.text(ctxArg), '', '恢复并消费一次后再调用返空串')
})

test('事实段：子代理会话压缩与任务不计入父段，子代理渲染返空串', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn

  const parentSession = { id: 'sess-p1', header: { id: 'sess-p1' } }
  const childSession = { id: 'sess-c1', header: { id: 'sess-c1', parentSession: 'sess-p1' } }
  fire(childSession, makeUserTaskEvent('子任务', 3))
  fire(childSession, makeCheckpointEvent('cmp-child', 5))

  assert.equal(spec.text({ agent: { session: childSession } }), '', '子代理会话不注入')
  assert.equal(spec.text({ agent: { session: parentSession } }), '', '子代理压缩不污染父会话')
})

test('事实段：多会话隔离、同 compactionId 去重、消费前多次压缩按去重后计 N', () => {
  const { ctx, record } = makeCtx()
  wireCompactionFacts(ctx)
  const spec = section(record, STRATEGY_NOTICE_SECTION)
  const fire = record.events.find((e) => e.ev === 'session/event').fn

  const sA = { id: 'sess-A', header: { id: 'sess-A' } }
  const sB = { id: 'sess-B', header: { id: 'sess-B' } }

  fire(sA, makeUserTaskEvent('A 任务', 5))
  fire(sA, makeCheckpointEvent('cmp-a1', 10))
  fire(sA, makeCheckpointEvent('cmp-a1', 10)) // 重复事件去重
  fire(sA, makeCheckpointEvent('cmp-a2', 20)) // 同任务内第二次压缩

  assert.equal(spec.text({ agent: { session: sB } }), '', 'A 会话压缩不串到 B 会话')
  assert.equal(spec.text({ agent: { session: sA } }), FACT2, '同任务内两次压缩只报一次，数字按去重后计')
  assert.equal(spec.text({ agent: { session: sA } }), '')
})

test('事实段：无 ctx.on 仍安全注册且返回可调用 disposer', () => {
  const { ctx } = makeCtx()
  delete ctx.on
  const dispose = wireCompactionFacts(ctx)
  assert.equal(typeof dispose, 'function')
  dispose()
})
