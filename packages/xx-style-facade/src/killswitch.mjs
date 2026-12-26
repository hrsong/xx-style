// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/killswitch.mjs — 族级急停闸 killswitch 双闸（服务闸 + 标志文件闸）
 *
 * 语义：
 *   · 三态四格 classifyKillswitch：
 *       absent = ctx 无 get 或 get 返 undefined/null（服务未登记＝部署形态，不是故障）
 *       fault  = 服务在场但 isDisabled 非函数 / 调用抛错 / 返非 boolean / get 本身抛错 → fail-closed
 *       hit    = isDisabled(name) === true
 *       ok     = isDisabled(name) === false
 *   · 自建服务的三通道判定 —— 与宿主 hooksKillswitch 服务契约一致：
 *     env 严格 '1'、全局标记 ~/.dsh/hooks.disabled、单插件标记 ~/.dsh/hooks.disabled.<name>；判定不缓存（每次 stat）。
 *   · 提供形态 —— provide → set → effect 顺序
 *     （cordis 要求先 provide 建归属，set 才允许填值；provide 抛错＝同名已有归属，吞掉并 warn，不炸 apply）。
 *
 * 互斥声明：服务闸**消费优先**——ctx.get('hooksKillswitch') 在场即复用，
 * 绝不再 provide；仅当缺席（absent）且 cfg.selfProvide 时自建。自建后的服务值与既有服务同契约，
 * 额外把 入口件标志文件计入全局通道（属本包自有语义，README 记明两种部署形态的差异）。
 */
import nodeFs from 'node:fs';
import path from 'node:path';

import {
  DEFAULT_TTL_MS,
  ENV_NAME,
  GLOBAL_MARKER_BASENAME,
  MARKER_DIRNAME,
  PER_PLUGIN_PREFIX,
  PLUGIN_NAME,
  SERVICE_NAME,
} from './defaults.mjs';
import { FAMILY } from './family.mjs';

export { ENV_NAME, SERVICE_NAME };

/**
 *  xx 家族名判据：入口件标志文件只停这些名字（急停语义 = 「停 xx-style 段」，不是「停所有插件的钩子」）。
 *  三条任一命中即算：以 `xx-style` / `@howardsong/xx-style` 开头（接 `-`、`/` 或恰等于前缀本身），
 *  或恰等于族清单 family.mjs FAMILY 里登记的包名。其它名字（如 api-master）恒 false。
 */
const XX_FAMILY_NAME_PREFIXES = Object.freeze(['xx-style', '@howardsong/xx-style']);

export function isXxFamilyName(name) {
  const n = typeof name === 'string' ? name.trim() : '';
  if (n === '') return false;
  const byPrefix = XX_FAMILY_NAME_PREFIXES.some((p) => n === p || n.startsWith(`${p}-`) || n.startsWith(`${p}/`));
  return byPrefix || FAMILY.some((e) => e.pkg === n);
}

export function markerDirOf(home, stateDir) {
  // stateDir = normalizeConfig 的状态目录（DSH_HOME → ~/.dsh 择一）；未给时用 <home>/.dsh
  return typeof stateDir === 'string' && stateDir !== '' ? stateDir : path.join(home, MARKER_DIRNAME);
}

export function globalMarkerPath(home, stateDir) {
  return path.join(markerDirOf(home, stateDir), GLOBAL_MARKER_BASENAME);
}

export function pluginMarkerPath(home, name, stateDir) {
  const plugin = typeof name === 'string' ? name.trim() : '';
  return path.join(markerDirOf(home, stateDir), `${PER_PLUGIN_PREFIX}${plugin}`);
}

/**
 *  三态判定（纯函数，导出供自测直调）。
 *
 * @param {object|null|undefined} ctx cordis 上下文（只用到 get）
 * @param {string} [pluginName] 查询的插件名（服务按名判停用；空名只受全局通道约束）
 * @returns {{state:'absent'|'fault'|'hit'|'ok', fault?:string}}
 */
