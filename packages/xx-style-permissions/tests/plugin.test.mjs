// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/plugin.test.mjs — cordis 插件形态单测（apply/注册/fail 语义/服务面）
 * 形态参照：M2 tests/protocol.test.mjs 的注入式测试策略（fake ctx + fake loadConfig）。
 * 运行：node --test --test-isolation=none tests/plugin.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import * as plugin from '../src/index.mjs'

const WD = 'C:/work/proj'

function fakeCfg(perms = {}) {
  return {
    compatConfigDir: 'C:/home/t/.claude',
    workdir: WD,
    paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
    perSource: { user: null, project: Object.keys(perms).length ? { permissions: perms } : null, local: null, policy: null },
    settings: { permissions: perms },
  }
}

/** fake cordis ctx（形态对齐 M2 测试策略） */
function fakeCtx({ m1 = true, perms = {}, defaultMode, tools = true } = {}) {
  const services = new Map()
  const warnings = []
  const logs = []
  const listeners = new Map()
  const restrictCalls = []
  const settings = { permissions: { ...(defaultMode ? { defaultMode } : {}), ...perms } }
  if (m1) services.set('xx-style.settings', { loadConfig: () => fakeCfg(settings.permissions) })
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: tools
      ? {
          restrict: (r) => { restrictCalls.push(r); return () => restrictCalls.pop() },
          // definitions() 契约形态：definition 对象数组带 name
          definitions: () => ['read', 'write', 'edit', 'bash', 'glob', 'grep'].map(n => ({ name: n })),
        }
      : undefined,
    logger: { warn: (m) => warnings.push(m), info: (m) => logs.push(m) },
  }
  return { ctx, services, warnings, logs, listeners, restrictCalls }
}

test('导出契约：name/inject/apply', () => {
  assert.equal(plugin.name, 'xx-style-permissions')
  assert.deepEqual(plugin.inject, ['xx-style.settings', 'tools', 'approval']) // M1 + 宿主 tools 均为必需依赖：声明式注入（cordis 等提供方 active 才跑 apply）
  assert.equal(typeof plugin.apply, 'function')
})

test('M1 在场：pre-execute 注册 + 服务登记 + disposer 可撤销', async () => {
  const { ctx, listeners, services } = fakeCtx({ perms: { deny: ['WebFetch'] } })
  const disposer = plugin.apply(ctx)
  assert.equal(listeners.has('tools/pre-execute'), true)
  assert.equal(services.has('xx-style.permissions'), true)
  disposer()
  assert.equal(listeners.has('tools/pre-execute'), false)
  assert.equal(services.has('xx-style.permissions'), false)
})

