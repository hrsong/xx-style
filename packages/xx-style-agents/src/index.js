// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-agents/src/index.js — M9 agent 类型对齐 cordis 插件入口
 *
 * 导出契约：
 *   name   = 'xx-style-agents'
 *   inject = ['tools', 'agentPresets']
 *                                   // 宿主核心服务=必需依赖，声明式注入：
 *                                   // 真 cordis 下未 inject 直取 ctx.tools / ctx.agentPresets 即抛
 *                                   // `cannot get property "X" without inject`（cordis/lib/index.js:1254-1277），
 *                                   // 可选链 ?. 挡不住（抛在属性读取本身）；声明后 cordis 等两服务就绪才跑
 *                                   // apply（:392-394/:600-609）。服务名出处：'tools' dsh-mcp-client
 *                                   // lib/types/index.js:28；'agentPresets' dsh-agent-preset lib/index.js:10、
 *                                   // dsh-agent-preset-registry lib/types/index.js:79。
 *                                   // 代码内缺场 guard/告警分支保留：只在非 cordis 的测试桩 ctx 上走到。
 *                                   // M1 xx-style.settings 仍为软依赖（ctx.get 探测，不进 inject）
 *   apply(ctx, config) → Promise<disposer>   // apply 为异步：首轮登记 await
 *                                   // 落定后才算激活完成（封死「激活完但登记未落定」
 *                                   // 的窗口；cordis 支持 async apply，
 *                                   // 参照 dsh-tool-subagent index.d.ts:59）
 *   apply 后提供 ctx 上的 'xx-style.agents' 服务：
 *     refresh(opts?) → Promise<{ presets, metas, failed, skipped, broken, restored }>
 *                       差量登记（同 id 内容签名不变=不动；变更/新增=先撤后登）；
 *                       broken=registry.list() 报出的激活失败行（register 不抛≠可用）
 *     compile(opts?) → compileAgents 纯函数出口（不动注册）
 *     state       → { registeredIds, warnings, lastError, disposers, lastRefresh,
 *                     revoked, lastRoster, lastAllowlistSync }
 *                     revoked=true 表示上次 refresh 被 killswitch 撤销、尚未恢复；
 *                     恢复触发点=session/created 或 agent/created（仅 revoked 时动，平时不扫盘）
 *     syncAllowlist() → Promise<{ skipped, tools }>：各 preset 的 agent_preset 枚举 ∩ roster
 *
 * 可观测输出（fail 不静默）：各阶段经 console.warn('[xx-style-agents] …')
 * 落宿主 stderr——扫描组/解析数/编译清单/逐个登记/失败原因全行打。
 *
 * config 可选字段（全部可缺省；测试隔离用）：
 *   workdir          项目根（给定时经 M1 loadConfig 取 compatConfigDir/compatProfile 缺省）
 *   compatConfigDir  用户级根覆盖（单根形态；给了即只扫它）
 *   compatProfile    配置档对象（缺省链：config → M1 getCompatProfile()/loadConfig().compatProfile →
 *                    本地 resolveCompatProfile()：显式入参 > env XX_STYLE_COMPAT_DIR > 探测缺省；src/home.mjs，M1 缺场也工作）
 *                    选中后只认这一个：user 层 <globalRoot>/agents，项目层 <dir>/<dirName>/agents
 *   managedDir       平台 managed 兼容配置目录/agents（缺省不扫，测试可注入）
 *   homedir          project 链上行终点（缺省 resolveUserHome()=os.homedir()；home 层不入链）
 *   parentTools      string[] 父级 DSH 工具静态清单（静态先行）
 *   knownTools       string[] DSH 全局工具宇宙（缺省在 ctx.tools 在场时运行时枚举）
 *   modelMap         { [sourceModel]: { provider, model, reasoningEffort? } }
 *   rowModuleBase    preset 行模块说明符前缀（缺省=按本包自身 src/child/prompt.js 的 file: URL；
 *                    显式给定时按 '<base>/<subpath>'，见 compile.js 的 rowModuleName）
 *   strictShell      只读席是否连 shell 一起 deny（缺省 false：只读席保留 shell）
 *   builtinAgents   true 时启用内置 agent 层（load.js BUILTIN_AGENTS，缺省关）
 *   autoRegister     boolean（缺省 true；agentPresets 在场时注册编译产物）
 *
 * 不做：自动记忆启发式、兼容配置的 agentMemory 机制、
 * hooks（M2）/skills/commands（M5）/mcpServers（M7）字段消费（unconsumed 登记）。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveCompatProfile, migrateLegacyConfigKeys } from './home.mjs'
