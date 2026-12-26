// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/defaults.mjs — 入口件 常量与 config 归一
 *
 * 常量出处逐项标锚，禁发明：
 *   · SERVICE_NAME / ENV_NAME / MARKER_DIRNAME / GLOBAL_MARKER_BASENAME / PER_PLUGIN_PREFIX / DEFAULT_TTL_MS
 *     —— hooksKillswitch 服务契约。
 *   · 三态四格语义 —— 本包 classifyKillswitch 与 apply 入口。
 *   · 标志文件闸 —— 本包自备停用开关（存在即两段都不注册），
 *     <状态目录>/xx-style.disabled：状态目录 = DSH_HOME → ~/.dsh 择一（src/home.mjs；
 *     独立 DSH_HOME 的实例不把状态写进真实家目录），config.home / config.flagFile 注入仍优先（config 可改）。
 *   · HTTP 路径前缀 /api/ —— 宿主围栏要求精确 fetch 路由 path 以 /api/ 开头
 *     （super-manager 注释载明 assertFetchRoute 口径）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveDshStateDir, resolveUserHome } from './home.mjs';

export const PLUGIN_NAME = 'xx-style-facade';
export const VERSION = '1.1.0';

/** hooksKillswitch 服务名（与宿主同名服务互斥，见 README「互斥」节）。 */
export const SERVICE_NAME = 'hooksKillswitch';
/** hooksKillswitch 服务契约的环境变量通道：严格等于 '1' 才算停用。 */
export const ENV_NAME = 'DSH_HOOKS_DISABLE';
export const MARKER_DIRNAME = '.dsh';
export const GLOBAL_MARKER_BASENAME = 'hooks.disabled';
export const PER_PLUGIN_PREFIX = 'hooks.disabled.';
export const DEFAULT_TTL_MS = 1000;

/** 入口件自有标志文件（第二道闸；存在即全部自有面直通）。 */
export const DEFAULT_FLAG_BASENAME = 'xx-style.disabled';

/** 族状态端点（POST，参考 super-manager 形态：/api/ 前缀 + buffered body）。 */
export const API_PATH = '/api/xx-style/status';

/** 配置档端点（POST；设置页 XX_STYLE 节下拉的读写口，见 src/compat-api.mjs）。 */
export const COMPAT_API_PATH = '/api/xx-style/compat';

/** 态①「服务未登记」提示段：独立具名 section，可单独 dispose，不与族内其它段名冲突。 */
export const NOTICE_SECTION = 'xx-style/killswitch-notice';
export const NOTICE_ORDER = -997.5; // 做事风格 -998 之后、被拒回传 -996.4 之前

/**
 * 防腐烂注入段的段名常量（当前不注册）。
 *
 * 与 @howardsong/xx-style（核心包）的 mainline/issues/goals 段同名：同 profile 双份注入会重复。
 * 因此 index.mjs 的注册面不接入（INTEGRITY_WIRED=false）；常量保留供将来启用；
 * **禁止在其它地方引用这三个常量注册段**——会与核心包段名冲突，导致每轮双份注入。
 */
export const INTEGRITY_SECTIONS = Object.freeze({
  mainline: 'xx-style/mainline',
  issues: 'xx-style/issues',
  goals: 'xx-style/goals',
});
export const INTEGRITY_ORDER = 91;

/** 族包默认根目录。两种布局都要认：
 *   · 同级：本文件在 <root>/@howardsong/xx-style-facade/src/ → 上两级 = <root>/@howardsong，子包并排。
 *   · 嵌套（npm/pnpm 装；dsh plugin add 的 bundle 形态）：子包在 <facade>/node_modules/@howardsong/ 下。
 *   嵌套布局下 Node 解析 junction 后 import.meta.url 是 tgz 解包真实路径，按「上两级」推出的是解包目录本身。
 *  判法：两个候选里哪个真有子包就用哪个；都没有时退回同级（让错误信息指向同级候选）。 */
function resolveDefaultPackagesRoot() {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const sibling = path.resolve(here, '..', '..');
  const nested = path.resolve(here, '..', 'node_modules', '@howardsong');
  const probe = (root) => {
    try { return fs.statSync(path.join(root, 'xx-style-settings')).isDirectory() } catch { return false }
  };
  return probe(nested) ? nested : sibling;
}
export const DEFAULT_PACKAGES_ROOT = resolveDefaultPackagesRoot();

