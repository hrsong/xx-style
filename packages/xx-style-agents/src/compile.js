// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * compile.js — agent → 宿主 agent preset 的纯函数编译层。
 *
 * 组成：工具别名映射、只读席判定与 restrict 计算、基础行组装（白名单/deny/整组保留）、
 * persona/model 行生成、allowedAgentPresets 批内注入与批量 warnings 聚合。
 */
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const SOURCE_TO_DSH_TOOL_ALIASES = {
  Read: ['read'],
  Grep: ['grep'],
  Glob: ['glob'],
  Bash: ['bash', 'pwsh'],
  Write: ['write'],
  Edit: ['edit'],
  Agent: ['subagent'],
  Task: ['subagent'],
  Workflow: ['subagent'],
  TaskCreate: ['subagent'],
  TaskStop: ['interrupt_agent'],
  TaskGet: [],
  TaskList: [],
  TaskUpdate: [],
  TaskOutput: [],
  WebFetch: ['web_fetch'],
  WebSearch: ['web_search'],
  TodoWrite: ['todo_write'],
  AskUserQuestion: ['ask_user_question'],
  SendMessage: ['send_message'],
  NotebookEdit: ['NotebookEdit'],
}

export const DSH_STRUCTURED_WRITE_TOOLS = ['write', 'edit']

/** 数字现跑纪律（≤120 字）。走 persona 后缀通道进包外身份子席首帧；xx 身份由 xx-style identity-notes 段带 */
export const FRESH_NUMBERS_LINE = '数字现跑：回报里每个数字须来自回报前最后一次命令的原始输出并写明命令与单位；行号以宿主 read 工具为准；pwsh 读文本须 -Encoding utf8'
// 包外身份子席 persona 尾接「新建文件前说明指令与路径」
export const WRITE_SCOPE_LINE = '在仓库里新建任何文件或目录前，用一句话说明这是哪条指令要求的（工单或任务书）以及路径'

export const PERSONA_MODULE = '@deepseek-ai/dsh-persona'

export const ROW_TOOL_NAMES = Object.freeze({
  '@deepseek-ai/dsh-tool-fs': ['read', 'write', 'edit'],
  '@deepseek-ai/dsh-tool-fs-search': ['glob', 'grep'],
  '@deepseek-ai/dsh-tool-bash': ['bash'],
  '@deepseek-ai/dsh-tool-pwsh': ['pwsh'],
  '@deepseek-ai/dsh-tool-jobs': ['job_output', 'job_list', 'job_kill'],
  '@deepseek-ai/dsh-tool-schedule': ['schedule_create', 'schedule_edit', 'schedule_list', 'schedule_view'],
  '@deepseek-ai/dsh-tool-skill': ['skill'],
  '@deepseek-ai/dsh-tool-goal': ['create_goal', 'get_goal', 'update_goal'],
  '@deepseek-ai/dsh-plan-mode': ['EnterPlanMode', 'ExitPlanMode'],
  '@deepseek-ai/dsh-tool-subagent-control': ['interrupt_agent', 'send_message', 'wait_agent', 'list_agents'],
  '@deepseek-ai/dsh-tool-subagent': ['subagent'],
  '@deepseek-ai/dsh-tool-workflow': ['workflow'],
  '@deepseek-ai/dsh-workflow-ptc': ['workflow_ptc'],
  '@deepseek-ai/dsh-tool-ask-user': ['ask_user_question'],
  '@deepseek-ai/dsh-tool-todo': ['todo_write'],
  '@deepseek-ai/dsh-tool-web': ['web_fetch', 'web_search'],
  '@deepseek-ai/dsh-tool-present': ['present'],
})

export const ROW_INFRA_MODULES = Object.freeze([
  '@deepseek-ai/dsh-agent-instructions',
  '@deepseek-ai/dsh-time-context',
  '@deepseek-ai/dsh-compaction-basic',
  '@deepseek-ai/dsh-command-compact',
  '@deepseek-ai/dsh-compaction-tool-result-pruner',
])

const INFRA_SET = new Set(ROW_INFRA_MODULES)
const SOURCE_WRITE_TOOLS = ['Write', 'Edit', 'NotebookEdit']
const SHELL_TOOLS = ['bash', 'pwsh']

/** 取配方工具名的基础名（去掉括号参数） */
export function sourceToolBaseName(sourceName) {
  const s = String(sourceName ?? '').trim()
  const idx = s.indexOf('(')
  if (idx < 0) return s
  return s.slice(0, idx).trim()
}

