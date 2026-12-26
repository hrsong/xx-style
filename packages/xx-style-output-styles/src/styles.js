// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * styles.js — 输出样式解析与装配的纯函数层。
 *
 * 行为要点：
 *   - markdown 样式文件可有可无 frontmatter；frontmatter 可覆盖 name / description /
 *     keep-coding-instructions，并从正文 prompt 中剥离；
 *   - 无 frontmatter 时 name 取文件名（去 .md），description 取正文首个非空行（去掉行首 #）；
 *   - 活动样式解析：缺省 / 空串 / 'quick' / 查无此项一律 null（不注入）；设置里的样式名去空白后按明文匹配；
 *   - 目录解析按兼容档位（compatProfile）分用户级、项目级、托管级三类目录。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { BUILTIN_STYLES } from './builtin-styles.js'

const FALLBACK_DESCRIPTION = 'Custom output style'
const SUMMARY_CAP = 100
const OMISSION_MARK = '...'
const DEFAULT_FALLBACK_SUMMARY = '未命名样式'

/** 把 description 值归一成非空字符串；空白/数组/对象/null → null */
export function coerceDescription(value) {
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed ? trimmed : null
  }
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return null
}

/** 单行归一：去两端空白；以 # 开头时剥掉连续井号再 trim。 */
function headingText(rawLine) {
  const trimmed = rawLine.trim()
  if (trimmed.charAt(0) !== '#') return trimmed
  return trimmed.replace(/^#+/, '').trim()
}

/** 按字符预算截断：未超预算原样；超出则保留前 `budget - 省略号长度` 个 UTF-16 字符再拼省略号。 */
function clipToBudget(text, budget) {
  if (text.length <= budget) return text
  const keep = budget - OMISSION_MARK.length
  return text.slice(0, keep) + OMISSION_MARK
}

/**
 * 取正文里第一行「有内容」的行当摘要：整篇先按行归一成候选数组，再取第一个非空候选，
 * 超出 SUMMARY_CAP 个字符时按预算截断加省略号。
 * 找不到这样的行 → fallback（非空字符串才用，否则 null）。非字符串正文按空文本处理。
 */
export function firstLineAsSummary(source, fallback = DEFAULT_FALLBACK_SUMMARY) {
  const candidates = (typeof source === 'string' ? source.split(/\r?\n/) : []).map(headingText)
  const picked = candidates.find((candidate) => candidate !== '')
  if (picked === undefined) return typeof fallback === 'string' && fallback !== '' ? fallback : null
  return clipToBudget(picked, SUMMARY_CAP)
}

function stripExtension(fileName) {
  const base = path.basename(String(fileName || 'unnamed'))
  return base.replace(/\.md$/i, '')
}

function parseFrontmatterBlock(raw) {
  const m = raw.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/)
  if (!m) return null
  const fields = {}
  for (const line of m[1].split(/\r?\n/)) {
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    let value = line.slice(idx + 1).trim()
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }
    fields[key] = value
  }
  return { fields, body: raw.slice(m[0].length) }
}

function parseBoolean(raw) {
  if (typeof raw === 'boolean') return raw
  if (typeof raw !== 'string') return undefined
  const v = raw.trim().toLowerCase()
  if (v === 'true' || v === 'yes' || v === '1') return true
  if (v === 'false' || v === 'no' || v === '0') return false
  return undefined
}

/** 解析一份输出样式 markdown；任何异常返回 null（不抛给调用方） */
export function parseStyleMd(raw, fileName, source) {
  try {
    if (raw === null || raw === undefined) return null
    const text = String(raw)
    const fm = parseFrontmatterBlock(text)
    const body = fm ? fm.body : text
    const fields = fm ? fm.fields : {}
    const prompt = body.trim()
    const name =
      typeof fields.name === 'string' && fields.name.trim() ? fields.name.trim() : stripExtension(fileName)
    let description = coerceDescription(fields.description)
    if (!description) description = firstLineAsSummary(body, FALLBACK_DESCRIPTION)
    if (!description) description = FALLBACK_DESCRIPTION
    const style = {
      name,
      description,
      prompt,
      source,
    }
    const keep = parseBoolean(fields['keep-coding-instructions'])
    if (keep !== undefined) style.keepCodingInstructions = keep
    return style
  } catch {
    return null
  }
}

