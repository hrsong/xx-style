// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-agents/src/child/tools.js — preset 行插件：把本 preset 的工具面「白名单」落到宿主真身上
 *
 * 由 AgentPreset 组合行引用（缺省 file: URL；rowModuleBase 给定时为 '<base>/child-tools'）。
 *
 * 为什么不能只在 preset 自己的 ctx 里 restrict：
 *   - ctx.tools.restrict(filter) 只作用于「继承来的工具」，本 scope 自己注册的行（tool-fs、ask-user …）不在
 *     allow 名集里会整单抛「names unknown inherited tool」；
 *   - 真实 agent 的观察 scope 是 agent 自身（dsh-agent-loop 的 createScope(loopCtx, this)），它把本 preset
 *     scope 当父层继承下来。在 agent scope（agent.ctx.tools）上 restrict 才既合法又生效：preset 行注册的
 *     工具对 agent 而言是继承工具，profile 其它插件注册的全局工具也是继承工具，全被 allow 名单筛一遍。
 *   故 preset 绑定模式（config.presetId 在场）改为：
 *     1) 监听 agent/created（也补挂已存在的 agent），对属于本 preset 的 agent 调 agent.ctx.tools.restrict({allow})；
 *     2) 另挂一条 ctx.tools.guard：白名单外的工具一律拒绝执行——覆盖「注册在 agent 自身 scope 的工具」，
 *        这类工具不受 restrict 约束（restrict 只筛继承名，scope 自己的注册对自身可见）；
 *     3) agent/disposed 时撤掉该 agent 的 mask。
 *
 * 已知边界（如实，不夸大）：第 2 条是执行前拒绝，不改变模型在 tools 声明里「看得见」的名单——宿主把注册在
 * agent 自身 scope 的工具（如 dsh-cua 的 cua_run_code）当本 scope 注册，restrict 筛不掉，要它从声明里消失得
 * 宿主层在注册/投影处收口。
 *
 * 未知名剔除重试：allow 名来自静态别名表，个别名字可能在当前平台不在场（如非 win32 无 pwsh）。宿主 restrict
 * 对未知名整单抛错；这里把「在场性」交给 restrict 自己校验：报哪些不认识就剔哪些再试，剔到一项不剩才抛。
 * 兼容两种报错措辞：旧版 "names unknown global tool(s)" 与新版 "names unknown inherited tool(s)"。
 */
export const name = 'xx-style-agents-child-tools'
export const inject = ['tools']