function sourceToolArg(sourceName) {
  const s = String(sourceName ?? '').trim()
  const idx = s.indexOf('(')
  if (idx < 0 || !s.endsWith(')')) return undefined
  return s.slice(idx + 1, -1).trim()
}

/** 只读席兜底段：声明只读并禁止修改，允许只读命令拿退出码 */
export function readOnlyPromptBlock() {
  return [
    '你处于只读（read-only）模式：只能读取与分析，禁止修改文件或写盘（must not modify any file）。',
    '- 有 shell 时只跑只读命令（如 npm test、git diff、node --check）拿退出码；不得写盘、不得改文件、不得删。',
    '- 禁临时文件：不要创建临时文件，也不要把输出重定向到磁盘。',
    '- 遇到必须修改才能完成的目标，停止该步并在回报中说明缺什么。',
  ].join('\n')
}

/** 执行纪律段（供需要时拼入提示） */
export function executionDisciplineBlock() {
  return [
    '执行纪律：',
    '- 先看清目标与影响面再动手；对外部或不可逆的动作先确认。',
    '- 结论必须附可复查的证据（命令输出、文件路径与行号）；不确定就明说不知道。',
    '- 交回结果前自查：产物是否落盘、是否还有未完成的步骤。',
  ].join('\n')
}

/** 只收紧不放宽的交集：双边 undefined=全部；单边 undefined 取另一边；交集保序去重 */
export function tightenTools(parentAllow, childAllow) {
  const p = Array.isArray(parentAllow) ? parentAllow : undefined
  const c = Array.isArray(childAllow) ? childAllow : undefined
  if (p === undefined && c === undefined) return undefined
  if (p === undefined) return [...new Set(c)]
  if (c === undefined) return [...new Set(p)]
  if (p.length === 0 || c.length === 0) return []
  const parentSet = new Set(p)
  const out = []
  for (const item of c) {
    if (parentSet.has(item) && !out.includes(item)) out.push(item)
  }
  return out
}

/** 配方工具清单 → DSH 工具名（别名展开；无对等/未知进 unmapped；带参项进 args 留痕） */
export function mapToolListToDsh(sourceList, knownTools) {
  const mapped = []
  const unmapped = []
  const args = []
  void knownTools
  if (!Array.isArray(sourceList)) return { mapped, unmapped, args }
  for (const rawItem of sourceList) {
    if (typeof rawItem !== 'string') continue
    const item = rawItem.trim()
    if (!item) continue
    const base = sourceToolBaseName(item)
    const alias = SOURCE_TO_DSH_TOOL_ALIASES[base]
    if (alias === undefined) {
      unmapped.push(item)
      continue
    }
    if (alias.length === 0) {
      unmapped.push(item)
      continue
    }
    const arg = sourceToolArg(item)
    if (arg !== undefined && arg !== '') args.push({ source: item, base, arg })
    for (const dsh of alias) {
      if (!mapped.includes(dsh)) mapped.push(dsh)
    }
  }
  return { mapped, unmapped, args }
}

/** 只读席结构化判定：白名单无写面 / disallow 覆盖全部写面 */
export function isReadOnlyAgent(agent) {
  if (!agent || typeof agent !== 'object') return false
  const tools = agent.tools
  if (Array.isArray(tools)) {
    for (const t of tools) {
      if (SOURCE_WRITE_TOOLS.includes(sourceToolBaseName(t))) return false
    }
    return true
  }
  const disallow = agent.disallowedTools
  if (Array.isArray(disallow)) {
    const bases = new Set(disallow.map((t) => sourceToolBaseName(t)))
    return SOURCE_WRITE_TOOLS.every((w) => bases.has(w))
  }
  return false
}