/**
 * 族级急停覆盖面声明（事实快照：八包已接）。
 * 单测「接闸清单与八包源码实读一致」会按下方 gated/ungated/exceptions 逐包读 src/ 校验本清单，
 * 写错即红——清单不是记忆，是可核对的声明。
 *   gated（八包）：
 *     · 拦截面（M2/M3/M5/M6/M7/M9）：触发时刻首行判定，命中即 dispose 已注册件/直通/拒绝；
 *       服务查询异常 fail-closed（与 facade classifyKillswitch 同向）；服务缺席 fail-open（不静默，warn 一行）。
 *     · 注入面（M4/M8）：每轮 text(context) 首行判定，命中/服务故障返空串（宿主不注入空段，当轮生效）。
 *   ungated：M1（配置基座，只 provide xx-style.settings，无监听器/工具/段）。
 *   exceptions：M9 src/child/tools.js 的 ctx.tools.restrict（权限收紧面，撤掉等于放宽，刻意不接）。
 */
export const KILLSWITCH_COVERAGE = Object.freeze({
  gated: Object.freeze(['M2', 'M3', 'M4', 'M5', 'M6', 'M7', 'M8', 'M9', 'core']),
  ungated: Object.freeze([
    Object.freeze({ id: 'M1', why: '配置基座：只 provide xx-style.settings，不注册监听器/工具/段' }),
  ]),
  exceptions: Object.freeze([
    Object.freeze({ id: 'M9', face: 'src/child/tools.js ctx.tools.restrict', why: '权限收紧面：撤掉等于放宽子会话能力（M9 README:108-109 记明刻意不接）' }),
  ]),
  form: '拦截面 lazy-revoke（触发时刻判定并 dispose/直通/拒绝）；注入面 M4/M8 每轮 text 首行判定、命中返空串（当轮生效）',
  restore: 'apply 时命中即不注册的件、运行中已撤销的件：移除标记后不自动重建，需重载插件；逐次/逐轮判定面（M3 pre-execute、M4/M8 text、M5 handler、M6/M7 execute）移除标记后下一次触发即恢复',
});

/**
 * 急停说明文案：按服务闸实况分支措辞。
 * 分支依据 = resolveKillswitchService 的产物（src/killswitch.mjs:175-243）：
 *   fault     → 服务故障已停止（fail-closed）
 *   facade    → 缺席且已自建（provided:true）
 *   consumed  → 使用既有服务（不重复注册）
 *   其余      → 未提供（带原因 reason）
 * 文案只陈述事实与急停通道，不含可执行指令。
 *
 * 正常态（缺席自建 / 消费既有）的文案：
 *   「【急停说明】本 profile 未装 hooks-killswitch 服务，急停仅靠标志文件：<flagFile>（存在即停用全部 xx-style 段）。」
 * 路径用 cfg.flagFile 实值、族名用 xx-style。
 * fault / forced 两个异常态各有本包自己的说明（如实陈述故障）。
 */
export function noticeText(cfg, svc = {}) {
  const legacyStyleText = `【急停说明】本 profile 未装 hooks-killswitch 服务，急停仅靠标志文件：${cfg.flagFile}（存在即停用全部 xx-style 段）。`;
  if (svc.forced) {
    return `【急停说明】本族强制自用 hooksKillswitch（隔离作用域，不消费现役服务${svc.externalState ? `；现役服务状态：${svc.externalState}` : ''}）——急停只认标志文件 ${cfg.flagFile}。`;
  }
  if (svc.state === 'fault') {
    return `【急停说明】hooksKillswitch 服务故障（${svc.fault ?? 'unknown'}）：本族已按 fail-closed 停止注入与装载。急停通道：标志文件 ${cfg.flagFile}（存在即直通）。`;
  }
  // 正常态三格（缺席自建 / 消费既有 / 其它未提供）：用上面的统一文案
  return legacyStyleText;
}