test('onPreExecute: deny 路径返回 decision 且不调 next（方案 2.4 约束 2）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { deny: ['WebFetch'] } })
  plugin.apply(ctx)
  const onPreExecute = listeners.get('tools/pre-execute')
  let nextCalled = 0
  const decision = await onPreExecute(
    { name: 'web_fetch', arguments: { url: 'https://x' }, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(decision.kind, 'deny')
  assert.equal(nextCalled, 0)
})

test('onPreExecute: 无规则写面 → 交宿主（审批面摘除：不产 ask，恰好一次 next，返回下游结果）', async () => {
  const { ctx, listeners, logs } = fakeCtx({})
  plugin.apply(ctx, { log: (e) => logs.push(e) })
  const onPreExecute = listeners.get('tools/pre-execute')
  let nextCalled = 0
  const decision = await onPreExecute(
    { name: 'write', arguments: { file_path: `${WD}/a.js` }, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1)
  assert.deepEqual(decision, { kind: 'allow' })
  const j = logs.find((l) => l.kind === 'permission-judge')
  assert.equal(j.decision, 'allow')
  assert.equal(j.allowedBy, 'host-approval')
})

test('审批面：服务面无 pendingList/answer/sessionRulesSnapshot（不自弹卡/不记规则）；approval/request 注册为白名单自动许可应答者（prepend）；守卫面仍在', async () => {
  const { ctx, listeners, services } = fakeCtx({})
  plugin.apply(ctx)
  const svc = services.get('xx-style.permissions')
  for (const k of ['pendingList', 'answer', 'sessionRulesSnapshot']) assert.equal(k in svc, false, `${k} 不得再暴露`)
  assert.equal(typeof listeners.get('approval/request'), 'function', '自动许可应答者已注册')
  assert.equal(typeof listeners.get('tools/post-execute'), 'function', '两步法重试提示已注册')
  assert.ok(listeners.has('tools/pre-execute') && listeners.has('session/disposed'), '守卫面仍在')
})

test('onPreExecute: 放行路径恰好一次 next()（waterfall 纪律）', async () => {
  const { ctx, listeners } = fakeCtx({ perms: { allow: ['Bash(git status)'] } })
  plugin.apply(ctx)
  const onPreExecute = listeners.get('tools/pre-execute')
  let nextCalled = 0
  const decision = await onPreExecute(
    { name: 'bash', arguments: { command: 'git status' }, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1)
  assert.deepEqual(decision, { kind: 'allow' })
})

test('M1 缺席：不注册 pre-execute（fail-closed 部署语义）+ judge fail-loud + 告警', async () => {
  const { ctx, listeners, warnings, services } = fakeCtx({ m1: false })
  const disposer = plugin.apply(ctx)
  assert.equal(listeners.has('tools/pre-execute'), false)
  assert.ok(warnings.some(w => w.includes('M1 服务 xx-style.settings 未登记')))
  const svc = services.get('xx-style.permissions')
  assert.throws(() => svc.judge({ name: 'bash', arguments: {} }), /fail-loud|M1 未登记/)
  disposer()
})

test('服务面 judge: 直调判定（mode 缺省=状态机值）', async () => {
  const { ctx, services } = fakeCtx({ perms: { deny: ['WebFetch'] } })
  plugin.apply(ctx)
  const svc = services.get('xx-style.permissions')
  const r = svc.judge({ name: 'web_fetch', arguments: {} }, { workdir: WD })
  assert.equal(r.decision.kind, 'deny')
})

test('服务面 mode.setMode: plan 切换 → write deny + restrict 注册', async () => {
  const { ctx, services, restrictCalls } = fakeCtx({})
  plugin.apply(ctx)
  const svc = services.get('xx-style.permissions')
  const before = svc.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { workdir: WD })
  assert.equal(before.decision, null) // default：无规则 → 交宿主
  const r = svc.mode.setMode('plan')
  assert.equal(r.ok, true)
  const after = svc.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { workdir: WD })
  assert.equal(after.decision.kind, 'deny') // plan 写面兜底
  assert.equal(restrictCalls.length, 1) // plan restrict 注册（宇宙可枚举）
  svc.mode.reset()
  assert.equal(svc.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { workdir: WD }).decision, null)
})

test('defaultMode=plan（settings）: 初始即 plan + restrict 注册', async () => {
  const { ctx, restrictCalls } = fakeCtx({ defaultMode: 'plan' })
  plugin.apply(ctx)
  const svc = ctx.get('xx-style.permissions')
  const r = svc.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { workdir: WD })
  assert.equal(r.decision.kind, 'deny')
  assert.equal(restrictCalls.length, 1)
})

test('defaultMode 非法值: 回退 default + 告警（枚举外不猜语义）', async () => {
  const { ctx, warnings } = fakeCtx({ defaultMode: 'yolo' })
  plugin.apply(ctx)
  assert.ok(warnings.some(w => w.includes('defaultMode')))
  const svc = ctx.get('xx-style.permissions')
  const r = svc.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { workdir: WD })
  assert.equal(r.decision, null)
})

