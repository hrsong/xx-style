// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-hooks-compat/src/runner.js — hook 子进程执行器（真实 spawn 路径）
 *
 * 协议本质：spawn shell 子进程 → stdin 送 UTF-8 JSON →
 * 收 stdout/stderr → 拿退出码 → 三态语义。
 * stdio 必须为 pipe 三管——stdin 传参、stdout 回决策 JSON、stderr 回错误文本，这是 hook 协议本体，
 * 不因任何本地沙箱限制缩水。
 *
 * 可注入口（分层验证）：createRunner({ spawnImpl }) —— 默认 spawnImpl = child_process.spawn；
 * 测试可注入假执行器验证协议逻辑（JSON 传递/三态分发/超时 kill/abort），默认路径不做任何 mock。
 *
 * 工程属性：
 *   - timeout：hook.timeout 秒；无配置时缺省兜底 600s；到点 kill，产出 timedOut 标记
 *   - 崩溃隔离：spawn 'error'（ENOENT/EPERM/权限）与子进程异常不炸调用方，归一 failedToRun 形态
 *   - 并发安全：无共享态，每次调用独立子进程；同事件多 hook 由 dispatch 层 Promise.all 并行
 *   - 编码：stdin/stdout/stderr 一律 UTF-8（Buffer.concat → toString('utf8')）
 *   - abort：exec.signal 中止 → kill，产出 aborted 标记（outcome:'cancelled' 语义）
 *
 * 已知边界：shell:true 时被杀的是 shell 进程；上游实现以进程树清理覆盖孙进程，本包
 * child.kill()/SIGKILL 只达直接子进程，孙进程清理依赖系统——差异列明；
 * Windows 上 SIGTERM 等效 TerminateProcess。
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { locateGitBash, prependBashForSh } from './winbash.mjs'

/** hook.shell 字段 → Node spawn shell 选项（近似映射，README 列明）：
 *  - undefined/'bash' → true（系统默认 shell：Windows cmd.exe / POSIX /bin/sh）
 *  - 'powershell' → 'powershell.exe'；'pwsh' → 'pwsh.exe'
 *  - 其他字符串原样透传（Node 接受 shell 为自定义解释器路径）
 */
function resolveShellOption(shell) {
  if (shell === undefined || shell === 'bash' || shell === '') return true
  if (shell === 'powershell') return 'powershell.exe'
  if (shell === 'pwsh') return 'pwsh.exe'
  return shell
}

/**
 * @param {object} [opts]
 * @param {typeof import('node:child_process').spawn} [opts.spawnImpl] - 可注入口；默认真实 spawn
 * @param {number} [opts.defaultTimeoutSec] - 无 hook.timeout 时的缺省超时上限（秒）；
 *        缺省 600（10*60*1000 毫秒）；兜底口径 hook.timeout ?? 缺省上限。
 *        测试注入口：传小值验证兜底路径。
 * @param {() => string|null} [opts.findBashImpl] - Git Bash 探测注入口（默认 winbash.mjs locateGitBash）；
 *        仅 Windows 非 powershell 路径消费。测试注入假探测验证命中/未命中两路。
 * @param {() => string} [opts.platformImpl] - 平台注入口（默认 process.platform）；测试切 win32/posix。
 * @param {(msg: string) => void} [opts.warn] - 告警收集
 */
