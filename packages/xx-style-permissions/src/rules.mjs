// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * rules.mjs — 权限规则解析与匹配原语：
 *   规则串解析（工具级/内容级）、MCP 名匹配、shell 规则三态与通配匹配、
 *   shell 剥层（注释/env/wrapper/重定向/复合命令）、路径规则与危险路径、Windows 可疑路径形态。
 */

const POSIX_WS = /\s/

function escapeRegex(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** legacy 工具名归一：Task → Agent */
export function canonicalToolAlias(name) {
  return name === 'Task' ? 'Agent' : name
}

/**
 * 规则串拆成「工具名 + 括号里的内容」。
 * - 两端去空白；空串 → {toolName:''}。
 * - 没有括号、或首个 '(' 不在开头之后、或与它配对的 ')' 不是整串最后一个字符、或括号前没有工具名：
 *   整串当工具名（走 legacy 归一）。
 * - 括号里为空或恰为 '*' → 只有工具名；否则括号里的 \ ( \) 还原成字面括号后作为 ruleContent。
 * 括号配对时跳过反斜杠后的一个字符，并计入嵌套括号。
 */
export function parsePermissionRuleText(rawRule) {
  const line = String(rawRule ?? '').trim()
  if (line.length === 0) return { toolName: '' }
  const asBareTool = () => ({ toolName: canonicalToolAlias(line) })
  const firstParen = line.indexOf('(')
  if (firstParen < 1) return asBareTool()
  // 反向核对：括号内容必须包到整串末尾，先找出与第一个 '(' 配对的 ')'（嵌套计数，反斜杠保护后一字符）
  let depth = 0
  let partner = -1
  let cursor = firstParen
  while (cursor < line.length) {
    const symbol = line.charAt(cursor)
    if (symbol === '\\') {
      cursor += 2
      continue
    }
    if (symbol === '(') depth += 1
    else if (symbol === ')') {
      depth -= 1
      if (depth === 0) {
        partner = cursor
        break
      }
    }
    cursor += 1
  }
  if (partner !== line.length - 1) return asBareTool()
  const label = line.slice(0, firstParen).trim()
  if (label.length === 0) return asBareTool()
  // 括号内的 \\( 与 \\) 还原成字面括号
  const inner = line.slice(firstParen + 1, partner).replace(/\\([()])/g, (whole, bracket) => bracket)
  if (inner.length === 0 || inner === '*') return { toolName: canonicalToolAlias(label) }
  return { toolName: canonicalToolAlias(label), ruleContent: inner }
}

/** MCP 工具名拆解：mcp__srv / mcp__srv__tool / 非 MCP → null */
export function splitMcpReference(name) {
  if (typeof name !== 'string' || !name.startsWith('mcp__')) return null
  const rest = name.slice('mcp__'.length)
  if (!rest) return null
  const idx = rest.indexOf('__')
  if (idx < 0) return { serverName: rest, toolName: undefined }
  const serverName = rest.slice(0, idx)
  if (!serverName) return null
  return { serverName, toolName: rest.slice(idx + 2) }
}

/**
 * 规则里的工具名是否指向被调用的工具。
 * 规则名以 mcp__ 开头：双方都要能拆成 MCP 名且服务器相同；规则未限定具体工具
 * （没写工具名、或写 '*' / 空串）即匹配该服务器全部工具，否则工具名须相等。
 * 其余：两边都做 legacy 归一后比较。
 */
export function ruleNamesCalledTool(spec, calledToolName) {
  if (!spec || typeof spec !== 'object' || typeof calledToolName !== 'string') return false
  const ruleName = String(spec.toolName ?? '')
  // 两套互不相交的命名协议：普通工具名走归一后全等；mcp__ 前缀走服务器/工具名两段比对
  if (!ruleName.startsWith('mcp__')) return canonicalToolAlias(ruleName) === canonicalToolAlias(calledToolName)
  const wanted = splitMcpReference(ruleName)
  const actual = splitMcpReference(String(calledToolName))
  if (!wanted || !actual) return false
  if (wanted.serverName !== actual.serverName) return false
  // 规则没限定具体工具（没写、空串、'*'）= 该服务器全部工具
  const openEnded = wanted.toolName === undefined || wanted.toolName === '' || wanted.toolName === '*'
  return openEnded || actual.toolName === wanted.toolName
}

/** 从规则串提取前缀（'Bash(git:*)' → 'git'），非前缀形态返回 null */
export function prefixNamedByRule(ruleInput) {
  const held = ruleInput && typeof ruleInput === 'object' ? ruleInput.ruleContent : parsePermissionRuleText(ruleInput).ruleContent
  if (typeof held !== 'string' || held === '') return null
  const stem = held.length - 2
  if (held.substring(stem) !== ':*') return null
  return held.substring(0, stem).trim()
}

/** 规则内容里有没有「没被反斜杠转义的 *」。只要以 `:*` 结尾（前缀形态）就不算通配，不再往前看。 */
export function containsLooseStar(source) {
  const text = String(source ?? '')
  if (text.endsWith(':*')) return false
  // 成对抹掉「反斜杠 + 其后一个字符」，剩下的星就都没有转义保护
  const unguarded = text.replace(/\\[\s\S]/g, '')
  return unguarded.includes('*')
}

/**
 * 带星号的规则串对命令串的匹配。
 * - `\x`（x 任意字符）表示字面 x；未转义的 `*` 匹配任意串（含换行）。
 * - 规则恰含一个星且以「 空格+星」结尾时，这一段对命令可省略（'tool *' 同时匹配 'tool' 与 'tool run'）。
 * - ignoreCase 为 true 时不分大小写；正则拼不出（不会发生于正常输入）时按不匹配处理。
 */
export function starPatternMatches(rule, cmd, ignoreCase = false) {
  // 先把规则切成「字面段 | 星号 | 字面段 | 星号 | … | 字面段」的序列，再直接对命令做双指针匹配（不编译正则）
  const pat = String(rule ?? '')
  const pieces = []
  let literal = ''
  let cursor = 0
  while (cursor < pat.length) {
    const glyph = pat.charAt(cursor)
    cursor += 1
    if (glyph === '*') {
      pieces.push(literal, STAR)
      literal = ''
      continue
    }
    if (glyph === '\\' && cursor < pat.length) {
      literal += pat.charAt(cursor)
      cursor += 1
      continue
    }
    literal += glyph
  }
  pieces.push(literal)
  const fold = (s) => (ignoreCase ? s.toLowerCase() : s)
  const target = fold(String(cmd ?? ''))
  // 特例（沿用既有口径）：恰一个星且首段以空格收尾时，这个星连同它后面的字面段一并省去，
  // 改判「命令 == 首段去尾空格 + 末段」或「命令以它加一个空格开头」
  const optionalTail = pieces.length === 3 && pieces[1] === STAR && pieces[0].endsWith(' ')
  if (optionalTail) {
    const bare = fold(pieces[0].slice(0, -1)) + fold(pieces[2])
    return target === bare || target.startsWith(bare + ' ')
  }
  const wanted = pieces.map((piece) => (piece === STAR ? STAR : fold(piece)))
  return wildcardWalk(wanted, target)
}

const STAR = Symbol('star')

/** 双指针通配行走：字面段须按序原样出现，星号吞掉任意长度文本（可回溯） */
function wildcardWalk(wanted, target) {
  let w = 0
  let t = 0
  let lastStar = -1
  let retryAt = 0
  while (t < target.length) {
    const piece = wanted[w]
    if (piece !== STAR && piece !== undefined && piece !== '' && target.startsWith(piece, t)) {
      t += piece.length
      w++
    } else if (piece === '') {
      w++
    } else if (piece === STAR) {
      lastStar = w
      retryAt = t
      w++
    } else if (lastStar >= 0) {
      w = lastStar + 1
      retryAt++
      t = retryAt
    } else {
      return false
    }
  }
  while (wanted[w] === STAR || wanted[w] === '') w++
  return w === wanted.length
}

/** 规则内容属于哪种形态：'x:*' → prefix；含通配 → wildcard；否则 exact */
function shellRuleShape(c) {
  if (c.endsWith(':*')) return 'prefix'
  return containsLooseStar(c) ? 'wildcard' : 'exact'
}

/** shell 规则三态解析 */
export function parseShellPermissionRule(ruleContent) {
  const c = String(ruleContent ?? '').trim()
  switch (shellRuleShape(c)) {
    case 'prefix':
      return { type: 'prefix', prefix: c.slice(0, c.length - 2).trim() }
    case 'wildcard':
      return { type: 'wildcard', pattern: c }
    default:
      return { type: 'exact', command: c }
  }
}

/** 去掉整行 # 注释（行内 # 保留）；剩余行用 \n 接回并去首尾空白 */
export function withoutHashCommentLines(script) {
  const survivors = []
  for (const oneLine of String(script ?? '').split(/\r?\n/)) {
    if (oneLine.trimStart().charAt(0) !== '#') survivors.push(oneLine)
  }
  return survivors.join('\n').trim()
}

const PLAIN_ENV_VALUE = /^[A-Za-z0-9_\-.,:/@%+=]*$/
const ASSIGNMENT_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/

function isSafeEnvValue(value) {
  return PLAIN_ENV_VALUE.test(value)
}

/**
 * 反复剥除开头的 `名字=值` 赋值（最多 32 轮），返回剩下的命令。
 * 值只允许空串或 [A-Za-z0-9_\-.,:/@%+=]；遇到含其它字符的值（如 $(id)、带引号）即停、原样保留。
 */
export function dropLeadingAssignments(script) {
  let rest = String(script ?? '').trim()
  for (let round = 0; round < 32; round++) {
    // 手工切三段：'=' 之前是名字，'=' 到第一处空白之间是值，空白之后是余下的命令
    const mark = rest.indexOf('=')
    const gap = rest.search(/\s/)
    const name = mark > 0 ? rest.slice(0, mark) : ''
    const value = mark > 0 && gap > mark ? rest.slice(mark + 1, gap) : '\u0000'
    if (gap < 0 || !ASSIGNMENT_NAME.test(name) || !isSafeEnvValue(value)) break
    rest = rest.slice(gap).trimStart()
  }
  return rest
}

const SAFE_WRAPPER_TOKEN = /^[A-Za-z0-9_\-.,:/@%+=]+$/
const DURATION_ARGUMENT = /^\d+(?:\.\d+)?[smhd]?$/
const MAX_WRAPPER_ROUNDS = 16
// 各 handler 的入参是 wrapper 之后的余文；返回 null = 后面没有命令了（停）；
// 返回 BAIL = 参数形态不够安全，整条命令原样保留；否则返回 { rest: 剥掉这一层后的命令 }
const BAIL = Symbol('bail')
const tokenize = (rest) => rest.split(/\s+/).filter(Boolean)

/** nohup / time：后面只要还有命令就直接去掉这一层（余文原样，不改内部空白） */
function bareLeader(rest) {
  return rest ? { rest } : null
}

/** nice：可带 -N / 安全旗标；-n 须跟一个安全值 */
function niceLeader(rest) {
  const words = tokenize(rest)
  let at = 0
  while (at < words.length) {
    const word = words[at]
    if (/^-\d+$/.test(word)) {
      at++
    } else if (word.startsWith('-') && SAFE_WRAPPER_TOKEN.test(word)) {
      if (word !== '-n') {
        at++
        continue
      }
      if (at + 1 >= words.length || !SAFE_WRAPPER_TOKEN.test(words[at + 1])) return BAIL
      at += 2
    } else {
      break
    }
  }
  if (at >= words.length) return BAIL
  return { rest: words.slice(at).join(' ') }
}

/** timeout：先吃安全旗标（-k/-s/--kill-after/--signal 各跟一个安全值），再吃时长，剩下的才是命令 */
function timeoutLeader(rest) {
  const words = tokenize(rest)
  let at = 0
  while (at < words.length && words[at].startsWith('-')) {
    const word = words[at]
    if (!SAFE_WRAPPER_TOKEN.test(word)) return BAIL
    const takesValue = word === '-k' || word === '-s' || word === '--kill-after' || word === '--signal'
    if (takesValue) {
      if (at + 1 >= words.length || !SAFE_WRAPPER_TOKEN.test(words[at + 1])) return BAIL
      at += 2
    } else {
      at++
    }
  }
  if (at >= words.length) return null
  if (!DURATION_ARGUMENT.test(words[at])) return BAIL
  if (at + 1 >= words.length) return null
  return { rest: words.slice(at + 1).join(' ') }
}

const WRAPPER_LEADERS = new Map([
  ['nohup', bareLeader],
  ['time', bareLeader],
  ['nice', niceLeader],
  ['timeout', timeoutLeader],
])

/** 剥除安全 wrapper（timeout/nohup/nice/time）及其安全参数；危险参数不剥 */
export function unwrapHarmlessLeaders(script) {
  const original = String(script ?? '').trim()
  let s = original
  for (let round = 0; round < MAX_WRAPPER_ROUNDS; round++) {
    const firstGap = s.search(/\s/)
    const head = firstGap === -1 ? s : s.slice(0, firstGap)
    const leader = WRAPPER_LEADERS.get(head)
    if (!leader) break
    const step = leader(firstGap === -1 ? '' : s.slice(firstGap).trimStart())
    if (step === BAIL) return original
    if (step === null) break
    s = step.rest
  }
  return s
}

/** 剥除重定向，返回去重定向后的命令与目标列表（引号内的 >/< 不剥） */
export function stripRedirections(command) {
  const s = String(command ?? '')
  const targets = []
  let out = ''
  let i = 0
  let quote = null
  while (i < s.length) {
    const ch = s[i]
    if (quote) {
      out += ch
      if (ch === '\\' && quote === '"' && i + 1 < s.length) {
        out += s[++i]
      } else if (ch === quote) quote = null
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      out += ch
      i++
      continue
    }
    if (ch === '\\' && i + 1 < s.length) {
      out += ch + s[i + 1]
      i += 2
      continue
    }
    if (ch === '>' || ch === '<') {
      const fd = out.match(/(^|\s)(\d+|&)$/)
      if (fd) out = out.slice(0, out.length - fd[2].length)
      while (i < s.length && (s[i] === '>' || s[i] === '<')) i++
      while (i < s.length && /\s/.test(s[i])) i++
      let target = ''
      while (i < s.length && !/[\s<>&|;]/.test(s[i])) {
        if (s[i] === "'" || s[i] === '"') {
          const q = s[i]
          i++
          while (i < s.length && s[i] !== q) {
            target += s[i]
            i++
          }
          if (i < s.length) i++
        } else {
          target += s[i]
          i++
        }
      }
      if (target) targets.push(target)
      if (out && !/\s$/.test(out)) out += ' '
      continue
    }
    out += ch
    i++
  }
  return { withoutRedirections: out.replace(/\s+/g, ' ').trim(), targets }
}

/** 拆分复合 shell 命令；返回 {commands, isCompound, reliable} */
export function splitShellCommands(command) {
  const s = String(command ?? '')
  const commands = []
  let cur = ''
  let quote = null
  let reliable = true
  let isCompound = false
  const push = () => {
    const t = cur.trim()
    if (t) commands.push(t)
    cur = ''
  }
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote === "'") {
      cur += ch
      if (ch === "'") quote = null
      continue
    }
    if (quote === '"') {
      if (ch === '\\' && i + 1 < s.length) {
        cur += ch + s[++i]
        continue
      }
      cur += ch
      if (ch === '`') reliable = false
      if (ch === '$' && s[i + 1] === '(') reliable = false
      if (ch === '"') quote = null
      continue
    }
    if (ch === '\\' && i + 1 < s.length) {
      cur += ch + s[++i]
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      cur += ch
      continue
    }
    if (ch === '`') reliable = false
    if (ch === '$' && s[i + 1] === '(') reliable = false
    if (ch === '(' || ch === '{') reliable = false
    if (ch === '\n' || ch === '\r') {
      isCompound = true
      push()
      if (ch === '\r' && s[i + 1] === '\n') i++
      continue
    }
    if (ch === '&') {
      isCompound = true
      if (s[i + 1] === '&') i++
      push()
      continue
    }
    if (ch === '|') {
      isCompound = true
      if (s[i + 1] === '|' || s[i + 1] === '&') i++
      push()
      continue
    }
    if (ch === ';') {
      isCompound = true
      push()
      continue
    }
    cur += ch
  }
  if (quote) reliable = false
  push()
  return { commands, isCompound, reliable }
}

