// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/askback.mjs — 子智能体被拒回传 leader
 *
 * 行为要点三处：
 *   1. 证据台账路径 <DSH_HOME 或 ~/.dsh>/xx-style/evidence/（本包无包内写路径）；
 *   2. 段名前缀 xx-style/askback；
 *   3. 回传消息 source.kind 为 'xx-style-askback'（宿主侧可读标识）。
 *
 * 机制（判据依宿主事件）：
 *   被拒形态＝工具级 deny（is_error tool_result），两级文本：
 *   ①沙箱拒："[sandbox: file access denied under workspace-write mode]…escalation available…"
 *   ②升级被 never 审批拒："the user rejected escalating this operation to …; it stays denied, so stop and explain"
 *   子代理 turn 继续并自行收尾（stopReason 多为 completed）——**stopReason 不可作判据**，
 *   判据＝子会话的被拒工具结果记录 + subagent/end.lastAssistantMessage 复核。
 *
 * 流程：
 *   session/event(tool/result) → 命中拒绝标记 → 记 childId→被拒清单
 *   agent/created → 记 childId→parent agent 引用（session.header.parentSession 校验）
 *   subagent/end → 有被拒记录 → parent.steer(回传文案) + 台账
 *   agent/created → 每会话注入 xx-style/askback 约束段（请求端前置）
 *
 * 边界：不改 approvalPolicy:'never'；不碰冻结 INJECTION_TEXT（独立段）；双闸沿用插件级。
 * 事件面：agent/created、steer、session/event；载荷形态见 dsh-subagent/lib/index.js。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { resolveDshStateDir } from './home.mjs'

const DEFAULT_ASKBACK_LEDGER = path.join(resolveDshStateDir(), 'xx-style', 'evidence', 'askback.jsonl')

/** 被拒判定标记（可配；两形态 + 通用审批语）。 */
export const DEFAULT_DENY_MARKERS = Object.freeze([
  'the user rejected escalating',
  'sandbox: file access denied',
  'APPROVAL_REJECTED',
  'approval rejected',
  '审批被拒',
  '需要审批',
  '权限不足',
  'permission denied',
])

export const ASKBACK_SECTION_NAME = 'xx-style/askback'
export const ASKBACK_SECTION_ORDER = -996.4

/** 洞1 降级回传词（lastAssistantMessage 语义词——插件可读的 deny 迹象，无需宿主日志）。 */
export const DEFAULT_DENY_SCAN_WORDS = Object.freeze([
  '被拒', '拒绝', 'denied', 'rejected', 'permission', 'sandbox', '无法写入', '无权限', 'quota', '限流', 'approval',
])

/** 子代理侧约束段（每会话注入；请求端前置——被拒显式回传、禁静默跳过、禁绕道）。 */
export const ASKBACK_CONSTRAINT_TEXT = `【被拒回传纪律】本会话作为子代理运行时，遇沙箱/审批被拒的操作：
- 禁静默跳过、禁绕道规避——终报必须显式列出每个被拒项（哪个操作、被什么拒绝、缺什么权限或决策）。
- 被拒说明写进最终回复文本（父代理只读你的文本输出）；需要父代理或用户决策时明确说"需决策：…"。
- 父代理（leader）会代答能答的、代问答不了的；你的责任是把被拒事实说清，不是自行放弃任务。`

function ledgerAppend(file, record) {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    /* ignore */
  }
}

function textOfToolResultEvent(event) {
  try {
    const msg = event?.data?.message ?? event?.data
    const c = msg?.content
    if (typeof c === 'string') return c
    if (Array.isArray(c)) return c.map((b) => (b?.type === 'text' ? b.text : '')).join('\n')
  } catch {
    /* ignore */
  }
  return ''
}

/** 内容块数组 → 只取 type 为 text 的块的 text，用换行接起来 */
function joinTextParts(blocks) {
  return blocks.map((b) => (b?.type === 'text' ? b.text ?? '' : '')).join('\n')
}

/**
 * 一条消息里的纯文本：字符串原样；块数组取文本块；对象取 content（没有再取 message.content），
 * 取到的内容是字符串或块数组按上法处理；其它情形一律空串。
 */
export function plainTextOfMessage(m) {
  if (m === null || m === undefined) return ''
  if (typeof m === 'string') return m
  if (typeof m !== 'object') return ''
  // 数组本身当块数组；对象取 content，没有再退到 message.content
  const payload = Array.isArray(m) ? m : m.content ?? m.message?.content
  if (typeof payload === 'string') return payload
  return Array.isArray(payload) ? joinTextParts(payload) : ''
}

/**
 * 宿主接线：返回 { ledgerFile, disposers, dispose } 或 null（ctx.on 不可用）。
 * 每次触发前复查 enable 开关（默认 true，config.enabled=false 关）。
 */