export function classifyKillswitch(ctx, pluginName = PLUGIN_NAME) {
  let svc;
  try {
    if (typeof ctx?.get !== 'function') return { state: 'absent' };
    svc = ctx.get(SERVICE_NAME);
  } catch {
    // get 本身抛错＝服务查询链路坏了，属真故障（不放行）
    return { state: 'fault', fault: 'get-threw' };
  }
  if (svc === undefined || svc === null) return { state: 'absent' };
  if (typeof svc.isDisabled !== 'function') return { state: 'fault', fault: 'isDisabled-not-function' };
  let r;
  try {
    r = svc.isDisabled(pluginName);
  } catch {
    return { state: 'fault', fault: 'isDisabled-threw' };
  }
  if (typeof r !== 'boolean') return { state: 'fault', fault: `isDisabled-non-boolean:${typeof r}` };
  return { state: r === true ? 'hit' : 'ok' };
}

/**
 * 自建判定器（仅在消费优先不成立时创建）。三通道，判定每次直 stat（不缓存，收紧即时生效）。
 *
 * 与宿主服务的一处**加严**：入口件标志文件 cfg.flagFile 计入判定（本包自有语义），
 * 但**只对 xx 家族名生效**（isXxFamilyName）——急停 = 停 xx-style 段，不是停所有查本服务的插件；
 * 内部 stat 异常仍按「未停用」返回 false（与 gate.js:123-125 同口径，不改既有服务语义——
 * 故障识别责任在三态分类层，不在这里发明 fail-closed）。
 *
 * @param {object} opts
 * @param {string} opts.home 标记目录 home（旧调用面：标记目录 = <home>/.dsh）
 * @param {string} [opts.stateDir] 状态目录（给了即标记目录 = 它；normalizeConfig.stateDir）
 * @param {Record<string,string|undefined>} [opts.env]
 * @param {object} [opts.fs] 只用 statSync（测试注入）
 * @param {number} [opts.ttlMs] 同一路径最小 stat 间隔
 * @param {string} [opts.flagFile] 入口件标志文件（存在=全局命中）
 * @param {() => number} [opts.now]
 * @returns {{isDisabled:(name?:string)=>boolean, status:()=>object, refresh:()=>object}}
 */
export function createOwnKillswitch({
  home,
  stateDir,
  env = process.env,
  fs = nodeFs,
  ttlMs = DEFAULT_TTL_MS,
  flagFile,
  now = Date.now,
  // 通道集：'full'（缺省，三通道＋标志：用于“缺席才自建”的兼容形态）
  //        | 'flag-only'（A 形态强制自用：**只认 入口件标志文件**，不读 DSH_HOOKS_DISABLE / ~/.dsh/hooks.disabled
  //          / hooks.disabled.<name>——宿主 killswitch 的通道不进入本判定器，隔离）
  channels = 'full',
} = {}) {
  const envRef = env && typeof env === 'object' ? env : {};
  const io = fs && typeof fs.statSync === 'function' ? fs : nodeFs;
  const clock = typeof now === 'function' ? now : Date.now;
  const flagOnly = channels === 'flag-only';
  const cache = new Map(); // path → {at, exists, mtimeMs, size}

  function statMarker(file) {
    // 急停判定不缓存（dispatch 前重验）：写标记与删标记两个方向都要即时生效，
    // 标志文件就一个、stat 开销可忽略，所以每次直接 stat。
    // 缓存仅保留给 status() 读 mtime 用，不参与判定。
    const next = { at: clock(), exists: false, mtimeMs: null, size: null };
    try {
      const st = io.statSync(file);
      next.exists = true;
      next.mtimeMs = Number.isFinite(st?.mtimeMs) ? st.mtimeMs : null;
      next.size = Number.isFinite(st?.size) ? st.size : null;
    } catch {
      next.exists = false;
    }
    cache.set(file, next);
    return next;
  }

  function envDisabled() {
    return envRef[ENV_NAME] === '1';
  }

  function isDisabled(name) {
    try {
      // 标志文件是 A 形态唯一通道，恒先判（两通道集共有）。
      // 只对 xx 家族名返回 true：标志文件是入口件自有的「停 xx-style 段」开关，不是宿主级钩子总闸——
      // 其它插件（api-master 等经 ctx.get('hooksKillswitch').isDisabled('<自己名>') 查闸的）不受它影响。
      if (typeof flagFile === 'string' && flagFile !== '' && statMarker(flagFile).exists) return isXxFamilyName(name);
      if (flagOnly) return false; // A 形态：不读宿主 killswitch 的任何通道（设计要求）
      if (envDisabled()) return true;
      if (statMarker(globalMarkerPath(home, stateDir)).exists) return true;
      const plugin = typeof name === 'string' ? name.trim() : '';
      if (plugin === '') return false;
      return statMarker(pluginMarkerPath(home, plugin, stateDir)).exists;
    } catch {
      return false; // 与现役 gate.js 同口径（statMarker 已吞错，此处只防极端形态）
    }
  }

  function status() {
    const g = statMarker(globalMarkerPath(home));
    const f = typeof flagFile === 'string' && flagFile !== ''
      ? statMarker(flagFile)
      : { exists: false, mtimeMs: null };
    return {
      channels: flagOnly ? 'flag-only' : 'full',
      global: flagOnly ? f.exists : (envDisabled() || g.exists || f.exists),
      envOverride: flagOnly ? false : envDisabled(),
      markers: {
        dir: markerDirOf(home),
        global: { path: globalMarkerPath(home), exists: g.exists, mtimeMs: g.mtimeMs },
        flagFile: { path: flagFile ?? null, exists: f.exists, mtimeMs: f.mtimeMs ?? null },
        env: { name: ENV_NAME, value: flagOnly ? null : (envRef[ENV_NAME] ?? null) },
      },
    };
  }

  function refresh() {
    cache.clear();
    return status();
  }

  return { isDisabled, status, refresh };
}

