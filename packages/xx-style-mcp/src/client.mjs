// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * client.mjs — MCP 客户端：initialize 握手、版本协商、请求/通知收发、超时与取消、错误归一。
 *
 * 协议要点：
 *   - 首请求 id=1，initialize 回报版本必须在支持集内，否则关通道并抛 McpVersionError；
 *   - 握手成功后必发 notifications/initialized；
 *   - 请求超时或调用方 signal 中止 → 发 notifications/cancelled 并拒绝；
 *   - 连接关闭 → 所有 pending 拒绝（code -32000，附 closeInfo）；
 *   - server→client 请求：ping 回空 result；未知方法回 -32601；batch 回 -32600。
 */
import {
  JSONRPC_VERSION,
  ErrorCodes,
  errorReply,
  normalizeRpcError,
} from './jsonrpc.mjs'

export const LATEST_PROTOCOL_VERSION = '2025-11-25'
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07']
export const DEFAULT_CONNECT_TIMEOUT_MS = 30000
export const DEFAULT_REQUEST_TIMEOUT_MS = 60000
export const DEFAULT_TOOL_TIMEOUT_MS = 100_000_000

function parseEnvMs(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : fallback
}

export function connectTimeoutMsFromEnv(env = process.env) {
  return parseEnvMs(env?.MCP_TIMEOUT, DEFAULT_CONNECT_TIMEOUT_MS)
}

export function toolTimeoutMsFromEnv(env = process.env) {
  return parseEnvMs(env?.MCP_TOOL_TIMEOUT, DEFAULT_TOOL_TIMEOUT_MS)
}

export class McpTimeoutError extends Error {
  constructor(message, code = 'MCP_TIMEOUT') {
    super(message)
    this.name = 'McpTimeoutError'
    this.code = code
  }
}

export class McpVersionError extends Error {
  constructor(version) {
    super(`MCP 协议版本不支持：server 返回 ${version}，客户端支持集为 ${SUPPORTED_PROTOCOL_VERSIONS.join(', ')}`)
    this.name = 'McpVersionError'
    this.version = version
  }
}

export class McpClient {
  constructor(opts = {}) {
    this.name = opts.name ?? 'mcp-server'
    this.transport = opts.transport
    this.connectTimeoutMs = Number.isFinite(opts.connectTimeoutMs) ? opts.connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
    this.requestTimeoutMs = Number.isFinite(opts.requestTimeoutMs) ? opts.requestTimeoutMs : DEFAULT_REQUEST_TIMEOUT_MS
    this.listTimeoutMs = Number.isFinite(opts.listTimeoutMs) ? opts.listTimeoutMs : this.requestTimeoutMs
    this.onNotification = typeof opts.onNotification === 'function' ? opts.onNotification : null
    this.onLog = typeof opts.log === 'function' ? opts.log : () => {}

    this.nextId = 1
    this.pending = new Map()
    this.closed = false
    this.closeInfo = null
    this.negotiatedVersion = null
    this.serverInfo = null
    this.capabilities = null
    this.instructions = undefined

    if (this.transport) {
      if (typeof this.transport.onMessage === 'function') this.transport.onMessage((msg) => this._handleMessage(msg))
      if (typeof this.transport.onError === 'function') this.transport.onError((err) => this._handleTransportError(err))
      if (typeof this.transport.onClose === 'function') this.transport.onClose((info) => this._handleClose(info))
    }
  }

  async initialize() {
    const result = await this.request(
      'initialize',
      {
        protocolVersion: LATEST_PROTOCOL_VERSION,
        capabilities: {},
        clientInfo: { name: 'xx-style-mcp', version: '1.1.0' },
      },
      { timeoutMs: this.connectTimeoutMs },
    )
    const version = result && typeof result === 'object' ? result.protocolVersion : undefined
    if (!SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      try {
        await this.close()
      } catch {
        /* 关闭失败不掩盖版本错误 */
      }
      throw new McpVersionError(version)
    }
    this.negotiatedVersion = version
    this.serverInfo = result.serverInfo ?? null
    this.capabilities = result.capabilities ?? null
    this.instructions = result.instructions
    await this.notify('notifications/initialized')
    return result
  }

  async notify(method, params) {
    const msg = { jsonrpc: JSONRPC_VERSION, method }
    if (params !== undefined) msg.params = params
    await this.transport.send(msg)
  }

  _sendCancelled(requestId, reason) {
    try {
      Promise.resolve(
        this.transport.send({
          jsonrpc: JSONRPC_VERSION,
          method: 'notifications/cancelled',
          params: { requestId, reason },
        }),
      ).catch(() => {})
    } catch {
      /* 通道已关则忽略 */
    }
  }

  request(method, params, opts = {}) {
    if (this.closed) {
      const err = new Error('MCP connection closed')
      err.code = -32000
      err.closeInfo = this.closeInfo
      return Promise.reject(err)
    }
    const id = this.nextId++
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : this.requestTimeoutMs
    const signal = opts.signal

    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        this._sendCancelled(id, '调用方已中止（aborted）')
        reject(new McpTimeoutError(`MCP 请求 ${method} 被调用方中止（aborted）`))
        return
      }