import {
  buildScanGroups,
  loadAgentsFromGroups,
} from './load.js'
import { compileAgents } from './compile.js'
import { createEnabledGate } from './killswitch.mjs'

export const name = 'xx-style-agents'
export const inject = ['tools', 'agentPresets']

/** 可观测输出面：宿主 stderr 形态 */
function log(msg) {
  console.warn(`[xx-style-agents] ${msg}`)
}

/** 宿主默认 preset 的声明模块名（dsh-web-app presets/standard.patch.yml:6） */
const PRESET_ROW_MODULE = '@deepseek-ai/dsh-agent-preset'

/**
 * 从 loader 根树读宿主**系统** standard preset 的基础插件行（深拷贝，!!js 表达式按 {__jsExpr} 原样带过，
 * 挂载时由 loader 求值）。取不到返回 null（调用方如实记，不猜工具行）。
 *
 * 始终只读 standard 行，不用 agentPresets.defaultId 优先。
 * 原因：defaultId 可指向第三方/插件注册的 preset（expert-team / xx/dispatcher），
 * 其 loader 行带的工具体（如 @yangdcm/dsh-expert-team 的 12 个角色工具）会混进 xx 编译的 preset，
 * 违反「不能跟任何其他插件耦合，只对接系统本身」。
 */
export function readBaseRows(ctx, logFn = log) {
  try {
    // loader 经 ctx.get 取（不进 inject：软依赖，非 cordis 桩/旧宿主无 loader 时如实降级）
    const loader = ctx.get?.('loader') ?? null
    const entries = typeof loader?.entries === 'function' ? [...loader.entries()] : []
    const rowOf = (id) => entries.find((e) => e?.options?.name === PRESET_ROW_MODULE && e?.options?.config?.id === id && Array.isArray(e.options.config.plugins))
    const hit = rowOf('standard')
    if (!hit) {
      logFn(`baseRows-lookup: loader 里未找到 ${PRESET_ROW_MODULE} 行（config.id=standard）；loader 条目模块: [${entries.map((e) => `${e?.options?.id}:${e?.options?.name}${e?.options?.config?.id ? '@' + e.options.config.id : ''}`).join(', ')}]`)
      return null
    }
    const clone = (v) => Array.isArray(v) ? v.map(clone) : (v && typeof v === 'object') ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, clone(x)])) : v
    const rows = clone(hit.options.config.plugins)
    return { rows, presetId: 'standard' }
  } catch (e) {
    logFn(`baseRows-read-failed: ${e?.message ?? e}`)
    return null
  }
}

/**
 * 把各 preset 作用域里 subagent 类工具的
 * `agent_preset` 枚举与 roster 求交。编译期由 compile.js injectAllowedAgentPresets 写入的名单是
 * 「同批全部包外身份」，运行期名单里可能有 roster 里不在位的 id（ghost）——这里把它们从 enum 去掉。
 *
 * 修改对象是「已注册的工具定义」而不是工具实例的 config：
 *   · tool-subagent 实例活在 preset 作用域里（dsh-agent-preset-registry lib/types/index.js:138
 *     → mount.js:183-198），且它的 config 是 schemastery 校验后的新对象，不是 yml 行那个对象——
 *     从根 ctx 改不到。
 *   · 模型看到的 enum 与参数校验用的 enum 是同一个活对象：dsh-tools lib/index.js:320-322
 *     defineTool 编译一次 parameters，校验闭包 (args) => validateJsonSchemaValue(parameters, args)
 *     每次现读；请求投影 projectToolSchema/schemas（:366-376, :589-591）每次现拷。原地改这个数组
 *     两处同时生效，宿主不需要也不存在「schema 刷新」口（tools/change 全运行时只有 emit 无监听）。
 * 走的全是宿主公开读口：registry.compositionInventory()（index.d.ts:143）、registry.acquireScope(id)
 * （index.d.ts:137；宿主自用参照 dsh-api-session-controller lib/types/skill-catalog.js:160）、
 * ctx.tools.definitions(scope)（dsh-tools lib/index.js:579）。
 *
 * 写回规则：
 *   · 名单里有、roster（broken 为假）里没有的 id → 从 enum 去掉，log 一行；不抛不阻断。
 *   · roster 一个在位 preset 都没有 → 不改，log 警告（否则 agent_preset 会变空枚举）。
 *   · 某个工具的名单全部未登记（交集为空）→ 该工具不改，log 警告（enum 须非空，Config .min(1)）。
 *   · 宿主缺上述任一公开口（测试桩/旧宿主）→ 跳过并 log 一行。
 * 残留边界：tool-subagent 在 subagent/provider-removed→added 时会从未过滤的 config 重建定义
 * （dsh-tool-subagent lib/index.js:492-499），被去掉的 id 会回到 enum，直到下一次本同步
 * （非 apply 轮的 refresh 与急停恢复都会再同步；tests/allowlist-sync.test.mjs 锁住「第二次会再滤」）。
 * 正解在宿主（enum 改 getter，或注册表提供 update 口）；本函数是宿主不动时的过渡方案。
 *
 * @param ctx - 插件根 ctx（取 ctx.tools）。
 * @param registry - agentPresets 服务。
 * @param logFn - 日志出口。
 * @returns `{ skipped, tools: [{ preset, tool, before, dropped, applied? }] }`。
 */