/**
 * 根上下文解析（跨 cordis 0.2.x / 0.3.x）：
 *   · 0.3.x：根上下文挂在 Symbol.for('cordis.root') 键（cordis lib/index.js:43 root: Symbol.for("cordis.root")，
 *     :1956 this[symbols.root] = self）；字符串属性 ctx.root 走 Proxy get 陷阱即抛
 *     `cannot get property "root" without inject`（:1114），不能直接用。
 *   · 0.2.x：ctx.root 是普通属性（:1754 this.root = self），无 root symbol。
 *   · 两版都拿不到（测试桩 / 非 cordis ctx）→ 返回 ctx 本身（原逻辑 `: ctx` 回落分支）。
 */
function rootContext(ctx) {
  if (ctx === null || ctx === undefined) return ctx;
  if (typeof ctx !== 'object' && typeof ctx !== 'function') return ctx;
  try {
    const bySymbol = ctx[Symbol.for('cordis.root')];
    if (bySymbol && (typeof bySymbol === 'object' || typeof bySymbol === 'function')) return bySymbol;
  } catch { /* 极端 Proxy 形态：忽略，走下一分支 */ }
  try {
    const byProp = ctx.root;
    if (byProp && (typeof byProp === 'object' || typeof byProp === 'function')) return byProp;
  } catch { /* 0.3.x：读 ctx.root 即抛，回落 ctx 本身 */ }
  return ctx;
}

/**
 * 服务闸解析：消费优先、缺席才自建（互斥声明落实点）。
 *
 * @param {object} ctx cordis 上下文（需 get；自建另需 provide/set）
 * @param {object} opts
 * @param {string} [opts.pluginName]
 * @param {object} opts.cfg normalizeConfig 产物（home/env/ttlMs/flagFile/selfProvide）
 * @returns {{state:string, fault:string|null, source:'consumed'|'facade'|'none'|'unknown',
 *            provided:boolean, providedDisposer:Function|null, reason:string|null, own:object|null}}
 */