function prefixWordMatch(prefix, candidate) {
  if (candidate === prefix) return true
  if (candidate.startsWith(prefix)) {
    const next = candidate[prefix.length]
    if (next !== undefined && POSIX_WS.test(next)) return true
    if (next === undefined) return true
  }
  return false
}

/** 单条 shell 规则对候选命令的匹配（shellRuleMatches） */
export function shellRuleMatches(parsedRule, candidate, matchMode, opts = {}) {
  if (!parsedRule || typeof candidate !== 'string') return false
  const cand = candidate.trim()
  if (!cand) return false
  if (opts.compoundCheck) {
    const split = splitShellCommands(cand)
    if (split.isCompound || split.commands.length > 1) return false
  }
  if (parsedRule.type === 'exact') {
    return cand === String(parsedRule.command ?? '').trim()
  }
  if (parsedRule.type === 'prefix') {
    const prefix = parsedRule.prefix
    if (matchMode === 'exact') return cand === prefix
    if (prefixWordMatch(prefix, cand)) return true
    if (cand.startsWith('xargs ')) {
      const rest = cand.slice('xargs '.length).trimStart()
      if (rest && prefixWordMatch(prefix, rest)) return true
    }
    return false
  }
  if (parsedRule.type === 'wildcard') {
    if (matchMode === 'exact') return false // wildcard 禁 exact 匹配（SECURITY）
    return starPatternMatches(parsedRule.pattern, cand)
  }
  return false
}

