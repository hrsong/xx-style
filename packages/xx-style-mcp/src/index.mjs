// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-mcp/src/index.mjs — M7 MCP 客户端 cordis 插件入口
 *
 * 职责：
 *   stdio MCP client（JSON-RPC、initialize/tools list/tools call、通知面）→动态 ctx.tools.register；
 *   .mcp.json server 表管理。不做：SSE/HTTP 远程形态（后续版本）、OAuth（缺口）、
 *   elicitation/sampling/roots/resources/prompts（不承载，client 层 -32601/忽略并记录）。
 *
 * 依赖：M1 @howardsong/xx-style-settings 的 loadCompatConfig（契约消费，不改 M1；
 *   由入口件统一安装）。
 *
 * config 可选字段（本包管理面，非 M1 契约）：
 *   workdir           server 表扫描根（缺省 process.cwd()；DSH 宿主 cwd≠会话 ws 时显式配置）
 *   disabled          server 名数组，不连接（管理面，README 记录）
 *   autoConnect       缺省 true；false 时仅建表，不连接
 *   connectTimeoutMs  覆盖连接超时（缺省 MCP_TIMEOUT || 30000）
 *   toolTimeoutMs     覆盖工具超时（缺省 MCP_TOOL_TIMEOUT || 100_000_000≈不限）
 *   compatConfigDir / managedRoot  M1 测试隔离覆盖（M1 loadCompatConfig opts 同名面）
 *   transportFactory  传输注入（测试面；生产缺省 StdioTransport）
 *
 * 注册门：server 表为空（无任何 stdio server）时不注册任何工具，直接返回 disposer
 *   （照 M4「源全空不注册」形态；避免空注册噪声）。
 */
import { loadCompatConfig } from '@howardsong/xx-style-settings'
import { migrateLegacyConfigKeys } from './home.mjs'
import { mergeServerTables } from './servers.mjs'
import { McpManager } from './manager.mjs'
import { connectTimeoutMsFromEnv, toolTimeoutMsFromEnv } from './client.mjs'
import { createEnabledGate } from './killswitch.mjs'

export const name = 'xx-style-mcp'
// 'tools'=宿主核心服务、本包必需依赖（没工具服务没法注册 MCP 工具）：声明式注入。
// 真 cordis 下未 inject 直取 this.ctx.tools.register（manager.mjs:231）即抛
// `cannot get property "tools" without inject`（cordis/lib/index.js:1254-1277）；
// 声明后 cordis 等 tools 服务就绪才跑 apply（:392-394/:600-609）。
// 服务名出处：dsh-mcp-client lib/types/index.js:28 `inject = ['tools']`。
export const inject = ['tools']

export function apply(ctx, config = {}) {
  config = migrateLegacyConfigKeys(config, name) // 旧键 claudeConfigDir 过渡期仍生效
  const workdir = config.workdir ?? process.cwd()
  const cfg = loadCompatConfig(workdir, {
    ...(config.compatConfigDir ? { compatConfigDir: config.compatConfigDir } : {}),
    ...(config.managedRoot ? { managedRoot: config.managedRoot } : {}),
  })

  const { servers, errors, missingVars } = mergeServerTables({
    mcpServers: cfg.mcp?.servers ?? {},
    plugins: cfg.plugins ?? {},
    disabled: config.disabled ?? [],
  })

  const log = (...args) => {
    // 宿主 logger 优先，缺席回退 console（测试桩无 logger 时可见）
    if (typeof ctx?.logger?.info === 'function') {
      try { ctx.logger.info('[xx-style-mcp]', ...args); return } catch { /* 落回退 */ }
    }
    try { console.log('[xx-style-mcp]', ...args) } catch { /* 进程收尾期静默 */ }
  }
  for (const e of errors) log('server 表告警:', e)
  for (const mv of missingVars) log('server 表 env 缺失变量:', mv)

  // 族级急停闸 killswitch：服务闸消费点。
  // 命中即不连接、不注册任何 MCP 工具；运行中命中由 execute/注册点首行撤销并拒绝（热急停）。
  const enabled = createEnabledGate(ctx, name, (msg) => log(msg))
  if (!enabled()) {
    log(`killswitch 命中（hooksKillswitch.isDisabled=true）——不连接任何 MCP server、不注册工具（急停；恢复需移除标记并重新加载插件）`)
    return () => {}
  }

  const manager = new McpManager({
    servers,
    ctx,
    gate: enabled,
    transportFactory: config.transportFactory,
    connectTimeoutMs: config.connectTimeoutMs ?? connectTimeoutMsFromEnv(),
    toolTimeoutMs: config.toolTimeoutMs ?? toolTimeoutMsFromEnv(),
    log,
  })

  // 注册门：无 supported server 时不注册任何工具
  if (servers.filter(s => s.supported).length === 0) {
    log(`server 表为空或无 stdio server（workdir=${workdir}），不注册工具`)
    return () => {}
  }

  let dialled = null
  if (config.autoConnect !== false) {
    dialled = manager.connectAll().catch(err => log('connectAll 异常（不影响宿主运行）:', err?.message ?? err))
  }

  return async function disposer() {
    if (dialled) await dialled.catch(() => {}) // connectAll 已自吞，这里只为保险
    await manager.dispose()
  }
}

export { mergeServerTables, McpManager }
