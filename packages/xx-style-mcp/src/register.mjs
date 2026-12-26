// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-mcp/src/register.mjs — MCP tools/list 条目 → DSH ctx.tools.register 的 ToolDefinition 映射
 *
 * 命名规则：
 *   - toMcpIdent：[^a-zA-Z0-9_-] → '_'；
 *     'vendor.ai ' 前缀名另做下划线折叠。
 *   - qualifiedMcpToolId：`mcp__<sanitized server>__<sanitized tool>`。
 *
 * 映射面（MCP tools/list → ToolDefinition）：
 *   description = tool.description ?? ''（透传）
 *   parameters  = tool.inputSchema 透传，无 schema 兜底 {type:'object'}
 *   isConcurrencySafe = tool.annotations?.readOnlyHint ?? false
 *   tools/call  = {name: 原始 tool 名, arguments: args}（server 侧见原始名，不带 mcp__ 前缀）
 *   工具超时 = MCP_TOOL_TIMEOUT env（缺省 100_000_000≈不限）；仅显式有限值时声明
 *   DSH ToolDefinition.timeoutMs（契约：声明须转发 exec.signal——execute 已转发）。
 *
 * DSH ToolDefinition 形态：
 *   {name, description, parameters(JSON Schema), output:{schema, render(args,value)→ContentBlock[]},
 *    execute(args, exec)→Promise<canonical>}；ContentBlock text 块 = {type:'text', text}。
 *
 * 结果归一：
 *   CallToolResult {content:[...], isError?, structuredContent?} → canonical
 *   {content: 原样数组(缺省[]), isError: boolean(缺省 false), structuredContent?}。
 *   本包按 result.isError 面（MCP spec 语义）归一不抛；上游工具则检出 isError 后抛
 *   McpToolCallError，再经包装错误文本达模型。两者模型可见效果
 *   等价（错误信息都会到模型），实现形态不同。
 */
import { qualifiedMcpToolId } from './names.mjs'

/** 归一 canonical 值：MCP CallToolResult → 本包 output.schema 契约面 */
export function normalizeCallToolResult(result) {
  const r = result && typeof result === 'object' ? result : {}
  return {
    content: Array.isArray(r.content) ? r.content : [],
    isError: r.isError === true,
    ...(r.structuredContent !== undefined ? { structuredContent: r.structuredContent } : {}),
  }
}

/** MCP content 块 → DSH ContentBlock[]（text 直显；image/audio/resource 降级文本占位——
 *  DSH image 块需 attachment 引用（dsh-llm types.d.ts:68-77），无落盘面，占位） */
export function renderContentBlocks(blocks) {
  const out = []
  for (const b of Array.isArray(blocks) ? blocks : []) {
    if (b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string') {
      out.push({ type: 'text', text: b.text })
      continue
    }
    const kind = b && typeof b === 'object' ? String(b.type ?? 'unknown') : 'unknown'
    if (kind === 'image' || kind === 'audio') {
      const mime = b?.mimeType ?? 'unknown'
      const bytes = typeof b?.data === 'string' ? b.data.length : 0
      out.push({ type: 'text', text: `[MCP ${kind} 内容块（mimeType=${mime}, base64≈${bytes} 字符）——直显待宿主 attachment 面，一期占位]` })
      continue
    }
    if (kind === 'resource_link') {
      out.push({ type: 'text', text: `[MCP 资源链接: ${b?.uri ?? '?'}（name=${b?.name ?? '?'}）]` })
      continue
    }
    if (kind === 'resource') {
      const res = b?.resource ?? {}
      if (typeof res.text === 'string') out.push({ type: 'text', text: res.text })
      else out.push({ type: 'text', text: `[MCP 嵌入资源: ${res?.uri ?? '?'}（blob ${typeof res?.blob === 'string' ? res.blob.length : 0} 字符 base64）——一期占位]` })
      continue
    }
    let text = `[MCP 未知内容块 type=${kind}]`
    try { text += ' ' + JSON.stringify(b).slice(0, 200) } catch { /* 不可序列化则略 */ }
    out.push({ type: 'text', text })
  }
  if (out.length === 0) out.push({ type: 'text', text: '(MCP 工具返回空内容)' })
  return out
}

