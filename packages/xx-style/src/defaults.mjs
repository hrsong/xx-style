// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/defaults.mjs — 默认配置与段名/段序常量
 *
 * 段名统一 `xx-style/*` 前缀、状态文件统一 `xx-style.*`；
 * order 值 -998 / -997 / -997.5 / -996（派生 +0.5 / +1 / +2），段落相对次序不变。
 *
 * 配置要点：
 *   1. 急停标志：族状态目录 `<DSH_HOME 或 ~/.dsh>/xx-style.disabled`（与十包同源，见 home.mjs），
 *      即 `xx-style.disabled` 标志。
 *   2. manifestPath：落状态目录（本包无包内写路径）。
 *   3. goalsPath / wishlistPath 两个键：供 resolveGoalsPath/resolveWishlistPath 读取，显式传参
 *      不会被 normalizeConfig 丢弃，语义与 mainlinePath 完全一致（null=按会话 workspace 推导）。
 *   4. includeCompatSources：项目记忆段是否聚合兼容规则文件的开关。
 *      族内 M4 记忆聚合包（xx-style-memory）已承担项目记忆文件五源聚合时，由 facade 配置关掉本项，
 *      避免同一份项目记忆文件注入两次（README「边界」记明）。
 *
 * 并存约束：两个插件同时装载会各注入一套（内容重复，不是名字冲突）。
 * 不可与提供同名段的其他插件长期并存（同一部署内只保留一套）。
 */
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolveDshStateDir, DEFAULT_FLAG_BASENAME } from './home.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 包根（只读；本包运行时不往包内写任何文件）。 */
export const PLUGIN_ROOT = path.resolve(HERE, '..')

/** style 常驻段注册次序：-998（紧贴 hub-gate -999）。 */
export const STYLE_ORDER = -998
/** project-memory 记忆段注册次序：-997（紧贴 style -998）。 */
export const MEMORY_ORDER = -997

/** 段名（xx-style 前缀；order 值固定，段相对次序不变）。 */
export const STYLE_SECTION = 'xx-style/constraint'
export const MEMORY_SECTION = 'xx-style/project-memory'
/** 主线持续提醒段名。 */
export const MAINLINE_SECTION = 'xx-style/mainline'
/** 主线文件默认名（工作区根；可经 config.mainlinePath 覆盖）。 */
export const DEFAULT_MAINLINE_NAME = 'MAINLINE.md'
/** 主线段注册次序：-996。 */
export const MAINLINE_ORDER = -996
/** 急停提示段名（服务未登记时一次性告知；profile 级事实，多会话可见=预期）。 */
export const KILLSWITCH_NOTICE_SECTION = 'xx-style/killswitch-notice'
/** 急停提示段次序：-997.5。 */
export const KILLSWITCH_NOTICE_ORDER = -997.5

/** 第三方测试规则段：测试永远必须是不知情的第三方来执行。
 *  排在目标树（-994）之后、闭环提醒（-996.2 之前的位次不影响，用 -993 与主线族错开）。 */
export const THIRD_PARTY_TEST_SECTION = 'xx-style/third-party-test'
export const THIRD_PARTY_TEST_ORDER = -993

/** 本族状态目录默认值（DSH_HOME → ~/.dsh 择一；config.stateDir 可覆盖）。 */
export const DEFAULT_STATE_DIR = resolveDshStateDir()
/** 自备停用开关（第二道闸）：存在即全部段不注册/返空串。 */
export const DEFAULT_FLAG_FILE = path.join(DEFAULT_STATE_DIR, DEFAULT_FLAG_BASENAME)
/** manifest 登记块路径（artifacts 工具用；运行时不写）。 */
export const DEFAULT_MANIFEST_PATH = path.join(DEFAULT_STATE_DIR, 'xx-style-manifest.json')

/**
 * 急停提示段文案（路径必须等于**实际生效**的标志文件路径——写死默认路径会在 stateDir 被配置时
 * 给模型注入假事实）。
 *
 * 急停提示文本：未装 hooks-killswitch 服务时告知急停仅靠标志文件（flagFile 实值，
 * 存在即停用全部 xx-style 段）。
 */
export function killswitchNoticeText(flagFile) {
  return '【急停说明】本 profile 未装 hooks-killswitch 服务，急停仅靠标志文件：' + flagFile + '（存在即停用全部 xx-style 段）。'
}
/** 默认配置下的急停提示文本（冻结常量，供判据/旧调用方引用）。 */
export const KILLSWITCH_NOTICE_TEXT = killswitchNoticeText(DEFAULT_FLAG_FILE)

/** 记忆文件名（相对 memoryRoot）：默认 AGENTS.md，冲突回落 xx-init-memory.md。 */
export const PRIMARY_MEMORY_NAME = 'AGENTS.md'
export const FALLBACK_MEMORY_NAME = 'xx-init-memory.md'

export const DEFAULT_CONFIG = Object.freeze({
  styleOrder: STYLE_ORDER,
  memoryOrder: MEMORY_ORDER,
  mainlineOrder: MAINLINE_ORDER,
  stateDir: DEFAULT_STATE_DIR,
  flagFile: DEFAULT_FLAG_FILE,
  manifestPath: DEFAULT_MANIFEST_PATH,
  // 三锚缺省 null=按会话 workspace（context.agent.session.cwd）推导，兜底 process.cwd()
  memoryRoot: null,
  primaryMemoryName: PRIMARY_MEMORY_NAME,
  fallbackMemoryName: FALLBACK_MEMORY_NAME,
  mainlinePath: null,
  issuesPath: null,
  goalsPath: null,
  wishlistPath: null,
  // killswitch-fault 台账路径走插件 config（缺省 null=不写；不读 env 全局）
  ledgerPath: null,
  // 全局闭环提醒段（xx-style/closure-notice）开关：缺省 true=照旧注入；显式 false=整段不接线（turn-stopping 记账也不跑）。
  closureNotice: true,
  // 项目记忆段是否直接聚合兼容规则文件（兼容配置根目录/项目记忆文件等）。
  // 默认关（不读兼容配置根目录，把文件在我们根目录中重建）；
  // 项目记忆文件内容经 M4 懒迁移复制到 $DSH_HOME/.agent_config/AGENTS.md 后由 M4 注入。
  includeCompatSources: false,
})