/** 只读席限制计算：白名单路径（allow）或 deny 路径；返回 {restriction, notes} */
export function restrictForReadOnly(input = {}) {
  const { sourceAllow, knownTools, parentAllowDsh, disallow, strictShell } = input
  const notes = []

  if (sourceAllow !== undefined) {
    const info = mapToolListToDsh(Array.isArray(sourceAllow) ? sourceAllow : [], knownTools)
    let mapped = info.mapped
    if (info.unmapped.length) notes.push(`unmapped-tools:${info.unmapped.join(',')}`)
    if (Array.isArray(disallow) && disallow.length) {
      const excluded = new Set()
      for (const item of disallow) {
        const alias = SOURCE_TO_DSH_TOOL_ALIASES[sourceToolBaseName(item)]
        if (Array.isArray(alias)) for (const n of alias) excluded.add(n)
      }
      mapped = mapped.filter((t) => !excluded.has(t))
    }
    if (strictShell) mapped = mapped.filter((t) => !SHELL_TOOLS.includes(t))
    if (Array.isArray(parentAllowDsh)) {
      const parentSet = new Set(parentAllowDsh)
      mapped = mapped.filter((t) => parentSet.has(t))
    }
    if (mapped.length === 0) {
      notes.push('allow-empty-after-tighten')
      return { restriction: null, notes }
    }
    if (Array.isArray(knownTools)) {
      const missing = mapped.filter((t) => !knownTools.includes(t))
      if (missing.length) notes.push(`preset-scope-tools-assumed:${missing.join('|')}`)
    }
    return { restriction: { allow: mapped }, notes }
  }

  // deny 路径（无白名单，disallow 含写面）
  const disallowList = Array.isArray(disallow) ? disallow : []
  const mappedDisallow = []
  for (const item of disallowList) {
    const alias = SOURCE_TO_DSH_TOOL_ALIASES[sourceToolBaseName(item)]
    if (!Array.isArray(alias)) continue
    for (const n of alias) if (!mappedDisallow.includes(n)) mappedDisallow.push(n)
  }
  const core = DSH_STRUCTURED_WRITE_TOOLS.filter((t) => mappedDisallow.includes(t))
  const shellPart = strictShell ? [...SHELL_TOOLS] : []
  const others = mappedDisallow.filter(
    (t) => !DSH_STRUCTURED_WRITE_TOOLS.includes(t) && !(strictShell && SHELL_TOOLS.includes(t)),
  )
  let deny = [...core, ...shellPart, ...others]
  deny = [...new Set(deny)]
  if (deny.length === 0) return { restriction: null, notes }

  if (!Array.isArray(knownTools)) {
    return {
      restriction: null,
      notes: ['deny-degraded-no-knownTools: 工具宇宙视图缺失，deny 名单不落地（restrict 未知名会失败）'],
    }
  }
  if (Array.isArray(parentAllowDsh)) {
    const parentSet = new Set(parentAllowDsh)
    deny = deny.filter((t) => parentSet.has(t))
    if (deny.length === 0) return { restriction: null, notes }
  }
  // deny 路径：全局视图缺项仍硬落地（不产 assumed 注记，避免把安全侧缺项弱化）
  return { restriction: { deny }, notes }
}

function effectiveTool(t, allowSet, parentSet) {
  if (!allowSet) return false
  if (!allowSet.has(t)) return false
  if (parentSet && !parentSet.has(t)) return false
  return true
}

function filterDelegationGroup(row, allowSet, parentSet, notes) {
  const eff = (t) => effectiveTool(t, allowSet, parentSet)
  const subagentOk = eff('subagent')
  const sendOnly = eff('send_message') && !subagentOk && !eff('interrupt_agent')
  const controlOk = subagentOk || eff('interrupt_agent') || eff('send_message')
  const forkOk = eff('subagent_fork')
  const wfPtcOk = eff('workflow_ptc')
  const workflowOk = eff('workflow')
  const kept = []
  for (const r of Array.isArray(row.config) ? row.config : []) {
    if (!r || typeof r !== 'object') continue
    if (r.id === 'tool-subagent-control' || r.name === '@deepseek-ai/dsh-tool-subagent-control') {
      // 只要发话（无 subagent、无 interrupt_agent）时保留 control 行但强制关掉 interrupt_agent；
      // 宿主该行还无条件注册 list_agents / wait_agent / send_message（tool-subagent-control lib/index.js apply）。
      if (!controlOk) continue
      kept.push(sendOnly ? { ...r, config: { ...(r.config ?? {}), interrupt: false } } : r)
    } else if (r.config?.toolName === 'subagent_fork') {
      if (forkOk) kept.push(r)
    } else if (r.name === '@deepseek-ai/dsh-tool-subagent') {
      if (subagentOk) kept.push(r)
    } else if (r.name === '@deepseek-ai/dsh-workflow-ptc') {
      if (wfPtcOk) kept.push(r)
    } else if (r.name === '@deepseek-ai/dsh-tool-workflow') {
      if (workflowOk) kept.push(r)
    } else if (Array.isArray(ROW_TOOL_NAMES[r.name])) {
      const allowed = ROW_TOOL_NAMES[r.name].filter(eff)
      if (allowed.length) kept.push(r)
    } else {
      notes.push(`base-row-dropped:${r.id ?? r.name}: 不在工具名映射表（白名单模式 fail-closed 不放行）`)
    }
  }
  return kept
}

