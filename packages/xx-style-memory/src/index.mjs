// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-memory/src/index.mjs — M4 记忆聚合 cordis 插件入口
 *
 * 职责：
 *   项目记忆文件五源层级聚合注入为 DSH system 段（U2 已裁口径：不做兼容配置的「首条 user 消息
 *   system-reminder」字节级同位）。本包为独立实现。
 *
 * 依赖：M1 @howardsong/xx-style-settings 的 loadCompatConfig（契约消费，不改 M1）——
 *   取 compatConfigDir（兼容配置根环境变量重定位）与 managedRoot（paths.managedSettings 父目录）。
 *   由入口件以 workspace 依赖固定。
 *
 * config 可选字段（非契约）：
 *   sectionName   注入段名（缺省 'xx-style-memory/memory-md'）
 *   order         段序（缺省 -900，负值靠前）
 *   includeExternal  项目层外部 @include 放行（缺省 false）
 *   includeManaged/includeUser/includeProject/includeLocal  层开关（缺省全开）
 *   compatConfigDir / managedRoot  显式覆盖（测试隔离；缺省走 M1）
 *
 * 注册门：兼容记忆开关环境变量 真值 = 硬关不注册；配置档可解析即注册（空串由 reader 每轮判）。
 *
 * 每轮 text(context)：cwd 取 context.agent.session.cwd（workspaceOf 形态），
 *   变 cwd 即重走五源链（惰性近似：兼容配置触发面=模型触碰文件，M4 近似为 cwd 变化，README 记录）。
 *   mtime/size 缓存按 ws 分桶（防跨会话串缓存）。
 *
 * 只读四层（README 详述）：本包注册零工具（②结构性成立）、零写盘路径、
 *   ④导语含只读声明句；①继承宿主进程权限面；③分类器不适用（无执行面）。
 */
import path from 'node:path'
import fs from 'node:fs'
import { loadCompatConfig } from '@howardsong/xx-style-settings'
import {
  aggregateMemory,
  getMemoryFilesText,
  walkAncestorDirs,
} from './aggregate.mjs'
import { readCompatDirFile, resolveCompatProfile, migrateLegacyConfigKeys } from './home.mjs'
import { createEnabledGate } from './killswitch.mjs'

export const name = 'xx-style-memory'
export const inject = ['systemPrompt']

export const DEFAULT_SECTION_NAME = 'xx-style-memory/memory-md'
export const DEFAULT_ORDER = -900

/** env 真值判定（'1'/'true' 类真值）。 */
function envFlagOn(v) {
  if (v == null) return false
  const s = String(v).trim().toLowerCase()
  return s !== '' && s !== '0' && s !== 'false' && s !== 'off' && s !== 'no'
}

/** 从 context 取会话 workspace（workspaceOf 形态）。 */
export function workspaceOf(context) {
  try {
    const agent = context?.agent
    const cwd = agent?.session?.cwd ?? agent?.session?.header?.cwd ?? agent?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd) : null
  } catch {
    return null
  }
}

/** 解析五源锚点：显式 config 优先，缺省消费 M1 loadCompatConfig（契约接口，不自创解析）。
 *  返回 { compatConfigDir, managedRoot }；M1 抛错时上抛由调用方 catch（段函数不抛）。
 *
 *  缓存键须含「当前生效档」（否则首次选档后 M4 仍读兼容配置根目录、记忆文件不迁移）：
 *  原 m1Cache 只按 cwd 缓存且永不失效——M4 在 apply 期首次解析时 settings.json 尚未落盘，
 *  锚点定死在探测档（兼容配置目录）；用户随后选 .agent_config，M4 仍用旧锚点直接读兼容配置根目录
 *  （违反「不读兼容配置根目录」）且 compatConfigDir 已定义 → 跳过懒迁移。
 *  修法：缓存键加「当前生效档」——readCompatDirFile 每次重读设置文件，选档一变缓存即失效。 */
function resolveAnchors(cwd, cfg, m1Cache) {
  // 当前生效档名（只读设置文件层；无文件=null=探测态）——作为缓存键的一部分
  let currentDir
  try { currentDir = readCompatDirFile() } catch { currentDir = undefined }
  const cacheKey = `${cwd}|${currentDir ?? ''}`
  const hit = m1Cache.get(cacheKey)
  if (hit) return hit
  let compatConfigDir = cfg.compatConfigDir
  let compatProfile = cfg.compatProfile
  let managedRoot = cfg.managedRoot
  if (!compatConfigDir || !compatProfile || !managedRoot) {
    const m1 = loadCompatConfig(cwd) // M1 契约：loadCompatConfig(workdir)
    if (!compatConfigDir) compatConfigDir = m1.compatConfigDir
    // 配置档由 M1 单点解析：M1 提供 compatProfile；无此字段时回退单根 + 兼容配置档
    if (!compatProfile) compatProfile = m1.compatProfile ?? resolveCompatProfile({ compatDir: '.claude' })
    if (!managedRoot && m1.paths?.managedSettings) managedRoot = path.dirname(m1.paths.managedSettings)
  }
  const anchors = { compatConfigDir, compatProfile, managedRoot }
  m1Cache.set(cacheKey, anchors)
  return anchors
}

function statKey(p) {
  try {
    const s = fs.statSync(p)
    return `${s.mtimeMs}:${s.size}`
  } catch {
    return 'absent'
  }
}

