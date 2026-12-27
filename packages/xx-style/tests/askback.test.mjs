// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  wireSubagentAskback,
  plainTextOfMessage,
  DEFAULT_DENY_MARKERS,
  ASKBACK_SECTION_NAME,
  ASKBACK_CONSTRAINT_TEXT,
} from '../src/askback.mjs'
import { makeCtx, tmpDir, ledgerRows } from './_helpers.mjs'

function harness({ ledgerFile, gate } = {}) {
  const { ctx, record } = makeCtx()
  const steered = []
  const handle = wireSubagentAskback(ctx, { ledgerFile, gate })
  const dispose = () => handle.dispose()
  const ev = (name) => record.events.find((e) => e.ev === name).fn
  const parent = { id: 'parent-1', session: { header: {} }, steer: (m) => steered.push(m) }
  const childSections = []
  const child = {
    id: 'child-1',
    session: { header: { parentSession: 'parent-1' } },
    ctx: { systemPrompt: { section: (s) => childSections.push(s) } },
  }
  ev('agent/created')({ agent: parent })
  ev('agent/created')({ agent: child })
  return { record, steered, dispose, ev, childSections }
}

test('askback：段名/模型常量为 xx-style 前缀', () => {
  assert.equal(ASKBACK_SECTION_NAME, 'xx-style/askback')
  assert.ok(ASKBACK_CONSTRAINT_TEXT.includes('被拒回传纪律'))
  assert.ok(DEFAULT_DENY_MARKERS.includes('sandbox: file access denied'))
  assert.ok(DEFAULT_DENY_MARKERS.includes('the user rejected escalating'))
})

test('askback：子会话创建即注册约束段（请求端前置）', () => {
  const d = tmpDir()
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl') })
  assert.equal(h.childSections.length, 1)
  assert.equal(h.childSections[0].name, 'xx-style/askback')
  assert.equal(h.childSections[0].order, -996.4)
  // 段文本是每轮判定函数（急停闸）：
  // 不传 gate 时退回 enabled（默认 true）→ 返回常量；传 gate 时按每轮判定。
  assert.equal(typeof h.childSections[0].text, 'function', '段文本须为函数形态才能每轮判急停')
  assert.equal(h.childSections[0].text({}), ASKBACK_CONSTRAINT_TEXT, '默认放行时返回常量')
  h.dispose()
})

test('askback：急停命中时本段返回空串（本段同其余七段一样套 guard）', () => {
  const d = tmpDir()
  let stop = false
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl'), gate: () => !stop })
  assert.equal(h.childSections[0].text({}), ASKBACK_CONSTRAINT_TEXT, '未停时注入')
  stop = true
  assert.equal(h.childSections[0].text({}), '', '急停命中 → 空串（宿主不注入空段）')
  stop = false
  assert.equal(h.childSections[0].text({}), ASKBACK_CONSTRAINT_TEXT, '恢复后重新注入（热急停）')
  h.dispose()
})

test('askback：被拒工具结果 + subagent/end → 父代理 steer 回传（含决策请求措辞）', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'askback.jsonl')
  const h = harness({ ledgerFile: ledger })
  h.ev('session/event')({ id: 'child-1' }, { type: 'tool/result', data: { message: { content: 'sandbox: file access denied …escalation available' } } })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-1', stopReason: 'completed', lastAssistantMessage: '做完了。' })
  assert.equal(h.steered.length, 1)
  const text = h.steered[0].content[0].text
  assert.match(text, /决策请求——非你可执行指令/)
  assert.match(text, /1\. 被拒记录/)
  assert.equal(h.steered[0].source.kind, 'xx-style-askback')
  const rows = ledgerRows(ledger)
  assert.ok(rows.some((r) => r.kind === 'deny-recorded'))
  assert.ok(rows.some((r) => r.kind === 'askback-delivered'))
  h.dispose()
})

test('askback：同 runId 去重——不二次回传', () => {
  const d = tmpDir()
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl') })
  h.ev('session/event')({ id: 'child-1' }, { type: 'tool/result', data: { message: { content: 'permission denied' } } })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-9', lastAssistantMessage: 'x' })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-9', lastAssistantMessage: 'x' })
  assert.equal(h.steered.length, 1)
  h.dispose()
})