/** 对一条命令求全部命中的 shell 内容规则（剥层不动点 + compound 分工） */
export function bashRulesForCommand(ruleByContents, rawCommand, matchMode, opts = {}) {
  const hits = []
  if (!ruleByContents) return hits
  const entries =
    ruleByContents instanceof Map ? [...ruleByContents.entries()] : Object.entries(ruleByContents)
  const cleaned = withoutHashCommentLines(String(rawCommand ?? ''))
  const split = splitShellCommands(cleaned)
  const compound = split.isCompound || split.commands.length > 1
  const candidates = []
  if (opts.compoundCheck) {
    if (!compound) candidates.push(cleaned.trim())
  } else {
    candidates.push(cleaned.trim())
    if (compound) for (const c of split.commands) candidates.push(c.trim())
  }
  const seen = new Set()
  for (const candRaw of candidates) {
    let c = candRaw.trim()
    if (!c) continue
    let prev = null
    for (let iter = 0; iter < 12 && c !== prev; iter++) {
      prev = c
      c = unwrapHarmlessLeaders(c)
      c = dropLeadingAssignments(c)
      c = c.trim()
    }
    for (const [content, payload] of entries) {
      const parsed = parseShellPermissionRule(content)
      if (shellRuleMatches(parsed, c, matchMode, { compoundCheck: opts.compoundCheck === true })) {
        if (!seen.has(content)) {
          seen.add(content)
          hits.push({ rule: content, payload })
        }
      }
    }
  }
  return hits
}

