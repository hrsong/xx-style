// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/reqmanager-buffer.mjs — 客户经理席（xx/reqmanager）回复的「过程指标缓冲」：输出端兜底
 *
 * 要解决的问题：业务线/用户消息里常夹带过程报告（改了哪段代码、补了几个单测、通过率、缓存命中率、build 状态…）。
 * 客户经理只该转述台账字段与独立判决锚；经验表明模型会一边声明「这些不算判决」一边把过程细节原文复述给用户。
 * 人格文案只是提醒；本模块是在 turn-stopping 上按文本判的第二道闸。
 *
 * 接点与能力边界（宿主 0.3.0-rc.4 实读）：
 *   - 会话/步级：session/event（读 assistant/message 的最终文本块）；agent/turn-stopping（payload {agent,turn,signal}）。
 *   - 宿主把 assistant/message 先落库、再在 turn-stopping 等监听器；turn-stopping 没有返回值通道，唯一影响力是
 *     agent.steer(UserMessage)——它把一条 user 消息塞进 next-step 收件箱，循环在同一 turn 内再跑一步，
 *     模型据此重写。故本模块是「软缓冲」：不是发送前硬拦截，被打回的那条原文已进入会话流且可能已到达界面；
 *     宿主若要「发送前拒绝/替换」，得在 assistant/message 落库前提供可拦截的 waterfall 或 turn-stopping 返回决策。
 *   - 作用范围：只对 header.agentPreset === 'xx/reqmanager' 的会话生效（其它身份零影响）。
 *
 * 重写上限：同一 turn 内最多打回 maxRewrites 次（缺省 1）；只打回一次——一次要求补全自审材料、同一回合内重写完成，
 * 不搞多轮；仍命中则记 originalSkipped 台账并放行，避免死循环（校验失败也绝不让回合卡死）。
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { collectSubagentSignals, isReqmanagerRoleSignal } from './subagent-system.mjs'

export const REQMANAGER_PRESET = 'xx/reqmanager'
export const REQMANAGER_BUFFER_NAME = 'xx-style/reqmanager-buffer'
export const REQMANAGER_FILTER_LEDGER_KIND = 'reqmanager-reply-filter'
export const REQMANAGER_MAX_REWRITES = 1

/**
 * 过程指标/过程材料模式表（名字即类别；sample 只用于台账计数与测试，不回显给模型或用户）。
 * 每项 { id, label, re }；re 不带 g 标志（exec 无状态）。
 */
