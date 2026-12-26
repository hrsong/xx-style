// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * decision.mjs — 把钩子 outcome 翻译为宿主决策对象（PreTool / PostTool / Stop steer / SessionStart 注入）。
 *
 * 翻译原则：能原样承载的直接承载；宿主无对应通道的（updatedInput 改写、Stop 硬阻断、MCP 输出替换）
 * 以「拒绝 + 建议」或「软引导」近似，并在 notes 中显式标注近似类型，不静默降级。
 */
import { CANCELLED_FEEDBACK } from './output.mjs'

/** 构造一条注入给模型/代理的 user 消息（带来源标注） */
export function userMessage(text, source) {
  const msg = {
    role: 'user',
    content: [{ type: 'text', text: typeof text === 'string' ? text : String(text ?? '') }],
  }
  if (source !== undefined) msg.source = source
  return msg
}

/** PreTool 决策翻译：返回 { decision, notes }；decision=null 表示放行（调用方 next()） */
export function toPreToolDecision(outcome, { cancelled = false, warn = () => {} } = {}) {
  const notes = []
  const o = outcome && typeof outcome === 'object' ? outcome : {}

  if (o.cancelled || o.outcome === 'cancelled') {
    if (cancelled) notes.push('调用已取消 → deny（取消反馈文案）')
    return { decision: { kind: 'deny', reason: o.reason || CANCELLED_FEEDBACK }, notes }
  }
  if (o.outcome === 'blocking') {
    return { decision: { kind: 'deny', reason: o.reason || 'hook blocked the call' }, notes }
  }
  if (o.updatedInput !== undefined) {
    const serialized = JSON.stringify(o.updatedInput)
    notes.push('updatedInput → deny+建议近似')
    return {
      decision: {
        kind: 'deny',
        reason: `钩子返回了 updatedInput，DSH 宿主不支持改写工具入参，已拒绝本次调用；近似建议：请用修正后的入参重试。updatedInput: ${serialized}`,
      },
      notes,
    }
  }
  if (o.behavior === 'deny') {
    return { decision: { kind: 'deny', reason: o.reason || 'hook denied the call' }, notes }
  }
  if (o.behavior === 'ask') {
    return { decision: { kind: 'ask', reason: o.decisionReason }, notes }
  }
  if (o.behavior === 'allow') return { decision: null, notes }
  if (o.outcome === 'success') return { decision: null, notes }
  if (o.outcome === 'non_blocking_error') {
    if (warn) warn(`[hooks-compat] PreToolUse 钩子非阻塞错误（放行）：${o.stderrForUser ?? ''}`)
    return { decision: null, notes }
  }
  void cancelled
  return { decision: null, notes }
}

/** PostTool 决策翻译：block / accept(additionalContexts + value) / 放行 null */
export function toPostToolDecision(outcome, { warn = () => {} } = {}) {
  const notes = []
  const o = outcome && typeof outcome === 'object' ? outcome : {}
  if (o.outcome === 'blocking' || o.outcome === 'cancelled') {
    const reason = o.reason || CANCELLED_FEEDBACK
    return {
      decision: { kind: 'block', feedback: [{ type: 'text', text: reason }] },
      notes,
    }
  }
  if (o.behavior === 'deny') {
    return {
      decision: { kind: 'block', feedback: [{ type: 'text', text: o.reason || 'hook blocked the call' }] },
      notes,
    }
  }

  const decision = { kind: 'accept' }
  let hasAny = false
  if (o.updatedMCPToolOutput !== undefined) {
    decision.value = o.updatedMCPToolOutput
    notes.push('updatedMCPToolOutput → accept.value 近似')
    hasAny = true
  }
  if (typeof o.additionalContext === 'string' && o.additionalContext) {
    decision.additionalContexts = [
      { role: 'user', content: [{ type: 'text', text: o.additionalContext }] },
    ]
    hasAny = true
  }
  if (!hasAny) {
    if (o.outcome === 'non_blocking_error' && warn) {
      warn(`[hooks-compat] PostToolUse 钩子非阻塞错误（放行）：${o.stderrForUser ?? ''}`)
    }
    return { decision: null, notes }
  }
  return { decision, notes }
}