const UNKNOWN_NAME_RE = /names unknown (?:global|inherited) tools?\b/
const UNKNOWN_NAMES_RE = /unknown (?:global|inherited) tools?((?:\s*"[^"]*"\s*,?)+)/

/** 从 restrict 的报错里取被拒的工具名：`tools.restrict() names unknown inherited tools "a", "b"` */
export function parseUnknownToolNames(errorMessage) {
  const msg = String(errorMessage ?? '')
  if (!UNKNOWN_NAME_RE.test(msg)) return null
  const m = msg.match(UNKNOWN_NAMES_RE)
  if (!m) return []
  return [...m[1].matchAll(/"([^"]*)"/g)].map((x) => x[1])
}

/**
 * 带剔除重试的 restrict。restrict 是宿主对「本 scope 真在场」的唯一权威。
 * @returns {{ dispose: Function, dropped: string[] }}
 */
export function restrictDroppingUnknown(tools, filter, log = () => {}) {
  let allow = Array.isArray(filter.allow) ? [...filter.allow] : undefined
  let deny = Array.isArray(filter.deny) ? [...filter.deny] : undefined
  const dropped = []
  for (let attempt = 0; attempt < 20; attempt++) {
    const f = {}
    if (allow !== undefined && allow.length) f.allow = allow
    if (deny !== undefined && deny.length) f.deny = deny
    if (!f.allow && !f.deny) {
      throw new Error(`xx-style-agents/child-tools: restrict 名字全部不在本 scope（被剔: ${dropped.join(', ') || '无'}），原配置 ${JSON.stringify(filter)}`)
    }
    try {
      const dispose = tools.restrict(f)
      if (dropped.length) log(`restrict 剔除本 scope 不认识的工具名: [${dropped.join(', ')}]（实际生效 ${JSON.stringify(f)}）`)
      return { dispose, dropped }
    } catch (e) {
      const unknown = parseUnknownToolNames(e?.message)
      if (unknown === null) throw e
      const set = new Set(unknown)
      // 防死循环：报错里没有新名字可剔就原样抛
      const before = JSON.stringify([allow, deny])
      if (allow !== undefined) allow = allow.filter((t) => !set.has(t))
      if (deny !== undefined) deny = deny.filter((t) => !set.has(t))
      for (const u of unknown) if (!dropped.includes(u)) dropped.push(u)
      if (JSON.stringify([allow, deny]) === before) throw e
    }
  }
  throw new Error('xx-style-agents/child-tools: restrict 剔除重试超上限（>20 次）')
}

/** 规范化 filter 输入：至少 allow/deny 一组非空数组 */
export function normalizeFilter(config) {
  const allow = Array.isArray(config?.allow) ? config.allow.filter((x) => typeof x === 'string' && x.trim() !== '') : undefined
  const deny = Array.isArray(config?.deny) ? config.deny.filter((x) => typeof x === 'string' && x.trim() !== '') : undefined
  if ((!allow || allow.length === 0) && (!deny || deny.length === 0)) {
    throw new Error('xx-style-agents/child-tools: config 需 allow 或 deny 至少一项非空数组（restrict 空 filter 会 fail，dsh-tools 契约：restrict({}) 是 no-op）')
  }
  return { allow, deny }
}

/** 单个 glob → 正则：`**` 跨目录、`*` 不跨 `/`、`?` 单字符；大小写不敏感（Windows 路径） */
export function globToRegExp(pattern) {
  let re = ''
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        re += '.*'
        i++
      } else re += '[^/]*'
    } else if (ch === '?') re += '[^/]'
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${re}$`, 'i')
}

/**
 * read 路径是否落在席自述的可读清单内。路径统一成 `/` 分隔；不含 `/` 的模式同时按文件名匹配（REQ.jsonl 即任何目录下的台账）。
 */
export function pathMatchesReadAllow(patterns, filePath) {
  const p = String(filePath ?? '').replace(/\\/g, '/')
  if (!p) return false
  const base = p.slice(p.lastIndexOf('/') + 1)
  for (const raw of Array.isArray(patterns) ? patterns : []) {
    if (typeof raw !== 'string' || raw.trim() === '') continue
    const pat = raw.trim().replace(/\\/g, '/')
    const re = globToRegExp(pat)
    if (re.test(p) || (!pat.includes('/') && re.test(base))) return true
  }
  return false
}

/** 本 agent 是否绑在本 preset 上：优先问 agentPresets.composedPreset(agent.ctx)，退回首段 header.agentPreset */
export function makePresetMatcher(ctx, presetId) {
  if (typeof presetId !== 'string' || presetId === '') return () => true
  return (agent) => {
    try {
      const registry = typeof ctx.get === 'function' ? ctx.get('agentPresets') : undefined
      if (registry && typeof registry.composedPreset === 'function') {
        const got = registry.composedPreset(agent?.ctx)
        if (typeof got === 'string') return got === presetId
      }
    } catch {
      /* 服务缺席或读失败 → 走 header 兜底 */
    }
    try {
      return agent?.session?.header?.agentPreset === presetId
    } catch {
      return false
    }
  }
}

export function apply(ctx, config = {}) {
  const { allow, deny } = normalizeFilter(config)
  const warn = (m) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') {
        ctx.logger.warn(m)
        return
      }
    } catch {
      /* 落回退 */
    }
    try {
      console.warn(m)
    } catch {
      /* 静默 */
    }
  }
  const filter = { ...(allow ? { allow } : {}), ...(deny ? { deny } : {}) }
  const presetId = typeof config.presetId === 'string' && config.presetId ? config.presetId : undefined

  // ---- 旧形态（无 presetId）：直接在本 scope 上 restrict（保持既有契约） ----
  if (!presetId) {
    const { dispose } = restrictDroppingUnknown(ctx.tools, filter, (m) => console.warn(`[xx-style-agents] ${m}`))
    return () => {
      try { dispose?.() } catch { /* 幂等 */ }
    }
  }

  const isOurs = makePresetMatcher(ctx, presetId)
  const masks = new Map() // Agent -> restrict disposer
  const offs = []
  const on = (ev, fn) => {
    try {
      if (typeof ctx?.on !== 'function') return
      const off = ctx.on(ev, fn)
      if (typeof off === 'function') offs.push(off)
    } catch (e) {
      warn(`[${name}] ${presetId}: 事件 ${ev} 监听失败: ${e?.message ?? e}`)
    }
  }

  const attach = (agent) => {
    if (!agent || masks.has(agent)) return
    if (!isOurs(agent)) return
    const tools = agent?.ctx?.tools
    if (!tools || typeof tools.restrict !== 'function') {
      warn(`[${name}] ${presetId}: agent 无 ctx.tools.restrict，工具面未收紧（不阻断）`)
      return
    }
    try {
      const { dispose, dropped } = restrictDroppingUnknown(tools, filter, (m) => warn(`[${name}] ${presetId}: ${m}`))
      masks.set(agent, dispose)
      // structured_output 只在带 schema 派出时才由宿主注册在子席 scope，缺席是常态不告警（见 compile.js STRUCTURED_OUTPUT_TOOL）
      const unexpected = dropped.filter((t) => t !== 'structured_output')
      if (unexpected.length) warn(`[${name}] ${presetId}: 未在场工具名已从 allow 剔除: [${unexpected.join(', ')}]（实际生效 ${JSON.stringify(filter)}）`)
    } catch (e) {
      warn(`[${name}] ${presetId}: agent scope restrict 未生效（${e?.message ?? e}）；该 agent 按原样继承工具（不阻断本次创建）`)
    }
  }
  const detach = (agent) => {
    const dispose = agent ? masks.get(agent) : undefined
    if (!dispose) return
    masks.delete(agent)
    try { dispose() } catch { /* 幂等 */ }
  }

  on('agent/created', (payload) => {
    attach(payload?.agent ?? payload)
    return undefined
  })
  on('agent/disposed', (payload) => detach(payload?.agent ?? payload))

  // 已存在的 agent 补挂（预设晚于 agent 创建注册的场景）
  try {
    const live = typeof ctx.get === 'function' ? ctx.get('agents') : undefined
    if (live && typeof live.list === 'function') for (const a of live.list()) attach(a)
  } catch {
    /* 服务缺席：只靠事件 */
  }

  // 执行前护栏：白名单外的工具拒绝执行（覆盖注册在 agent 自身 scope、restrict 筛不掉的工具）
  let guardOff
  // 席自述的参数级收窄（compile 从 frontmatter 透传；没写的席两项都为空 ⇒ 行为不变）
  const readAllow = Array.isArray(config.readAllow) ? config.readAllow.filter((p) => typeof p === 'string' && p.trim() !== '') : []
  const requireExplicitPreset = config.requireExplicitPreset === true
  const allowedPresets = Array.isArray(config.allowedPresets) ? config.allowedPresets.filter((p) => typeof p === 'string' && p.trim() !== '') : null
  const presetsLabel = allowedPresets && allowedPresets.length ? allowedPresets.join(', ') : '派席许可名单内的席'
  if (allow && allow.length && typeof ctx?.tools?.guard === 'function') {
    const allowSet = new Set(allow)
    const denySet = deny ? new Set(deny) : null
    try {
      guardOff = ctx.tools.guard((exec) => {
        if (!exec || typeof exec.name !== 'string') return undefined
        if (exec.agent && !isOurs(exec.agent)) return undefined
        const args = exec.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
        // 工具+参数模式①：read 只许读清单内路径（需求台账 / 验收判决 / 用户原话记录），源码与过程材料交给业务线或验收席
        if (exec.name === 'read' && readAllow.length) {
          const fp = typeof args.file_path === 'string' ? args.file_path : ''
          if (!pathMatchesReadAllow(readAllow, fp)) {
            return {
              reason: `[${name}] ${presetId}：客户经理席只读需求台账与验收判决，不读源码/过程材料：${fp || '（未给 file_path）'} 不在可读范围（要看的东西交给业务线或验收席）。可读：${readAllow.join('、')}`,
              info: { name: 'ToolNotAllowed', code: 'READ_PATH_DENIED' },
            }
          }
        }
        // 工具+参数模式②：派席必须显式 agent_preset——宿主「省略=继承父席预设」，许可名单只约束显式取值
        if (exec.name === 'subagent' && requireExplicitPreset) {
          const ap = typeof args.agent_preset === 'string' ? args.agent_preset.trim() : ''
          if (!ap) {
            return {
              reason: `[${name}] ${presetId}：派业务线必须显式 agent_preset（本席只许 ${presetsLabel}）；省略会继承本席预设、派出又一个本席子席。`,
              info: { name: 'ToolNotAllowed', code: 'PRESET_REQUIRED' },
            }
          }
          if (allowedPresets && !allowedPresets.includes(ap)) {
            return {
              reason: `[${name}] ${presetId}：agent_preset "${ap}" 不在本席派席许可内（只许 ${presetsLabel}）。`,
              info: { name: 'ToolNotAllowed', code: 'PRESET_NOT_ALLOWED' },
            }
          }
        }
        const ok = allowSet.has(exec.name) && !(denySet && denySet.has(exec.name))
        if (ok) return undefined
        return {
          reason: `[${name}] ${presetId} 的工具面只允许 ${[...allowSet].join(', ')}；${exec.name} 不在白名单，本次调用被拒绝。请改用白名单内的工具完成本席职责。`,
          info: { name: 'ToolNotAllowed', code: 'TOOL_SURFACE_DENIED' },
        }
      })
    } catch (e) {
      warn(`[${name}] ${presetId}: tools.guard 注册失败（${e?.message ?? e}）`)
    }
  }

  return () => {
    for (const off of offs.splice(0)) {
      try { off?.() } catch { /* 幂等 */ }
    }
    for (const dispose of masks.values()) {
      try { dispose?.() } catch { /* 幂等 */ }
    }
    masks.clear()
    try { guardOff?.() } catch { /* 幂等 */ }
  }
}
