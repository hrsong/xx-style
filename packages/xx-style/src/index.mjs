// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/index.mjs — @howardsong/xx-style（族内核心包）cordis 插件入口
 *
 * 职责：
 *   · 人格层方法论段（xx-style/constraint，冻结文本）
 *   · 项目记忆聚合段（xx-style/project-memory：自身记忆文件 + 兼容规则源，按兼容规则源层级）
 *   · 主线 / 愿望 / 问题清单 / 目标树提醒段（只读，缺失显式警示）
 *   · 急停提示段（服务未登记时一次性告知）
 *   · 子代理 Notes/环境块、被拒回传、收尾清场、行为遥测、闭环提醒
 *
 * 两处结构要点：
 *   1. 段名与状态文件用 `xx-style/*` 前缀；order 数值逐项固定。
 *   2. killswitch 走族形态（createEnabledGate 三态四格 + xx-style.disabled 标志），并每轮 text(context)
 *      首行复查——命中返空串，热急停下一轮生效。
 *
 * 依赖声明 inject = ['systemPrompt']（cordis 代理陷阱规避）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { INJECTION_TEXT, THIRD_PARTY_TEST_TEXT } from './text.mjs'
import { DISPATCH_HYGIENE_SECTION, DISPATCH_HYGIENE_ORDER, DISPATCH_HYGIENE_TEXT, REQMANAGER_MAIN_SECTION, makeDispatchHygieneText } from './dispatch-hygiene.mjs'
import { normalizeConfig, STYLE_SECTION, MEMORY_SECTION, MAINLINE_SECTION, KILLSWITCH_NOTICE_SECTION, KILLSWITCH_NOTICE_ORDER, killswitchNoticeText, THIRD_PARTY_TEST_SECTION, THIRD_PARTY_TEST_ORDER } from './defaults.mjs'
import { resolveMemoryPath, MAX_LINES } from './init.mjs'
import {
  makeMainlineReader,
  ISSUES_SECTION,
  makeIssuesReader,
  resolveMemoryRoot,
  GOALS_SECTION,
  makeGoalsReader,
  WISHLIST_SECTION,
  makeWishlistReader,
} from './mainline.mjs'
import { wireSubagentCleanup } from './subagent-system.mjs'
import { wireSubagentAskback } from './askback.mjs'
import { wireSubagentNotes } from './subagent-notes.mjs'
import { wireIdentityNotes } from './identity-notes.mjs'
import { wireTelemetry } from './telemetry.mjs'
import { wireClosureNotice } from './closure-notice.mjs'
import { wireReqmanagerReplyFilter } from './reqmanager-buffer.mjs'
import { wireReqmanagerToolGate } from './reqmanager-gate.mjs'
import { wireCompactionFacts } from './strategy-notice.mjs'
import { createEnabledGate, classifyKillswitch, recordKillswitchFault, makeFlagGate } from './killswitch.mjs'

