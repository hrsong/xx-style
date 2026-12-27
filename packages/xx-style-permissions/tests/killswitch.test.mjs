// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/killswitch.test.mjs — 入口件 hooksKillswitch 消费点
 *
 * 可恢复形态：命中不撤销已注册面，每个使用时刻查闸。
 * 覆盖：
 *   ①命中期：监听器照常注册，首行直通 next 一次 + 告警
 *   ②放行：正常注册并判定（deny 规则面；审批面摘除后无规则调用交宿主，不再以 ask 作判据）
 *   ③服务缺席：fail-open + 告警一行
 *   ④服务故障：fail-closed（按停用处理），调用直通
 *   ⑤可恢复（核心）：命中→删标记→同会话下一次调用即恢复判定，三轮反复
 *   ⑥可恢复·plan 可见性面：命中期不注册 restrict，删标记后首次调用补注册
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.mjs'

const WD = 'C:/work/killswitch'

function fakeCfg(perms = {}) {
  return {
    compatConfigDir: 'C:/home/t/.claude',
    workdir: WD,
    paths: {},
    perSource: { user: null, project: null, local: null, policy: null },
    settings: { permissions: perms },
  }
}

/** 带 deny 规则的配置：「恢复判定」的判据=deny 规则命中（审批面摘除后引擎零 ask） */
const loadConfigDeny = () => ({ ...fakeCfg(), perSource: { user: null, project: { permissions: { deny: ['WebFetch'] } }, local: null, policy: null } })

/** 假 cordis ctx：get 服务表（含可翻转的 hooksKillswitch）+ 监听器表 + restrict 调用记录 */
function makeCtx({ disabled = false, service = true, fault = false } = {}) {
  const state = { disabled, fault }
  const services = new Map()
  if (service) {
    services.set('hooksKillswitch', {
      isDisabled: () => {
        if (state.fault) throw new Error('gate-broken')
        return state.disabled
      },
    })
  }
  const warnings = []
  const listeners = new Map()
  const restrictCalls = []
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => {
      listeners.set(ev, fn)
      return () => listeners.delete(ev)
    },
    tools: {
      restrict: (r) => { restrictCalls.push(r); return () => restrictCalls.pop() },
      // 契约形态：definition 对象数组带 name——plan 可见性面需宇宙
      definitions: () => ['read', 'write', 'edit', 'bash', 'glob'].map((n) => ({ name: n })),
    },
    logger: { warn: (m) => warnings.push(m), info: () => {} },
  }
  return { ctx, services, warnings, listeners, state, restrictCalls }
}

const loadConfig = () => fakeCfg()

const WRITE_CALL = { name: 'write', arguments: { file_path: `${WD}/a.js` }, agent: { session: { cwd: WD } } }
const READ_CALL = { name: 'read', arguments: { file_path: `${WD}/a.js` }, agent: { session: { cwd: WD } } }