function filterToolRowAllow(row, allowSet, parentSet, notes) {
  const eff = (t) => effectiveTool(t, allowSet, parentSet)
  const name = row.name
  if (name === '@deepseek-ai/dsh-tool-fs') {
    const read = eff('read')
    const write = eff('write')
    const edit = eff('edit')
    if (!read && !write && !edit) return null
    return {
      ...row,
      config: { ...(row.config ?? {}), read, readImage: read, write, edit, applyPatch: false },
    }
  }
  if (name === '@deepseek-ai/dsh-tool-web') {
    // 宿主该行自带 search/fetch 两个布尔开关（缺省皆 true）：按白名单逐个落，没要的那个显式关掉
    const search = eff('web_search')
    const fetch = eff('web_fetch')
    if (!search && !fetch) return null
    return { ...row, config: { ...(row.config ?? {}), search, fetch } }
  }
  const tools = ROW_TOOL_NAMES[name] ?? [name]
  const allowed = tools.filter(eff)
  if (allowed.length === 0) return null
  if (allowed.length < tools.length) {
    const missing = tools.filter((t) => !allowed.includes(t))
    notes.push(`row-partial:${row.id ?? name}: 只要 ${allowed.join('/')}（缺 ${missing.join('/')}）；该行无单工具开关，未覆盖项按白名单未命中保留可见`)
  }
  return row
}

/** 基础行组装：深拷贝输入；可按白名单/deny/父清单裁剪并记 notes */
export function composeBaseRows(baseRows, { allowSet = null, denySet = new Set(), parentSet = null } = {}) {
  const notes = []
  const src = Array.isArray(baseRows) ? JSON.parse(JSON.stringify(baseRows)) : []
  const deny = denySet instanceof Set ? denySet : new Set(Array.isArray(denySet) ? denySet : [])
  const out = []

  for (const row of src) {
    if (!row || typeof row !== 'object') continue
    // 宿主 persona 行恒被本包 persona 行取代
    if (row.id === 'persona' || row.name === PERSONA_MODULE) continue

    if (allowSet) {
      const parent = parentSet instanceof Set ? parentSet : Array.isArray(parentSet) ? new Set(parentSet) : null
      const isGroup = row.group === true || row.name === 'cordis:group'
      if (isGroup) {
        if (row.id === 'delegation') {
          const kept = filterDelegationGroup(row, allowSet, parent, notes)
          if (kept.length) out.push({ ...row, config: kept })
          continue
        }
        const innerRows = Array.isArray(row.config) ? row.config : []
        const kept = []
        for (const r of innerRows) {
          if (!r || typeof r !== 'object') continue
          if (INFRA_SET.has(r.name)) kept.push(r)
          else if (ROW_TOOL_NAMES[r.name] !== undefined) {
            const filtered = filterToolRowAllow(r, allowSet, parent, notes)
            if (filtered) kept.push(filtered)
          } else {
            notes.push(`base-row-dropped:${r.id ?? r.name}: 不在工具名映射表（白名单模式 fail-closed 不放行）`)
          }
        }
        if (kept.length) out.push({ ...row, config: kept })
        continue
      }
      if (INFRA_SET.has(row.name)) {
        out.push(row)
        continue
      }
      if (ROW_TOOL_NAMES[row.name] !== undefined) {
        const filtered = filterToolRowAllow(row, allowSet, parent, notes)
        if (filtered) out.push(filtered)
        continue
      }
      notes.push(`base-row-dropped:${row.id ?? row.name}: 不在工具名映射表（白名单模式 fail-closed 不放行）`)
      continue
    }

    // 默认 / deny 路径
    if (row.group === true || row.name === 'cordis:group') {
      out.push(row)
      continue
    }
    if (row.name === '@deepseek-ai/dsh-tool-fs') {
      if (deny.has('write') || deny.has('edit') || deny.has('applyPatch')) {
        const baseCfg = { read: true, readImage: true, write: true, edit: true, applyPatch: false, ...(row.config ?? {}) }
        row.config = {
          ...baseCfg,
          applyPatch: false,
          read: deny.has('read') ? false : true,
          readImage: deny.has('read') ? false : true,
          write: deny.has('write') ? false : true,
          edit: deny.has('edit') ? false : true,
        }
      }
      out.push(row)
      continue
    }
    if (Array.isArray(ROW_TOOL_NAMES[row.name]) && deny.size > 0) {
      const tools = ROW_TOOL_NAMES[row.name]
      if (tools.length > 0 && tools.every((t) => deny.has(t))) continue
    }
    out.push(row)
  }
  return { rows: out, notes }
}

