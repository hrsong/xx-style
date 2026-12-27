// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// src/closure-notice.mjs — per-session 任务级闭环闸：两级判据（任务清单无未完成项 + 有锚 + 对方确认）+ turn-stopping 同回合 steer 续做
// 逐级闭环第二版（goal 模式）：宿主 goal/change 事件折叠出 goal 快照（objective/phase），立了 goal 的会话里
//   「todo 全 completed / goal 标 complete」只是执行者自报 done，不再是闭环放行：active goal 下全 completed → 待独立验证 steer；
//   无清单 → 拉回列验收项继续做；complete 但清单有未完成 → 打回；complete 全 completed 但无独立判决 → 自报完成待验。
//   只有 complete ∧ 全 completed ∧ 独立判决 PASS（by≠执行者 ∧ anchor 非空，仅可选回调 cfg.independentVerdict 能给出）才 closed。
//   默认无判决读取器 → goal 会话最高 stage-done。无 goal 的普通会话（模式 O/N）仍走 evaluateClosure 旧口径，行为与 v1 相同。
// 行为要点三处：
//   1. 段名 xx-style/closure-notice；
//   2. 可注入的 gate（每轮首行判定），使 killswitch/族标志能热停本段（也闸住 steer）；
//   3. agent/turn-stopping 时若任务清单（宿主 todo_write 产物 todo/write）尚有未完成项：
//      预算内（CLOSURE_NOTICE_MAX_CONTINUES=1/turn/session）经 agent.steer 发一条自定义 notice 类 user 消息 → 宿主同 turn 续跑一步；
//      预算尽/无通道/抛错/闸关 → 不 steer，只存 STAGE_OPEN 文案待下次组装 + 记台账，绝不阻塞回合、绝不抛。
// 有锚判定直接探测本 turn 产出落盘，不依赖 turn.anchor。
// 真实契约：agent/turn-stopping（payload {agent, turn, signal}，无 anchor 字段）；session/event 流每个 append 触发。
// 探测=结构判（零词表）：本 turn 工具调用中有写类（write/edit/command 类）且参数路径命中证据位（reports/ 或 revisions 台账）→ 有锚。
// 任务级闭环判据（两级）：锚与确认是必要非充分条件，还须任务清单全部 completed：
//   - taskKnown（本 turn 有 todo/write 快照）且 openItems>0 → STAGE_OPEN（任务未闭环）：无论锚/确认如何都不算闭环；
//     若最后一条 assistant 文本命中 COMPLETION_CLAIM_RE → PREMATURE_CLAIM（打回语气：收回完成宣告 + 改阶段措辞 + 继续）；
//   - taskKnown 且全 completed → 有锚 + 对方确认 = 闭环放行；缺其一走旧 UNCONFIRMED/MISSING/PENDING 文案（不 steer）；
//   - taskKnown=false（本轮未用 todo_write）→ 旧口径、不 steer（纯问答/小任务零误拦）。
//   todo 数据源：宿主 dsh-tool-todo 每次成功 todo_write 都 session.append('todo/write', {todos})，元素 {content,status}；
//   宿主投影在 turn/start 清空 todos → 只折叠本 turn 缓存里最后一个 turn/start 之后的最新 todo/write。
// 确认信号四类（均为本 turn 内的宿主事件，旧口径「对方开过口」，回应≠验收，已降级为必要条件）：
//   ① ask_user_question 得到答案（tool/result 非错、非超时 pending、非全跳过）；
//   ② subagent 子席回报（同步结果 tool/result 非错且非「started subagent」激活回执；或子席结算/来信以 user/message 入箱）；
//   ③ 用户消息到达（user/message 在本 turn 内且非首条——首条是本 turn 的提问本身）；
//   ④ wait_agent 返回且有新输入（{"timedOut":false}；超时=无人回应，不算确认）。
//   提醒文案两级：有锚无确认 → 只许写「阶段完成：我做到 X，你还差 Y（下一步 Z）」；无锚 → 原句；两者同加「继续做到任务级判据全达成」后缀。
//   未闭环续做文案：CONTINUE（继续）/ PREMATURE_CLAIM（打回）/ STAGE_OPEN（预算尽/无通道时留待下次组装），均列出未完成项原文。
//   候裁收尾专项：本 turn 最后一条 assistant 文本含候裁类字样且无确认 → 换专项文案。
//   turn 归属：宿主的 user/message 事件不带 data.turn（data 只有 content/source/role/id，
//   source.kind 用户消息为 'user'）——故按 session 追踪当前 turn：带 turn 的事件更新 latestTurn；无 turn 的事件在 latestTurn
//   存在时并入该 turn，否则暂存 pending，等下一个带 turn 的事件到达时并入该 turn 并清 pending。
import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { randomUUID } from 'node:crypto'
import { workspaceOf as defaultWorkspaceOf, classifyRepo as defaultClassifyRepo } from './mainline.mjs'

