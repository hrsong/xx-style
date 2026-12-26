// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * manager.mjs — 多个 MCP server 的连接生命周期与工具注册管理。
 *
 * 状态机：connecting → connected / failed；进程退出 → disconnected（工具保留，惰性重连）。
 * tools/list_changed 通知触发重新列工具；重连或 dispose 前先撤销旧注册再重注册/清理。
 */
import { StdioTransport } from './transport.mjs'
import { McpClient, SUPPORTED_PROTOCOL_VERSIONS } from './client.mjs'
import { toolDefinitionFor } from './register.mjs'

const STATE = Object.freeze({
  CONNECTED: 'connected',
  CONNECTING: 'connecting',
  DISCONNECTED: 'disconnected',
  FAILED: 'failed',
})

export { STATE as CONNECTION_STATES, SUPPORTED_PROTOCOL_VERSIONS }

export class McpManager {
  constructor(opts = {}) {
    const list = Array.isArray(opts.servers) ? opts.servers : []
    this.servers = list
    this.serverMap = new Map()
    for (const s of list) {
      if (s && typeof s.name === 'string') this.serverMap.set(s.name, s)
    }
    this.ctx = opts.ctx
    this.transportFactory = typeof opts.transportFactory === 'function' ? opts.transportFactory : null
    this.connectTimeoutMs = Number.isFinite(opts.connectTimeoutMs) ? opts.connectTimeoutMs : 30000
    this.listTimeoutMs = Number.isFinite(opts.listTimeoutMs) ? opts.listTimeoutMs : 60000
    this.toolTimeoutMs = Number.isFinite(opts.toolTimeoutMs) ? opts.toolTimeoutMs : undefined
    this.log = typeof opts.log === 'function' ? opts.log : () => {}
    this.gate = typeof opts.gate === 'function' ? opts.gate : () => true
    this.conns = new Map()
    this.disposed = false
  }

  _defaultTransport(entry) {
    const cfg = entry?.config ?? {}
    return new StdioTransport({
      command: cfg.command,
      args: Array.isArray(cfg.args) ? cfg.args : [],
      env: cfg.env && typeof cfg.env === 'object' ? cfg.env : {},
      cwd: cfg.cwd,
      name: entry?.name,
    })
  }

  _makeTransport(entry) {
    if (this.transportFactory) return this.transportFactory(entry)
    return this._defaultTransport(entry)
  }

  _unregisterServer(name) {
    const conn = this.conns.get(name)
    if (!conn || !Array.isArray(conn.toolDefs) || conn.toolDefs.length === 0) return
    for (const dispose of conn.toolDefs.splice(0)) {
      try {
        if (typeof dispose === 'function') dispose()
      } catch {
        /* 撤销失败不阻塞其余 */
      }
    }
  }

  _registerTools(name, conn, tools) {
    if (!Array.isArray(tools) || tools.length === 0) return
    const register = this.ctx?.tools?.register
    if (typeof register !== 'function') return
    for (const tool of tools) {
      const def = toolDefinitionFor({
        serverName: name,
        tool,
        ensureConnection: (serverName) => this.ensureConnection(serverName),
        gate: this.gate,
        onKillswitch: () => this._unregisterServer(name),
        toolTimeoutMs: this.toolTimeoutMs,
      })
      try {
        const dispose = register.call(this.ctx.tools, def)
        conn.toolDefs.push(dispose)
      } catch (e) {
        this.log(`注册工具 ${def.name} 失败：${e?.message ?? e}`)
      }
    }
  }

