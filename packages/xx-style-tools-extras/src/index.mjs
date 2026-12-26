// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-tools-extras/src/index.mjs — M6 工具补齐 cordis 插件入口
 *
 * 职责：
 * 逐工具注册：NotebookEdit / EnterWorktree / ExitWorktree / SendUserMessage(Brief) / Config /
 * StructuredOutput（近似，默认不注册）/ EnterPlanMode / ExitPlanMode（接口位候 M3，默认不注册）。
 *
 * 注册形态：ctx.tools.register(definition)（dsh-tools index.d.ts:50）；DSH ToolDefinition
 * 无副作用声明原生字段 → 声明挂本包内部注册表（metadata.mjs），经
 * sideEffectRegistry() 供 M3 权限引擎消费。
 *
 * config 可选字段（非契约）：
 *   tools               要注册的工具名数组（缺省注册全部非门控工具）
 *   planToolsEnabled    true 时注册 EnterPlanMode/ExitPlanMode 接口位（缺省 false，候 M3）
 *   structuredOutput    true 时注册 StructuredOutput passthrough 版（缺省 false，兼容配置的非交互会话启用面不可达）
 *   configPaths         Config 工具路径覆盖（compatConfigDir/userSettingsPath/globalConfigFile，测试隔离）
 *
 * ctx 异常安全：tools 服务缺席/注册抛错 → 跳过该工具不炸穿激活（xx-style-memory apply 同形态）。
 */
import { briefMetadata, defineBrief } from './brief.mjs'
import { configMetadata, defineConfigTool } from './config-tool.mjs'
import { declareSideEffects } from './metadata.mjs'
import { notebookEditMetadata, defineNotebookEdit } from './notebook-edit.mjs'
import { planModeMetadata, defineEnterPlanMode, defineExitPlanMode } from './plan-mode.mjs'
import { structuredOutputMetadata, defineStructuredOutput } from './structured-output.mjs'
import { worktreeMetadata, defineEnterWorktree, defineExitWorktree } from './worktree.mjs'
import { createEnabledGate } from './killswitch.mjs'
import { migrateLegacyConfigKeys } from './home.mjs'

export const name = 'xx-style-tools-extras'
export const inject = ['tools']

/** 各工具定义工厂表（非门控全集；注册顺序即声明顺序）。 */
const TOOL_FACTORIES = {
  NotebookEdit: (config) => defineNotebookEdit(config),
  EnterWorktree: () => defineEnterWorktree(),
  ExitWorktree: () => defineExitWorktree(),
  SendUserMessage: () => defineBrief(),
  Config: (config) => defineConfigTool(migrateLegacyConfigKeys(config?.configPaths ?? {}, name)),
}

/** 内部注册表：name → 结构化声明（M3 消费面）。options.merge 可注入杂条目（判据面/测试用；混入非声明条目即抛错）。 */
export function sideEffectRegistry(options = {}) {
  const registry = {
    ...notebookEditMetadata(),
    ...worktreeMetadata(),
    ...briefMetadata(),
    ...configMetadata(),
  }
  if (options.structuredOutput === true) registry.StructuredOutput = structuredOutputMetadata()
  if (options.planToolsEnabled === true) Object.assign(registry, planModeMetadata())
  if (options.merge && typeof options.merge === 'object') Object.assign(registry, options.merge)
  for (const v of Object.values(registry)) {
    if (v && typeof v === 'object' && v.complete === undefined) {
      // 防御：非 declareSideEffects 产物混入（判定面必须完整）
      throw new Error('sideEffectRegistry entry missing declaration (red line 12)')
    }
  }
  return registry
}

/** 默认注册集合（非门控工具名，含 StructuredOutput/plan 类的门控说明）。 */
export function defaultToolNames() {
  return Object.keys(TOOL_FACTORIES)
}

/**
 * NotebookEdit 与宿主结构化写工具（write/edit）同类——某会话连 write/edit 都
 * 看不到（只读席：preset 行层已把它们裁掉），就不该看到 NotebookEdit。
 *
 * NotebookEdit 是本包在 profile 根层注册的全局工具，不在任何 preset 行里，
 * 所以 xx-style-agents 的行层裁剪（compile.js composeBaseRows）够不着它，只读席照样继承。
 * 两条宿主闸也都不通：ctx.tools.restrict 要求带 scope 的上下文（dsh-tools lib/index.js:455），
 * 本包的注册上下文没有 scope；preset 里的 restrict 行在该 preset 登记时装载，那时本包还没注册
 * （族内十包按序装载），restrict 把 NotebookEdit 判成未知名而拒绝（dsh-tools lib/index.js:464-466，报「名字全部不在本 scope」）。
 *
 * 用的宿主机制：注册选项 when（dsh-tools lib/types/contracts.d.ts:110-119）——每步准备请求时
 * 按发起该步的 agent 判定，false 则该工具既不进声明也不可派发（lib/index.js:542-558 resolve）。
 * 判据只看宿主自己的工具视图：agent 视图里 write 或 edit 可见 ⇒ NotebookEdit 可见。
 *
 * 判不出（拿不到 agent、tools.view 抛错）⇒ 返回 true（放行），不让一步请求的准备失败。
 *
 * @param visible 该 agent 可见的工具名集合（tools.view(agent).visible 的键）
 * @returns 是否让 NotebookEdit 参与本步
 */
