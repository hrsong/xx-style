// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * load.js — agent markdown 文件解析、分组扫描与插件组构造。
 *
 * 扫描组顺序（低→高覆盖）：包内/内置（可选）→ 插件 → 用户级（软件根 agents）→ 项目级（cwd 向上到 git root）。
 * 项目层懒迁移只在 compatConfigDir 未显式注入时触发（由 buildScanGroups 调用）。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { resolveCompatProfile, consumePendingMigrateSync, resolveUserHome } from './home.mjs'
import { BUILTIN_AGENTS, builtinEnabled } from './builtin/agents.js'

export const UNCONSUMED_KEYS = ['memory', 'maxTurns', 'hooks', 'skills', 'mcpServers']

export const SOURCE_WRITE_TOOLS = ['Write', 'Edit', 'NotebookEdit']

const CONSUMED_KEYS = new Set(['name', 'description', 'model', 'tools', 'disallowedTools', 'dispatchTargets', 'readAllow'])

function unquote(s) {
  const t = String(s ?? '').trim()
  if (t.length >= 2 && ((t.startsWith("'") && t.endsWith("'")) || (t.startsWith('"') && t.endsWith('"')))) {
    return t.slice(1, -1)
  }
  return t
}

/** 解析 markdown 顶部 frontmatter；无围栏返回 null */
export function readHeaderBlock(raw) {
  if (typeof raw !== 'string') return null
  const FENCE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/
  const fence = FENCE.exec(raw)
  if (fence === null) return null
  const SCALAR = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/
  const BULLET = /^[ \t]+-[ \t]+(.*)$/
  const lines = fence[1].split(/\r?\n/)
  const fields = {}
  // 把围栏内的行按「键行」切块：值写在键行上的直接收；值留空的，往后收缩进的 "- 项" 直到空行以外的非项行
  const bulletsAfter = (from) => {
    const gathered = []
    for (let j = from; j < lines.length; j++) {
      const item = BULLET.exec(lines[j])
      if (item === null) {
        if (lines[j].trim() === '') continue
        return { gathered, next: j }
      }
      gathered.push(unquote(item[1]))
    }
    return { gathered, next: lines.length }
  }
  // 空值也照收（键在、值为 ''），与既有口径一致
  const store = (key, value) => {
    fields[key] = value
  }
  const inlineList = (text) => {
    const inner = text.slice(1, -1)
    return inner.trim() ? inner.split(',').map((s) => unquote(s)).filter(Boolean) : []
  }
  let i = 0
  while (i < lines.length) {
    const text = lines[i].trim()
    const kv = text !== '' && !text.startsWith('#') ? SCALAR.exec(lines[i]) : null
    if (kv === null) {
      i++
      continue
    }
    const value = kv[2].trim()
    if (value !== '') {
      store(kv[1], value.startsWith('[') && value.endsWith(']') ? inlineList(value) : unquote(value))
      i++
      continue
    }
    const tail = bulletsAfter(i + 1)
    store(kv[1], tail.gathered.length ? tail.gathered : '')
    i = tail.next
  }
  return { frontmatter: fields, body: raw.slice(fence[0].length) }
}

