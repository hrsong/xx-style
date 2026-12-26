// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-hooks-compat/src/dispatch.mjs — hook 调度层：每次 dispatch 重读配置 + 并行执行 + onError 判定
 *
 * hook 授权不缓存：每次工具调用/事件触发都经 settings loader 重新解析 hooks 注册表——
 * revoke/收紧立即生效；本模块不持有任何 hook 配置缓存。
 * 禁隐式缺省：spawn 失败/超时的方向由每条 hook 的 onError 显式字段决定，
 * 缺省 allow（fail-open）写进契约（README）；deny 仅阻断型事件生效（meta.mjs BLOCKING_EVENTS）。
 *
 * 执行形态：同事件多 hook 并行跑，Promise.all 全部落定后聚合
 * （decision.mjs aggregateOutcomes：deny > ask > allow > 放行）。
 */

import { collectPhase1Hooks, selectMatchingHooks } from './matcher.mjs'
import { interpretHookResult, spawnFailureOutcome, timeoutOutcome, cancelledOutcome } from './output.mjs'
import { classifyRunResult } from './runner.js'
import { serializeHookInput } from './input.mjs'
import { aggregateOutcomes } from './decision.mjs'
import { BLOCKING_EVENTS, PHASE1_EVENTS } from './meta.mjs'

/**
 * @param {object} deps
 * @param {(workdir: string) => Promise<object>|object} deps.loadSettings - 每次调用按 workdir 重新解析
 *        M1 settings（授权不缓存；workdir 由各事件载荷取会话工作目录）
 * @param {{ runHook(hook, payloadJson, runOpts): Promise<object> }} deps.runner - createRunner 产出
 * @param {(msg: string) => void} [deps.warn] - 告警收集（未承载字段/执行失败线索）
 * @param {(line: object) => void} [deps.log] - 台账写入（stderrForUser/non-blocking 线索）
 */
