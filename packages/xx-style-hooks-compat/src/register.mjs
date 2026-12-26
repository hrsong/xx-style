// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-hooks-compat/src/register.mjs — DSH 事件监听器实现（dispatch 层到宿主事件的接线）
 *
 * 宿主契约锚（实读，勿凭记忆改）：
 *   tools/pre-execute(exec, next)   waterfall，四态 decision；exec={callId,name,arguments,agent,signal}
 *                                   （dsh-tools lib/types/events.d.ts:17, contracts.d.ts:163-191,334-349）
 *   tools/post-execute(exec, result, next) waterfall（events.d.ts:40；PostToolDecision contracts.d.ts:355-370）
 *   agent/turn-stopping({agent,turn,signal}) serial，无返回通道；续跑=agent.steer(UserMessage)
 *                                   （dsh-agent lib/types/runtime-types.d.ts:407-427）
 *   agent/created({agent,source,signal?}) serial；source: 'startup'|'resume'|'clear'|'compact'
 *                                   （runtime-types.d.ts:255-259,130）
 *   agent/disposed({agent}) emit（runtime-types.d.ts:268-270）
 *   session/disposed(session) emit（dsh-session lib/types/index.d.ts:52）
 *   subagent/start(info,parent) / subagent/end(info,parent) emit
 *                                   （dsh-subagent lib/types/lifecycle.d.ts:23-24）
 *   ctx.on(event, listener) → disposer
 *   systemPrompt 段注册 ctx.systemPrompt.section({name, order, text})
 *
 * waterfall 纪律（约束 2）：next() 严格单次——放行路径恰好一次 next()；拒绝路径不调 next 直接返回 decision。
 */

import { createDispatch } from './dispatch.mjs'
import { createRunner } from './runner.js'
import path from 'node:path'
import {
  baseHookInput, preToolUseInput, postToolUseInput, postToolUseFailureInput,
  permissionRequestInput, stopInput, subagentStopInput, subagentStartInput,
  sessionStartInput, sessionEndInput,
} from './input.mjs'
import { toPreToolDecision, toPostToolDecision, toStopSteer, toSessionStartInjection, userMessage } from './decision.mjs'
import { SOURCE_EVENT } from './meta.mjs'
import { createDocMech } from './docmech.mjs'

const isAbsPath = (v) => typeof v === 'string' && v.trim() !== '' && (path.isAbsolute(v) || /^[A-Za-z]:[\\/]/.test(v))

/**
 * 会话工作目录的真字段：宿主 Session 上取 `session.header.cwd`（dsh-session/src/types.ts 的
 *   `SessionHeader.cwd?: string` canonical absolute working directory；dsh-session/src/session.ts 的
 *   `Session.header`）；子代理继承父 header.cwd（dsh-subagent/src/child-agent.ts 的 childSessionMeta）。
 *   Session 上并无 `session.cwd` 字段（取到的是 undefined），故不能拿它当兜底来源。
 * 多候选依次试：header.cwd → 旧形态 session.cwd / agent.cwd（兼容旧宿主/测试桩）→ workingDirectory 服务的
 * live 目录（session 被 workspace-root/change 移动后；排除服务缺省 defaultDirectory，那个可能是宿主 cwd）。
 * 取不到（或不是绝对路径）→ null。永不返回 process.cwd()。
 */
export function sessionCwdOf(agent) {
  const session = agent?.session
  for (const v of [session?.header?.cwd, session?.cwd, agent?.cwd]) if (isAbsPath(v)) return v
  try {
    const wd = agent?.ctx?.get?.('workingDirectory')
    const live = wd?.get?.(session)
    if (isAbsPath(live) && live !== wd?.defaultDirectory) return live
  } catch { /* 服务缺席/抛错：视同取不到 */ }
  return null
}

/**
 * 构建全部监听器（不注册；注册由 index.mjs apply 统一做，便于测试注入）。
 *
 * @param {object} deps
 * @param {(workdir: string) => Promise<object>|object} deps.loadConfig - M1 loadCompatConfig（shape 契约，勿改）
 * @param {object} [deps.runner] - createRunner 产出（可注入假执行器；缺省=真实 spawn）
 * @param {(msg: string) => void} [deps.warn]
 * @param {(line: object) => void} [deps.log] - 台账（transcript stdout / 非阻塞错误）
 * @param {(line: object) => void} [deps.ledger] - SessionEnd/SubagentStart 观测台账
 * @param {(workdir: string) => Promise<object>} [deps.docMech] - 回合收尾文档检查与自动入库（Stop 尾段；缺省=createDocMech 真实 spawn）
 */