/** 向 rows（含 cordis:group 递归）里的 tool-subagent（toolName=subagent）行注入 allowedAgentPresets */
export function injectAllowedAgentPresets(rows, presetIds) {
  let matched = 0
  let injected = 0
  const ids = Array.isArray(presetIds) ? presetIds.slice() : []
  const walk = (list) => {
    if (!Array.isArray(list)) return
    for (const r of list) {
      if (!r || typeof r !== 'object') continue
      if (r.group === true || r.name === 'cordis:group') {
        walk(r.config)
        continue
      }
      if (r.name === '@deepseek-ai/dsh-tool-subagent' && r.config?.toolName === 'subagent') {
        matched += 1
        if (ids.length > 0) {
          r.config.allowedAgentPresets = [...ids]
          injected += 1
        }
      }
      // 工具面兜底行同步拿许可名单（执行前 guard 对显式 agent_preset 再核一遍；省略即拒的开关在编译单席时已置）
      if (r.id === TOOL_SURFACE_ROW_ID && r.config?.requireExplicitPreset === true && ids.length > 0) r.config.allowedPresets = [...ids]
    }
  }
  walk(rows)
  return { matched, injected }
}

/**
 * 名字归一（纯函数）：小写化；非 [a-z0-9] 的连续字符折成一个 '-'；去首尾 '-'；空则 'agent'。
 * 即把名字归一为小写加连字符。
 */
function normalizePart(part) {
  const s = String(part ?? '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
  return s || 'agent'
}

/** 归一名（纯函数）：对 namespace:name 整串按 ':' 分段归一（':' 保留） */
export function neutralName(name) {
  return String(name ?? '').split(':').map(normalizePart).join(':')
}

/**
 * 批内归一名（含碰撞保险）：neutralName 后两个定义同名 → 按原名排序，第二个起在首段末尾加 -2、-3。
 * @param {string[]} agentTypes 原始 agentType 列表（可含 namespace:seat）
 * @returns {Map<string, string>} 原始 agentType → 归一且不碰撞后的名字
 */
export function neutralNameMap(agentTypes) {
  const list = [...new Set((Array.isArray(agentTypes) ? agentTypes : []).filter((x) => typeof x === 'string'))]
  const groups = new Map()
  for (const raw of list) {
    const n = neutralName(raw)
    if (!groups.has(n)) groups.set(n, [])
    groups.get(n).push(raw)
  }
  const out = new Map()
  for (const [n, raws] of groups) {
    ;[...raws].sort().forEach((raw, i) => {
      if (i === 0) { out.set(raw, n); return }
      const at = n.indexOf(':')
      const head = at < 0 ? n : n.slice(0, at)
      const tail = at < 0 ? '' : n.slice(at)
      let cand = head + '-' + (i + 1) + tail
      for (let k = i + 1; groups.has(cand); k++) cand = head + '-' + (k + 1) + tail
      out.set(raw, cand)
    })
  }
  return out
}

const PKG_AGENTS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'agents')

/** 前缀分流：本包 agents/ 目录下的身份 → 'xx'；其它 → 'agent' */
export function presetIdPrefix(agent) {
  const fp = agent && typeof agent.filePath === 'string' ? agent.filePath : null
  if (!fp) return 'agent'
  const norm = (p) => {
    const r = path.resolve(p)
    return process.platform === 'win32' ? r.toLowerCase() : r
  }
  const dir = norm(PKG_AGENTS_DIR)
  const file = norm(fp)
  if (file.startsWith(dir + path.sep)) return 'xx'
  return 'agent'
}

function personaModuleName(opts = {}) {
  if (typeof opts.rowModuleBase === 'string' && opts.rowModuleBase) return `${opts.rowModuleBase}/child-prompt`
  return new URL('./child/prompt.js', import.meta.url).href
}

/** 工具面兜底行插件模块名（与 persona 行同形态：显式 rowModuleBase 或本包 file: URL） */
export function toolsModuleName(opts = {}) {
  if (typeof opts.rowModuleBase === 'string' && opts.rowModuleBase) return `${opts.rowModuleBase}/child-tools`
  return new URL('./child/tools.js', import.meta.url).href
}