export const CLOSURE_NOTICE_SECTION = 'xx-style/closure-notice'
export const CLOSURE_NOTICE_ORDER = -996.2
export const CLOSURE_NOTICE_MISSING_TEXT = '本轮结束但未见交付锚（本 turn 未落盘证据档/台账行）：'
/** 无锚原句之后追加的同一后缀（与有锚无确认句尾同句） */
export const CLOSURE_NOTICE_SELF_DECIDE_SUFFIX = '若任务未闭环且下一步本可自决，现在继续做到任务级判据全达成，不要停在阶段报告上。'
/** 有锚但产出未经对方确认（阶段口吻：做到 X、还差 Y、下一步 Z） */
export const CLOSURE_NOTICE_UNCONFIRMED_TEXT = '阶段完成：我做到 X，你还差 Y（下一步 Z）。未经对方确认不算任务闭环，别报完成；' + CLOSURE_NOTICE_SELF_DECIDE_SUFFIX
/** 以候裁收尾但未自问可自决否 */
export const CLOSURE_NOTICE_PENDING_TEXT = '本轮以候裁收尾但未自问可自决否：能自决的落 deferred-question 后继续做；真不可自决的须同屏摆全选项并说明为何不能自决。'
/** steer 消息 source.kind（自定义通知类，不在 CONFIRMING_SOURCE_KINDS 里，不会把自己算成「对方确认」） */
export const CLOSURE_CONTINUE_SOURCE_KIND = 'xx-style-closure-continue'
/** 台账 kind（closure-continue.jsonl） */
export const CLOSURE_NOTICE_LEDGER_KIND = 'xx-style-closure-continue'
/** 同一 session 同一 turn 的 steer 预算（与 REQMANAGER_MAX_REWRITES=1 同量级） */
export const CLOSURE_NOTICE_MAX_CONTINUES = 1
/** 完成宣告正则（只决定打回语气与台账原因，不是主开关；主开关是 openItems>0）。
 *  不得只用裸「完成」：「阶段完成」「阶段一完成」「A 已完成」「已完成步骤 1」皆为合法阶段措辞。
 *  否定前缀（未/尚未/还没/没有/并非/不是/未能/没能）不算完成宣告。 */