/** `~/`、`~\` 展开为当前用户 home（统一成正斜杠）；`~` 本身即 home；其它原样返回 */
export function resolveUserHomePrefix(p) {
  if (p === '~') return process.env.USERPROFILE ?? process.env.HOME ?? ''
  // 只认 `~/…` 与 `~\…` 两种前缀；其它输入（含非字符串）原样返回
  if (typeof p !== 'string' || p.charAt(0) !== '~') return p
  const lead = p.charAt(1)
  if (lead !== '/' && lead !== '\\') return p
  return `${process.env.USERPROFILE ?? process.env.HOME ?? ''}/${p.slice(2)}`
}

/** 反斜杠转正斜杠 */
export function slashPath(p) {
  return String(p ?? '').replace(/\\/g, '/')
}

/** 路径 pattern 的根归一：//c/… → 盘符；~/… → home；/… → sourceRoot；相对 → cwd（null） */
export function patternRootInfo(pattern, roots = {}) {
  const p = slashPath(String(pattern ?? ''))
  if (p.startsWith('//')) {
    const m = p.match(/^\/\/([A-Za-z])\/(.*)$/)
    if (m) return { relativePattern: m[2], root: `${m[1].toUpperCase()}:\\` }
    return { relativePattern: p, root: null }
  }
  if (p === '~') return { relativePattern: '/', root: roots.home ?? '' }
  if (p.startsWith('~/')) return { relativePattern: p.slice(1), root: roots.home ?? '' }
  if (p.startsWith('/')) return { relativePattern: p, root: roots.sourceRoot ?? roots.cwd ?? '' }
  if (p.startsWith('./')) return { relativePattern: p.slice(2), root: null }
  return { relativePattern: p, root: null }
}

