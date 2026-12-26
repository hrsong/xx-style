// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * modes.mjs — 权限模式状态机（五种外部模式）与 plan 模式可见性限制产物。
 *
 * 状态机只维护当前模式与告警；planRestriction() 根据工具宇宙与副作用声明生成
 * {allow} 或降级 {deny} 的可见性限制（三级降级：allow-form → deny-form → none）。
 */
import { DSH_STRUCTURED_WRITE_TOOLS, DSH_READONLY_TOOLS } from './engine.mjs'

export const EXTERNAL_PERMISSION_MODES = Object.freeze([
  'acceptEdits',
  'bypassPermissions',
  'default',
  'dontAsk',
  'plan',
])

const SHELL_TOOLS = ['bash', 'pwsh']
const BUILTIN_READONLY = new Set([...DSH_READONLY_TOOLS, 'read', 'web_fetch', 'web_search'])

export function createModeMachine(opts = {}) {
  const state = { mode: 'default', warnings: [] }
  let current = 'default'

  if (opts && opts.defaultMode !== undefined) {
    if (EXTERNAL_PERMISSION_MODES.includes(opts.defaultMode)) {
      current = opts.defaultMode
    } else {
      state.warnings.push(`非法 defaultMode "${String(opts.defaultMode)}"，回退 default`)
      current = 'default'
    }
  }
  state.mode = current

  return {
    state,
    getMode() {
      return current
    },
    setMode(mode) {
      if (!EXTERNAL_PERMISSION_MODES.includes(mode)) {
        return { ok: false, error: `unknown mode "${String(mode)}"（合法值：${EXTERNAL_PERMISSION_MODES.join('/')}）` }
      }
      current = mode
      state.mode = mode
      return { ok: true, mode }
    },
    reset() {
      current = 'default'
      state.mode = 'default'
      return { ok: true, mode: 'default' }
    },
    planRestriction() {
      let universe = opts?.knownTools
      if (typeof universe === 'function') {
        try {
          universe = universe()
        } catch {
          universe = undefined
        }
      }
      if (!Array.isArray(universe) || universe.length === 0) {
        return {
          restriction: null,
          notes: ['planRestriction：无 knownTools 宇宙 → none（仅靠 pre-execute 兜底）'],
        }
      }
      const sideEffectOf = typeof opts?.sideEffectOf === 'function' ? opts.sideEffectOf : null
      const allow = []
      for (const name of universe) {
        if (typeof name !== 'string' || !name) continue
        if (DSH_STRUCTURED_WRITE_TOOLS.includes(name)) continue
        let declaredReadOnly = false
        if (sideEffectOf) {
          try {
            declaredReadOnly = sideEffectOf(name)?.readOnly === true
          } catch {
            declaredReadOnly = false
          }
        }
        if (BUILTIN_READONLY.has(name) || declaredReadOnly || SHELL_TOOLS.includes(name)) allow.push(name)
      }
      if (allow.length > 0) {
        return {
          restriction: { allow },
          notes: ['planRestriction：allow-form（只读工具与 shell 面可见，write/edit 排除；shell 由 pre-execute 兜底拦）'],
        }
      }
      return {
        restriction: { deny: [...DSH_STRUCTURED_WRITE_TOOLS] },
        notes: ['planRestriction：allow 为空 → 降级 deny-form（deny write/edit）'],
      }
    },
  }
}
