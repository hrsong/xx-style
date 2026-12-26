// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-hooks-compat/src/docmech.mjs — 回合收尾文档检查与自动入库执行器（可选集成）
 *
 * 只对采用文档库目录约定的工作区跑（可选集成，不需要配置）：root（=调用方给的会话 cwd，register 用 sessionCwdOf）
 * 必须是存在的绝对目录，且同时具备文档库自带的两个脚本（检查 doc-tree-check.mjs、自动入库 doc-autocommit.mjs）
 * 与文档书文件；否则记 skipped:"no-cwd" / "not-doc-repo"，不 spawn。普通仓库缺任一标志即自动跳过。
 * 本文件绝不使用 process.cwd()：root 只能来自调用方传入的会话工作目录。
 * 串行两步（都是 <工作区>/<文档库约定的脚本目录>/ 下的项目脚本，缺 check 脚本即跳过该步）：
 *   1. doc-tree-check.mjs --root <ws> --check-docs --fast   超时 5s
 *   2. doc-autocommit.mjs  --root <ws>                      超时 10s
 * 每步独立超时（到点 kill，记 timedOut 后继续下一步）；任何错误/超时只记台账，不向上抛——回合永不因此阻塞。
 * 不读 hook 配置：这是内置行为（不是用户可忘配的 settings 项），关掉靠脚本自身开关（DOCS_AUTOCOMMIT=0）或删脚本。
 */

import fs from 'node:fs'
import path from 'node:path'
import { spawn as nodeSpawn } from 'node:child_process'

const exists = (p) => { try { return fs.existsSync(p) } catch { return false } }
const isAbs = (v) => typeof v === 'string' && v.trim() !== '' && path.isAbsolute(v)
/** 文档库约定的家：三件标志文件同时在（检查脚本 + 自动入库脚本 + 文档书文件；缺 check 脚本会只跑 autocommit，故也必须是必要条件）
 *  下方三个路径是可选集成的目录布局判据（文档库自带脚本/文档书的约定位置）；改动路径会改变对工作区的识别结果，按原样保留。 */
export const isDocRepoHome = (root) => isAbs(root) && exists(root)
  && exists(path.join(root, 'xx-versions', 'scripts', 'doc-tree-check.mjs'))
  && exists(path.join(root, 'xx-versions', 'scripts', 'doc-autocommit.mjs'))
  && exists(path.join(root, 'docs', 'DOC_BOOK.md'))
const MAX_OUT = 256 * 1024

/**
 * @param {object} [opts]
 * @param {typeof import('node:child_process').spawn} [opts.spawnImpl] - 注入口（测试用）；默认真实 spawn
 * @param {(msg: string) => void} [opts.warn]
 * @param {(line: object) => void} [opts.log]
 * @param {{check?: number, commit?: number}} [opts.timeouts] - 毫秒；缺省 check 5000 / commit 10000
 */
export function createDocMech(opts = {}) {
  const spawnImpl = opts.spawnImpl ?? nodeSpawn
  const warn = opts.warn ?? (() => {})
  const log = opts.log ?? (() => {})
  const timeouts = { check: 5000, commit: 10000, ...(opts.timeouts ?? {}) }

  function runScript(script, args, cwd, timeoutMs) {
    return new Promise((resolve) => {
      let child
      try {
        child = spawnImpl(process.execPath, [script, ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
      } catch (err) {
        return resolve({ timedOut: false, error: String(err?.message ?? err) })
      }
      const out = { stdout: '', stderr: '' }
      let settled = false
      const done = (extra) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        let line = null
        try { line = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') } catch { /* 非 JSON 输出：只记原文 */ }
        resolve({ timedOut: false, line, stdout: out.stdout.slice(0, 2000), stderr: out.stderr.slice(0, 2000), ...extra })
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        try { child.kill() } catch { /* 已退出 */ }
        let line = null
        try { line = JSON.parse(out.stdout.trim().split('\n').pop() ?? '') } catch { /* 无输出 */ }
        resolve({ timedOut: true, line, stdout: out.stdout.slice(0, 2000), stderr: out.stderr.slice(0, 2000) })
      }, timeoutMs)
      child.stdout?.on('data', (b) => { if (out.stdout.length < MAX_OUT) out.stdout += String(b) })
      child.stderr?.on('data', (b) => { if (out.stderr.length < MAX_OUT) out.stderr += String(b) })
      child.on('error', (err) => done({ error: String(err?.message ?? err) }))
      child.on('close', () => done())
    })
  }

  /** 跑一遍两步；永不 reject。返回 { skipped, check, commit }。workdir 必须是会话真 cwd（null/相对路径/不存在 → skipped:"no-cwd"）。 */
  return async function runDocMech(workdir) {
    const result = { skipped: null, check: null, commit: null }
    try {
      if (!isAbs(workdir) || !exists(workdir)) {
        result.skipped = 'no-cwd'
        log({ kind: 'doc-mech-skipped', skipped: 'no-cwd', workdir: typeof workdir === 'string' ? workdir : null })
        return result
      }
      const root = path.resolve(workdir)
      if (!isDocRepoHome(root)) {
        result.skipped = 'not-doc-repo'
        log({ kind: 'doc-mech-skipped', skipped: 'not-doc-repo', workdir: root })
        return result
      }
      // 可选集成约定：与 isDocRepoHome 同一套文档库布局（脚本目录 + 文档书文件），三件齐才走到这里。
      const sdir = path.join(root, 'xx-versions', 'scripts')
      const check = path.join(sdir, 'doc-tree-check.mjs')
      const commit = path.join(sdir, 'doc-autocommit.mjs')
      if (exists(check)) {
        const r = await runScript(check, ['--root', root, '--check-docs', '--fast'], root, timeouts.check)
        result.check = r
        if (r.timedOut) log({ kind: 'doc-check-timeout', ms: timeouts.check, workdir: root })
        else if (r.error) log({ kind: 'doc-check-error', error: r.error, workdir: root })
        else if (r.line?.ok) log({ kind: 'doc-check', pass: r.line.pass !== false, redCount: r.line.redCount ?? null, red: r.line.red ?? null, orphans: r.line.orphans, baseline: r.line.baseline, ms: r.line.ms })
        else log({ kind: 'doc-check-error', error: r.line?.error ?? r.stderr ?? r.stdout, workdir: root })
      }
      if (exists(commit)) {
        const r = await runScript(commit, ['--root', root], root, timeouts.commit)
        result.commit = r
        if (r.timedOut) log({ kind: 'doc-autocommit-timeout', ms: timeouts.commit, workdir: root })
        else if (r.error || r.line?.error || r.line?.skipped === 'budget-exhausted') log({ kind: 'doc-autocommit-error', error: r.error ?? r.line?.error ?? 'budget-exhausted', workdir: root })
        else log({ kind: 'doc-autocommit', commits: r.line?.commits ?? null, skipped: r.line?.skipped ?? null, ms: r.line?.ms ?? null, stderr: r.stderr || undefined })
      }
    } catch (err) {
      warn(`xx-style-hooks-compat: doc mech failed: ${err?.message ?? err}`)
    }
    return result
  }
}