export const PROCESS_METRIC_PATTERNS = Object.freeze([
  {
    id: 'test-count',
    label: '测试数量或通过结果',
    re: /单测|单元测试|unit\s*tests?|\btests?\b[^\n。；]{0,10}(?:pass(?:ed)?|green|通过|全绿)|(?:测试|用例)[^\n。；]{0,10}(?:通过|全绿|全过|pass(?:ed)?)|\d+\s*\/\s*\d+\s*(?:通过|全绿|全过|pass(?:ed)?)|\d+\s*个?\s*(?:单测|测试|用例)|(?:补|加|写|跑)了?\s*\d*\s*个?\s*(?:单测|测试|用例)|全绿|全部通过/i,
  },
  {
    id: 'rate-metric',
    label: '覆盖率或命中率指标',
    re: /(?:缓存)?命中率|覆盖率|\bcoverage\b|(?:QPS|TPS|吞吐量?)\s*[:：]?\s*\d/i,
  },
  {
    id: 'token-usage',
    label: 'token 或耗时用量',
    re: /\btokens?\b\s*[:：]?\s*\d+(?:\.\d+)?\s*[MKmk]?|\d+(?:\.\d+)?\s*[MKmk]\s*tokens?\b|\btoken\s*(?:消耗|用量|计数)|耗时\s*[:：]?\s*\d+(?:\.\d+)?\s*(?:ms|s|秒|分钟)/i,
  },
  {
    id: 'build-lint',
    label: '构建或检查结论',
    re: /\b(?:build|构建|编译|打包)\b[^\n。；]{0,8}(?:通过|成功|pass(?:ed)?|ok|success|clean|完成)|\blint\b[^\n。；]{0,8}(?:通过|pass(?:ed)?|clean|ok)|风格检查|代码检查[^\n。；]{0,6}通过|类型检查|typecheck|\btsc\b|\beslint\b|\bprettier\b/i,
  },
  {
    id: 'code-change',
    label: '代码改动叙述',
    re: /(?:改了|修改了?|改动了?|新增了?|补充了?|补了|加了|重构了?)[^\n。；]{0,16}(?:代码|实现|逻辑|策略|函数|模块|单测|测试|第\s*\d+\s*行)|第\s*\d+\s*行[^\n。；]{0,8}(?:源码|实现)|(?:源码|实现细节)[^\n。；]{0,8}(?:修改|改动)/i,
  },
  {
    id: 'source-path',
    label: '源码文件路径',
    re: /\b(?:src|lib|packages)[\\/][\w.-]+(?:[\\/][\w.-]+)*\.(?:mjs|cjs|js|ts|tsx|jsx|py|go|rs|java|cpp|cc|c|h|rb|sh|php)\b/i,
  },
  {
    id: 'seat-report',
    label: '子席/子代理回报或流程状态',
    // 注意：不单列「子席」二字——台账 criterion/evidence 原文里可能引用含「子席」字样的判决依据，
    // 引用台账字段是允许的；这里只抓「子席…回报/通过」这类过程叙述与实现席/流程状态词。
    re: /子席[^\n。；]{0,16}回报|子席[^\n。；]{0,6}(?:通过|PASS|全绿|完成了)|子代理[^\n。；]{0,16}回报|子智能体|\bimplementer\b|\breviewer\b|\bscout\b|\barchitect\b|检查席|实现者[^\n。；]{0,10}回报|回报[^\n。；]{0,10}实现者|业务线(?:的)?(?:过程)?报告[^\n。；]{0,6}(?:内容|里|写|说)|workflow\s*状态|runId\s*=|state\s*=\s*completed/i,
  },
])

/**
 * 台账字段引用段（白名单，C-5）——引用 criterion / evidence / 判决锚是回复的合法内容，不参与过程指标扫描。
 * 只认「显式引用形态」；引用段之外的文字照旧全量扫描（防把叙述包进引用壳里逃检）：
 *   1) 反引号内以字段名开头（`evidence: …` / `criterion: …` / `判据：…`）；
 *   2) 反引号内整段只是一枚盘上锚（路径 / file:line；须含英文字母，纯数字分数不算）；
 *   3) Markdown 链接 `[label](target)` 的 target（只豁免 target，label 照扫）；
 *   4) 字段名后紧跟的引号引文（判据「…」/ criterion “…” / evidence "…"）；
 *   5) 字段名带冒号的子句（判据：…。/ evidence: …。），到句末为止。
 * 遮蔽用等长分号「；」占位（保持下标不变）：半句正则 [^\n。；] 遇「；」即断，不会跨段拼出命中。
 */
