// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * engine.mjs — 权限判定引擎：规则编译（四层）与判定序。
 *
 * 审批面已摘除；保留 deny 规则面与派发窗口守卫：本引擎只产 deny / allow 两种决策，不再产 ask。
 * 原产 ask 的位置（工具级/内容级 ask 规则命中、安全前置询问、模式默认无规则）一律
 * 「交宿主」——返回 decision=null 并在 trace 记 `host:*` 步；审批由 DSH 宿主原生机制接管
 * （宿主策略 ask → 官方卡；never → 宿主自行处理）。显式 ask 规则命中仍短路后续 allow 规则
 * （语义：用户要求「这条必须问」，allow 规则不得越过它），只是问的人换成宿主。
 *
 * 判定序（自顶向下）：
 *   1a 工具级 deny → 1b 工具级 ask（bypass-immune）→ 1c-1g 内容级 deny/ask 与安全前置 →
 *   2a bypass（带包装词底线闸）→ 2b 工具级 allow → 3 内容级 allow → 4 模式默认；
 *   dontAsk 在默认分支拒绝、plan 只读放行/写面-shell 拒绝/其余交宿主；原 ask 位一律交宿主。
 */
import path from 'node:path'
import { resolveUserHome } from './home.mjs'
import {
  parsePermissionRuleText,
  ruleNamesCalledTool,
  parseShellPermissionRule,
  withoutHashCommentLines,
  stripRedirections,
  splitShellCommands,
  bashRulesForCommand,
  pathRuleForFile,
  looksLikeWindowsPathTrick,
  autoEditTargetsProtectedPath,
} from './rules.mjs'

export const SOURCE_TO_DSH_TOOL_ALIASES = {
  Read: ['read'],
  Grep: ['grep'],
  Glob: ['glob'],
  Bash: ['bash', 'pwsh'],
  Edit: ['edit', 'write'],
  Write: ['write'],
  WebFetch: ['web_fetch'],
  WebSearch: ['web_search'],
  Agent: ['subagent'],
  Task: ['subagent'],
  TodoWrite: ['todo_write'],
  NotebookEdit: ['NotebookEdit'],
}

export const DSH_STRUCTURED_WRITE_TOOLS = ['write', 'edit']
export const DSH_READONLY_TOOLS = ['glob', 'grep', 'todo_write']

const LAYER_ORDER = ['session', 'policy', 'local', 'project', 'user']
const LAYER_LABELS = {
  session: 'session',
  policy: 'policySettings',
  local: 'localSettings',
  project: 'projectSettings',
  user: 'userSettings',
  settings: 'settings',
}

const REVERSE_ALIAS = (() => {
  const m = new Map()
  for (const [source, list] of Object.entries(SOURCE_TO_DSH_TOOL_ALIASES)) {
    for (const d of list) if (!m.has(d)) m.set(d, source)
  }
  return m
})()