export { buildSubagentSystem, gatherSubagentEnv, DEFAULT_ROLE_PROMPT, SUBAGENT_NOTES, makeSubagentCleanupRegistry, wireSubagentCleanup, PRODUCT_MANAGER_DISCIPLINE, EXECUTOR_DISCIPLINE, subagentRoleOfSignals, subagentRoleOf, disciplineForRole, isVerifierSignal, isProductManagerSignal, isReqmanagerRoleSignal, isExecutorSignal } from './subagent-system.mjs'
export { wireSubagentAskback, ASKBACK_CONSTRAINT_TEXT, ASKBACK_SECTION_NAME, DEFAULT_DENY_MARKERS } from './askback.mjs'
export { wireSubagentNotes, SUBAGENT_NOTES_SECTION, envBlock } from './subagent-notes.mjs'
export { DISPATCH_HYGIENE_SECTION, DISPATCH_HYGIENE_ORDER, DISPATCH_HYGIENE_TEXT, REQMANAGER_MAIN_SECTION, REQMANAGER_ENTRY_TEXT, MAIN_LEAD_TEXT, MAIN_ACCEPTANCE_TEXT, MAIN_GUARDRAILS_TEXT, DEFAULT_MAIN_HYGIENE_TEXT, mainSessionRoleOf, renderMainSessionHygiene, makeDispatchHygieneText } from './dispatch-hygiene.mjs'
export { wireIdentityNotes, IDENTITY_NOTES_SECTION, IDENTITY_NOTES_ORDER, IDENTITY_NOTES, identityNoteFor } from './identity-notes.mjs'
export { wireTelemetry, DEFAULT_TELEMETRY_LEDGER } from './telemetry.mjs'
export { wireClosureNotice, CLOSURE_NOTICE_SECTION, CLOSURE_NOTICE_ORDER, extractAnchorFromEvent, makeNarrativeDetector, unreadPointerNotice, isWriteEvent } from './closure-notice.mjs'
export { wireCompactionFacts, STRATEGY_NOTICE_SECTION, STRATEGY_NOTICE_ORDER, formatCompactionFact, isCompactCheckpointEvent, isUserTaskEvent } from './strategy-notice.mjs'
export { wireReqmanagerReplyFilter, scanProcessMetrics, maskLedgerCitations, assistantText, rewriteInstruction, rewriteMessage, PROCESS_METRIC_PATTERNS, REQMANAGER_PRESET, REQMANAGER_BUFFER_NAME, REQMANAGER_FILTER_LEDGER_KIND, REQMANAGER_MAX_REWRITES } from './reqmanager-buffer.mjs'
export {
  wireReqmanagerToolGate,
  gateRoleOfSession,
  isProductManagerRoute,
  acceptanceVerdict,
  acceptanceDenyReason,
  PRODUCT_MANAGER_PRESET,
  ACCEPTANCE_WAIVER_CODES,
  ACCEPTANCE_DENY_CODE,
  classifyWorkOrder,
  classifyContinuation,
  continuationTargetOf,
  missingTemplateSentences,
  dispatchTemplateBlock,
  dispatchTemplateDenyReason,
  isLedgerWriteCall,
  ledgerWriteOnceDenyReason,
  ledgerRowsFromWriteCall,
  directivePendingHit,
  directiveOpenHits,
  directiveOpenDenyReason,
  REQMANAGER_GATE_NAME,
  REQMANAGER_GATE_LEDGER_KIND,
  LEDGER_WRITE_DENY_CODE,
  DISPATCH_TEMPLATE_DENY_CODE,
  DIRECTIVE_OPEN_DENY_CODE,
  ORDER_KINDS,
  ORDER_KIND_LABEL,
  TEMPLATE_REQUIREMENTS,
  D2_CHANNEL_BAN_SENTENCE,
  E4_READ_ONCE_SENTENCE,
  E1_INVESTIGATION_BUDGET_SENTENCE,
  D3_CHECK_BATCH_SENTENCE,
  D5_MEMO_READ_LIST_SENTENCE,
  E5_BUILD_RESTORE_SENTENCE,
  IMPL_WRITE_SCOPE_SENTENCE,
  F5_TEST_REWRITE_BUDGET_SENTENCE,
  TEST_REAL_IMPORT_SENTENCE,
  RETENTION_QUOTE_RE,
  PENDING_CONFIRMATION_RE,
} from './reqmanager-gate.mjs'
export { classifyKillswitch, recordKillswitchFault, createEnabledGate, makeFlagGate } from './killswitch.mjs'
/** 供单测直调（显式路径注入，不依赖进程 cwd）；运行时不外泄该函数。 */
export { makeMemoryReader }
/** 仓库口径判定（产品仓库 / 开发仓库）：供派发卫生段、收官提醒与测试用 */
export { classifyRepo, repoScopeLabel } from './mainline.mjs'

export const name = 'xx-style'
export const inject = ['systemPrompt']

/* ---- 兼容规则文件路径清单 ----
 * 每项：{ key, resolve(workdir) -> path|undefined, label, confirmed }
 * confirmed: '实证'（已核文件存在）| '官方口径'（memory 文档标准路径）
 */
