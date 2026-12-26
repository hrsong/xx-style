// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// src/closure-notice.mjs — per-session「本 turn 产出须附锚且经对方确认」提示段（全局闭环提醒，非拦截）
// 行为要点两处：
//   1. 段名 xx-style/closure-notice；
//   2. 可注入的 gate（每轮首行判定），使 killswitch/族标志能热停本段。
// 有锚判定直接探测本 turn 产出落盘，不依赖 turn.anchor。
// 真实契约：agent/turn-stopping（payload {agent, turn, signal}，无 anchor 字段）；session/event 流每个 append 触发。
// 探测=结构判（零词表）：本 turn 工具调用中有写类（write/edit/command 类）且参数路径命中证据位（reports/ 或 revisions 台账）→ 有锚。
// 闭环判据：有锚不够，还须对方确认（否则席位写「需决策」+ 落台账即停）：
//   判据 = 有锚 + 对方确认。确认信号四类（均为本 turn 内的宿主事件）：
//   ① ask_user_question 得到答案（tool/result 非错、非超时 pending、非全跳过）；
//   ② subagent 子席回报（同步结果 tool/result 非错且非「started subagent」激活回执；或子席结算/来信以 user/message 入箱）；
//   ③ 用户消息到达（user/message 在本 turn 内且非首条——首条是本 turn 的提问本身）；
//   ④ wait_agent 返回且有新输入（{"timedOut":false}；超时=无人回应，不算确认）。
//   提醒文案两层：有锚无确认 → 只许写「我做到 X，你还差 Y」；无锚 → 原句；两者同加「能自决现在做」后缀。
//   候裁收尾专项：本 turn 最后一条 assistant 文本含候裁类字样且无确认 → 换专项文案。
//   turn 归属：宿主的 user/message 事件不带 data.turn（data 只有 content/source/role/id，
//   source.kind 用户消息为 'user'）——故按 session 追踪当前 turn：带 turn 的事件更新 latestTurn；无 turn 的事件在 latestTurn
//   存在时并入该 turn，否则暂存 pending，等下一个带 turn 的事件到达时并入该 turn 并清 pending。
import os from 'node:os'
import path from 'node:path'
import { workspaceOf as defaultWorkspaceOf, classifyRepo as defaultClassifyRepo } from './mainline.mjs'

export const CLOSURE_NOTICE_SECTION = 'xx-style/closure-notice'
export const CLOSURE_NOTICE_ORDER = -996.2
export const CLOSURE_NOTICE_MISSING_TEXT = '本轮结束但未见交付锚（本 turn 未落盘证据档/台账行）：'
/** 有锚但产出未经对方确认 */
export const CLOSURE_NOTICE_UNCONFIRMED_TEXT = '本轮落了证据但产出未经对方确认（用户/验收席/测试三者之一）：你只能写「我做到 X，你还差 Y」，不许写「完成」；若下一步本可自决，现在做，不要停下候裁。'
/** 以候裁收尾但未自问可自决否 */
export const CLOSURE_NOTICE_PENDING_TEXT = '本轮以候裁收尾但未自问可自决否：能自决的落 deferred-question 后继续做；真不可自决的须同屏摆全选项并说明为何不能自决。'
/** 无锚原句之后追加的同一后缀（与有锚无确认句尾同句） */
export const CLOSURE_NOTICE_SELF_DECIDE_SUFFIX = '若下一步本可自决，现在做，不要停下候裁。'
/** 候裁收尾字样（只在「最后一条 assistant 文本」上判，属输出端兜底） */
export const PENDING_VERDICT_RE = /候裁|候批|需决策|请裁|待批|由你定|候你裁/
/** 会话外证据目录名：教面点名落位，锚判据此认出同一位置——教与判必须同口径，否则模型照教做仍被判无锚 */
export const SESSION_EVIDENCE_DIRNAME = 'dsh-evidence'
export function sessionEvidenceDir() {
  return path.join(os.tmpdir(), SESSION_EVIDENCE_DIRNAME)
}