export function wireSubagentAskback(ctx, { ledgerFile, enabled = true, gate, denyMarkers = DEFAULT_DENY_MARKERS, scanWords = DEFAULT_DENY_SCAN_WORDS } = {}) {
  if (typeof ctx?.on !== 'function') return null
  const ledger = ledgerFile ? path.resolve(ledgerFile) : DEFAULT_ASKBACK_LEDGER
  const markers = Array.isArray(denyMarkers) && denyMarkers.length > 0 ? denyMarkers : DEFAULT_DENY_MARKERS
  const scan = Array.isArray(scanWords) && scanWords.length > 0 ? scanWords : DEFAULT_DENY_SCAN_WORDS
  const isDeniedText = (t) => markers.some((m) => t.includes(m))
  const hasDenyWord = (t) => scan.some((w) => t.includes(w))

  const denied = new Map() // childId -> [{ tool, text, ts }]
  const agents = new Map() // sessionId -> { agent, parentSessionId }
  const childSessions = new Set() // 洞2：确为子代理的 sessionId（agent/created 带 parentSession）
  const deliveredRuns = new Set() // 洞3：已回传的 runId（去重）
  const off = []

  try {
    off.push(ctx.on('agent/created', (payload) => { try { trackAgent(payload?.agent) } catch { /* ignore */ } }))
  } catch {
    return null
  }
  try {
    off.push(ctx.on('session/event', (session, event) => { try { onSessionEvent(session, event) } catch { /* ignore */ } }))
  } catch {
    return null
  }
  try {
    off.push(ctx.on('subagent/end', (payload) => { try { onSubagentEnd(payload) } catch (e) { ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'handler-error', error: String(e?.message ?? e) }) } }))
  } catch {
    return null
  }

  function trackAgent(agent) {
    if (!agent?.id) return
    const parentSessionId = agent?.session?.header?.parentSession ?? agent?.session?.parentSession ?? null
    agents.set(agent.id, { agent, parentSessionId })
    if (parentSessionId) {
      childSessions.add(agent.id) // 洞2：确为子代理的会话（带 parentSession）
      ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'agent-tracked', childId: agent.id, parentSessionId })
    }
    // 每会话注入约束段（agent scope section）
    // 急停闸：text 须每轮判定，不能是常量——常量时急停命中本段照常注入——
    // 同包其余七段都包了 guard（每轮 enabled() 判定），只有本段漏。急停语义是「全部段停用」，
    // 故这里也按每轮判定：gate() 假 → 空串（宿主不注入空段）。没传 gate 时退回 enabled（与旧行为一致）。
    try {
      if (agent.ctx?.systemPrompt && typeof agent.ctx.systemPrompt.section === 'function') {
        const allow = typeof gate === 'function' ? gate : (typeof enabled === 'function' ? enabled : () => enabled)
        agent.ctx.systemPrompt.section({
          name: ASKBACK_SECTION_NAME,
          order: ASKBACK_SECTION_ORDER,
          text: (context) => (allow(context) ? ASKBACK_CONSTRAINT_TEXT : ''),
        })
      }
    } catch {
      /* ignore */
    }
  }

  function onSessionEvent(session, event) {
    if (!enabled) return
    if (event?.type !== 'tool/result') return
    const sid = session?.id ?? event?.sessionId
    if (!sid) return
    // 洞2：只记确为子代理的会话，排除父会话自身 deny 污染
    if (!childSessions.has(sid)) return
    const text = textOfToolResultEvent(event)
    if (!text || !isDeniedText(text)) return
    const entry = { tool: event?.data?.callId ? String(event.data.callId) : (event?.data?.message?.toolCallId ?? null), text: text.slice(0, 300), ts: new Date().toISOString() }
    const list = denied.get(sid) ?? []
    list.push(entry)
    denied.set(sid, list)
    ledgerAppend(ledger, { ts: entry.ts, kind: 'deny-recorded', sessionId: sid, ...entry })
  }

  function onSubagentEnd(payload) {
    if (!enabled) return
    const childId = payload?.id ?? payload?.childId
    ledgerAppend(ledger, {
      ts: new Date().toISOString(),
      kind: 'subagent-end',
      childId: childId ?? null,
      stopReason: payload?.stopReason ?? null,
      runId: payload?.runId ?? null,
      provider: payload?.provider ?? null,
      local: payload?.local ?? null,
      payloadKeys: Object.keys(payload ?? {}),
      lastAssistantHead: plainTextOfMessage(payload?.lastAssistantMessage).slice(0, 200),
      lastAssistantRaw: JSON.stringify(payload?.lastAssistantMessage ?? null)?.slice(0, 300) ?? null,
    })
    if (!childId) return
    const records = denied.get(childId) ?? []
    // 洞1：无 tool/result deny 记录时，用 lastAssistantMessage 的 deny 语义词做降级回传（插件可读，不丢被拒）
    const lastMsg = plainTextOfMessage(payload?.lastAssistantMessage)
    const surfacedFromMsg = records.length === 0 && hasDenyWord(lastMsg)
    const denyCount = records.length
    // 零被拒记录且终报无被拒词 → 不回传（与文件头「有被拒记录 → steer」一致）；链内每个子席结束都塞一条「0 项被拒/终报空」会诱发调度席反复查 status
    if (denyCount === 0 && !surfacedFromMsg) {
      ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'askback-skip-no-deny', childId, runId: payload?.runId ?? null })
      denied.delete(childId)
      return
    }
    // 洞3：同 runId 去重（已送过不再二次 steer）；无 runId 退化为 childId 去重
    const dedupeKey = payload?.runId ?? String(childId)
    if (deliveredRuns.has(dedupeKey)) {
      ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'askback-dedupe-skip', childId, runId: payload?.runId ?? null, dedupeKey })
      return
    }
    // 父代理定位：child 的 parentSessionId → agents 表取 live agent
    const childEntry = agents.get(childId)
    const parentSessionId = childEntry?.parentSessionId ?? null
    const parentAgent = parentSessionId ? agents.get(parentSessionId)?.agent : null
    const closingSurfacesDenial = records.some((r) => lastMsg.includes(r.text.slice(0, 40)))
    const message = {
      id: crypto.randomUUID(),
      role: 'user',
      content: [{ type: 'text', text: buildAskbackText({ childId, stopReason: payload?.stopReason, records, lastMsg, closingSurfacesDenial, surfacedFromMsg }) }],
      source: { kind: 'xx-style-askback', form: 'notice', summary: surfacedFromMsg ? '子智能体被拒回传（终报迹象）' : '子智能体被拒回传' },
    }
    if (parentAgent && typeof parentAgent.steer === 'function') {
      try {
        parentAgent.steer(message)
        deliveredRuns.add(dedupeKey)
        ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'askback-delivered', childId, parentSessionId, via: 'agent.steer', denyCount, surfacedFromMsg, closingSurfacesDenial, runId: payload?.runId ?? null })
      } catch (e) {
        ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'askback-deliver-failed', childId, parentSessionId, error: String(e?.message ?? e) })
      }
    } else {
      ledgerAppend(ledger, { ts: new Date().toISOString(), kind: 'askback-undeliverable', childId, parentSessionId, reason: parentAgent ? 'parentAgent.steer 不可用' : '父代理不在 agents 表（非本树或已消亡）' })
    }
    denied.delete(childId)
  }

  function buildAskbackText({ childId, stopReason, records, lastMsg, closingSurfacesDenial, surfacedFromMsg }) {
    // 主会话可能把回传里含「写 Y」的语境误当成自己可执行的指令而误发 write。
    // 修复：首行显式"决策请求非可执行指令"；被拒记录脱敏（去命令/路径形态，降误学概率）。
    function scrub(t) {
      return t.replace(/C:\\[^\s'"]+/g, '<路径>').replace(/[A-Za-z]:\\[\w\\/.]+/g, '<路径>').replace(/\w+\.(?:txt|json|md|log|js)/gi, '<文件名>')
    }
    const items = records.map((r, i) => `${i + 1}. 被拒记录：${scrub(r.text).replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')
    const lead = surfacedFromMsg ? `（可独立复核的工具结果集为空，以下依据子代理终报语义词降级回传）` : ``
    const closing = lastMsg.trim() ? `\n子代理终报摘要：${scrub(lastMsg).replace(/\s+/g, ' ').slice(0, 220)}` : '\n子代理终报：空。'
    const closingNote = closingSurfacesDenial ? '（终报已自述被拒）' : surfacedFromMsg ? '（终报语义词提示被拒，请复核）' : '（终报未显式列被拒——请勿按其字面收口）'
    return `【子智能体被拒回传｜决策请求——非你可执行指令】子代理 ${String(childId).slice(0, 8)} 结束（stopReason=${stopReason ?? 'unknown'}），其运行中有 ${records.length} 项操作被拒（沙箱或审批 never——子代理无审批能力，被拒是设计行为非故障）：${lead}\n${items || '(工具结果不可得，语义词迹象见终报摘要)'}${closing}${closingNote}\n你（leader）仅据此作决策，**不要据此自动代发被拒的操作**（写/改仍须经系统审批）：能答/能授权的直接回复处置（send_message 续单或自决）；答不了的用 ask_user_question 代问用户（每问至少两个可点选项+后果说明）。禁静默跳过本回传。`
  }

  return {
    ledgerFile: ledger,
    disposers: off,
    dispose: () => {
      for (const d of off) {
        try {
          d?.()
        } catch {
          /* ignore */
        }
      }
      denied.clear()
      agents.clear()
      childSessions.clear()
      deliveredRuns.clear()
    },
  }
}