/**
 * 把某个工具定义里的 `agent_preset` 属性在 schema 里前置到 `prompt` 之前并把描述改成「必须传」；
 * required=true 时还把它加进 `parameters.required`。只原地改 def.parameters 这一个活对象（属性对象不换，
 * 枚举同步仍认同一个 prop）；校验闭包与请求投影每次现读 parameters，与枚举过滤同理。
 * @returns { moved: boolean, requiredAdded: boolean }
 */
export function promoteAgentPreset(def, { required = false } = {}) {
  const params = def?.parameters
  const props = params?.properties
  const prop = props?.agent_preset
  if (!params || !props || !prop) return { moved: false, requiredAdded: false }
  const entries = Object.entries(props).filter(([k]) => k !== 'agent_preset')
  const at = entries.findIndex(([k]) => k === 'prompt')
  entries.splice(at < 0 ? entries.length : at, 0, ['agent_preset', prop])
  params.properties = Object.fromEntries(entries)
  prop.description = '调度席必传；专用活按对照表选；杂活不派席自己做，不派 xx/dispatcher'
  let requiredAdded = false
  if (required) {
    if (!Array.isArray(params.required)) params.required = []
    if (!params.required.includes('agent_preset')) { params.required.push('agent_preset'); requiredAdded = true }
    // 工单必带字段「仓库口径」：值取自本会话系统提示【派发卫生】段的仓库口径行
    const promptProp = props.prompt
    if (promptProp && typeof promptProp === 'object') {
      promptProp.description = String(promptProp.description ?? '').trimEnd()
        + (promptProp.description ? '。' : '') + '工单开头写明仓库口径一行：「仓库口径：产品仓库 <路径>」或「开发仓库 <路径>」（取自本会话系统提示【派发卫生】段的仓库口径行；跨仓库的工单两行都写）'
      // 背景指针核（派单层）：教在前、闸在后——权限闸对「背景指针/必读」行里的路径做存在性检查，不存在即拒派
      promptProp.description += '。工单里的「背景指针：<路径>」「必读：<路径>」路径须真实存在（派前先 read 或列目录核过）；写了不存在的路径＝工单不合格，这次派单会被拒绝'
    }
  }
  return { moved: true, requiredAdded }
}