export function resolveKillswitchService(ctx, { pluginName = PLUGIN_NAME, cfg } = {}) {
  const before = classifyKillswitch(ctx, pluginName);
  if (before.state === 'fault') {
    return { state: 'fault', fault: before.fault ?? 'unknown', source: 'unknown', provided: false, providedDisposer: null, reason: null, own: null };
  }
  if (before.state !== 'absent') {
    // 消费优先：服务在场即复用，绝不重复 provide（互斥声明）
    return { state: before.state, fault: null, source: 'consumed', provided: false, providedDisposer: null, reason: null, own: null };
  }
  if (!cfg?.selfProvide) {
    return { state: 'absent', fault: null, source: 'none', provided: false, providedDisposer: null, reason: 'selfProvide-disabled', own: null };
  }

  // 缺省自建：通道=flag-only（只读 cfg.flagFile；不误读宿主 hooks.disabled 语义）；
  // provide 挂在 **root ctx**——cordis strict get 在提供方 fiber 未 ACTIVE 时返
  // undefined（lib/index.js:1354），而 root fiber 恒 ACTIVE，故八包在各自 apply 期即可查到本服务，
  // 不打印「killswitch 服务缺席」的 fail-open 告警。
  const own = createOwnKillswitch({
    home: cfg.home,
    env: {},
    ttlMs: cfg.ttlMs,
    flagFile: cfg.flagFile,
    channels: 'flag-only',
  });
  const root = rootContext(ctx);
  const provider = (root && typeof root.provide === 'function') ? root : ctx;
  let provided = false;
  let providedDisposer = null;
  let reason = null;
  try {
    if (typeof provider?.provide === 'function') {
      const d = provider.provide(SERVICE_NAME, own);
      if (typeof d === 'function') providedDisposer = d;
      provided = true;
    } else {
      reason = 'ctx-provide-missing';
    }
  } catch (e) {
    // 同名服务已有归属（提供方 fiber 未激活时 get 返 undefined 的竞态）：不自谋覆盖，如实记因
    reason = `provide-threw:${e?.message ?? e}`;
  }
  if (!provided) {
    return { state: 'absent', fault: null, source: 'none', provided: false, providedDisposer: null, reason, own, channels: 'flag-only' };
  }
  try {
    if (typeof provider?.set === 'function') provider.set(SERVICE_NAME, own);
  } catch {
    /* provide 已建归属，set 只是填值；填值失败下一次 get 仍取 provide 的值 */
  }
  const after = classifyKillswitch(ctx, pluginName);
  const visibleAtApply = after.state !== 'absent';
  return {
    state: 'ok',
    fault: null,
    source: 'facade',
    provided: true,
    providedDisposer,
    reason: visibleAtApply ? null : 'self-provided-pending-visible',
    visibleAtApply,
    channels: 'flag-only',
    scope: 'root',
    own,
  };
}

/**
 * 门对象：每个拦截/注入点首行调用 allowed()。每次直 stat 标志文件（不缓存，急停即时生效）。
 * 判定顺序：标志文件（第二道闸，先于服务）→ 服务三态。
 *
 * forced 形态（隔离）：完全不查 `ctx.get('hooksKillswitch')`（那是宿主服务），
 * 只用自己的判定器 own（flag-only 通道）→ 宿主 `hooks.disabled` 命中不会停族。
 *
 * @param {object} deps
 * @param {object} deps.ctx
 * @param {object} deps.cfg
 * @param {string} [deps.pluginName]
 * @param {object} [deps.fs] 只用 existsSync（测试注入）
 * @param {boolean} [deps.forced]
 * @param {object} [deps.own] createOwnKillswitch 产物（forced 时必给）
 */
export function createGate({ ctx, cfg, pluginName = PLUGIN_NAME, fs = nodeFs, forced = false, own = null } = {}) {
  const io = fs && typeof fs.existsSync === 'function' ? fs : nodeFs;

  function flagState() {
    const p = cfg?.flagFile;
    try {
      return { path: p ?? null, exists: typeof p === 'string' && p !== '' && io.existsSync(p) };
    } catch {
      return { path: p ?? null, exists: false, error: 'stat-threw' };
    }
  }

  function classify() {
    if (forced && own && typeof own.isDisabled === 'function') {
      let r;
      try { r = own.isDisabled(pluginName); } catch { r = true; } // 内置判定器不抛；防御向 fail-closed
      return r === true ? { state: 'hit' } : { state: 'ok' };
    }
    return classifyKillswitch(ctx, pluginName);
  }

  function allowed() {
    const flag = flagState();
    if (flag.exists) return { ok: false, reason: 'flag-file', fault: null, state: 'hit', flag };
    const cls = classify();
    if (cls.state === 'fault') return { ok: false, reason: `fault:${cls.fault ?? 'unknown'}`, fault: cls.fault ?? 'unknown', state: 'fault', flag };
    if (cls.state === 'hit') return { ok: false, reason: 'hit', fault: null, state: 'hit', flag };
    return { ok: true, reason: cls.state, fault: null, state: cls.state, flag };
  }

  return { allowed, classify, flag: flagState, forced: Boolean(forced) };
}

