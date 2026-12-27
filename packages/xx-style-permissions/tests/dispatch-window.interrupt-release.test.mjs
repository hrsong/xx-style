// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * 被中止的子席经 session/event turn/end 解冻。
 * 场景：主会话用 interrupt_agent 中止子席 → 宿主只 abort 该子席当前回合
 * （dsh-subagent manager.interrupt：controller.abort + agent.cancel({keepInBox:true})），子席 agent 仍留在
 * 注册表可续聊 → agent/disposed 不发；其 run 未终结 → subagent/end 不发。守卫计数永不回落，
 * 主会话此后对本会话写过的所有文件的 edit/write 永远被 deny（deny 文案自称的 interrupt 出路恰恰造成泄漏）。
 * 不变量：子席回合结束（turn/end，无论 completed/aborted/error）＝它此刻不在执行工具＝验收面不在被读。
 * 若父会话续聊，子会话会再发 turn/start → 重新计入活跃。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createDispatchWindow } from '../src/dispatch-window.mjs'

const childPayload = (childId, parentId) => ({
  agent: { id: childId, session: { id: childId, header: { parentSession: parentId } } },
})

test('中断泄漏修复：子席被中止后其会话 turn/end → 窗口解冻（agent/disposed 与 subagent/end 都不到达）', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1)
  // 宿主对被中止子席唯一可靠会发出的事件：会话日志 turn/end（stopReason=aborted）
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/end', data: { turn: 1, reason: 'aborted' } })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0, 'turn/end 后必须解冻')
})

test('turn/end 三种 stopReason 均解冻（completed / aborted / error）', () => {
  for (const reason of ['completed', 'aborted', 'error', 'cancelled']) {
    const w = createDispatchWindow()
    w.onAgentCreated(childPayload('c1', 'p1'))
    w.onSessionEvent({ id: 'c1' }, { type: 'turn/end', data: { reason } })
    assert.equal(w.checkWrite('p1', 'x').activeCount, 0, `reason=${reason}`)
  }
})

test('续聊重新开窗：turn/end 解冻后，同一子席 turn/start → 再次计入活跃', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/end' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0)
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/start', data: { turn: 2 } })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1, '续聊的子席重新在飞')
})

test('无关事件与非子席会话的 turn/end 不改窗口', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSessionEvent({ id: 'c1' }, { type: 'message/append' })
  w.onSessionEvent({ id: 'p1' }, { type: 'turn/end' })        // 父会话自己的回合结束：不是子席
  w.onSessionEvent({ id: 'stranger' }, { type: 'turn/end' })  // 不在窗口里的会话
  w.onSessionEvent(null, { type: 'turn/end' })
  w.onSessionEvent({ id: 'c1' }, null)
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1, '窗口不受影响')
})

test('turn/start 只对已注册过的子席重新计入（陌生会话不凭空开窗）', () => {
  const w = createDispatchWindow()
  w.onSessionEvent({ id: 'ghost' }, { type: 'turn/start', data: { turn: 1 } })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0)
  assert.deepEqual(w.snapshot().activeParents, {})
})

test('多子席：被中止的那个先解冻，其余仍在飞则窗口仍冻结', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onAgentCreated(childPayload('c2', 'p1'))
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/end' })
  const s = w.checkWrite('p1', 'x')
  assert.equal(s.activeCount, 1)
  assert.deepEqual(s.children, ['c2'])
})