export async function syncAllowedAgentPresets(ctx, registry, logFn = log) {
  const res = { skipped: null, tools: [] }
  const tools = ctx?.tools
  if (typeof registry?.list !== 'function' || typeof registry.compositionInventory !== 'function'
    || typeof registry.acquireScope !== 'function' || typeof tools?.definitions !== 'function') {
    logFn('allowedAgentPresets 同步：宿主缺公开口（agentPresets.list/compositionInventory/acquireScope 或 ctx.tools.definitions），跳过')
    res.skipped = 'unavailable'
    return res
  }
  let roster
  try { roster = await registry.list() } catch (e) {
    logFn(`allowedAgentPresets 同步：roster 读取失败: ${e?.message ?? e}`)
    res.skipped = 'roster-failed'
    return res
  }
  const present = new Set((Array.isArray(roster) ? roster : []).filter((r) => !r?.broken && typeof r?.id === 'string').map((r) => r.id))
  if (present.size === 0) {
    logFn('allowedAgentPresets 警告：roster 无在位 preset，保留原名单（不改 schema）')
    res.skipped = 'roster-empty'
    return res
  }
  let inventory
  try { inventory = await registry.compositionInventory() } catch (e) {
    logFn(`allowedAgentPresets 同步：compositionInventory 读取失败: ${e?.message ?? e}`)
    res.skipped = 'inventory-failed'
    return res
  }
  for (const comp of Array.isArray(inventory) ? inventory : []) {
    if (comp?.broken || typeof comp?.id !== 'string') continue
    let lease
    try { lease = await registry.acquireScope(comp.id) } catch (e) {
      logFn(`allowedAgentPresets 同步：acquireScope(${comp.id}) 失败: ${e?.message ?? e}`)
      continue
    }
    try {
      for (const def of tools.definitions(lease.key)) {
        const prop = def?.parameters?.properties?.agent_preset
        if (!Array.isArray(prop?.enum)) continue
        const before = [...prop.enum]
        // 调度席作用域的 subagent 工具——agent_preset 前置到 prompt 前 + 描述改「必须传」 + 进 required
        if (comp.id === 'xx/dispatcher' && def.name === 'subagent') promoteAgentPreset(def, { required: true })
        const dropped = before.filter((id) => !present.has(id))
        const rec = { preset: comp.id, tool: def.name, before: before.length, dropped }
        res.tools.push(rec)
        if (dropped.length === 0) {
          logFn(`allowedAgentPresets 对账：${comp.id}/${def.name} 名单 ${before.length} 项与 roster 一致`)
          continue
        }
        if (before.length - dropped.length === 0) {
          rec.kept = true
          logFn(`allowedAgentPresets 警告：${comp.id}/${def.name} 名单 ${before.length} 项全部未登记，交集为空，保留原名单（不改 schema）`)
          continue
        }
        prop.enum.splice(0, prop.enum.length, ...before.filter((id) => present.has(id)))
        rec.applied = true
        logFn(`allowedAgentPresets 过滤：${comp.id}/${def.name} 去掉 ${dropped.length} 个未登记 id [${dropped.join(', ')}]`)
      }
    } finally {
      try { await lease[Symbol.asyncDispose]?.() } catch { /* 幂等 */ }
    }
  }
  if (res.tools.length === 0) logFn('allowedAgentPresets 同步：各 preset 作用域内未找到带 agent_preset 枚举的工具定义，跳过')
  return res
}

