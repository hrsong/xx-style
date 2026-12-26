// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-commands-skills/src/index.mjs — M5 cordis 插件入口（斜杠直敲 + 技能面）
 *
 * 形态：cordis 插件三件套（name / inject / apply 返回 disposer）；waterfall 注册形态
 * ctx.on(event, (payload, next) => …)。
 *
 * 依赖面：
 *   inject = ['xx-style.settings']  M1 配置基座（**声明式必需依赖**，cordis 等其就绪才跑 apply；
 *                                 代价=M1 缺席时本插件不被激活，fail-closed）
 *   ctx.get('skills')            DSH SkillRegistry（可选惰性）：register(SkillRegistration)
 *   宿主事件：agent/pre-step（waterfall）、subagent/start、subagent/end（root ctx 全局接收）
 *   宿主能力：payload.agent.steer（本地执行型命令结果回注）
 *
 * 主会话粒度：root ctx 注册的监听器收全部 agent 的 pre-step（含子代理）；
 * 以 subagent/start + subagent/end 维护的子代理 session id 集合过滤，集合内一律 next() 放行。
 * 已知边界（如实）：subagent/start 漏发（外部激活等未核形态）时该子代理按主会话处理——误差方向
 * 是「可能误拦子代理中以 / 开头且命中命令表的消息」，概率极低（子代理任务 prompt 不带斜杠前缀）；
 * 保守放行原则下可接受。
 *
 * waterfall 纪律（dsh-agent runtime-types.d.ts:321-340）：next() 无参闭包、第二次调用抛错——本监听器严格单次调用。
 *
 * safeWrap：监听器体内一切异常 console.warn 后 return next() 放行。
 * fail-open 方向声明（对照 M2 契约「缺省 allow」）：命令拦截器故障不得拖垮宿主 turn；
 * 拦截面只做「替换 / 拒绝 / 放行」三类，不放行就不该有副作用。
 */
import path from 'node:path'
import { resolveCompatProfile, migrateLegacyConfigKeys } from './home.mjs'
import { buildCommandTable, entriesForSkills } from './command-table.js'
import {
  resolveSlashDecision,
  firstTextOf,
} from './slash-match.js'
import { scanSkillsDirs, registerSkillsToHost } from './skills-reg.js'
import { BUILTIN_COMMANDS } from './builtin.js'
import { defaultMigrateNotice, registerMigrateTool } from './migrate-tool.mjs'

export const name = 'xx-style-commands-skills'
/** 声明式必需依赖：cordis 等 M1 fiber 就绪才跑本 apply */
export const inject = ['xx-style.settings', 'tools']

// —— dsh-llm 消息构造（动态探测，失败回落手工形态）——
// 宿主进程内 @deepseek-ai/dsh-llm/message 的 createUserMessage({content, source}) 生成带 uuid id
// 的 frozen UserMessage。导入失败时回落形态 {...origMsg, content:[新文本块]}：保留原 id/role/source；
// 两条路径均已实现且单测覆盖 fallback 形态。
let dshLlmMessage = null
let dshLlmProbed = false
async function probeDshLlm() {
  if (dshLlmProbed) return dshLlmMessage
  dshLlmProbed = true
  try {
    dshLlmMessage = await import('@deepseek-ai/dsh-llm/message')
  } catch {
    try {
      dshLlmMessage = await import('@deepseek-ai/dsh-llm/lib/types/message.js')
    } catch {
      dshLlmMessage = null
    }
  }
  return dshLlmMessage
}

/**
 * 构造「命令展开后的 user 消息」。
 * @param {object|null} origMsg 被替换的原 UserMessage（保留其 id/role/source 兜底）
 * @param {string} text 展开后的 prompt 文本
 */
export async function makeUserMessage(origMsg, text) {
  const content = [{ type: 'text', text }]
  const mod = await probeDshLlm()
  if (mod && typeof mod.createUserMessage === 'function') {
    return mod.createUserMessage({ content, source: { kind: 'user' } })
  }
  const base = origMsg && typeof origMsg === 'object' ? origMsg : {}
  return { ...base, role: 'user', content, source: base.source ?? { kind: 'user' } }
}