/** 组装一个会话 cwd 的注入文本（聚合 + 组装，全程不抛）。 */
function buildText(cwd, cfg, anchors) {
  const entries = aggregateMemory({
    cwd,
    compatConfigDir: anchors.compatConfigDir,
    compatProfile: anchors.compatProfile,
    managedRoot: anchors.managedRoot,
    includeExternal: cfg.includeExternal,
    includeManaged: cfg.includeManaged,
    includeUser: cfg.includeUser,
    includeProject: cfg.includeProject,
    includeLocal: cfg.includeLocal,
  })
  return getMemoryFilesText(entries)
}

/** apply：注册 system 段。返回 disposer。ctx 异常安全：任一环抛错→静默跳过，不炸穿激活。 */
export function apply(ctx, config = {}) {
  config = migrateLegacyConfigKeys(config, name) // 旧键 claudeConfigDir 过渡期仍生效
  if (ctx == null || typeof ctx !== 'object') return () => {}
  const cfg = {
    sectionName: typeof config.sectionName === 'string' && config.sectionName ? config.sectionName : DEFAULT_SECTION_NAME,
    order: Number.isFinite(config.order) ? config.order : DEFAULT_ORDER,
    includeExternal: config.includeExternal === true,
    includeManaged: config.includeManaged !== false,
    includeUser: config.includeUser !== false,
    includeProject: config.includeProject !== false,
    includeLocal: config.includeLocal !== false,
    compatConfigDir: typeof config.compatConfigDir === 'string' && config.compatConfigDir ? config.compatConfigDir : undefined,
    compatProfile: config.compatProfile && typeof config.compatProfile === 'object' ? config.compatProfile : undefined,
    managedRoot: typeof config.managedRoot === 'string' && config.managedRoot ? config.managedRoot : undefined,
  }

  // 硬关闸：兼容记忆开关环境变量
  if (envFlagOn(process.env.CLAUDE_CODE_DISABLE_CLAUDE_MDS)) return () => {}

  let sp
  try {
    sp = ctx.systemPrompt
    if (!sp || typeof sp.section !== 'function') return () => {}
  } catch {
    return () => {}
  }

  const m1Cache = new Map() // cwd → { compatConfigDir, managedRoot }
  const textCache = new Map() // ws → { key, text }

  // 族级急停闸 killswitch：注入面消费点。闸在每轮 text 首行查——
  // 命中返空串（宿主对空段不注入），热急停下一轮装配即生效；不在 apply 时查一次。
  const warn = (msg) => {
    try {
      if (typeof ctx?.logger?.warn === 'function') { ctx.logger.warn(msg); return }
    } catch { /* 落回退 */ }
    try { console.warn(msg) } catch { /* 进程收尾期静默 */ }
  }
  const enabled = createEnabledGate(ctx, name, warn)

  // 注册门：只要能解析出配置档就注册，空串由 reader 每轮判定（宿主不注入空段）。
  // 迁移搬运由 reader 每轮消费待迁移标识符完成；配置档无法解析时不注册。
  let registered = true
  try {
    const probeCwd = typeof config.probeCwd === 'string' && config.probeCwd ? config.probeCwd : process.cwd()
    resolveAnchors(probeCwd, cfg, m1Cache) // 只验档可解析；不按内容决定注册
  } catch {
    registered = false
  }
  if (!registered) return () => {}

  /** 每轮 text(context)：按会话 cwd 重走五源链；mtime/size 缓存按 ws 分桶（键覆盖全走链源，祖先目录变化也失效缓存）。 */
  const reader = (context) => {
    // 族级急停闸 killswitch 首行（每轮装配）：命中/服务故障 → 空串（宿主不注入空段，热急停）
    if (!enabled()) return ''
    try {
      const cwd = workspaceOf(context) ?? process.cwd()
      const anchors = resolveAnchors(cwd, cfg, m1Cache)
      // 缓存键覆盖所选档的全部扫描点（档名 + 全局根 + managed 根 + 走链每级的裸文件/档目录/rules），任一变化即失效
      const profile = anchors.compatProfile
      const keyParts = [cwd, profile.compatDir, anchors.compatConfigDir ?? profile.globalRoot, anchors.managedRoot ?? 'n/a']
      const pushDir = (dir) => {
        if (profile.memoryFile) keyParts.push(statKey(path.join(dir, profile.memoryFile)))
        if (profile.memoryLocalFile) keyParts.push(statKey(path.join(dir, profile.memoryLocalFile)))
        if (!profile.rulesDir) return
        const rulesDir = path.join(dir, profile.rulesDir)
        try {
          const rules = fs.readdirSync(rulesDir)
          for (const r of rules) keyParts.push(statKey(path.join(rulesDir, r)))
        } catch { /* 规则目录缺席→无键 */ }
      }
      pushDir(anchors.compatConfigDir ?? profile.globalRoot)
      if (anchors.managedRoot && profile.managed) pushDir(anchors.managedRoot)
      for (const dir of walkAncestorDirs(cwd)) {
        for (const fn of profile.projectBareMemoryFiles) keyParts.push(statKey(path.join(dir, fn)))
        for (const fn of profile.projectBareLocalFiles) keyParts.push(statKey(path.join(dir, fn)))
        if (profile.projectMemoryInConfigDir) pushDir(path.join(dir, profile.dirName))
      }
      const key = keyParts.join('|')
      const cached = textCache.get(cwd)
      if (cached && cached.key === key) return cached.text
      const text = buildText(cwd, cfg, anchors)
      textCache.set(cwd, { key, text })
      return text
    } catch {
      return '' // 段函数不抛（memory reader 同形态）
    }
  }

  try {
    const d = sp.section({ name: cfg.sectionName, order: cfg.order, text: reader })
    return () => {
      if (typeof d === 'function') {
        try { d() } catch { /* 幂等 */ }
      }
    }
  } catch {
    return () => {}
  }
}
