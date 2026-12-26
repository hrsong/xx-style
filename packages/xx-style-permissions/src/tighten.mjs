// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/src/tighten.mjs — 「收紧交集」原语
 *
 * M9 迁移接口（提供收紧交集原语，M9 为薄壳）：
 *   本函数与 M9 xx-style-agents 的 compile.js 现实现签名等价
 *   （tightenTools(parentAllow, childAllow) → string[]|undefined）。
 *   M9 迁移 = 改 import 自 '@howardsong/xx-style-permissions/tighten'，调用点零改动。
 *
 * 语义（与 compile.js 的契约一致）：
 *   @param parentAllow string[]|undefined — 父级允许面；undefined=全部（未知宇宙）
 *   @param childAllow  string[]|undefined — 子声明允许面；undefined=全部
 *   @returns string[]|undefined — 交集；任一方 undefined（=全部）则返回另一方；
 *           两方都 undefined 返回 undefined（=全部）。保序去重（父序优先）。
 *
 * 不变式（tests/tighten.test.mjs 性质测试背书）：
 *   结果集 ⊆ parentAllow 且 ⊆ childAllow（永不放大）。
 */

export function tightenTools(parentAllow, childAllow) {
  if (parentAllow === undefined) return childAllow === undefined ? undefined : dedupe(childAllow)
  if (childAllow === undefined) return dedupe(parentAllow)
  const pset = new Set(parentAllow)
  const out = []
  for (const t of childAllow) {
    if (pset.has(t) && !out.includes(t)) out.push(t)
  }
  return out
}

function dedupe(arr) {
  return [...new Set(arr)]
}
