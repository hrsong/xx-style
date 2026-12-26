// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-settings/src/load.js — 配置基座核心纯函数。
 *
 * loadCompatConfig(workdir, opts) 返回归一化配置：
 *   {
 *     compatConfigDir, compatDir, compatConfigured, compatProfile, workdir,
 *     paths: { userSettings, projectSettings, localSettings, managedSettings,
 *              dropInFolder, mcpJson, enterpriseMcpJson, pluginRoots },
 *     settings,            // user < project < local < policy 四层合并结果
 *     perSource: { user, project, local, policy },
 *     mcp: { servers },    // project(父链近者优先) → user → local 合并，每项带 scope
 *     plugins,             // { [插件名]: { pluginRoot, manifest } }
 *     errors,              // 读盘/解析警告（不抛错）
 *   }
 */
import * as fs from 'node:fs'
import path from 'node:path'
import {
  resolveCompatProfile,
  resolveCompatConfigDir as resolveProfileCompatConfigDir,
  PLUGIN_MANIFEST_DIRNAMES,
} from './home.mjs'

export * from './home.mjs'

const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** 普通对象：非 null 的对象且不是数组 */
function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** 原型污染危险键 */
export function isUnsafeKey(k) {
  return typeof k === 'string' && UNSAFE_KEYS.has(k)
}

const OWN_HOME = /^~(?:([/\\])(.*))?$/

/** `~/x` 展开为当前用户 home 下的路径；`~other` 与绝对路径保持原样 */
export function resolveUserHomePrefix(p) {
  // 一次正则判三种形态：单独的 `~`、`~/...`、`~\...`（后者也统一成正斜杠）
  const hit = typeof p === 'string' ? OWN_HOME.exec(p) : null
  if (hit === null) return p
  const where = process.env.USERPROFILE ?? process.env.HOME ?? ''
  return hit[1] ? `${where}/${hit[2]}` : where
}

function cloneValue(v) {
  if (Array.isArray(v)) return v.map(cloneValue)
  if (v && typeof v === 'object') {
    const o = {}
    for (const [k, val] of Object.entries(v)) {
      if (isUnsafeKey(k)) continue
      o[k] = cloneValue(val)
    }
    return o
  }
  return v
}