/**
 * 强制自用形态（forceOwnGate）：把入口件自己的判定器 provide 进**隔离作用域**，返回该作用域供族装载。
 *
 * cordis 语义依据（@deepseek-ai/cordis lib/index.js 实读）：
 *   · `provide` 在同一 store 键上重复注册会抛 `service "..." has been registered at <fiber>`（:1400）——
 *     宿主已提供 `hooksKillswitch` 时，**在根作用域同名 provide 必抛**，不能走"覆盖"。
 *   · `ctx.isolate(name)` 返回子上下文，其 isolate map 为该 name 换独立 label（:1795-1799），
 *     store 键由 label 派生（:1389-1401）——隔离作用域内 provide 与既有实现并存、互不冲突；
 *     其子 fiber（ctx.plugin 装载的族）查该 name 时经自己的 isolate map 解析到隔离 label（:1350-1355）。
 *   因此 A 形态 = 「隔离作用域 provide 同名服务 + 族在该作用域内装载」，八包 `ctx.get('hooksKillswitch')`
 *   拿到的是入口件的判定器，宿主服务与其全局标志不被消费。
 *
 * @returns {{own:object, scope:object, isolated:boolean, provided:boolean, providedDisposer:Function|null, reason:string|null}}
 */
export function provideOwnServiceInScope(ctx, { cfg, pluginName = PLUGIN_NAME } = {}) {
  const own = createOwnKillswitch({
    home: cfg.home,
    env: {},            // flag-only 不读 env；传空对象避免任何环境通道
    ttlMs: cfg.ttlMs,
    flagFile: cfg.flagFile,
    channels: 'flag-only',
  });
  const root = rootContext(ctx);
  const base = (root && typeof root.isolate === 'function') ? root : ctx;
  let scope = ctx;
  let isolated = false;
  try {
    if (typeof base?.isolate === 'function') {
      const iso = base.isolate(SERVICE_NAME);
      if (iso && iso !== base) { scope = iso; isolated = true; }
    }
  } catch { /* 无 isolate 面：退回同作用域，provide 若撞名会抛，下面如实记因 */ }

  let provided = false;
  let providedDisposer = null;
  let reason = null;
  try {
    if (typeof scope?.provide === 'function') {
      const d = scope.provide(SERVICE_NAME, own);
      if (typeof d === 'function') providedDisposer = d;
      provided = true;
    } else {
      reason = 'ctx-provide-missing';
    }
  } catch (e) {
    reason = `provide-threw:${e?.message ?? e}`;
  }
  return { own, scope, isolated, provided, providedDisposer, reason, pluginName };
}

/**
 * fault 台账：写 revisions 一行（type=killswitch-fault）。无显式路径则不写（不隐式写默认台账），
 * stderr 一行告知；fail-closed 已在调用点前置生效。
 */
export function recordFault(pluginName, fault, ledgerPath) {
  if (typeof ledgerPath !== 'string' || ledgerPath === '') {
    try { console.error(`[${PLUGIN_NAME}] killswitch-fault（fail-closed 已生效）未配台账路径，不写：plugin=${pluginName} fault=${fault}`); } catch { /* 无 console */ }
    return false;
  }
  const row = { rev: `${PLUGIN_NAME}-killswitch-fault-${Date.now()}`, type: 'killswitch-fault', plugin: pluginName, fault, ts: new Date().toISOString() };
  try {
    nodeFs.appendFileSync(ledgerPath, `${JSON.stringify(row)}\n`, 'utf8');
    return true;
  } catch (e) {
    try { console.error(`[${PLUGIN_NAME}] killswitch-fault 台账写入失败（fail-closed 已生效）：${e?.message ?? e}`); } catch { /* ignore */ }
    return false;
  }
}