  async connectServer(name) {
    const entry = this.serverMap.get(name)
    if (!entry) throw new Error(`未知 MCP server "${name}"`)
    if (!this.gate()) {
      this._unregisterServer(name)
      const prev = this.conns.get(name)
      if (prev) {
        prev.state = STATE.FAILED
        prev.error = 'killswitch 已停用'
      }
      throw new Error(`MCP server "${name}": killswitch 已停用（hooksKillswitch 标记命中），拒绝连接`)
    }
    const prev = this.conns.get(name)
    if (prev && prev.state === STATE.CONNECTED) return prev
    // 重连路径：先撤旧注册，再建新连接
    if (prev && Array.isArray(prev.toolDefs) && prev.toolDefs.length > 0) this._unregisterServer(name)

    const conn = {
      state: STATE.CONNECTING,
      negotiatedVersion: null,
      error: undefined,
      client: null,
      transport: null,
      toolDefs: [],
    }
    this.conns.set(name, conn)

    if (entry.supported === false) {
      conn.state = STATE.FAILED
      conn.error = `MCP server "${name}" 的传输类型 ${entry.transport ?? 'remote'}（远程/SSE）一期不支持，仅支持 stdio`
      return conn
    }

    let transport
    try {
      transport = this._makeTransport(entry)
    } catch (e) {
      conn.state = STATE.FAILED
      conn.error = `创建传输层失败：${e?.message ?? e}`
      return conn
    }
    conn.transport = transport

    const client = new McpClient({
      name,
      transport,
      connectTimeoutMs: this.connectTimeoutMs,
      listTimeoutMs: this.listTimeoutMs,
      log: this.log,
      onNotification: (method) => {
        if (method === 'notifications/tools/list_changed') {
          Promise.resolve(this.refreshTools(name)).catch((e) => this.log(`刷新工具失败：${e?.message ?? e}`))
        }
      },
    })
    conn.client = client

    if (typeof transport.onClose === 'function') {
      transport.onClose((info) => {
        if (this.disposed) return
        if (conn.state === STATE.CONNECTING || conn.state === STATE.FAILED) return
        if (conn.state === STATE.DISCONNECTED) return
        conn.state = STATE.DISCONNECTED
        const tail = info?.stderrTail ? `：${String(info.stderrTail).slice(-200)}` : ''
        conn.error = `MCP server 进程退出（exitCode=${info?.exitCode ?? 'null'}，signal=${info?.signal ?? 'null'}）${tail}`
      })
    }

    try {
      if (typeof transport.start === 'function') await transport.start()
      await client.initialize()
    } catch (err) {
      conn.state = STATE.FAILED
      conn.error = `连接/握手失败：${err?.message ?? err}（协议版本不支持或传输错误）`
      try {
        await client.close()
      } catch {
        /* ignore */
      }
      return conn
    }

    try {
      const tools = await client.listTools({ timeoutMs: this.listTimeoutMs })
      this._registerTools(name, conn, tools)
    } catch (err) {
      conn.state = STATE.FAILED
      conn.error = `tools/list 失败：${err?.message ?? err}`
      try {
        await client.close()
      } catch {
        /* ignore */
      }
      return conn
    }

    conn.state = STATE.CONNECTED
    conn.negotiatedVersion = client.negotiatedVersion
    conn.error = undefined
    return conn
  }

  async ensureConnection(name) {
    if (!this.gate()) {
      this._unregisterServer(name)
      const conn = this.conns.get(name)
      if (conn) {
        conn.state = STATE.FAILED
        conn.error = 'killswitch 已停用'
      }
      throw new Error(`MCP server "${name}": killswitch 已停用（hooksKillswitch 标记命中），拒绝连接/重连`)
    }
    const conn = this.conns.get(name)
    if (conn && conn.state === STATE.CONNECTED) return conn
    return this.connectServer(name)
  }

  async reconnect(name) {
    if (!this.gate()) {
      this._unregisterServer(name)
      const conn = this.conns.get(name) ?? {
        state: STATE.FAILED,
        negotiatedVersion: null,
        error: undefined,
        client: null,
        transport: null,
        toolDefs: [],
      }
      conn.state = STATE.FAILED
      conn.error = 'killswitch 已停用'
      this.conns.set(name, conn)
      return conn
    }
    return this.connectServer(name)
  }

  async refreshTools(name) {
    const conn = this.conns.get(name)
    if (!conn || !conn.client || conn.state !== STATE.CONNECTED) return
    this._unregisterServer(name)
    try {
      const tools = await conn.client.listTools({ timeoutMs: this.listTimeoutMs })
      this._registerTools(name, conn, tools)
    } catch (e) {
      this.log(`server "${name}" 重新列工具失败：${e?.message ?? e}`)
    }
  }

  async connectAll() {
    const statuses = []
    for (const entry of this.servers) {
      const name = entry?.name
      if (!name) continue
      let conn
      try {
        conn = await this.connectServer(name)
      } catch (err) {
        const failed = {
          state: STATE.FAILED,
          negotiatedVersion: null,
          error: err?.message ?? String(err),
          client: null,
          transport: null,
          toolDefs: [],
        }
        this.conns.set(name, failed)
        conn = failed
      }
      statuses.push({
        name,
        state: conn.state,
        error: conn.error,
        negotiatedVersion: conn.negotiatedVersion,
      })
    }
    return statuses
  }

  async dispose() {
    this.disposed = true
    for (const [name, conn] of [...this.conns.entries()]) {
      this._unregisterServer(name)
      try {
        if (conn.client && typeof conn.client.close === 'function') await conn.client.close()
        else if (conn.transport && typeof conn.transport.close === 'function') await conn.transport.close()
      } catch {
        /* ignore */
      }
    }
    this.conns.clear()
  }
}