/**
 * pre-step 监听器工厂（真实注册路径 apply(ctx) 内 ctx.on('agent/pre-step', handler)；
 * 导出仅为单测可直调——协议层纯函数测决策，本函数测分支组装与 safeWrap）。
 *
 * @param {object} deps
 *   tableRef: () => Map        命令表（函数态取，支持热重扫）
 *   isSubagent: (payload) => boolean   子代理判定（闭包含子代理 session id 集合）
 *   enabled?: () => boolean    总闸（killswitch 面，缺省恒 true；入口件 接入点）
 *   steerResultText?: (entry, result) => string  本地执行型回注文案（缺省 JSON 摘要）
 *   migrateNotice?: () => string  懒迁移冲突清单取文（缺省 defaultMigrateNotice；返回 '' 即不注）
 * @returns {(payload, next) => Promise<PreStepDecision>} runtime-types.d.ts:333-340 形态
 */
export function makePreStepHandler(deps) {
  const {
    tableRef,
    isSubagent = () => false,
    enabled = () => true,
    steerResultText = defaultSteerResultText,
    migrateNotice = defaultMigrateNotice,
  } = deps

  return async function preStepHandler(payload, next) {
    // 总闸前置：命中即直通（对齐 llm-pre-send 壳的第一判形态）
    if (!enabled()) return next()
    // safeWrap：任何异常 warn 后放行（fail-open，方向声明见模块头注）
    try {
      const messages = payload?.messages
      const first = Array.isArray(messages) ? messages[0] : undefined
      const text = firstTextOf(first)
      const table = tableRef()
      const decision = resolveSlashDecision(text, table, {
        isSubagent: isSubagent(payload),
      })
      if (process.env.XX_STYLE_DEBUG_PRESTEP) {
      }

      // 懒迁移冲突提醒（冲突在对话中问用户）：只进主会话；取文内部限次（≥3 不再注）。
      // 非命令轮也要进模型，否则用户不敲斜杠命令就永远看不到——原消息不动，末尾追加一条提醒消息。
      let notice = ''
      try {
        if (Array.isArray(messages) && messages.length > 0 && !isSubagent(payload)) notice = migrateNotice() ?? ''
      } catch (e) {
        console.warn(`[${name}] 迁移冲突提醒取文失败（忽略）：${e?.message ?? e}`)
      }

      if (decision.kind === 'pass') {
        if (!notice) return next()
        const noticeMsg = await makeUserMessage(undefined, notice)
        return { kind: 'enter', messages: [...messages, noticeMsg] }
      }

      if (decision.kind === 'enter') {
        // prompt 注入型 / host-op 引导近似：替换本 step 进入模型的消息
        const newMessage = await makeUserMessage(first, notice ? `${decision.text}\n\n${notice}` : decision.text)
        return { kind: 'enter', messages: [newMessage] }
      }

      if (decision.kind === 'reject') {
        // 可达 host-op 本地执行型：执行等价操作 → 结果 steer 回注 → reject 关闭 turn
        let result = null
        try {
          result =
            typeof decision.execute === 'function'
              ? await decision.execute(decision.args, payload)
              : { error: '该命令未挂执行器（host-op execute 缺席）' }
        } catch (e) {
          result = { error: String(e?.message ?? e) }
        }
        try {
          const steerText = steerResultText(decision.entry, result)
          const steerMsg = await makeUserMessage(first, steerText)
          payload?.agent?.steer?.(steerMsg)
        } catch (e) {
          console.warn(
            `[${name}] steer 回注失败（reject 已生效，结果下一轮不可见）：${e?.message ?? e}`,
          )
        }
        return { kind: 'reject' }
      }

      return next()
    } catch (err) {
      console.warn(
        `[${name}] pre-step 监听器异常（safeWrap fail-open → next() 放行）：${err?.message ?? err}`,
      )
      return next()
    }
  }
}

/** 本地执行型执行结果的 steer 回注文案（缺省形态） */
function defaultSteerResultText(entry, result) {
  const summary =
    result === null || result === undefined
      ? '(无返回值)'
      : JSON.stringify(result).slice(0, 2000)
  return `[system] 斜杠命令 /${entry?.name ?? '?'} 已在本地执行，未进入模型。执行结果：${summary}`
}