/**
 * 运行时 allow 名单：白名单映射结果 ∪ 已保留宿主行随带注册的伴生工具。
 * 目前唯一需要补的同类：dsh-tool-subagent-control 一行注册多件（send_message / wait_agent / list_agents，
 * interrupt_agent 看 config.interrupt），源码白名单只写了 SendMessage 也须放行同行带出的那几件。
 */
export function surfaceAllowList(allowSet, rows) {
  const out = new Set(allowSet instanceof Set ? allowSet : Array.isArray(allowSet) ? allowSet : [])
  const walk = (list) => {
    for (const r of Array.isArray(list) ? list : []) {
      if (!r || typeof r !== 'object') continue
      if (r.group === true || r.name === 'cordis:group') {
        walk(r.config)
        continue
      }
      if (r.name === '@deepseek-ai/dsh-tool-subagent-control') {
        for (const t of ROW_TOOL_NAMES[r.name] ?? []) {
          if (t === 'interrupt_agent' && r.config?.interrupt === false) continue
          out.add(t)
        }
      }
    }
  }
  walk(rows)
  return [...out]
}

/**
 * 编译期给 preset 加的「工具面白名单」兜底行 id。
 * 本行不是工具行、不向模型暴露任何工具：它在运行期把本 preset 的 allow 名单应用到属于本 preset 的 agent 上
 * （agent scope restrict + 执行前 guard）。白名单为空的 preset（collapsed）不产本行。
 */
export const TOOL_SURFACE_ROW_ID = 'tool-surface'

/**
 * 宿主 dsh-subagent 给「带 schema 派出的子席」在子席自身 scope 注册的结构化提交工具真名
 * （dsh-subagent/lib/types/structured.js:15 `STRUCTURED_OUTPUT_TOOL`）。席交结果靠它，frontmatter 的 tools 行
 * 不写它（源工具表里没这个概念），而 allow 名单只按 tools 行生成 ⇒ 没它每席提交都被 guard 拒（结构性缺口，见下方强制并入）。
 * 交付契约不是可选工具：除 EXEMPT 外的席强制并入 allow。
 * 不在场（本次派出没带 schema）时 child/tools.js 的 restrictDroppingUnknown 会剔掉，不报错。
 */
export const STRUCTURED_OUTPUT_TOOL = 'structured_output'
/** 不交结构化结果的席：客户经理席靠 send_message 发话、不返回结构化结果，工具面保持收紧后的原样 */
export const STRUCTURED_OUTPUT_EXEMPT = new Set(['reqmanager'])
/**
 * 按席从工具面剔除的宿主伴生工具（结构性非阻塞：客户经理席工具面不含 wait_agent）：dsh-tool-subagent-control 一行无条件注册
 * send_message / wait_agent / list_agents，restrict 只能靠 allow 名单收口。客户经理席不该有阻塞等待工具：
 * 派完没 ready 就结束回合，业务线/验收席结算作为新输入唤醒下一回合；list_agents 只读查状态保留。
 * 从 allow 剔除 ⇒ restrict 后模型看不到、执行前 guard 也拒；其它席不在表内，行为不变。
 */
export const SURFACE_TOOL_EXCLUDES = Object.freeze({ reqmanager: ['wait_agent'] })

/**
 * 派席目标收窄：席在 frontmatter 写 `dispatchTargets: <名字, …>`（不带前缀）即只许派这些席——
 * 目标 id 在运行时由本席前缀 + 目标名归一派生（源文本不写死任何预设 id），再与候选名单取交。
 * 不写的席行为不变（单席编译=自身 id，批内编译=全批 id）。写了但候选里一个都对不上 → 返回 null（记告警）。
 */
export function allowedPresetsFor(agent, candidateIds, neutralNames) {
  const ids = Array.isArray(candidateIds) ? candidateIds : []
  const declared = Array.isArray(agent?.dispatchTargets) ? agent.dispatchTargets : null
  if (!declared) return [...ids]
  const prefix = presetIdPrefix(agent)
  const names = declared.map((n) => (neutralNames instanceof Map && neutralNames.has(n) ? neutralNames.get(n) : neutralName(n)))
  const out = [...new Set(names.map((n) => `${prefix}/${n}`))].filter((id) => ids.includes(id))
  return out.length > 0 ? out : null
}