/** Stop / SubagentStop 的续跑软引导翻译 */
export function toStopSteer(outcome, { hookEvent = 'Stop' } = {}) {
  const notes = []
  const o = outcome && typeof outcome === 'object' ? outcome : {}
  if (o.outcome === 'blocking') {
    notes.push(`${hookEvent} 阻断退出码 2 → DSH 无硬阻断通道，以 agent.steer 软引导近似（要求续跑）`)
    return { steer: o.reason || 'hook requested continuation', notes }
  }
  if (o.behavior === 'deny' && o.reason) {
    notes.push(`${hookEvent} decision block → 以 agent.steer 软引导近似（要求续跑）`)
    return { steer: o.reason, notes }
  }
  return { steer: null, notes }
}

/** SessionStart 附加内容翻译：additionalContext 优先，纯文本 stdout 兜底 */
export function toSessionStartInjection(outcome) {
  const o = outcome && typeof outcome === 'object' ? outcome : {}
  const injectionText = typeof o.additionalContext === 'string' && o.additionalContext
    ? o.additionalContext
    : typeof o.plainStdout === 'string'
      ? o.plainStdout
      : ''
  const initialUserMessage = typeof o.initialUserMessage === 'string' && o.initialUserMessage ? o.initialUserMessage : null
  return { injectionText, initialUserMessage }
}

/** 聚合多条钩子的 outcome：deny > ask > allow；附加内容按顺序拼接；非阻塞错误进 notes 不丢 */
export function aggregateOutcomes(results) {
  const list = Array.isArray(results) ? results : []
  const notes = []
  const outcomes = []
  for (const r of list) {
    const o = r && r.outcome && typeof r.outcome === 'object' ? r.outcome : r
    if (!o || typeof o !== 'object') continue
    outcomes.push({ o, hook: r?.hook })
    if (o.outcome === 'non_blocking_error') {
      const cmd = r?.hook?.config?.command ?? 'hook'
      notes.push(`${cmd}: ${o.stderrForUser ?? 'non-blocking failure'}`)
    }
  }

  const aggregated = { outcome: 'success' }
  const pick = (pred) => outcomes.find(({ o }) => pred(o))

  const blocking = pick((o) => o.outcome === 'blocking')
  const denied = pick((o) => o.behavior === 'deny')
  const asked = pick((o) => o.behavior === 'ask')
  const allowed = pick((o) => o.behavior === 'allow')
  const cancelled = pick((o) => o.cancelled === true || o.outcome === 'cancelled')

  if (blocking) {
    aggregated.outcome = 'blocking'
    aggregated.behavior = 'deny'
    aggregated.reason = blocking.o.reason
  } else if (denied) {
    aggregated.behavior = 'deny'
    aggregated.reason = denied.o.reason ?? denied.o.permissionDecisionReason ?? 'hook denied the call'
  } else if (asked) {
    aggregated.behavior = 'ask'
    aggregated.decisionReason = asked.o.decisionReason
  } else if (allowed) {
    aggregated.behavior = 'allow'
  }

  if (cancelled) {
    aggregated.cancelled = true
    if (!aggregated.behavior) {
      aggregated.behavior = 'deny'
      aggregated.reason = cancelled.o.reason || CANCELLED_FEEDBACK
    }
  }

  const contexts = outcomes.map(({ o }) => o.additionalContext).filter((v) => typeof v === 'string' && v !== '')
  if (contexts.length) aggregated.additionalContext = contexts.join('\n')

  const plain = outcomes.map(({ o }) => o.plainStdout).filter((v) => typeof v === 'string' && v !== '')
  if (plain.length) aggregated.plainStdout = plain.join('\n')

  const updated = pick((o) => o.updatedInput !== undefined)
  if (updated) aggregated.updatedInput = updated.o.updatedInput
  const mcpOut = pick((o) => o.updatedMCPToolOutput !== undefined)
  if (mcpOut) aggregated.updatedMCPToolOutput = mcpOut.o.updatedMCPToolOutput
  const cont = pick((o) => o.preventContinuation === true)
  if (cont) aggregated.preventContinuation = true
  const stopR = pick((o) => typeof o.stopReason === 'string')
  if (stopR) aggregated.stopReason = stopR.o.stopReason
  const sysMsg = pick((o) => typeof o.systemMessage === 'string')
  if (sysMsg) aggregated.systemMessage = sysMsg.o.systemMessage

  return { aggregated, notes }
}
