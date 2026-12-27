// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { wireTelemetry, DEFAULT_TELEMETRY_LEDGER } from '../src/telemetry.mjs'
import { ledgerRows, makeCtx, tmpDir } from './_helpers.mjs'

function harness() {
  const d = tmpDir()
  const ledger = path.join(d, 'telemetry.jsonl')
  const { ctx, record } = makeCtx()
  const handle = wireTelemetry(ctx, { ledgerFile: ledger })
  const dispose = () => handle.dispose()
  const fire = (session, event) => record.events.find((e) => e.ev === 'session/event').fn(session, event)
  return { ledger, dispose, fire, ctx, record }
}

test('telemetry：默认台账落族状态目录（xx-style/evidence）', () => {
  assert.ok(DEFAULT_TELEMETRY_LEDGER.includes(path.join('xx-style', 'evidence', 'telemetry.jsonl')))
})

test('telemetry：spawn 与 todo 两类工具调用落账', () => {
  const { ledger, fire, dispose } = harness()
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'subagent', callId: 'c1' } })
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'todo_write', callId: 'c2' } })
  const kinds = ledgerRows(ledger).map((r) => r.kind)
  assert.deepEqual(kinds, ['spawn', 'todo-call'])
  dispose()
})

test('telemetry：ETA 约定四类事件', () => {
  const { ledger, fire, dispose } = harness()
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'eta', callId: 'e1', arguments: JSON.stringify({ kind: 'initial', eta: '2030-01-01T00:00:00Z' }) } })
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'eta', callId: 'e2', arguments: JSON.stringify({ kind: 'revised', from: '2030-01-01T00:00:00Z', to: '2026-12-09T11:00:00Z' }) } })
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'eta', callId: 'e3', arguments: JSON.stringify({ kind: 'check' }) } })
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'eta', callId: 'e4', arguments: JSON.stringify({ kind: 'progress', progress: true }) } })
  const kinds = ledgerRows(ledger).map((r) => r.kind)
  assert.deepEqual(kinds, ['eta-initial', 'eta-revised', 'eta-check', 'progress-at-eta'])
  dispose()
})

test('telemetry：非法 ETA 值落 eta-invalid（不丢事件、不污染正式事件）', () => {
  const { ledger, fire, dispose } = harness()
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'eta', callId: 'e1', arguments: JSON.stringify({ kind: 'initial', eta: '不是时间' }) } })
  const rows = ledgerRows(ledger)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'eta-invalid')
  dispose()
})

test('telemetry：callId 重放与无会话身份 → telemetry-untrusted', () => {
  const { ledger, fire, dispose } = harness()
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'subagent', callId: 'dup' } })
  fire({ header: { id: 's1' } }, { type: 'tool/call', data: { name: 'subagent', callId: 'dup' } })
  fire({}, { type: 'tool/call', data: { name: 'subagent', callId: 'x9' } })
  const rows = ledgerRows(ledger)
  assert.equal(rows[0].kind, 'spawn')
  assert.equal(rows[1].kind, 'telemetry-untrusted')
  assert.equal(rows[1].reason, 'callId-replay')
  assert.equal(rows[2].kind, 'telemetry-untrusted')
  assert.equal(rows[2].sessionId, 'no-trusted-session-id')
  dispose()
})

test('telemetry：ctx.id（自有 string）优先作为会话身份', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'telemetry2.jsonl')
  const { ctx, record } = makeCtx()
  ctx.id = 'ctx-own-id'
  const handle = wireTelemetry(ctx, { ledgerFile: ledger })
  const dispose = () => handle.dispose()
  record.events.find((e) => e.ev === 'session/event').fn({ header: { id: 'session-id' } }, { type: 'tool/call', data: { name: 'todo_write', callId: 'z1' } })
  const rows = ledgerRows(ledger)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].sessionId, 'ctx-own-id')
  dispose()
})

test('telemetry：ctx 无 on → null', () => {
  assert.equal(wireTelemetry({}), null)
})