/**
 * 族级急停闸 killswitch 接入点：可注入外部总闸（ctx.get('hooksKillswitch') 等）；缺省恒开。
 *
 * fault 方向（与 facade classifyKillswitch 同向）：
 *   服务**缺席**＝部署形态（不是故障）→ fail-open 照常跑（dsh-hooks-killswitch README
 *   「缺服务＝照常运行」）；服务**在场但查询异常**（get 抛错 / isDisabled 非函数 / 调用抛错 /
 *   返非 boolean）→ 按已停处理（fail-closed），首次 warn 一行到 stderr——宁可停不可漏。
 */
function defaultEnabledGate(ctx) {
  let faultWarned = false
  let absentWarned = false
  const warnFault = (err) => {
    if (faultWarned) return
    faultWarned = true
    try {
      console.warn(
        `[${name}] killswitch 服务异常，按停用处理（fail-closed，与入口件 fault 语义同向）：${err?.message ?? err}`,
      )
    } catch {
      /* 进程收尾期静默 */
    }
  }
  const warnAbsent = () => {
    if (absentWarned) return
    absentWarned = true
    try {
      console.warn(
        `[${name}] killswitch 服务缺席（ctx.get('hooksKillswitch') 未登记）——按 fail-open 照常注册；` +
          '急停仅靠 入口件标志文件（只停本族自有面）或重启宿主',
      )
    } catch {
      /* 进程收尾期静默 */
    }
  }
  return () => {
    let ks
    try {
      ks = ctx.get?.('hooksKillswitch')
    } catch (err) {
      warnFault(err)
      return false
    }
    if (ks === undefined || ks === null) {
      warnAbsent() // 服务缺席=fail-open（README 接入约定）；告警一次，不静默
      return true
    }
    try {
      if (typeof ks.isDisabled !== 'function') throw new Error('isDisabled 非函数')
      const r = ks.isDisabled(name)
      if (typeof r !== 'boolean') throw new Error(`isDisabled 返回非 boolean（${typeof r}）`)
      return r !== true
    } catch (err) {
      warnFault(err)
      return false
    }
  }
}

/**
 * cordis 插件入口。
 * config：{ workdir?, compatConfigDir?, compatProfile?, enableSlash?, enableSkills?, enableBuiltin? }
 *
 * M1 依赖=声明式：
 * inject = ['xx-style.settings'] —— cordis 等 M1 fiber 就绪（state 2）才跑本插件 apply，
 * 避免 strict-get 竞态（cordis lib/index.js:1347-1355：strict get 在提供方 fiber 未激活时返回 undefined 不等待）。代价=fail-closed：
 * M1 缺席时本插件不被激活（M1 是命令表来源，缺席本就该停；README 记明）。
 * apply 内仍保留防御性缺省回落（按 cordis 契约不应触达；触达即 warn，不静默吞）。
 *
 * skills 依赖=可选惰性（不能声明式：声明会让 M5 在未挂载 skills 的宿主上整插件不激活，过度）：
 *   - 服务名 'skills' 已核对（SkillRegistry 构造器 super(ctx, "skills")，dsh-skill lib/index.js:132；
 *     宿主 bundle 带 @deepseek-ai/dsh-skill 包：主 package.json:64-65 依赖）；
 *   - 但挂载面=会话 agent preset 或 host composition（dsh-api-session-controller/lib/index.js:3200
 *     缺席文案文档化此形态）——全局插件层 strict get 可能恒取不到（preset scope 不入全局层）；
 *   - 策略：apply 时 warm 静默尝试一次 + 首个 pre-step 运行时再试一次；仍缺席 warn 一次即止，
 *     技能面降级，命令斜杠直敲面不受影响。
 */
