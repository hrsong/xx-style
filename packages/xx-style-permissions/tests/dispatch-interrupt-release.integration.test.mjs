// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * 集成测（先红后绿）：插件层接线——session/event 的 turn/end 必须到达状态机。
 * 场景＝真实死锁：派出子席 → interrupt_agent 中止（无 agent/disposed、无 subagent/end）
 * → 子会话发出 turn/end → 主会话改验收面必须恢复放行。
 * fakeCtx 形态照 dispatch-freeze.test.mjs；session/event 回调签名照 api-master plugin-shell.mjs:358
 * （(session, event) => …，session.id 为会话 id，event.type 为事件名）——该路径在本宿主实测可达。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.mjs'

const WD = 'C:/work/proj'
const PARENT = 'sess-parent-1'

function fakeCtx({ perms = {} } = {}) {
  const services = new Map()
  const listeners = new Map()
  const warnings = []
  services.set('xx-style.settings', { loadConfig: () => ({
    compatConfigDir: 'C:/home/t/.claude',
    workdir: WD,
    paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
    perSource: { user: null, project: { permissions: perms }, local: null, policy: null },
    settings: { permissions: { ...perms } },
  }) })
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: { restrict: () => () => {}, definitions: () => ['read', 'write', 'edit', 'bash', 'glob', 'grep'].map((n) => ({ name: n })) },
    logger: { warn: (m) => warnings.push(m), info: () => {} },
  }
  return { ctx, listeners, warnings }
}

const parentEdit = (file) => ({ name: 'edit', arguments: { file_path: file, old_string: 'a', new_string: 'b' }, agent: { session: { id: PARENT, cwd: WD } } })

test('死锁闭环：派席→interrupt 中止（无 disposed/end）→子会话 turn/end→验收面恢复放行', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  assert.equal(typeof onPre, 'function')
  const next = async () => ({ kind: 'allow' })
  const FILE = `${WD}/src/a.mjs`

  // 1. 主会话先写一次（进验收面）
  assert.equal((await onPre(parentEdit(FILE), next)).kind, 'allow')
  // 2. 派出子席
  listeners.get('agent/created')({ agent: { id: 'child-a', session: { id: 'child-a', header: { parentSession: PARENT } } } })
  // 2b. N3：子席读了该文件（冻结触发条件＝活跃子席读过）
  listeners.get('session/event')({ id: 'child-a' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: FILE } } })
  // 3. 窗口内改同文件 → deny
  const d = await onPre(parentEdit(FILE), async () => { throw new Error('next must not run') })
  assert.equal(d.kind, 'deny')
  // 4. interrupt_agent 中止：宿主不发 agent/disposed、不发 subagent/end（真实死锁条件）
  //    只发出子会话日志事件 turn/end（stopReason=aborted）
  const onSessionEvent = listeners.get('session/event')
  assert.equal(typeof onSessionEvent, 'function', '插件必须订阅 session/event')
  onSessionEvent({ id: 'child-a' }, { type: 'turn/end', data: { turn: 1, reason: 'aborted' } })
  // 5. 同一文件恢复放行
  let ran = false
  const d2 = await onPre(parentEdit(FILE), async () => { ran = true; return { kind: 'allow' } })
  assert.equal(d2.kind, 'allow', '中止后的子席不再冻结验收面')
  assert.equal(ran, true)
})

test('续聊再冻：turn/end 解冻后子会话 turn/start → 验收面再次冻结', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onPre = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  const FILE = `${WD}/src/b.mjs`
  await onPre(parentEdit(FILE), next)
  listeners.get('agent/created')({ agent: { id: 'child-b', session: { id: 'child-b', header: { parentSession: PARENT } } } })
  const onSE = listeners.get('session/event')
  onSE({ id: 'child-b' }, { type: 'tool/call', data: { name: 'read', arguments: { file_path: FILE } } })
  onSE({ id: 'child-b' }, { type: 'turn/end' })
  assert.equal((await onPre(parentEdit(FILE), next)).kind, 'allow')
  onSE({ id: 'child-b' }, { type: 'turn/start', data: { turn: 2 } })
  assert.equal((await onPre(parentEdit(FILE), next)).kind, 'deny', '续聊中的子席重新冻结验收面')
})

test('session/event 监听器抛错不影响宿主（吞掉并 warn），且不撤销其它监听', () => {
  const { ctx, listeners, warnings } = fakeCtx({ perms: { allow: ['Edit(./src/**)'] } })
  plugin.apply(ctx)
  const onSE = listeners.get('session/event')
  assert.doesNotThrow(() => onSE(undefined, undefined))
  assert.doesNotThrow(() => onSE({ id: 'x' }, { type: 'turn/end', get data() { throw new Error('boom') } }))
  assert.equal(typeof listeners.get('agent/created'), 'function', '其它监听仍在')
})
