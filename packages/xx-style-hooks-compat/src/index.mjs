// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-hooks-compat/src/index.mjs — M2 hooks 协议适配器 cordis 插件入口
 *
 * 形态同 M1（@howardsong/xx-style-settings/src/index.mjs）：name/inject/apply → disposer。
 *
 * 依赖声明（cordis 纪律：服务属性直接访问必须 inject，未 inject 访问即抛
 * 「cannot get property "X" without inject」）：
 *   inject = ['systemPrompt']  ← SessionStart additionalContext 首帧段承载位，
 *                                为 M2 核心语义，按必需依赖声明（宿主保证服务在场）；
 *                                注册仍带 try-catch 防御（失败告警不炸 boot）。
 *   M1 服务运行时取（ctx.get('xx-style.settings')，免注入读）：M1 缺席时显式告警 +
 *   不注册任何监听器（fail-closed 到「无 hooks」，不静默、不降级假跑）。
 *
 * 注册面（挂接清单：9 类事件，8 个宿主事件位）：
 *   tools/pre-execute   ← PreToolUse + PermissionRequest（近似承载）
 *   tools/post-execute  ← PostToolUse + PostToolUseFailure（isError 分支同监听器）
 *   agent/turn-stopping ← Stop（exit 2 → agent.steer 软引导近似）
 *   subagent/start      ← SubagentStart（观测；stdout 记台账近似）
 *   subagent/end        ← SubagentStop（exit 2 → parent.steer 近似）
 *   agent/created       ← SessionStart（additionalContext → systemPrompt 首帧段）
 *   agent/disposed + session/disposed ← SessionEnd（reason 'other' 近似）
 *
 * 其余 6 类 + 12 类不注册（meta.mjs NOT_PHASE1 清单，README 同文）。
 * 授权不缓存：所有监听器每次触发都经 M1 loadConfig(workdir) 重新解析 hooks——
 * 本包不缓存任何 hook 配置。
 *
 * config 可选字段（测试隔离用，非契约）：
 *   { loadConfig?, runner?, warn?, log?, ledger?, sectionOrder? }
 */

import { appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createListeners } from './register.mjs'
import { createRunner } from './runner.js'
import { createEnabledGate } from './killswitch.mjs'

export const name = 'xx-style-hooks-compat'
export const inject = ['systemPrompt']

// SessionStart 注入段的 section order（集成时可与 M4/M8 对齐调整）
const DEFAULT_SECTION_ORDER = 400

/** 观测兜底文件（诊断用）：ctx.logger 在插件 ctx 上不保证存在（?. 全链会静默吞掉），
 * 故缺省观测双通道：ctx.logger 优先，失败兜底 append 到平台临时区固定文件。
 * 复验时直接读该文件定位 hook stdout 断点（hook-outcome 行含 exitCode/stdoutHead/behavior）。 */
function diagFile() {
  try { return join(tmpdir(), 'xx-style-hooks-compat-diag.log') } catch { return null }
}
function diagAppend(line) {
  const f = diagFile()
  if (!f) return
  try { appendFileSync(f, `${new Date().toISOString()} ${line}\n`, 'utf8') } catch { /* 观测不阻塞 */ }
}