export function createListeners(deps) {
  const warn = deps.warn ?? (() => {})
  const log = deps.log ?? (() => {})
  const ledger = deps.ledger ?? (() => {})
  const runner = deps.runner ?? createRunner({ warn })
  const docMech = deps.docMech ?? createDocMech({ warn, log })
  const dispatch = createDispatch({
    // settings 每次按调用 workdir 重新解析（授权不缓存）
    loadSettings: (workdir) => Promise.resolve(deps.loadConfig(workdir)).then((cfg) => cfg?.settings ?? {}),
    runner, warn, log,
  })

  // —— 会话观测态（仅缓存注入文本，不缓存 hooks 配置） ——
  const sessionStartContexts = new Map() // sessionKey → { text, initialUserMessage }
  const sessionKeyOf = (session) => String(session?.id ?? '?')

  /** 会话工作目录（其它 hook 用：hook 子进程 cwd、loadConfig 工作目录、hook input.cwd）。保留原样；文档机制不走它，走 sessionCwdOf */
  const workdirOf = (agent) => agent?.session?.cwd ?? process.cwd()

  /** BaseHookInput 公共参数提取 */
  function baseOf(agent, workdir) {
    return baseHookInput({
      sessionId: agent?.session?.id,
      transcriptPath: '', // 近似：DSH 无对等转录路径面（README 列明）
      cwd: workdir,
      // permissionMode/agentId/agentType：DSH 无对等面，不设值（协议可选字段，不落键）
    })
  }

  // ---------------------------------------------------------------- pre-execute
  async function onPreExecute(exec, next) {
    const workdir = workdirOf(exec.agent)
    const base = baseOf(exec.agent, workdir)
    const cancelled = exec.signal?.aborted === true

    // 1) PreToolUse（阻断型：exit 2/decision deny → DSH deny；ask → DSH ask）
    const pre = await dispatch.dispatchEvent({
      event: SOURCE_EVENT.PRE_TOOL_USE,
      input: preToolUseInput(base, { name: exec.name, arguments: exec.arguments, callId: exec.callId }),
      matchQuery: exec.name,
      signal: exec.signal,
      cwd: workdir,
    })
    const preTranslated = toPreToolDecision(pre.aggregated, { cancelled, warn })
    if (preTranslated.decision) {
      for (const n of pre.notes) log({ kind: 'hook-note', event: 'PreToolUse', note: n })
      return preTranslated.decision // 拒绝路径：不调 next
    }

    // 2) PermissionRequest 近似承载（属部分覆盖，如实标注）：hook decision deny → DSH deny；
    //    allow → 继续瀑布。宿主 approval 服务面不触发此 hook（近似边界，README 列明）。
    const perm = await dispatch.dispatchEvent({
      event: SOURCE_EVENT.PERMISSION_REQUEST,
      input: permissionRequestInput(base, { name: exec.name, arguments: exec.arguments, callId: exec.callId }),
      matchQuery: exec.name,
      signal: exec.signal,
      cwd: workdir,
    })
    const permTranslated = toPreToolDecision(perm.aggregated, { cancelled, warn })
    if (permTranslated.decision && permTranslated.decision.kind === 'deny') {
      for (const n of perm.notes) log({ kind: 'hook-note', event: 'PermissionRequest', note: n })
      return permTranslated.decision
    }

    // 放行路径：恰好一次 next()
    return next()
  }

  // ---------------------------------------------------------------- post-execute
  async function onPostExecute(exec, result, next) {
    const workdir = workdirOf(exec.agent)
    const base = baseOf(exec.agent, workdir)
    const execView = { name: exec.name, arguments: exec.arguments, callId: exec.callId }
    const cancelled = exec.signal?.aborted === true

    let event = SOURCE_EVENT.POST_TOOL_USE
    let input
    if (result.isError) {
      // PostToolUseFailure 同监听器 isError 分支（中断标记 is_interrupt/is_timeout）
      event = SOURCE_EVENT.POST_TOOL_USE_FAILURE
      const code = result.error?.info?.code ?? ''
      input = postToolUseFailureInput(base, execView, {
        message: result.error?.message ?? 'tool failed',
        errorName: result.error?.info?.name,
        isInterrupt: code === 'ABORTED' || code === 'ABORTED_BEFORE_DISPATCH',
        isTimeout: code === 'TOOL_TIMEOUT',
      })
    } else {
      input = postToolUseInput(base, execView, {
        value: result.value,
        content: result.content,
        isError: false,
      })
    }

    const dispatched = await dispatch.dispatchEvent({
      event,
      input,
      matchQuery: exec.name,
      signal: exec.signal,
      cwd: workdir,
    })
    if (cancelled && dispatched.aggregated.outcome === 'success' && dispatched.aggregated.behavior === undefined) {
      // 调用方取消：协议语义=PostToolUseFailure(is_interrupt) 反馈；无 hook 配置时直接放行原结果
      return next()
    }
    const translated = toPostToolDecision(dispatched.aggregated, { warn })
    for (const n of dispatched.notes) log({ kind: 'hook-note', event, note: n })
    if (translated.decision) return translated.decision
    return next()
  }

  // ---------------------------------------------------------------- turn-stopping (Stop)
  async function onTurnStopping(payload) {
    const agent = payload.agent
    const workdir = workdirOf(agent)
    const base = baseOf(agent, workdir)
    const dispatched = await dispatch.dispatchEvent({
      event: SOURCE_EVENT.STOP,
      input: stopInput(base, {
        stopHookActive: false, // 一期无重入检测位（近似，README 列明）
        // last_assistant_message：DSH turn-stopping 载荷无此字段 → 不落键（该字段可以未定义）
      }),
      matchQuery: undefined, // Stop 无 matcher 字段
      signal: payload.signal,
      cwd: workdir,
    })
    const { steer, notes } = toStopSteer(dispatched.aggregated, { hookEvent: SOURCE_EVENT.STOP })
    for (const n of notes) log({ kind: 'hook-note', event: 'Stop', note: n })
    if (steer && agent && typeof agent.steer === 'function') {
      // 阻断型 exit 2 的续跑语义 → DSH steer 软引导
      agent.steer(userMessage(steer, { kind: 'xx-style-hook-stop', form: 'steer', summary: 'Stop hook 要求续跑' }))
    }
    // 回合收尾文档检查与自动入库：steer 判定之后串行跑 check → autocommit。
    // 入参只给「会话真 cwd」（sessionCwdOf，取不到传 null→docmech 记 no-cwd 跳过）；绝不传 workdirOf 的 process.cwd() 兜底。
    // 不 await：脚本自带超时（5s/10s）与错误隔离，回合结束永不因它阻塞。
    const docRoot = sessionCwdOf(agent)
    try { Promise.resolve(docMech(docRoot)).catch((err) => warn(`xx-style-hooks-compat: doc mech failed: ${err?.message ?? err}`)) } catch (err) { warn(`xx-style-hooks-compat: doc mech failed: ${err?.message ?? err}`) }
  }

  // ---------------------------------------------------------------- subagent/start
  function onSubagentStart(info, parent) {
    // fire-and-forget；exit 2 被忽略（阻断型错误在此路径不生效）
    const workdir = workdirOf(parent)
    const base = baseOf(parent, workdir)
    dispatch.dispatchEvent({
      event: SOURCE_EVENT.SUBAGENT_START,
      input: subagentStartInput(base, info),
      matchQuery: info?.provider, // 近似：agent_type 对位 DSH provider 名（README 列明）
      cwd: workdir,
    }).then(({ aggregated, notes }) => {
      // stdout「shown to subagent」语义在 DSH 无子代理注入位 → 记台账近似（如实标注）
      if (aggregated.additionalContext || aggregated.plainStdout) {
        ledger({ kind: 'subagent-start-stdout-observed', runId: info?.runId, text: (aggregated.additionalContext ?? aggregated.plainStdout ?? '').slice(0, 500) })
      }
      for (const n of notes) log({ kind: 'hook-note', event: 'SubagentStart', note: n })
    }).catch((err) => warn(`xx-style-hooks-compat: SubagentStart dispatch failed: ${err?.message ?? err}`))
  }

  // ---------------------------------------------------------------- subagent/end (SubagentStop)
  function onSubagentEnd(info, parent) {
    // exit 2 → parent.steer（软引导近似；上游语义是 stderr 给子代理并继续运行）
    const workdir = workdirOf(parent)
    const base = baseOf(parent, workdir)
    dispatch.dispatchEvent({
      event: SOURCE_EVENT.SUBAGENT_STOP,
      input: subagentStopInput(base, info),
      matchQuery: info?.provider,
      cwd: workdir,
    }).then(({ aggregated, notes }) => {
      const { steer } = toStopSteer(aggregated, { hookEvent: SOURCE_EVENT.SUBAGENT_STOP })
      for (const n of notes) log({ kind: 'hook-note', event: 'SubagentStop', note: n })
      const steerTarget = (parent && typeof parent.steer === 'function') ? parent : null
      if (steer && steerTarget) {
        steerTarget.steer(userMessage(steer, { kind: 'xx-style-hook-subagent-stop', form: 'steer', summary: 'SubagentStop hook 要求子代理续跑' }))
      }
    }).catch((err) => warn(`xx-style-hooks-compat: SubagentStop dispatch failed: ${err?.message ?? err}`))
  }

  // ---------------------------------------------------------------- agent/created (SessionStart)
  function onAgentCreated(payload) {
    const agent = payload.agent
    const workdir = workdirOf(agent)
    const base = baseOf(agent, workdir)
    dispatch.dispatchEvent({
      event: SOURCE_EVENT.SESSION_START,
      input: sessionStartInput(base, payload.source), // DSH source 四值与协议约定同集
      matchQuery: payload.source,
      cwd: workdir,
    }).then(({ aggregated }) => {
      const { injectionText, initialUserMessage } = toSessionStartInjection(aggregated)
      if (injectionText || initialUserMessage) {
        sessionStartContexts.set(sessionKeyOf(agent?.session), { text: injectionText, initialUserMessage })
      }
      // initialUserMessage（headless 语义）：记台账不投递（DSH 无首消息注入位，README 列近似）
      if (initialUserMessage) ledger({ kind: 'session-start-initial-user-message-observed', text: initialUserMessage.slice(0, 500) })
    }).catch((err) => warn(`xx-style-hooks-compat: SessionStart dispatch failed: ${err?.message ?? err}`))
  }

  /** SessionStart 注入段（systemPrompt 动态 text；无上下文返回空串=段不出现） */
  function sessionStartSectionText(context) {
    const key = sessionKeyOf(context?.agent?.session)
    const entry = sessionStartContexts.get(key)
    if (!entry || !entry.text) return ''
    const text = entry.text
    sessionStartContexts.delete(key) // 首帧注入一次（SessionStart 附加上下文语义）
    return text
  }

  // ---------------------------------------------------------------- disposed (SessionEnd)
  function sessionEndInputFor(agent) {
    const workdir = workdirOf(agent)
    return sessionEndInput(baseOf(agent, workdir), 'other') // DSH 无 reason 面 → 'other' 近似
  }

  function onAgentDisposed(payload) {
    const agent = payload.agent
    dispatch.dispatchEvent({
      event: SOURCE_EVENT.SESSION_END,
      input: sessionEndInputFor(agent),
      matchQuery: 'other',
      cwd: workdirOf(agent),
    }).then(({ notes }) => {
      for (const n of notes) log({ kind: 'hook-note', event: 'SessionEnd', note: n })
    }).catch((err) => warn(`xx-style-hooks-compat: SessionEnd(agent/disposed) dispatch failed: ${err?.message ?? err}`))
  }

  function onSessionDisposed(session) {
    // session/disposed：以 session 自身为观测面（无 agent 载荷；cwd 用 session.cwd）
    const workdir = session?.cwd ?? process.cwd()
    dispatch.dispatchEvent({
      event: SOURCE_EVENT.SESSION_END,
      input: sessionEndInput(baseHookInput({ sessionId: session?.id, transcriptPath: '', cwd: workdir }), 'other'),
      matchQuery: 'other',
      cwd: workdir,
    }).catch((err) => warn(`xx-style-hooks-compat: SessionEnd(session/disposed) dispatch failed: ${err?.message ?? err}`))
  }

  return {
    onPreExecute,
    onPostExecute,
    onTurnStopping,
    onSubagentStart,
    onSubagentEnd,
    onAgentCreated,
    sessionStartSectionText,
    onAgentDisposed,
    onSessionDisposed,
    /** 测试辅助：清注入缓存 */
    _resetSessionContexts: () => sessionStartContexts.clear(),
  }
}