export function createDispatch(deps) {
  const warn = deps.warn ?? (() => {})
  const log = deps.log ?? (() => {})

  /**
   * 对一个钩子事件执行全部匹配 hooks。
   * @param {object} p
   * @param {string} p.event - 钩子事件名（9 类之一）
   * @param {object} p.input - input.mjs 组装好的 stdin JSON（已含 BaseHookInput + 事件字段）
   * @param {string} p.matchQuery - matcher 取值（tool_name/source/reason/agent_type/provider…）
   * @param {AbortSignal} [p.signal]
   * @param {string} [p.cwd]
   * @returns {Promise<{ aggregated: object, notes: string[] }>} 无 hooks 配置时 aggregated.outcome='success' 且无 notes
   */
  async function dispatchEvent(p) {
    const meta = PHASE1_EVENTS[p.event]
    if (!meta) throw new Error(`xx-style-hooks-compat: 事件 "${p.event}" 不在一期范围（meta.mjs PHASE1_EVENTS）`)

    // dispatch 前按本次调用的 workdir 重解析配置；解析失败按「无 hooks」处理并告警（显式，不静默）
    let settings
    try {
      settings = await deps.loadSettings(p.cwd ?? process.cwd())
    } catch (err) {
      warn(`xx-style-hooks-compat: hooks 配置重读失败（按无 hooks 处理）：${err?.message ?? err}`)
      return { aggregated: { outcome: 'success' }, notes: [] }
    }
    const registry = collectPhase1Hooks(settings, { warn })
    const eventHooks = registry.get(p.event)
    if (!eventHooks || eventHooks.length === 0) return { aggregated: { outcome: 'success' }, notes: [] }

    const matched = selectMatchingHooks(eventHooks, p.event, p.matchQuery)
    if (matched.length === 0) return { aggregated: { outcome: 'success' }, notes: [] }

    const payloadJson = serializeHookInput(p.input)
    const isBlockingEvent = BLOCKING_EVENTS.includes(p.event)

    // 并行执行；单个 hook 崩溃/超时不炸其余（崩溃隔离）
    const results = await Promise.all(matched.map(async (hook) => {
      try {
        const run = await deps.runner.runHook(hook.config, payloadJson, { signal: p.signal, cwd: p.cwd })
        const classified = classifyRunResult(run, hook.config)

        if (classified.kind === 'aborted') {
          log({ kind: 'hook-cancelled', event: p.event, command: hook.config.command })
          return { outcome: cancelledOutcome(), hook }
        }

        if (classified.kind === 'failed') {
          const outcome = resolveOnError(hook, isBlockingEvent, spawnFailureOutcome(classified.stderr), p.event)
          log({ kind: 'hook-non-blocking-error', event: p.event, command: hook.config.command, stderr: outcome.stderrForUser })
          return { outcome, hook }
        }
        if (classified.kind === 'timeout') {
          const outcome = resolveOnError(hook, isBlockingEvent, timeoutOutcome(hook.config.command, hook.config.timeout ?? 0), p.event)
          log({ kind: 'hook-non-blocking-error', event: p.event, command: hook.config.command, stderr: outcome.stderrForUser, timedOut: true })
          return { outcome, hook }
        }

        const outcome = interpretHookResult({
          exitCode: classified.exitCode,
          stdout: classified.stdout,
          stderr: classified.stderr,
          command: hook.config.command,
          hookEvent: p.event,
        })

        // 通用诊断行：每次 hook 执行的退出码/stdout 头部/归一结果
        log({
          kind: 'hook-outcome',
          event: p.event,
          command: hook.config.command,
          exitCode: classified.exitCode,
          stdoutHead: classified.stdout.slice(0, 400),
          stderrHead: classified.stderr.slice(0, 200),
          outcome: outcome.outcome,
          behavior: outcome.behavior,
          reason: outcome.reason,
        })

        // transcript 语义：stdout 记台账（tools/result 观察自记承载，方案「退出码语义承载声明」）
        if (meta.stdoutSemantics === 'transcript' && (outcome.stdoutForTranscript ?? outcome.plainStdout)) {
          log({
            kind: 'hook-stdout-transcript',
            event: p.event,
            command: hook.config.command,
            stdout: (outcome.stdoutForTranscript ?? outcome.plainStdout).slice(0, 2000),
          })
        }
        if (outcome.outcome === 'non_blocking_error') {
          log({ kind: 'hook-non-blocking-error', event: p.event, command: hook.config.command, stderr: outcome.stderrForUser })
        }
        return { outcome, hook }
      } catch (err) {
        // 崩溃隔离兜底：runner 之上的任何异常归一为 onError 判定
        return { outcome: resolveOnError(hook, isBlockingEvent, spawnFailureOutcome(String(err?.message ?? err)), p.event), hook }
      }
    }))

    const { aggregated, notes: aggNotes } = aggregateOutcomes(results)
    const notes = [...aggNotes, ...results
      .filter((r) => r.outcome.outcome === 'non_blocking_error')
      .map((r) => `${r.hook.config.command}: ${r.outcome.stderrForUser}`)]
    return { aggregated, notes }
  }

  return { dispatchEvent }
}

/**
 * onError 判定（显式缺省）：缺省 allow=非阻塞错误处理（只报用户不阻断）；
 * onError:'deny' 且当前事件为阻断型 → 升级为 blocking（阻断）。
 * deny 对非阻断型事件无效（降级回告警）。
 */
function resolveOnError(hook, isBlockingEvent, outcome, eventName) {
  if (hook.config.onError === 'deny' && isBlockingEvent) {
    return {
      outcome: 'blocking',
      behavior: 'deny',
      reason: `[${hook.config.command}]: hook execution failed (${outcome.stderrForUser})`,
      stderrForUser: outcome.stderrForUser,
    }
  }
  return outcome // 缺省 allow：spawnFailureOutcome/timeoutOutcome 本身即非阻塞形态
}
