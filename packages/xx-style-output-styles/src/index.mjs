// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * index.mjs — M8 输出样式 cordis 插件入口（@howardsong/xx-style-output-styles）
 *
 * 导出契约：
 *   name   = 'xx-style-output-styles'
 *   inject = ['systemPrompt', 'xx-style.settings']
 *   apply(ctx, config) → disposer   // 注册 ctx.systemPrompt.section（样式段）
 *
 * 依赖 M1（@howardsong/xx-style-settings）=必需依赖（缺则无样式可注入）：走 inject 声明式注入，
 * 经 ctx.get('xx-style.settings') 取值。cordis 严格模式 ctx.get 在提供方 fiber 未 active
 * （state!==2）时返回 undefined 且不等待（cordis/lib/index.js:1347-1355）——inject=[] 下本包
 * 若先于 M1 加载，apply 会在 M1 激活窗口内误判缺席并永久停用；声明 inject 后 cordis 等 M1
 * 就绪才跑 apply（index.js:392-394、:600-621）。
 * M1 未登记时（仅非 cordis 测试桩 ctx 可达）本插件不注册段并 stderr 一行告知
 * （显式降级，不静默、不自带配置解析）。
 *
 * 注入形态：
 *   样式段置顶（order 最低，默认 -1100，低于宿主所有中央段位含 HARNESS_IDENTITY=-1000）；
 *   interpolate:false——样式正文为用户任意 markdown，可能含 `{{...}}` 字样，
 *   宿主对未解析变量引用装配即抛错（dsh-system-prompt README Known Limitations），必须保字面。
 *
 * 会话工作目录解析：text 函数内按
 * context.agent.session.cwd 逐次解析；显式 config.workdir 优先；最后回落 process.cwd()。
 * 样式表按 ws 缓存、以候选目录 mtime/size 为键（按 ws 分桶防串缓存）；
 * settings（活动样式键）每装配现读——会话中途改 outputStyle 下一装配即生效。
 *
 * config 可选字段（非契约，测试/部署隔离用）：
 *   sectionName?: string    段名（默认 'xx-style:output-style'）
 *   order?: number          段序（默认 -1100）
 *   workdir?: string        钉死工作目录（不用会话 cwd）
 *   compatConfigDir?: string 覆盖用户级配置目录（透传 M1 与本包目录推导）
 *   managedRoot?: string    覆盖 enterprise/policy 根（透传 M1 与本包目录推导）
 *   includeBuiltins?: boolean 合并内置样式表（默认 true）
 */
import path from 'node:path'
import * as fs from 'node:fs'
import {
  collectStyles,
  resolveActiveStyle,
  formatStyleSection,
  resolveStyleDirs,
} from './styles.js'
import { createEnabledGate } from './killswitch.mjs'
import { resolveCompatProfile, migrateLegacyConfigKeys } from './home.mjs'

export const name = 'xx-style-output-styles'
export const inject = ['systemPrompt', 'xx-style.settings']

export const DEFAULT_SECTION_NAME = 'xx-style:output-style'
export const DEFAULT_SECTION_ORDER = -1100 // 置顶：低于 SECTION_ORDERS 全部中央位（含 HARNESS_IDENTITY -1000）

export function normalizeConfig(raw = {}) {
  raw = migrateLegacyConfigKeys(raw, name) // 旧键 claudeConfigDir 过渡期仍生效
  const cfg = {}
  cfg.sectionName =
    typeof raw.sectionName === 'string' && raw.sectionName ? raw.sectionName : DEFAULT_SECTION_NAME
  cfg.order = Number.isFinite(raw.order) ? raw.order : DEFAULT_SECTION_ORDER
  cfg.workdir = typeof raw.workdir === 'string' && raw.workdir ? raw.workdir : undefined
  cfg.compatConfigDir =
    typeof raw.compatConfigDir === 'string' && raw.compatConfigDir ? raw.compatConfigDir : undefined
  cfg.managedRoot = typeof raw.managedRoot === 'string' && raw.managedRoot ? raw.managedRoot : undefined
  cfg.compatProfile = raw.compatProfile && typeof raw.compatProfile === 'object' ? raw.compatProfile : undefined
  cfg.includeBuiltins = raw.includeBuiltins === false ? false : true
  return cfg
}

/** 会话工作目录：显式 config.workdir > context.agent.session.cwd > process.cwd() */
function resolveSessionWorkdir(context, cfg) {
  const sessionCwd =
    context &&
    typeof context === 'object' &&
    context.agent &&
    typeof context.agent.session?.cwd === 'string' &&
    context.agent.session.cwd
      ? context.agent.session.cwd
      : undefined
  return cfg.workdir || sessionCwd || process.cwd()
}

