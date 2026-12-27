// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/inject-timing.test.mjs — fiber 竞态时序测试（真 cordis，非自建 mock）
 *
 * 背景：cordis 严格模式 ctx.get(name) 在提供方 fiber 未 active
 * （state!==2）时返回 undefined 且不等待。若本包先于 M1 加载且 inject=[]，
 * apply 在 M1 激活窗口内跑到 → 误判 M1 缺席 → 登记 fail-loud 桩。
 * 修法：inject=['xx-style.settings'] 声明式注入，等提供方就绪才跑 apply。
 *
 * cordis 来源：环境变量 XX_STYLE_CORDIS_INDEX > dsh-plugin-testkit 运行时副本 > 全局 dsh 安装；
 * 三者皆不可达时整文件 skip（标明原因，不假装通过）。
 * 运行：node --test --test-isolation=none tests/inject-timing.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import * as plugin from '../src/index.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))

function resolveCordis() {
  const candidates = [
    process.env.XX_STYLE_CORDIS_INDEX,
    // 运行时副本（同级布局：<repo>/pkgs/dev/@dsh/<pkg> → 上溯 5 级到仓库根）
    path.resolve(HERE, '..', '..', '..', '..', '..', '..',
      'dsh-plugin-testkit', '.runtimes', '0.2.2-rc.5', 'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js'),
    path.join(os.homedir(), 'App' + 'Data', 'Roaming', 'npm', 'node_modules', '@deepseek-ai', 'dsh',
      'node_modules', '@deepseek-ai', 'cordis', 'lib', 'index.js'),
  ].filter(Boolean)
  return candidates.find((p) => { try { return fs.statSync(p).isFile() } catch { return false } }) ?? null
}

const CORDIS = resolveCordis()
const tick = () => new Promise((r) => setTimeout(r, 5))

const WD = 'C:/work/proj'
/** M1 loadConfig 返回形态（与 plugin.test.mjs fakeCfg 同形，最小字段） */
const cfgWithDeny = () => ({
  compatConfigDir: 'C:/home/t/.claude',
  workdir: WD,
  paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
  perSource: { user: null, project: { permissions: { deny: ['WebFetch'] } }, local: null, policy: null },
  settings: { permissions: { deny: ['WebFetch'] } },
})

/** M1 形态的提供方：provide 后仍 await 一拍才结束 apply=制造「已登记但 fiber 尚未 active」窗口 */
function m1Provider() {
  return {
    name: 'fake-m1-for-timing',
    inject: [],
    async apply(ctx) {
      ctx.provide('xx-style.settings', { loadConfig: () => cfgWithDeny() })
      await tick()
    },
  }
}

/** 把真插件的 inject 覆盖成指定值（其余导出原样）——用于反例对照 */
const withInject = (inject) => ({ ...plugin, inject })

/**
 * 宿主 tools 服务形态的提供方（tools 为必需依赖，真 cordis 测试须提供它，
 * 否则插件 apply 永不跑——这正是 inject 契约的预期行为，不是测试缺陷）。
 * definitions() 契约形态：definition 对象数组带 name。
 */
function toolsProvider(bag) {
  return {
    name: 'fake-tools-for-timing',
    inject: [],
    apply(ctx) {
      ctx.provide('tools', {
        definitions: () => ['read', 'write', 'edit', 'bash'].map(n => ({ name: n })),
        restrict: (r) => { bag.restrictCalls.push(r); return () => {} },
      })
    },
  }
}

/** 宿主 approval 服务形态（M3 必需依赖）：overrideOf 公开、config.policy 公开 */
function approvalProvider(policy = 'ask') {
  return {
    name: 'fake-approval-for-timing',
    inject: [],
    apply(ctx) {
      ctx.provide('approval', { overrideOf: () => undefined, config: { policy } })
    },
  }
}

const SKIP_REASON = '真 cordis 不可达（XX_STYLE_CORDIS_INDEX / testkit 运行时副本 / 全局 dsh 均无）——本测试不用自建 mock 顶替'
/** 真 cordis 不可达时显式 skip（不假装通过、不自建 mock 顶替） */
const realTest = (name, fn) => test(name, async (t) => {
  if (!CORDIS) { t.skip(SKIP_REASON); return }
  await fn(t)
})

realTest('时序：先于 M1 加载，inject 声明下 apply 等 M1 active 才跑，拿到真判定面而非缺席桩', async (t) => {
  const { Context } = await import(pathToFileURL(CORDIS).href)
  const root = new Context()
  // 消费者先加载（加载序靠前=竞态窗口），M1 后加载且 apply 异步
  root.plugin(withInject(plugin.inject))
  root.plugin(m1Provider())
  root.plugin(toolsProvider({ restrictCalls: [] }))
  root.plugin(approvalProvider())
  await tick(); await tick(); await tick()

  const svc = root.get('xx-style.permissions')
  assert.ok(svc, '服务应已登记')
  assert.notEqual(svc._m1Absent, true, '不得走到「M1 缺席」桩分支')
  const { decision } = svc.judge({ name: 'WebFetch', arguments: {} }, { workdir: WD })
  assert.equal(decision?.kind, 'deny', '规则面成立：WebFetch 应判 deny')
})

