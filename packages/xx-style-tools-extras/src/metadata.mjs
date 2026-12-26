// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-tools-extras/src/metadata.mjs — 工具副作用结构化声明
 *
 * 设计依据：
 *   M6 注册的每个工具附带 sideEffectScope（none/workspace/git/network/system）
 *   + readOnly/destructive/concurrentSafe 结构化声明，供 M3 权限引擎消费不猜调用点。
 *   DSH ToolDefinition 无原生字段（dsh-tools contracts.d.ts ToolDefinition 仅
 *   name/description/parameters/output/execute/isConcurrencySafe/present*），故挂
 *   M6 内部注册表映射，不伪装成 DSH 原生。
 *
 * 值来源：缺省 fail-closed：
 *   isConcurrencySafe 缺省 false、isReadOnly 缺省 false（assume writes）、
 *   isDestructive 缺省 false（仅不可逆操作才置 true）。
 *   部分工具按输入动态判（isReadOnly(input)），M6 声明为「静态声明 + 可选 refine」：
 *   refine(args) 承载按输入判定面（如 Config isReadOnly = value===undefined）。
 */

export const SIDE_EFFECT_SCOPES = ['none', 'workspace', 'git', 'network', 'system']

/**
 * 构造一条结构化声明。
 * @param {object} spec
 * @param {'none'|'workspace'|'git'|'network'|'system'} spec.sideEffectScope
 *   单值口径：取该工具所有副作用里最宽的 scope（M3 收紧交集消费面用单值）。
 * @param {boolean} spec.readOnly      // isReadOnly 缺省值（fail-closed=false）
 * @param {boolean} [spec.destructive] // isDestructive 缺省 false
 * @param {boolean} [spec.concurrentSafe] // isConcurrencySafe 缺省 false
 * @param {(args: unknown) => boolean} [spec.refineReadOnly] // isReadOnly(input) 按输入判定面
 * @param {(args: unknown) => boolean} [spec.refineDestructive] // isDestructive(input)
 * @param {string} spec.compatAnchor // 审计锚（如 tool-spec:<工具名>）
 * @param {string} [spec.note]   // 判定依据一句话
 */
export function declareSideEffects(spec) {
  const missing = []
  if (!SIDE_EFFECT_SCOPES.includes(spec.sideEffectScope)) missing.push('sideEffectScope')
  if (typeof spec.readOnly !== 'boolean') missing.push('readOnly')
  if (typeof spec.destructive !== 'boolean') missing.push('destructive')
  if (typeof spec.concurrentSafe !== 'boolean') missing.push('concurrentSafe')
  if (missing.length > 0 || !spec.compatAnchor) {
    // 声明缺失的工具按「不可自动放行」处理（宁可 ask 不可漏判）。
    return {
      complete: false,
      sideEffectScope: spec.sideEffectScope ?? null,
      readOnly: null,
      destructive: null,
      concurrentSafe: null,
      autoApprovable: false,
      reason: `declaration incomplete: missing ${missing.join(', ') || 'compatAnchor'}`,
      compatAnchor: spec.compatAnchor ?? null,
      note: spec.note ?? null,
    }
  }
  return {
    complete: true,
    sideEffectScope: spec.sideEffectScope,
    readOnly: spec.readOnly,
    destructive: spec.destructive,
    concurrentSafe: spec.concurrentSafe,
    // M3 消费口径：readOnly 且非 destructive 且 scope≠system/network 才可讨论自动放行；
    // 最终放行判定权在 M3（验证权不在产出方），本字段只是声明侧的初筛。
    autoApprovable: spec.readOnly && !spec.destructive && spec.sideEffectScope !== 'system' && spec.sideEffectScope !== 'network',
    refineReadOnly: typeof spec.refineReadOnly === 'function' ? spec.refineReadOnly : null,
    refineDestructive: typeof spec.refineDestructive === 'function' ? spec.refineDestructive : null,
    compatAnchor: spec.compatAnchor,
    note: spec.note ?? null,
  }
}

/**
 * 按输入精化只读判定。无 refine 时回静态声明。
 */
export function isReadOnlyFor(declaration, args) {
  if (declaration?.refineReadOnly) return !!declaration.refineReadOnly(args)
  return !!declaration?.readOnly
}

/** 按输入精化破坏性判定。 */
export function isDestructiveFor(declaration, args) {
  if (declaration?.refineDestructive) return !!declaration.refineDestructive(args)
  return !!declaration?.destructive
}