test('killswitch ①：服务在场 isDisabled=true → 监听器照常注册（可恢复通道）+ 告警；调用直通', async () => {
  const { ctx, warnings, listeners } = makeCtx({ disabled: true })
  const dispose = plugin.apply(ctx, { loadConfig })
  assert.equal(listeners.has('tools/pre-execute'), true, '不撤销：监听器照常注册')
  assert.ok(warnings.some((w) => w.includes('killswitch 命中')), '命中告警一行')
  let nextCalled = 0
  const decision = await listeners.get('tools/pre-execute')(
    { name: 'web_fetch', arguments: {}, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1, '命中即直通：next 恰好一次')
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(typeof dispose, 'function')
  dispose()
  assert.equal(listeners.has('tools/pre-execute'), false, '插件 disposer 仍可整体卸载')
})

test('killswitch ①b（热命中不撤销）：运行中命中 → 首行直通 next 一次且监听器保留', async () => {
  const { ctx, listeners, state } = makeCtx({ disabled: false })
  plugin.apply(ctx, { loadConfig })
  assert.equal(listeners.has('tools/pre-execute'), true, '先正常注册')
  state.disabled = true
  let nextCalled = 0
  const decision = await listeners.get('tools/pre-execute')(
    { name: 'web_fetch', arguments: {}, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1, '命中即直通：next 恰好一次')
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(listeners.has('tools/pre-execute'), true, '不撤销（撤销即不可恢复）')
})

test('killswitch ②：服务在场 isDisabled=false → 正常注册并判定（deny 规则面；审批面摘除后无规则调用交宿主）', async () => {
  const { ctx, listeners } = makeCtx({ disabled: false })
  plugin.apply(ctx, { loadConfig: loadConfigDeny })
  assert.equal(listeners.has('tools/pre-execute'), true)
  const d = await listeners.get('tools/pre-execute')({ name: 'web_fetch', arguments: {} }, async () => ({ kind: 'allow' }))
  assert.equal(d.kind, 'deny')
  let nextCalled = 0
  const passed = await listeners.get('tools/pre-execute')(WRITE_CALL, async () => { nextCalled++; return { kind: 'allow' } })
  assert.equal(nextCalled, 1, '无规则写面交宿主（不再 ask）')
  assert.deepEqual(passed, { kind: 'allow' })
})

test('killswitch ③：服务缺席 → 正常注册 + 告警一行（fail-open，M5 同向）', () => {
  const { ctx, warnings, listeners } = makeCtx({ service: false })
  plugin.apply(ctx, { loadConfig })
  assert.equal(listeners.has('tools/pre-execute'), true, '照常注册')
  assert.ok(warnings.some((w) => w.includes('killswitch 服务缺席')), '缺席告警一行')
})

test('killswitch ④（fault fail-closed）：isDisabled 抛错 → 监听器照常注册（不撤销）+ fail-closed 告警；调用直通', async () => {
  const { ctx, warnings, listeners } = makeCtx({ fault: true })
  const dispose = plugin.apply(ctx, { loadConfig })
  assert.equal(listeners.has('tools/pre-execute'), true, '按停用处理，但注册面保留')
  assert.ok(warnings.some((w) => w.includes('killswitch 服务异常，按停用处理')), 'fail-closed 告警一行')
  let nextCalled = 0
  await listeners.get('tools/pre-execute')(
    { name: 'web_fetch', arguments: {}, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1, 'fault 按停用：直通')
  dispose()
})

test('killswitch ④b（热故障）：运行中 isDisabled 抛错 → 首行直通且监听器保留', async () => {
  const { ctx, listeners, state } = makeCtx({ disabled: false })
  plugin.apply(ctx, { loadConfig })
  assert.equal(listeners.has('tools/pre-execute'), true)
  state.fault = true
  let nextCalled = 0
  const decision = await listeners.get('tools/pre-execute')(
    { name: 'web_fetch', arguments: {}, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1, 'fault 按停用：next 恰好一次')
  assert.deepEqual(decision, { kind: 'allow' })
  assert.equal(listeners.has('tools/pre-execute'), true, '不撤销')
})

test('killswitch ⑤（可恢复）：删标记后同会话下一次调用即恢复判定——反复三轮', async () => {
  const h = makeCtx({ disabled: true })
  plugin.apply(h.ctx, { loadConfig: loadConfigDeny })
  const listener = h.listeners.get('tools/pre-execute')
  const DENIED_CALL = { name: 'web_fetch', arguments: {}, agent: { session: { cwd: WD } } }
  for (let round = 1; round <= 3; round++) {
    // 命中期：直通（不判定）
    let nextCalled = 0
    const passed = await listener(DENIED_CALL, async () => { nextCalled++; return { kind: 'allow' } })
    assert.equal(nextCalled, 1, `第 ${round} 轮命中直通`)
    assert.deepEqual(passed, { kind: 'allow' })
    // 删标记：同会话下一次调用即恢复判定（deny 规则命中）
    h.state.disabled = false
    const judged = await listener(DENIED_CALL, async () => ({ kind: 'allow' }))
    assert.equal(judged.kind, 'deny', `第 ${round} 轮删标记后恢复判定`)
    // 再建标记：下一次调用即重新直通
    h.state.disabled = true
  }
})

test('killswitch ⑥（可恢复·plan 可见性面）：命中期不注册 restrict；删标记后首次调用补注册', async () => {
  const h = makeCtx({ disabled: true })
  plugin.apply(h.ctx, { loadConfig: () => fakeCfg({ defaultMode: 'plan' }) })
  assert.equal(h.restrictCalls.length, 0, '命中期不注册可见性 restrict')
  h.state.disabled = false
  let nextCalled = 0
  const d = await h.listeners.get('tools/pre-execute')(READ_CALL, async () => { nextCalled++; return { kind: 'allow' } })
  assert.equal(h.restrictCalls.length, 1, '删标记后首次调用补注册（无需重载）')
  assert.ok(Array.isArray(h.restrictCalls[0].allow), 'allow 形态（knownTools 可枚举）')
  assert.equal(nextCalled, 1, 'read 在 plan 下放行（走 next）')
  assert.deepEqual(d, { kind: 'allow' })
})

test('killswitch ⑦（可恢复·plan 切出残留）：命中期间切出 plan 不撤销 restrict；删标记后首次调用撤掉残留', async () => {
  const h = makeCtx({ disabled: false })
  plugin.apply(h.ctx, { loadConfig: () => fakeCfg({ defaultMode: 'plan' }) })
  assert.equal(h.restrictCalls.length, 1, 'boot：plan 模式注册 restrict')
  const svc = h.ctx.get('xx-style.permissions')
  h.state.disabled = true
  const r = svc.mode.setMode('default')
  assert.equal(r.ok, true)
  assert.equal(h.restrictCalls.length, 1, '命中期切出 plan：不撤销（撤销被急停挡住，方向更严格）')
  h.state.disabled = false
  await h.listeners.get('tools/pre-execute')(READ_CALL, async () => ({ kind: 'allow' }))
  assert.equal(h.restrictCalls.length, 0, '删标记后首次调用撤掉残留 restrict（无需重载）')
})
