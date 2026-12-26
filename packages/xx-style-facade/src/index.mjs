// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/index.mjs — 入口件 facade（cordis 插件入口）
 *
 * 职责：
 *   1) killswitch 双闸：服务闸（消费优先、缺席才自建）＋ 标志文件闸（存在即全部自有面直通）。
 *      三态四格语义固定，不发明。
 *   2) 全族注册编排：FAMILY 加载序（M1 最先；M3 先于 M2）+ 依赖校验（缺依赖显式告警，不静默）+ 装载。
 *   3) 互斥声明：与宿主 hooksKillswitch 同名——消费优先，绝不重复 provide；部署形态二选一写在 README。
 *   4) 族状态端点：POST /api/xx-style/status。
 *   5) 防腐烂注入段：opt-in（默认关，理由见 src/integrity.mjs 头注与 README「边界」）。
 *
 * 激活依赖：inject=['systemPrompt']（本包要注册段）。connection 不在 inject 里——
 * 用「先 get 后 ctx.inject 延迟挂载」的懒注册形态（super-manager），
 * 避免 headless 宿主永不激活。
 *
 * 失败姿态：任何 ctx 属性读取抛错都不得炸穿 apply——段/路由/装载各自 try/catch，
 * 失败进 warnings 并经 logger 告警，不静默。
 */
import {
  API_PATH,
  NOTICE_ORDER,
  NOTICE_SECTION,
  PLUGIN_NAME,
  VERSION,
  normalizeConfig,
  noticeText,
} from './defaults.mjs';
import {
  classifyKillswitch,
  createGate,
  createOwnKillswitch,
  provideOwnServiceInScope,
  recordFault,
  resolveKillswitchService,
} from './killswitch.mjs';
import { FAMILY, FAMILY_IDS, mountFamily, scanFamily, validateFamily } from './family.mjs';
import { integrityItems, makeFileReader } from './integrity.mjs';
import { buildSnapshot } from './status.mjs';
import { createStatusHandler, statusRoute } from './api.mjs';
import { compatRoute, createCompatHandler } from './compat-api.mjs';
import { applyCompatWhitelist } from './compat-autofill.mjs';

export const name = PLUGIN_NAME;
/** 注册段需要 systemPrompt；族装载不额外声明（各包自带声明式 inject）。 */
export const inject = ['systemPrompt'];

export { FAMILY, FAMILY_IDS, VERSION };
export { classifyKillswitch, createGate, createOwnKillswitch, resolveKillswitchService } from './killswitch.mjs';
export { FAMILY_SERVICES, validateFamily, fiberStateName } from './family.mjs';
export { buildSnapshot } from './status.mjs';
export { normalizeConfig } from './defaults.mjs';

/** 模式决策（'auto' 语义：族服务已在场＝外部已装载，不重复；否则在 cordis 宿主内自装载）。 */
export function decideMode(cfg, { getService, hasPluginApi }) {
  if (cfg.mount === 'mount' || cfg.mount === 'observe') return cfg.mount;
  if (!hasPluginApi) return 'observe';
  let present = false;
  try { present = Boolean(getService('xx-style.settings')); } catch { present = false; }
  return present ? 'observe' : 'mount';
}

/** 延迟解析 connection（属性访问走 get，避免 cordis 代理 "cannot get property ... without inject"）。 */
function resolveConnection(scope) {
  let connection;
  try { connection = scope?.get?.('connection'); } catch { connection = undefined; }
  return connection ?? undefined;
}

