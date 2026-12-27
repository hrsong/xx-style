// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/src/index.mjs — M3 权限引擎 cordis 插件入口
 *
 * 形态：M1 提供服务、M2 运行时取 M1 并注册、M9 软依赖探测。
 *
 * 导出契约：
 *   name   = 'xx-style-permissions'
 *   inject = ['xx-style.settings']     // M1=必需依赖（缺则规则面不成立）：声明式注入，
 *                                    // cordis 等 M1 提供方 fiber 进入 active（state===2）
 *                                    // 才跑 apply（cordis/lib/index.js:392-394 _checkImpl→_refresh；
 *                                    // :600-609 _checkImpl 用 strict _getImpl，:1354 非 active 即无）
 *                                    // 宿主 tools 服务=必需依赖：plan 分支
 *                                    // 直取 ctx.tools?.restrict（:144）在真 cordis 下未 inject 即抛
 *                                    // `cannot get property "tools" without inject`（cordis/lib/index.js:1254-1277），
 *                                    // 故进 inject；apply 内防御分支保留（服务名在宿主变体不存在时 apply 不跑优于抛错），
 *                                    // M6 xx-style.tools-extras=可选：每次判定时 ctx.get 按需取
 *   apply(ctx, config) → disposer
 *
 * apply 后提供 ctx 上的 'xx-style.permissions' 服务：
 *   judge(call, {mode?, workdir?}) → { decision, trace }
 *       单次判定（决策由调用方执行——服务不注册事件时也可直调）；
 *       mode 缺省=当前状态机值。decision=DSH PreToolDecision|null（null=放行/交宿主）。
 *   tightenTools(parent, child) → string[]|undefined   // 收紧交集原语（M9 迁移接口）
 *   mode.getMode()/setMode(mode)/reset()               // 模式状态机（M6 PlanMode 消费）
 *   planRestriction() → { restriction, notes }         // plan 只读 restrict 产物
 *   compileFresh(workdir) → engine                     // 规则引擎重编译（测试/总装复用）
 *
 * 挂接面（与 M2 同挂 pre-execute，声明顺序：M3 规则先判，M2 hook 后判）：
 *   tools/pre-execute ← M3 判定监听器。监听器执行序=注册序（cordis waterfall），
 *   M3 先于 M2 注册=宿主插件加载序配置的部署联调项（本包无法单方面保证——README
 *   部署节写明，入口件 总装排 M3 加载序在 M2 前）。
 *
 * 授权不缓存：每次工具调用重新经 M1 loadConfig 解析 + 重编译规则引擎，本包不缓存任何规则配置
 * （规则表轻量；mtime 失效缓存化不做，授权不缓存优先）。
 *
 * plan 模式 restrict：初始 mode=plan（settings defaultMode）或运行时 setMode('plan')
 * 时注册 ctx.tools.restrict（allow 形态优先，modes.planRestriction 三级降级）；切出
 * plan 撤销 restrict（disposer 管理）。restrict 不作用于 scope-local 工具
 * （contracts.d.ts:372 已知边界）——pre-execute 写面兜底 deny 补该缺口。
 *
 * config 可选字段（测试隔离用，非契约）：
 *   { loadConfig?, warn?, log?, knownTools?, sideEffectOf?, sectionOrder?,
 *     docGuard?: { enabled?, productRepo?, permanentWrite?, words? } }   // 文档写盘闸（缺省开；words 缺省无=①关闭）
 *
 * 审批面：本包不产 ask / 不自弹审批卡 / 不记「始终允许」规则 / 不写 settings.local.json（v1.0.2 起的形态不变）。
 *   默认档自动许可：本包注册宿主审批 waterfall
 *   `approval/request` 的应答者（prepend），只对白名单命令（WSL 只读/仅写工作区内、包管理器脚本、只读 HTTPS）
 *   **显式带 sandbox_permissions+justification 的升级请求**返回 allowed-once（等价于用户在弹窗点了允许），
 *   并在白名单命令被沙箱挡住时经 tools/post-execute 追加两步法重试提示。其余一律 next() 交宿主原生应答者。
 *   策略/白名单/安全边界/审计见 ./auto-approve.mjs 头注；配置 autoApprove（缺省关，须显式开启）。
 */

import path from 'node:path'
import { compileEngine } from './engine.mjs'
import { tightenTools } from './tighten.mjs'
import { createModeMachine, EXTERNAL_PERMISSION_MODES } from './modes.mjs'
import { createEnabledGate } from './killswitch.mjs'
// 派发窗口冻结：主会话派出子席后、子席全部结束前，本会话写过的文件保持只读（验收面不变）。
// 闸面=「写面工具 ∧ 本会话有活跃子席 ∧ 目标 ∈ 本会话写历史」→ deny+一步可达引导。
// 状态机与边界见 ./dispatch-window.mjs 头注。
import { createDispatchWindow, isWriteToolName, writeTargetOf, dispatchFreezeDenyReason, isReqmanagerLedgerExempt } from './dispatch-window.mjs'
// 写前必读（L0 纪律机制化）：工单点名的必读文件，本会话 read 过任一之前，write/edit/shell 调用 → deny+一步可达。
// 同一入口再加派单层核：subagent 工单里的背景指针路径不存在 → deny（更前置）。状态机与边界见 ./read-before-write.mjs 头注。
import fs from 'node:fs'
import {
  createReadBeforeWrite, isRbwWriteToolName, SUBAGENT_TOOL_RE, extractPointerSpans, isUrlPointer, looksLikePath,
  pointerCandidates, resolvePointerPath, isBareSpacedFilePointer,
  readBeforeWriteDenyReason, pointerMissingDenyReason,
  isRbwShellToolName, isReadOnlyShellCommand,
} from './read-before-write.mjs'
// 文档写盘闸：①产品仓不写开发叙述（词表由使用者 docGuard.words 提供，不预置） ②永久文档写权=用户与主会话
// （子席只读，doc-write-grant 显式授权放行）。判定抛错→放行+warn（永不阻塞）。词表形态、清单解析与边界见 ./doc-guard.mjs 头注。
import { createDocGuard, judgeDocGuard, DEFAULT_DOC_GUARD, isDocWriteTool } from './doc-guard.mjs'
// 默认档自动许可：
// 宿主审批 waterfall `approval/request` 的应答者（prepend 抢先于 Web 审批卡）+ 被拒后的两步法重试提示。
// 判定面/安全边界/审计见 ./auto-approve.mjs 头注。审批面的「自动许可」仅限白名单命令；其余 next() 交宿主。
import { randomUUID } from 'node:crypto'
import {
  autoApprovePolicyOf, appendAutoApproveAudit, classifyPwshForAutoApprove, detectAutoApproveHint, resultTextOf,
} from './auto-approve.mjs'