export function notebookEditAdmittedFor(visible) {
  return visible.has('edit') || visible.has('write')
}

/**
 * apply：注册工具到 ctx.tools。返回 disposer。
 * 每次注册独立 try：单个工具注册失败不影响其余（如实：disposer 表里没有的忽略）。
 */
export function apply(ctx, config = {}) {
  if (ctx == null || typeof ctx !== 'object') return () => {}
  let tools
  try {
    tools = ctx.tools
    if (!tools || typeof tools.register !== 'function') return () => {}
  } catch {
    return () => {}
  }

  const warn = (msg) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') { ctx.logger.warn(msg); return }
    } catch { /* 落回退 */ }
    try { console.warn(msg) } catch { /* 进程收尾期静默 */ }
  }

  // 族级急停闸 killswitch：服务闸消费点。
  // 可恢复形态：调用时刻查闸，命中期间照常注册工具定义、由 execute 首行拒绝
  // 执行；不撤销注册（撤销单向不可恢复，删标记后回不来），删标记后下一次调用即恢复。
  const enabled = createEnabledGate(ctx, name, warn)
  const disposers = []

  if (!enabled()) {
    warn(`[${name}] killswitch 命中（hooksKillswitch.isDisabled=true）——本次加载仍注册工具定义（不撤销）：命中期间 execute 首行拒绝执行，删除标记后同会话下一次调用即恢复（无需重载插件）`)
  }

  /** 工具 execute 首行消费：命中即拒绝执行（异常上抛=DSH 呈现工具错误）；不撤销注册面 */
  const wrapDefinition = (definition, toolName) => {
    if (!definition || typeof definition.execute !== 'function') return definition
    const orig = definition.execute
    definition.execute = async function gatedExecute(...args) {
      if (!enabled()) {
        throw new Error(`[${name}] killswitch 已停用：工具 ${toolName} 拒绝执行（hooksKillswitch 标记命中；删除标记后下一次调用即恢复）`)
      }
      return orig.apply(this, args)
    }
    return definition
  }

  /** NotebookEdit 的步级激活条件：按发起本步的 agent 的工具视图判（判不出=放行，见 notebookEditAdmittedFor） */
  const notebookEditWhen = (context) => {
    try {
      const agent = context?.agent
      if (!agent || typeof tools.view !== 'function') return true
      return notebookEditAdmittedFor(tools.view(agent).visible)
    } catch {
      return true
    }
  }

  const requested = Array.isArray(config.tools) && config.tools.length > 0 ? config.tools : defaultToolNames()
  for (const toolName of requested) {
    let definition = null
    try {
      if (toolName === 'StructuredOutput') {
        if (config.structuredOutput !== true) continue // 门控：兼容配置启用面（非交互会话）不可达，缺省不注册
        definition = defineStructuredOutput()
      } else if (toolName === 'EnterPlanMode' || toolName === 'ExitPlanMode') {
        if (config.planToolsEnabled !== true) continue // 门控：候 M3
        definition = toolName === 'EnterPlanMode' ? defineEnterPlanMode() : defineExitPlanMode()
      } else {
        const factory = TOOL_FACTORIES[toolName]
        if (typeof factory !== 'function') continue
        definition = factory(config)
      }
      // 只给 NotebookEdit 挂步级激活条件（见 notebookEditAdmittedFor）；其余工具注册形态不变
      const options = toolName === 'NotebookEdit' ? { when: notebookEditWhen } : undefined
      const d = tools.register(wrapDefinition(definition, toolName), options)
      if (typeof d === 'function') disposers.push(d)
    } catch {
      // 单工具注册失败：跳过不炸穿（激活日志由宿主侧负责）
    }
  }

  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* 幂等 */
      }
    }
  }
}

// 声明面再导出（测试与 M3 消费便利；运行时不经此）
export { declareSideEffects }
