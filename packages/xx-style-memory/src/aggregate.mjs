// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * aggregate.mjs — 记忆文件聚合：五源（Managed → User → Project 走链 → Local）、
 * @include 展开（带深度上限与防环）、frontmatter paths 条件规则、截断与注入文本组装。
 *
 * 读取前可触发项目层懒迁移（compatConfigDir 未显式注入时）。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import * as os from 'node:os'
import { resolveCompatProfile, resolveUserHome, consumePendingMigrateSync } from './home.mjs'

/** 走链默认 home：取系统账户的主目录（不随 HOME/USERPROFILE 环境变量改写） */
function defaultMemoryHome() {
  try {
    const h = os.userInfo().homedir
    if (typeof h === 'string' && h) return path.resolve(h)
  } catch {
    /* 取不到时回落 env 解析 */
  }
  return resolveUserHome()
}

export const MAX_INCLUDE_DEPTH = 5
export const MAX_MEMORY_CHARACTER_COUNT = 40000

/** 注入记忆文本的开头说明 */
export const MEMORY_INSTRUCTION_PROMPT =
  '以下为当前会话可用的记忆与规则文件清单（按加载顺序排列：越靠后越贴近工作目录，优先级越高）。请遵守这些文件中适用于当前任务的约定，并在回答前确认已遵循。'

/** 路径的比较键：先绝对化；Windows 上再折叠大小写 */
export function compareKey(input) {
  let key = path.resolve(`${input}`)
  // 只有 Windows 的文件系统不分大小写，才需要把比较键折成小写
  if (process.platform === 'win32') key = key.toLowerCase()
  return key
}

