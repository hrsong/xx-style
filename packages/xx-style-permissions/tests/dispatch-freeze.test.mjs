// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/dispatch-freeze.test.mjs — 派发窗口冻结 onPreExecute 集成测
 * 形态同 plugin.test.mjs 的 fakeCtx 桩；场景：派出子席后改验收面。
 * 运行：node --test tests/dispatch-freeze.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.mjs'

const WD = 'C:/work/proj'
const PARENT = 'sess-parent-1'

function fakeCtx({ perms = {}, killswitch = null } = {}) {
  const services = new Map()
  const warnings = []
  const logs = []
  const listeners = new Map()
  // 形态照 plugin.test.mjs fakeCfg：perms 走 perSource.project 层（compileRules 的规则源是
  // perSource，settings 只取 defaultMode；perms 须放 perSource.project 层）。
  const settings = { permissions: { ...perms } }
  services.set('xx-style.settings', { loadConfig: () => ({
    compatConfigDir: 'C:/home/t/.claude',
    workdir: WD,
    paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
    perSource: { user: null, project: Object.keys(perms).length ? { permissions: perms } : null, local: null, policy: null },
    settings,
  }) })
  if (killswitch) services.set('hooksKillswitch', killswitch)
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: {
      restrict: () => () => {},
      definitions: () => ['read', 'write', 'edit', 'bash', 'glob', 'grep'].map(n => ({ name: n })),
    },
    logger: { warn: (m) => warnings.push(m), info: (m) => logs.push(m) },
  }
  return { ctx, services, warnings, logs, listeners }
}

const parentExec = (name, args) => ({ name, arguments: args, agent: { session: { id: PARENT, cwd: WD } } })
const reqmgrExec = (name, args) => ({ name, arguments: args, agent: { session: { id: PARENT, cwd: WD, header: { agentPreset: 'xx/reqmanager' } } } })

test('反事实全链（N3）：放行写→派席→子席读该文件→改它被 deny→子席终结→放行恢复', async () => {
  const { ctx, listeners, services } = fakeCtx({ perms: { allow: ['Edit(./src/**)', 'Edit(./notes/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })

  // 1. 主会话先改一次 src（放行——无窗口）→ 写进 touched 观测面
  const d1 = await onPre(parentExec('edit', { file_path: `${WD}/src/queue-priority.mjs`, old_string: 'a', new_string: 'b' }), next)
  assert.equal(d1.kind, 'allow')
  // 2. 派出验收席（agent/created 带父链）
  listeners.get('agent/created')({ agent: { id: 'child-verifier', session: { id: 'child-verifier', header: { parentSession: PARENT } } } })
  // 2b. N3：验收席读了该文件（子席 tool/call read 经 session/event 到状态机）——这才是冻结的触发条件
  listeners.get('session/event')({ id: 'child-verifier' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: `${WD}/src/queue-priority.mjs` } } })
  // 3. 窗口内再改同一文件 → deny（反事实：这一步被拦）
  let nextCalled = 0
  const d2 = await onPre(parentExec('edit', { file_path: `${WD}/src/queue-priority.mjs`, old_string: 'c', new_string: 'd' }), async () => { nextCalled++ })
  assert.equal(d2.kind, 'deny')
  assert.equal(nextCalled, 0)
  assert.ok(d2.reason.includes('等全部子席回报'))
  assert.ok(d2.reason.includes('interrupt_agent'))
  // 4. 改子席没读过的文件（主会话碰过也不冻；没碰过更不冻）→ 放行（合法并行不受影响）
  const d3a = await onPre(parentExec('edit', { file_path: `${WD}/src/other-touched.mjs`, old_string: 'c', new_string: 'd' }), next)
  assert.equal(d3a.kind, 'allow')
  const d3 = await onPre(parentExec('write', { file_path: `${WD}/notes/unrelated.md`, content: 'x' }), next)
  assert.equal(d3.kind, 'allow')
  // 5. 子席终结（agent/disposed）→ 同一文件恢复放行
  listeners.get('agent/disposed')({ agent: { id: 'child-verifier', session: { id: 'child-verifier' } } })
  const d4 = await onPre(parentExec('edit', { file_path: `${WD}/src/queue-priority.mjs`, old_string: 'e', new_string: 'f' }), next)
  assert.equal(d4.kind, 'allow')
  // 观察面：窗口关后 activeParents 空；子席 dispose 后它的读记录已从父会话读集剔除（A4：陈旧读集不得留）
  const snap = services.get('xx-style.permissions').dispatchWindowSnapshot()
  assert.deepEqual(snap.activeParents, {})
  assert.equal(snap.childReads[PARENT], undefined)
})

test('N3 反事实：派席后子席没读过的文件（主会话写过）→ 不 deny（12-23 四次死锁的形态：冻了子席根本不读的文件）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  const FILE = `${WD}/src/deploy-live.mjs`
  assert.equal((await onPre(parentExec('edit', { file_path: FILE, old_string: 'a', new_string: 'b' }), next)).kind, 'allow')
  listeners.get('agent/created')({ agent: { id: 'child-impl', session: { id: 'child-impl', header: { parentSession: PARENT } } } })
  // 实现席读的是别的文件
  listeners.get('session/event')({ id: 'child-impl' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: `${WD}/src/gate.mjs` } } })
  const d = await onPre(parentExec('edit', { file_path: FILE, old_string: 'c', new_string: 'd' }), next)
  assert.equal(d.kind, 'allow')
  // 读过的那个文件仍受保护
  const d2 = await onPre(parentExec('edit', { file_path: `${WD}/src/gate.mjs`, old_string: 'c', new_string: 'd' }), async () => { throw new Error('next must not run') })
  assert.equal(d2.kind, 'deny')
})