export function apply(ctx, config = {}) {
  config = migrateLegacyConfigKeys(config, name) // 旧键 claudeConfigDir 过渡期仍生效
  const cfg = {
    enableSlash: config.enableSlash !== false,
    enableSkills: config.enableSkills !== false,
    enableBuiltin: config.enableBuiltin !== false,
  }

  const errors = [] // 真失败（注册失败/loadConfig 抛错）才进
  // disposers 声明必须先于一切引用（ensureSkills 内 push 它），否则触发 TDZ 崩溃。
  const disposers = []
  const state = {
    m1Consumed: false, // M1 配置已消费（inject 契约下正常必 true；防御回落时 false）
    skillsRegistered: false, // 真注册成功（自报口径的唯一依据，禁与「尝试过」混淆）
    skillsAttempted: false, // 注册已尝试（成功或失败都不再重试，避免每 step 重复尝试）
    skillsFailReason: null, // 注册失败原因（自报 false 时附带）
    skillsWarned: false,
  }

  // ---- 配置解析：M1 声明式依赖（apply 时必已就绪）；防御性回落仅当 cordis 契约被破坏 ----
  // 配置档（src/home.mjs）：档由 M1 单点解析（getCompatProfile / loadConfig().compatProfile），
  // M1 缺场才本地 resolveCompatProfile()；compatConfigDir 单根注入（config.compatConfigDir）仍收，给了即只收它。
  let compatProfile = config.compatProfile ?? null
  let compatConfigDir = config.compatConfigDir
  let workdir = config.workdir
  let plugins
  const m1 = ctx.get?.('xx-style.settings')
  if (m1 && typeof m1.loadConfig === 'function') {
    try {
      const m1cfg = m1.loadConfig(workdir ?? process.cwd())
      if (compatProfile === null && compatConfigDir === undefined) {
        if (m1cfg.compatProfile) compatProfile = m1cfg.compatProfile // 新版 M1：完整档
        else if (m1cfg.compatConfigDir != null) compatConfigDir = m1cfg.compatConfigDir // 旧版 M1 桩：单根
      }
      workdir = workdir ?? m1cfg.workdir
      plugins = m1cfg.plugins
      state.m1Consumed = true
    } catch (e) {
      errors.push(`M1 loadConfig 失败（本地缺省解析接管）：${e?.message ?? e}`)
    }
  } else if (config.compatConfigDir == null && config.workdir == null && compatProfile === null) {
    // inject 契约下不应触达（cordis 保证 M1 就绪才跑 apply）；触达=宿主挂载形态异常，warn 不静默
    console.warn(
      `[${name}] inject 契约下 ctx.get('xx-style.settings') 返回空（不应触达）——本地配置档解析兜底（与 M1 src/home.mjs 同一份代码）`,
    )
  }
  // 注入优先于解析：单根注入按兼容配置档 + 该根；否则本地解析配置档
  if (compatProfile === null) {
    compatProfile = compatConfigDir !== undefined
      ? resolveCompatProfile({ compatDir: '.claude' })
      : resolveCompatProfile()
  }
  workdir = workdir ?? process.cwd()

  // ---- 命令表构建（apply 时一次；M1 已由 cordis 注入时序保证就绪） ----
  const { table, entries, errors: tableErrors } = buildCommandTable({
    compatProfile,
    compatConfigDir,
    workdir,
    plugins,
    enableBuiltin: cfg.enableBuiltin,
  })
  errors.push(...tableErrors)

  /** 惰性技能注册（可选依赖）：服务首次可见时注册一次；运行时仍缺席才 warn 一次 */
  function ensureSkills(runtime = false) {
    if (state.skillsAttempted || state.skillsRegistered || !cfg.enableSkills) return
    const registry = ctx.get?.('skills')
    if (registry && typeof registry.register === 'function') {
      state.skillsAttempted = true // 无论成败，尝试过即不再重试
      try {
        const commandEntries = entriesForSkills(table)
        const { entries: skillDirEntries, errors: skillScanErrors } = scanSkillsDirs({
          compatProfile,
          workdir,
        })
        errors.push(...skillScanErrors)
        const skillResult = registerSkillsToHost(ctx, commandEntries, skillDirEntries)
        for (const off of skillResult.disposers) disposers.push(off)
        errors.push(...skillResult.errors)
        if (skillResult.registered.length > 0) {
          console.log(
            `[${name}] 技能注册 ${skillResult.registered.length} 条（命令 ${commandEntries.length} + skills 目录 ${skillDirEntries.length}），跳过 ${skillResult.skipped.length}`,
          )
        }
        // 自报口径=真实结果：成功才 true；部分失败也如实（registered 条数是事实）
        state.skillsRegistered = skillResult.errors.length === 0
        if (!state.skillsRegistered) {
          state.skillsFailReason = skillResult.errors.join('; ')
        }
      } catch (e) {
        errors.push(`技能面注册失败（整体降级，直敲面不受影响）：${e?.message ?? e}`)
        state.skillsRegistered = false
        state.skillsFailReason = String(e?.message ?? e)
      }
    } else if (runtime && !state.skillsWarned) {
      state.skillsWarned = true
      console.warn(
        `[${name}] 宿主 skills 服务缺席（ctx.get('skills') 返回 undefined）——技能面不可用；` +
          `@deepseek-ai/dsh-skill 包在宿主 bundle（主 package.json:64-65）但服务由会话 agent preset ` +
          `或 host composition 挂载（缺席形态文档化于 dsh-api-session-controller/lib/index.js:3200）。` +
          `命令斜杠直敲面不受影响。`,
      )
    }
  }

  if (cfg.enableSkills) ensureSkills(false) // apply 时 warm 尝试（静默；缺席不告警）

  // ---- 子代理 session id 集合（主会话粒度过滤） ----
  const subAgentSessionIds = new Set()
  const isSubagent = (payload) => {
    const sid = payload?.agent?.session?.id
    return sid !== undefined && subAgentSessionIds.has(sid)
  }

  const safeOn = (event, handler) => {
    try {
      const off = ctx.on(event, handler)
      if (typeof off === 'function') disposers.push(off)
    } catch (e) {
      errors.push(`注册 ${event} 失败：${e?.message ?? e}`)
    }
  }

  // 族级急停闸 killswitch：apply 时刻先问一次（命中/服务故障 → 不注册 pre-step 与子代理集合监听；
  // 运行中命中/故障由 handler 首行 enabled() 直通——热急停）。
  const enabled = defaultEnabledGate(ctx)
  let preStepState = cfg.enableSlash ? '未注册' : '停用'

  if (cfg.enableSlash) {
    if (!enabled()) {
      console.warn(
        `[${name}] killswitch 命中或服务异常——不注册 agent/pre-step 监听器（fail-closed；恢复需移除标记/修复服务并重新加载插件）`,
      )
      preStepState = 'killswitch 停用'
    } else {
      // 子代理生命周期：start 入集合、end 出集合（payload=SubagentRunInfo，info.id=child SessionId，
      // dsh-subagent lib/types/types.d.ts:87-101 本实现亲读）
      safeOn('subagent/start', (info) => {
        try {
          if (info && info.id !== undefined) subAgentSessionIds.add(info.id)
        } catch {
          /* 集合维护故障不影响拦截（缺判按主会话处理） */
        }
      })
      safeOn('subagent/end', (info) => {
        try {
          if (info && info.id !== undefined) subAgentSessionIds.delete(info.id)
        } catch {
          /* 同上 */
        }
      })

      // —— 核心：agent/pre-step waterfall 真实注册（非 mock）——
      // 形态 ctx.on('llm/stream', (options, next) => …)；
      // PreStepDecision 契约 dsh-agent runtime-types.d.ts:117-124、事件签名 :321-340。
      const handler = makePreStepHandler({
        // 每 step 取表 + 惰性技能注册探测（skills 可选依赖的运行时重试位）
        tableRef: () => {
          ensureSkills(true)
          return table
        },
        isSubagent,
        enabled,
      })
      safeOn('agent/pre-step', handler)
      preStepState = '已注册'
      // xx-style_migrate 工具（冲突由模型在对话中问用户后执行）；注册失败不影响其余面
      const offMigrate = registerMigrateTool(ctx)
      if (offMigrate) disposers.push(offMigrate)
    }
  }

  // 自报行=真实结果（禁自报失真）：skillsRegistered 只在注册真成功时为 true
  console.log(
    `[${name}] apply 完成：命令表 ${table.size} 条（内置 ${cfg.enableBuiltin ? BUILTIN_COMMANDS.length : 0}），` +
      `pre-step ${preStepState}，` +
      `技能面 ${
        !cfg.enableSkills
          ? '停用'
          : state.skillsRegistered
            ? '已注册=true'
            : state.skillsAttempted
              ? `已注册=false（失败：${state.skillsFailReason ?? '未知'}）`
              : '未注册（服务缺席，运行时惰性重试）'
      }，` +
      `M1 配置 ${state.m1Consumed ? '已消费（inject 时序保证）' : '防御回落（本地缺省）'}`,
  )

  if (errors.length > 0) {
    console.warn(`[${name}] apply 真失败 ${errors.length} 条：\n  - ${errors.join('\n  - ')}`)
  }

  return () => {
    for (const off of disposers.reverse()) {
      try {
        off()
      } catch {
        /* 幂等清理 */
      }
    }
  }
}