function readStyleDir(dir, source, out) {
  let names
  try {
    names = fs.readdirSync(dir)
  } catch {
    return
  }
  for (const entry of names.sort()) {
    if (!/\.md$/i.test(entry)) continue
    let raw
    try {
      raw = fs.readFileSync(path.join(dir, entry), 'utf8')
    } catch {
      continue
    }
    const style = parseStyleMd(raw, entry, source)
    if (style) out[style.name] = style
  }
}

/** 项目级样式目录：工作目录下的 <compatDir>/output-styles（沿祖先向上收集） */
export function projectStyleDirs(workdir, { compatProfile, compatDir } = {}) {
  const dirName = compatDir || compatProfile?.compatDir || '.claude'
  const dirs = []
  let cur = path.resolve(workdir || process.cwd())
  for (let i = 0; i < 32; i++) {
    dirs.push(path.join(cur, dirName, 'output-styles'))
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return dirs
}

/** 解析三类样式目录与缓存键路径列表 */
export function resolveStyleDirs(workdir, { compatConfigDir, compatProfile, compatDir, managedRoot } = {}) {
  const profDir = compatDir || compatProfile?.compatDir || '.claude'
  const userRoot = compatConfigDir || compatProfile?.globalRoot || path.join(process.cwd(), '.agent_config')
  const userDir = path.join(userRoot, 'output-styles')
  const projectDirs = projectStyleDirs(workdir || process.cwd(), { compatProfile, compatDir: profDir })
  const managedDirs = managedRoot ? [path.join(managedRoot, 'output-styles')] : []
  const keyPaths = [userDir, ...projectDirs, ...managedDirs]
  return { userDir, projectDirs, managedDirs, keyPaths }
}

/** 收集可用样式表：内置（可选）→ 用户级 → 项目级（远→近）→ 托管级，后者覆盖前者 */
export function collectStyles({
  workdir,
  compatConfigDir,
  compatProfile,
  compatDir,
  managedRoot,
  includeBuiltins = true,
  migrate,
} = {}) {
  const all = includeBuiltins ? { ...BUILTIN_STYLES } : {}
  const dirs = resolveStyleDirs(workdir || process.cwd(), {
    compatConfigDir,
    compatProfile,
    compatDir,
    managedRoot,
  })
  readStyleDir(dirs.userDir, 'userSettings', all)
  for (const dir of [...dirs.projectDirs].reverse()) readStyleDir(dir, 'projectSettings', all)
  for (const dir of dirs.managedDirs) readStyleDir(dir, 'policySettings', all)
  void migrate
  return all
}

/** 把设置里的样式名归一：去空白后原样返回；非字符串/空串 → null。不做别名或哈希映射 */
export function canonicalStyleKey(rawSetting) {
  if (typeof rawSetting !== 'string') return null
  const key = rawSetting.trim()
  return key || null
}

/** 活动样式：未设 / 'quick'（不注入的那个内置键）/ 查无此项 → null */
export function resolveActiveStyle(allStyles, rawSetting) {
  const key = canonicalStyleKey(rawSetting)
  if (!key || key === 'quick') return null
  if (!allStyles || typeof allStyles !== 'object') return null
  const found = allStyles[key]
  return found ?? null
}

/** 把样式配置格式化成可注入的 markdown 段：标题行（含样式名）+ 正文 prompt */
export function formatStyleSection(styleConfig) {
  if (!styleConfig) return ''
  const name = styleConfig.name || 'Style'
  const prompt = typeof styleConfig.prompt === 'string' ? styleConfig.prompt : ''
  return `## Output style: ${name}\n\n${prompt}`
}
