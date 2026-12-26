// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * matcher.mjs — 钩子 matcher 匹配、配置展开与事件筛选。
 *
 * 配置展开只收 command 型钩子；prompt 型与带 if 条件的钩子显式跳过并告警（不隐式放行）。
 */
import { PHASE1_EVENTS } from './meta.mjs'

const REGEX_META = /[\\[\]()*+?${}]/

/** 用 pattern 当正则去测 query；pattern 不是合法正则 → false */
function regexHit(pattern, query) {
  try {
    return new RegExp(pattern).test(query)
  } catch {
    return false
  }
}

/**
 * 钩子的 matcher 是否适用于本次 query：
 *  - matcher 没给（undefined/null/''）或 '*' → 一律适用；
 *  - 以 ^ 开头或以 $ 结尾 → 当正则；
 *  - 含 | → 候选列表，某个候选与 query 全等才适用；
 *  - 含正则元字符 → 当正则；
 *  - 否则字面全等。
 * query 没给按 '' 处理。
 */
export function matcherApplies(subject, spec) {
  if (spec === undefined || spec === null || spec === '' || spec === '*') return true
  const rule = String(spec)
  const query = subject === undefined || subject === null ? '' : String(subject)
  const anchored = rule.startsWith('^') || rule.endsWith('$')
  if (anchored) return regexHit(rule, query)
  if (rule.includes('|')) return rule.split('|').some((candidate) => candidate === query)
  if (REGEX_META.test(rule)) return regexHit(rule, query)
  return rule === query
}

/**
 * 展开某事件的 matcher 配置（settings.hooks[event] 数组）为可执行钩子列表。
 * @returns {Array<{event: string, matcher: string|undefined, config: object}>}
 */
export function expandHooksForEvent(eventName, rawMatchers, opts = {}) {
  const warn = opts.warn ?? (() => {})
  const out = []
  if (!Array.isArray(rawMatchers)) return out
  for (const entry of rawMatchers) {
    if (!entry || typeof entry !== 'object') continue
    const matcher = entry.matcher
    const hooks = Array.isArray(entry.hooks) ? entry.hooks : []
    for (const hook of hooks) {
      if (!hook || typeof hook !== 'object') continue
      if (hook.type !== 'command') {
        const t = hook.type === 'prompt' ? 'prompt' : String(hook.type ?? 'unknown')
        warn(`[hooks-compat] 事件 ${eventName}: 跳过未支持类型的钩子（type=${t}）；当前只支持 command 型，prompt/agent 等类型未实现`)
        continue
      }
      if (typeof hook.command !== 'string' || !hook.command.trim()) {
        warn(`[hooks-compat] 事件 ${eventName}: 跳过 command 为空的钩子`)
        continue
      }
      if (hook.if !== undefined && hook.if !== null && hook.if !== '') {
        warn(`[hooks-compat] 事件 ${eventName}: 钩子带 if 条件（${String(hook.if)}）——该条件属 M3 权限规则语法，一期不执行，显式跳过（不隐式放行）`)
        continue
      }
      let onError = hook.onError
      if (onError === undefined || onError === null) onError = 'allow'
      else if (onError !== 'allow' && onError !== 'deny') {
        warn(`[hooks-compat] 事件 ${eventName}: 钩子 onError 取值非法（${String(onError)}），按缺省 allow 处理`)
        onError = 'allow'
      }
      const config = {
        command: hook.command,
        timeout: hook.timeout,
        onError,
      }
      if (hook.shell !== undefined) config.shell = hook.shell
      out.push({ event: eventName, matcher, config })
    }
  }
  return out
}

/** 从合并后的 settings 收集 9 类事件的钩子注册表（Map：事件名 → 钩子列表） */
export function collectPhase1Hooks(settings, opts = {}) {
  const registry = new Map()
  if (!settings || typeof settings !== 'object') return registry
  const hooks = settings.hooks
  if (!hooks || typeof hooks !== 'object' || Array.isArray(hooks)) return registry
  const warn = opts.warn ?? (() => {})
  for (const eventName of Object.keys(PHASE1_EVENTS)) {
    if (!Array.isArray(hooks[eventName])) continue
    const expanded = expandHooksForEvent(eventName, hooks[eventName], { warn })
    if (expanded.length > 0) registry.set(eventName, expanded)
  }
  return registry
}

/** 选出发给某事件的匹配钩子：无 matcher 全入选；无 matchQuery 时不做筛选 */
export function selectMatchingHooks(hooks, eventName, matchQuery) {
  if (!Array.isArray(hooks)) return []
  return hooks.filter((hook) => {
    if (!hook || typeof hook !== 'object') return false
    if (matchQuery === undefined || matchQuery === null) return true
    if (hook.event !== undefined && eventName !== undefined && hook.event !== eventName) return false
    if (hook.matcher === undefined || hook.matcher === null) return true
    return matcherApplies(matchQuery, hook.matcher)
  })
}