export const COMPLETION_CLAIM_RE = /(?<!尚未)(?<!还没)(?<!还没有)(?<!没有)(?<!并非)(?<!不是)(?<!未能)(?<!没能)(?<!未)(?<!不)(?<!非)(?<!没)(?:(?:全部|全都|都已经?|均已|都已)(?:完成|做完|搞定|闭环|结束)|都(?:已经?|已)?(?:完成|做完|搞定|闭环)|全(?:已经?|已)?(?:完成|做完|搞定|闭环)|(?:任务|工作|需求|工单|项目|目标|整体|全案|事项)(?:已|已经|均已|都)?(?:全部|全都)?(?:完成|做完|闭环|搞定|结束)|(?:所有|各项|全部)(?:步骤|任务|子项|条目|工作|事项)?(?:已|已经|均已|都)?(?:全部)?(?:完成|做完|闭环|搞定)|已(?:全部|全都|完全)(?:完成|做完|搞定|闭环)|已完成(?:全部|所有|整体|任务)|大功告成|圆满(?:完成|结束|收官)|胜利收官|(?<!没)(?<!未)(?<!不)(?:搞定了|收工了|收工|完工了)(?=[。！!，,\s]|$)|\ball done\b|\b(?:task|work)\s+(?:is\s+)?(?:complete[d]?|done)\b|\beverything(?:'s|\s+is)?\s+done\b|\bmission accomplished\b)/i
/** 未完成项格式化（原文来自 todo/write 数据，非词表） */
function formatOpenItems(openItems) {
  const list = Array.isArray(openItems) ? openItems : []
  return list.map((t, i) => `${i + 1}. ${String(t?.content ?? '')}（${String(t?.status ?? '')}）`).join('；')
}
/** 未闭环续做文案（steer 正文；也可直接调用） */
export function CLOSURE_NOTICE_CONTINUE_TEXT(openItems, goal = null) {
  const list = Array.isArray(openItems) ? openItems : []
  if (goalObjectiveOf(goal)) {
    return `【未闭环·L3 任务项】${goalLabel(goal)}仍在进行，任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。现在不是任务完成：下级项全部完成 ≠ 目标闭环，还要验收项逐条有独立判决 PASS + 证据锚 + 台账行。能自决的现在直接做下一项；确在等子席/用户，只回：阶段完成：已做 X；等 Y；到达后继续 Z。`
  }
  return `【任务未闭环·继续】任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。现在不是任务完成：任务清单全 completed、有证据锚、且产出经对方确认，才算闭环。能自决的现在直接做；确实在等子席或用户，就只回一句：阶段完成：已做 X；等 Y；到达后继续 Z。`
}
/** 提前宣布完成打回文案（终报命中完成宣告且仍有未完成项时替换首句） */
export function CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT(openItems, goal = null) {
  const list = Array.isArray(openItems) ? openItems : []
  if (goalObjectiveOf(goal)) {
    return `【提前宣布完成·打回】${goalLabel(goal)}仍在进行，你的终报称已完成或已闭环，但任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。收回完成宣告，不得再写「任务已完成/已闭环」；改用阶段措辞（阶段完成：已做 X；等 Y；到达后继续 Z），并继续做未完成项，或写明在等谁。`
  }
  return `【提前宣布完成·打回】你的终报称已完成或已闭环，但任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。收回完成宣告，不得再写「任务已完成/已闭环」；改用阶段措辞（阶段完成：已做 X；等 Y；到达后继续 Z），并继续做未完成项，或写明在等谁。`
}
/** 预算尽/无通道/抛错/闸关时的降级文案（留待下次组装注入） */
export function CLOSURE_NOTICE_STAGE_OPEN_TEXT(openItems) {
  const list = Array.isArray(openItems) ? openItems : []
  return `任务未闭环：上一轮结束时任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。那只是阶段完成，不是任务闭环；下一轮直接从第一项未完成继续做到全部达成，不得宣布任务完成。`
}
/** goal 标签：objective 原文取自 goal/change 事件数据（非词表） */
function goalObjectiveOf(goal) {
  if (typeof goal === 'string') return goal
  return typeof goal?.objective === 'string' ? goal.objective : ''
}
function goalLabel(goal) {
  const obj = goalObjectiveOf(goal)
  return obj ? `目标「${obj}」` : '目标'
}
/** 逐级闭环第二版 goal 模式文案（每条带 objective / 清单项原文 / 计数等数据；旧常量保留给普通模式 O） */
/** active goal + 清单全 completed（自报 done）→ 阶段完成·待独立验证（语料 A） */
export function CLOSURE_NOTICE_GOAL_AWAIT_VERIFY_TEXT(goal, items = []) {
  const list = Array.isArray(items) ? items : []
  const n = list.length
  const listed = n > 0 ? `（${formatOpenItems(list)}）` : ''
  return `【阶段完成·待独立验证】任务清单 ${n} 项都标了 completed${listed}，但这只是你的自报，不是验证：执行者自证不算闭环。${goalLabel(goal)}仍未 closed。下一步：按目标判据逐条独立验收（派不是执行者的验收席/给可复跑的测试命令与原始输出锚），或继续补未达判据；未验成前只报：阶段完成：已达 ${n}/${n}（自报）；未达：缺独立判决/锚；下一步：送独立验收。不得宣布任务完成，也不得把 goal 标 complete。`
}
/** active goal 但本轮没写 todo（无可核清单）→ 拉回列验收项继续做（语料 B） */
export function CLOSURE_NOTICE_GOAL_NO_CHECKLIST_TEXT(goal) {
  return `【未闭环·目标进行中】${goalLabel(goal)}仍 active，但本轮没有任何可核的完成清单或验收记录。别停在阶段汇报上：按目标判据列出验收项并继续做；做完的项要独立验证，执行者自证不算闭环。只许报阶段进度（阶段完成：已达 a/b；未达：…；下一步：…），不得称任务完成。`
}
/** goal 被标 complete 但 todo 有未完成项 → 提前宣布完成·打回 */
export function CLOSURE_NOTICE_GOAL_CLAIM_OVER_OPEN_TEXT(goal, openItems) {
  const list = Array.isArray(openItems) ? openItems : []
  return `【提前宣布完成·打回】${goalLabel(goal)}已被你标为 complete，但下级任务清单还有 ${list.length} 项未完成：${formatOpenItems(list)}。上下级不一致：下级项未完成时目标不得 closed，complete 只是自报。收回完成宣告；继续做完未完成项并送独立验收，或把 goal 退回 active。未完成前只报阶段完成，不得宣布任务完成。`
}
/** goal 被标 complete 且清单全 completed，但无独立判决 → 自报完成待验（语料 C） */
export function CLOSURE_NOTICE_GOAL_COMPLETE_UNVERIFIED_TEXT(goal) {
  return `【自报完成待验】${goalLabel(goal)}已被你标为 complete，但未见独立判决（判决人≠执行者）+ 证据锚；complete 是自报，不是闭环。下一步：送独立验收/补判决锚（独立验收席 PASS + 报告/台账锚），未到前只报：阶段完成：自报已完成，待独立验证。不得宣布任务完成。`
}
/** 降级只存文案：goal active 且有未完成项（预算尽/闸关/无通道/抛错后由 section.text 组装注入） */
export function CLOSURE_NOTICE_GOAL_STAGE_OPEN_TEXT(goal, openItems = []) {
  const list = Array.isArray(openItems) ? openItems : []
  return `目标仍未闭环（判定器：进行中，原因：任务清单还有 ${list.length} 项未完成）：${formatOpenItems(list)}。${goalLabel(goal)}下一轮直接从第一项未完成继续做，不得宣布任务完成。`
}
/** 降级/待验段文案（section.text 用）：只对未闭的 goal 分级 verdict 非空；closed/paused/blocked/stale 返回 '' */
export function CLOSURE_NOTICE_GOAL_STAGE_DONE_TEXT(rec) {
  const r = rec && typeof rec === 'object' ? rec : {}
  const verdict = String(r.verdict ?? '')
  const goal = typeof r.goalObjective === 'string' && r.goalObjective ? r.goalObjective : typeof r.objective === 'string' ? r.objective : ''
  const open = Array.isArray(r.openItems) ? r.openItems : []
  const todos = Array.isArray(r.todos) ? r.todos : []
  const n = todos.length
  switch (verdict) {
    case 'goal-awaiting-verify':
      return `目标「${goal}」仍未闭环（判定器：stage-done，原因：清单全 completed 只是自报，缺独立判决/锚）。已达 ${n}/${n}（自报）；未达：独立判决 PASS + 证据锚；下一步：按判据逐条独立验收（派不是执行者的验收席/给可复跑测试输出锚）。未验成前只报阶段完成待验，不得宣布任务完成。`
    case 'goal-complete-unverified':
      return `目标「${goal}」仍未闭环（判定器：stage-done，原因：goal 标 complete 只是自报，缺独立判决/锚）。未达：独立判决 PASS + 证据锚；下一步：送独立验收/补判决锚。未到前只报阶段完成：自报已完成，待独立验证。`
    case 'goal-no-checklist':
      return `目标「${goal}」仍未闭环（判定器：stage-done，原因：本轮无可核清单）。下一轮按目标判据列出验收项并继续做；做完的项要独立验证，执行者自证不算闭环。`
    case 'goal-claim-over-open':
      return `目标「${goal}」仍未闭环（判定器：stage-done，原因：goal 标了 complete 但任务清单还有 ${open.length} 项未完成：${formatOpenItems(open)}）。收回完成宣告；继续做完未完成项并送独立验收。`
    default:
      return ''
  }
}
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
 * 从本 turn 事件缓存折叠任务清单（宿主投影同口径：turn/start 清空 todos；todo/write 整表替换，最后一条胜出）。
 * 返回 { taskKnown, todos }：无 todo/write、空清单、或只有 turn/start 之前的旧快照 → taskKnown=false（走旧口径、不 steer）。
 */
export function extractTodosFromTurn(list) {
  let todos = null
  let seen = false
  for (const e of Array.isArray(list) ? list : []) {
    const type = String(e?.type ?? '')
    if (type === 'turn/start') {
      todos = null
      seen = false
      continue
    }
    if (type !== 'todo/write') continue
    const t = e?.data?.todos
    if (!Array.isArray(t)) continue
    todos = t.filter((x) => x && typeof x === 'object').map((x) => ({ content: String(x.content ?? ''), status: String(x.status ?? '') }))
    seen = true
  }
  return { taskKnown: seen && Array.isArray(todos) && todos.length > 0, todos: todos ?? [] }
}

/**
 * 任务级闭环判定（纯函数）。主判据是结构：taskKnown && openItems.length > 0 → 未闭环须续做（claim 只换语气与 reasons）。
 * 返回 { verdict, needContinue, notice, reasons }。
 */
export function evaluateClosure({ anchor = false, confirmed = false, pendingVerdict = false, taskKnown = false, openItems = [], claim = false } = {}) {
  const items = Array.isArray(openItems) ? openItems : []
  if (taskKnown && items.length > 0) {
    const reasons = ['todo-open']
    if (claim) reasons.push('completion-claim')
    return claim
      ? { verdict: 'premature-claim', needContinue: true, notice: CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT(items), reasons }
      : { verdict: 'stage-open', needContinue: true, notice: CLOSURE_NOTICE_CONTINUE_TEXT(items), reasons }
  }
  const notice = closureNoticeFor({ anchor, confirmed, pendingVerdict })
  let verdict
  if (notice === '') verdict = 'closed'
  else if (notice === CLOSURE_NOTICE_PENDING_TEXT) verdict = 'pending-verdict'
  else if (notice === CLOSURE_NOTICE_UNCONFIRMED_TEXT) verdict = 'unconfirmed'
  else verdict = 'missing'
  return { verdict, needContinue: false, notice, reasons: taskKnown ? ['todo-all-completed'] : ['no-task-list'] }
}

// ── 逐级闭环第二版：宿主 goal 事件折叠 + live 判定 + 分级判定（纯函数） ──
const GOAL_PHASES = new Set(['active', 'paused', 'blocked', 'complete'])
const GOAL_SNAPSHOT_OPS = new Set(['create', 'edit', 'pause', 'resume', 'complete', 'block'])
/** 判级用层级别名（不在产品文案/字段里写 L0-L4 裸编号） */
export const GRADED_CLOSURE_LEVELS = Object.freeze({ GOAL: 'goal', MILESTONE: 'milestone', ITEM: 'item', NONE: 'none' })
/** 普通模式（无 goal）旧 verdict → 逐级 status 映射：v1 的 closed 只是 legacy-pass，绝不升格成系统 closed */
const LEGACY_STATUS = Object.freeze({ closed: 'legacy-pass', 'stage-open': 'in_progress', 'premature-claim': 'in_progress', unconfirmed: 'stage-done', missing: 'stage-done', 'pending-verdict': 'stage-done' })
const GRADED_SUMMARY_BY_VERDICT = Object.freeze({
  'goal-awaiting-verify': '阶段完成待独立验证',
  'goal-no-checklist': '目标进行中，无可核清单，继续做',
  'goal-claim-over-open': '提前宣布目标完成，打回',
  'goal-complete-unverified': '自报完成待独立验证',
})

/**
 * 折叠一条 session 事件到 goal 最新快照（纯函数）。
 * 宿主契约（dsh-goal/lib/index.js:89-104, 121-163, 842-869）：goal/change v1 整快照
 *   {kind:'goal/change', version:1, operation:'create'|'edit'|'pause'|'resume'|'complete'|'block', goal:{id,revision,objective,phase,maxGoalRounds,blockedReason?}, roundsStarted, createdAt, updatedAt}；
 *   clear 是 tombstone {kind, version:1, operation:'clear', cleared:{id,revision}, clearedAt}（无 goal 字段）。
 * operation==='clear' → null；非 goal/change 事件或坏数据（version/kind/字段类型不合法）→ 忽略，原样返回 prev，不抛。
 * 返回归一化快照 {id, revision, objective, phase, blockedReason?}。
 */
export function foldGoalChange(prev, event) {
  try {
    if (!event || typeof event !== 'object') return prev
    if (event.type !== 'goal/change') return prev
    const data = event.data
    if (!data || typeof data !== 'object' || Array.isArray(data)) return prev
    if (data.kind !== 'goal/change' || data.version !== 1) return prev
    if (data.operation === 'clear') return null
    if (!GOAL_SNAPSHOT_OPS.has(data.operation)) return prev
    const g = data.goal
    if (!g || typeof g !== 'object' || Array.isArray(g)) return prev
    if (typeof g.id !== 'string' || g.id.length === 0) return prev
    if (typeof g.revision !== 'number' || !Number.isSafeInteger(g.revision) || g.revision < 1) return prev
    if (typeof g.objective !== 'string' || g.objective.trim().length === 0) return prev
    if (typeof g.phase !== 'string' || !GOAL_PHASES.has(g.phase)) return prev
    const out = { id: g.id, revision: g.revision, objective: g.objective, phase: g.phase }
    if (g.blockedReason && typeof g.blockedReason === 'object' && typeof g.blockedReason.code === 'string' && typeof g.blockedReason.message === 'string') {
      out.blockedReason = { code: g.blockedReason.code, message: g.blockedReason.message }
    }
    return out
  } catch {
    return prev
  }
}
/** 从事件序列折叠当前 goal（最后一个有效快照或 clear 胜出）；无 goal → null。坏数据忽略不抛。 */
export function extractGoalFromEvents(events) {
  let prev = null
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object' || e.type !== 'goal/change') continue
    prev = foldGoalChange(prev, e)
  }
  return prev
}
/**
 * goal 是否在本轮 live（防旧 goal 跨轮/重启 disarm 后追着无关回合跑，设计稿 §3.3）：
 *   ① 本轮（该 turn 的事件缓存）出现这个 goal 的 goal/change 快照（创建/编辑/恢复/变 complete 发生在本轮）；
 *   ② 本轮收到 user/message 且 source.kind==='goal'（宿主准入的自主 Goal Round；带 goalId 时须匹配本 goal）；
 *   ③ 可选 activation==='armed'（调用方从 ctx.goals.get(agent)?.activation 取；本模式不依赖该服务）。
 */
export function goalIsLive(goal, turnEvents, turn, activation) {
  try {
    if (!goal || typeof goal !== 'object' || typeof goal.id !== 'string' || !goal.id) return false
    if (activation === 'armed') return true
    const list = turnEvents instanceof Map ? turnEvents.get(turn) ?? [] : Array.isArray(turnEvents) ? turnEvents : []
    for (const e of list) {
      if (!e || typeof e !== 'object') continue
      if (e.type === 'goal/change') {
        const d = e.data
        if (d && typeof d === 'object' && d.kind === 'goal/change' && d.version === 1 && d.operation !== 'clear' && d.goal && d.goal.id === goal.id) return true
      } else if (e.type === 'user/message') {
        const s = e.data?.source
        if (s && s.kind === 'goal' && (s.goalId == null || s.goalId === goal.id)) return true
      }
    }
    return false
  } catch {
    return false
  }
}

/**
 * 逐级闭环分级判定（纯函数，设计稿 §6.2 判定矩阵）。goal 为空/null → 走普通模式 O：直接调旧 evaluateClosure
 * （原签名原返回吸收为 L3 子判据），包一层 status（closed → legacy-pass，绝不发系统 closed 断言）。
 * goal 存在时：
 *   paused → parked 不 steer；blocked → blocked 不 steer；
 *   complete：仅当 goalLive（本轮变 complete）或 claim（本 turn 终报命中完成宣告）才进自报待验分支（其它回合 stale-complete 不骚扰）：
 *     taskKnown∧openItems>0 → goal-claim-over-open（打回）；
 *     taskKnown∧全 completed∧verified===true → closed（唯一 closed 格：完整协议）；
 *     其余（含全 completed 无独立判决 / 无清单）→ goal-complete-unverified（自报完成待验）；
 *   active：非 live → stale-goal（parked）不 steer；无清单 → goal-no-checklist；有未完成 → stage-open / premature-claim（带 objective）；
 *     全 completed → goal-awaiting-verify（阶段完成待独立验证，不是闭环）。
 * 返回 { verdict, status, needContinue, notice, reasons, level, nodeId, goalPhase }。
 */
export function evaluateGradedClosure({ goal = null, goalLive = false, anchor = false, confirmed = false, pendingVerdict = false, taskKnown = false, openItems = [], todos = null, claim = false, verified = false } = {}) {
  const items = Array.isArray(openItems) ? openItems : []
  if (!goal || typeof goal !== 'object') {
    const legacy = evaluateClosure({ anchor, confirmed, pendingVerdict, taskKnown, openItems: items, claim })
    return { ...legacy, status: LEGACY_STATUS[legacy.verdict] ?? 'open', level: taskKnown ? GRADED_CLOSURE_LEVELS.ITEM : GRADED_CLOSURE_LEVELS.NONE, nodeId: null, goalPhase: null }
  }
  const phase = String(goal.phase ?? '')
  const nodeId = typeof goal.id === 'string' ? goal.id : null
  const out = (verdict, status, needContinue, notice, reasons, level) => ({ verdict, status, needContinue, notice, reasons, level, nodeId, goalPhase: phase })
  if (phase === 'paused') return out('goal-paused', 'parked', false, '', ['goal-paused'], GRADED_CLOSURE_LEVELS.GOAL)
  if (phase === 'blocked') return { ...out('goal-blocked', 'blocked', false, '', ['goal-blocked'], GRADED_CLOSURE_LEVELS.GOAL), ...(goal.blockedReason ? { blockedReason: goal.blockedReason } : {}) }
  if (phase === 'complete') {
    if (!goalLive && !claim) return out('stale-complete', 'legacy-pass', false, '', ['goal-complete-stale'], GRADED_CLOSURE_LEVELS.GOAL)
    if (taskKnown && items.length > 0) {
      return out('goal-claim-over-open', 'in_progress', true, CLOSURE_NOTICE_GOAL_CLAIM_OVER_OPEN_TEXT(goal, items), ['goal-complete', 'todo-open', 'completion-claim'], GRADED_CLOSURE_LEVELS.GOAL)
    }
    if (taskKnown && items.length === 0 && verified === true) {
      return out('closed', 'closed', false, '', ['goal-complete', 'todo-all-completed', 'verified'], GRADED_CLOSURE_LEVELS.GOAL)
    }
    return out('goal-complete-unverified', 'stage-done', true, CLOSURE_NOTICE_GOAL_COMPLETE_UNVERIFIED_TEXT(goal), ['goal-complete', taskKnown ? 'todo-all-completed' : 'no-checklist', 'unverified'], GRADED_CLOSURE_LEVELS.MILESTONE)
  }
  if (phase !== 'active') return out('goal-unknown', 'parked', false, '', ['goal-phase-unknown'], GRADED_CLOSURE_LEVELS.GOAL)
  if (!goalLive) return out('stale-goal', 'parked', false, '', ['goal-active', 'stale-goal'], GRADED_CLOSURE_LEVELS.GOAL)
  if (!taskKnown) return out('goal-no-checklist', 'stage-done', true, CLOSURE_NOTICE_GOAL_NO_CHECKLIST_TEXT(goal), ['goal-active', 'no-checklist'], GRADED_CLOSURE_LEVELS.GOAL)
  if (items.length > 0) {
    const reasons = ['goal-active', 'todo-open']
    if (claim) reasons.push('completion-claim')
    return claim
      ? out('premature-claim', 'in_progress', true, CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT(items, goal), reasons, GRADED_CLOSURE_LEVELS.ITEM)
      : out('stage-open', 'in_progress', true, CLOSURE_NOTICE_CONTINUE_TEXT(items, goal), reasons, GRADED_CLOSURE_LEVELS.ITEM)
  }
  const completed = Array.isArray(todos) ? todos : []
  return out('goal-awaiting-verify', 'stage-done', true, CLOSURE_NOTICE_GOAL_AWAIT_VERIFY_TEXT(goal, completed), ['goal-active', 'todo-all-completed', 'unverified'], GRADED_CLOSURE_LEVELS.MILESTONE)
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
  // 续做台账（cfg.ledgerFile：index.mjs 传 evidenceDir/closure-continue.jsonl；没给则不落盘，判定照常）
  const ledgerFile = typeof cfg.ledgerFile === 'string' && cfg.ledgerFile ? cfg.ledgerFile : null
  const ledger = (rec) => {
    if (!ledgerFile) return
    try {
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
      fs.appendFileSync(ledgerFile, `${JSON.stringify({ ts: new Date().toISOString(), kind: CLOSURE_NOTICE_LEDGER_KIND, ...rec })}\n`, 'utf8')
    } catch {
      /* 台账失败不影响判定、不阻塞回合 */
    }
  }
  const savedByWs = new Map() // ws -> { turn, anchor, confirmed, pendingVerdict, consumed, verdict, openItems, claim, continued, ... }
  // 每 session 每 turn 的 steer 预算计数（key `${session}:${turn}`；新 turn 天然新键，不串）
  const continueCounts = new Map()
  // 每 session 每 turn 的事件缓存（走②探测源）
  const turnEvents = new Map() // sessionKey -> Map(turn -> event[])
  // 逐级闭环：每 session 最新 host goal 快照（由 session/event 里的 goal/change 折叠；clear → null）；与 turnEvents 并行，不改缓存结构
  const goalBySession = new Map() // sessionKey -> {id, revision, objective, phase, blockedReason?} | null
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
      if (event?.type === 'goal/change') goalBySession.set(sk, foldGoalChange(goalBySession.get(sk) ?? null, event))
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
      const sid = sessionKey(session)
      const cache = turnEvents.get(sid)
      const list = cache?.get(turn) ?? []
      const lastText = lastAssistantText(list)
      const anchored = hasAnchor({ agent, turn, cache })
      const confirmed = confirmedFn({ agent, turn, cache })
      const pendingVerdict = PENDING_VERDICT_RE.test(lastText)
      // 任务级判据（结构）：本 turn 最新 todo/write 快照里的非 completed 项；无清单 → taskKnown=false → 旧口径、不 steer
      const folded = extractTodosFromTurn(list)
      const taskKnown = folded.taskKnown
      const openItems = folded.todos.filter((t) => t.status !== 'completed')
      const rawClaim = COMPLETION_CLAIM_RE.test(lastText)
      const claim = taskKnown && openItems.length > 0 && rawClaim
      // 逐级闭环第二版：宿主 goal（L0）主源 = session/event 折叠出的最新 goal/change 快照；无 goal → evaluateGradedClosure 走 v1 旧口径原样
      const goal = goalBySession.get(sid) ?? null
      let activation
      try {
        // 可选第三条件：goals 服务可读时取续行是否 armed；插件未声明 goals 注入时 ctx.get 抛错/undefined → 忽略（不依赖该服务）
        const goals = typeof ctx?.get === 'function' ? ctx.get('goals') : null
        if (goals && typeof goals.get === 'function') activation = goals.get(agent)?.activation
      } catch {
        activation = undefined
      }
      const goalLive = goal ? goalIsLive(goal, cache, turn, activation) : false
      // 可选独立判决回调（默认不接任何读取器 → verified 恒 false → goal 会话最高 stage-done）：
      // 只有 verdict==='PASS' ∧ by 非空且 by ≠ 当前执行者（会话 id/agent id）∧ anchor 非空才算独立判决成立。
      let verified = false
      if (goal && typeof cfg.independentVerdict === 'function') {
        try {
          const v = cfg.independentVerdict({ agent, goal, events: list, session })
          const by = typeof v?.by === 'string' ? v.by.trim() : ''
          const verdictAnchor = typeof v?.anchor === 'string' ? v.anchor.trim() : ''
          const actorIds = new Set([sid, agent?.id, session?.id].filter((x) => x !== undefined && x !== null).map(String))
          verified = v?.verdict === 'PASS' && by !== '' && !actorIds.has(by) && verdictAnchor !== ''
        } catch {
          verified = false
        }
      }
      const plan = evaluateGradedClosure({ goal, goalLive, anchor: anchored, confirmed, pendingVerdict, taskKnown, openItems, todos: folded.todos, claim: rawClaim, verified })
      // 跨仓库口径兜底：会话站在产品仓库、最后一条回复命中配置的术语表 → 下轮首帧提醒一句（只提醒不拦截）
      let crossRepo = false
      try {
        const verdict = classifyRepo({ agent: { session } })
        crossRepo = verdict?.role === 'product' && crossTalk !== null && crossTalk(lastText)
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
      const rec = {
        turn,
        anchor: anchored,
        confirmed,
        pendingVerdict,
        crossRepo,
        unreadPointer,
        consumed: false,
        verdict: plan.verdict,
        status: plan.status,
        level: plan.level,
        nodeId: plan.nodeId ?? null,
        goalPhase: plan.goalPhase ?? null,
        goalObjective: goal?.objective ?? null,
        todos: folded.todos,
        openItems,
        claim,
        continued: false,
      }
      if (plan.needContinue) {
        const key = `${sid}:${turn}`
        const used = continueCounts.get(key) ?? 0
        let gateOn = false
        try {
          gateOn = Boolean(gate())
        } catch {
          gateOn = false
        }
        let failure = null
        let failureError = null
        if (used >= CLOSURE_NOTICE_MAX_CONTINUES) failure = 'budget-exhausted'
        else if (!gateOn) failure = 'gate-off'
        else if (typeof agent?.steer !== 'function') failure = 'no-steer-channel'
        const items = openItems.map((t) => t.content)
        // v1 原有两个 verdict 沿用旧台账命名（stage-open-continued / premature-claim-deflected / stage-open-<failure>）；
        // goal 分级 verdict 直接落 plan.verdict（steer 成功）/ `${plan.verdict}-${failure}`（降级）。两路都加 level/nodeId/goalPhase/status。
        const v1Style = plan.verdict === 'stage-open' || plan.verdict === 'premature-claim'
        const ledgerBase = {
          reasons: plan.reasons,
          sessionId: sid,
          turn,
          claim,
          openCount: openItems.length,
          items,
          level: plan.level,
          nodeId: plan.nodeId ?? null,
          goalPhase: plan.goalPhase ?? null,
          status: plan.status,
          ...(goal?.objective ? { goalObjective: goal.objective } : {}),
        }
        if (!failure) {
          try {
            // 同回合拉回：turn-stopping 无返回值通道；agent.steer 把自定义 notice 类 user 消息入 next-step 队列，
            // 宿主 await 监听器后重读收件箱非空 → 同一 turn 再跑一步。kind 不在 CONFIRMING_SOURCE_KINDS 里 → 不自激。
            agent.steer({
              id: randomUUID(),
              role: 'user',
              content: [{ type: 'text', text: plan.notice }],
              source: { kind: CLOSURE_CONTINUE_SOURCE_KIND, form: 'notice', summary: v1Style ? '任务未闭环，继续下一步' : `逐级闭环：${GRADED_SUMMARY_BY_VERDICT[plan.verdict] ?? '目标未闭，继续一步'}` },
            })
            continueCounts.set(key, used + 1)
            rec.continued = true
            savedByWs.set(ws, rec)
            const ledgerVerdict = v1Style ? (plan.verdict === 'premature-claim' ? 'premature-claim-deflected' : 'stage-open-continued') : plan.verdict
            ledger({ ...ledgerBase, verdict: ledgerVerdict, continued: true })
            return
          } catch (e) {
            failure = 'steer-error'
            failureError = String(e?.message ?? e)
          }
        }
        // 降级：预算尽 / 闸关 / 无 steer 通道 / steer 抛错 → 不 steer、不抛，只保存降级文案（section.text 按 verdict 返 STAGE_OPEN_TEXT）
        savedByWs.set(ws, rec)
        const failVerdict = v1Style ? `stage-open-${failure}` : `${plan.verdict}-${failure}`
        ledger({ ...ledgerBase, verdict: failVerdict, continued: false, ...(failureError ? { error: failureError } : {}) })
        return
      }
      savedByWs.set(ws, rec)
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
            // steer 正文已在同回合下一步交给模型：段文本不重复灌入（防双份）
            if (last.continued) return ''
            // 落位点名：只给「证据档/台账/首帧锚」不给位置时，主会话会把自查档写进用户仓库。
            // 故此处点名落位：工作区本来有 reports/ 才写那里，没有就写系统临时目录，不新建。
            const head =
              last.verdict === 'stage-open' || last.verdict === 'premature-claim'
                ? last.goalPhase
                  ? CLOSURE_NOTICE_GOAL_STAGE_OPEN_TEXT(last.goalObjective ?? '', last.openItems ?? [])
                  : CLOSURE_NOTICE_STAGE_OPEN_TEXT(last.openItems ?? [])
                : last.goalPhase
                  ? CLOSURE_NOTICE_GOAL_STAGE_DONE_TEXT(last)
                  : closureNoticeFor(last, CLOSURE_NOTICE_MISSING_TEXT + ws)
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