/** 工具清单切分：逗号与括号外空白分隔，括号内空格/逗号保留 */
export function splitToolList(item) {
  if (typeof item !== 'string') return []
  const out = []
  let cur = ''
  let depth = 0
  for (const ch of item) {
    if (ch === '(') {
      depth++
      cur += ch
    } else if (ch === ')') {
      depth = Math.max(0, depth - 1)
      cur += ch
    } else if (depth === 0 && (ch === ',' || /\s/.test(ch))) {
      if (cur.trim()) out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

/** tools 值归一：undefined=全部；''=无工具；含 '*' 项=全部；清单=清单 */
export function parseAgentTools(toolsValue) {
  if (toolsValue === undefined || toolsValue === null) return undefined
  if (Array.isArray(toolsValue)) {
    return toolsValue.filter((x) => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
  }
  if (typeof toolsValue !== 'string') return undefined
  const tokens = splitToolList(toolsValue)
  if (tokens.length === 0) return []
  if (tokens.includes('*')) return undefined
  return tokens
}

function baseNameOf(filePath) {
  return path.basename(String(filePath || 'agent.md')).replace(/\.md$/i, '')
}

/** 把描述文本里转义写出的换行（反斜杠加 n 两个字符）还原成真正的换行 */
function restoreEscapedNewlines(text) {
  return text.split('\\n').join('\n')
}

/** model 字段归一：空/未写 → null；大小写不敏感地等于 inherit → 统一小写 inherit；其它保留去空白后的原写 */
function normalizeModelChoice(rawModel) {
  if (rawModel === undefined || rawModel === null || rawModel === '') return null
  const wanted = String(rawModel).trim()
  const lower = wanted.toLowerCase()
  let normalized = wanted
  if (lower === 'inherit') normalized = 'inherit'
  return normalized
}

/** 解析一个 agent markdown 文件 */
export function agentFromFile(file, raw, origin, opts = {}) {
  const header = readHeaderBlock(raw)
  if (!header) return { failed: 'no-header-block' }
  const fields = header.frontmatter
  const textOf = (key) => (typeof fields[key] === 'string' ? fields[key].trim() : '')
  const fileStem = baseNameOf(file)

  const name = textOf('name') || (opts.nameFallback ? fileStem : '')
  if (!name) return { skip: 'no-name' }

  const pluginStyle = Boolean(opts.nameFallback && opts.namespace)
  const description =
    textOf('description') ||
    (pluginStyle ? `来自插件 ${opts.namespace} 的代理 ${fileStem}：按该插件说明在合适的任务中调用它。` : '')
  if (!description) return { failed: 'description-absent' }

  const model = normalizeModelChoice(fields.model)

  const unconsumed = {}
  for (const [k, v] of Object.entries(fields)) {
    if (!CONSUMED_KEYS.has(k)) unconsumed[k] = v
  }

  const agentType = opts.namespace ? `${opts.namespace}:${name}` : name
  const agent = {
    agentType,
    whenToUse: restoreEscapedNewlines(description),
    tools: parseAgentTools(fields.tools),
    disallowedTools: parseAgentTools(fields.disallowedTools),
    // 派席目标收窄：席自述只许派哪些席（按名字写、不带前缀，逗号分隔）；写了即收窄，不写=不收窄
    dispatchTargets: fields.dispatchTargets === undefined ? undefined : parseAgentTools(fields.dispatchTargets),
    // read 路径收窄：席自述 read 只许读哪些路径（glob 清单，逗号分隔）；写了即收窄，不写=不收窄
    readAllow: fields.readAllow === undefined ? undefined : parseAgentTools(fields.readAllow),
    model,
    systemPrompt: header.body.trim(),
    source: origin,
    filePath: file,
    unconsumed,
  }
  return { agent }
}

/** 按组加载 agent：后组覆盖前组（同名记 skipped shadowed-by） */
export function loadAgentsFromGroups(groups, opts = {}) {
  const byType = new Map()
  const skipped = []
  const failed = []
  const list = Array.isArray(groups) ? groups : []

  const consider = (res, filePath) => {
    if (res.skip) {
      skipped.push({ path: filePath, reason: res.skip })
      return
    }
    if (res.failed) {
      failed.push({ path: filePath, error: res.failed })
      return
    }
    const agent = res.agent
    if (!agent) return
    const prev = byType.get(agent.agentType)
    if (prev) skipped.push({ path: prev.filePath ?? filePath, reason: `shadowed-by:${filePath}` })
    byType.set(agent.agentType, agent)
  }

  if (builtinEnabled(opts)) {
    for (const a of BUILTIN_AGENTS) consider({ agent: { ...a, unconsumed: { ...(a.unconsumed ?? {}) } } }, a.filePath ?? '<builtin>')
  }

  for (const group of list) {
    if (!group || typeof group.dir !== 'string' || !group.dir) continue
    let names = []
    try {
      names = fs.readdirSync(group.dir).filter((n) => /\.md$/i.test(n)).sort()
    } catch {
      continue
    }
    for (const n of names) {
      const filePath = path.join(group.dir, n)
      let raw
      try {
        raw = fs.readFileSync(filePath, 'utf8')
      } catch (e) {
        failed.push({ path: filePath, error: `read-failed: ${e?.message ?? e}` })
        continue
      }
      const res = agentFromFile(filePath, raw, group.source, {
        nameFallback: group.nameFallback,
        namespace: group.namespace,
      })
      consider(res, filePath)
    }
  }

  return { agents: [...byType.values()], skipped, failed }
}

function isGitRoot(dir) {
  try {
    return fs.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

/** 构造扫描组：user 组在前，项目链（cwd 向上到 git root 或 home 前一层）在后；可按需触发项目层懒迁移 */
export function buildScanGroups(opts = {}) {
  const env = opts.env ?? process.env
  const profile =
    opts.compatProfile ??
    resolveCompatProfile({ compatDir: opts.compatDir, env, home: opts.homedir })
  const home = path.resolve(opts.homedir ?? resolveUserHome())
  const dirName = profile.dirName || profile.compatDir || '.claude'
  const userRoot = typeof opts.compatConfigDir === 'string' && opts.compatConfigDir ? opts.compatConfigDir : profile.globalRoot

  // 项目层懒迁移（compatConfigDir 注入时不触发）
  if (!opts.compatConfigDir && opts.migrate !== false) {
    try {
      consumePendingMigrateSync('agents', { workdir: opts.workdir, env, home })
    } catch {
      /* 迁移失败不阻断扫描 */
    }
  }

  const groups = [{ dir: path.join(userRoot, 'agents'), source: 'user' }]

  const wd = opts.workdir ? path.resolve(opts.workdir) : null
  if (wd && wd.toLowerCase() !== home.toLowerCase()) {
    let cur = wd
    const homeCmp = home.toLowerCase()
    for (let i = 0; i < 64; i++) {
      groups.push({ dir: path.join(cur, dirName, 'agents'), source: 'project' })
      if (isGitRoot(cur)) break
      const parent = path.dirname(cur)
      if (parent === cur) break
      if (parent.toLowerCase() === homeCmp) break
      if (cur.toLowerCase() === homeCmp) break
      cur = parent
    }
  }
  return groups
}