/**
 * config 归一。所有路径字段都给绝对路径；缺省值逐项对应上文常量。
 *
 * @param {object} raw apply 第二参
 * @param {object} [base]
 * @param {string} [base.home] 缺省 os.homedir()（注入即状态目录 = <home>/.dsh）
 * @param {Record<string,string|undefined>} [base.env] 缺省 process.env
 * @param {string} [base.cwd] 缺省 process.cwd()（integrity 相对路径锚点）
 */
export function normalizeConfig(raw, { home = resolveUserHome(), env = process.env, cwd = process.cwd() } = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const str = (v) => (typeof v === 'string' && v.trim() !== '' ? path.resolve(v.trim()) : null);
  const envRef = r.env && typeof r.env === 'object' ? r.env : env;

  const injectedHome = str(r.home);
  const homeDir = injectedHome ?? path.resolve(home);
  // 本族状态目录（择一）：注入 home → <home>/.dsh；否则 DSH_HOME → ~/.dsh。标志文件/标志目录都落它。
  const stateDir = injectedHome
    ? path.join(injectedHome, MARKER_DIRNAME)
    : resolveDshStateDir({ env: envRef, home });
  const flagFile = str(r.flagFile) ?? path.join(stateDir, DEFAULT_FLAG_BASENAME);
  const workdir = str(r.workdir) ?? path.resolve(cwd);
  // 台账路径只认显式 config.ledgerPath（不做 env 全局兜底，避免写到默认台账）。
  // 无显式路径 → null → recordFault 不写、只 stderr 一行。
  const ledgerRaw = str(r.ledgerPath);
  const integrityRaw = r.integrity && typeof r.integrity === 'object' ? r.integrity : {};

  return {
    home: homeDir,
    /** 本族状态目录（标志文件所在；DSH_HOME → ~/.dsh 择一） */
    stateDir,
    flagFile,
    ttlMs: Number.isFinite(r.ttlMs) && r.ttlMs >= 0 ? r.ttlMs : DEFAULT_TTL_MS,
    env: envRef,
    /** 消费优先形态开关：true=缺席时自建；false=只消费不自建 */
    selfProvide: r.selfProvide !== false,
    /**
     * forceOwnGate（入口件与宿主 killswitch 解耦）：true=**不探测、不消费宿主服务**，
     * 强制用自己的判定器（flag-only 通道，只读 cfg.flagFile），并在隔离作用域 provide 给族消费；
     * 族必须由本包装载（mount），否则隔离不成立。false=缺省消费形态。
     */
    forceOwnGate: r.forceOwnGate === true,
    /** 'auto'（缺省：无族服务且在 cordis 宿主内→自装载；否则观察）| 'mount' | 'observe' */
    mount: r.mount === 'mount' || r.mount === 'observe' ? r.mount : 'auto',
    packagesRoot: str(r.packagesRoot) ?? DEFAULT_PACKAGES_ROOT,
    workdir,
    /** 装载序等待上限（单包 apply 完成）；依赖未满足时按上限放弃等待并告警 */
    sequenceTimeoutMs: Number.isFinite(r.sequenceTimeoutMs) && r.sequenceTimeoutMs >= 0 ? r.sequenceTimeoutMs : 400,
    familyConfig: r.familyConfig && typeof r.familyConfig === 'object' ? r.familyConfig : {},
    /** 测试/嵌入选缝：{M1: moduleNamespace, ...} 覆盖磁盘解析（README 记明仅测试与宿主预装载用） */
    modules: r.modules && typeof r.modules === 'object' ? r.modules : null,
    ledgerPath: ledgerRaw,
    apiPath: typeof r.apiPath === 'string' && r.apiPath.startsWith('/api/') ? r.apiPath : API_PATH,
    compatApiPath: typeof r.compatApiPath === 'string' && r.compatApiPath.startsWith('/api/') ? r.compatApiPath : COMPAT_API_PATH,
    integrity: {
      enabled: integrityRaw.enabled === true,
      // 路径形态：三路径不按 process.cwd() 固化；null = 读取时按
      // context.agent.session.cwd 逐次解析（src/integrity.mjs resolveAnchoredPath）。
      mainlinePath: str(integrityRaw.mainlinePath),
      issuesPath: str(integrityRaw.issuesPath),
      goalsPath: str(integrityRaw.goalsPath),
    },
  };
}