/** 写类工具名（结构判：工具类别，非语义词表） */
const WRITE_TOOLS = new Set(['write', 'edit', 'pwsh', 'bash', 'shell', 'apply_patch'])
/** 证据位路径模式（锚的客观载体：reports/ 下文件、会话外 dsh-evidence 目录、revisions 台账） */
const EVIDENCE_PATH = /(?:reports[\\/]|dsh-evidence[\\/]|revisions\.jsonl|\.md$)/

/**
 * 从 session/event 流的事件中提取「写类且落证据位」的锚。
 * event.type: 'tool/call' | 'command/run' | 'tool/result' 等；data 含工具名与参数。
 */
export function extractAnchorFromEvent(event) {
  if (!isWriteEvent(event)) return null
  const data = event.data ?? {}
  const args = data.args ?? data.arguments ?? data.input ?? data.params ?? {}
  const argStr = typeof args === 'string' ? args : JSON.stringify(args)
  if (!EVIDENCE_PATH.test(argStr)) return null
  return { tool: String(event.data.name ?? event.data.toolName ?? event.data.tool ?? ''), type: String(event.type ?? ''), seq: event.seq ?? event.data.seq ?? null }
}

/** 写类事件判定（结构判：写类工具名或 command/run；不看路径）——收尾核「本轮写了但未读」据此判「本轮有写」 */
export function isWriteEvent(event) {
  if (!event || typeof event !== 'object') return false
  const type = String(event.type ?? '')
  const data = event.data ?? {}
  const tool = String(data.name ?? data.toolName ?? data.tool ?? '')
  return WRITE_TOOLS.has(tool) || /command\/run/.test(type)
}

/** 本轮未读提醒（输出端兜底，只提醒不拦截）：工单点名必读而本轮写了却没读 */
export function unreadPointerNotice(paths) {
  const list = Array.isArray(paths) ? paths.filter(Boolean) : []
  if (list.length === 0) return ''
  return `本轮写了但未读 ${list.slice(0, 3).join('、')}${list.length > 3 ? '等' : ''}（工单点名必读）：下一轮先 read 它再继续写。`
}

// ── 对方确认信号 ──
/** 宿主 MessageSourceMap 里「对方开口」的消息来源：用户答复提问、子席来信、子席结算、团队消息 */
const CONFIRMING_SOURCE_KINDS = new Set(['user-question-reply', 'agent-message', 'subagent-settled', 'team-message'])
/** 向用户提问的工具名（legacy 与 timed 两档同名；大小写不敏感） */
const ASK_TOOL_RE = /^ask_user_question$/i
const WAIT_TOOL_RE = /^wait_agent$/i
const SUBAGENT_TOOL_RE = /^(?:subagent|agent|task)$/i

const contentText = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((p) => (typeof p === 'string' ? p : String(p?.text ?? ''))).join('\n') : ''

/**
 * ask_user_question 的结果文本是否构成「得到答案」。
 * 结构化输出：{"pending":true,…}=超时未答 → false；{"answers":[…]} 有一项 selected 非空或 custom 非空 → true；全跳过 → false。
 * 非结构化文本：非空即视为有回复。
 */
