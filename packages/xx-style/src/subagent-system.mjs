// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * subagent-system.mjs — 子代理 system 段组装（席位提示 → 协作 Notes → 环境块）与收尾清场注册表。
 *
 * 清场注册表按 sessionId 登记 disposers；run(id) 只执行一次（幂等），并把清理结果写一行 JSON 台账。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'

export const SUBAGENT_SYSTEM_VERSION = 'xx-subagent-system/1'

/** 默认席位提示：强调完整交付与简洁回报 */
export const DEFAULT_ROLE_PROMPT =
  '你是被委派执行任务的子代理。请完整完成工单目标：不要过度扩展范围，但也不要半途而废。任务完成后用简洁的文字汇报你做了什么、关键发现是什么——调用方（父代理）只读你的文本输出，因此只保留要点即可。'

/** 子代理协作 Notes：强调回报、自查与边界 */
export const SUBAGENT_NOTES = `Notes:
- 你是子代理，只负责本次工单；结论与证据写入最终回复，由父代理转述。
- 交回结果前先自查：产物是否落盘、证据路径是否写全、是否还有未完成的步骤。
- 遇到无法自行决定的阻塞或越界操作，停止该步并在回报中说明缺什么、需要谁决策。
- 不要修改工单范围之外的文件；不要自行派发新的子代理。`

/**
 * 验收子席专用纪律短段（仅注入带验收席信号的子席会话，检测见 isVerifierSubagent）。
 * 目的：验收子席只核本次改动与任务书逐项，不重复主会话已做的探测与通读；
 * 不可运行的环境检查记 BLOCKED 而不手工推演，终报只写一次不双发。
 */
export const VERIFIER_DISCIPLINE =
  '【验收席纪律】只核 git status/diff（或 HEAD 范围）行与任务书逐项＋基线；diff 行上下文不足时只读命中处 ±80 行窗口或 grep，不整文件通读。工单「已做清单」里的结论（工具链/依赖/版本可用性）直接引用照抄，不重探；verify/tsc/lint 不可运行（探测一次即止）就记 BLOCKED，不手工推演类型/lint。终报只写一次：已用 send_message 发全文则最终回复只写一句「已回报」，否则只在最终回复写全文，不双发。每项一行 PASS/FAIL＋file:line 锚。'

/**
 * 产品经理席专用纪律短段（三层架构对齐；仅注入带产品经理信号的子席会话，检测见 isProductManagerSubagent）。
 * 默认通道（主会话无 agent_preset 通道）下，客户经理用通用 subagent、prompt 首行写「角色：产品经理」派出的子席靠本段拿到规划纪律。
 */
export const PRODUCT_MANAGER_DISCIPLINE =
  '【产品经理纪律】你只接客户经理路由来的需求条目，只做规划：拆解/解耦、方案与写域、排期、工单（四类模板整块＋六要素）、派工到产品部门（研发部=implementer/debugger、质量部=tester/reviewer、架构方案部=architect、安全审计部=auditor、交付发布部=preflight、文档部=techwriter、调研侦察部=scout，agent_preset 点名 xx/<角色>）、验收安排。每次派工 prompt 必带一行 `acceptance: required` 或 `acceptance: waived(<static-self-review|target-files-le-2|no-runnable-entry>)`（按题面可观测信号定，定完照办不在推理里重开辩论；缺行或理由码不合法会被程序拒绝）；非豁免工单按工单类型整块贴模板（实现类/测试类/调查类/通用类），缺必带句被拒并附补句。执行席自报不算判决，判决只认独立验收席；判决＋证据锚＋交付物路径交回客户经理。不写码、不测试、不直接向用户问话、不改 REQ.jsonl（判据口径只能用户改）。'

/** 产品部门执行席纪律短段（本版；仅注入带执行席信号的子席会话，检测见 isExecutorSubagent）。 */
export const EXECUTOR_DISCIPLINE =
  '【产品部门执行席纪律】你只按产品经理派来的工单执行：只做本单写域内的事，不自行拆解需求、不直接接用户、不改判据。回报只写结论与锚（改动面/产物路径/命令与退出码），自测只写「自测=我自己测过，不算通过」，不写「已通过」。执行卫生：改动面以任务点名为限（其余文件终态与动手前一致）；大文件先 grep 定位只读命中处前后各 80 行；探针写 %TEMP% 不落工作区；环境缺依赖一次最小探测即止损、缺依赖不从外网拉文档；同一判据实跑 ≤6 次；交付物按工单路径写在工作区，证据档落系统临时目录。'