export function createRunner(opts = {}) {
  const spawnImpl = opts.spawnImpl ?? nodeSpawn
  const findBashImpl = opts.findBashImpl ?? (() => locateGitBash({ warn: opts.warn }))
  const platformImpl = opts.platformImpl ?? (() => process.platform)
  const defaultTimeoutSec = typeof opts.defaultTimeoutSec === 'number' && opts.defaultTimeoutSec > 0
    ? opts.defaultTimeoutSec
    : 600 // 缺省超时上限（秒）
  const warn = opts.warn ?? (() => {})

  /**
   * 执行一条 hook 命令。
   * @param {object} hook - matcher.mjs 展开的 IndividualHookConfig.config（command/timeout/shell）
   * @param {string} payloadJson - 序列化好的 stdin JSON
   * @param {object} runOpts
   * @param {string} [runOpts.cwd] - 子进程工作目录（默认继承当前进程）
   * @param {AbortSignal} [runOpts.signal] - 调用方中止信号（工具取消/会话处置）
   * @returns {Promise<{ status: number|null, signal: string|null, stdout: string, stderr: string,
   *                     timedOut: boolean, aborted: boolean, failedToRun: boolean, errorMessage?: string }>}
   */
  function runHook(hook, payloadJson, runOpts = {}) {
    return new Promise((resolve) => {
      const onWindows = platformImpl() === 'win32'
      const isPowerShell = hook.shell === 'powershell' || hook.shell === 'pwsh'

      // Windows bash 对位：
      // ① .sh 词形命令自动前置 bash
      // ② spawn shell 用探测到的 Git Bash 路径（cmd.exe 跑不了 bash 语法）
      let command = onWindows ? prependBashForSh(hook.command, { platform: 'win32', isPowerShell }) : hook.command
      let shellOption = resolveShellOption(hook.shell)

      let winBashProbeFailed = false
      if (onWindows && !isPowerShell && (hook.shell === undefined || hook.shell === 'bash' || hook.shell === '')) {
        const bashPath = findBashImpl()
        if (bashPath) {
          shellOption = bashPath // Windows 上用探测到的 Git Bash 路径
        } else {
          // 未命中（上游实现即报错退出；宿主插件禁杀宿主）：不 spawn，归一 failedToRun →
          // dispatch 按 onError 判（缺省 allow=非阻塞告警）。探测告警已由 winbash 发出。
          winBashProbeFailed = true
        }
      }

      let child
      if (winBashProbeFailed) {
        resolve({
          status: null, signal: null, stdout: '', stderr: '',
          timedOut: false, aborted: false, failedToRun: true,
          errorMessage: `[${hook.command}]: Git Bash not found on Windows (bash/.sh hook cannot run). Install Git Bash or set CLAUDE_CODE_GIT_BASH_PATH.`,
        })
        return
      }

      try {
        child = spawnImpl(command, {
          shell: shellOption,
          stdio: ['pipe', 'pipe', 'pipe'], // hook 协议本体：三管缺一不可
          cwd: runOpts.cwd,
          windowsHide: true,
          // 显式快照 + 项目目录环境变量注入（字段一致；值=会话工作目录近似 projectDir）
          env: { ...process.env, CLAUDE_PROJECT_DIR: runOpts.cwd ?? process.cwd() },
        })
      } catch (err) {
        // spawn 同步抛错（参数非法等）；异步失败走 'error' 事件
        resolve({
          status: null, signal: null, stdout: '', stderr: '',
          timedOut: false, aborted: false, failedToRun: true,
          errorMessage: err?.message ?? String(err),
        })
        return
      }

      const stdoutChunks = []
      const stderrChunks = []
      let settled = false
      let timedOut = false
      let aborted = false
      let errorEvent = null

      const onStdout = (chunk) => stdoutChunks.push(chunk)
      const onStderr = (chunk) => stderrChunks.push(chunk)
      child.stdout?.on('data', onStdout)
      child.stderr?.on('data', onStderr)

      // stdin：UTF-8 JSON 写入后立即 end（一次性传参，无交互）
      child.stdin?.on('error', (err) => {
        // EPIPE：子进程提前退出（如 exit 2 快速返回）时写 stdin 可能失败——非致命，结果仍按退出码判
        if (err?.code !== 'EPIPE') {
          warn(`xx-style-hooks-compat: stdin write error for "${hook.command}": ${err?.message ?? err}`)
        }
      })
      if (child.stdin?.writable) {
        // UTF-8 JSON + 换行：换行兼容 bash `read -r line` 型 hook——
        // 无换行时该类 hook 读不到完整行退出码 1 被误判失败（gh-30509）
        child.stdin.write(Buffer.from(payloadJson + '\n', 'utf8'))
        child.stdin.end()
      } else {
        warn(`xx-style-hooks-compat: "${hook.command}" 无可写 stdin（stdio 配置异常），继续按退出码判`)
      }

      const settle = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (runOpts.signal) runOpts.signal.removeEventListener('abort', onAbort)
        child.stdout?.off('data', onStdout)
        child.stderr?.off('data', onStderr)
        resolve({
          status: exitCodeRef.code,
          signal: exitCodeRef.signal,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
          timedOut,
          aborted,
          failedToRun: errorEvent !== null,
          ...(errorEvent !== null ? { errorMessage: errorEvent } : {}),
        })
      }

      // 超时：秒 → ms；无 hook.timeout 时用缺省上限兜底（hook.timeout ?? 600s）——防挂死 hook 阻塞瀑布
      const timeoutSec = typeof hook.timeout === 'number' && hook.timeout > 0 ? hook.timeout : defaultTimeoutSec
      let timer = null // 先声明后赋值：防御 spawnImpl 同步 emit error 时 settle 引用 TDZ
      timer = setTimeout(() => {
        timedOut = true
        warn(`xx-style-hooks-compat: hook "${hook.command}" 超时（${timeoutSec}s），已 kill`)
        try { child.kill() } catch { /* 已退出 */ }
        // 兜底：1s 后仍未退出则强杀
        setTimeout(() => { try { child.kill('SIGKILL') } catch { /* 已退出 */ } }, 1000).unref?.()
      }, timeoutSec * 1000)
      if (typeof timer.unref === 'function') timer.unref()

      // 中止：调用方取消 → kill 并标记（outcome:'cancelled' 路径）
      const onAbort = () => {
        aborted = true
        try { child.kill() } catch { /* 已退出 */ }
      }
      if (runOpts.signal) {
        if (runOpts.signal.aborted) onAbort()
        else runOpts.signal.addEventListener('abort', onAbort, { once: true })
      }

      // spawn 异步失败（ENOENT/EPERM/权限）：崩溃隔离——归一 failedToRun，不炸调用方
      child.on('error', (err) => {
        errorEvent = err?.message ?? String(err)
        settle()
      })

      // 退出码：'close' 事件携带 code/signal（全部 stdio 结束后触发，保证收满输出）
      const exitCodeRef = { code: null, signal: null }
      child.on('close', (code, signalName) => {
        exitCodeRef.code = code
        exitCodeRef.signal = signalName
        settle()
      })
    })
  }

  return { runHook }
}

/**
 * spawn 结果 → output.mjs interpretHookResult 入参形态（含 failedToRun/timeout/abort 归一）。
 * 崩溃隔离与超时的 onError 判定由 dispatch 层做（显式缺省，不在此隐式放行）。
 *
 * @param {object} runResult - runHook 产出
 * @param {object} hook
 * @returns {{ kind: 'ran'|'failed'|'timeout'|'aborted', exitCode: number, stdout: string, stderr: string }}
 */
export function classifyRunResult(runResult, hook) {
  if (runResult.failedToRun) return { kind: 'failed', exitCode: 1, stdout: runResult.stdout ?? '', stderr: runResult.errorMessage ?? 'Failed to run' }
  if (runResult.timedOut) return { kind: 'timeout', exitCode: 1, stdout: runResult.stdout ?? '', stderr: `[${hook.command}]: hook timed out` }
  if (runResult.aborted) return { kind: 'aborted', exitCode: 1, stdout: runResult.stdout ?? '', stderr: '' }
  return { kind: 'ran', exitCode: runResult.status ?? 1, stdout: runResult.stdout ?? '', stderr: runResult.stderr ?? '' }
}