function isWithinDir(dir, p) {
  const rel = path.relative(path.resolve(dir), path.resolve(p))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 副作用分类：readonly（声明只读）| read | write | shell | other */
export function sideEffectClassOf(dshName, sideEffectOf) {
  if (typeof sideEffectOf === 'function') {
    try {
      const decl = sideEffectOf(dshName)
      if (decl && decl.readOnly === true) return 'readonly'
    } catch {
      /* 声明读取异常忽略 */
    }
  }
  if (DSH_READONLY_TOOLS.includes(dshName) || dshName === 'read' || dshName === 'web_fetch' || dshName === 'web_search') {
    return 'read'
  }
  if (DSH_STRUCTURED_WRITE_TOOLS.includes(dshName) || dshName === 'applyPatch' || dshName === 'apply_patch') {
    return 'write'
  }
  if (dshName === 'bash' || dshName === 'pwsh') return 'shell'
  return 'other'
}

/** 把四层的 permissions 编译成规则集合（ask 规则仍读入：命中即短路后续 allow、交宿主审批） */
export function compileRules(cfg) {
  const notes = []
  const rules = {
    toolDeny: [],
    toolAsk: [],
    toolAllow: [],
    allow: [],
    deny: [],
    ask: [],
    content: { deny: new Map(), ask: new Map(), allow: new Map() },
  }

  const addRule = (kind, raw, label) => {
    if (typeof raw !== 'string' || !raw.trim()) return
    const parsed = parsePermissionRuleText(raw)
    const sourceName = parsed.toolName
    if (!sourceName) return
    const content = parsed.ruleContent
    if (sourceName === 'Bash' && typeof content === 'string' && /^prompt\s*:/.test(content)) {
      notes.push(`prompt-rule-unsupported: ${raw.trim()} —— Bash(prompt: …) 规则暂不支持，已拒载`)
      return
    }
    const entry = {
      sourceName,
      raw: raw.trim(),
      ruleContent: content,
      layerLabel: label,
      source: label,
      dshNames: SOURCE_TO_DSH_TOOL_ALIASES[sourceName] ?? [sourceName],
    }
    // 聚合列表（供观察/测试：rules.allow / rules.deny / rules.ask，每条带 source）
    rules[kind].push(entry)
    if (content === undefined) {
      const target = kind === 'deny' ? rules.toolDeny : kind === 'ask' ? rules.toolAsk : rules.toolAllow
      target.push(entry)
    } else {
      const bucket = rules.content[kind]
      if (!bucket.has(sourceName)) bucket.set(sourceName, [])
      bucket.get(sourceName).push(entry)
    }
  }

  const src = cfg && typeof cfg.perSource === 'object' ? cfg.perSource : null
  let anyLayer = false
  if (src) {
    for (const key of LAYER_ORDER) {
      const perms = src[key]?.permissions
      if (!perms || typeof perms !== 'object') continue
      anyLayer = true
      const label = LAYER_LABELS[key]
      for (const raw of Array.isArray(perms.deny) ? perms.deny : []) addRule('deny', raw, label)
      for (const raw of Array.isArray(perms.ask) ? perms.ask : []) addRule('ask', raw, label)
      for (const raw of Array.isArray(perms.allow) ? perms.allow : []) addRule('allow', raw, label)
    }
  }
  if (!anyLayer) {
    const perms = cfg?.settings?.permissions
    if (perms && typeof perms === 'object') {
      for (const raw of Array.isArray(perms.deny) ? perms.deny : []) addRule('deny', raw, 'settings')
      for (const raw of Array.isArray(perms.ask) ? perms.ask : []) addRule('ask', raw, 'settings')
      for (const raw of Array.isArray(perms.allow) ? perms.allow : []) addRule('allow', raw, 'settings')
    }
  }
  return { rules, notes }
}

function normalizeCommandToken(tok) {
  let t = String(tok ?? '').trim()
  t = t.replace(/^['"]+/, '').replace(/['"]+$/, '')
  t = t.replace(/^\\+/, '')
  if (process.platform === 'win32') {
    t = t.toLowerCase()
    if (t.endsWith('.exe')) t = t.slice(0, -4)
  }
  return t
}

const GUARD_WRAPPERS = new Set(['env', 'sudo', 'command', 'exec', 'xargs', 'time', 'nohup', 'nice', 'timeout', 'builtin', 'doas'])

/** bypass 底线闸：包装词/引号/后缀归一后若命中 deny 规则的显式命令名 → 触发 ask */
export function wrappedDeniedCommandGuard(ruleTable, cmd) {
  let entries
  if (Array.isArray(ruleTable)) entries = ruleTable
  else if (ruleTable instanceof Map) entries = [...ruleTable.keys()].map((k) => ({ ruleContent: k }))
  else if (ruleTable && typeof ruleTable === 'object') entries = Object.keys(ruleTable).map((k) => ({ ruleContent: k }))
  else entries = []

  const names = new Set()
  for (const e of entries) {
    const content = typeof e === 'string' ? e : e?.ruleContent
    if (typeof content !== 'string') continue
    const parsed = parseShellPermissionRule(content)
    const text = parsed.type === 'prefix' ? parsed.prefix : parsed.type === 'exact' ? parsed.command : parsed.pattern
    const first = String(text).trim().split(/\s+/)[0] ?? ''
    if (!first || first.includes('*')) continue
    const n = normalizeCommandToken(first)
    if (n) names.add(n)
  }
  if (names.size === 0) return { triggered: false, reason: null }

  const split = splitShellCommands(withoutHashCommentLines(String(cmd ?? '')))
  const subcommands = split.commands.length ? split.commands : [String(cmd ?? '').trim()]
  for (const sub of subcommands) {
    const toks = []
    const re = /"([^"]*)"|'([^']*)'|(\S+)/g
    let m
    while ((m = re.exec(sub))) toks.push(m[1] ?? m[2] ?? m[3])
    if (toks.length === 0) continue
    const first = normalizeCommandToken(toks[0])
    if (names.has(first)) {
      return {
        triggered: true,
        reason: `bypass guard：命令词 "${first}" 命中 deny 规则的显式命令名（包装/引号/后缀归一后）；bypass 模式不放行该形态，请改用直接命令并走常规审批`,
      }
    }
    if (GUARD_WRAPPERS.has(first)) {
      let idx = 1
      while (idx < toks.length) {
        const t = toks[idx]
        if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
          idx++
          continue
        }
        if (t.startsWith('-')) {
          idx++
          continue
        }
        break
      }
      if (idx < toks.length) {
        const inner = normalizeCommandToken(toks[idx])
        if (names.has(inner)) {
          return {
            triggered: true,
            reason: `bypass guard：包装词 "${first}" 下的命令 "${inner}" 命中 deny 规则的显式命令名；bypass 模式不放行包装形态，请改用直接命令并走常规审批`,
          }
        }
      }
    }
  }
  return { triggered: false, reason: null }
}