export function apply(ctx, config = {}) {
  const warn = config.warn ?? ((msg) => {
    const text = `xx-style-hooks-compat: ${msg}`
    try { ctx?.logger?.warn?.(text) } catch { /* logger 缺席不阻塞 */ }
    diagAppend(`WARN ${msg}`)
  })
  // hook 执行观测台账（兼容协议 emitHookResponse 对位）：缺省落宿主日志 + 临时区兜底文件
  const log = config.log ?? ((line) => {
    try { ctx?.logger?.info?.(`xx-style-hooks-compat: ${JSON.stringify(line)}`) } catch { /* 不阻塞 */ }
    diagAppend(`LOG ${JSON.stringify(line)}`)
  })
  const ledger = config.ledger ?? ((line) => {
    try { ctx?.logger?.info?.(`xx-style-hooks-compat: ${JSON.stringify(line)}`) } catch { /* 不阻塞 */ }
    diagAppend(`LEDGER ${JSON.stringify(line)}`)
  })

  // 族级急停闸 killswitch：服务闸消费点。
  // 每个监听器首行检查；命中即撤销本包已注册监听器/注入段并直通（热急停）。
  const enabled = createEnabledGate(ctx, name, warn)

  // M1 服务：运行时取（缺席显式告警，不注册监听器——fail-closed，非静默）
  let loadConfig = config.loadConfig
  if (!loadConfig) {
    let settingsService = null
    try {
      settingsService = typeof ctx.get === 'function' ? ctx.get('xx-style.settings') : null
    } catch (err) {
      warn(`xx-style-hooks-compat: ctx.get('xx-style.settings') 抛错：${err?.message ?? err}`)
    }
    if (!settingsService || typeof settingsService.loadConfig !== 'function') {
      warn('xx-style-hooks-compat: M1 服务 xx-style.settings 未登记（M1 未装或加载序在后）——不注册任何 hook 监听器。' +
        '处置：先装/先载 @howardsong/xx-style-settings，再重启宿主加载本插件。')
      return () => { /* 未注册任何资源 */ }
    }
    loadConfig = (workdir) => settingsService.loadConfig(workdir)
  }

  const runner = config.runner ?? createRunner({ warn })

  const listeners = createListeners({
    loadConfig,
    runner,
    warn,
    log,
    ledger,
    docMech: config.docMech,
  })

  const disposers = []
  let revoked = false
  /** killswitch 命中时的撤销：全部已注册监听器 + 注入段（一次性；幂等） */
  const revokeRegistrations = () => {
    if (revoked) return
    revoked = true
    for (const d of disposers.splice(0)) {
      try { d?.() } catch { /* 幂等 */ }
    }
    warn('xx-style-hooks-compat: killswitch 命中——已撤销本包全部已注册监听器与 SessionStart 注入段（热急停）')
  }
  const tryOn = (event, listener) => {
    if (typeof ctx.on !== 'function') {
      warn(`xx-style-hooks-compat: ctx.on 不可用，事件 ${event} 未注册`)
      return
    }
    try {
      const off = ctx.on(event, listener)
      if (typeof off === 'function') disposers.push(off)
    } catch (err) {
      warn(`xx-style-hooks-compat: 注册 ${event} 失败：${err?.message ?? err}`)
    }
  }

  /** killswitch 首行消费包装：命中即撤销注册面并直通（waterfall 监听器把控制权交回 next） */
  const gated = (listener) => function gatedListener(...args) {
    if (!enabled()) {
      revokeRegistrations()
      const next = args[args.length - 1]
      return typeof next === 'function' ? next() : undefined
    }
    return listener.apply(this, args)
  }

  if (!enabled()) {
    warn('xx-style-hooks-compat: killswitch 命中（hooksKillswitch.isDisabled=true）——不注册任何 hook 监听器与注入段（急停；恢复需移除标记并重新加载插件）')
    return () => { /* 未注册任何资源 */ }
  }

  tryOn('tools/pre-execute', gated(listeners.onPreExecute))
  tryOn('tools/post-execute', gated(listeners.onPostExecute))
  tryOn('agent/turn-stopping', gated(listeners.onTurnStopping))
  tryOn('subagent/start', gated(listeners.onSubagentStart))
  tryOn('subagent/end', gated(listeners.onSubagentEnd))
  tryOn('agent/created', gated(listeners.onAgentCreated))
  tryOn('agent/disposed', gated(listeners.onAgentDisposed))
  tryOn('session/disposed', gated(listeners.onSessionDisposed))

  // SessionStart 注入段：additionalContext → systemPrompt 首帧段。
  // systemPrompt 已入 inject（必需依赖）；try-catch 仅防御注册期失败（告警不炸 boot）。
  if (typeof ctx?.systemPrompt?.section === 'function') {
    try {
      const offSection = ctx.systemPrompt.section({
        name: 'xx-style-hooks-session-start',
        order: config.sectionOrder ?? DEFAULT_SECTION_ORDER,
        // 每轮取值：killswitch 命中时给空串（已注册段的运行时止血；整段撤销由 gated 首行触发执行）
        text: (context) => (enabled() ? listeners.sessionStartSectionText(context) : ''),
      })
      if (typeof offSection === 'function') disposers.push(offSection)
    } catch (err) {
      warn(`xx-style-hooks-compat: systemPrompt 段注册失败：${err?.message ?? err}`)
    }
  } else {
    warn('xx-style-hooks-compat: ctx.systemPrompt.section 不可用，SessionStart additionalContext 注入段未注册（hook 仍执行、stdout 记台账）')
  }

  return () => {
    for (const d of disposers) {
      try { d?.() } catch { /* 幂等 */ }
    }
    listeners._resetSessionContexts()
  }
}

// 纯函数出口（测试与族内复用）
export { createListeners, createRunner }
export { matcherApplies, expandHooksForEvent, collectPhase1Hooks, selectMatchingHooks } from './matcher.mjs'
export { parseHookOutput, interpretHookResult, cancelledOutcome, spawnFailureOutcome, timeoutOutcome, CANCELLED_FEEDBACK } from './output.mjs'
export { toPreToolDecision, toPostToolDecision, toStopSteer, toSessionStartInjection, aggregateOutcomes, userMessage } from './decision.mjs'
export { baseHookInput, preToolUseInput, postToolUseInput, postToolUseFailureInput, permissionRequestInput, stopInput, subagentStopInput, subagentStartInput, sessionStartInput, sessionEndInput, serializeHookInput } from './input.mjs'
export { classifyRunResult } from './runner.js'
export { SOURCE_EVENT, PHASE1_EVENTS, BLOCKING_EVENTS, NOT_PHASE1, HOOK_FIELD_SUPPORT, STDOUT_SEMANTICS } from './meta.mjs'