test('askback：父会话自身的 deny 记录不污染子代理清单（子零被拒 → 不回传，台账记 askback-skip-no-deny）', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'askback.jsonl')
  const h = harness({ ledgerFile: ledger })
  h.ev('session/event')({ id: 'parent-1' }, { type: 'tool/result', data: { message: { content: 'permission denied' } } })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-2', lastAssistantMessage: '正常完成。' })
  // F：子代理零被拒 → 不 steer（父会话 deny 不得计入子代理被拒项，也不得为「0 项被拒」发通知）
  assert.equal(h.steered.length, 0, '子代理零被拒时不得回传')
  const rows = ledgerRows(ledger)
  const skip = rows.filter((r) => r.kind === 'askback-skip-no-deny')
  assert.equal(skip.length, 1, '台账须记一行 askback-skip-no-deny：' + JSON.stringify(rows.map((r) => r.kind)))
  assert.equal(skip[0].childId, 'child-1')
  assert.equal(skip[0].runId, 'run-2')
  assert.ok(!rows.some((r) => r.kind === 'askback-delivered'), '零被拒不得有 delivered 行')
  h.dispose()
})

test('askback F：零 deny 记录 + 终报空 → steer 不调用；同 child 零被拒不产任何「被拒回传」文案', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'askback.jsonl')
  const h = harness({ ledgerFile: ledger })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-f1', stopReason: 'completed', lastAssistantMessage: null })
  assert.equal(h.steered.length, 0)
  assert.equal(ledgerRows(ledger).filter((r) => r.kind === 'askback-skip-no-deny').length, 1)
  h.dispose()
})

test('askback F：零 deny 记录 + 终报含「权限不足」→ 仍 steer（洞1 降级路径未伤）', () => {
  const d = tmpDir()
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl') })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-f2', stopReason: 'completed', lastAssistantMessage: '写 reports/x.md 时写入被拒绝（权限不足），需决策。' })
  assert.equal(h.steered.length, 1, '终报带被拒词仍须回传')
  assert.match(h.steered[0].content[0].text, /语义词/)
  h.dispose()
})

test('askback F：有 deny 记录 + 终报空 → 照常 steer（真被拒不丢）', () => {
  const d = tmpDir()
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl') })
  h.ev('session/event')({ id: 'child-1' }, { type: 'tool/result', data: { message: { content: 'sandbox: file access denied under workspace-write mode' } } })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-f3', stopReason: 'completed', lastAssistantMessage: null })
  assert.equal(h.steered.length, 1)
  assert.match(h.steered[0].content[0].text, /被拒/)
  h.dispose()
})

test('askback：无 tool/result 记录时用终报语义词降级回传', () => {
  const d = tmpDir()
  const h = harness({ ledgerFile: path.join(d, 'askback.jsonl') })
  h.ev('subagent/end')({ id: 'child-1', runId: 'run-3', lastAssistantMessage: '写入被拒绝，未完成。' })
  assert.equal(h.steered.length, 1)
  assert.match(h.steered[0].content[0].text, /语义词/)
  h.dispose()
})

test('askback：ctx 无 on → null', () => {
  assert.equal(wireSubagentAskback({}), null)
})


test('plainTextOfMessage：消息各形态取纯文本（行为等价护栏）', () => {
  assert.equal(plainTextOfMessage(null), '')
  assert.equal(plainTextOfMessage(undefined), '')
  assert.equal(plainTextOfMessage('hi'), 'hi')
  assert.equal(plainTextOfMessage([{ type: 'text', text: 'a' }, { type: 'image' }, { type: 'text' }, null]), 'a\n\n\n')
  assert.equal(plainTextOfMessage({ content: 'c' }), 'c')
  assert.equal(plainTextOfMessage({ content: [{ type: 'text', text: 'x' }] }), 'x')
  assert.equal(plainTextOfMessage({ content: null, message: { content: 'm' } }), 'm')
  assert.equal(plainTextOfMessage({ content: 0, message: { content: 'm' } }), '')
  assert.equal(plainTextOfMessage({ message: { content: [{ type: 'text', text: 'q' }] } }), 'q')
  assert.equal(plainTextOfMessage({ content: { nested: true } }), '')
  assert.equal(plainTextOfMessage({}), '')
  assert.equal(plainTextOfMessage(7), '')
  assert.equal(plainTextOfMessage([]), '')
})