/** canonical 值的 output.schema（保守最小面；额外键 JSON Schema 缺省放行） */
export const OUTPUT_SCHEMA = {
  type: 'object',
  properties: {
    content: { type: 'array', description: 'MCP content blocks（协议原样透传）' },
    isError: { type: 'boolean', description: 'MCP 工具执行错误标志（result.isError）' },
  },
  required: ['content', 'isError'],
}

/**
 * 由 tools/list 条目构造 ToolDefinition。
 * @param deps {serverName, tool, ensureConnection(serverName)→{client}, gate?, onKillswitch?, toolTimeoutMs?}
 *   gate = 入口件 hooksKillswitch 闸（缺省恒开）；execute 首行消费，命中即拒绝执行（热急停）。
 *   onKillswitch = 命中时的撤销回调（manager 注入：撤销该 server 已注册工具）。
 */
export function toolDefinitionFor(deps) {
  const { serverName, tool, ensureConnection, gate, onKillswitch, toolTimeoutMs } = deps
  const originalName = typeof tool?.name === 'string' ? tool.name : String(tool?.name)
  const description = typeof tool?.description === 'string' ? tool.description : ''
  const parameters = tool?.inputSchema && typeof tool.inputSchema === 'object' && !Array.isArray(tool.inputSchema)
    ? tool.inputSchema
    : { type: 'object', properties: {} }

  const def = {
    name: qualifiedMcpToolId(serverName, originalName),
    description,
    parameters,
    output: {
      schema: OUTPUT_SCHEMA,
      render(args, value) {
        const v = normalizeCallToolResult(value)
        const blocks = renderContentBlocks(v.content)
        if (v.isError && !v.content.some(b => b?.type === 'text')) {
          return [{ type: 'text', text: '(MCP 工具报错但无错误文本)' }, ...blocks]
        }
        return blocks
      },
    },
    async execute(args, exec) {
      // 族级急停闸 killswitch 首行：命中即拒绝执行（不连 server、不发 tools/call）并撤销已注册工具
      if (typeof gate === 'function' && !gate()) {
        if (typeof onKillswitch === 'function') {
          try { onKillswitch() } catch { /* 撤销失败仍拒绝执行 */ }
        }
        throw new Error(`MCP server "${serverName}" tool "${originalName}": killswitch 已停用（hooksKillswitch 标记命中），拒绝执行`)
      }
      // 惰性重连：连接已断则先重连一次（清缓存→下次调用重连）
      const conn = await ensureConnection(serverName)
      try {
        const result = await conn.client.callTool(originalName, args ?? {}, {
          signal: exec?.signal, // 契约：timeoutMs 声明面须转发 exec.signal
          ...(Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0 && toolTimeoutMs !== 100_000_000
            ? { timeoutMs: toolTimeoutMs }
            : {}),
        })
        return normalizeCallToolResult(result)
      } catch (err) {
        // 协议/超时错误归一后上抛（DSH 呈现工具错误）；isError 面已在 resolve 路径如实返回
        const e = err instanceof Error ? err : new Error(String(err))
        if (!e.message.startsWith(`MCP`)) e.message = `MCP server "${serverName}" tool "${originalName}": ${e.message}`
        throw e
      }
    },
  }
  // annotations.readOnlyHint → 并发安全
  if (tool?.annotations?.readOnlyHint === true) def.isConcurrencySafe = () => true
  // 显式有限工具超时才声明 DSH timeoutMs（缺省 100_000_000 ≈ 不限，声明反而误导调度面）
  if (Number.isFinite(toolTimeoutMs) && toolTimeoutMs > 0 && toolTimeoutMs !== 100_000_000) def.timeoutMs = toolTimeoutMs
  return def
}