/** target 是否位于 dir 之内（含 dir 自身） */
export function isWithin(dir, p) {
  const rel = path.relative(path.resolve(dir), path.resolve(p))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

/** 展开一个含花括号的 pattern（如 lib/*.{mjs,cjs} → 两个） */
function spreadBraceAlternatives(pattern) {
  const open = pattern.indexOf('{')
  if (open < 0) return [pattern]
  let depth = 0
  let close = -1
  for (let i = open; i < pattern.length; i++) {
    if (pattern[i] === '{') depth++
    else if (pattern[i] === '}') {
      depth--
      if (depth === 0) {
        close = i
        break
      }
    }
  }
  if (close < 0) return [pattern]
  const prefix = pattern.slice(0, open)
  const suffix = pattern.slice(close + 1)
  const parts = pattern.slice(open + 1, close).split(',')
  const out = []
  for (const part of parts) {
    for (const expanded of spreadBraceAlternatives(prefix + part + suffix)) out.push(expanded)
  }
  return out
}

/** 第一遍：只记下花括号外（顶层）逗号的下标，不拼任何片段。 */
function topLevelCommaOffsets(text) {
  const offsets = []
  let braceLevel = 0
  for (let pos = 0; pos < text.length; pos++) {
    const symbol = text[pos]
    if (symbol === '{') braceLevel++
    else if (symbol === '}') braceLevel = braceLevel > 0 ? braceLevel - 1 : 0
    else if (symbol === ',' && braceLevel === 0) offsets.push(pos)
  }
  return offsets
}

/** 第二遍：按记录下来的下标把原文 slice 成若干段（末段从最后一个逗号后一位到结尾）。 */
function splitTopLevelComma(text) {
  const cuts = topLevelCommaOffsets(text)
  const pieces = []
  let start = 0
  for (const cut of cuts) {
    pieces.push(text.slice(start, cut))
    start = cut + 1
  }
  pieces.push(text.slice(start))
  return pieces
}

/** frontmatter 里的 paths 值 → 字符串数组。
 *  数组：只留字符串成员，去两端空白，丢空串。
 *  其它非字符串：[]。
 *  字符串：按「不在花括号内的逗号」切段 → 每段去空白、丢空串 → 花括号逐个展开（嵌套花括号不展开）。
 */
export function expandFrontmatterPathList(raw) {
  const result = []
  if (Array.isArray(raw)) {
    for (const one of raw) {
      if (typeof one !== 'string') continue
      const washed = one.trim()
      if (washed !== '') result.push(washed)
    }
    return result
  }
  if (typeof raw !== 'string') return result
  for (const piece of splitTopLevelComma(raw)) {
    const washed = piece.trim()
    if (washed !== '') result.push(...spreadBraceAlternatives(washed))
  }
  return result
}

/** 解析 frontmatter 里的 paths（行内标量或 YAML 列表） */
export function parseFrontmatterPaths(rawContent) {
  if (typeof rawContent !== 'string') return null
  const m = rawContent.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!m) return null
  const lines = m[1].split(/\r?\n/)
  let found = false
  let scalar = null
  const list = []
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    const mm = line.match(/^paths[ \t]*:[ \t]*(.*)$/)
    if (mm) {
      found = true
      const rest = mm[1].trim()
      if (rest) {
        scalar = rest.replace(/^["']|["']$/g, '')
      } else {
        for (let j = i + 1; j < lines.length; j++) {
          const lm = lines[j].match(/^[ \t]+-[ \t]+(.*)$/)
          if (!lm) {
            if (lines[j].trim() === '') continue
            if (!/^[ \t]/.test(lines[j])) break
            continue
          }
          list.push(lm[1].trim().replace(/^["']|["']$/g, ''))
        }
      }
      break
    }
  }
  if (!found) return null
  if (list.length) return list
  return scalar ? expandFrontmatterPathList(scalar) : null
}

function stripFrontmatter(content) {
  const m = content.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  return m ? content.slice(m[0].length) : content
}

/** 从正文提取 @include 引用；围栏/行内码/注释壳内不取，片段 #section 剥离后取 */
export function extractIncludes(content, basePath, opts = {}) {
  if (typeof content !== 'string' || !content) return []
  let text = content.replace(/^[ \t]*(```|~~~)[^\n]*\r?\n[\s\S]*?^[ \t]*\1[^\n]*$/gm, '')
  // 去掉未闭合围栏的尾巴（保守处理：从首个围栏起整段丢弃）
  text = text.replace(/^[ \t]*(```|~~~)[^\n]*$[\s\S]*$/m, '')
  text = text.replace(/`[^`\n]*`/g, ' ')
  text = text.replace(/<!--[\s\S]*?-->/g, ' ')
  const homeDir = opts.home ? path.resolve(opts.home) : defaultMemoryHome()
  const baseDir = path.dirname(path.resolve(basePath))
  const out = []
  const re = /(^|\s)@([^\s]+)/g
  let m
  while ((m = re.exec(text))) {
    let token = m[2]
    const hash = token.indexOf('#')
    if (hash >= 0) token = token.slice(0, hash)
    token = token.replace(/[)\],;]+$/, '')
    if (!token) continue
    let resolved
    if (token.startsWith('~/')) resolved = path.join(homeDir, token.slice(2))
    else if (path.isAbsolute(token)) resolved = path.normalize(token)
    else resolved = path.resolve(baseDir, token)
    out.push(resolved)
  }
  return out
}

function truncateContent(content) {
  if (content.length <= MAX_MEMORY_CHARACTER_COUNT) return content
  return (
    content.slice(0, MAX_MEMORY_CHARACTER_COUNT) +
    `\n\n[... 内容超过 ${MAX_MEMORY_CHARACTER_COUNT} 字符上限，已截断（truncated at limit） ...]`
  )
}

function readText(filePath) {
  try {
    const stat = fs.statSync(filePath)
    if (!stat.isFile()) return null
    return fs.readFileSync(filePath, 'utf8')
  } catch {
    return null
  }
}

/**
 * 读一个记忆文件及其 @include 链，返回条目数组（每条 {path, content, type[, parent]}）。
 * - filePath 必须可 path.resolve（否则抛 TypeError）。
 * - seen（已处理集合）缺省或没有 .has 时新建一个；同一文件只出一次。
 * - 文件不存在/不是普通文件/内容全空白 → 不出条目（也不进 seen）。
 * - 正文超过 MAX_MEMORY_CHARACTER_COUNT 截断并加说明尾。
 * - parent 给了才写进条目（顶层调用不带）。
 * - @include 的目标：再深一层会到 MAX_INCLUDE_DEPTH 则停止；不存在跳过；
 *   allowOutside 为 false 时目标须落在 baseCwd 内；baseCwd = cwd，没给 cwd 则取本文件所在目录。
 *   子条目的 parent = 本文件绝对路径，子调用的 cwd = baseCwd。
 */
export function collectMemoryEntriesFromFile(origin, category, seenSet, allowOutside, cwd, level = 0, owner) {
  const visited = seenSet && typeof seenSet.has === 'function' ? seenSet : new Set()
  const full = path.resolve(origin)
  const id = compareKey(full)
  // 已处理过、读不到、内容全空白 → 不出条目（也不登记）
  const raw = visited.has(id) ? null : readText(origin)
  if (raw === null || raw.trim().length === 0) return []
  visited.add(id)

  const head = { path: full, content: truncateContent(raw), type: category }
  if (owner !== undefined) head.parent = owner
  const collected = [head]

  // 再往下一层就会到深度上限：到此为止
  if (level + 1 >= MAX_INCLUDE_DEPTH) return collected
  const baseCwd = path.resolve(cwd ?? path.dirname(full))
  for (const target of extractIncludes(raw, full)) {
    if (!fs.existsSync(target)) continue
    if (!allowOutside && !isWithin(baseCwd, target)) continue
    for (const sub of collectMemoryEntriesFromFile(target, category, visited, allowOutside, baseCwd, level + 1, full)) {
      collected.push(sub)
    }
  }
  return collected
}

/**
 * 处理一个 rules 目录（*.md）：带 paths frontmatter 的规则为条件规则（不进 eager，收集进 conditional）。
 * @returns {Array} 无条件规则条目（含 @include 展开）；conditional 数组会被追加条件规则对象
 */
export function processMdRulesDir({ rulesDir, type, processed, includeExternal, cwd, conditional, home } = {}) {
  const eager = []
  if (!rulesDir) return eager
  let names = []
  try {
    names = fs.readdirSync(rulesDir).filter((n) => /\.md$/i.test(n)).sort()
  } catch {
    return eager
  }
  for (const name of names) {
    const filePath = path.join(rulesDir, name)
    const raw = readText(filePath)
    if (raw === null || !raw.trim()) continue
    const paths = parseFrontmatterPaths(raw)
    const body = stripFrontmatter(raw).trim()
    if (!body) continue
    const isConditional = Array.isArray(paths) && paths.length > 0 && !(paths.length === 1 && paths[0] === '**')
    if (isConditional) {
      if (Array.isArray(conditional)) {
        conditional.push({
          path: path.resolve(filePath),
          content: truncateContent(body),
          type,
          globs: paths,
        })
      }
      continue
    }
    const key = compareKey(filePath)
    if (processed.has(key)) continue
    processed.add(key)
    const entry = { path: path.resolve(filePath), content: truncateContent(body), type, ...(home ? {} : {}) }
    eager.push(entry)
    const includes = extractIncludes(body, filePath, { home })
    for (const inc of includes) {
      if (1 >= MAX_INCLUDE_DEPTH) break
      if (!fs.existsSync(inc)) continue
      if (!includeExternal && !isWithin(cwd, inc)) continue
      for (const e of collectMemoryEntriesFromFile(inc, type, processed, includeExternal, cwd, 1, path.resolve(filePath))) {
        eager.push(e)
      }
    }
  }
  return eager
}

/** 祖先目录链（不含盘根；跳过 home 自身）；按近→远返回 */
export function walkAncestorDirs(dir, { home } = {}) {
  const out = []
  if (typeof dir !== 'string' || !dir) return out
  let cur = path.resolve(dir)
  const homeKey = typeof home === 'string' && home ? compareKey(home) : null
  for (let i = 0; i < 128; i++) {
    const parent = path.dirname(cur)
    if (parent === cur) break
    if (!homeKey || compareKey(cur) !== homeKey) out.push(cur)
    cur = parent
  }
  return out
}

function matchGlobInner(pattern, relPath) {
  let pat = pattern.replace(/\\/g, '/').replace(/^\.\//, '')
  const rel = relPath.replace(/\\/g, '/').replace(/^\.\//, '')
  if (!/[*?]/.test(pat)) {
    const clean = pat.replace(/\/+$/, '')
    return rel === clean || rel.startsWith(clean + '/')
  }
  let re = '^'
  for (let i = 0; i < pat.length; i++) {
    const glyph = pat[i]
    if (glyph === '*') {
      if (pat[i + 1] === '*') {
        if (pat[i + 2] === '/') {
          re += '(?:.*/)?'
          i += 2
        } else {
          re += '.*'
          i += 1
        }
      } else {
        re += '[^/]*'
      }
    } else if (glyph === '?') {
      re += '[^/]'
    } else if ('\\^$.|+()[]{}'.includes(glyph)) {
      re += '\\' + glyph
    } else {
      re += glyph
    }
  }
  re += '$'
  try {
    return new RegExp(re).test(rel)
  } catch {
    return false
  }
}

/** glob 匹配：** 跨段、* 不跨段、裸目录匹配自身与目录内一切 */
export function matchGlob(pattern, relPath) {
  if (typeof pattern !== 'string' || typeof relPath !== 'string') return false
  for (const expanded of spreadBraceAlternatives(pattern.replace(/\\/g, '/').replace(/^\.\//, ''))) {
    if (matchGlobInner(expanded, relPath)) return true
  }
  return false
}

function anchorConfig(o = {}) {
  const env = o.env ?? process.env
  const homeOpt = typeof o.home === 'string' && o.home ? o.home : undefined
  const profile = o.compatProfile ?? resolveCompatProfile({ compatDir: o.compatDir, env, home: homeOpt })
  const home = homeOpt ?? defaultMemoryHome()
  return { env, home, profile }
}

/** 聚合五源记忆条目 */
export function aggregateMemory(o = {}) {
  const opts = o && typeof o === 'object' ? o : {}
  const cwd = path.resolve(typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : process.cwd())
  const env = opts.env ?? process.env
  const homeOpt = typeof opts.home === 'string' && opts.home ? opts.home : undefined

  const { home, profile } = anchorConfig({ ...opts, env, home: homeOpt })

  // 懒迁移（仅项目层）：compatConfigDir 被注入到别处（与软件根不同）时不触发。
  const injectedElsewhere =
    typeof opts.compatConfigDir === 'string' &&
    opts.compatConfigDir &&
    compareKey(opts.compatConfigDir) !== compareKey(profile.globalRoot)
  if (!injectedElsewhere && opts.migrate !== false) {
    try {
      consumePendingMigrateSync('memory', { workdir: cwd, env, home: homeOpt })
    } catch {
      /* 迁移失败不阻塞读取 */
    }
  }

  const compatConfigDir =
    typeof opts.compatConfigDir === 'string' && opts.compatConfigDir ? opts.compatConfigDir : profile.globalRoot
  const dirName = profile.dirName
  const memoryFile = profile.memoryFile
  const memoryLocalFile = profile.memoryLocalFile
  const rulesDirName = profile.rulesDir
  const projectMemoryInConfigDir = profile.projectMemoryInConfigDir !== false
  const bareMemories = Array.isArray(profile.projectBareMemoryFiles) ? profile.projectBareMemoryFiles : []
  const bareLocals = Array.isArray(profile.projectBareLocalFiles) ? profile.projectBareLocalFiles : []
  const managedEnabled = profile.managed !== false && typeof opts.managedRoot === 'string' && opts.managedRoot
  const managedRoot = managedEnabled ? opts.managedRoot : null

  const includeManaged = opts.includeManaged !== false
  const includeUser = opts.includeUser !== false
  const includeProject = opts.includeProject !== false
  const includeLocal = opts.includeLocal !== false
  const outsideIncludes = opts.includeExternal === true

  const processed = new Set()
  const entries = []
  const conditional = []

  // 1) Managed
  if (managedRoot && includeManaged) {
    if (memoryFile) {
      entries.push(...collectMemoryEntriesFromFile(path.join(managedRoot, memoryFile), 'Managed', processed, true, cwd))
    }
    if (rulesDirName) {
      entries.push(
        ...processMdRulesDir({
          rulesDir: path.join(managedRoot, dirName, rulesDirName),
          type: 'Managed',
          processed,
          includeExternal: true,
          cwd,
          conditional,
          home,
        }),
      )
    }
  }

  // 2) User
  if (includeUser) {
    if (memoryFile) {
      entries.push(...collectMemoryEntriesFromFile(path.join(compatConfigDir, memoryFile), 'User', processed, true, cwd))
    }
    if (rulesDirName) {
      entries.push(
        ...processMdRulesDir({
          rulesDir: path.join(compatConfigDir, rulesDirName),
          type: 'User',
          processed,
          includeExternal: true,
          cwd,
          conditional,
          home,
        }),
      )
    }
  }

  // 3) Project 走链（root → cwd）+ 4) Local
  if (includeProject || includeLocal) {
    const chain = walkAncestorDirs(cwd, { home }).reverse()
    for (const dir of chain) {
      if (includeProject) {
        for (const name of bareMemories) {
          entries.push(...collectMemoryEntriesFromFile(path.join(dir, name), 'Project', processed, outsideIncludes, cwd))
        }
        if (projectMemoryInConfigDir && memoryFile) {
          entries.push(
            ...collectMemoryEntriesFromFile(path.join(dir, dirName, memoryFile), 'Project', processed, outsideIncludes, cwd),
          )
        }
        if (rulesDirName) {
          entries.push(
            ...processMdRulesDir({
              rulesDir: path.join(dir, dirName, rulesDirName),
              type: 'Project',
              processed,
              outsideIncludes,
              cwd,
              conditional,
              home,
            }),
          )
        }
      }
      if (includeLocal) {
        for (const name of bareLocals) {
          entries.push(...collectMemoryEntriesFromFile(path.join(dir, name), 'Local', processed, outsideIncludes, cwd))
        }
        if (memoryLocalFile) {
          entries.push(
            ...collectMemoryEntriesFromFile(path.join(dir, dirName, memoryLocalFile), 'Local', processed, outsideIncludes, cwd),
          )
        }
      }
    }
  }

  return entries
}

/** 条件规则匹配：返回命中的 {path, content, type, globs} 条目 */
export function matchConditionalRules(o = {}) {
  const opts = o && typeof o === 'object' ? o : {}
  const cwd = path.resolve(typeof opts.cwd === 'string' && opts.cwd ? opts.cwd : process.cwd())
  const targetPath = opts.targetPath
  if (targetPath === null || targetPath === undefined) return []
  const { env, home, profile } = anchorConfig(opts)
  if (!profile.rulesDir) return []
  const target = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(cwd, targetPath)
  if (!isWithin(cwd, target)) return []
  const rel = path.relative(cwd, target).split(path.sep).join('/')
  const compatConfigDir =
    typeof opts.compatConfigDir === 'string' && opts.compatConfigDir ? opts.compatConfigDir : profile.globalRoot
  const dirName = profile.dirName
  const rulesDirName = profile.rulesDir
  const processed = new Set()
  const conditional = []
  const outsideIncludes = opts.includeExternal === true

  if (opts.includeUser !== false) {
    processMdRulesDir({
      rulesDir: path.join(compatConfigDir, rulesDirName),
      type: 'User',
      processed,
      includeExternal: true,
      cwd,
      conditional,
      home,
    })
  }
  if (opts.includeProject !== false) {
    const chain = walkAncestorDirs(cwd, { home }).reverse()
    for (const dir of chain) {
      if (profile.projectMemoryInConfigDir === false) continue
      processMdRulesDir({
        rulesDir: path.join(dir, dirName, rulesDirName),
        type: 'Project',
        processed,
        includeExternal: outsideIncludes,
        cwd,
        conditional,
        home,
      })
    }
  }
  if (opts.managedRoot && profile.managed !== false && opts.includeManaged !== false) {
    processMdRulesDir({
      rulesDir: path.join(opts.managedRoot, dirName, rulesDirName),
      type: 'Managed',
      processed,
      includeExternal: true,
      cwd,
      conditional,
      home,
    })
  }
  void env
  return conditional.filter((entry) => Array.isArray(entry.globs) && entry.globs.some((g) => matchGlob(g, rel)))
}

/** 记忆类型的中文/英文标签 */
export function typeDescription(type) {
  switch (type) {
    case 'User':
      return 'user (global)'
    case 'Managed':
      return 'managed (enterprise policy)'
    case 'Local':
      return 'local (private)'
    case 'Project':
      return 'project'
    default:
      return String(type ?? 'memory').toLowerCase()
  }
}

/** 组装注入文本：说明 + 每条（标题行含路径与类型标签 + 正文） */
export function getMemoryFilesText(entries, opts = {}, instruction = MEMORY_INSTRUCTION_PROMPT) {
  if (!Array.isArray(entries) || entries.length === 0) return ''
  const blocks = entries.map((e) => {
    const label = typeDescription(e.type)
    const title = `## Memory: ${e.path} (${label})`
    return `${title}\n\n${e.content ?? ''}`
  })
  void opts
  return `${instruction}\n\n${blocks.join('\n\n')}`
}