/** 编译单个 agent → {preset, meta} */
export function compileAgentToPreset(agent, opts = {}) {
  const a = agent && typeof agent === 'object' ? agent : {}
  const warnings = []
  const prefix = presetIdPrefix(a)
  const neutral = opts.neutralNames instanceof Map && typeof a.agentType === 'string' && opts.neutralNames.has(a.agentType)
    ? opts.neutralNames.get(a.agentType)
    : neutralName(a.agentType)
  const readonly = isReadOnlyAgent(a)
  const hasWhitelist = Array.isArray(a.tools)
  const hasDisallow = Array.isArray(a.disallowedTools) && a.disallowedTools.length > 0

  let sourceToolArgs = []
  if (hasWhitelist) {
    const mappedInfo = mapToolListToDsh(a.tools, opts.knownTools)
    sourceToolArgs = mappedInfo.args
    for (const argEntry of mappedInfo.args) {
      const target = (SOURCE_TO_DSH_TOOL_ALIASES[argEntry.base] ?? []).join(',')
      warnings.push(`tool-args-unmapped: ${argEntry.source}->${target}`)
    }
  }

  const restricted = restrictForReadOnly({
    sourceAllow: a.tools,
    knownTools: opts.knownTools,
    parentAllowDsh: opts.parentAllowDsh,
    disallow: a.disallowedTools,
    strictShell: opts.strictShell === true,
  })
  for (const n of restricted.notes) warnings.push(n)

  let allowSet = null
  let denySet = new Set()
  let parentSet = null
  if (Array.isArray(opts.parentAllowDsh)) parentSet = new Set(opts.parentAllowDsh)

  if (hasWhitelist) {
    if (restricted.restriction?.allow) allowSet = new Set(restricted.restriction.allow)
    else {
      allowSet = new Set()
      warnings.push(
        `tools-whitelist-collapsed: ${neutral} 的白名单 ${JSON.stringify(a.tools)} 无 DSH 对等工具可用——只保留不暴露工具的基础行`,
      )
    }
  } else if (hasDisallow && restricted.restriction?.deny) {
    denySet = new Set(restricted.restriction.deny)
  }

  let baseRowsOut = []
  if (Array.isArray(opts.baseRows)) {
    let composed
    if (hasWhitelist) {
      composed = composeBaseRows(opts.baseRows, { allowSet, parentSet })
    } else if (denySet.size > 0) {
      composed = composeBaseRows(opts.baseRows, { denySet })
    } else {
      composed = composeBaseRows(opts.baseRows, {})
    }
    baseRowsOut = composed.rows
    for (const n of composed.notes) warnings.push(n)
  } else {
    warnings.push('base-composition-unavailable: 未取得宿主 baseRows（loader/preset 行不可得），工具行未生成')
  }

  // persona 行
  const personaText = readonly
    ? `${a.systemPrompt ?? ''}\n\n${readOnlyPromptBlock()}`
    : `${a.systemPrompt ?? ''}`
  // 包外身份子席 persona 是唯一 system 段（全局段被折叠），数字现跑只能走这条后缀；xx 身份走 identity-notes 段
  // 包外身份再接「新建文件前说明指令与路径」
  const personaWithFresh = prefix === 'xx' ? personaText : personaText + '\n' + FRESH_NUMBERS_LINE
  const personaWithScope = prefix === 'xx' ? personaWithFresh : personaWithFresh + '\n' + WRITE_SCOPE_LINE
  const personaConfig = { text: personaWithScope }
  if (prefix === 'xx') personaConfig.complete = false
  const personaRow = { id: 'persona', name: personaModuleName(opts), config: personaConfig }

  const rows = [personaRow, ...baseRowsOut]
  const presetId = `${prefix}/${neutral}`

  // 工具面白名单兜底行：只在「有显式白名单且映射后非空」时产。
  // 宿主 preset 行只能决定本 preset scope 注册哪些工具；profile 全局层与各 agent 自身 scope 的工具宿主照样给。
  // 本行让运行期（child/tools.js）按 agent 归属把同一份 allow 名单应用到 agent scope（restrict）并加执行前 guard。
  // allow 名单 = 映射后的白名单 ∪ 宿主行随带注册的同行伴生工具（如 tool-subagent-control 行无条件带出的
  // wait_agent / list_agents；interrupt_agent 仅在整行原样保留且 interrupt!==false 时算）。
  // 派席许可先算：tool-surface 行要把「只许派这些席」与「必须显式写 agent_preset」一并交给执行前 guard
  const allowed = allowedPresetsFor(a, [presetId], opts.neutralNames)
  if (hasWhitelist && allowSet !== null && allowSet.size > 0) {
    let surface = surfaceAllowList(allowSet, baseRowsOut)
    const excluded = SURFACE_TOOL_EXCLUDES[neutral] ?? []
    if (excluded.length) surface = surface.filter((t) => !excluded.includes(t))
    if (!STRUCTURED_OUTPUT_EXEMPT.has(a.agentType) && !surface.includes(STRUCTURED_OUTPUT_TOOL)) surface.push(STRUCTURED_OUTPUT_TOOL)
    const surfaceConfig = { allow: surface, presetId }
    // 席自述的 read 路径清单（frontmatter readAllow）原样透传；由 child/tools.js 在执行前按路径模式拒绝
    if (Array.isArray(a.readAllow) && a.readAllow.length > 0) surfaceConfig.readAllow = [...a.readAllow]
    // 写了 dispatchTargets 的席：subagent 调用必须显式带 agent_preset（宿主语义「省略=继承父席」，许可名单管不到省略）
    if (Array.isArray(a.dispatchTargets) && a.dispatchTargets.length > 0) {
      surfaceConfig.requireExplicitPreset = true
      if (allowed !== null) surfaceConfig.allowedPresets = [...allowed]
    }
    rows.push({
      id: TOOL_SURFACE_ROW_ID,
      name: toolsModuleName(opts),
      config: surfaceConfig,
    })
  }

  // model 行
  let modelState = 'inherit-or-unset'
  const modelVal = a.model
  if (modelVal !== null && modelVal !== undefined && modelVal !== '' && modelVal !== 'inherit') {
    const mapping = opts.modelMap && typeof opts.modelMap === 'object' ? opts.modelMap[modelVal] : undefined
    if (mapping && typeof mapping === 'object') {
      rows.push({
        id: 'model',
        name: '@deepseek-ai/dsh-agent-default-model',
        config: { provider: mapping.provider, model: mapping.model },
      })
      modelState = `mapped:${modelVal}`
    } else {
      modelState = `unmapped:${modelVal}`
      warnings.push(`model-unmapped: "${modelVal}" 未在 modelMap 中，不挂模型行`)
    }
  }

  const preset = {
    id: presetId,
    name: neutral,
    description: a.whenToUse ?? '',
    plugins: rows,
  }

  if (allowed === null) warnings.push(`dispatch-target-missing: ${neutral} 的 dispatchTargets ${JSON.stringify(a.dispatchTargets)} 在候选名单里一个都对不上，本次编译不产派席许可`)
  else injectAllowedAgentPresets(rows, allowed)

  const meta = {
    readonly,
    unconsumedKeys: Object.keys(a.unconsumed && typeof a.unconsumed === 'object' ? a.unconsumed : {}),
    sourceToolArgs,
    warnings,
    modelState,
  }
  return { preset, meta }
}