test('配置读取抛错: 不替宿主做决定——告警并交宿主管线（next 恰好一次；审批面摘除前为 fail-closed ask，never 态本就降级为 next）', async () => {
  const services = new Map()
  const warnings = []
  const listeners = new Map()
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    logger: { warn: (m) => warnings.push(m), info: () => {} },
  }
  services.set('xx-style.settings', { loadConfig: () => { throw new Error('disk unavailable') } })
  plugin.apply(ctx)
  const onPreExecute = listeners.get('tools/pre-execute')
  let nextCalled = 0
  const decision = await onPreExecute(
    { name: 'read', arguments: { file_path: `${WD}/a.js` }, agent: { session: { cwd: WD } } },
    async () => { nextCalled++; return { kind: 'allow' } },
  )
  assert.equal(nextCalled, 1)
  assert.deepEqual(decision, { kind: 'allow' })
  assert.ok(warnings.some((w) => /配置解析失败/.test(w) && /交宿主/.test(w)))
})

test('tightenTools: 服务面暴露（M9 迁移接口）', async () => {
  const { ctx, services } = fakeCtx({})
  plugin.apply(ctx)
  const svc = services.get('xx-style.permissions')
  assert.deepEqual(svc.tightenTools(['a', 'b'], ['b', 'c']), ['b'])
  assert.deepEqual(svc.tightenTools(undefined, ['b']), ['b'])
  assert.equal(svc.tightenTools(undefined, undefined), undefined)
})

test('loadConfig 每次判定重新调用（3 次触发计数=3，无缓存）', async () => {
  const services = new Map()
  const warnings = []
  const listeners = new Map()
  let loadCount = 0
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    logger: { warn: (m) => warnings.push(m), info: () => {} },
  }
  services.set('xx-style.settings', {
    loadConfig: () => { loadCount++; return fakeCfg({ allow: ['Bash(git status)'] }) },
  })
  plugin.apply(ctx) // apply 初始化自读一次（defaultMode 面）
  const bootCount = loadCount
  const onPreExecute = listeners.get('tools/pre-execute')
  const next = async () => ({ kind: 'allow' })
  await onPreExecute({ name: 'bash', arguments: { command: 'git status' }, agent: { session: { cwd: WD } } }, next)
  await onPreExecute({ name: 'bash', arguments: { command: 'git status' }, agent: { session: { cwd: WD } } }, next)
  await onPreExecute({ name: 'bash', arguments: { command: 'git status' }, agent: { session: { cwd: WD } } }, next)
  assert.equal(loadCount - bootCount, 3) // 每次工具调用恰好一次 loadConfig（授权不缓存）
})

test('顺带1 专测: sideEffectOf 每次判定重新探测（M6 后登记即时生效）', async () => {
  const services = new Map()
  const warnings = []
  const listeners = new Map()
  const extrasBox = { extras: null } // M6 晚登记场景：apply 时不在场，判定中途登记
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => (n === 'xx-style.tools-extras' ? extrasBox.extras : services.get(n)),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: {
      restrict: () => () => {},
      definitions: () => ['read', 'write', 'custom_ro'].map(n => ({ name: n })),
    },
    logger: { warn: (m) => warnings.push(m), info: () => {} },
  }
  services.set('xx-style.settings', { loadConfig: () => fakeCfg({}) })
  plugin.apply(ctx)
  const svc = services.get('xx-style.permissions')
  // M6 未登记：custom_ro 声明缺失 → plan 下 unknown → 交宿主（decision=null，allowedBy=host-approval）
  const before = svc.judge({ name: 'custom_ro', arguments: {} }, { mode: 'plan', workdir: WD })
  assert.equal(before.decision, null)
  assert.equal(before.trace.allowedBy, 'host-approval')
  // M6 后登记（带 sideEffectOf 声明表）：同一 judge 再判 → readOnly → 放行（decision=null）
  extrasBox.extras = { sideEffectOf: (n) => (n === 'custom_ro' ? { readOnly: true, sideEffectScope: 'none' } : undefined) }
  const after = svc.judge({ name: 'custom_ro', arguments: {} }, { mode: 'plan', workdir: WD })
  assert.equal(after.decision, null)
  assert.equal(after.trace.allowedBy, 'decl:readonly')
  // planRestriction 宇宙同样即时刷新：custom_ro 进 allow
  const pr = svc.planRestriction()
  assert.ok(pr.restriction.allow.includes('custom_ro'))
})
