// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * names.mjs — MCP 服务器名/工具名的合法化与全名拼装规则。
 *
 * 规则：名字里凡不是英文字母、数字、下划线、短横线的字符，一律换成下划线；
 * 工具全名 = `mcp__` + 服务器名 + `__` + 工具名（两段各自先合法化）；
 * 反解时去掉 `mcp__` 前缀后按第一处 `__` 切开，工具名里后续的 `__` 原样保留。
 */

const PREFIX = 'mcp__'
const SEPARATOR = '__'

const NOT_ALLOWED_IN_IDENT = /[^A-Za-z0-9_-]/gu

/** 把任意名字压成只含 [A-Za-z0-9_-] 的标识符；null/undefined 视为空串。 */
export function toMcpIdent(raw) {
  // 带 u 标志：按码点（不是 UTF-16 单元）逐个判定，一个非法字符换一个下划线
  return String(raw ?? '').replace(NOT_ALLOWED_IN_IDENT, '_')
}

/** 由服务器名与工具名拼出宿主侧登记用的工具全名。 */
export function qualifiedMcpToolId(server, tool) {
  return [PREFIX, toMcpIdent(server), SEPARATOR, toMcpIdent(tool)].join('')
}

export function mcpInfoFromString(toolString) {
  if (typeof toolString !== 'string' || !toolString.startsWith(PREFIX)) return null
  const remainder = toolString.slice(PREFIX.length)
  const cut = remainder.indexOf(SEPARATOR)
  if (cut <= 0) return null
  const serverName = remainder.slice(0, cut)
  const toolName = remainder.slice(cut + SEPARATOR.length)
  if (!serverName || !toolName) return null
  return { serverName, toolName }
}