function statKey(paths) {
  return paths
    .map((p) => {
      try {
        const s = fs.statSync(p)
        return `${p}:${s.mtimeMs}:${s.size}`
      } catch {
        return `${p}:absent`
      }
    })
    .join('|')
}

export function apply(ctx, rawConfig = {}) {
  if (ctx == null || typeof ctx !== 'object') return () => {}
  const cfg = normalizeConfig(rawConfig)

  // 族级急停闸 killswitch：注入面消费点。闸在每轮 text 首行查——
  // 命中返空串（宿主对空段不注入），热急停下一轮装配即生效；不在 apply 时查一次。
  const warn = (msg) => {
    try { console.warn(msg) } catch { /* 进程收尾期静默 */ }
  }
  const enabled = createEnabledGate(ctx, name, warn)

  // M1 依赖：必需依赖，已由 inject=['xx-style.settings'] 声明——真 cordis 下 apply 只在 M1
  // active 后才跑。「服务缺席→显式降级（stderr 一行），不注册段」只在非 cordis 测试桩 ctx 可达。
  let settings = null
  try {
    settings = typeof ctx.get === 'function' ? ctx.get('xx-style.settings') : null
  } catch {
    settings = null
  }
  if (!settings || typeof settings.loadConfig !== 'function') {
    try {
      console.error(
        '[xx-style-output-styles] M1 服务 xx-style.settings 未登记——本插件停用（无样式注入）；先挂载 @howardsong/xx-style-settings',
      )
    } catch {}
    return () => {}
  }

  const disposers = []
  try {
    const sp = ctx.systemPrompt
    if (sp && typeof sp.section === 'function') {
      // 配置档（src/home.mjs）：档由 M1 单点解析（getCompatProfile）；无 getCompatProfile 时回退
      // 单根 + 兼容配置档；M1 缺场本地解析。compatConfigDir 注入优先于解析。
      let compatConfigDir = cfg.compatConfigDir
      let compatProfile = cfg.compatProfile
      if (!compatProfile) {
        if (typeof settings.getCompatProfile === 'function') {
          compatProfile = settings.getCompatProfile()
        } else if (typeof settings.resolveCompatConfigDir === 'function') {
          compatConfigDir = compatConfigDir ?? settings.resolveCompatConfigDir()
          compatProfile = resolveCompatProfile({ compatDir: '.claude' })
        } else {
          compatProfile = resolveCompatProfile()
        }
      }
      const caches = new Map() // ws → { key, styles }
      // m1Opts 只带显式覆盖键：undefined 不覆盖 M1 自身缺省（makeLoader 会展开 spread，undefined 也覆盖绑定）
      const m1Opts = {}
      if (compatProfile) m1Opts.compatProfile = compatProfile
      if (compatConfigDir) m1Opts.compatConfigDir = compatConfigDir
      if (cfg.managedRoot) m1Opts.managedRoot = cfg.managedRoot

      const makeText = () => (context) => {
        // 族级急停闸 killswitch 首行（每轮装配）：命中/服务故障 → 空串（宿主不注入空段，热急停）
        if (!enabled()) return ''
        try {
          const wd = resolveSessionWorkdir(context, cfg)
          const dirs = resolveStyleDirs(wd, { compatProfile, compatConfigDir, managedRoot: cfg.managedRoot })
          const key = statKey(dirs.keyPaths)
          let cached = caches.get(wd)
          if (!cached || cached.key !== key) {
            cached = {
              key,
              styles: collectStyles({
                workdir: wd,
                compatProfile,
                compatConfigDir,
                managedRoot: cfg.managedRoot,
                includeBuiltins: cfg.includeBuiltins,
              }),
            }
            caches.set(wd, cached)
          }
          const rawSetting = settings.loadConfig(wd, m1Opts)?.settings?.outputStyle
          return formatStyleSection(resolveActiveStyle(cached.styles, rawSetting))
        } catch {
          return '' // 任一异常→空段（fail-soft，不炸装配）
        }
      }

      const d = sp.section({
        name: cfg.sectionName,
        order: cfg.order,
        interpolate: false,
        text: makeText(),
      })
      if (typeof d === 'function') disposers.push(d)
    }
  } catch {
    /* 属性读取/注册抛错→跳过（无样式段，不炸激活） */
  }
  return () => {
    for (const d of disposers) {
      try {
        d()
      } catch {
        /* ignore */
      }
    }
  }
}

// 纯函数出口：测试与外部直调用
export { collectStyles, resolveActiveStyle, canonicalStyleKey, formatStyleSection, resolveStyleDirs, projectStyleDirs } from './styles.js'
export { BUILTIN_STYLES } from './builtin-styles.js'
