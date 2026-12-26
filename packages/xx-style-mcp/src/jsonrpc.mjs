// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-mcp/src/jsonrpc.mjs — JSON-RPC 2.0 消息编解码与错误归一（纯函数，零 IO）
 *
 * 帧协议（Content-Length 头或行分隔）：
 *   MCP stdio 传输 = 行分隔 JSON，非 Content-Length 头（那是 LSP 的帧）。
 *   锚：MCP spec 2025-06-18 basic/transports §stdio ——
 *   "Messages are delimited by newlines, and MUST NOT contain embedded newlines"，
 *   全文 UTF-8；server 不得向 stdout 写非 MCP 消息，client 不得向 stdin 写非 MCP 消息。
 *   同帧形态：行分隔 JSON（UTF-8）。
 *
 * JSON-RPC 2.0 纪律：
 *   - request：{jsonrpc:'2.0', id, method, params?}；id 为 string/number（MCP 禁 null id）。
 *   - notification：{jsonrpc:'2.0', method, params?}（无 id）。
 *   - response：{jsonrpc:'2.0', id, result} 或 {jsonrpc:'2.0', id, error:{code,message,data?}}。
 *   - MCP 禁 batch（数组形态）；收到按 -32600 处理。
 *   - 解析失败（非法 JSON 行）：回 -32700，id 置 null（JSON-RPC 2.0 §4.1）。
 */

export const JSONRPC_VERSION = '2.0'

/** JSON-RPC 2.0 §5 + MCP 保留码 */
export const ErrorCodes = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
}
/** server 自定义码保留区间（JSON-RPC 2.0 §5.1） */
export const SERVER_ERROR_RANGE = [-32000, -32099]

export function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** JSON-RPC id 合法性：string 或 number（MCP 侧请求禁 null——spec versioning 未开 null id 面） */
export function isValidId(id) {
  return typeof id === 'string' || typeof id === 'number'
}

/** request：有 method 且带合法 id */
export function isRequest(msg) {
  return isObject(msg) && msg.jsonrpc === JSONRPC_VERSION && typeof msg.method === 'string' && isValidId(msg.id)
}

/** notification：有 method 且无 id */
export function isNotification(msg) {
  return isObject(msg) && msg.jsonrpc === JSONRPC_VERSION && typeof msg.method === 'string' && msg.id === undefined
}

/** response：带合法 id 且 result / error 至少一个 */
export function isResponse(msg) {
  if (!isObject(msg) || msg.jsonrpc !== JSONRPC_VERSION || !isValidId(msg.id)) return false
  return 'result' in msg || isObject(msg.error)
}

/** 出站编码：一行 JSON + '\n'（spec stdio 帧形态） */
export function encodeMessage(msg) {
  return JSON.stringify(msg) + '\n'
}

/**
 * 入站解码器：feed(chunk: string) → 逐条吐出 {ok:true, message} ；
 * 非法 JSON 行吐 {ok:false, parseError:{code:-32700, message, id:null}}（调用方据此回 -32700）。
 * 行分隔容忍 \r\n；空行跳过。
 */
export function createMessageDecoder() {
  let buf = ''
  return {
    feed(chunk) {
      const out = []
      buf += chunk
      let idx
      while ((idx = buf.indexOf('\n')) !== -1) {
        let line = buf.slice(0, idx)
        buf = buf.slice(idx + 1)
        if (line.endsWith('\r')) line = line.slice(0, -1)
        if (line.trim() === '') continue
        try {
          out.push({ ok: true, message: JSON.parse(line) })
        } catch (e) {
          out.push({
            ok: false,
            parseError: {
              code: ErrorCodes.PARSE_ERROR,
              message: `Parse error: ${e?.message ?? String(e)}`,
              id: null,
            },
          })
        }
      }
      return out
    },
  }
}

/**
 * JSON-RPC error 对象 → Error 归一：message = `MCP error <code>: <message>`，data 摘要附后。
 * 错误归一形态与 MCP 规范约定一致；此处自实现。
 */
export function normalizeRpcError(error) {
  const code = isObject(error) && typeof error.code === 'number' ? error.code : ErrorCodes.INTERNAL_ERROR
  const message = isObject(error) && typeof error.message === 'string' ? error.message : 'Unknown JSON-RPC error'
  let text = `MCP error ${code}: ${message}`
  if (isObject(error) && error.data !== undefined) {
    try {
      const dataText = JSON.stringify(error.data)
      if (dataText && dataText.length <= 200) text += ` (data: ${dataText})`
      else text += ` (data: ${dataText ? dataText.slice(0, 200) + '…' : ''})`
    } catch {
      /* data 不可序列化则略 */
    }
  }
  const err = new Error(text)
  err.code = code
  err.mcpError = { code, message, data: isObject(error) ? error.data : undefined }
  return err
}

/** 构造 error response 消息（id 未知时置 null） */
export function errorReply(id, code, message, data) {
  const error = { code, message }
  if (data !== undefined) error.data = data
  return { jsonrpc: JSONRPC_VERSION, id: id ?? null, error }
}