/** 批量编译：presets 与 metas 与输入一一对应；warnings 带 `<agentType>: ` 前缀；批内注入名单按来源分前缀 */
export function compileAgents(agents, opts = {}) {
  const list = Array.isArray(agents) ? agents : []
  const presets = []
  const neutralNames = neutralNameMap(list.map((agent) => agent?.agentType))
  const metas = []
  const warnings = []
  // 碰撞保险：归一名后两个定义同名 → 原名排序第二个起已加 -2/-3；此处记一行警告
  const collisionGroups = new Map()
  for (const raw of neutralNames.keys()) {
    const n = neutralName(raw)
    if (!collisionGroups.has(n)) collisionGroups.set(n, [])
    collisionGroups.get(n).push(raw)
  }
  for (const [np, raws] of collisionGroups) {
    if (raws.length > 1) warnings.push(`neutral-name-collision: 定义名归一后同名 ${np}（原名 ${[...raws].sort().join(', ')}）→ 原名排序第二个起加 -2/-3`)
  }
  for (const agent of list) {
    const compiled = compileAgentToPreset(agent, { ...opts, neutralNames })
    presets.push(compiled.preset)
    metas.push(compiled.meta)
    const label = neutralNames.get(agent?.agentType) ?? agent?.agentType ?? '?'
    for (const w of compiled.meta.warnings) warnings.push(`${label}: ${w}`)
  }
  const batchIds = presets.map((p) => p.id)
  presets.forEach((preset, i) => {
    const allowed = allowedPresetsFor(list[i], batchIds, neutralNames)
    if (allowed === null) warnings.push(`${neutralNames.get(list[i]?.agentType) ?? list[i]?.agentType ?? '?'}: dispatch-target-missing: dispatchTargets ${JSON.stringify(list[i]?.dispatchTargets)} 在批内一个都对不上，不并入派席许可`)
    else injectAllowedAgentPresets(preset.plugins, allowed)
  })
  return { presets, metas, warnings }
}