const FIELD_LABEL_RE = /^(?:evidence|criterion|verdict_by|status|criterion_owner|judged_at|next_action)\s*[:：]/i
const CN_FIELD_LABEL_RE = /^(?:证据锚?|判据原文|验收判据|判据|判决锚|用户原话)\s*[:：]/
const BARE_ANCHOR_RE = /^[A-Za-z0-9_./\\@:#?=&%+~-]+$/
const BACKTICK_RE = /`([^`\n]+)`/g
const MARKDOWN_LINK_RE = /\[([^\]\n]+)\]\(([^)\n]+)\)/g
const QUOTED_CITATION_RE = /(?:判据原文|验收判据|判据|criterion|user_quote|用户原话|evidence|证据锚?)[*_]*\s*(?:原文)?\s*[:：]?\s*[「“"]/gi
const LABELED_CLAUSE_RE = /(?:^|[（(，,；;。\n\t ])(判据原文|验收判据|判据|criterion|evidence|证据锚?)[*_]*\s*[:：]\s*/gi
const MASK_CHAR = '；'

/** 是否像一枚盘上锚：不含空白/中文的 ASCII 串，带目录分隔符或 file:line 或扩展名（纯数字分数如 57/57 不算） */
function isBareAnchor(content) {
  const c = String(content ?? '').trim()
  if (!c || !BARE_ANCHOR_RE.test(c)) return false
  if (!/[A-Za-z]/.test(c)) return false
  return /[\\/]/.test(c) || /:\d+/.test(c) || /\.[A-Za-z][A-Za-z0-9]{0,7}(?::|$|#)/.test(c)
}

/**
 * 把回复里的台账字段引用段替换为等长分号（下标不变）。导出供单测直证豁免边界。
 * @param {string} text
 * @returns {string}
 */
export function maskLedgerCitations(text) {
  const s = String(text ?? '')
  if (!s) return ''
  const ranges = []
  const add = (start, end) => {
    const a = Math.max(0, start)
    const b = Math.min(s.length, end)
    if (b > a) ranges.push([a, b])
  }
  // 1) 反引号内字段引用 / 盘上锚
  for (const m of s.matchAll(BACKTICK_RE)) {
    const c = m[1].trim()
    if (FIELD_LABEL_RE.test(c) || CN_FIELD_LABEL_RE.test(c) || isBareAnchor(c)) add(m.index, m.index + m[0].length)
  }
  // 2) Markdown 链接 target（label 照扫）
  for (const m of s.matchAll(MARKDOWN_LINK_RE)) {
    const rawTarget = m[2]
    const t = rawTarget.trim()
    if (isBareAnchor(t) || /^[a-z][a-z0-9+.-]*:\/\//i.test(t)) {
      const start = m.index + m[0].length - 1 - rawTarget.length
      add(start, start + rawTarget.length)
    }
  }
  // 3) 字段名后的引号引文（只遮引文内容，不遮引号外文字）
  for (const m of s.matchAll(QUOTED_CITATION_RE)) {
    const innerStart = m.index + m[0].length
    const close = s.slice(innerStart).search(/[」”"]/)
    if (close > 0) add(innerStart, innerStart + close)
  }
  // 4) 字段名带冒号的子句（判据类子句到 。\n；; 或闭引号；evidence 类允许英文 ; 作锚分隔符）
  for (const m of s.matchAll(LABELED_CLAUSE_RE)) {
    const isJudge = /判据|criterion/i.test(m[1])
    const valueStart = m.index + m[0].length
    const stop = s.slice(valueStart).search(isJudge ? /[。\n；;」”"]/ : /[。\n；」”"]/)
    add(valueStart, stop === -1 ? s.length : valueStart + stop)
  }
  if (ranges.length === 0) return s
  ranges.sort((a, b) => a[0] - b[0])
  const chars = s.split('')
  let curEnd = -1
  for (const [a, b] of ranges) {
    for (let i = Math.max(a, curEnd); i < b; i++) if (chars[i] !== '\n') chars[i] = MASK_CHAR
    if (b > curEnd) curEnd = b
  }
  return chars.join('')
}

/**
 * 判决计数豁免（第二类白名单）：独立验收席的判决计数（如「独立验收席逐项 7/7 PASS」）是判决锚、不是测试过程指标。
 * 仅当 test-count 命中恰为「分数 + 通过/pass」且前面紧跟判决语境词（逐项/判决/verdict/判定/评审/验收席…）时不计。
 */
const VERDICT_COUNT_PREFIX_RE = /(?:逐项|判决|verdict|判定|评审|独立验收(?:席)?|验收(?:席)?)\s*(?:结果)?\s*[:：]?\s*$/i

function isVerdictCountExempt(id, masked, match, opts) {
  if (opts?.verdictCountExempt === false) return false
  if (id !== 'test-count') return false
  if (!/^\d+\s*\/\s*\d+\s*(?:通过|全绿|全过|pass(?:ed)?)$/i.test(match[0])) return false
  const before = masked.slice(Math.max(0, match.index - 18), match.index)
  return VERDICT_COUNT_PREFIX_RE.test(before)
}

/** 从 assistant/message 的 content 里取模型可见的 text 块（reasoning/thinking 不计） */
export function assistantText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
    .trim()
}

/**
 * 扫描一段回复文本，返回命中的过程指标类别。
 * 先按 C-5 白名单遮蔽台账字段引用段（maskLedgerCitations），再逐条正则找第一个非豁免命中。
 * @param {string} text
 * @param {ReadonlyArray<{id:string,label:string,re:RegExp}>} [patterns] 可注入（测试/变异用；[] = 关掉过滤）
 * @param {{maskCitations?: boolean, verdictCountExempt?: boolean}} [opts] 变异锁/测试用：两个豁免开关（缺省都开）
 * @returns {Array<{id:string,label:string,sample:string}>}
 */
export function scanProcessMetrics(text, patterns = PROCESS_METRIC_PATTERNS, opts = {}) {
  const s = String(text ?? '')
  if (!s.trim()) return []
  const masked = opts?.maskCitations === false ? s : maskLedgerCitations(s)
  const hits = []
  const list = Array.isArray(patterns) ? patterns : []
  for (const p of list) {
    if (!p || typeof p !== 'object' || !(p.re instanceof RegExp)) continue
    const id = String(p.id ?? 'unknown')
    let re
    try {
      re = new RegExp(p.re.source, p.re.flags.includes('g') ? p.re.flags : p.re.flags + 'g')
    } catch {
      continue
    }
    let m
    while ((m = re.exec(masked)) !== null) {
      if (m[0].length === 0) {
        re.lastIndex += 1
        continue
      }
      if (isVerdictCountExempt(id, masked, m, opts)) continue
      // 样例从原文同下标切片（遮蔽等长，下标一致）
      hits.push({ id, label: String(p.label ?? p.id ?? '过程指标'), sample: s.slice(m.index, m.index + m[0].length).slice(0, 60) })
      break
    }
  }
  return hits
}

/** 打回重写时的指令正文（给模型看的 user 消息；只点名命中类别，不复述命中的数字/句子；只打回一次、一回合重写完成） */
export function rewriteInstruction(labels) {
  const list = Array.isArray(labels) && labels.length ? labels.join('、') : '过程指标'
  return [
    '【客户经理回复被打回重写·输出缓冲（仅打回这一次）】你刚才发给用户的那条回复引用了过程材料（命中类别：' + list + '）。客户经理只转述台账字段与独立判决锚，不转述业务线的过程报告、实现动作或内部指标。',
    '本次只打回一次，不搞多轮：请一次要求补全自审材料，并在同一回合内把刚才那条回复整份重写后重新发给用户：',
    '1. 不出现任何测试数量或通过率、覆盖率/缓存命中率、token/耗时、构建或风格检查结论、改了哪里的代码、子席或流程回报等过程细节；',
    '2. 只保留：「已达 a/b 条；未达：REQ-x（第 N 条，<台账 status>）；处理中：REQ-y（已派 biz-y，待回报）；待用户决定：…」，以及每条来源锚（REQ.jsonl 行号与台账 evidence 字段里的独立判决锚）；',
    '3. 不要复述被拦下的数字或句子，也不要解释自己为什么不能引用它们。',
    '4. 自审材料（重写前在推理里逐条自证，不写进回复正文；缺一项按未完成重写处理）：① 命中类别已逐类清除；② 每个计数/状态/锚都能回到台账字段并带锚；③ 未达/处理中/待用户决定与台账 status 一致；④ 不复述被拦内容、不解释被拦。',
  ].join('\n')
}

/** 造 agent.steer 用的 UserMessage（与宿主 reply-shape 软引导同形：role=user + source 通知类） */
export function rewriteMessage(hits) {
  const labels = [...new Set((Array.isArray(hits) ? hits : []).map((h) => (h && h.label ? h.label : '')).filter(Boolean))]
  return {
    id: crypto.randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: rewriteInstruction(labels) }],
    source: { kind: 'xx-style-reqmanager-buffer', form: 'notice', summary: '客户经理回复缓冲：含过程指标，打回重写' },
  }
}

/**
 * 接线：session/event 缓冲每条 assistant/message 文本；agent/turn-stopping 时对 xx/reqmanager 的最终回复扫描，
 * 命中即 agent.steer 重写指令（上限 maxRewrites 次/turn）。
 * @returns {{ name: string, dispose: () => void }}
 */
export function wireReqmanagerReplyFilter(ctx, opts = {}) {
  const gate = typeof opts.gate === 'function' ? opts.gate : () => true
  const patterns = Array.isArray(opts.patterns) ? opts.patterns : PROCESS_METRIC_PATTERNS
  const maxRewrites = Number.isInteger(opts.maxRewrites) && opts.maxRewrites >= 0 ? opts.maxRewrites : REQMANAGER_MAX_REWRITES
  const presetId = typeof opts.presetId === 'string' && opts.presetId ? opts.presetId : REQMANAGER_PRESET
  const ledgerFile = typeof opts.ledgerFile === 'string' && opts.ledgerFile ? opts.ledgerFile : null
  const warn = typeof opts.warn === 'function' ? opts.warn : () => {}
  const states = new Map() // sessionKey -> { lastText, lastHasTool, retries }
  const stateOf = (id) => {
    let s = states.get(id)
    if (!s) {
      s = { lastText: '', lastHasTool: false, retries: 0 }
      states.set(id, s)
    }
    return s
  }
  const sessionKeyOf = (session, fallback) => String(session?.id ?? session?.header?.id ?? fallback ?? '?')
  const ledger = (rec) => {
    if (!ledgerFile) return
    try {
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
      fs.appendFileSync(ledgerFile, `${JSON.stringify({ ts: new Date().toISOString(), kind: REQMANAGER_FILTER_LEDGER_KIND, ...rec })}\n`, 'utf8')
    } catch {
      /* 台账失败不影响缓冲判定 */
    }
  }

  const onSessionEvent = (session, event) => {
    try {
      const type = String(event?.type ?? '')
      if (type !== 'assistant/message' && type !== 'turn/start') return
      const st = stateOf(sessionKeyOf(session))
      if (type === 'turn/start') {
        st.retries = 0
        st.lastText = ''
        st.lastHasTool = false
        return
      }
      const content = event?.data?.message?.content ?? event?.data?.content
      st.lastText = assistantText(content)
      st.lastHasTool = Array.isArray(content) && content.some((b) => b && (b.type === 'tool-call' || b.type === 'tool_call'))
    } catch {
      /* 缓冲失败不阻塞 */
    }
  }

  const onTurnStopping = (payload) => {
    try {
      if (!gate()) return
      const agent = payload?.agent
      const session = agent?.session
      const header = session?.header ?? {}
      // 双键：header.agentPreset 命中（reqmanager），或会话首条工单/用户消息带「客户经理」角色信号（角色信号兜底形态）
      const isRole =
        header.agentPreset === presetId ||
        (() => {
          try {
            return isReqmanagerRoleSignal(collectSubagentSignals({ agent: { session } }))
          } catch {
            return false
          }
        })()
      if (!isRole) return
      const id = sessionKeyOf(session, agent?.id)
      const st = states.get(id)
      if (!st || st.lastHasTool) return
      const text = String(st.lastText ?? '')
      if (!text.trim()) return
      const hits = scanProcessMetrics(text, patterns)
      if (hits.length === 0) return
      const hitIds = hits.map((h) => h.id)
      if (st.retries >= maxRewrites) {
        ledger({ verdict: 'originalSkipped', sessionId: id, turn: payload?.turn ?? null, hitIds })
        return
      }
      if (typeof agent?.steer !== 'function') {
        ledger({ verdict: 'no-steer-channel', sessionId: id, turn: payload?.turn ?? null, hitIds })
        return
      }
      st.retries += 1
      agent.steer(rewriteMessage(hits))
      ledger({ verdict: 'rewrite-requested', sessionId: id, turn: payload?.turn ?? null, retry: st.retries, hitIds })
    } catch (e) {
      warn(`xx-style/reqmanager-buffer: ${e?.message ?? e}`)
    }
  }

  const offs = []
  const on = (ev, fn) => {
    try {
      if (typeof ctx?.on !== 'function') return
      const off = ctx.on(ev, fn)
      if (typeof off === 'function') offs.push(off)
    } catch (e) {
      warn(`xx-style/reqmanager-buffer: 监听 ${ev} 失败: ${e?.message ?? e}`)
    }
  }
  on('session/event', onSessionEvent)
  on('agent/turn-stopping', onTurnStopping)

  return {
    name: REQMANAGER_BUFFER_NAME,
    dispose: () => {
      for (const off of offs.splice(0)) {
        try { off?.() } catch { /* 幂等 */ }
      }
      states.clear()
    },
  }
}