/** 产品部门执行席信号（labels：角色/部门名；prompt 首 600 字：「角色：<部门>执行席」「部门：研发部」等） */
const EXECUTOR_ROLE_RE = /实现席|排障席|架构席|审计席|文档席|发版检查|调研席|侦察席|执行席|implementer|debugger|architect|auditor|preflight|techwriter|scout/i
const EXECUTOR_PROMPT_RE =
  /(?:角色|role)\s*[:：]\s*[^\n]{0,24}(?:执行席|实现席|排障席|架构席|审计席|文档席|发版检查席|发布检查席|调研席|侦察席)|(?:部门|department)\s*[:：]\s*(?:研发部|质量部|架构方案部|安全审计部|交付发布部|文档部|调研侦察部)|(?:你是|作为|担任|you are|act as)\s*(?:xx\s*)?(?:本次(?:任务|工单)?的?|一名|一位)?\s*(?:只读\s*)?(?:实现席|排障席|架构席|审计席|文档席|发版检查席|调研席|侦察席)/i

/** 产品经理席信号：label 含 product-manager/产品经理，或工单开头自述「角色：产品经理」「你是产品经理」 */
const PRODUCT_MANAGER_ROLE_RE = /product[-_ ]?manager|产品经理/i
const PRODUCT_MANAGER_PROMPT_RE =
  /(?:^|\n)\s*(?:#+\s*)?(?:角色|role)\s*[:：]\s*(?:xx\/)?(?:product[-_ ]?manager|产品经理)|(?:你是|作为|担任|you are|act as)\s*(?:本次(?:任务|工单)?的?|这个(?:任务|工单)的?|一名|一位|a|an|the)?\s*(?:产品经理|product[-_ ]?manager)/i

/** 客户经理席信号：label 含 reqmanager/客户经理，或工单开头自述「角色：客户经理」「你是客户经理」 */
const REQMANAGER_ROLE_RE = /reqmanager|客户经理/i
const REQMANAGER_PROMPT_RE =
  /(?:^|\n)\s*(?:#+\s*)?(?:角色|role)\s*[:：]\s*(?:xx\/)?(?:reqmanager|客户经理)|(?:你是|作为|担任|you are|act as)\s*(?:本次(?:任务|工单)?的?|这个(?:任务|工单)的?|一名|一位|a|an|the)?\s*(?:客户经理|reqmanager)/i

/** 验收席信号：name/label/description 命中即算（accept / verify / 验收） */
const VERIFIER_ROLE_RE = /accept|verif|验收/i
/** 工单开头以验收身份自述（「你是独立验收席」「你是验收席」等；不匹配「验收席：___（非实现者）」的模板槽） */
const VERIFIER_PROMPT_RE =
  /(?:你是|作为|担任|you are|act as)\s*(?:本次(?:任务|工单)?的?|这个(?:任务|工单)的?|一名|一位|a|an|the)?\s*(?:独立(?:的)?\s*)?(?:只读\s*)?(?:验收(?:席|子席|员|者)?|acceptance|verifier|verification|reviewer|independent\s+(?:acceptance|verification|review))/i
const PROMPT_HEAD_CHARS = 600

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
}

/** 读子席会话事件：优先 live log 数组，其次 snapshotEvents()；缺/抛错一律返回空数组（不注入） */
function sessionEvents(session) {
  try {
    if (Array.isArray(session?.log)) return session.log
    if (typeof session?.snapshotEvents === 'function') return session.snapshotEvents()
  } catch {
    /* 读取失败按无信号处理 */
  }
  return []
}

/** 从子席会话上下文收集信号：header 的身份字段 + descriptor.label + 派单文本（inbox spliced / user/message） */
export function collectSubagentSignals(context) {
  const session = context?.agent?.session
  const header = session?.header ?? {}
  const labels = []
  const prompts = []
  if (header && typeof header === 'object') {
    for (const key of ['label', 'name', 'description', 'agentName']) {
      if (typeof header[key] === 'string' && header[key]) labels.push(header[key])
    }
  }
  for (const ev of sessionEvents(session)) {
    if (!ev || typeof ev !== 'object') continue
    if (ev.type === 'subagent/descriptor') {
      const label = ev.data?.label ?? ev.data?.name
      if (typeof label === 'string' && label) labels.push(label)
    } else if (ev.type === 'agent/inbox/spliced') {
      const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
      for (const m of inserted) prompts.push(contentText(m?.content))
    } else if (ev.type === 'user/message') {
      prompts.push(contentText(ev.data?.message?.content ?? ev.data?.content))
    }
  }
  return { labels, prompts }
}

/** 纯信号判定：labels 含 accept/verify/验收，或任一工单开头以验收身份自述 */
export function isVerifierSignal({ labels = [], prompts = [] } = {}) {
  if (labels.some((l) => typeof l === 'string' && VERIFIER_ROLE_RE.test(l))) return true
  return prompts.some((p) => typeof p === 'string' && p && VERIFIER_PROMPT_RE.test(p.slice(0, PROMPT_HEAD_CHARS)))
}

/** 判定 context 对应的子席是否验收席；任何读取异常返回 false（零注入，不炸主流程） */
export function isVerifierSubagent(context) {
  try {
    return isVerifierSignal(collectSubagentSignals(context))
  } catch {
    return false
  }
}

/** 产品经理席信号：label 命中，或任一工单开头自述产品经理角色 */
export function isProductManagerSignal({ labels = [], prompts = [] } = {}) {
  if (labels.some((l) => typeof l === 'string' && PRODUCT_MANAGER_ROLE_RE.test(l))) return true
  return prompts.some((p) => typeof p === 'string' && p && PRODUCT_MANAGER_PROMPT_RE.test(p.slice(0, PROMPT_HEAD_CHARS)))
}

/** 客户经理席信号：label 命中，或任一工单开头自述客户经理角色 */
export function isReqmanagerRoleSignal({ labels = [], prompts = [] } = {}) {
  if (labels.some((l) => typeof l === 'string' && REQMANAGER_ROLE_RE.test(l))) return true
  return prompts.some((p) => typeof p === 'string' && p && REQMANAGER_PROMPT_RE.test(p.slice(0, PROMPT_HEAD_CHARS)))
}

/** 产品部门执行席信号：label 命中部门/席名，或工单开头写「角色：<部门>执行席」「部门：研发部」等（验收席优先由 isVerifierSignal 判） */
export function isExecutorSignal({ labels = [], prompts = [] } = {}) {
  if (labels.some((l) => typeof l === 'string' && EXECUTOR_ROLE_RE.test(l))) return true
  return prompts.some((p) => typeof p === 'string' && p && EXECUTOR_PROMPT_RE.test(p.slice(0, PROMPT_HEAD_CHARS)))
}

/**
 * 子席角色判定（优先级：验收席 > 客户经理 > 产品经理 > 部门执行席 > null）。
 * 纯信号函数：供 subagent-notes / buildSubagentSystem / reqmanager-gate 双键共用同一份口径。
 */
export function subagentRoleOfSignals(signals = {}) {
  const s = { labels: Array.isArray(signals?.labels) ? signals.labels : [], prompts: Array.isArray(signals?.prompts) ? signals.prompts : [] }
  if (isVerifierSignal(s)) return 'verifier'
  if (isReqmanagerRoleSignal(s)) return 'reqmanager'
  if (isProductManagerSignal(s)) return 'product-manager'
  if (isExecutorSignal(s)) return 'executor'
  return null
}

/** 判定 context 对应子席的角色（任何读取异常返回 null，零注入不炸主流程） */
export function subagentRoleOf(context) {
  try {
    return subagentRoleOfSignals(collectSubagentSignals(context))
  } catch {
    return null
  }
}

/** 角色 → 追加纪律短段（无角色返空串） */
export function disciplineForRole(role) {
  if (role === 'verifier') return VERIFIER_DISCIPLINE
  if (role === 'product-manager') return PRODUCT_MANAGER_DISCIPLINE
  if (role === 'executor') return EXECUTOR_DISCIPLINE
  return ''
}

function ymd(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 读取工作目录环境事实：.git/HEAD 判定仓库与分支 */
export async function gatherSubagentEnv({ cwd } = {}) {
  const dir = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd())
  let isGit = false
  let branch = null
  try {
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8')
    isGit = true
    const m = head.match(/^ref:\s*refs\/heads\/(.+)$/m)
    if (m) branch = m[1].trim()
    else branch = head.trim().slice(0, 40) || null
  } catch {
    isGit = false
    branch = null
  }
  return {
    cwd: dir,
    isGit,
    branch,
    platform: process.platform,
    osVersion: os.release(),
    date: ymd(),
  }
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function formatEnvBlock(env) {
  const lines = [
    '## Runtime environment',
    `- Working directory: ${env.cwd ?? ''}`,
    `- Platform: ${env.platform ?? process.platform}`,
  ]
  if (env.osVersion) lines.push(`- OS version: ${env.osVersion}`)
  if (env.date) lines.push(`- Date: ${env.date}`)
  if (env.isGit !== undefined) lines.push(`- Git repository: ${env.isGit ? 'yes' : 'no'}`)
  if (env.branch) lines.push(`- Git branch: ${env.branch}`)
  return lines.join('\n')
}

/** 组装子代理 system 文本：席位提示 + Notes + 环境块 */
export async function buildSubagentSystem(rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const seat =
    typeof args.seatPrompt === 'string' && args.seatPrompt.length > 0 ? args.seatPrompt : DEFAULT_ROLE_PROMPT

  let env
  if (isPlainObject(args.env)) {
    env = { ...args.env }
  } else {
    const cwdForProbe = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined
    env = await gatherSubagentEnv({ cwd: cwdForProbe })
  }
  if (!isPlainObject(args.env) && typeof args.cwd === 'string' && args.cwd) {
    env = { ...env, cwd: path.resolve(args.cwd) }
  }

  const role = subagentRoleOfSignals({
    labels: [args.label, args.name, args.description].filter((v) => typeof v === 'string' && v),
    prompts: [args.prompt, args.seatPrompt].filter((v) => typeof v === 'string' && v),
  })
  const discipline = disciplineForRole(role)
  return `${seat}\n\n${SUBAGENT_NOTES}${discipline ? `\n\n${discipline}` : ''}\n\n${formatEnvBlock(env)}`
}

/** 收尾清场注册表：按会话登记 disposers，run 幂等并落台账 */
export function makeSubagentCleanupRegistry({ ledgerFile } = {}) {
  const entries = new Map()

  function register(id, opts = {}) {
    if (typeof id !== 'string' || !id) return { error: 'invalid-session-id' }
    const disposers = Array.isArray(opts?.disposers) ? opts.disposers.filter((d) => typeof d === 'function') : []
    const todoKeys = Array.isArray(opts?.todoKeys) ? [...opts.todoKeys] : []
    entries.set(id, { disposers, todoKeys })
    return { ok: true }
  }

  function run(id) {
    if (typeof id !== 'string' || !id) return { ran: false }
    const entry = entries.get(id)
    if (!entry) return { ran: false }
    entries.delete(id)
    let ran = 0
    for (const d of entry.disposers) {
      try {
        d()
        ran += 1
      } catch {
        /* 单个清理器异常不影响其余与台账 */
      }
    }
    let ledgerWritten = false
    if (typeof ledgerFile === 'string' && ledgerFile) {
      try {
        fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
        const row = {
          type: 'subagent-cleanup',
          sessionId: id,
          disposers: ran,
          todoKeys: entry.todoKeys,
          at: new Date().toISOString(),
        }
        fs.appendFileSync(ledgerFile, JSON.stringify(row) + '\n', 'utf8')
        ledgerWritten = true
      } catch {
        ledgerWritten = false
      }
    }
    return { ran: true, disposers: ran, ledgerWritten }
  }

  return { register, run }
}

/** 把清场注册表接到宿主事件：agent/disposed 时回收该会话登记的资源 */
export function wireSubagentCleanup(ctx, { ledgerFile } = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const registry = makeSubagentCleanupRegistry({ ledgerFile })
  const disposers = []
  const offDisposed = ctx.on('agent/disposed', (payload) => {
    const id = payload?.agent?.session?.id
    if (typeof id === 'string' && id) registry.run(id)
  })
  if (typeof offDisposed === 'function') disposers.push(offDisposed)
  return {
    registry,
    dispose() {
      for (const d of disposers.splice(0)) {
        try {
          d()
        } catch {
          /* ignore */
        }
      }
    },
  }
}