      const entry = { resolve, reject, timer: null, signal, abortHandler: null, method, sent: false }
      const cleanup = () => {
        if (entry.timer) clearTimeout(entry.timer)
        if (signal && entry.abortHandler) {
          try {
            signal.removeEventListener('abort', entry.abortHandler)
          } catch {
            /* ignore */
          }
        }
      }
      const fail = (err) => {
        if (!this.pending.has(id)) return
        cleanup()
        this.pending.delete(id)
        reject(err)
      }
      entry.fail = fail

      if (timeoutMs > 0 && Number.isFinite(timeoutMs)) {
        entry.timer = setTimeout(() => {
          if (!this.pending.has(id)) return
          this._sendCancelled(id, `请求超时（timed out after ${timeoutMs}ms）`)
          fail(new McpTimeoutError(`MCP 请求 ${method} 超时（timeout after ${timeoutMs}ms）`))
        }, timeoutMs)
        if (typeof entry.timer.unref === 'function') entry.timer.unref()
      }

      if (signal && typeof signal.addEventListener === 'function') {
        entry.abortHandler = () => {
          if (!this.pending.has(id)) return
          this._sendCancelled(id, '调用方中止（aborted）')
          fail(new McpTimeoutError(`MCP 请求 ${method} 被调用方中止（aborted）`))
        }
        signal.addEventListener('abort', entry.abortHandler, { once: true })
      }

      this.pending.set(id, entry)
      const msg = { jsonrpc: JSONRPC_VERSION, id, method }
      if (params !== undefined) msg.params = params
      Promise.resolve(this.transport.send(msg)).catch((err) => {
        fail(normalizeRpcError({ code: ErrorCodes.INTERNAL_ERROR, message: err?.message ?? String(err) }))
      })
    })
  }

  _handleMessage(msg) {
    if (Array.isArray(msg)) {
      // JSON-RPC batch 不支持：回一条 id=null 的 -32600
      try {
        Promise.resolve(this.transport.send(errorReply(null, -32600, 'Invalid Request：不支持 JSON-RPC batch 数组'))).catch(() => {})
      } catch {
        /* ignore */
      }
      return
    }
    if (!msg || typeof msg !== 'object') return

    const hasId = msg.id !== undefined && msg.id !== null
    const isResponse = hasId && msg.method === undefined && (msg.result !== undefined || msg.error !== undefined)
    if (isResponse) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      this.pending.delete(msg.id)
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.abortHandler) {
        try {
          entry.signal.removeEventListener('abort', entry.abortHandler)
        } catch {
          /* ignore */
        }
      }
      if (msg.error !== undefined) entry.reject(normalizeRpcError(msg.error))
      else entry.resolve(msg.result)
      return
    }

    if (msg.method !== undefined && !hasId) {
      // 通知：未知通知忽略，不回写
      if (this.onNotification && msg.method.startsWith('notifications/')) {
        try {
          this.onNotification(msg.method, msg.params)
        } catch (e) {
          this.onLog(`通知处理异常（${msg.method}）：${e?.message ?? e}`)
        }
      }
      return
    }

    if (msg.method !== undefined && hasId) {
      // server → client 请求
      if (msg.method === 'ping') {
        try {
          Promise.resolve(this.transport.send({ jsonrpc: JSONRPC_VERSION, id: msg.id, result: {} })).catch(() => {})
        } catch {
          /* ignore */
        }
        return
      }
      try {
        Promise.resolve(
          this.transport.send(errorReply(msg.id, -32601, `Method not found: ${msg.method}`)),
        ).catch(() => {})
      } catch {
        /* ignore */
      }
      return
    }

    // 信封残缺但带 id → -32600
    if (hasId) {
      try {
        Promise.resolve(
          this.transport.send(errorReply(msg.id, -32600, 'Invalid Request：信封缺少 method 或 result/error')),
        ).catch(() => {})
      } catch {
        /* ignore */
      }
    }
  }

  _handleTransportError(err) {
    this.onLog(`transport 错误：${err?.message ?? err}`)
  }

  _handleClose(info) {
    this.closed = true
    this.closeInfo = info ?? null
    const err = new Error(
      `MCP connection closed（连接已关闭：exitCode=${info?.exitCode ?? 'null'}，signal=${info?.signal ?? 'null'}）`,
    )
    err.code = -32000
    err.closeInfo = info ?? null
    for (const [id, entry] of [...this.pending.entries()]) {
      this.pending.delete(id)
      if (entry.timer) clearTimeout(entry.timer)
      if (entry.signal && entry.abortHandler) {
        try {
          entry.signal.removeEventListener('abort', entry.abortHandler)
        } catch {
          /* ignore */
        }
      }
      entry.reject(err)
    }
  }

  async close() {
    this.closed = true
    if (this.transport && typeof this.transport.close === 'function') {
      try {
        await this.transport.close()
      } catch {
        /* ignore */
      }
    }
  }

  async listTools(opts = {}) {
    const timeoutMs = Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : this.listTimeoutMs
    const result = await this.request('tools/list', {}, { timeoutMs, signal: opts.signal })
    return Array.isArray(result?.tools) ? result.tools : []
  }

  async callTool(name, args = {}, opts = {}) {
    return this.request(
      'tools/call',
      { name, arguments: args ?? {} },
      { timeoutMs: opts.timeoutMs, signal: opts.signal },
    )
  }
}