function expandHome(p) {
  if (typeof p !== 'string') return p
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

/** 合并默认配置；order 数值化、路径展开 ~ 并绝对化、非字符串路径回落。 */
export function normalizeConfig(raw = {}, { env = process.env, home = os.homedir() } = {}) {
  // 配置键改名过渡：旧键 includeCcSources 保留一个大版本——命中则值搬到新键并打一行弃用日志，不得静默变关。
  // （与十包同源 home.mjs 的 migrateLegacyConfigKeys 同一段语义；本包无该文件，故内联。）
  if (raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, 'includeCcSources')) {
    const hasNew = Object.prototype.hasOwnProperty.call(raw, 'includeCompatSources')
    try {
      console.warn(hasNew
        ? '[xx-style] 配置键 includeCcSources 与 includeCompatSources 同时出现：已按新键 includeCompatSources 生效；请删除旧键（下个大版本起不再识别）'
        : '[xx-style] 配置键 includeCcSources 已改名为 includeCompatSources（弃用，下个大版本起不再识别）：本次已按新键生效，请更新配置')
    } catch { /* 进程收尾期静默 */ }
    if (!hasNew) raw = { ...raw, includeCompatSources: raw.includeCcSources }
  }
  const cfg = { ...DEFAULT_CONFIG }
  if (raw && typeof raw === 'object') {
    for (const k of Object.keys(DEFAULT_CONFIG)) {
      let v
      try {
        if (Object.prototype.hasOwnProperty.call(raw, k)) v = raw[k]
      } catch {
        v = undefined
      }
      if (v !== undefined) cfg[k] = v
    }
  }
  const num = (v, fallback) => {
    let n
    try {
      n = Number(v)
    } catch {
      n = NaN
    }
    return Number.isFinite(n) ? n : fallback
  }
  cfg.styleOrder = num(cfg.styleOrder, DEFAULT_CONFIG.styleOrder)
  cfg.memoryOrder = num(cfg.memoryOrder, DEFAULT_CONFIG.memoryOrder)
  cfg.mainlineOrder = num(cfg.mainlineOrder, DEFAULT_CONFIG.mainlineOrder)

  // 状态目录：显式字符串 → 绝对化；否则 DSH_HOME → ~/.dsh
  let sd
  try {
    sd = cfg.stateDir
  } catch {
    sd = undefined
  }
  cfg.stateDir = typeof sd === 'string' && sd ? path.resolve(expandHome(sd)) : resolveDshStateDir({ env, home })

  // flagFile / manifestPath：只认显式自有键；非法/缺失 → 按 stateDir 派生（不再指包内目录，也不锁死在模块加载时的默认路径）
  const rawHas = (k) => {
    try {
      return Boolean(raw && typeof raw === 'object' && Object.prototype.hasOwnProperty.call(raw, k))
    } catch {
      return false
    }
  }
  let ff
  try {
    ff = rawHas('flagFile') ? raw.flagFile : undefined
  } catch {
    ff = undefined
  }
  cfg.flagFile = typeof ff === 'string' && ff ? path.resolve(expandHome(ff)) : path.join(cfg.stateDir, DEFAULT_FLAG_BASENAME)
  let mp
  try {
    mp = rawHas('manifestPath') ? raw.manifestPath : undefined
  } catch {
    mp = undefined
  }
  cfg.manifestPath = typeof mp === 'string' && mp ? path.resolve(expandHome(mp)) : path.join(cfg.stateDir, 'xx-style-manifest.json')

  // 三锚 + goals/wishlist/ledger：非空字符串→绝对化；其它 → null（text 函数内按会话 workspace 推导）
  for (const key of ['memoryRoot', 'mainlinePath', 'issuesPath', 'goalsPath', 'wishlistPath', 'ledgerPath']) {
    let v
    try {
      v = cfg[key]
    } catch {
      v = undefined
    }
    cfg[key] = typeof v === 'string' && v ? path.resolve(expandHome(v)) : null
  }

  let pn, fn
  try {
    pn = cfg.primaryMemoryName
  } catch {
    pn = undefined
  }
  try {
    fn = cfg.fallbackMemoryName
  } catch {
    fn = undefined
  }
  if (typeof pn !== 'string' || !pn) cfg.primaryMemoryName = PRIMARY_MEMORY_NAME
  if (typeof fn !== 'string' || !fn) cfg.fallbackMemoryName = FALLBACK_MEMORY_NAME

  let cs
  try {
    cs = cfg.includeCompatSources
  } catch {
    cs = undefined
  }
  // 不读兼容配置根目录，把文件在我们根目录中重建：
  // 本包不直接聚合兼容配置根目录/项目记忆文件等外部目录——那由 M4 经懒迁移把内容复制到
  // $DSH_HOME/.agent_config/ 后再读（避免双份注入、且一份直读兼容配置根目录）。
  // 默认 false；显式 true 仍可开（单装本包、无 M4 的场景）。
  cfg.includeCompatSources = cs === true
  return cfg
}