export async function apply(ctx, rawConfig = {}) {
  // R1-c：ctx 为 null/Proxy 抛错时激活仍须安全完成
  if (ctx == null || typeof ctx !== 'object') return () => {};

  const cfg = normalizeConfig(rawConfig);
  const warnings = [];
  const warn = (msg) => {
    warnings.push(msg);
    try {
      if (typeof ctx?.logger?.warn === 'function') { ctx.logger.warn(`[${PLUGIN_NAME}] ${msg}`); return; }
    } catch { /* logger 面异常落 console */ }
    try { console.warn(`[${PLUGIN_NAME}] ${msg}`); } catch { /* 无 console 的极端宿主 */ }
  };
  const getService = (n) => {
    try { return ctx?.get?.(n); } catch { return undefined; }
  };

  // ── 门对象与服务闸 ──
  // forceOwnGate（cfg.forceOwnGate）：不探测宿主服务，强制用自有判定器（flag-only），
  // 并在隔离作用域 provide 给族消费（cordis isolate 语义见 src/killswitch.mjs provideOwnServiceInScope 头注）。
  let gate;
  let svc;
  let mountScope = ctx;
  if (cfg.forceOwnGate) {
    const own = createOwnKillswitch({ home: cfg.home, env: {}, ttlMs: cfg.ttlMs, flagFile: cfg.flagFile, channels: 'flag-only' });
    gate = createGate({ ctx, cfg, pluginName: name, forced: true, own });
    const early = gate.allowed();
    if (!early.ok) {
      warn(`A 形态：自有闸命中（${early.reason}）→ 直通：不注册段、不装载族、不挂端点`);
      return () => {};
    }
    const provided = provideOwnServiceInScope(ctx, { cfg, pluginName: name });
    mountScope = provided.scope;
    if (!provided.provided) {
      warn(`A 形态：自有服务 provide 失败（${provided.reason ?? 'unknown'}）——八包将解析到现役服务，隔离不成立`);
    } else if (!provided.isolated) {
      warn('A 形态：宿主无 ctx.isolate，provision 落在根作用域——与现役同名时可能冲突或族解析到现役服务');
    }
    svc = {
      state: gate.classify().state,
      fault: null,
      source: 'facade-forced',
      provided: provided.provided,
      providedDisposer: provided.providedDisposer,
      isolated: provided.isolated,
      reason: provided.reason,
      forced: true,
      own,
      visibleAtApply: null,
      externalState: classifyKillswitch(ctx, name).state,
    };
    if (svc.state === 'hit') {
      warn('A 形态：自有闸命中 → 直通：不注册段、不装载族、不挂端点');
      return () => {};
    }
  } else {
    gate = createGate({ ctx, cfg, pluginName: name });

    // ── 点 0：标志文件闸（第二道闸，先于一切；存在即直通，不注入不装载不挂端点）──
    const flag = gate.flag();
    if (flag.exists) {
      warn(`标志文件在场（${flag.path}）→ 全部自有面直通：不注册段、不装载族、不挂端点`);
      return () => {};
    }

    // ── 点 1：服务闸三态（fault→fail-closed；hit→直通；absent→自建/提示；ok→正常）──
    svc = resolveKillswitchService(ctx, { pluginName: name, cfg });
    if (svc.state === 'fault') {
      recordFault(name, svc.fault, cfg.ledgerPath);
      warn(`killswitch 故障（${svc.fault}）→ fail-closed：不注册段、不装载族、不挂端点`);
      return () => {};
    }
    if (svc.state === 'hit') {
      warn('killswitch 命中（服务判停用）→ 直通：不注册段、不装载族、不挂端点');
      return () => {};
    }
    if (svc.reason && svc.state !== 'ok') warn(`服务闸状态未达 ok（${svc.reason}）——继续，但状态端点会如实反映`);
  }

  const disposers = [];
  const sections = [];

  // ── 点 1.5：第三方插件兼容「缺省补位」（表驱动通用框架；引擎 src/compat-autofill.mjs，表 src/compat-whitelist.mjs；
  // 表驱动通用兼容方案，白名单当前仅 purge）──
  // 遍历白名单：条目 detect 命中 → 逐文件「不存在才原子补位、存在一字不动」；未命中 → 零动作零日志。
  // 位置在两道急停闸**之后**：急停命中（上面各分支）已 return，本检查整段不执行、不写文件（选择=急停时跳过；
  // 后果：急停期间首装第三方插件+xx 少一次补位，下次非急停启动自动补上，无死锁）。
  // 写域仅白名单声明的 <DSH_HOME>/<relPath>（cfg.stateDir = DSH_HOME → ~/.dsh 择一）。detect 只认当前 profile（引擎头注）；
  // rawConfig.compatFromUrl 仅为测试选缝（覆盖「本模块位置」，让单测能在临时 profile 上走真实检测路径），生产不设。
  // 仅失败进 warnings（状态端点可见）；不影响下方段注册与族装载。
  // 日志走 console（stdout/stderr）而非 ctx.logger：隔离宿主中 cordis logger 的 facade 行不落 host.out/err.log；
  // 本行须落在宿主日志文件里。
  const compatInfo = (msg) => { try { console.log(msg); } catch { /* 无 console 的极端宿主 */ } };
  const compatWarn = (msg) => { try { console.warn(msg); } catch { /* 无 console 的极端宿主 */ } };
  try {
    for (const r of applyCompatWhitelist({
      dshHome: cfg.stateDir, info: compatInfo, warn: compatWarn, fromUrl: rawConfig?.compatFromUrl,
      debug: (m) => { try { console.debug(m); } catch { /* 无 console 的极端宿主 */ } },
    })) {
      if (r.action === 'failed') {
        const why = r.reason ?? r.files.filter((f) => f.action === 'failed').map((f) => `${f.relPath}: ${f.reason}`).join('; ');
        warnings.push(`compat-autofill: ${r.id} failed (${why})`);
      }
    }
  } catch (e) {
    warn(`兼容缺省补位检查异常（不影响本包自有面）：${e?.message ?? e}`);
  }

  /** 注册一个 systemPrompt 段（每次读取首行查 killswitch；disposer 入账）。 */
  const registerSection = (sectionName, order, text) => {
    try {
      const sp = ctx.systemPrompt;
      if (!sp || typeof sp.section !== 'function') {
        warn(`systemPrompt 服务缺席，段 ${sectionName} 未注册`);
        return false;
      }
      const d = sp.section({ name: sectionName, order, text });
      if (typeof d === 'function') disposers.push(d);
      sections.push(sectionName);
      return true;
    } catch (e) {
      warn(`段 ${sectionName} 注册抛错：${e?.message ?? e}`);
      return false;
    }
  };

  // ── 点 2：态①提示段（服务未登记＝部署形态：已自建或按 config 不自建，均显式告知，不静默）──
  // 不注入的条件=服务正常消费（无故障不占提示行）；文案同源 noticeText，
  // 按 svc 实况分支，状态端点 killswitch.notice 暴露四形文案。
  if (svc.source === 'facade' || svc.state === 'absent') {
    registerSection(
      NOTICE_SECTION,
      NOTICE_ORDER,
      () => (gate.allowed().ok ? noticeText(cfg, svc) : ''),
    );
  }

  // ── 点 3：防腐烂注入段【已断开】──
  // 断开理由：本段是「核心包 缺席时的兼顶方案」（见 src/integrity.mjs 头注）。@howardsong/xx-style（核心包）
  // 实现更完整（5 段含 wishlist、目标树 L1→L4 分层、11 条差异化
  // 缺失文案、117 行专测）。两套同时开启＝每轮双份注入（污染上下文），且段名 xx-style/mainline 等
  // 与 核心包 撞车。故永久断开：文件保留（只断开不删文件），但注册面不再接线。
  // 若将来 核心包 撤出，把下面整段恢复即可（integrity.mjs 未改动，仍可直接用）。
  const INTEGRITY_WIRED = false;
  if (INTEGRITY_WIRED && cfg.integrity.enabled) {
    for (const item of integrityItems(cfg)) {
      const read = makeFileReader(item);
      registerSection(item.section, item.order, (context) => (gate.allowed().ok ? read(context) : ''));
    }
  }

  // ── 点 4：全族编排（扫描 → 依赖校验告警 → 装载）──
  const familyState = {
    mode: decideMode(cfg, { getService, hasPluginApi: typeof ctx?.plugin === 'function' }),
    packagesRoot: cfg.packagesRoot,
    entries: [],
    mounted: [],
    validation: null,
  };
  if (cfg.forceOwnGate && familyState.mode !== 'mount') {
    warn('A 形态要求由本包装载族（mount）：当前 mode=' + familyState.mode + '，八包可能解析到现役 hooksKillswitch，隔离不成立');
  }
  try {
    familyState.entries = await scanFamily({ packagesRoot: cfg.packagesRoot, modules: cfg.modules });
    familyState.validation = validateFamily({ order: FAMILY, getService });
    for (const issue of familyState.validation.issues) {
      for (const dep of issue.missing) {
        warn(`依赖未满足：${issue.id} 需要 ${dep} —— 对应 fiber 将停在 pending（显式告警，不静默）`);
      }
    }
    if (familyState.mode === 'mount') {
      const beforeMount = gate.allowed();
      if (!beforeMount.ok) {
        warn(`装载前 killswitch 复核未过（${beforeMount.reason}）→ 不装载族`);
      } else {
        const { mounted, errors } = await mountFamily(mountScope, {
          entries: familyState.entries,
          familyConfig: cfg.familyConfig,
          workdir: cfg.workdir,
          warn,
          sequenceTimeoutMs: cfg.sequenceTimeoutMs,
          // 每装一包前再查一次闸（循环中建标志文件即中止剩余装载）
          shouldContinue: () => gate.allowed(),
        });
        familyState.mounted = mounted;
        if (errors.length) warn(`族装载失败 ${errors.length} 项（已逐条记入状态端点）`);
        if (mounted.every((m) => m.error)) warn('族装载全数失败：检查 packagesRoot 与各包依赖是否就位');
      }
    } else {
      warn('族装载模式=observe（外部装载）：本包只做状态报告与依赖校验，不重复装载');
    }
  } catch (e) {
    warn(`族编排异常（不影响本包自有面）：${e?.message ?? e}`);
  }

  // ── 点 5：族状态端点（连接服务缺席时走延迟注入）──
  const snapshot = () => buildSnapshot({
    cfg,
    gate,
    svc,
    familyState,
    warnings,
    sections,
    getService,
  });
  const handler = createStatusHandler({ gate, snapshot });
  const compatHandler = createCompatHandler({ gate });
  const routeDisposers = [];
  let routeClosed = false;
  const closeRoutes = () => {
    if (routeClosed) return;
    routeClosed = true;
    for (const d of routeDisposers) { try { d(); } catch { /* 已随 fiber 卸载 */ } }
  };
  const attachRoute = (scope, label) => {
    let connection;
    try {
      connection = resolveConnection(scope);
      if (!connection || typeof connection.fetch?.register !== 'function') return 'missing';
    } catch { return 'missing'; }
    try {
      const d = connection.fetch.register(statusRoute({ path: cfg.apiPath, handler }));
      if (typeof d === 'function') routeDisposers.push(d);
      // 配置档端点（设置页下拉）：同一 connection，独立路径；失败不影响状态端点
      try {
        const dc = connection.fetch.register(compatRoute({ path: cfg.compatApiPath, handler: compatHandler }));
        if (typeof dc === 'function') routeDisposers.push(dc);
      } catch (e) {
        warn(`${label}：配置档端点注册失败（${cfg.compatApiPath}）：${e?.message ?? e}`);
      }
      // 审批面已摘除：权限 pending/answer 两条路由不注册（M3 不再产 ask；审批交宿主原生机制）。
      return 'ok';
    } catch (e) {
      warn(`${label}：端点注册失败（${cfg.apiPath}）：${e?.message ?? e}`);
      return 'error';
    }
  };
  let routeStatus = 'missing';
  try { routeStatus = attachRoute(ctx, 'facade'); } catch { routeStatus = 'missing'; }
  if (routeStatus === 'missing' && typeof ctx?.inject === 'function') {
    try {
      ctx.inject(['connection'], (scope) => { attachRoute(scope, 'facade(deferred)'); });
    } catch (e) {
      warn(`延迟注册端点失败：${e?.message ?? e}`);
    }
  }
  if (routeStatus !== 'ok') warn(`端点 ${cfg.apiPath} 暂未注册（connection 未就位）：族面照常，稍后自动挂载`);

  // ── 拆卸：段 → 路由 → 子 fiber → 服务归属 ──
  let disposed = false;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    for (const d of disposers) { try { d(); } catch { /* 段已随 fiber 卸载 */ } }
    closeRoutes();
    for (const m of familyState.mounted) {
      try { m.fiber?.dispose?.(); } catch { /* 子 fiber 已随父卸载 */ }
    }
    try { svc.providedDisposer?.(); } catch { /* 归属已撤销 */ }
  };
  try {
    if (typeof ctx?.effect === 'function') ctx.effect(() => dispose);
    else if (typeof ctx?.on === 'function') ctx.on('dispose', dispose);
  } catch { /* 清理注册失败不影响主体 */ }

  return dispose;
}
