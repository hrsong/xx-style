// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * servers.mjs — MCP server 表合并、环境变量展开与传输类型判定。
 *
 * 合并序：settings 的 mcpServers（带 scope）在前；插件 manifest 的 mcpServers 在后。
 * 同名冲突 settings 优先；disabled 名单过滤；远程（http/sse）标 supported:false 但记入表。
 * 环境变量占位：${VAR} 有值替换，${VAR:-default} 缺值时用 default，缺值无 default 保持字面并进 missingVars。
 */

const ENV_PATTERN = /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g

export function expandEnvVarsInString(value, env = process.env) {
  const missing = []
  if (typeof value !== 'string') return { expanded: value, missing }
  const source = env && typeof env === 'object' ? env : {}
  const expanded = value.replace(ENV_PATTERN, (full, name, defaultValue) => {
    const has = Object.hasOwn(source, name) && source[name] !== undefined && source[name] !== null
    if (has) return String(source[name])
    if (defaultValue !== undefined) return defaultValue
    if (!missing.includes(name)) missing.push(name)
    return full
  })
  return { expanded, missing }
}

export function expandServerConfig(config, env = process.env) {
  const missingVars = []
  const src = config && typeof config === 'object' && !Array.isArray(config) ? config : {}
  const out = { ...src }
  const track = (result) => {
    for (const m of result.missing) if (!missingVars.includes(m)) missingVars.push(m)
  }
  if (typeof src.command === 'string') {
    const r = expandEnvVarsInString(src.command, env)
    out.command = r.expanded
    track(r)
  }
  if (Array.isArray(src.args)) {
    out.args = src.args.map((a) => {
      if (typeof a !== 'string') return a
      const r = expandEnvVarsInString(a, env)
      track(r)
      return r.expanded
    })
  }
  if (src.env && typeof src.env === 'object' && !Array.isArray(src.env)) {
    const envOut = {}
    for (const [k, v] of Object.entries(src.env)) {
      if (typeof v === 'string') {
        const r = expandEnvVarsInString(v, env)
        track(r)
        envOut[k] = r.expanded
      } else {
        envOut[k] = v
      }
    }
    out.env = envOut
  }
  if (typeof src.url === 'string') {
    const r = expandEnvVarsInString(src.url, env)
    out.url = r.expanded
    track(r)
  }
  if (typeof src.cwd === 'string') {
    const r = expandEnvVarsInString(src.cwd, env)
    out.cwd = r.expanded
    track(r)
  }
  return { config: out, missingVars }
}

export function detectTransport(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return 'unknown'
  if (config.type === 'http' || config.type === 'sse') return config.type
  if (config.type === 'stdio') return 'stdio'
  if (typeof config.url === 'string' && config.url) return 'remote'
  if (typeof config.command === 'string' && config.command) return 'stdio'
  return 'unknown'
}

export function mergeServerTables(input = {}) {
  const { mcpServers = {}, plugins = {}, disabled = [], env = process.env } = input || {}
  const servers = []
  const errors = []
  const missingVars = []
  const disabledSet = new Set(Array.isArray(disabled) ? disabled.map(String) : [])
  const takenNames = new Set()

  const addMissing = (serverName, missing) => {
    for (const v of missing) {
      missingVars.push(`server "${serverName}": 环境变量 ${v} 未设置（保留字面量）`)
    }
  }

  if (mcpServers && typeof mcpServers === 'object' && !Array.isArray(mcpServers)) {
    for (const [name, rawCfg] of Object.entries(mcpServers)) {
      if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
        errors.push(`settings 中 server "${name}" 配置不是对象，已跳过`)
        continue
      }
      if (disabledSet.has(name)) {
        errors.push(`server "${name}" 在 disabled 列表，已跳过`)
        continue
      }
      const { config, missingVars: missing } = expandServerConfig(rawCfg, env)
      addMissing(name, missing)
      const transport = detectTransport(rawCfg)
      const supported = transport === 'stdio' && typeof config.command === 'string' && config.command.length > 0
      const entry = {
        name,
        config,
        scope: typeof rawCfg.scope === 'string' ? rawCfg.scope : 'user',
        source: 'settings',
        transport,
        supported,
      }
      servers.push(entry)
      takenNames.add(name)
    }
  }

  if (plugins && typeof plugins === 'object' && !Array.isArray(plugins)) {
    for (const [pluginName, plugin] of Object.entries(plugins)) {
      const manifest = plugin && typeof plugin === 'object' ? plugin.manifest : null
      if (!manifest || typeof manifest !== 'object') continue
      const mcp = manifest.mcpServers
      if (mcp === undefined || mcp === null) continue
      if (typeof mcp === 'string') {
        errors.push(`plugin "${pluginName}" 的 manifest.mcpServers 为字符串形态（${mcp}）——一期缺口，未加载`)
        continue
      }
      if (typeof mcp !== 'object' || Array.isArray(mcp)) {
        errors.push(`plugin "${pluginName}" 的 manifest.mcpServers 形态不支持——一期缺口，未加载`)
        continue
      }
      for (const [name, rawCfg] of Object.entries(mcp)) {
        if (!rawCfg || typeof rawCfg !== 'object' || Array.isArray(rawCfg)) {
          errors.push(`plugin "${pluginName}" 的 server "${name}" 配置不是对象，已跳过`)
          continue
        }
        if (disabledSet.has(name)) {
          errors.push(`plugin "${pluginName}" 的 server "${name}" 在 disabled 列表，已跳过`)
          continue
        }
        if (takenNames.has(name)) {
          errors.push(`plugin "${pluginName}" 的 server "${name}" 与已有同名 server 冲突（settings 优先），已跳过`)
          continue
        }
        const { config, missingVars: missing } = expandServerConfig(rawCfg, env)
        addMissing(name, missing)
        const transport = detectTransport(rawCfg)
        const supported = transport === 'stdio' && typeof config.command === 'string' && config.command.length > 0
        servers.push({
          name,
          config,
          scope: 'plugin',
          source: 'plugin',
          plugin: pluginName,
          transport,
          supported,
        })
        takenNames.add(name)
      }
    }
  }

  return { servers, errors, missingVars }
}
