// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-tools-extras/src/util.mjs — 共享小件（零外部依赖，node: 内置）
 */

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { resolveUserHome } from './home.mjs'

/** 路径首部的 `~` 换成用户主目录（`~` 本身、`~/…`；`~\…` 仅 win32）。 */
const HOME_SHORTCUT = /^~(\/.*)?$/
const HOME_SHORTCUT_WINDOWS = /^~(\\.*)?$/

export function replaceHomePrefix(input) {
  if (!input) return input
  // 单独一个 `~`；或 `~/…`；或（仅 Windows）`~\…`。正则一次判定，不再逐形态 startsWith
  let hit = HOME_SHORTCUT.exec(input)
  if (hit === null && process.platform === 'win32') hit = HOME_SHORTCUT_WINDOWS.exec(input)
  if (hit === null) return input
  return resolveUserHome() + (hit[1] ?? '')
}

/** 附件路径解析：主目录展开 + 相对路径按 cwd resolve。 */
export function attachmentPath(rawPath, cwd) {
  const expanded = replaceHomePrefix(rawPath)
  if (path.isAbsolute(expanded)) return path.normalize(expanded)
  return path.resolve(cwd ?? process.cwd(), expanded)
}

/** 安全 JSON 解析：失败返回 undefined。 */
export function safeParseJson(text) {
  try {
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

/** 原子写 JSON 文件：tmp+rename，同目录（同卷）。 */
export function atomicWriteJson(file, value) {
  const dir = path.dirname(file)
  fs.mkdirSync(dir, { recursive: true })
  const tmp = path.join(dir, `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}`)
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2))
  fs.renameSync(tmp, file)
}

/** 读 JSON 文件：不存在/坏 JSON 返回 undefined。 */
export function readJsonFile(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch (e) {
    if (e && (e.code === 'ENOENT' || e instanceof SyntaxError)) return undefined
    throw e
  }
}

const GIT_TIMEOUT_MS = 30_000

/**
 * execFile('git', args) 的 Promise 包装：不抛，返回 {code, stdout, stderr}。
 * 加 GIT_TERMINAL_PROMPT=0 防凭据提示挂起；30s 硬顶（工程防护，README 已标注）。
 * 捕获形态：stdout/stderr 重定向到临时文件（非管道）。原因：DSH 受限环境对「管道捕获子进程
 * 输出」报 spawn EPERM（stdio 'ignore'/'inherit' 不受限），文件捕获两侧都成立；worktree 属低频
 * git 调用，两次临时文件读写成本可忽略。
 */
export function execGit(args, opts = {}) {
  return new Promise((resolve) => {
    let dir = null
    let outFd = null
    let errFd = null
    const cleanup = () => {
      try { outFd !== null && fs.closeSync(outFd) } catch { /* 已关 */ }
      try { errFd !== null && fs.closeSync(errFd) } catch { /* 已关 */ }
      if (dir) {
        try { fs.rmSync(dir, { recursive: true, force: true }) } catch { /* 清理失败无害 */ }
      }
    }
    let settled = false
    const done = (r) => {
      if (!settled) {
        settled = true
        cleanup()
        resolve(r)
      }
    }
    try {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-style-git-'))
      const outPath = path.join(dir, 'out')
      const errPath = path.join(dir, 'err')
      outFd = fs.openSync(outPath, 'w')
      errFd = fs.openSync(errPath, 'w')
      const p = spawn('git', args, {
        cwd: opts.cwd,
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env ?? {}) },
        windowsHide: true,
        stdio: ['ignore', outFd, errFd],
      })
      const timer = setTimeout(() => {
        try { p.kill() } catch { /* 已退出 */ }
        let stderr = ''
        try { stderr = fs.readFileSync(errPath, 'utf8') } catch { /* 读不到即空 */ }
        done({ code: 124, stdout: '', stderr: `${stderr}git timed out after ${GIT_TIMEOUT_MS}ms` })
      }, GIT_TIMEOUT_MS)
      p.on('error', (e) => { clearTimeout(timer); done({ code: 127, stdout: '', stderr: String(e?.message ?? e) }) })
      p.on('close', (code) => {
        clearTimeout(timer)
        let stdout = ''
        let stderr = ''
        try { stdout = fs.readFileSync(outPath, 'utf8') } catch { /* 读不到即空 */ }
        try { stderr = fs.readFileSync(errPath, 'utf8') } catch { /* 读不到即空 */ }
        done({ code: code ?? 1, stdout, stderr })
      })
    } catch (e) {
      done({ code: 127, stdout: '', stderr: String(e?.message ?? e) })
    }
  })
}

/**
 * 从 context 取会话 workspace。
 * agent 缺席或取不到 → null。
 */
export function workspaceOf(context) {
  try {
    const agent = context?.agent
    const cwd = agent?.session?.cwd ?? agent?.session?.header?.cwd ?? agent?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd) : null
  } catch {
    return null
  }
}

/** 工具结果文本面：对象 → 单个 text block 数组。 */
export function textBlocks(text) {
  return [{ type: 'text', text }]
}