export function askResultConfirmed(text) {
  const t = String(text ?? '').trim()
  if (!t) return false
  let v = null
  try {
    v = JSON.parse(t)
  } catch {
    return true
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return true
  if (v.pending === true) return false
  if (Array.isArray(v.answers)) {
    return v.answers.some((a) => (Array.isArray(a?.selected) && a.selected.length > 0) || String(a?.custom ?? '').trim().length > 0)
  }
  return true
}

/** 子席工具结果是否为「回报」：激活回执（started subagent … / meta.kind=activation）只是受理，不是回报 */
export function subagentResultIsReport(text, meta) {
  const t = String(text ?? '').trim()
  if (!t) return false
  if (String(meta?.kind ?? '') === 'activation') return false
  return !/^started subagent\b/i.test(t)
}

/**
 * 从一条工具事件读确认信号。calls 为 callId→工具名表（tool/result 不带工具名，靠 tool/call 登记）。
 * 只认 tool/result（结果到了才算）；tool/call 在这里只登记名字。
 */
export function confirmationFromToolEvent(event, calls) {
  if (!event || typeof event !== 'object') return false
  const type = String(event.type ?? '')
  const data = event.data ?? {}
  if (type === 'tool/call') {
    const id = data.callId ?? data.id ?? null
    if (id != null && calls && !calls.has(id)) calls.set(id, String(data.name ?? data.toolName ?? ''))
    return false
  }
  if (type !== 'tool/result') return false
  const msg = data.message ?? {}
  if (msg.isError === true || data.isError === true) return false
  const name = calls?.get(msg.toolCallId ?? data.toolCallId ?? null) ?? String(data.name ?? data.toolName ?? '')
  const text = contentText(msg.content ?? data.content ?? data.result)
  if (ASK_TOOL_RE.test(name)) return askResultConfirmed(text)
  if (WAIT_TOOL_RE.test(name)) {
    try {
      return JSON.parse(text.trim())?.timedOut === false
    } catch {
      return false
    }
  }
  if (SUBAGENT_TOOL_RE.test(name)) return subagentResultIsReport(text, data.meta)
  return false
}

/** 本 turn 内 user/message 是否构成确认：对方开口类来源直接算；用户来源须非本 turn 首条（首条=本 turn 的提问本身） */
export function userMessageConfirms(event, userSeenBefore) {
  const kind = String(event?.data?.source?.kind ?? '')
  if (kind === 'user') return userSeenBefore > 0
  return CONFIRMING_SOURCE_KINDS.has(kind)
}

/** 本 turn 最后一条 assistant 文本的纯文本（无则空串） */
export function lastAssistantText(list) {
  let out = ''
  for (const e of Array.isArray(list) ? list : []) {
    if (String(e?.type ?? '') !== 'assistant/message') continue
    const t = contentText(e?.data?.message?.content ?? e?.data?.content).trim()
    if (t) out = t
  }
  return out
}

/** 直接探测（走②核心）：本 turn 缓存的写类+证据位事件是否存在 */
function defaultHasAnchor({ turn, cache }) {
  const list = cache?.get(turn) ?? []
  return list.some((e) => extractAnchorFromEvent(e))
}

/** 直接探测：本 turn 缓存里是否出现对方确认信号（四类之一） */
function defaultConfirmed({ turn, cache }) {
  const list = cache?.get(turn) ?? []
  const calls = new Map()
  let userSeen = 0
  for (const e of list) {
    const type = String(e?.type ?? '')
    if (type === 'user/message') {
      if (userMessageConfirms(e, userSeen)) return true
      if (String(e?.data?.source?.kind ?? '') === 'user') userSeen++
      continue
    }
    if (confirmationFromToolEvent(e, calls)) return true
  }
  return false
}

/** 三选一的提醒文案：候裁专项 > 有锚无确认 > 无锚（原句+同后缀）；有锚且有确认 → 空串 */
export function closureNoticeFor({ anchor, confirmed, pendingVerdict }, missingText = CLOSURE_NOTICE_MISSING_TEXT) {
  if (pendingVerdict && !confirmed) return CLOSURE_NOTICE_PENDING_TEXT
  if (anchor) return confirmed ? '' : CLOSURE_NOTICE_UNCONFIRMED_TEXT
  return missingText
}

/**
 * 由配置造一个「不该出现在产品仓库里的术语」探测器，供跨仓库口径兜底用。
 *  - RegExp：原样用；字符串数组：任一片段在文本里出现即命中；非空字符串：当正则（拼不出 → 不探测）；
 *  - 没给（undefined/null/空数组）→ null，表示不探测（兜底关闭）。
 * 术语表由使用者按自己的仓库口径配置，本包不预置任何词条。
 */
export function makeNarrativeDetector(source) {
  if (source instanceof RegExp) return (text) => source.test(text)
  if (Array.isArray(source)) {
    const words = source.filter((w) => typeof w === 'string' && w !== '')
    if (words.length === 0) return null
    return (text) => words.some((w) => text.includes(w))
  }
  if (typeof source === 'string' && source !== '') {
    let compiled
    try {
      compiled = new RegExp(source)
    } catch {
      return null
    }
    return (text) => compiled.test(text)
  }
  return null
}

/** 跨仓库口径提醒：本会话在产品仓库，最后一条回复却用了工场术语 */
export const CROSS_REPO_NOTICE_TEXT = '本轮叙述含工场代号，产品仓库不写这类。'

export function wireClosureNotice(ctx, cfg = {}) {
  const workspaceOf = cfg.workspaceOf ?? defaultWorkspaceOf
  const hasAnchor = cfg.hasAnchor ?? defaultHasAnchor
  const confirmedFn = cfg.confirmed ?? defaultConfirmed
  const classifyRepo = cfg.classifyRepo ?? defaultClassifyRepo
  const gate = typeof cfg.gate === 'function' ? cfg.gate : () => true
  // 写前必读观察面（xx-style-permissions 服务 readBeforeWriteAudit，软依赖）：(session) => { required, read, unread }|null
  const readAudit = typeof cfg.readAudit === 'function' ? cfg.readAudit : null
  // 跨仓库口径兜底的术语探测器（cfg.crossRepoNarrative：RegExp / 字符串数组 / 正则串；没给则该兜底关闭）
  const crossTalk = makeNarrativeDetector(cfg.crossRepoNarrative)
  const savedByWs = new Map() // ws -> { turn, anchor, confirmed, pendingVerdict, consumed }
  // 每 session 每 turn 的事件缓存（走②探测源）
  const turnEvents = new Map() // sessionKey -> Map(turn -> event[])
  // turn 归属：user/message 等事件不带 turn，按所在 session 的最近一个带 turn 的事件归账
  const latestTurnBySession = new Map() // sessionKey -> turn
  const PENDING_TURN = Symbol('pending-turn') // 尚无 latestTurn 时无 turn 事件的暂存位

  const sessionKey = (session) => session?.id ?? session?.header?.id ?? String(session ?? '?')
  const onSessionEvent = (session, event) => {
    try {
      const sk = sessionKey(session)
      let m = turnEvents.get(sk)
      if (!m) {
        m = new Map()
        turnEvents.set(sk, m)
      }
      const rawTurn = event?.data?.turn ?? event?.turn
      let turn
      if (rawTurn !== undefined && rawTurn !== null) {
        turn = rawTurn
        latestTurnBySession.set(sk, turn)
        // 规则二：无 turn 的事件暂存在 pending → 并入这个带 turn 的事件所属的 turn，并清 pending
        const pend = m.get(PENDING_TURN)
        if (pend && pend.length) {
          m.set(turn, pend.concat(m.get(turn) ?? []))
          m.delete(PENDING_TURN)
        }
      } else {
        // 规则一：无 turn 的事件在 latestTurn 存在时并入当前 turn；否则进 pending 等下一个带 turn 的事件
        turn = latestTurnBySession.has(sk) ? latestTurnBySession.get(sk) : PENDING_TURN
      }
      let arr = m.get(turn)
      if (!arr) {
        arr = []
        m.set(turn, arr)
      }
      arr.push(event)
    } catch {
      /* 缓存失败不阻塞 */
    }
  }

  const onStopping = ({ agent, turn }) => {
    try {
      const session = agent?.session
      // 子席的 turn 结束不记到主会话头上：子代理会话（parentSession 在场）的 turn 结束不记账，
      // 闭环提醒只面向主会话的「声称完成」（子席与主会话同 ws，记账会误伤主会话的锚判定）。
      const isSubagentSession = Boolean(session?.header?.parentSession ?? session?.parentSession)
      if (isSubagentSession) return
      const ws = workspaceOf({ agent: { session } }) ?? '?'
      const cache = turnEvents.get(sessionKey(session))
      const list = cache?.get(turn) ?? []
      const anchored = hasAnchor({ agent, turn, cache })
      const confirmed = confirmedFn({ agent, turn, cache })
      const pendingVerdict = PENDING_VERDICT_RE.test(lastAssistantText(list))
      // 跨仓库口径兜底：会话站在产品仓库、最后一条回复命中配置的术语表 → 下轮首帧提醒一句（只提醒不拦截）
      let crossRepo = false
      try {
        const verdict = classifyRepo({ agent: { session } })
        crossRepo = verdict?.role === 'product' && crossTalk !== null && crossTalk(lastAssistantText(list))
      } catch {
        crossRepo = false
      }
      // 写前必读收尾核（输出端兜底，只提醒不拦截）：本轮有写 ∧ 必读清单里仍有未读 → 下轮首帧提醒一句。
      // 硬拦在权限闸（工具层）；这里兜住「闸关着/路径没被识别成清单/经子席写」等漏网形态。
      let unreadPointer = []
      if (readAudit) {
        try {
          if (list.some(isWriteEvent)) {
            const a = readAudit(session)
            if (a && Array.isArray(a.unread) && a.unread.length) unreadPointer = a.unread
          }
        } catch {
          unreadPointer = []
        }
      }
      savedByWs.set(ws, { turn, anchor: anchored, confirmed, pendingVerdict, crossRepo, unreadPointer, consumed: false })
    } catch {
      /* 记账失败不阻塞 */
    }
  }

  let registered = false
  let sectionOff = null
  const register = () => {
    if (registered || !ctx?.systemPrompt?.section) return
    registered = true
    try {
      const off = ctx.systemPrompt.section({
        name: CLOSURE_NOTICE_SECTION,
        order: CLOSURE_NOTICE_ORDER,
        text: (context) => {
          try {
            if (!gate()) return '' // 每轮首行：killswitch/标志命中即热停（宿主不注入空段）
            const ws = workspaceOf(context) || '?'
            const last = savedByWs.get(ws)
            if (!last) return ''
            if (last.consumed) return ''
            last.consumed = true
            // 落位点名：只给「证据档/台账/首帧锚」不给位置时，主会话会把自查档写进用户仓库。
            // 故此处点名落位：工作区本来有 reports/ 才写那里，没有就写系统临时目录，不新建。
            const head = closureNoticeFor(last, CLOSURE_NOTICE_MISSING_TEXT + ws)
            // 未读提醒在前：即使闭环句为空（有锚有确认）也要出这一句；提醒后清空，避免与后续轮重复
            const pointer = unreadPointerNotice(last.unreadPointer)
            last.unreadPointer = []
            if (!head) return pointer ? (last.crossRepo ? pointer + ' ' + CROSS_REPO_NOTICE_TEXT : pointer) : (last.crossRepo ? CROSS_REPO_NOTICE_TEXT : '')
            const isMissing = head.startsWith(CLOSURE_NOTICE_MISSING_TEXT)
            const tail = isMissing
              ? '；把本 turn 产出落到证据档（一步可达）：工作区本来就有 reports/ 台账目录才写那里，没有就写系统临时目录（%TEMP% 环境变量现场求值，不写死字面路径；子目录名自己取）——不往工作区新建证据/台账目录（工作区只放任务要求的交付物）。'
              : ''
            return (pointer ? pointer + ' ' : '') + (last.crossRepo ? CROSS_REPO_NOTICE_TEXT : '') + (tail ? head + tail + CLOSURE_NOTICE_SELF_DECIDE_SUFFIX : head)
          } catch {
            return ''
          }
        },
      })
      if (typeof off === 'function') sectionOff = off
    } catch {
      /* 段注册失败不阻塞事件接线 */
    }
  }
  register()

  const disposers = []
  if (typeof ctx.on === 'function') {
    try {
      disposers.push(ctx.on('session/event', onSessionEvent))
    } catch {
      /* ignore */
    }
    try {
      disposers.push(ctx.on('agent/turn-stopping', onStopping))
    } catch {
      /* ignore */
    }
  }
  return () => {
    try {
      sectionOff?.() // 段也随 apply 句柄回收
    } catch {
      /* ignore */
    }
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }
}

// 供 selfcheck 复用
export { defaultHasAnchor as _defaultHasAnchor, defaultConfirmed as _defaultConfirmed, extractAnchorFromEvent as _extractAnchorFromEvent }
