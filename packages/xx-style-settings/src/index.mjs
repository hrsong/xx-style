// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-settings/src/index.mjs — M1 配置基座 cordis 插件入口
 *
 * 导出契约（shape 勿改）：
 *   name     = 'xx-style-settings'
 *   inject   = []                     // 本模块不依赖任何宿主服务（M1 不做 DSH 事件注册）
 *   apply(ctx, config) → disposer     // 在 ctx 上提供 `xx-style.settings` 服务
 *   loadCompatConfig(workdir) → shape     // 纯函数，见 src/load.js JSDoc（shape 定稿）
 *
 * apply 后，插件可经 ctx.get('xx-style.settings').loadConfig(workdir) 取归一化配置，
 * 供全族（M2/M3/M5/M7/M9）消费。disposer 撤销服务注册。
 *
 * 配置档（compat profile，src/home.mjs）：档的选择**只在本包解析**，族经本服务取
 * （getCompatProfile / resolveCompatProfile），不各自读环境变量——一致性由「单点解析」保证。
 * 选择来源：调用方显式入参 > env XX_STYLE_COMPAT_DIR > config.compatDir（设置面板下拉；Loader 下是
 * Volatile 引用 `.get()`，或纯字符串）> 探测缺省（兼容配置根目录有配置→兼容配置档；~/.zcode→.zcode；否则 .agent_config）。
 *
 * config 可选字段（测试隔离用，非契约）：
 *   { workdir?: string }  apply 时若 config.workdir 给定，binding 以它为默认值；
 *   下游每次传 workdir 覆盖。
 *   { compatDir?: string | Volatile<string> }  配置档（设置面板「XX_STYLE」节写入；见上）
 */
import {
  loadCompatConfig,
  resolveCompatConfigDir,
  deepMerge,
  loadManagedSettings,
  loadPlugins,
  pluginsRootUnder,
} from './load.js'
import { resolveCompatProfile, readCompatDirConfig, migrateLegacyConfigKeys } from './home.mjs'

export const name = 'xx-style-settings'
export const inject = []

export function apply(ctx, config = {}) {
  // 配置键改名过渡：旧键 claudeConfigDir / includeCcSources 仍生效一个大版本（打弃用日志、值搬到新键）
  config = migrateLegacyConfigKeys(config, name)
  // env 口：生产走 process.env；测试经 config.env 注入隔离的 DSH_HOME 等，避免读到真 ~/.dsh 的设置文件
  const env = (config && typeof config.env === 'object' && config.env) ? { ...process.env, ...config.env } : process.env
  /** 当前档（单点解析；每次调用重算——只有落到探测缺省时才有几次 existsSync） */
  const getCompatProfile = (opts = {}) =>
    resolveCompatProfile({ compatDir: opts.compatDir, env, config })

  const makeLoader = (workdir, opts = {}) => {
    // 允许 config 预置 workdir；显式入参优先。opts 供测试隔离注入（compatConfigDir/managedRoot/compatDir）。
    // 档解析：opts.compatDir（显式）> env > config.compatDir（经 config 字段透传给 loadCompatConfig）。
    const wd = workdir ?? config.workdir
    if (!wd) {
      throw new Error('xx-style-settings: loadConfig 需要 workdir（apply config.workdir 或入参）')
    }
    return loadCompatConfig(wd, { ...config, ...opts, config })
  }

  ctx.provide('xx-style.settings', {
    loadConfig: makeLoader,
    // 配置档（族内消费面）：完整档对象 { compatDir, dirName, memoryFile, globalRoot, stateFile, ... }
    getCompatProfile,
    resolveCompatProfile: getCompatProfile,
    /** 当前档名（字符串） */
    getCompatDir: () => getCompatProfile().compatDir,
    // 低层工具，供族内按需取用（旧名单根：所选档的全局根）
    resolveCompatConfigDir: () => getCompatProfile().globalRoot,
    deepMerge,
    loadManagedSettings,
    loadPlugins,
  })

  // 设置面板写入的 compatDir 若非法：启动时记一行（readCompatDirConfig 给 error），不静默吞
  const cfgRead = readCompatDirConfig(config?.compatDir)
  if (cfgRead.error) {
    try { console.warn(`[xx-style-settings] ${cfgRead.error}`) } catch { /* 静默 */ }
  }

  return () => {
    // disposer：撤销服务注册
    try {
      ctx.unprovide?.('xx-style.settings')
    } catch {
      /* 幂等 */
    }
  }
}

// 纯函数出口：测试与外部直调用
export {
  loadCompatConfig,
  resolveCompatConfigDir,
  deepMerge,
  loadManagedSettings,
  loadPlugins,
  pluginsRootUnder,
}
export { resolveCompatProfile, resolveCompatDir, detectCompatPreselect, normalizeCompatDir, migrateLegacyConfigKeys, LEGACY_CONFIG_KEYS } from './home.mjs'
