// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * winbash.mjs — Windows 下 hook 所需 Git Bash 的探测与 .sh 命令前置。
 *
 * 探测顺序：CLAUDE_CODE_GIT_BASH_PATH 环境变量 → 常见安装目录（64 位优先）→ where.exe git 的相邻位置。
 * 结果按 PATH 与显式变量做缓存（环境变化即重探）；非 Windows 平台恒 null 且不探测。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'

let cachedKey = null
let cachedValue = null

function defaultWhere() {
  try {
    const out = execFileSync('where.exe', ['git.exe'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    return out || null
  } catch {
    return null
  }
}

function defaultWarn(msg) {
  try {
    console.warn(msg)
  } catch {
    /* 进程收尾期静默 */
  }
}

/** 清空探测缓存 */
export function clearGitBashCache() {
  cachedKey = null
  cachedValue = null
}

const COMMON_BASH_PATHS = [
  'C:\\Program Files\\Git\\bin\\bash.exe',
  'C:\\Program Files (x86)\\Git\\bin\\bash.exe',
]

function firstLine(text) {
  if (!text) return ''
  const s = String(text)
  for (const line of s.split(/\r?\n/)) {
    const t = line.trim()
    if (t) return t
  }
  return ''
}

/** 查找 Git Bash 可执行文件；deps 可注入测试替身 */
export function locateGitBash(deps = {}) {
  const platform = deps.platform ?? process.platform
  if (platform !== 'win32') return null
  const env = deps.env ?? process.env
  const exists = deps.existsSyncFn ?? fs.existsSync
  const whereFn = deps.whereFn ?? defaultWhere
  const warn = deps.warn ?? defaultWarn

  const cacheKey = `${env.PATH ?? env.Path ?? ''}|${env.CLAUDE_CODE_GIT_BASH_PATH ?? ''}`
  if (cachedKey === cacheKey) return cachedValue

  // 三步：环境变量指名 → 常见安装目录 → where.exe 找到的 git.exe 旁边的 bash.exe
  const declared = env.CLAUDE_CODE_GIT_BASH_PATH
  let found = null
  if (declared) {
    if (exists(declared)) found = declared
    else warn(`[hooks-compat] CLAUDE_CODE_GIT_BASH_PATH 指向的 Git Bash 不存在（${declared}），继续探测常见安装路径`)
  }
  found = found ?? COMMON_BASH_PATHS.find((one) => exists(one)) ?? null
  if (found === null) {
    let listed = ''
    try {
      listed = firstLine(whereFn())
    } catch {
      listed = ''
    }
    if (listed) found = exists(path.join(path.dirname(listed), '..', 'bin', 'bash.exe')) ? path.join(path.dirname(listed), '..', 'bin', 'bash.exe') : null
  }
  if (found === null) {
    warn('[hooks-compat] 未找到 Git Bash：Windows 下 bash/.sh 类型 hook 无法执行；请安装 Git for Windows 或设置 CLAUDE_CODE_GIT_BASH_PATH')
  }

  cachedKey = cacheKey
  cachedValue = found
  return found
}

/** 兼容旧调用名（runner.js 仍按旧名引用） */

/** Windows 非 PowerShell 下，对含 .sh 词形且未以 bash 开头的命令前置 `bash ` */
export function prependBashForSh(command, opts = {}) {
  const platform = opts.platform ?? process.platform
  if (platform !== 'win32') return command
  if (opts.isPowerShell) return command
  if (typeof command !== 'string' || !command.trim()) return command
  if (/^\s*bash\s/i.test(command)) return command
  if (/\.sh(?=[\s"']|$)/.test(command)) return 'bash ' + command
  return command
}