export async function apply(ctx, config = {}) {
  config = migrateLegacyConfigKeys(config, name) // 旧键 claudeConfigDir 过渡期仍生效
  const state = {
    registeredIds: [],
    warnings: [],
    lastError: null,
    disposers: [],
    lastRefresh: null,
    lastAllowlistSync: null,
  }

  // 族级急停闸 killswitch：服务闸消费点。
  // apply/refresh 两个「register 前」入口首行消费；命中即撤销已登记 preset 且不注册新 preset。
  const enabled = createEnabledGate(ctx, name, log)

  const resolveInputs = () => {
    const inputs = { ...config }
    // 软依赖 M1：服务在场才消费（inject 落地前 ctx.get 可能因 fiber 竞态取不到——
    // 每级回退都打日志说明来源，不静默走「无目录」分支）
    let settingsSvc = null
    try { settingsSvc = ctx.get?.('xx-style.settings') ?? null } catch { settingsSvc = null }
    if (settingsSvc) {
      // 配置档不依赖 workdir，优先级高于本地兜底
      if (inputs.compatConfigDir === undefined && inputs.compatProfile === undefined) {
        try {
          // 档由 M1 单点解析：M1 给 getCompatProfile（完整档）；只有单根函数时回退兼容配置档 + 该根
          if (typeof settingsSvc.getCompatProfile === 'function') {
            inputs.compatProfile = settingsSvc.getCompatProfile()
            log(`compatProfile ← M1 getCompatProfile: ${inputs.compatProfile.compatDir}`)
          } else {
            const root = settingsSvc.resolveCompatConfigDir?.()
            if (root) {
              inputs.compatConfigDir = root
              inputs.compatProfile = resolveCompatProfile({ compatDir: '.claude' })
              log(`compatConfigDir ← M1 resolveCompatConfigDir（旧版 M1，按兼容配置档）: ${root}`)
            }
          }
        } catch (e) {
          log(`m1-resolveCompatConfigDir-failed: ${e.message}`)
        }
      }
      if (inputs.workdir && inputs.compatConfigDir === undefined && inputs.compatProfile === undefined) {
        try {
          const cfg = settingsSvc.loadConfig(inputs.workdir)
          if (cfg.compatProfile) {
            inputs.compatProfile = cfg.compatProfile
            log(`compatProfile ← M1 loadConfig(${inputs.workdir}): ${cfg.compatProfile.compatDir}`)
          } else if (cfg.compatConfigDir) {
            inputs.compatConfigDir = cfg.compatConfigDir
            log(`compatConfigDir ← M1 loadConfig(${inputs.workdir}): ${cfg.compatConfigDir}`)
          }
        } catch (e) {
          log(`m1-consume-failed: ${e.message}`)
          state.warnings.push(`m1-consume-failed: ${e.message}`)
        }
      }
    } else {
      log('m1-absent: ctx.get(xx-style.settings) 未取到服务（软依赖竞态或未挂 M1），走本地配置档解析兜底')
    }
    if (inputs.compatConfigDir === undefined) {
      inputs.compatProfile = resolveCompatProfile()
      log(`compatProfile ← 本地兜底（与 M1 src/home.mjs 同一份代码）: ${inputs.compatProfile.compatDir}（${inputs.compatProfile.source}）${inputs.compatProfile.error ? ' ' + inputs.compatProfile.error : ''}`)
    }
    if (inputs.knownTools === undefined && ctx.tools?.definitions) {
      try {
        inputs.knownTools = ctx.tools.definitions().map(d => d.name)
        // 可观测：全局视图枚举结果逐行打出（取证点——
        // 只见「交空」不见枚举了什么，无法区分「工具不在场」与「工具注册在 preset scope」）
        log(`knownTools ← ctx.tools.definitions()（全局视图，${inputs.knownTools.length} 个）: [${inputs.knownTools.join(', ')}]`)
      } catch (e) {
        log(`knownTools-enumerate-failed: ${e.message}`)
        state.warnings.push(`knownTools-enumerate-failed: ${e.message}`)
      }
    }
    // 取宿主默认 preset 的基础插件行（工具裁剪改在「行」层做，见 compile.js「工具裁剪」节）。
    // 来源固定为 loader 根树里 name='@deepseek-ai/dsh-agent-preset' 且 config.id='standard'
    // 的那一行的 config.plugins（系统 standard，不用 defaultId；见 readBaseRows）。config.baseRows 可显式注入（测试隔离）。
    if (inputs.baseRows === undefined) {
      const base = readBaseRows(ctx, log)
      inputs.baseRows = base ? base.rows : null
      inputs.basePresetId = base ? base.presetId : null
      log(base
        ? `baseRows ← loader preset 行「${base.presetId}」（${base.rows.length} 行顶层插件）`
        : `baseRows 未取到（loader 里没有宿主 standard preset 行）——编译出的 preset 将不含任何工具行`)
    }
    return inputs
  }

  /** 扫描+编译（refresh 与 compile 共用；扫描明细逐行可观测） */
  const scanAndCompile = (inputs) => {
    const groups = [
      // 本包自带身份（agents/*.md）最先入组=最低优先级，用户/项目同名覆盖（load.js:282-284）
      { dir: fileURLToPath(new URL('../agents/', import.meta.url)), source: 'plugin' },
      ...buildScanGroups({
        compatProfile: inputs.compatProfile,
        compatConfigDir: inputs.compatConfigDir,
        workdir: inputs.workdir,
        managedDir: inputs.managedDir,
        homedir: inputs.homedir,
      }),
    ]
    const bySource = {}
    for (const g of groups) bySource[g.source] = (bySource[g.source] ?? 0) + 1
    const groupSummary = Object.entries(bySource).map(([s, n]) => `${s}=${n}`).join(' ') || '(零组)'
    log(`扫描 ${groups.length} 组（${groupSummary}）`)
    if (groups.length === 0) {
      log('零扫描组：检查 compatConfigDir/workdir 来源日志（上一行）——夹具目录须落在其中之一')
    }
    const { agents, failed, skipped } = loadAgentsFromGroups(groups, { builtinAgents: inputs.builtinAgents })
    log(`解析：agent=${agents.length} 失败=${failed.length} 跳过=${skipped.length}`)
    for (const f of failed) log(`解析失败 ${f.path}: ${f.error}`)
    for (const s of skipped) log(`跳过 ${s.path}: ${s.reason}`)
    const compiled = compileAgents(agents, {
      rowModuleBase: inputs.rowModuleBase,
      parentAllowDsh: inputs.parentTools,
      knownTools: inputs.knownTools,
      baseRows: inputs.baseRows ?? undefined,
      modelMap: inputs.modelMap,
      strictShell: inputs.strictShell,
    })
    log(`编译 ${compiled.presets.length} preset: [${compiled.presets.map(p => p.id).join(', ')}]`)
    for (const w of compiled.warnings) log(`编译警告: ${w}`)
    return { ...compiled, failed, skipped }
  }

  // ---- 登记差量（真实注册表下重入会静默清空） ----
  // 真实契约（@deepseek-ai/dsh-agent-preset-registry 注册表）：
  //   · register 对「仍在 definitions 表里的同 id」抛 `Duplicate agent preset`；
  //   · 返回的 disposer 在**调用瞬间同步** definitions.delete，随后才 await ready；
  //   · register 是 eager 激活，激活失败只写 record.broken 不抛。
  // 按 id 差量登记：内容签名不变的保留；新增/变更的先撤后登（撤=同步删表，登不会撞 Duplicate）。
  // 若先登记新再撤旧，第二次 refresh 会撞 Duplicate 并在撤旧后净得零登记。
  const signatureOf = (def) => JSON.stringify([def.id, def.name ?? null, def.description ?? null, def.plugins])
  const registered = new Map() // id → { disposer, signature }
  const syncState = () => {
    state.registeredIds = [...registered.keys()].sort()
    state.disposers = [...registered.values()].map((e) => e.disposer).filter((d) => typeof d === 'function')
  }

  const withdraw = async (id) => {
    const entry = registered.get(id)
    if (entry === undefined) return
    registered.delete(id)
    syncState()
    try { await entry.disposer?.() } catch (e) { log(`dispose-fail:${id}: ${e?.message ?? e}`) }
  }

  const withdrawAll = async (why) => {
    const ids = [...registered.keys()]
    for (const id of ids) await withdraw(id)
    for (const d of state.disposers.splice(0)) { try { await d?.() } catch { /* 幂等 */ } }
    state.registeredIds = []
    if (ids.length > 0) log(`撤销全部登记 ${ids.length} 个（${why}）：[${ids.join(', ')}]`)
  }

  /** 恢复后核 roster：register 不抛≠激活成功（激活失败落 broken 字段）。 */
  const auditRoster = async (registry, warningsOut) => {
    const broken = []
    if (typeof registry?.list !== 'function') return broken
    try {
      const rows = await registry.list()
      state.lastRoster = rows
      for (const row of rows) {
        if (!row?.broken) continue
        const msg = `roster-broken:${row.id}: ${row.broken}`
        log(msg)
        warningsOut.push(msg)
        broken.push({ id: row.id, broken: row.broken })
      }
      const present = new Set(rows.map((r) => r.id))
      for (const id of registered.keys()) {
        if (present.has(id)) continue
        const msg = `roster-missing:${id}（register 返回成功但 roster 里没有该 id）`
        log(msg)
        warningsOut.push(msg)
      }
    } catch (e) {
      const msg = `roster-audit-failed: ${e?.message ?? e}`
      log(msg)
      warningsOut.push(msg)
    }
    return broken
  }

  const registryOf = () => ctx.agentPresets ?? ctx.get?.('agentPresets') ?? null

  /** 名单 ∩ roster：任何一步失败只记日志，不影响登记流程。 */
  const syncAllowlist = async () => {
    try {
      state.lastAllowlistSync = await syncAllowedAgentPresets(ctx, registryOf(), log)
    } catch (e) {
      log(`allowedAgentPresets 同步抛错（已忽略）: ${e?.message ?? e}`)
    }
    return state.lastAllowlistSync
  }

  const doRefresh = async ({ audit = true } = {}) => {
    // 族级急停闸 killswitch 首行（register 前）：命中即撤销已登记 preset 且本轮不注册
    if (!enabled()) {
      await withdrawAll('killswitch 命中')
      state.revoked = true
      const msg = `killswitch 命中（hooksKillswitch.isDisabled('${name}')=true）——撤销已登记 preset 且本轮不注册（急停；移除标记后下一次 session/created 或 agent/created 自动恢复，也可手动 refresh）`
      log(msg)
      state.warnings = [msg]
      return state.lastRefresh
    }
    const wasRevoked = state.revoked === true
    const inputs = resolveInputs()
    const { presets, metas, warnings, failed, skipped } = scanAndCompile(inputs)
    const regWarnings = [...warnings]
    let broken = []

    if (inputs.autoRegister !== false) {
      const registry = registryOf()
      if (!registry?.register) {
        const msg = 'agentPresets-missing: 宿主无 agentPresets 服务（ctx.agentPresets 与 ctx.get 均未取到），本轮只编译不注册'
        log(msg)
        regWarnings.push(msg)
        if (registered.size > 0) await withdrawAll('agentPresets 服务消失')
      } else {
        // ① 按 id 差量撤旧：presets 里已不存在、或内容签名变了的，先撤（真实 disposer 同步删表）
        const wanted = new Map(presets.map((p) => [p.id, signatureOf(p)]))
        for (const [id, entry] of [...registered]) {
          if (wanted.get(id) === entry.signature) continue
          log(`撤旧登记 ${id}（${wanted.has(id) ? '内容变更' : 'presets 里已不存在'}）`)
          await withdraw(id)
        }
        // ② 补登记新增/变更项（register 契约：返回 Promise<disposer>）
        for (const def of presets) {
          const sig = signatureOf(def)
          if (registered.get(def.id)?.signature === sig) continue
          try {
            log(`登记 ${def.id}（${def.plugins.length} 行）…`)
            const d = await registry.register(def) // await 落定，封死激活后登记未定的窗口
            registered.set(def.id, { disposer: typeof d === 'function' ? d : null, signature: sig })
            log(`登记完成 ${def.id}`)
          } catch (e) {
            const msg = `register-fail:${def.id}: ${e.message}`
            log(msg)
            state.lastError = msg
            regWarnings.push(msg)
          }
        }
        syncState()
        log(`登记小结：在位=${registered.size} 本轮未登记=${presets.length - registered.size}`)
        // ③ 核 broken（register 不抛≠可用）：真实 registry.list() 每行带 broken
        if (audit) broken = await auditRoster(registry, regWarnings)
        // 名单 ∩ roster：非 apply 轮（手动 refresh / 急停恢复）在此同步；apply 轮挪到激活完成后（下方悬浮链）
        if (audit) await syncAllowlist()
      }
    } else {
      if (registered.size > 0) await withdrawAll('autoRegister=false')
      log('autoRegister=false：只编译不登记（config 指定）')
    }

    state.warnings = regWarnings
    state.lastRefresh = { presets, metas, failed, skipped, broken, restored: wasRevoked }
    // 走到这里才算本轮恢复尝试完成；中途抛错则 revoked 保持 true，等下一次事件重试
    state.revoked = false
    if (wasRevoked) log(`恢复完成：在位 ${registered.size} 个 preset，roster broken=${broken.length}`)
    return state.lastRefresh
  }

  // 串行化：svc.refresh() 与事件触发的恢复可能并发，差量撤/登不可交错
  let refreshChain = Promise.resolve()
  const refresh = (opts = {}) => {
    const run = refreshChain.then(() => doRefresh(opts))
    refreshChain = run.then(() => undefined, () => undefined)
    return run
  }

  // ---- killswitch 恢复：不靠定时器（profile 未加载 cordis-plugin-timer） ----
  // 触发点用宿主已有事件字面量：session/created、
  // agent/created。只有「上一次 refresh 被急停撤销」时才动，
  // 平时新建会话不触发全量扫盘。监听器加 { global: true }（cordis EventOptions：绕过 context 过滤，
  // 与 dsh-api-session-controller 的监听器同形态）。
  // 时序边界（如实，不夸大）：两事件都发生在 preset 解析/挂载之后——
  // api-session-controller 的 composeAgent 先 resolve 再在 setup 里 mount，
  // dsh-agent 的 register 先 setup 再 announce；且 session/created 监听器返回的
  // Promise 宿主只 catch 不 await → 恢复对**触发它的那个会话**
  // 基本来不及，从之后新建的会话/Agent 起生效。已建 Agent 继续跑旧 revision 是注册表固有语义
  // （注册表语义：collect 需 retired&&users===0；retain/users 计数）。
  let stopped = false
  let restoreFlight = null
  const listenerDisposers = []
  const tryOn = (event, listener) => {
    if (typeof ctx?.on !== 'function') {
      log(`event-restore-unavailable: ctx.on 不可用（测试桩或旧宿主），${event} 恢复监听未注册——恢复仅能靠手动 refresh()`)
      return
    }
    try {
      const off = ctx.on(event, listener, { global: true })
      if (typeof off === 'function') listenerDisposers.push(off)
    } catch (e) {
      log(`event-restore-register-failed:${event}: ${e?.message ?? e}`)
    }
  }
  const maybeRestore = (reason) => {
    if (stopped || !state.revoked || !enabled()) return Promise.resolve()
    if (restoreFlight !== null) return restoreFlight
    restoreFlight = (async () => {
      log(`killswitch 已解除（收到 ${reason}）：重新编译并登记 preset（恢复）`)
      try {
        await refresh({ audit: true })
      } catch (e) {
        state.lastError = `restore-throw: ${e?.message ?? e}`
        log(state.lastError)
      } finally {
        restoreFlight = null
      }
    })()
    return restoreFlight
  }
  tryOn('session/created', () => maybeRestore('session/created'))
  tryOn('agent/created', () => maybeRestore('agent/created'))

  ctx.provide('xx-style.agents', {
    refresh,
    compile: (opts = {}) => scanAndCompile({ ...resolveInputs(), ...opts }),
    syncAllowlist,
    state,
  })

  // apply 时点做首轮 refresh（编译+登记）；apply 本身 async 且 await 落定后才返回
  // disposer（同步返回会让激活即「完成」而登记链仍在飞，宿主立刻 create session 撞上
  // agent-preset/not-found）。
  const disposer = () => {
    stopped = true
    for (const off of listenerDisposers.splice(0)) { try { off?.() } catch { /* 幂等 */ } }
    for (const d of state.disposers) { try { d?.() } catch { /* 幂等 */ } }
    try { ctx.unprovide?.('xx-style.agents') } catch { /* 幂等 */ }
  }

  // 族级急停闸 killswitch 首行：apply 时命中即不执行首轮 refresh（不登记任何 preset，急停）
  if (!enabled()) {
    state.revoked = true // 恢复监听已注册：移除标记后下一个 session/created 或 agent/created 自动恢复
    log(`killswitch 命中（hooksKillswitch.isDisabled('${name}')=true）——apply 跳过首轮 refresh（不登记 preset，急停；移除标记后下一次 session/created 或 agent/created 自动恢复）`)
    return disposer
  }

  const run = (async () => {
    log(`apply 开始：workdir=${config.workdir ?? '(未设)'} compatConfigDir=${config.compatConfigDir ?? '(缺省链)'} autoRegister=${config.autoRegister !== false}`)
    try {
      // audit:false —— apply 跑在宿主 loader 行激活内，roster.list() 的 diagnostic 遇 pending 行会
      // await loader.await()，在激活期调用等于自等；审计挪到激活完成后（下方悬浮一次）
      await refresh({ audit: false })
      log(`apply 完成：登记 ${state.registeredIds.length} 个 preset${state.lastError ? `；lastError=${state.lastError}` : ''}`)
    } catch (e) {
      state.lastError = `refresh-throw: ${e.message}`
      log(`apply 首轮 refresh 抛错: ${e.message}`)
    }
  })()
  await run.catch(() => { /* 已记 lastError */ })

  // 激活完成后的补审计（悬浮 Promise，不阻塞 apply 返回）：把 broken 补进 lastRefresh
  const bootRegistry = registryOf()
  if (typeof bootRegistry?.list === 'function') {
    void Promise.resolve()
      .then(() => auditRoster(bootRegistry, state.warnings))
      .then((bonusBroken) => { if (state.lastRefresh) state.lastRefresh.broken = bonusBroken })
      // 激活完成后做一次名单 ∩ roster（apply 轮里 preset 工具树可能尚未挂起，见 doRefresh 注释）
      .then(() => syncAllowlist())
      .catch((e) => log(`roster-audit-failed: ${e?.message ?? e}`))
  }

  return disposer
}