function segGlobMatch(pat, seg) {
  const re = '^' + pat.split('*').map(escapeRegex).join('[^/]*') + '$'
  try {
    return new RegExp(re).test(seg)
  } catch {
    return false
  }
}

function matchSegments(patSegs, pathSegs) {
  if (patSegs.length === 0) return pathSegs.length === 0
  const p = patSegs[0]
  const rest = patSegs.slice(1)
  if (p === '**') {
    for (let k = 0; k <= pathSegs.length; k++) {
      if (matchSegments(rest, pathSegs.slice(k))) return true
    }
    return false
  }
  if (pathSegs.length === 0) return false
  if (!segGlobMatch(p, pathSegs[0])) return false
  return matchSegments(rest, pathSegs.slice(1))
}

function gitignorePatternMatches(pattern, rel) {
  let pat = slashPath(pattern).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '')
  if (!pat) return false
  const pathSegs = rel.split('/').filter(Boolean)
  if (!pat.includes('/')) {
    for (let i = 0; i < pathSegs.length; i++) {
      if (segGlobMatch(pat, pathSegs[i])) return true
    }
    return false
  }
  const patSegs = pat.split('/').filter(Boolean)
  for (let k = 1; k <= pathSegs.length; k++) {
    if (matchSegments(patSegs, pathSegs.slice(0, k))) return true
  }
  return false
}