function compatRuleSources(cfg, workdir) {
  const userHome = os.homedir()
  return [
    { key: 'user', resolve: () => path.join(userHome, '.claude', 'CLAUDE.md'), label: '来源:项目记忆文件(用户级 兼容配置根目录)', confirmed: '实证' },
    {
      key: 'user-relocated',
      resolve: () => {
        const cfgDir = process.env.CLAUDE_CONFIG_DIR
        return cfgDir ? path.join(cfgDir, 'CLAUDE.md') : undefined
      },
      label: '来源:项目记忆文件(用户级，经兼容配置根环境变量重定位)',
      confirmed: '实证(重定位形态)',
    },
    { key: 'proj', resolve: () => path.join(workdir, 'CLAUDE.md'), label: '来源:项目记忆文件(项目根)', confirmed: '官方口径' },
    { key: 'local', resolve: () => path.join(workdir, 'CLAUDE.local.md'), label: '来源:本地记忆文件(项目私有)', confirmed: '官方口径' },
    { key: 'rules-dir', resolve: () => path.join(workdir, '.claude', 'rules'), label: '来源:兼容配置目录/rules/(目录)', confirmed: '官方口径' },
  ]
}

/* ---- 读取单个文件（UTF-8），不可读返回 null ---- */
function readText(f) {
  try {
    const s = fs.readFileSync(f, 'utf8')
    return s.replace(/^\uFEFF/, '')
  } catch {
    return null
  }
}
/* ---- 读目录下 .md（规则目录形态：目录下所有 .md 按字母序——官方口径），不可读返回 [] ---- */
function readRuleDir(f) {
  try {
    return fs
      .readdirSync(f)
      .filter((n) => n.toLowerCase().endsWith('.md'))
      .sort()
      .map((n) => ({ name: n, text: readText(path.join(f, n)) }))
      .filter((x) => x.text != null)
  } catch {
    return []
  }
}

/* ---- 聚合读取：自身记忆 + 兼容规则源（按优先级 user→proj→local→rules，低优先在后）
 * memoryRoot 与自身记忆文件路径按 context.agent.session.cwd 逐次解析（显式 cfg.memoryRoot 优先）；
 * 缓存按 workspace 分桶（Map<ws, {key,text}>）——两会话不同 ws 各自缓存，防跨会话串缓存。
 * cfg.includeCompatSources=false 时只读自身记忆文件（族内 M4 已承担项目记忆文件聚合时用，避免双重注入）。 */
function makeMemoryReader(cfg) {
  const caches = new Map() // ws → { key, text }
  return (context) => {
    try {
      const ws = resolveMemoryRoot(cfg, context)
      const memoryFile = resolveMemoryPath(ws, cfg.primaryMemoryName, cfg.fallbackMemoryName).resolved
      const sources = cfg.includeCompatSources ? compatRuleSources(cfg, ws) : []
      // 缓存键：自身记忆文件 mtime/size + 各兼容源文件 mtime/size（源缺席→固定 absent）
      const st = (p) => {
        try {
          const s = fs.statSync(p)
          return `${s.mtimeMs}:${s.size}`
        } catch {
          return 'absent'
        }
      }
      const key = `self:${st(memoryFile)}` + sources.map((s) => `${s.key}:${s.resolve() ? st(s.resolve()) : 'n/a'}`).join('|')
      const cache = caches.get(ws)
      if (cache && key === cache.key) return cache.text

      // 聚合正文块
      const blocks = []
      // 自身记忆文件
      const self = readText(memoryFile)
      if (self != null && self.trim()) blocks.push(self)

      for (const src of sources) {
        const p = src.resolve()
        if (!p) {
          blocks.push(`<!-- ${src.key}: resolved=none，缺席跳过 -->`)
          continue
        }
        if (src.key === 'rules-dir') {
          const files = readRuleDir(p)
          if (files.length === 0) continue // 目录缺席/空 → 跳过不报错
          for (const f of files) blocks.push(`<!-- ${src.label}/</file> ${f.name} -->\n${f.text}`)
        } else {
          const t = readText(p)
          if (t == null) continue // 缺席跳过不报错
          blocks.push(`<!-- ${src.label} -->\n${t}`)
        }
      }

      let text = blocks.join('\n\n')
      // ≤200 行纪律：超出按节截断＋尾截断标记（延续 init.mjs MAX_LINES 常量）
      const lines = text.split('\n')
      if (lines.length > MAX_LINES) {
        text = lines.slice(0, MAX_LINES).join('\n') + `\n<!-- xx-style: truncated at ${MAX_LINES} lines; ${lines.length} source lines omitted -->`
      }
      caches.set(ws, { key, text })
      return text
    } catch {
      try {
        const t = readText(resolveMemoryPath(resolveMemoryRoot(cfg, context), cfg.primaryMemoryName, cfg.fallbackMemoryName).resolved)
        return t ?? ''
      } catch {
        return ''
      }
    }
  }
}