export const name = 'xx-style-permissions'
// approval：宿主审批策略服务（内置恒在）——M3 必须读它才能不替宿主做决定。
export const inject = ['xx-style.settings', 'tools', 'approval']

export function apply(ctx, config = {}) {
  const warn = config.warn ?? ((msg) => { try { ctx?.logger?.warn?.(msg) } catch { /* logger 缺席不阻塞 */ } })
  const log = config.log ?? (() => {})

  // 族级急停闸 killswitch：服务闸消费点。
  // 可恢复形态：每个使用时刻首行查闸，命中即直通；不撤销已注册面——
  // 撤销是单向的（删标记后回不来），故每次使用时刻查闸。
  const enabled = createEnabledGate(ctx, name, warn)

  // —— 派发窗口冻结状态机：窗口=活跃子席计数、验收面=会话写历史 ——
  const dispatchWindow = createDispatchWindow()
  const readBeforeWrite = createReadBeforeWrite()
  const docGrants = createDocGuard()
  /** 文档写盘闸配置：settings.docGuard > 插件 config.docGuard > 缺省（开；无词表） */
  const docGuardOf = (cfg) => {
    const s = cfg?.settings?.docGuard
    const base = { ...DEFAULT_DOC_GUARD, ...(config.docGuard ?? {}) }
    return s && typeof s === 'object' ? { ...base, ...s } : base
  }
  /** 读失败（含 getter 抛错）→ 缺省全开；开关读取失败不等于关闸 */
  function docGuardFor(workdir) {
    try { return docGuardOf(loadConfig(workdir)) } catch { return { ...DEFAULT_DOC_GUARD } }
  }
  /** 纪律开关：settings.discipline > 插件 config.discipline > 缺省全开。两项：readBeforeWrite（写前必读）、pointerExists（派单背景指针须存在） */
  const disciplineOf = (cfg) => {
    const s = cfg?.settings?.discipline
    const base = { readBeforeWrite: true, pointerExists: true, ...(config.discipline ?? {}) }
    return s && typeof s === 'object' ? { ...base, ...s } : base
  }

  // M1 服务：必需依赖，已由 inject=['xx-style.settings'] 声明——真 cordis 下 apply 只在 M1
  // active 后才跑。下方运行时取是同一服务的取值动作；「取不到」
  // 分支只在非 cordis 的测试桩 ctx（无 inject 等待机制）或 loadConfig 非函数时走到。
  // 缺席 M1 时显式告警 + 不注册 pre-execute（部署正确性由总装保证 M1 先行），
  // 服务面仍登记 judge（直调时显式报错，不静默）；README 部署节同文。
  let loadConfig = config.loadConfig
  if (!loadConfig) {
    let settingsService = null
    try {
      settingsService = typeof ctx.get === 'function' ? ctx.get('xx-style.settings') : null
    } catch (err) {
      warn(`xx-style-permissions: ctx.get('xx-style.settings') 抛错：${err?.message ?? err}`)
    }
    if (!settingsService || typeof settingsService.loadConfig !== 'function') {
      warn('xx-style-permissions: M1 服务 xx-style.settings 未登记（M1 未装或加载序在后）——不注册 pre-execute 判定监听器（无规则面可判，注册保守全 ask 会使无 M1 部署完全不可用；部署纪律=总装保证 M1 先行，README 部署节）。')
      // 服务面仍登记：judge 直调显式报错（不静默假跑）
      ctx.provide?.('xx-style.permissions', {
        judge: () => { throw new Error('xx-style-permissions: M1 未登记，判定面不可用（fail-loud，禁静默）') },
        tightenTools,
        mode: { getMode: () => 'default', setMode: () => ({ ok: false, error: 'M1 未登记' }), reset: () => {} },
        planRestriction: () => ({ restriction: null, notes: ['m1-absent'] }),
        compileFresh: () => { throw new Error('xx-style-permissions: M1 未登记，判定面不可用（fail-loud，禁静默）') },
        _m1Absent: true,
      })
      return () => { try { ctx.unprovide?.('xx-style.permissions') } catch { /* 幂等 */ } }
    }
    loadConfig = (workdir) => settingsService.loadConfig(workdir)
  }

  const sideEffectOf = config.sideEffectOf ?? ((name) => {
    // M6 副作用声明软消费（每次判定时重新探测——M6 晚于本包登记时
    // 声明即时生效，不做 apply 时刻一次性缓存）
    try {
      const extras = typeof ctx.get === 'function' ? ctx.get('xx-style.tools-extras') : null
      if (extras && typeof extras.sideEffectOf === 'function') return extras.sideEffectOf(name)
    } catch { /* M6 未装=声明缺失路径（保守分支） */ }
    return undefined
  })

  // —— 模式状态机（defaultMode 每次重读 settings：授权不缓存纪律的状态面例外——
  //    模式是会话运行时态，defaultMode 初值会话启动读一次后由 setMode 接管；
  //    若 settings 变更需重启生效，如实声明）——
  let modeMachine = null
  let runtimeKnownTools = null
  const resolveKnownTools = () => {
    if (config.knownTools) return config.knownTools // 测试注入面：固定清单
    try {
      if (ctx.tools?.definitions) {
        // dsh-tools index.d.ts:102 definitions() → definition 对象数组（name 字段）；
        // 每次重新枚举（M6 等后登记工具即时进宇宙）；非字符串 name 过滤（防御宿主形态漂移）
        const list = ctx.tools.definitions().map(d => d?.name).filter(n => typeof n === 'string')
        if (list.length > 0) {
          runtimeKnownTools = list
          return list
        }
      }
    } catch { /* 枚举失败=降级路径（modes.planRestriction ②③） */ }
    return runtimeKnownTools // 枚举失败时兜底用上次成功值
  }

  function freshEngine(workdir) {
    return compileEngineFrom(loadConfig(workdir))
  }
  function compileEngineFrom(cfg) {
    return compileEngine(cfg, { sideEffectOf, home: config.home })
  }
  /** 配置读取失败（settings 缺席等）→ 缺省全开；读失败不等于关闸 */
  function disciplineFor(workdir) {
    try { return disciplineOf(loadConfig(workdir)) } catch { return disciplineOf(null) }
  }

  function initModeMachine(settings) {
    const defaultMode = settings?.permissions?.defaultMode
    modeMachine = createModeMachine({
      defaultMode: EXTERNAL_PERMISSION_MODES.includes(defaultMode) ? defaultMode : undefined,
      knownTools: resolveKnownTools, // 函数：planRestriction 每次调用时重新解析宇宙
      sideEffectOf,
    })
    if (defaultMode !== undefined && !EXTERNAL_PERMISSION_MODES.includes(defaultMode)) {
      warn(`xx-style-permissions: settings.permissions.defaultMode "${defaultMode}" 非法（枚举外），回退 default`)
    }
  }

  // —— plan 模式 restrict 管理（disposer 链）——
  // 族级急停闸 killswitch（可恢复形态）：本包注册面不在命中时撤销——撤销单向，
  // 删除标记后无法恢复。每个使用时刻查闸：判定面在 onPreExecute 首行直通；
  // 可见性 restrict 命中期不注册/不新增（已存在的
  // 保留=更严格方向），删除标记后的下一次工具调用自动补注册（onPreExecute 恢复面）。
  const disposers = []
  let planRestrictDisposer = null
  let planRestrictWarned = false // 可见性面缺失/注册失败只告警一次（每次调用重试不刷屏）

  function syncPlanRestrict(mode, settings) {
    if (!enabled()) {
      log({ kind: 'killswitch-pass', surface: 'plan-restrict' })
      return
    }
    if (planRestrictDisposer) {
      try { planRestrictDisposer() } catch { /* 幂等 */ }
      planRestrictDisposer = null
    }
    if (mode !== 'plan') return
    if (typeof ctx.tools?.restrict !== 'function') {
      if (!planRestrictWarned) {
        planRestrictWarned = true
        warn('xx-style-permissions: ctx.tools.restrict 不可用，plan 只读可见性层未注册（仅 pre-execute 兜底）')
      }
      return
    }
    const machine = modeMachine ?? createModeMachine({ knownTools: resolveKnownTools, sideEffectOf })
    const { restriction, notes } = machine.planRestriction()
    for (const n of notes) log({ kind: 'plan-restrict', note: n })
    if (restriction) {
      try {
        const off = ctx.tools.restrict(restriction)
        if (typeof off === 'function') planRestrictDisposer = off
      } catch (err) {
        if (!planRestrictWarned) {
          planRestrictWarned = true
          warn(`xx-style-permissions: restrict 注册失败：${err?.message ?? err}（仅 pre-execute 兜底）`)
        }
      }
    }
  }

  // 会话工作目录取法：宿主 Session 的 cwd 在 header 上（dsh-session types.d.ts:59-70
  // SessionHeader.cwd；宿主自带 workspace-changes L958-961 同样取 session.header.cwd），Session 对象本身无 cwd 字段。
  const sessionCwdOf = (session) => {
    const h = session?.header?.cwd
    if (typeof h === 'string' && h !== '') return h
    const d = session?.cwd
    return typeof d === 'string' && d !== '' ? d : null
  }
  // 审批面已摘除：sessionRules / pendingAsks / registerPendingAsk / buildRuleCandidate /
  // writeLocalAllow / appendLedger / onApprovalRequest / answerPending / pendingList 整体摘除——
  // 本包不产 ask，也就没有待决可登记、没有「记住规则」可写。

  // —— pre-execute 判定监听器 ——
  async function onPreExecute(exec, next) {
    // 族级急停闸 killswitch 首行（可恢复形态）：命中即直接放行，不撤销监听器——
    // 删除标记后同会话下一次调用即恢复判定（无需重载插件）。
    if (!enabled()) {
      log({ kind: 'killswitch-pass', tool: exec?.name })
      return next()
    }
    // —— 派发窗口冻结守卫：先于规则引擎——窗口态与规则表无关 ——
    // 判据=写面工具 ∧ 本会话有活跃子席 ∧ 目标 ∈ 本会话写历史。窗口态见 dispatch-window.mjs。
    // 豁免：xx/reqmanager 写会话工作目录根下的 REQ.jsonl（客户经理唯一审计面）不冻结，照常放行；
    // 子目录/其它目录的同名文件、含 `..` 或 UNC 写法不豁免（会话 cwd 取自 sessionCwdOf，缺 cwd 不豁免）。
    // 子席自身的写调用不受影响（其 sessionId 是 child id，不是 Map 键里的父 id）。
    {
      const sid = exec?.agent?.session?.id ?? exec?.agent?.session?.sessionId ?? null
      const t = isWriteToolName(exec?.name) ? writeTargetOf(exec?.arguments) : null
      if (sid != null && t) {
        const agentPreset = exec?.agent?.session?.header?.agentPreset ?? null
        if (isReqmanagerLedgerExempt(t, agentPreset, sessionCwdOf(exec?.agent?.session), exec?.agent?.session)) {
          log({ kind: 'dispatch-freeze-exempt', tool: exec?.name, sessionId: sid, target: t, agentPreset })
        } else {
          const w = dispatchWindow.checkWrite(sid, t)
          if (w.frozen) {
            log({ kind: 'dispatch-freeze-deny', tool: exec?.name, sessionId: sid, target: t, activeCount: w.activeCount })
            return { kind: 'deny', reason: dispatchFreezeDenyReason(t, w.activeCount) }
          }
        }
      }
    }
    // 派发窗口：写面「确定放行」时记入本会话验收面。记录失败不阻塞放行。
    const noteRelease = () => {
      try {
        if (isWriteToolName(exec?.name)) {
          const sid = exec?.agent?.session?.id ?? exec?.agent?.session?.sessionId ?? null
          const t = writeTargetOf(exec?.arguments)
          if (sid != null && t) dispatchWindow.noteWrite(sid, t)
        }
        // 写前必读：read 放行时记入本会话已读集合（判据与 session/event 的 tool/call 双源，任一到达即可）
        if (exec?.name === 'read') {
          const a = exec?.arguments ?? {}
          readBeforeWrite.noteRead(sidOfExec(), a.file_path ?? a.path ?? a.filePath, workdir)
        }
      } catch { /* 记录失败不阻塞放行 */ }
    }
    const mode = modeMachine?.getMode() ?? 'default'
    // 恢复面：killswitch 命中期 syncPlanRestrict 不注册也不撤销可见性 restrict；删除标记后
    // 第一次工具调用在此补齐——plan 模式下补注册，非 plan 模式下撤掉残留（命中期间切出
    // plan 时撤销被急停挡住的情形）。restrict 语义仍由同一模式状态决定。
    if (mode === 'plan') {
      if (planRestrictDisposer === null) syncPlanRestrict('plan', null)
    } else if (planRestrictDisposer !== null) {
      syncPlanRestrict(mode, null)
    }
    const workdir = sessionCwdOf(exec.agent?.session) ?? process.cwd()
    const sidOfExec = () => exec?.agent?.session?.id ?? exec?.agent?.session?.sessionId ?? null
    // —— 派单层背景指针核（更前置）：subagent 工单里「背景指针：<路径>」「必读：<路径>」路径不存在 → deny ——
    // 工单写了不存在的路径＝工单不合格（疏优于堵：文案给「改成存在的路径/先 read 核对」两步路）。
    // 派单放行时把清单暂存到父会话名下，子席 agent/created 时继承（见 read-before-write.mjs）。
    if (SUBAGENT_TOOL_RE.test(String(exec?.name ?? ''))) {
      const disc = disciplineFor(workdir)
      // S9：引号包裹的记号整段入清单；URL 不核存在；含空格的无引号记号先核整段再核首个词，核中的写法入清单。
      const paths = []
      const missing = []
      for (const span of extractPointerSpans(exec?.arguments?.prompt)) {
        if (isUrlPointer(span.raw)) { paths.push(span.raw); continue }
        if (!looksLikePath(span.raw, span.quoted)) continue
        // 裸文件名、无引号、含空格（「背景指针：bg a.md」）：只入清单，存在性核跳过——核不到不拒（子席由写前必读拦到 read 为止）
        if (isBareSpacedFilePointer(span)) { paths.push(span.raw); continue }
        const exists = (p) => { try { return fs.existsSync(resolvePointerPath(p, workdir)) } catch { return false } }
        const hit = disc.pointerExists ? pointerCandidates(span).find(exists) : pointerCandidates(span)[0]
        if (hit) paths.push(hit)
        else missing.push(pointerCandidates(span).at(-1))
      }
      if (missing.length) {
        log({ kind: 'pointer-missing-deny', sessionId: sidOfExec(), missing })
        return { kind: 'deny', reason: pointerMissingDenyReason(missing) }
      }
      if (paths.length) readBeforeWrite.noteDispatch(sidOfExec(), exec?.arguments?.prompt, workdir, paths)
    }
    // —— 写前必读守卫：先于规则引擎——清单态与规则表无关 ——
    // 判据=写面工具（含 shell）∧ 本会话必读清单非空 ∧ 清单里一条都没 read。无清单不拦。
    // 例外：pwsh/bash 的命令文本可判为只读查询（isReadOnlyShellCommand：git status/diff/log/show/grep、ls、cat、
    // Get-ChildItem、Get-Content 等，且无重定向/管道/链式执行）→ 不产生写入，放行（只读验收席不再被逼先读无关 README）。
    if (isRbwWriteToolName(exec?.name)) {
      const args = exec?.arguments ?? {}
      const readOnlyShell = isRbwShellToolName(exec?.name) && isReadOnlyShellCommand(args.command ?? args.script)
      if (readOnlyShell) {
        log({ kind: 'read-before-write-pass-readonly-shell', tool: exec?.name, sessionId: sidOfExec() })
      } else {
        const r = readBeforeWrite.checkWrite(sidOfExec())
        if (r.unread.length && r.read.length === 0 && disciplineFor(workdir).readBeforeWrite) {
          log({ kind: 'read-before-write-deny', tool: exec?.name, sessionId: sidOfExec(), unread: r.unread })
          return { kind: 'deny', reason: readBeforeWriteDenyReason(r.unread, r.read) }
        }
      }
    }
    // —— 文档写盘闸：先于规则引擎；判定抛错→放行+warn（永不阻塞） ——
    if (isDocWriteTool(exec?.name)) try {
      const dg = docGuardFor(workdir)
      if (dg.enabled !== false) {
        const d = judgeDocGuard({ name: exec?.name, args: exec?.arguments, cwd: workdir, session: exec?.agent?.session, docGuard: dg, grants: docGrants, warn })
        if (d?.kind === 'deny') {
          log({ kind: 'doc-guard-deny', rule: d.docGuard, tool: exec?.name, sessionId: sidOfExec(), hit: d.hit ?? null })
          return d
        }
      }
    } catch (err) {
      warn(`xx-style-permissions: 文档写盘闸判定抛错（${err?.message ?? err}）——放行（永不阻塞）`)
    }
    let engine
    try {
      engine = freshEngine(workdir)
    } catch (err) {
      // 配置读取失败：本包读不到 deny 规则——不替宿主做决定，交宿主管线（宿主策略 ask → 官方卡问用户；
      // never → 宿主自行处理）。此处在两种宿主策略下都返回 next()：ask 态由宿主问用户，never 态由宿主拒绝。
      warn(`xx-style-permissions: 配置解析失败（${err?.message ?? err}）——deny 规则面本轮不可判，交宿主管线`)
      return next()
    }

    const { decision, trace } = engine.judge({ name: exec.name, arguments: exec.arguments }, { mode, workdir })
    log({ kind: 'permission-judge', tool: exec.name, mode, decision: decision?.kind ?? 'allow', allowedBy: trace.allowedBy, steps: trace.steps })

    // ── 宿主审批策略对齐（引擎不再产 ask，本段为惰性保险）──
    // 若把「无规则命中」升格为 ask：那是 default 模式语义；DSH 宿主审批策略为 never 时
    // 「需审批=自动拒绝」，所有工具调用会被锁死（pwsh/send_message 全拒，所有会话瘫痪）。
    // 根因：modes.mjs 的模式机只认五模式，从不读宿主的 approval 策略——插件替宿主做了决定。
    // 修法：读宿主 approval 服务（算法同 dsh-user-approval lib/index.js:178
    //   effectivePolicy = overrideOf(session) ?? config.policy ?? 'ask'）。
    //   never → 插件不得把「没写规则」升格为 ask：显式 deny 照拦，其余交回宿主（next）。
    if (decision?.kind === 'ask' && hostPolicyOf(exec) === 'never') {
      log({ kind: 'policy-never-pass', tool: exec.name, steps: trace.steps, rule: decision.rule ? 'explicit-ask-rule' : 'default-ask' })
      noteRelease() // never 策略降级直通=实际会执行，记入验收面
      return next()
    }
    if (decision?.kind === 'ask') {
      // 审批面摘除：引擎已不产 ask；万一出现（未来回归），不弹 xx 卡——交宿主原生审批。
      warn(`xx-style-permissions: 引擎产出 ask 决策（审批面摘除后不应出现），已交宿主管线：${decision.reason}`)
      return next()
    }
    if (decision) return decision // deny：拒绝路径不调 next
    noteRelease()                 // 放行路径：写面记入验收面
    noteEscalation(exec, workdir) // 显式升级请求：记下 callId→命令，供 approval/request 应答者核白名单
    return next()                 // 放行路径：恰好一次 next()
  }

  /**
   * 宿主审批策略（'ask' | 'never'）；读不到服务时返回 undefined（不猜，维持原判定）。
   * 算法与宿主 effectivePolicy 一致：session 覆盖 > 服务配置默认 > 'ask'。
   * 不 inject 声明 approval（可选依赖：缺席时 M3 仍按原语义工作）。
   */
  function hostPolicyOf(exec) {
    try {
      const approval = ctx.get?.('approval')
      if (!approval) return undefined
      const session = exec?.agent?.session
      if (session && typeof approval.overrideOf === 'function') {
        const o = approval.overrideOf(session)
        if (o === 'ask' || o === 'never') return o
      }
      const d = approval.config?.policy
      return d === 'ask' || d === 'never' ? d : 'ask'
    } catch {
      return undefined
    }
  }

  // ══════════ 默认档自动许可（autoApprove）：应答者 + 两步法提示 ══════════
  /** 策略：settings.autoApprove > config.autoApprove > 缺省（DEFAULT_AUTO_APPROVE.enabled=false，默认关闭）。 */
  function autoApproveFor(workdir) {
    let settingsVal
    try { settingsVal = loadConfig(workdir)?.settings?.autoApprove } catch { settingsVal = undefined }
    return autoApprovePolicyOf(config.autoApprove, settingsVal)
  }
  /** 宿主沙箱档位（sandboxPolicy.resolve(session).mode）；服务缺席/抛错返回 undefined（=不自动许可，fail-closed）。 */
  function sandboxModeOf(session) {
    try {
      const sp = ctx.get?.('sandboxPolicy')
      if (!sp || typeof sp.resolve !== 'function') return undefined
      const m = sp.resolve(session ? { session } : {})?.mode
      return m === 'read-only' || m === 'workspace-write' || m === 'danger-full-access' ? m : undefined
    } catch { return undefined }
  }
  /** 宿主审批策略（'ask' | 'never'）：session 覆盖 > 服务配置默认 > 'ask'。 */
  function approvalPolicyOf(session) {
    try {
      const approval = ctx.get?.('approval')
      if (!approval) return undefined
      if (session && typeof approval.overrideOf === 'function') {
        const o = approval.overrideOf(session)
        if (o === 'ask' || o === 'never') return o
      }
      const d = approval.config?.policy
      return d === 'ask' || d === 'never' ? d : undefined
    } catch { return undefined }
  }
  // callId → 本次升级请求的上下文（pre-execute 时记；审批应答时按 callId 取回命令文本）
  const pendingEscalations = new Map()
  const ESCALATION_MAX = 500
  /**
   * 本次调用的有效工作目录：args.workdir 按会话 cwd 解析后必须仍在会话工作区内（含 .. 逃逸/绝对路径指向区外均拒）。
   * 返回 null = 不在会话工作区内 → 自动许可不提示、不记录、不认领（args.workdir 是模型可控参数，不能当判定根）。
   */
  function effectiveWorkdirInsideSession(session, argsWorkdir) {
    const cwd = sessionCwdOf(session)
    if (typeof cwd !== 'string' || cwd === '') return null
    const eff = path.resolve(cwd, typeof argsWorkdir === 'string' && argsWorkdir !== '' ? argsWorkdir : '.')
    const rel = path.relative(path.resolve(cwd), eff)
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return null
    return eff
  }
  function noteEscalation(exec, workdir) {
    try {
      if (exec?.name !== 'pwsh') return
      const a = exec?.arguments ?? {}
      if (a.sandbox_permissions !== 'danger-full-access') return
      if (typeof a.justification !== 'string' || a.justification.trim() === '') return
      if (typeof a.command !== 'string' || a.command.trim() === '') return
      const callId = exec?.callId
      if (callId === undefined || callId === null) return
      const session = exec?.agent?.session
      const effWorkdir = effectiveWorkdirInsideSession(session, a.workdir)
      if (effWorkdir === null) { log({ kind: 'auto-approve-skip', reason: 'workdir-outside-session', tool: exec.name, callId: String(callId) }); return }
      if (pendingEscalations.size >= ESCALATION_MAX) pendingEscalations.delete(pendingEscalations.keys().next().value)
      pendingEscalations.set(String(callId), {
        tool: exec.name, command: a.command, workdir: effWorkdir, mode: sandboxModeOf(session),
        sessionId: session?.id ?? session?.sessionId ?? null, justification: a.justification.trim(),
      })
    } catch { /* 记录失败=不自动许可（审批应答时查不到即 next） */ }
  }

  /**
   * 宿主审批 waterfall `approval/request` 的应答者（prepend：排在最外层，先于 Web 审批卡转发/回退）。
   * 只认「pwsh 的 sandbox 升级请求 + 默认档 workspace-write + 审批策略 ask + 命中白名单」；其余一律 next()。
   * 返回 'allowed-once' 即宿主的一次性授权（只对这一次调用生效）；审计写失败也 next()（fail-closed）。
   */
  async function onApprovalRequest(req, next) {
    let rec = null
    let callKey = null
    try {
      if (!enabled()) return next()
      if (!req || typeof req !== 'object') return next()
      if (req.toolName !== 'pwsh') return next()
      // 只认 pwsh 本机升级形态（escalation.ts:249-258）；带 ` on <host>` 的远程请求不认领
      if (typeof req.reason !== 'string' || !/^escalate sandbox to danger-full-access: /.test(req.reason)) return next()
      callKey = req.callId !== undefined && req.callId !== null ? String(req.callId) : null
      rec = callKey !== null ? pendingEscalations.get(callKey) : undefined
      if (!rec) return next()
      const session = req.agent?.session
      // 请求必须来自记录时的同一会话
      const reqSessionId = session?.id ?? session?.sessionId ?? null
      if (rec.sessionId === null || reqSessionId === null || String(reqSessionId) !== String(rec.sessionId)) {
        log({ kind: 'auto-approve-skip', reason: 'session-mismatch', callId: callKey })
        return next()
      }
      const policy = autoApproveFor(rec.workdir)
      if (!policy.enabled) { log({ kind: 'auto-approve-skip', reason: 'disabled', callId: callKey }); return next() }
      // 只读档/完全权限档/档位变动中一律不自动许可
      const liveMode = sandboxModeOf(session)
      if (rec.mode !== 'workspace-write' || liveMode !== 'workspace-write') { log({ kind: 'auto-approve-skip', reason: 'mode', mode: rec.mode, liveMode, callId: callKey }); return next() }
      if (approvalPolicyOf(session) !== 'ask') { log({ kind: 'auto-approve-skip', reason: 'policy', callId: callKey }); return next() }
      const c = classifyPwshForAutoApprove({ command: rec.command, workdir: rec.workdir, policy })
      if (!c.allow) { log({ kind: 'auto-approve-skip', reason: c.reason, callId: callKey }); return next() }
      const row = {
        ts: new Date().toISOString(), kind: 'xx-style-auto-approve', decision: 'allowed-once',
        tool: rec.tool, category: c.category, rule: c.reason,
        standingMode: rec.mode, escalatedTo: 'danger-full-access', approvalPolicy: 'ask',
        sessionId: rec.sessionId ?? session?.id ?? null, callId: callKey, workdir: rec.workdir,
        justification: rec.justification, command: rec.command.length > 600 ? `${rec.command.slice(0, 600)}…` : rec.command,
      }
      try {
        appendAutoApproveAudit(policy.auditFile, row)
      } catch (err) {
        warn(`xx-style-permissions: 自动许可审计写入失败（${err?.message ?? err}）——不自动许可，交宿主原生审批`)
        log({ kind: 'auto-approve-skip', reason: 'audit-write-failed', callId: callKey })
        return next()
      }
      log({ kind: 'auto-approve-allow', category: c.category, rule: c.reason, callId: callKey, sessionId: row.sessionId })
      return 'allowed-once'
    } catch (err) {
      warn(`xx-style-permissions: 自动许可判定抛错（${err?.message ?? err}）——交宿主原生审批`)
      try { return next() } catch { return 'unavailable' }
    } finally {
      if (callKey !== null) pendingEscalations.delete(callKey)
    }
  }

  /**
   * tools/post-execute：默认档下命中白名单的命令被沙箱挡住时，追加一条「两步法」提示（additionalContexts），
   * 告诉模型原样重试一次并带 sandbox_permissions + justification——那次升级请求会被上面的应答者自动许可。
   * 只 enrich，不改变裁决；不命中/非默认档/已有 additionalContexts 冲突时原样返回 downstream。
   */
  async function onPostExecute(exec, result, next) {
    const downstream = await next()
    try {
      if (!enabled()) return downstream
      if (!downstream || downstream.kind !== 'accept') return downstream
      if (exec?.name !== 'pwsh') return downstream
      const args = exec?.arguments ?? {}
      if (args.sandbox_permissions !== undefined || typeof args.command !== 'string') return downstream
      const session = exec?.agent?.session
      if (sandboxModeOf(session) !== 'workspace-write') return downstream
      const workdir = effectiveWorkdirInsideSession(session, args.workdir)
      if (workdir === null) return downstream // args.workdir 指向会话工作区外：不提示
      const policy = autoApproveFor(workdir)
      const hint = detectAutoApproveHint({ command: args.command, workdir, policy, standingMode: 'workspace-write', text: resultTextOf(result) })
      if (!hint) return downstream
      const msg = {
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text: hint.text }],
        source: { kind: 'xx-style-auto-approve', form: 'notice', summary: `沙箱拒绝重试提示：${hint.blocker}` },
      }
      log({ kind: 'auto-approve-hint', blocker: hint.blocker, category: hint.category, callId: exec?.callId ?? null })
      return { ...downstream, additionalContexts: [...(Array.isArray(downstream.additionalContexts) ? downstream.additionalContexts : []), msg] }
    } catch (err) {
      warn(`xx-style-permissions: 自动许可重试提示判定抛错（${err?.message ?? err}）——忽略提示，原样返回结果`)
      return downstream
    }
  }

  // —— 初始化（默认模式读取 + plan restrict 同步）——
  try {
    const bootWorkdir = config.workdir ?? process.cwd()
    const bootCfg = loadConfig(bootWorkdir)
    initModeMachine(bootCfg.settings)
    if (modeMachine?.getMode() === 'plan') {
      syncPlanRestrict('plan', bootCfg.settings)
    }
  } catch (err) {
    warn(`xx-style-permissions: 初始模式读取失败（${err?.message ?? err}）——模式状态机以 default 启动`)
    modeMachine = modeMachine ?? createModeMachine({ knownTools: resolveKnownTools, sideEffectOf })
  }

  // —— 事件注册（tryOn 形态）——
  const tryOn = (event, listener, prepend) => {
    if (typeof ctx.on !== 'function') {
      warn(`xx-style-permissions: ctx.on 不可用，事件 ${event} 未注册`)
      return
    }
    try {
      const off = prepend ? ctx.on(event, listener, true) : ctx.on(event, listener)
      if (typeof off === 'function') disposers.push(off)
    } catch (err) {
      warn(`xx-style-permissions: 注册 ${event} 失败：${err?.message ?? err}`)
    }
  }
  if (!enabled()) {
    warn('xx-style-permissions: killswitch 命中（hooksKillswitch.isDisabled=true）——判定面按急停直通：监听器照常注册（不撤销），删除标记后同会话下一次工具调用即恢复判定；命中期不注册 plan 可见性 restrict，删除标记后首次调用补注册（均无需重载插件）')
  }
  tryOn('tools/pre-execute', onPreExecute)
  // —— 自动许可：宿主审批 waterfall 应答者（prepend，最先拿到请求）+ 被拒后两步法提示 ——
  tryOn('approval/request', onApprovalRequest, true)
  tryOn('tools/post-execute', onPostExecute)
  // —— 派发窗口事件订阅：窗口开=agent/created（带 parentSession 的子席注册）；
  // 窗口关=agent/disposed + subagent/end 双订阅（单一事件不可靠）；
  // 兜底=session/disposed 整键清理。泄漏面（事件全丢）由 deny 文案给出 interrupt_agent 解法。——
  tryOn('agent/created', (payload) => { try { dispatchWindow.onAgentCreated(payload); readBeforeWrite.onAgentCreated(payload?.agent ?? payload) } catch (err) { warn(`xx-style-permissions: dispatch-window agent/created 处理失败（${err?.message ?? err}）`) } })
  tryOn('agent/disposed', (payload) => { try { dispatchWindow.onAgentDisposed(payload) } catch (err) { warn(`xx-style-permissions: dispatch-window agent/disposed 处理失败（${err?.message ?? err}）`) } })
  tryOn('subagent/end', (payload) => { try { dispatchWindow.onSubagentEnd(payload) } catch (err) { warn(`xx-style-permissions: dispatch-window subagent/end 处理失败（${err?.message ?? err}）`) } })
  // —— 回合边界释放（中断泄漏修复）：主会话 interrupt_agent 中止子席时，宿主不发 agent/disposed、
  // 也不发 subagent/end（见 dispatch-window.mjs onSessionEvent 头注），计数永不回落 → 本会话写过的文件此后永远被 deny。
  // 子会话日志事件 turn/end 是被中止子席唯一可靠会发出的边界，据此释放；续聊 turn/start 重新计入。
  // 回调签名 (session, event)；监听器吞错：不影响广播后续监听者。 ——
  tryOn('session/event', (session, event) => {
    try { dispatchWindow.onSessionEvent(session, event) } catch (err) { warn(`xx-style-permissions: dispatch-window session/event 处理失败（${err?.message ?? err}）`) }
    // 写前必读：user/message 里的「背景指针/必读」行入清单；tool/call read 记已读
    try { readBeforeWrite.onSessionEvent(session, event) } catch (err) { warn(`xx-style-permissions: read-before-write session/event 处理失败（${err?.message ?? err}）`) }
    // 文档写盘闸：user/message 里的 `doc-write-grant: <路径>` 记入本会话授权
    try { if (event?.type === 'user/message') docGrants.noteUserMessage(session?.id ?? session?.header?.id, event?.data?.content ?? event?.data?.message?.content, { session, data: event?.data }) } catch { /* 记录失败不阻塞 */ }
  })
  // session/disposed：派发窗口兜底清理 + 写前必读清单清理。
  tryOn('session/disposed', (session) => {
    try { dispatchWindow.onSessionDisposed(session) } catch (err) { warn(`xx-style-permissions: session/disposed 清理失败（${err?.message ?? err}）`) }
    try { readBeforeWrite.onSessionDisposed(session) } catch { /* 幂等 */ }
    try { docGrants.clear(session?.id ?? session?.header?.id) } catch { /* 幂等 */ }
  })

  // —— 服务面登记 ——
  ctx.provide?.('xx-style.permissions', {
    /** 单次判定（decision=PreToolDecision|null；mode 缺省=状态机当前值） */
    judge(call, st = {}) {
      const workdir = st.workdir ?? process.cwd()
      const engine = freshEngine(workdir)
      return engine.judge(call, { mode: st.mode ?? modeMachine?.getMode() ?? 'default', workdir })
    },
    /** 收紧交集原语（M9 迁移接口；README 契约节） */
    tightenTools,
    /** 模式状态机（M6 PlanMode 消费：setMode('plan')/setMode('default')） */
    mode: {
      getMode: () => modeMachine?.getMode() ?? 'default',
      setMode: (mode) => {
        if (!modeMachine) modeMachine = createModeMachine({ knownTools: resolveKnownTools, sideEffectOf })
        const r = modeMachine.setMode(mode)
        if (r.ok) {
          syncPlanRestrict(mode, null)
          log({ kind: 'permission-mode-change', mode })
        }
        return r
      },
      reset: () => {
        modeMachine?.reset()
        syncPlanRestrict(modeMachine?.getMode() ?? 'default', null)
      },
    },
    /** plan 只读 restrict 产物（三级降级；M6/总装消费） */
    planRestriction: () => {
      const machine = modeMachine ?? createModeMachine({ knownTools: resolveKnownTools, sideEffectOf })
      return machine.planRestriction()
    },
    /** 规则引擎重编译（纯函数出口；测试与总装复用） */
    compileFresh: (workdir) => freshEngine(workdir),
    /** 派发窗口观察面（测试/总装）：{ activeParents, touchedFiles } */
    dispatchWindowSnapshot: () => dispatchWindow.snapshot(),
    /** 写前必读观察面（closure-notice 收尾核 / 测试）：{ required, read, unread } | null（无清单） */
    readBeforeWriteAudit: (sessionId) => readBeforeWrite.audit(sessionId),
    readBeforeWriteSnapshot: () => readBeforeWrite.snapshot(),
    /** 文档写盘闸观察面（测试/总装）：{ grants:[[sessionId,[路径]]] } */
    docGuardSnapshot: () => docGrants.snapshot(),
    docGuardJudge: (call, st = {}) => judgeDocGuard({ name: call?.name, args: call?.arguments, cwd: st.workdir ?? process.cwd(), session: st.session, docGuard: docGuardFor(st.workdir), grants: docGrants, warn: config.warn }),
    /** 自动许可观察面（测试/诊断）：当前生效策略（不暴露内部状态） */
    autoApprovePolicy: (workdir) => autoApproveFor(workdir ?? config.workdir ?? process.cwd()),
  })

  return () => {
    for (const off of disposers) {
      try { off() } catch { /* 幂等 */ }
    }
    if (planRestrictDisposer) {
      try { planRestrictDisposer() } catch { /* 幂等 */ }
    }
    try { ctx.unprovide?.('xx-style.permissions') } catch { /* 幂等 */ }
  }
}

// 纯函数出口：测试与外部直调用
export { compileEngine } from './engine.mjs'
export { tightenTools } from './tighten.mjs'
export { createModeMachine, EXTERNAL_PERMISSION_MODES } from './modes.mjs'
export { judgeDocGuard, permanentDocList, makeWordDetector, patchTargetPaths, childKindOf, normalizeTargetPath, isTrustedGrantSender } from './doc-guard.mjs'
