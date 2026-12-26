// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-mcp/src/transport.mjs — 传输抽象 + 真实 stdio 传输
 *
 * Transport 接口（注入抽象；测试可注入假 transport，真实实现走子进程管道）：
 *   start(): Promise<void>            打开通道（stdio=spawn；假 transport 直接过）
 *   send(message: object): Promise<void>  写一条 JSON-RPC 消息（帧编码在本实现内部）
 *   close(opts?): Promise<void>       规范关停（spec lifecycle §stdio 三步）
 *   onMessage(handler(msg))           入站一条已解码 JSON-RPC 消息
 *   onError(handler(err))             通道级错误（解码之外的 IO 错误）
 *   onClose(handler(info))            通道关闭且不再可用（一次性）
 *
 * stdio 关停序（MCP spec 2025-06-18 basic/lifecycle §Shutdown）：
 *   1. 先关 stdin（close input stream）
 *   2. 等待退出，超时发 SIGTERM
 *   3. 再超时发 SIGKILL
 *   本实现 grace 缺省 2000ms/步（spec 未定值，「reasonable time」自定为 2s，README 记录）。
 *   Windows 下 child.kill() 即终止（SIGTERM 无独立语义），直接 kill。
 *
 * spawn 环境组装：{command, args, env: {...process.env, ...server.env}, stderr:'pipe'}；type 缺省=stdio。
 *
 * Windows .cmd/.bat 处理：Node ≥ 20.12 直 spawn .cmd 抛 EINVAL，故对 win32 的 *.cmd/*.bat 自动包
 *   cmd.exe /c（README 记录）。
 */
import { spawn } from 'node:child_process'
import { encodeMessage, createMessageDecoder } from './jsonrpc.mjs'

/** win32 .cmd/.bat 包装判定（纯函数，可测）：返回 {command, args} */
export function pickSpawnCommand(command, args, platform = process.platform) {
  if (platform !== 'win32') return { command, args }
  const lower = String(command).toLowerCase()
  if (lower.endsWith('.cmd') || lower.endsWith('.bat')) {
    return { command: 'cmd.exe', args: ['/d', '/s', '/c', command, ...args] }
  }
  return { command, args }
}

export class StdioTransport {
  /**
   * @param opts {command, args?, env?, cwd?, name?, stderrMaxBytes?}
   *   command/args 已由 servers.mjs 展开 ${VAR}；env 只放 server 自带键，合并宿主进程环境在此处。
   */
  constructor(opts = {}) {
    this.command = opts.command
    this.args = opts.args ?? []
    this.env = opts.env ?? {}
    this.cwd = opts.cwd
    this.name = opts.name ?? this.command
    this.stderrMaxBytes = opts.stderrMaxBytes ?? 8192
    this.child = null
    this.decoder = createMessageDecoder()
    this.stderrTail = ''
    this.closed = false
    this._handlers = { message: [], error: [], close: [] }
  }

  onMessage(h) { this._handlers.message.push(h) }
  onError(h) { this._handlers.error.push(h) }
  onClose(h) { this._handlers.close.push(h) }

  _emit(kind, arg) {
    for (const h of this._handlers[kind]) {
      try { h(arg) } catch (e) { /* handler 异常不得打断通道 */ }
    }
  }

  async start() {
    const { command, args } = pickSpawnCommand(this.command, this.args)
    // env 组装：宿主进程环境打底 + server env 覆盖
    const child = spawn(command, args, {
      cwd: this.cwd,
      env: { ...process.env, ...this.env },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', chunk => {
      for (const item of this.decoder.feed(chunk)) {
        if (item.ok) this._emit('message', item.message)
        // 非法 JSON 行：spec 规定 server 不得向 stdout 写非 MCP 消息——按通道错误上报，不回 -32700
        //（回写对象是 id:null 的错误帧，对失控 stdout 反而加剧污染；如实取上报位）
        else this._emit('error', new Error(`stdout 非 MCP 消息（解析失败）：${item.parseError.message}`))
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', chunk => {
      // 环形尾巴：只留最后 stderrMaxBytes 供诊断（spec：stderr 是 server 日志通道，MAY capture）
      this.stderrTail = (this.stderrTail + chunk).slice(-this.stderrMaxBytes)
    })

    child.on('error', err => this._emit('error', err))
    child.on('close', (code, signal) => {
      if (!this.closed) {
        this.closed = true
        this._emit('close', { exitCode: code, signal, stderrTail: this.stderrTail })
      }
    })

    await new Promise((resolve, reject) => {
      child.once('spawn', resolve)
      child.once('error', reject)
    })
  }

  async send(message) {
    if (this.closed || !this.child || this.child.exitCode !== null) {
      throw new Error(`MCP server "${this.name}" stdin 不可写（进程已退出）`)
    }
    await new Promise((resolve, reject) => {
      this.child.stdin.write(encodeMessage(message), err => (err ? reject(err) : resolve()))
    })
  }

  /**
   * 规范关停（spec lifecycle §stdio 三步）：关 stdin → 等 graceMs → SIGTERM → 等 graceMs → SIGKILL。
   * Windows：kill() 直终止。close 幂等。
   */
  async close(opts = {}) {
    const graceMs = opts.graceMs ?? 2000
    const child = this.child
    if (!child || this.closed) return
    const wait = ms => new Promise(r => setTimeout(r, ms))
    try { child.stdin.end() } catch { /* 已断则略 */ }

    const exited = new Promise(resolve => {
      if (child.exitCode !== null || child.signalCode !== null) resolve()
      else child.once('close', resolve)
    })

    let done = await Promise.race([exited, wait(graceMs).then(() => false)])
    if (done === false) {
      try { child.kill(process.platform === 'win32' ? undefined : 'SIGTERM') } catch { /* 已退 */ }
      done = await Promise.race([exited, wait(graceMs).then(() => false)])
      if (done === false) {
        try { child.kill('SIGKILL') } catch { /* 已退 */ }
        await Promise.race([exited, wait(graceMs)])
      }
    }
    if (!this.closed) {
      // 进程退出但 close 事件尚未触发时的兜底（正常路径由 child.on('close') 触发）
      this.closed = true
      this._emit('close', { exitCode: child.exitCode, signal: child.signalCode, stderrTail: this.stderrTail })
    }
    // close 自身等待通道收尾（child.on('close') 已触发则此 promise 已 resolve）
    await new Promise(resolve => {
      if (this.closed) resolve()
      else this._handlers.close.push(resolve)
    })
  }
}