function toPathRuleList(entries, workdir) {
  return entries.map((e) => ({
    pattern: e.ruleContent,
    payload: e,
    sourceRoot: workdir,
  }))
}

function firstString(...vals) {
  for (const v of vals) if (typeof v === 'string' && v) return v
  return ''
}

/** 编译判定引擎：返回 {home, notes, rules, judge(call, st)} */
export function compileEngine(cfg, opts = {}) {
  const { rules, notes } = compileRules(cfg)
  const home = path.resolve(opts.home ?? resolveUserHome())
  const sideEffectOf = typeof opts.sideEffectOf === 'function' ? opts.sideEffectOf : null
  const cfgWorkdir = typeof cfg?.workdir === 'string' ? cfg.workdir : undefined

  function judge(call, st = {}) {
    const name = typeof call?.name === 'string' ? call.name : String(call?.name ?? '')
    const args = call?.arguments && typeof call.arguments === 'object' && !Array.isArray(call.arguments) ? call.arguments : {}
    const mode = typeof st.mode === 'string' ? st.mode : 'default'
    const workdir = path.resolve(st.workdir ?? cfgWorkdir ?? process.cwd())
    const trace = { steps: [], allowedBy: undefined }
    const step = (s) => trace.steps.push(s)
    const allow = (by) => {
      trace.allowedBy = by
      step(`allow:${by}`)
      return { decision: null, trace }
    }
    const deny = (reason, extra = {}) => {
      step(`deny:${reason}`)
      return { decision: { kind: 'deny', reason, ...extra }, trace }
    }
    // 交宿主：不产 ask（decision=null 即放行到宿主管线，由宿主原生审批决定）。
    const deferToHost = (reason) => {
      trace.allowedBy = 'host-approval'
      step(`host:${reason}`)
      return { decision: null, trace }
    }
    const ref = (e) => `[rule: ${e.raw} @${e.layerLabel}]`

    const sourceName = REVERSE_ALIAS.get(name) ?? name
    const contentOf = (kind, source) => rules.content[kind].get(source) ?? []
    const toolMatches = (e) => {
      if (e.sourceName.startsWith('mcp__')) return ruleNamesCalledTool({ toolName: e.sourceName }, name)
      return e.dshNames.includes(name) || e.sourceName === name
    }

    // ---- 1a 工具级 deny ----
    for (const e of rules.toolDeny) {
      if (toolMatches(e)) return deny(`工具 "${name}" 被权限规则拒绝（denied）${ref(e)}`, { rule: e.raw })
    }
    // ---- 1b 工具级 ask（短路后续 allow；问的人是宿主）----
    for (const e of rules.toolAsk) {
      if (toolMatches(e)) return deferToHost(`工具 "${name}" 命中 ask 规则，交宿主审批 ${ref(e)}`)
    }

    // ---- 1c-1g 内容级 deny / ask / 安全前置 ----
    let bashCommand = ''
    let filePath = ''
    if (sourceName === 'Bash') {
      bashCommand = firstString(args.command, args.cmd)
      const denyEntries = contentOf('deny', 'Bash')
      const denyMap = new Map(denyEntries.map((e) => [e.ruleContent, e]))
      const denyHits = bashRulesForCommand(denyMap, bashCommand, 'prefix', { stripAllEnvVars: true, compoundCheck: false })
      if (denyHits.length) {
        const e = denyHits[0].payload
        return deny(`命令被 Bash 权限规则拒绝（denied）：${bashCommand} ${ref(e)}`, { rule: e.raw })
      }
      const askEntries = contentOf('ask', 'Bash')
      const askMap = new Map(askEntries.map((e) => [e.ruleContent, e]))
      const askHits = bashRulesForCommand(askMap, bashCommand, 'prefix', { stripAllEnvVars: true, compoundCheck: false })
      if (askHits.length) {
        const e = askHits[0].payload
        return deferToHost(`命令命中 ask 规则，交宿主审批：${bashCommand} ${ref(e)}`)
      }
      const split = splitShellCommands(withoutHashCommentLines(bashCommand))
      if (!split.reliable) {
        if (mode === 'bypassPermissions') {
          return deny(
            '命令包含无法可靠分析的 shell 结构（$()/反引号/子 shell/花括号组）：分析器判为 unreliable/unsafe，bypass 模式下拒绝执行',
          )
        }
        return deferToHost('命令包含无法可靠分析的 shell 结构（$()/反引号/子 shell/花括号组，unreliable/unsafe）')
      }
      const redirects = stripRedirections(bashCommand)
      for (const t of redirects.targets) {
        if (looksLikeWindowsPathTrick(t)) {
          return deferToHost(`重定向目标路径形态可疑（suspicious Windows path）：${t}`)
        }
        const abs = path.isAbsolute(t) ? path.resolve(t) : path.resolve(workdir, t)
        if (!isWithinDir(workdir, abs)) {
          return deferToHost(`重定向目标位于工作目录之外：${t}`)
        }
      }
    } else if (sourceName === 'WebFetch') {
      const url = firstString(args.url)
      let host = null
      try {
        host = new URL(url).hostname.toLowerCase()
      } catch {
        host = null
      }
      const denyEntries = contentOf('deny', 'WebFetch')
      let residualDeny = null
      for (const e of denyEntries) {
        const c = String(e.ruleContent ?? '')
        if (c.startsWith('domain:')) {
          const domain = c.slice('domain:'.length).trim().toLowerCase()
          if (host && host === domain) {
            return deny(`WebFetch 被域名权限规则拒绝（denied）：${host} ${ref(e)}`, { rule: e.raw })
          }
        } else if (!residualDeny) {
          residualDeny = e
        }
      }
      if (residualDeny) {
        return deny(`WebFetch 非 domain: 形态的内容规则无法精确求值，按 fail-closed 拒绝 ${ref(residualDeny)}`, {
          rule: residualDeny.raw,
        })
      }
      const askEntries = contentOf('ask', 'WebFetch')
      let residualAsk = null
      for (const e of askEntries) {
        const c = String(e.ruleContent ?? '')
        if (c.startsWith('domain:')) {
          const domain = c.slice('domain:'.length).trim().toLowerCase()
          if (host && host === domain) {
            return deferToHost(`WebFetch 访问 ${host} 命中 ask 规则，交宿主审批 ${ref(e)}`)
          }
        } else if (!residualAsk) {
          residualAsk = e
        }
      }
      if (residualAsk) {
        return deferToHost(`WebFetch 非 domain: 形态的内容规则无法精确求值，交宿主审批 ${ref(residualAsk)}`)
      }
    } else if (sourceName === 'Read' || sourceName === 'Edit') {
      filePath = firstString(args.file_path, args.path, args.filePath)
      if (filePath && looksLikeWindowsPathTrick(filePath)) {
        return deferToHost(`路径形态可疑（suspicious Windows path）：${filePath}`)
      }
      if (sourceName === 'Edit' && filePath && autoEditTargetsProtectedPath(filePath)) {
        return deferToHost(`危险路径（safetyCheck），交宿主审批：${filePath}`)
      }
      const denyEntries = contentOf('deny', sourceName)
      if (filePath && denyEntries.length) {
        const hit = pathRuleForFile(filePath, toPathRuleList(denyEntries, workdir), { home, cwd: workdir })
        if (hit) {
          return deny(
            `${sourceName === 'Read' ? '读取' : '修改'}被路径权限规则拒绝（denied）：${filePath} ${ref(hit.payload)}`,
            { rule: hit.payload.raw },
          )
        }
      }
      const askEntries = contentOf('ask', sourceName)
      if (filePath && askEntries.length) {
        const hit = pathRuleForFile(filePath, toPathRuleList(askEntries, workdir), { home, cwd: workdir })
        if (hit) {
          return deferToHost(`${sourceName === 'Read' ? '读取' : '修改'}路径命中 ask 规则，交宿主审批：${filePath} ${ref(hit.payload)}`)
        }
      }
    } else if (sourceName === 'Agent') {
      const subject = firstString(args.type, args.agentType, args.agent_type, args.preset, args.subagent_type)
      for (const e of contentOf('deny', 'Agent')) {
        const c = String(e.ruleContent ?? '')
        if (c === '*' || c === subject) {
          return deny(`子代理类型 "${subject}" 被权限规则拒绝（denied）${ref(e)}`, { rule: e.raw })
        }
      }
      for (const e of contentOf('ask', 'Agent')) {
        const c = String(e.ruleContent ?? '')
        if (c === '*' || c === subject) {
          return deferToHost(`子代理类型 "${subject}" 命中 ask 规则，交宿主审批 ${ref(e)}`)
        }
      }
    } else if (!['bash', 'pwsh'].includes(name) && sourceName !== 'WebFetch' && sourceName !== 'Read' && sourceName !== 'Edit' && sourceName !== 'Agent') {
      for (const kind of ['deny', 'ask']) {
        for (const e of contentOf(kind, sourceName)) {
          if (kind === 'deny') {
            return deny(`工具 "${name}" 的内容规则形态无法精确求值，按 fail-closed 拒绝（deny） ${ref(e)}`, { rule: e.raw })
          }
          return deferToHost(`工具 "${name}" 的内容规则形态无法精确求值，交宿主审批 ${ref(e)}`)
        }
      }
    }

    // ---- 2a bypass ----
    // 包装词底线闸：bypass 模式下宿主不审批，「强制 ask」无处可问，
    // 唯一能守住 deny 规则显式命令名的形态是 deny——故命中即 deny（文案给出一步可达出路）。
    if (mode === 'bypassPermissions') {
      if (sourceName === 'Bash') {
        const guard = wrappedDeniedCommandGuard(contentOf('deny', 'Bash'), bashCommand)
        if (guard.triggered) return deny(guard.reason)
      }
      return allow('mode:bypassPermissions')
    }

    // ---- 2b 工具级 allow ----
    for (const e of rules.toolAllow) {
      if (toolMatches(e)) return allow(`rule:${e.raw}`)
    }

    // ---- 3 内容级 allow ----
    if (sourceName === 'Bash') {
      const allowEntries = contentOf('allow', 'Bash')
      const allowMap = new Map(allowEntries.map((e) => [e.ruleContent, e]))
      const hits = bashRulesForCommand(allowMap, bashCommand, 'prefix', { stripAllEnvVars: false, compoundCheck: true })
      if (hits.length) {
        const e = hits[0].payload
        return allow(`rule:${e.raw}`)
      }
    } else if (sourceName === 'WebFetch') {
      const url = firstString(args.url)
      let host = null
      try {
        host = new URL(url).hostname.toLowerCase()
      } catch {
        host = null
      }
      for (const e of contentOf('allow', 'WebFetch')) {
        const c = String(e.ruleContent ?? '')
        if (!c.startsWith('domain:')) continue
        const domain = c.slice('domain:'.length).trim().toLowerCase()
        if (host && host === domain) return allow(`rule:${e.raw}`)
      }
    } else if (sourceName === 'Read' || sourceName === 'Edit') {
      const allowEntries = contentOf('allow', sourceName)
      if (filePath && allowEntries.length) {
        const hit = pathRuleForFile(filePath, toPathRuleList(allowEntries, workdir), { home, cwd: workdir })
        if (hit) return allow(`rule:${hit.payload.raw}`)
      }
    } else if (sourceName === 'Agent') {
      const subject = firstString(args.type, args.agentType, args.agent_type, args.preset, args.subagent_type)
      for (const e of contentOf('allow', 'Agent')) {
        const c = String(e.ruleContent ?? '')
        if (c === '*' || c === subject) return allow(`rule:${e.raw}`)
      }
    }

    // ---- 4 模式默认 ----
    const effClass = sideEffectClassOf(name, sideEffectOf)
    step(`mode-default:${mode}:${effClass}`)

    if (mode === 'plan') {
      if (effClass === 'write' || effClass === 'shell') {
        return deny(
          `plan 模式只允许只读操作：${effClass === 'shell' ? 'shell 命令' : '写入类工具'}被禁止（deny）`,
        )
      }
      if (effClass === 'readonly') return allow('decl:readonly')
      if (effClass === 'read') {
        if (name === 'read') {
          const abs = filePath ? (path.isAbsolute(filePath) ? filePath : path.resolve(workdir, filePath)) : null
          if (abs && isWithinDir(workdir, abs)) return allow('mode:plan-read')
          return deferToHost(`plan 模式读取工作目录之外的文件：${filePath || '（无路径）'}`)
        }
        return allow('mode:plan-read')
      }
      return deferToHost(`plan 模式下未知声明工具 "${name}"（无副作用声明）`)
    }

    if (mode === 'dontAsk') {
      return deny(`dontAsk 模式下无预先批准的允许规则 → 拒绝（deny by dontAsk policy）：${name}`)
    }

    if (mode === 'acceptEdits') {
      if (effClass === 'write') {
        const abs = filePath ? (path.isAbsolute(filePath) ? filePath : path.resolve(workdir, filePath)) : null
        if (abs && isWithinDir(workdir, abs)) return allow('mode:acceptEdits')
        return deferToHost(`acceptEdits：写入目标不在工作目录内：${filePath || '（无路径）'}`)
      }
    }

    if (effClass === 'write') {
      return deferToHost(`默认模式下写入类工具 "${name}" 无规则命中`)
    }
    if (effClass === 'readonly') return allow('decl:readonly')
    if (effClass === 'read') {
      if (name === 'read') {
        const abs = filePath ? (path.isAbsolute(filePath) ? filePath : path.resolve(workdir, filePath)) : null
        if (abs && isWithinDir(workdir, abs)) return allow('mode:read-inside-workdir')
        return deferToHost(`读取目标在工作目录之外且无规则命中：${filePath || '（无路径）'}`)
      }
      if (name === 'web_fetch' || name === 'web_search') {
        return deferToHost(`默认模式下 "${name}" 无规则命中`)
      }
      return allow('mode:readonly-tool')
    }
    return deferToHost(`默认模式下工具 "${name}" 无规则命中`)
  }

  return { home, notes, rules, judge }
}
