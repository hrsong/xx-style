// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * commands-parse.js — 斜杠命令 markdown 文件的解析与命名纯函数。
 *
 * - frontmatter 只解析单行 `key: value` 标量；空值键、带引号的键名不解析；
 * - 命名规则：SKILL.md 取所在目录段作命名空间；普通 .md 文件去掉小写 .md 后缀并带命名空间。
 */
import * as fs from 'node:fs'
import path from 'node:path'

export const HEADER_FENCE_RE = /^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/

const KEY_RE = /^([A-Za-z_][\w-]*)[ \t]*:[ \t]*(.*)$/

function stripInlineComment(value) {
  // 引号包裹的值先整体取内文；未加引号时剥去「 # 注释」尾
  const trimmed = value.trim()
  if (
    (trimmed.startsWith("'") && trimmed.length >= 2 && trimmed.indexOf("'", 1) > 0) ||
    (trimmed.startsWith('"') && trimmed.length >= 2 && trimmed.indexOf('"', 1) > 0)
  ) {
    const quote = trimmed[0]
    const end = trimmed.indexOf(quote, 1)
    return trimmed.slice(1, end)
  }
  const hash = trimmed.search(/[ \t]#/)
  if (hash >= 0) return trimmed.slice(0, hash).trim()
  return trimmed
}

/**
 * 把 markdown 拆成 {frontmatter, content, rawFrontmatter}。
 * - 非字符串 → 空对象 / '' / null。
 * - 开头不是 `---` 围栏块 → frontmatter 空、content 为原文、rawFrontmatter null。
 * - 围栏块内逐行取 `key: value` 标量（键 = 字母/下划线开头，后接字母数字下划线短横线）；
 *   值为空的键、键名带引号的行不收；值按 stripInlineComment 处理。
 * - content = 围栏块之后的原文；rawFrontmatter = 围栏块内的原文（不含 --- 行）。
 */
export function splitMarkdownHeader(source) {
  if (typeof source !== 'string') {
    return { frontmatter: {}, content: '', rawFrontmatter: null }
  }
  const block = HEADER_FENCE_RE.exec(source)
  if (!block) {
    return { frontmatter: {}, content: source, rawFrontmatter: null }
  }
  const header = {}
  for (const oneLine of block[1].split(/\r?\n/)) {
    const pair = KEY_RE.exec(oneLine)
    if (pair === null) continue
    const value = pair[2].trim()
    if (value !== '') header[pair[1]] = stripInlineComment(value)
  }
  return { frontmatter: header, content: source.slice(block[0].length), rawFrontmatter: block[1] }
}

/** 是否 SKILL.md（basename 大小写不敏感） */
export function isSkillMarkdown(filePath) {
  return path.basename(String(filePath || '')).toLowerCase() === 'skill.md'
}

/** targetDir 相对 baseDir 的目录路径，各段用冒号连接；targetDir 就是 baseDir 或落在 baseDir 之外 → '' */
export function dirScopeLabel(dir, base) {
  const away = path.relative(path.resolve(base), path.resolve(dir))
  const sameOrOutside = away === '' || away === '.' || away.startsWith('..') || path.isAbsolute(away)
  return sameOrOutside ? '' : away.split(path.sep).join(':')
}

/** SKILL.md 的命令名：目录段命名空间（即目录相对路径） */
export function skillDirectoryName(filePath, baseDir) {
  return dirScopeLabel(path.dirname(path.resolve(filePath)), baseDir)
}

/** 普通命令的命令名：命名空间 + 文件名（只剥小写 .md 后缀） */
export function markdownFileNameForCommand(file, base) {
  const folder = dirScopeLabel(path.dirname(path.resolve(file)), base)
  const leaf = path.basename(String(file || ''))
  const stem = leaf.endsWith('.md') ? leaf.slice(0, -3) : leaf
  return folder === '' ? stem : `${folder}:${stem}`
}

/** 按文件类型派生命令名 */
export function deriveCommandName(filePath, baseDir) {
  return isSkillMarkdown(filePath)
    ? skillDirectoryName(filePath, baseDir)
    : markdownFileNameForCommand(filePath, baseDir)
}

function parseBooleanFlag(v, defaultValue) {
  if (v === undefined || v === null) return defaultValue
  const s = String(v).trim().toLowerCase()
  if (s === 'true' || s === 'yes' || s === '1') return true
  if (s === 'false' || s === 'no' || s === '0') return false
  return defaultValue
}

/** 从磁盘读一个 markdown 命令文件，产出命令表条目 */
export function loadMarkdownCommandFile(filePath, baseDir, source) {
  let raw = fs.readFileSync(filePath, 'utf8')
  if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1)
  const { frontmatter: fm, content } = splitMarkdownHeader(raw)
  const name = deriveCommandName(filePath, baseDir)
  const entry = {
    name,
    commandName: name,
    type: fm.type === 'host-op' ? 'host-op' : 'prompt',
    description: typeof fm.description === 'string' ? fm.description : '',
    argumentHint: typeof fm['argument-hint'] === 'string' ? fm['argument-hint'] : '',
    argumentNames: listedArgumentNames(fm.arguments),
    userInvocable: parseBooleanFlag(fm['user-invocable'], true),
    disableModelInvocation: parseBooleanFlag(fm['disable-model-invocation'], false),
    content: content.replace(/^\r?\n/, '').trimEnd(),
    sourcePath: filePath,
    source,
  }
  if (fm.model) entry.model = fm.model
  if (fm['allowed-tools']) entry.allowedTools = String(fm['allowed-tools'])
  if (fm['append-args'] !== undefined) entry.appendArgs = parseBooleanFlag(fm['append-args'], true)
  return entry
}

/** 参数名列表：空白分隔字符串或数组；只留字符串成员，去空白，丢空串与纯数字名（与 $0/$1 冲突） */
export function listedArgumentNames(raw) {
  const items = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/\s+/) : []
  const clean = []
  for (const one of items) {
    if (typeof one !== 'string') continue
    const washed = one.trim()
    // 纯数字名与 $0/$1 冲突，丢掉
    if (washed !== '' && !/^\d+$/.test(washed)) clean.push(washed)
  }
  return clean
}