/**
 * 安装：急停（族形态三态四格 + 标志文件第二道闸）→ 十段注册。
 * 防御：ctx 为 null/对象异常/属性读取抛错时不得崩——激活路径对 ctx 的一切属性访问全部收进 try/catch；
 * 任一能力抛错→该能力静默跳过，apply 整体仍返回可清理句柄。
 */
export function apply(ctx, rawConfig) {
  if (ctx == null || typeof ctx !== 'object') return () => {}
  const cfg = normalizeConfig(rawConfig)
  const warn = (msg) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') {
        ctx.logger.warn(msg)
        return
      }
    } catch {
      /* 落回退 */
    }
    try {
      console.warn(msg)
    } catch {
      /* 进程收尾期静默 */
    }
  }
  // 每轮闸：族标志（xx-style.disabled）先行，再查服务。命中/故障 → false（段文本返空串）。
  const flagClear = makeFlagGate(cfg.flagFile)
  const gate = createEnabledGate(ctx, name, warn)
  const enabled = () => flagClear() && gate()

  // apply 时态：fault → fail-closed（零段 + 台账）；hit / 标志 → 不注册；absent → 注入照常 + 提示段。
  const killswitch = classifyKillswitch(ctx, name)
  if (killswitch.state === 'fault') {
    recordKillswitchFault(name, killswitch.fault, cfg.ledgerPath)
    return () => {}
  }
  if (killswitch.state === 'hit') return () => {}
  if (!flagClear()) return () => {}

  const disposers = []
  const addSection = (spec) => {
    try {
      const sp = ctx.systemPrompt
      if (sp && typeof sp.section === 'function') {
        const d = sp.section(spec)
        if (typeof d === 'function') disposers.push(d)
      }
    } catch {
      /* 读取/注册抛错→跳过该段 */
    }
  }
  /** 每轮首行闸包装：常量文本与函数文本统一形态（宿主对空段不注入→热急停下一轮生效）。 */
  const guard = (makeText) => {
    const fn = typeof makeText === 'function' ? makeText : () => makeText
    return (context) => {
      if (!enabled()) return ''
      return fn(context)
    }
  }
  const safeWire = (wire) => {
    try {
      const w = wire(ctx)
      if (w?.dispose) disposers.push(w.dispose)
    } catch {
      /* 属性读取抛错→跳过该接线 */
    }
  }

  // 态①一次性提示段【已移交 入口件】：
  // 急停说明由 facade 的 NOTICE_SECTION 统一注册（order -997.5，统一文案见 facade defaults）。
  // 本包若再注册同名段会与 facade 撞车（两份急停说明并存且位置不同）。
  // 故此处不再注册；classifyKillswitch 仍用于 apply 期决定是否 fail-closed。

  // 件④收尾清场接线：agent/disposed 触发该会话注册表回收。
  const evidenceDir = path.join(cfg.stateDir, 'xx-style', 'evidence')
  safeWire((c) => wireSubagentCleanup(c, { ledgerFile: path.join(evidenceDir, 'subagent-cleanup.jsonl') }))
  // 子智能体被拒回传：session/event 被拒记录 + subagent/end 命中 → parent.steer 回传。
  safeWire((c) => wireSubagentAskback(c, { ledgerFile: path.join(evidenceDir, 'askback.jsonl'), gate: enabled }))
  // 子代理 Notes+环境块接线（宿主缺口：fresh-spawn 相对路径 △；插件层 section，与 constraint 同通道）。
  safeWire((c) => wireSubagentNotes(c))
  // 身份分流纪律段：text(context) 按 header.agentPreset 返对应短纪律；未知身份返空串（零注入）。
  safeWire((c) => wireIdentityNotes(c, { gate: enabled }))
  // 行为遥测（spawn/todo/eta 纯台账检测面，零拦截）。
  safeWire((c) => wireTelemetry(c, { ledgerFile: path.join(evidenceDir, 'telemetry.jsonl') }))
  // 客户经理回复的过程指标缓冲（输出端兜底）：只对 header.agentPreset === xx/reqmanager 生效；
  // 命中即 agent.steer 打回重写（上限 1 次/turn，见 reqmanager-buffer.mjs 的 REQMANAGER_MAX_REWRITES）。config 显式 reqReplyBuffer:false 才关闭。
  if (rawConfig?.reqReplyBuffer !== false) {
    try {
      const wireBuf = wireReqmanagerReplyFilter(ctx, { gate: enabled, ledgerFile: path.join(evidenceDir, 'reqmanager-reply-filter.jsonl'), warn })
      if (typeof wireBuf?.dispose === 'function') disposers.push(wireBuf.dispose)
    } catch {
      /* 接线抛错→跳过回复缓冲 */
    }
  }
  // 客户经理工具调用硬闸（tools/pre-execute，只对 header.agentPreset === xx/reqmanager 生效）：
  // 每批新输入写 REQ.jsonl 至多放行 1 次（每批新输入一次整写；turn/start 或白名单新输入到达即重置额度）；工单模板闸：subagent 工单按类型校验必带句，缺失即拒并附整块补句。
  // config 显式 reqToolGate:false 才关闭（缺省开）。
  if (rawConfig?.reqToolGate !== false) {
    try {
      const wireGate = wireReqmanagerToolGate(ctx, { gate: enabled, ledgerFile: path.join(evidenceDir, 'reqmanager-gate.jsonl'), warn })
      if (typeof wireGate?.dispose === 'function') disposers.push(wireGate.dispose)
    } catch {
      /* 接线抛错→跳过工具闸 */
    }
  }

  // style 段（冻结文本；guard 包成函数形态）
  addSection({ name: STYLE_SECTION, order: cfg.styleOrder, text: guard(INJECTION_TEXT) })

  // memory 段注册条件：路径按会话 workspace 推导——注册条件用兜底 ws 判「任一源在场」；
  // 注册后 text 函数内按 context.agent.session.cwd 逐次解析（两会话不同 ws 各读各的，缓存按 ws 分桶）。
  const anyCompatSource = cfg.includeCompatSources && compatRuleSources(cfg, process.cwd()).some((s) => {
    const p = s.resolve()
    return p && fs.existsSync(p)
  })
  const fallbackMemoryFile = resolveMemoryPath(resolveMemoryRoot(cfg), cfg.primaryMemoryName, cfg.fallbackMemoryName).resolved
  if (fs.existsSync(fallbackMemoryFile) || anyCompatSource) {
    addSection({ name: MEMORY_SECTION, order: cfg.memoryOrder, text: guard(makeMemoryReader(cfg)) })
  }

  // 主线持续提醒段：无条件注册（文件不在场时注入显式缺失警示，不静默跳过）。
  addSection({ name: MAINLINE_SECTION, order: cfg.mainlineOrder, text: guard(makeMainlineReader(cfg)) })
  // 项目愿望列表段（mainlineOrder + 0.5）。
  addSection({ name: WISHLIST_SECTION, order: cfg.mainlineOrder + 0.5, text: guard(makeWishlistReader(cfg)) })
  // ISSUES 段（mainlineOrder + 1）：ISSUES 由 lead 维护，插件不写。
  addSection({ name: ISSUES_SECTION, order: cfg.mainlineOrder + 1, text: guard(makeIssuesReader(cfg)) })
  // 目标树段（mainlineOrder + 2）：愿望→L1→L2→L3→L4 每轮读回。
  addSection({ name: GOALS_SECTION, order: cfg.mainlineOrder + 2, text: guard(makeGoalsReader(cfg)) })

  // 第三方测试规则段：冻结文本 INJECTION_TEXT 一字不动。
  addSection({ name: THIRD_PARTY_TEST_SECTION, order: THIRD_PARTY_TEST_ORDER, text: guard(THIRD_PARTY_TEST_TEXT) })

  // 主会话纪律段（三层架构对齐）：主会话限定渲染——子会话
  // （header.parentSession 在场）返空串不注入，子席纪律走 subagent-notes.mjs。主会话按角色分渲染：
  // reqmanager → 客户经理·入口；product-manager → 产品经理纪律；executor → 产品部门执行席纪律；verifier → 验收席纪律；
  // 无角色信号默认 lead → 主会话通行规则 + 验收规则（标准档必派验收/三码豁免）+ 执行护栏（web_fetch 禁令等执行卫生）。
  // guard 包装=急停命中时本段同停（与其余段相同）。
  const renderDispatchHygiene = makeDispatchHygieneText(cfg)
  addSection({
    name: DISPATCH_HYGIENE_SECTION,
    order: DISPATCH_HYGIENE_ORDER,
    text: guard((context) => {
      try {
        const agent = context?.agent
        const parent = agent?.session?.header?.parentSession ?? agent?.session?.parentSession ?? null
        if (parent) return '' // 子代理不注入（主会话限定）
      } catch { /* 判定失败按主会话渲染（保守注入） */ }
      return renderDispatchHygiene(context)
    }),
  })

  // 压缩次数事实段（只报环境事实，不植入指令）：
  // 只报「本会话已发生压缩 N 次」这一环境事实，不含任何指令句；受急停闸保护。
  try {
    const disposeCompactionFacts = wireCompactionFacts(ctx, { gate: enabled })
    if (typeof disposeCompactionFacts === 'function') disposers.push(disposeCompactionFacts)
  } catch {
    /* 注册抛错→跳过压缩事实段 */
  }

  // 任务级闭环闸（per-session）：两级判据 = 任务清单（宿主 todo/write）无未完成项 + 有锚 + 对方确认；
  // 未闭环且本 turn 有 todo/write 快照 → turn-stopping 内 agent.steer 同回合拉回继续（预算 1 次/turn，见 closure-notice.mjs）。
  // 写前必读收尾核（输出端兜底）：软依赖 xx-style-permissions 的 readBeforeWriteAudit——
  // 本轮有写且必读清单仍有未读 → 下轮首帧提醒一句；权限包未装时 readAudit 返 null，零影响。
  // 开关关（closureNotice:false）：整段不接线（含 turn-stopping 记账与 steer）；缺省 true 照旧。
  if (cfg.closureNotice !== false) {
    try {
      const readAudit = (session) => {
        try {
          const svc = typeof ctx.get === 'function' ? ctx.get('xx-style.permissions') : null
          const sid = session?.id ?? session?.header?.id ?? session?.sessionId
          return svc && typeof svc.readBeforeWriteAudit === 'function' ? svc.readBeforeWriteAudit(sid) : null
        } catch {
          return null
        }
      }
      const disposeClosure = wireClosureNotice(ctx, { gate: enabled, readAudit, crossRepoNarrative: rawConfig?.crossRepoNarrative, ledgerFile: path.join(evidenceDir, 'closure-continue.jsonl') })
      if (typeof disposeClosure === 'function') disposers.push(disposeClosure)
    } catch {
      /* 注册抛错→跳过 closure-notice 段 */
    }
  }

  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* ignore */
      }
    }
  }
}