test('子席自身写调用不受冻结影响（sessionId 是 child id，不是父键）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./tmp/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  // 子席自己写文件（它的 session.id=child-1）
  const d = await onPre({ name: 'write', arguments: { file_path: `${WD}/tmp/probe.mjs`, content: 'x' }, agent: { session: { id: 'child-1', cwd: WD, header: { parentSession: PARENT } } } }, next)
  assert.equal(d.kind, 'allow')
})

test('无写历史的会话：窗口开着也不拦（没碰过的文件不在验收面）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./tmp/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  const d = await onPre(parentExec('write', { file_path: `${WD}/tmp/fresh.md`, content: 'x' }), async () => ({ kind: 'allow' }))
  assert.equal(d.kind, 'allow')
})

test('只读工具在窗口内照常放行（冻结只管写面）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  await onPre(parentExec('edit', { file_path: `${WD}/src/a.mjs`, old_string: 'a', new_string: 'b' }), next)
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  const d = await onPre(parentExec('read', { file_path: `${WD}/src/a.mjs` }), next)
  assert.equal(d.kind, 'allow')
})

test('killswitch 命中：冻结守卫直通（急停优先于窗口闸）', async () => {
  const { ctx, listeners } = fakeCtx({
    perms: { allow: ['Edit(./src/**)'] },
    killswitch: { isDisabled: () => true },
  })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  await onPre(parentExec('edit', { file_path: `${WD}/src/a.mjs`, old_string: 'a', new_string: 'b' }), next)
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  let nextCalled = 0
  const d = await onPre(parentExec('edit', { file_path: `${WD}/src/a.mjs`, old_string: 'c', new_string: 'd' }), async () => { nextCalled++; return { kind: 'allow' } })
  assert.equal(d.kind, 'allow')
  assert.equal(nextCalled, 1)
})

test('shell 写面不在硬拦范围（pwsh 放行——边界如实，靠 dispatch-hygiene 段教）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)', 'Bash(pwsh:*)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  await onPre(parentExec('edit', { file_path: `${WD}/src/a.mjs`, old_string: 'a', new_string: 'b' }), next)
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  const d = await onPre(parentExec('bash', { command: 'pwsh -Command "Set-Content foo.txt x"' }), next)
  assert.equal(d.kind, 'allow')
})

test('A4 全链：子席 A 读 X 结束 → 子席 B（没读 X）活跃 → 主会话写 X 放行；B 读的 Y 仍 deny', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  const X = `${WD}/src/deploy-live.mjs`
  const Y = `${WD}/src/gate.mjs`
  listeners.get('agent/created')({ agent: { id: 'child-A', session: { id: 'child-A', header: { parentSession: PARENT } } } })
  listeners.get('session/event')({ id: 'child-A' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: X } } })
  const dA = await onPre(parentExec('edit', { file_path: X, old_string: 'a', new_string: 'b' }), async () => { throw new Error('next must not run') })
  assert.equal(dA.kind, 'deny')
  listeners.get('session/event')({ id: 'child-A' }, { type: 'turn/end' })
  listeners.get('agent/created')({ agent: { id: 'child-B', session: { id: 'child-B', header: { parentSession: PARENT } } } })
  listeners.get('session/event')({ id: 'child-B' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: Y } } })
  const dX = await onPre(parentExec('edit', { file_path: X, old_string: 'c', new_string: 'd' }), next)
  assert.equal(dX.kind, 'allow') // A 的旧读不再冻 X
  const dY = await onPre(parentExec('edit', { file_path: Y, old_string: 'c', new_string: 'd' }), async () => { throw new Error('next must not run') })
  assert.equal(dY.kind, 'deny') // B 当前读的照冻
})