function mergeArrays(a, b) {
  const out = []
  const seen = new Set()
  for (const item of [...a, ...b]) {
    const key = item && typeof item === 'object' ? JSON.stringify(item) : `${typeof item}:${String(item)}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(cloneValue(item))
  }
  return out
}

/** 深合并：对象递归、数组 concat 去重、标量覆盖；不改入参、跳过危险键 */
export function deepMerge(base, override) {
  const baseObj = base && typeof base === 'object' && !Array.isArray(base) ? base : {}
  const result = cloneValue(baseObj)
  if (override === null || override === undefined) return result
  if (typeof override !== 'object' || Array.isArray(override)) return cloneValue(override)
  for (const [k, v] of Object.entries(override)) {
    if (isUnsafeKey(k) || v === undefined) continue
    const prev = result[k]
    if (Array.isArray(prev) && Array.isArray(v)) result[k] = mergeArrays(prev, v)
    else if (Array.isArray(v)) result[k] = mergeArrays([], v)
    else if (prev && typeof prev === 'object' && v && typeof v === 'object') result[k] = deepMerge(prev, v)
    else if (v && typeof v === 'object') result[k] = cloneValue(v)
    else result[k] = v
  }
  return result
}

/** 校验单条权限规则串 */
export function validatePermissionRule(rule) {
  if (typeof rule !== 'string' || !rule.trim()) {
    return { valid: false, error: '权限规则必须是非空字符串（must be a non-empty string）' }
  }
  const s = rule.trim()
  const hasParen = s.includes('(') || s.includes(')')
  if (hasParen) {
    let depth = 0
    let balanced = true
    for (const ch of s) {
      if (ch === '(') depth++
      else if (ch === ')') {
        depth--
        if (depth < 0) balanced = false
      }
    }
    if (!balanced || depth !== 0) {
      return { valid: false, error: `权限规则括号不配平（unbalanced parentheses）：${s}` }
    }
    const open = s.indexOf('(')
    const base = s.slice(0, open).trim()
    const inner = s.slice(open + 1, s.lastIndexOf(')'))
    if (base.startsWith('mcp__')) {
      return {
        valid: false,
        error: `MCP 权限规则不支持括号 pattern（MCP rule does not support a parenthesised pattern）：${s}`,
      }
    }
    if (!inner.trim()) {
      return { valid: false, error: `权限规则括号为空（empty parentheses）：${s}` }
    }
    if (!/^[A-Z]/.test(base)) {
      return {
        valid: false,
        error: `非 MCP 工具名须以大写字母开头（tool name must start with an uppercase letter）：${s}`,
      }
    }
    return { valid: true }
  }
  if (s.startsWith('mcp__')) {
    return s.length > 'mcp__'.length ? { valid: true } : { valid: false, error: 'MCP 规则缺少服务器名：' + s }
  }
  if (s === '*') return { valid: true }
  if (!/^[A-Z]/.test(s)) {
    return {
      valid: false,
      error: `非 MCP 工具名须以大写字母开头（tool name must start with an uppercase letter）：${s}`,
    }
  }
  if (!/^[A-Za-z0-9_*-]+$/.test(s)) {
    return { valid: false, error: `权限规则含非法字符：${s}` }
  }
  return { valid: true }
}

/**
 * 就地清洗 permissions.allow / deny / ask 三个列表：只留「是字符串且过 validatePermissionRule」的条目，
 * 其余丢弃并为每条丢弃产一句说明；返回说明数组（按 allow→deny→ask、列表原顺序）。
 * 入参不是普通对象、或 permissions 不是普通对象时，什么都不动、返回空数组。
 * origin 用于说明里的来源名， falsy 时写 'settings'。
 */
export function prunePermissionRules(settings, label) {
  const notes = []
  // 只有「普通对象套普通对象」才动；其余形态（null、数组、缺 permissions）原样放过
  if (!isPlainObject(settings) || !isPlainObject(settings.permissions)) return notes
  const source = label || 'settings'
  const verdicts = new Map()
  const complain = (list, entry, why) => notes.push(`${source}: permissions.${list} ${why}`)
  for (const list of ['allow', 'deny', 'ask']) {
    const entries = settings.permissions[list]
    if (!Array.isArray(entries)) continue
    // 第一遍只审不写：逐条给出「留」或「丢 + 原因」，攒成受审结果表
    const reviewed = entries.map((entry) => {
      if (typeof entry !== 'string') {
        complain(list, entry, '含非字符串值，已丢弃')
        return null
      }
      const fault = faultOfRule(entry)
      if (fault !== '') {
        complain(list, entry, fault)
        return null
      }
      return entry
    })
    verdicts.set(list, reviewed)
  }
  // 第二遍统一回写：只把留住的条目按原顺序写回对应列表
  for (const [list, reviewed] of verdicts) {
    settings.permissions[list] = reviewed.filter((entry) => entry !== null)
  }
  return notes
}

/** 合法规则返回空串；非法返回丢弃原因 */
function faultOfRule(text) {
  const checked = validatePermissionRule(text)
  return checked.valid ? '' : `非法规则 "${text}"（${checked.error}）`
}

/** 各平台上「托管设置」主文件的完整位置（未知平台按 Linux 处理） */
const POLICY_SPOTS = {
  win32: 'C:\\Program Files\\ClaudeCode\\managed-settings.json',
  darwin: '/Library/Application Support/ClaudeCode/managed-settings.json',
  linux: '/etc/claude-code/managed-settings.json',
}

/** 平台 managed-settings.json 位置；onPlatform 缺省取当前平台，测试可传 'win32'/'darwin'/'linux' 逐一核 */
export function policySettingsFile(onPlatform = process.platform) {
  const listed = Object.hasOwn(POLICY_SPOTS, onPlatform)
  return listed ? POLICY_SPOTS[onPlatform] : POLICY_SPOTS.linux
}

/** 平台 managed-settings.d 目录（主文件同级的 managed-settings.d） */
export function policyDropInFolder() {
  const main = policySettingsFile()
  // 主文件名之前的部分就是目录；不借 path.dirname，直接按最后一个分隔符截断
  const stop = Math.max(main.lastIndexOf('/'), main.lastIndexOf('\\'))
  return main.substring(0, stop + 1) + 'managed-settings.d'
}

/** 兼容旧调用：所选配置档的全局根 */
export function resolveCompatConfigDir(opts = {}) {
  return resolveProfileCompatConfigDir(opts)
}

/** 读 JSON 文件；缺失返回 null，坏 JSON 记入 errors */
export function readJsonFile(filePath, errors) {
  let raw
  try {
    if (!fs.existsSync(filePath)) return null
    raw = fs.readFileSync(filePath, 'utf8')
  } catch (e) {
    if (Array.isArray(errors)) errors.push(`${filePath}: 读取失败（${e?.message ?? e}）`)
    return null
  }
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''))
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch (e) {
    if (Array.isArray(errors)) errors.push(`${filePath}: JSON 解析失败（${e?.message ?? e}）`)
    return null
  }
}

/** 读托管层设置：managed-settings.json 为底，managed-settings.d/*.json 按文件名升序叠加 */
export function loadManagedSettings(managedRoot) {
  const errors = []
  let rootDir
  if (managedRoot === undefined || managedRoot === null) {
    rootDir = path.dirname(policySettingsFile())
  } else if (/\.json$/i.test(managedRoot)) {
    rootDir = path.dirname(managedRoot)
  } else {
    rootDir = managedRoot
  }
  const mainFile = path.join(rootDir, 'managed-settings.json')
  let merged = null
  const base = readJsonFile(mainFile, errors)
  if (base) {
    merged = deepMerge({}, base)
    errors.push(...prunePermissionRules(merged, mainFile))
  }
  const extraPolicyDir = path.join(rootDir, 'managed-settings.d')
  let names = []
  try {
    names = fs.readdirSync(extraPolicyDir).filter((n) => /\.json$/i.test(n)).sort()
  } catch {
    names = []
  }
  for (const n of names) {
    const fp = path.join(extraPolicyDir, n)
    const data = readJsonFile(fp, errors)
    if (!data) continue
    merged = deepMerge(merged ?? {}, data)
    errors.push(...prunePermissionRules(data, fp))
  }
  return { settings: merged, errors }
}

function readMcpJsonServers(filePath, scope, errors) {
  const data = readJsonFile(filePath, errors)
  const out = {}
  if (!data || !data.mcpServers || typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) return out
  for (const [name, cfg] of Object.entries(data.mcpServers)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue
    out[name] = { ...cfg, scope: cfg.scope ?? scope }
  }
  return out
}

/** 项目层 MCP server：从 workdir 向上走父目录链读 .mcp.json（近者优先），到仓库根（.git）为止 */
export function collectProjectMcpServers(workdir, errors) {
  const out = {}
  let cur = path.resolve(workdir || process.cwd())
  const seenDirs = new Set()
  for (let i = 0; i < 64; i++) {
    if (seenDirs.has(cur)) break
    seenDirs.add(cur)
    const file = path.join(cur, '.mcp.json')
    const servers = readMcpJsonServers(file, 'project', errors)
    for (const [name, cfg] of Object.entries(servers)) {
      if (!Object.hasOwn(out, name)) out[name] = cfg
    }
    if (fs.existsSync(path.join(cur, '.git'))) break
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return out
}

/** 插件扫描根：用户级目录下的 plugins */
export function pluginsRootUnder(compatConfigDir) {
  return path.join(compatConfigDir, 'plugins')
}

/** 插件 manifest 可用的顶层字段白名单（11 项） */
export const PLUGIN_P0_FIELDS = Object.freeze([
  'name',
  'version',
  'description',
  'author',
  'license',
  'keywords',
  'commands',
  'agents',
  'skills',
  'hooks',
  'mcpServers',
])

/** 只保留白名单字段 */
export function pickP0Fields(data) {
  const out = {}
  if (!data || typeof data !== 'object' || Array.isArray(data)) return out
  for (const key of PLUGIN_P0_FIELDS) {
    if (Object.hasOwn(data, key) && data[key] !== undefined) out[key] = data[key]
  }
  return out
}

function findPluginManifest(pluginRoot) {
  for (const dirName of PLUGIN_MANIFEST_DIRNAMES) {
    const fp = path.join(pluginRoot, dirName, 'plugin.json')
    if (fs.existsSync(fp)) return fp
  }
  return null
}

function listPluginDirsUnder(root) {
  const dirs = []
  const seen = new Set()
  const add = (dir, fallback) => {
    const key = normalizeKey(dir)
    if (seen.has(key)) return
    if (!findPluginManifest(dir)) return
    seen.add(key)
    dirs.push({ dir, fallback: fallback || path.basename(dir) })
  }
  const addDirChildren = (parent) => {
    let items = []
    try {
      items = fs.readdirSync(parent, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
    } catch {
      return
    }
    for (const e of items) add(path.join(parent, e.name), e.name)
  }
  const addMarketplace = (marketDir) => {
    let data = null
    try {
      data = JSON.parse(fs.readFileSync(path.join(marketDir, '.claude-plugin', 'marketplace.json'), 'utf8'))
    } catch {
      data = null
    }
    const entries = Array.isArray(data?.plugins) ? data.plugins : []
    // 市场清单逆序解析（从末项到首项）：与既有装配顺序一致
    for (let i = entries.length - 1; i >= 0; i--) {
      const e = entries[i]
      if (!e || typeof e !== 'object') continue
      if (typeof e.source !== 'string' || !e.source) continue
      const dir = path.resolve(marketDir, e.source)
      try {
        if (!fs.statSync(dir).isDirectory()) continue
      } catch {
        continue
      }
      add(dir, typeof e.name === 'string' && e.name ? e.name : path.basename(dir))
    }
    // 兜底：磁盘有但清单未列的插件目录
    for (const sub of ['plugins', 'external_plugins']) addDirChildren(path.join(marketDir, sub))
  }
  // 直接子目录即插件
  addDirChildren(root)
  // 插件市场布局：<root>/marketplaces/<marketplace>/{plugins,external_plugins}/<plugin>
  const mkRoot = path.join(root, 'marketplaces')
  let markets = []
  try {
    markets = fs.readdirSync(mkRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).sort((a, b) => a.name.localeCompare(b.name))
  } catch {
    markets = []
  }
  for (const m of markets) addMarketplace(path.join(mkRoot, m.name))
  return dirs
}

/** 扫描插件根目录列表，产出 { [插件名]: { pluginRoot, manifest } } */
export function loadPlugins(roots = [], opts = {}) {
  const result = {}
  const errors = Array.isArray(opts.errors) ? opts.errors : []
  const enabled = opts.enabledPlugins
  if (!Array.isArray(roots)) return result
  const pluginAllowed = (name) => {
    if (enabled === undefined || enabled === null) return true
    if (Array.isArray(enabled)) return enabled.includes(name)
    if (typeof enabled === 'object') return enabled[name] !== false
    return true
  }
  for (const root of roots) {
    if (typeof root !== 'string' || !root) continue
    const candidates = []
    if (findPluginManifest(root)) candidates.push({ dir: root, fallback: path.basename(root) })
    for (const item of listPluginDirsUnder(root)) {
      if (!candidates.some((c) => normalizeKey(c.dir) === normalizeKey(item.dir))) candidates.push(item)
    }
    for (const { dir, fallback } of candidates) {
      const manifestPath = findPluginManifest(dir)
      const data = readJsonFile(manifestPath, errors)
      if (!data) continue
      const name = typeof data.name === 'string' && data.name ? data.name : fallback
      if (!pluginAllowed(name)) continue
      result[name] = { pluginRoot: dir, manifest: pickP0Fields(data) }
    }
  }
  return result
}

function normalizeKey(p) {
  const r = path.resolve(p)
  return process.platform === 'win32' ? r.toLowerCase() : r
}

/** 主入口：读取并合并四层设置、MCP 表与插件清单 */
export function loadCompatConfig(workdir, opts = {}) {
  const env = opts.env ?? process.env
  const profile =
    opts.compatProfile ??
    resolveCompatProfile({ compatDir: opts.compatDir, env, config: opts.config })
  const compatConfigDir = opts.compatConfigDir ?? profile.globalRoot
  const wd = path.resolve(workdir ?? process.cwd())
  const dirName = profile.dirName || profile.compatDir || '.claude'
  const errors = []

  const managedDir = opts.managedRoot
  const managedSettingsPath = managedDir
    ? /\.json$/i.test(managedDir)
      ? managedDir
      : path.join(managedDir, 'managed-settings.json')
    : policySettingsFile()
  const dropInFolder = path.join(path.dirname(managedSettingsPath), 'managed-settings.d')
  const userSettings = path.join(compatConfigDir, 'settings.json')
  const projectSettings = path.join(wd, dirName, 'settings.json')
  const localSettings = path.join(wd, dirName, 'settings.local.json')
  const mcpJson = path.join(wd, '.mcp.json')
  const enterpriseMcpJson = path.join(path.dirname(policySettingsFile()), 'managed-mcp.json')
  const pluginRoots = [
    pluginsRootUnder(compatConfigDir),
    path.join(wd, '.claude', 'plugins'),
  ]
  const dedupRoots = [...new Set(pluginRoots.map((r) => path.resolve(r)))]

  const user = readJsonFile(userSettings, errors)
  if (user) errors.push(...prunePermissionRules(user, userSettings))
  const project = readJsonFile(projectSettings, errors)
  if (project) errors.push(...prunePermissionRules(project, projectSettings))
  const local = readJsonFile(localSettings, errors)
  if (local) errors.push(...prunePermissionRules(local, localSettings))

  let policy = null
  if (managedDir || profile.managed !== false) {
    if (managedDir || profile.managed === true) {
      const m = loadManagedSettings(managedDir)
      policy = m.settings
      errors.push(...m.errors)
    }
  }

  let settings = {}
  for (const layer of [user, project, local, policy]) {
    if (layer) settings = deepMerge(settings, layer)
  }

  // MCP server 表：project(近者优先) → user → local → enterprise
  const mcpServers = {}
  const projectServers = collectProjectMcpServers(wd, errors)
  for (const [name, cfg] of Object.entries(projectServers)) mcpServers[name] = cfg
  const userMcpFile = path.join(compatConfigDir, '.mcp.json')
  for (const [name, cfg] of Object.entries(readMcpJsonServers(userMcpFile, 'user', errors))) {
    if (!Object.hasOwn(mcpServers, name)) mcpServers[name] = cfg
  }
  for (const [name, cfg] of Object.entries(readMcpJsonServers(localSettings, 'local', errors))) {
    if (!Object.hasOwn(mcpServers, name)) mcpServers[name] = cfg
  }
  for (const [name, cfg] of Object.entries(readMcpJsonServers(enterpriseMcpJson, 'enterprise', errors))) {
    if (!Object.hasOwn(mcpServers, name)) mcpServers[name] = cfg
  }

  const plugins = loadPlugins(dedupRoots, { enabledPlugins: settings.enabledPlugins, errors })

  return {
    compatConfigDir,
    compatDir: profile.compatDir,
    compatConfigured: profile.source !== 'detected',
    compatProfile: profile,
    workdir: wd,
    paths: {
      userSettings,
      projectSettings,
      localSettings,
      managedSettings: managedSettingsPath,
      dropInFolder,
      mcpJson,
      enterpriseMcpJson,
      pluginRoots: dedupRoots,
    },
    settings,
    perSource: { user: user ?? null, project: project ?? null, local: local ?? null, policy: policy ?? null },
    mcp: { servers: mcpServers },
    plugins,
    errors,
  }
}