/** gitignore 语义匹配器：按顺序应用，`!` 取反，目录段命中即其下全命中 */
export function gitignoreMatcher(patterns) {
  const list = Array.isArray(patterns) ? patterns.map((p) => String(p).trim()) : []
  return {
    patterns: list,
    test(relPath) {
      const rel = slashPath(String(relPath ?? '')).replace(/^\.\//, '').replace(/^\/+/, '')
      let result = { matched: false, pattern: null }
      for (const raw of list) {
        if (!raw || raw.startsWith('#')) continue
        const neg = raw.startsWith('!')
        const pat = neg ? raw.slice(1) : raw
        if (!gitignorePatternMatches(pat, rel)) continue
        result = neg ? { matched: false, pattern: raw } : { matched: true, pattern: raw }
      }
      return result
    },
  }
}

/** 路径规则匹配：返回第一条命中的规则对象或 null */
export function pathRuleForFile(filePath, pathRules, roots = {}) {
  if (!Array.isArray(pathRules) || typeof filePath !== 'string') return null
  for (const rule of pathRules) {
    if (!rule || typeof rule.pattern !== 'string') continue
    const info = patternRootInfo(rule.pattern, {
      home: roots.home,
      sourceRoot: rule.sourceRoot ?? roots.cwd,
      cwd: roots.cwd,
    })
    let rel
    if (info.root === null) {
      const base = rule.sourceRoot ?? roots.cwd
      if (!base) continue
      rel = relativePosix(base, filePath)
    } else {
      if (!info.root) continue
      rel = relativePosix(info.root, filePath)
    }
    if (rel === null) continue
    let pat = slashPath(info.relativePattern).replace(/^\.\//, '').replace(/^\/+/, '')
    if (pat.endsWith('/**')) pat = pat.slice(0, -3)
    pat = pat.replace(/\/+$/, '')
    if (pat === '' || pat === '**') return rule
    let r = rel
    let p = pat
    if (process.platform === 'win32') {
      r = r.toLowerCase()
      p = p.toLowerCase()
    }
    if (r === p || r.startsWith(p + '/')) return rule
    if (/[*?]/.test(p)) {
      if (matchSegments(p.split('/').filter(Boolean), r.split('/').filter(Boolean))) return rule
    }
  }
  return null
}

/** POSIX 风格相对路径；不同根/不在其下 → null */
export function relativePosix(base, target) {
  if (typeof base !== 'string' || typeof target !== 'string') return null
  const norm = (p) => slashPath(p).replace(/\/+$/, '')
  const parse = (p) => {
    const m = p.match(/^([A-Za-z]):(.*)$/)
    if (m) return { drive: m[1].toLowerCase(), rest: m[2].split('/').filter(Boolean) }
    return { drive: '', rest: p.split('/').filter(Boolean) }
  }
  const pb = parse(norm(base))
  const pt = parse(norm(target))
  if (pb.drive !== pt.drive) return null
  const eq = (a, b) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b)
  if (pt.rest.length < pb.rest.length) return null
  for (let i = 0; i < pb.rest.length; i++) {
    if (!eq(pb.rest[i], pt.rest[i])) return null
  }
  return pt.rest.slice(pb.rest.length).join('/')
}

/** 自动编辑危险文件名（home 级 shell/环境/凭据配置） */
export const DANGEROUS_FILES = [
  '.zshrc',
  '.zshenv',
  '.zprofile',
  '.zlogin',
  '.bashrc',
  '.bash_profile',
  '.bash_login',
  '.profile',
  '.vimrc',
  '.gitconfig',
  '.npmrc',
  '.netrc',
  '.env',
  '.env.local',
]

/** 自动编辑危险目录名（含 DSH 自有配置档目录） */
export const DANGEROUS_DIRECTORIES = '.git .vscode .idea .claude .agent_config'.split(' ')

// DOS 保留设备名的字面清单：四个固定名 + COM/LPT 各 1..9
const RESERVED_DEVICE_STEMS = (() => {
  const names = new Set(['con', 'prn', 'aux', 'nul'])
  for (const family of ['com', 'lpt']) {
    for (let index = 1; index <= 9; index++) names.add(`${family}${index}`)
  }
  return names
})()

/** 末段小写后是否落在保留设备名上：整段是设备名（可带扩展名），或以「.设备名」收尾 */
function leafHidesDevice(leaf) {
  if (leaf === '') return false
  const dotted = leaf.indexOf('.')
  if (dotted === -1) return RESERVED_DEVICE_STEMS.has(leaf)
  if (RESERVED_DEVICE_STEMS.has(leaf.slice(0, dotted))) return true
  return RESERVED_DEVICE_STEMS.has(leaf.slice(leaf.lastIndexOf('.') + 1))
}

/**
 * Windows 可疑路径形态（逐段扫描 + 显式清单判定，任一命中即 true；非字符串或空串 false）：
 *   - 长路径前缀 `//?/`（反斜杠先归正）
 *   - 原串以点或空格收尾
 *   - 第三个字符起还有冒号（盘符冒号之外的备用数据流写法）
 *   - 任一段恰为三个点，或任一段带 `~` 加数字（8.3 短名写法）
 *   - 末个非空段落是 DOS 保留设备名（见 RESERVED_DEVICE_STEMS）
 */
export function looksLikeWindowsPathTrick(p) {
  if (typeof p !== 'string' || p.length === 0) return false
  const flat = p.replace(/\\/g, '/')
  if (flat.startsWith('//?/')) return true
  const lastChar = p.charAt(p.length - 1)
  if (lastChar === '.' || lastChar === ' ') return true
  if (flat.slice(2).includes(':')) return true
  const segments = flat.split('/')
  let tripleDot = false
  let shortName = false
  for (const segment of segments) {
    if (segment === '...') tripleDot = true
    for (let digit = 0; digit <= 9 && !shortName; digit++) {
      if (segment.includes('~' + digit)) shortName = true
    }
  }
  if (tripleDot || shortName) return true
  let leaf = ''
  for (let at = segments.length - 1; at >= 0; at--) {
    if (segments[at] !== '') {
      leaf = segments[at]
      break
    }
  }
  return leafHidesDevice(leaf.toLowerCase())
}

const WORKTREE_EXEMPT_DIR = '.claude'
const WORKTREE_DIR = 'worktrees'
const DANGEROUS_DIR_SET = new Set(DANGEROUS_DIRECTORIES)
const DANGEROUS_FILE_SET = new Set(DANGEROUS_FILES)

/**
 * 自动编辑的目标路径是否受保护。UNC 路径（// 开头）直接算；
 * 路径里出现相邻两段「兼容配置目录名/worktrees」（见 WORKTREE_EXEMPT_DIR）则豁免（返回 false，先于其它判断）；
 * 否则任一段是危险目录名、或末段是危险文件名即 true（不分大小写）。
 */
export function autoEditTargetsProtectedPath(p) {
  if (typeof p !== 'string' || p === '') return false
  if (slashPath(p).startsWith('//')) return true
  const segments = slashPath(p).toLowerCase().split('/').filter(Boolean)
  // 相邻两段恰为「兼容配置目录名/worktrees」→ 豁免
  const inWorktreeArea = segments.some((seg, at) => seg === WORKTREE_EXEMPT_DIR && segments[at + 1] === WORKTREE_DIR)
  if (inWorktreeArea) return false
  const hitsDir = segments.some((seg) => DANGEROUS_DIR_SET.has(seg))
  const leaf = segments[segments.length - 1] ?? ''
  return hitsDir || DANGEROUS_FILE_SET.has(leaf)
}