realTest('时序反例（复现原缺陷）：同序下 inject=[] 时 apply 跑在 M1 激活窗口内→误判缺席→登记桩', async (t) => {
  const { Context } = await import(pathToFileURL(CORDIS).href)
  const root = new Context()
  root.plugin(withInject([]))
  root.plugin(m1Provider())
  await tick(); await tick(); await tick()

  const svc = root.get('xx-style.permissions')
  assert.ok(svc, '桩服务应已登记')
  assert.equal(svc._m1Absent, true, 'inject=[] 复现：M1 实际在场却被判缺席')
  // 窗口过后 M1 确实在场（证明不是 M1 没加载，而是 apply 跑早了）
  assert.equal(typeof root.get('xx-style.settings')?.loadConfig, 'function')
})

realTest('可选依赖 M6 sideEffectOf：按需取——apply 后才登记的 xx-style.tools-extras 在判定时即时生效', async (t) => {
  const { Context } = await import(pathToFileURL(CORDIS).href)
  const root = new Context()
  root.plugin(withInject(plugin.inject))
  root.plugin(m1Provider())
  root.plugin(toolsProvider({ restrictCalls: [] }))
  root.plugin(approvalProvider())
  await tick(); await tick(); await tick()

  const svc = root.get('xx-style.permissions')
  assert.equal(svc._m1Absent, undefined)
  // M6 在 M3 之后才登记副作用声明
  root.plugin({
    name: 'fake-m6-for-timing', inject: [],
    apply(ctx) { ctx.provide('xx-style.tools-extras', { sideEffectOf: (n) => (n === 'Bash' ? true : undefined) }) },
  })
  await tick(); await tick()
  const r = svc.planRestriction()
  assert.ok(r && typeof r === 'object', 'planRestriction 走 sideEffectOf 按需取路径不抛')
})

test('inject 契约：tools 与 approval 为必需依赖（与 xx-style.settings 同列）', () => {
  // approval：宿主审批策略服务——M3 必须读它才能在 never 模式下不替宿主做决定
  assert.deepEqual(plugin.inject, ['xx-style.settings', 'tools', 'approval'])
})

realTest('同族反例：inject 不含 tools（旧声明）时 setMode("plan") 直取 ctx.tools 抛 cannot get property "tools" without inject', async (t) => {
  const { Context } = await import(pathToFileURL(CORDIS).href)
  const root = new Context()
  // 旧声明（只注入 M1）+ tools 提供方在场：服务在场≠可取——未 inject 照样抛
  root.plugin(withInject(['xx-style.settings']))
  root.plugin(m1Provider())
  root.plugin(toolsProvider({ restrictCalls: [] }))
  await tick(); await tick(); await tick()

  const svc = root.get('xx-style.permissions')
  assert.ok(svc, '服务应已登记（M1 已注入）')
  assert.equal(typeof root.get('tools')?.restrict, 'function', 'tools 提供方确实在场')
  assert.throws(() => svc.mode.setMode('plan'), /cannot get property "tools" without inject/,
    'plan 分支 :144 直取 ctx.tools?.restrict——可选链挡不住 cordis 的属性读取拦截')
})

realTest('同族修复：inject 含 tools 时 setMode("plan") 正常走到 ctx.tools.restrict 注册', async (t) => {
  const { Context } = await import(pathToFileURL(CORDIS).href)
  const root = new Context()
  const bag = { restrictCalls: [] }
  // tools 提供方故意晚于消费者加载：inject 声明下 apply 应等它就绪（时序面同时得证）
  root.plugin(withInject(plugin.inject))
  root.plugin(m1Provider())
  await tick()
  root.plugin(toolsProvider(bag))
  root.plugin(approvalProvider())
  await tick(); await tick(); await tick()

  const svc = root.get('xx-style.permissions')
  assert.ok(svc, '服务应已登记')
  assert.equal(svc._m1Absent, undefined)
  const r = svc.mode.setMode('plan')
  assert.equal(r.ok, true, `setMode 应成功（实际 ${JSON.stringify(r)}）`)
  assert.equal(bag.restrictCalls.length, 1, 'plan 只读 restrict 经 ctx.tools.restrict 注册一次')
  assert.ok(Array.isArray(bag.restrictCalls[0]?.allow), 'restrict 产物为 allow 形态')
})