test('目录读面全链：子席 grep 目录 → 主会话写该目录内文件 deny；写目录外文件放行', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  listeners.get('agent/created')({ agent: { id: 'child-grep', session: { id: 'child-grep', header: { parentSession: PARENT } } } })
  listeners.get('session/event')({ id: 'child-grep' }, { type: 'tool/call', data: { name: 'grep', arguments: { pattern: 'foo', path: `${WD}/src/pkg` } } })
  const dIn = await onPre(parentExec('edit', { file_path: `${WD}/src/pkg/a.mjs`, old_string: 'a', new_string: 'b' }), async () => { throw new Error('next must not run') })
  assert.equal(dIn.kind, 'deny')
  const dOut = await onPre(parentExec('edit', { file_path: `${WD}/src/other/b.mjs`, old_string: 'a', new_string: 'b' }), next)
  assert.equal(dOut.kind, 'allow')
})

test('R12 F-C：xx/reqmanager 派发窗口内写规范根 <cwd>/REQ.jsonl 豁免放行（大小写不敏感）；子目录/../同名文件、同窗其它子席读过文件与其它 preset 照旧 deny', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./**)', 'Write(./**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  const LEDGER = `${WD}/REQ.jsonl`
  const REPORT = `${WD}/reports/deliverable.md`
  // 子席在跑并读过台账与一份交付报告
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', header: { parentSession: PARENT } } } })
  listeners.get('session/event')({ id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: LEDGER } } })
  listeners.get('session/event')({ id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: REPORT } } })
  // 反事实：普通会话窗口内写 REQ.jsonl 仍被冻结（证明窗口开着且读面命中）
  const normal = await onPre(parentExec('write', { file_path: LEDGER, content: '{}' }), async () => { throw new Error('next must not run') })
  assert.equal(normal.kind, 'deny')
  // xx/reqmanager 写 REQ.jsonl（含大小写变体）→ 豁免放行且恰好调一次 next
  for (const p of [LEDGER, `${WD}/Req.JSONL`]) {
    let calls = 0
    const d = await onPre(reqmgrExec('write', { file_path: p, content: '{}' }), async () => { calls++; return { kind: 'allow' } })
    assert.equal(d.kind, 'allow', `reqmanager 写台账应豁免放行：${p}`)
    assert.equal(calls, 1)
  }
  // 豁免只限 REQ.jsonl：同窗子席读过的交付报告，reqmgr 写它照旧 deny（不调 next）
  const other = await onPre(reqmgrExec('write', { file_path: REPORT, content: 'x' }), async () => { throw new Error('next must not run') })
  assert.equal(other.kind, 'deny')
  // 豁免只限 reqmanager：其它 preset 写 REQ.jsonl 照旧 deny
  const otherPreset = await onPre({ name: 'write', arguments: { file_path: LEDGER, content: '{}' }, agent: { session: { id: PARENT, cwd: WD, header: { agentPreset: 'xx/dispatcher' } } } }, async () => { throw new Error('next must not run') })
  assert.equal(otherPreset.kind, 'deny')
  // 收紧反例（集成）：同窗子席读过的「子目录 REQ.jsonl」与「../ 指回的同名文件」不豁免，照旧冻结 deny
  const SUB = `${WD}/sub/REQ.jsonl`
  const DOTDOT = `${WD}/../REQ.jsonl`
  listeners.get('session/event')({ id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: SUB } } })
  const subDeny = await onPre(reqmgrExec('write', { file_path: SUB, content: '{}' }), async () => { throw new Error('next must not run') })
  assert.equal(subDeny.kind, 'deny', '子目录 REQ.jsonl 不得豁免')
  listeners.get('session/event')({ id: 'child-1' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: DOTDOT } } })
  const dotdotDeny = await onPre(reqmgrExec('write', { file_path: DOTDOT, content: '{}' }), async () => { throw new Error('next must not run') })
  assert.equal(dotdotDeny.kind, 'deny', '../REQ.jsonl 不得豁免')
  // 缺会话 cwd → 不豁免（fail-closed）
  const noCwd = await onPre({ name: 'write', arguments: { file_path: LEDGER, content: '{}' }, agent: { session: { id: PARENT, header: { agentPreset: 'xx/reqmanager' } } } }, async () => { throw new Error('next must not run') })
  assert.equal(noCwd.kind, 'deny', '无会话 cwd 的 reqmanager 写 REQ.jsonl 不得豁免')
})
