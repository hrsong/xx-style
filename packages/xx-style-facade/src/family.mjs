// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/family.mjs — 全族（M1-M9）加载序清单、依赖校验、模块解析与装载编排
 *
 * 加载序依据（逐条标锚，禁发明）：
 *   · M1 最先 —— 配置基座（全族的地基）；
 *     M1 apply 内 ctx.provide('xx-style.settings')（xx-style-settings/src/index.mjs:39-46），是全族唯一自有服务。
 *   · M3 先于 M2 —— 与 M2 同挂 pre-execute（声明顺序：M3 规则先判，M2 hook 后判）。
 *   · 其余顺序按依赖关系：M2/M4/M5/M8/M9 → M3/M6/M7，
 *     其中 M3 提到 M2 之前以满足上一条；M9 需 tools+agentPresets、M6/M7 需 tools（各包 export const inject 实读）。
 *   · 各包 inject 真值是活的：tests/facade.test.mjs 有一条不变量测试，直接读九包源码 `export const inject = [...]`
 *     与本清单逐条比对——清单写错即红，不靠记忆。
 *
 * 依赖校验的失败姿态（显式告警不静默）：
 *   · 族内依赖（如 xx-style.settings）由本清单里更靠前的条目 provides 声明；顺序错或缺条 → 记 missingDeps。
 *   · 宿主服务依赖（systemPrompt/tools/agentPresets/connection）用 ctx.get 实查；缺席 → 记 missingDeps + warn。
 *   · 校验只告警不阻断装载：cordis 的声明式 inject 会让该 fiber 停在 pending，等宿主服务就位后自行激活；
 *     比"跳过不装"更接近宿主原语，且状态端点可查（state=pending）。
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * 全族清单（顺序即装载序）。provides/needs 与本包实读 inject 对照见测试。
 */
export const FAMILY = Object.freeze([
  Object.freeze({
    id: 'M1', pkg: '@howardsong/xx-style-settings', dir: 'xx-style-settings', entry: 'src/index.mjs',
    provides: ['xx-style.settings'], needs: [],
    why: '配置基座：全族唯一自有服务 xx-style.settings，必须最先激活',
  }),
  Object.freeze({
    id: 'M3', pkg: '@howardsong/xx-style-permissions', dir: 'xx-style-permissions', entry: 'src/index.mjs',
    provides: [], needs: ['xx-style.settings', 'tools', 'approval'],
    why: '权限规则先判：与 M2 同挂 tools/pre-execute，必须先于 M2 注册',
  }),
  Object.freeze({
    id: 'M5', pkg: '@howardsong/xx-style-commands-skills', dir: 'xx-style-commands-skills', entry: 'src/index.mjs',
    provides: [], needs: ['xx-style.settings', 'tools'],
    why: '命令表来源=M1；斜杠直敲挂 agent/pre-step，与 M2/M3 不同挂点；tools 供 xx-style_migrate 工具注册',
  }),
  Object.freeze({
    id: 'M2', pkg: '@howardsong/xx-style-hooks-compat', dir: 'xx-style-hooks-compat', entry: 'src/index.mjs',
    provides: [], needs: ['systemPrompt'],
    why: '排 M3 之后：同一 pre-execute 挂点先规则后 hook',
  }),
  Object.freeze({
    id: 'M4', pkg: '@howardsong/xx-style-memory', dir: 'xx-style-memory', entry: 'src/index.mjs',
    provides: [], needs: ['systemPrompt'],
    why: '项目记忆文件聚合注入段；只依赖 systemPrompt',
  }),
  Object.freeze({
    id: 'M8', pkg: '@howardsong/xx-style-output-styles', dir: 'xx-style-output-styles', entry: 'src/index.mjs',
    provides: [], needs: ['systemPrompt', 'xx-style.settings'],
    why: '输出样式段；样式定义来自 M1 配置对象',
  }),
  Object.freeze({
    id: 'M9', pkg: '@howardsong/xx-style-agents', dir: 'xx-style-agents', entry: 'src/index.js',
    provides: [], needs: ['tools', 'agentPresets'],
    why: 'preset 编译需 agentPresets，工具白名单需 tools（包 inject 实读）',
  }),
  Object.freeze({
    id: 'M6', pkg: '@howardsong/xx-style-tools-extras', dir: 'xx-style-tools-extras', entry: 'src/index.mjs',
    provides: [], needs: ['tools'],
    why: '工具注册面无 tools 服务则 pending（依赖 M3 状态机为工具内部接口，不构成装载序约束）',
  }),
  Object.freeze({
    id: 'M7', pkg: '@howardsong/xx-style-mcp', dir: 'xx-style-mcp', entry: 'src/index.mjs',
    provides: [], needs: ['tools'],
    why: 'MCP 工具动态注册到 ctx.tools',
  }),
  Object.freeze({
    id: 'core', pkg: '@howardsong/xx-style', dir: 'xx-style', entry: 'src/index.mjs',
    provides: [], needs: ['systemPrompt'],
    why: '人格层方法论注入 + 主线/问题清单/愿望/目标树持续提醒 + 闭环锚提醒 + 子代理派单/被拒回传/遥测',
  }),
]);

export const FAMILY_IDS = Object.freeze(FAMILY.map((e) => e.id));
/** 族内自有服务名集合（由清单 provides 汇总，不硬编码第二份）。 */
export const FAMILY_SERVICES = Object.freeze([...new Set(FAMILY.flatMap((e) => e.provides))]);

const FIBER_STATE_NAMES = Object.freeze({
  0: 'pending', 1: 'loading', 2: 'active', 3: 'failed', 4: 'disposed', 5: 'unloading',
});

export function fiberStateName(state) {
  return FIBER_STATE_NAMES[state] ?? `unknown:${String(state)}`;
}

/**
 * 依赖校验（纯函数，导出供单测直调）。按清单顺序累加"已提供"集合：
 * 依赖项若属族内服务，必须由更靠前的条目 provide；否则查宿主服务。
 *
 * @param {object} [opts]
 * @param {ReadonlyArray<object>} [opts.order] 默认 FAMILY
 * @param {(name:string)=>unknown} [opts.getService] 宿主服务解析（生产=ctx.get）
 * @returns {{issues:Array<{id:string,missing:string[],detail:Array<object>}>, ok:boolean}}
 */
export function validateFamily({ order = FAMILY, getService = () => undefined } = {}) {
  const provided = new Set();
  const issues = [];
  for (const entry of order) {
    const missing = [];
    const detail = [];
    for (const dep of entry.needs ?? []) {
      if (FAMILY_SERVICES.includes(dep)) {
        const ok = provided.has(dep);
        if (!ok) missing.push(dep);
        detail.push({ dep, kind: 'family', ok, providedBy: ok ? 'earlier-entry' : null });
        continue;
      }
      let present = false;
      try { present = Boolean(getService(dep)); } catch { present = false; }
      if (!present) missing.push(dep);
      detail.push({ dep, kind: 'host', ok: present });
    }
    issues.push({ id: entry.id, missing, detail });
    for (const p of entry.provides ?? []) provided.add(p);
  }
  return { issues, ok: issues.every((i) => i.missing.length === 0) };
}

/** 模块解析：先 {@link modules} 选缝，再同级目录，再包内 node_modules，最后按包名 require 解析。 */
export function candidateEntryPaths(entry, packagesRoot) {
  return [
    path.join(packagesRoot, entry.dir, entry.entry),
    path.join(packagesRoot, 'xx-style-facade', 'node_modules', ...entry.pkg.split('/'), entry.entry),
    path.join(packagesRoot, '..', 'node_modules', ...entry.pkg.split('/'), entry.entry),
  ];
}

export function resolveEntryPath(entry, packagesRoot, fs = nodeFs) {
  for (const candidate of candidateEntryPaths(entry, packagesRoot)) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch { /* 下一候选 */ }
  }
  return null;
}

/** 读包的 package.json（版本/测试脚本用；读不到返回 null，不抛）。 */
export function readPackageJson(pkgDir, fs = nodeFs) {
  try {
    return JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** 测试规模静态计数（如实标 source='static-scan'：不是执行结果，不冒充绿）。 */
export function countTestsStatic(pkgDir, fs = nodeFs) {
  const testDir = path.join(pkgDir, 'tests');
  let files = [];
  try {
    files = fs.readdirSync(testDir).filter((n) => n.endsWith('.mjs'));
  } catch {
    return { files: 0, cases: 0, source: 'static-scan', error: 'tests-dir-missing' };
  }
  let cases = 0;
  for (const name of files) {
    try {
      const text = fs.readFileSync(path.join(testDir, name), 'utf8');
      cases += (text.match(/^\s*(?:test|it)\s*\(/gm) ?? []).length;
    } catch { /* 单文件读失败不计 */ }
  }
  return { files: files.length, cases, source: 'static-scan' };
}

/**
 * 族扫描：解析九包模块与元数据。modules 选缝命中时不再碰磁盘。
 *
 * @param {object} opts
 * @param {string} opts.packagesRoot
 * @param {object|null} [opts.modules]
 * @param {object} [opts.fs]
 * @returns {Promise<Array<{entry:object, module:object|null, error:string|null, resolved:boolean,
 *   version:string|null, pkgDir:string, tests:object}>>}
 */
export async function scanFamily({ packagesRoot, modules = null, fs = nodeFs } = {}) {
  const out = [];
  for (const entry of FAMILY) {
    const pkgDir = path.join(packagesRoot, entry.dir);
    const pkgJson = readPackageJson(pkgDir, fs);
    const tests = {
      ...countTestsStatic(pkgDir, fs),
      testScript: pkgJson?.scripts?.test ?? null,
    };
    const base = { entry, module: null, error: null, resolved: false, version: pkgJson?.version ?? null, pkgDir, tests };

    const injected = modules && typeof modules === 'object' ? modules[entry.id] : null;
    if (injected && typeof injected === 'object') {
      out.push({ ...base, module: injected, resolved: true, version: injected.version ?? base.version, source: 'config.modules' });
      continue;
    }
    const file = resolveEntryPath(entry, packagesRoot, fs);
    if (!file) {
      out.push({ ...base, error: `模块未找到（候选：${candidateEntryPaths(entry, packagesRoot).join(' | ')}）`, source: 'disk' });
      continue;
    }
    try {
      const mod = await import(pathToFileURL(file).href);
      out.push({ ...base, module: mod, resolved: true, version: base.version ?? null, file, source: 'disk' });
    } catch (e) {
      out.push({ ...base, error: `import 失败：${e?.message ?? e}`, file, source: 'disk' });
    }
  }
  return out;
}

/**
 * 装载：按清单顺序 ctx.plugin + 等待该包 apply 完成后再装下一包（**激活序确定性**的承重点）。
 *
 * 需要"等 apply 再装下一个"的原因（cordis：挂载序≠激活序）：
 *   ctx.plugin 只是入队；各 fiber 在依赖就位后自行激活。M2/M4 只依赖 systemPrompt（apply 时已就位），
 *   而 M3 要等 M1 provide 的 xx-style.settings——不等待的话激活序会变成 M1,M2,M4,M9,M6,M7,M3,M5,M8，
 *   M2 的 pre-execute 监听器先于 M3 注册，破坏「M3 规则先判，M2 hook 后判」。
 *   故每个包都套一层 wrapper（沿用原 inject），在 wrapper 内 await 真 apply，apply 完成即解决 deferred；
 *   本函数按清单序等 deferred（上限 sequenceTimeoutMs），实现"上一包真激活后才装下一包"。
 *
 * 依赖未满足时（如宿主无 tools）：该 fiber 停在 pending、deferred 永不解决——按上限超时放弃等待，
 * warn 一次后按清单继续装后续包。激活顺序此时不保证，如实告警（不静默、不假装）。
 *
 * @param {object} ctx
 * @param {object} opts
 * @param {Array<object>} opts.entries scanFamily 产物
 * @param {object} [opts.familyConfig] { M1: {...}, ... }
 * @param {string} [opts.workdir] 透传给各包（各包 config.workdir 语义见各自 README）
 * @param {(msg:string)=>void} [opts.warn]
 * @param {number} [opts.sequenceTimeoutMs=400] 等待单包 apply 完成的上限
 * @param {() => {ok:boolean, reason?:string}} [opts.shouldContinue] 每装一包前的闸复核
 *   （每装一包前复核，防"装载途中建标志文件"的窗口）
 * @returns {Promise<{mounted: Array<{id:string, fiber:object|null, error:string|null,
 *   activation:'applied'|'timeout'|'failed'|'blocked'}>, errors: string[]}>}
 */
export async function mountFamily(ctx, {
  entries,
  familyConfig = {},
  workdir,
  warn = () => {},
  sequenceTimeoutMs = 400,
  shouldContinue = null,
} = {}) {
  const mounted = [];
  const errors = [];
  for (let index = 0; index < entries.length; index += 1) {
    const item = entries[index];
    const id = item.entry.id;
    if (typeof shouldContinue === 'function') {
      let st;
      try { st = shouldContinue(); } catch { st = { ok: false, reason: 'gate-threw' }; }
      if (!st || st.ok !== true) {
        const reason = st?.reason ?? 'killswitch';
        const remaining = entries.length - index;
        warn(`装载在 ${id} 前被 killswitch 中止（${reason}）→ 剩余 ${remaining} 包未装载`);
        for (const rest of entries.slice(index)) {
          mounted.push({ id: rest.entry.id, fiber: null, error: `killswitch-stopped:${reason}`, activation: 'blocked' });
        }
        break;
      }
    }
    if (!item.resolved || !item.module) {
      mounted.push({ id, fiber: null, error: item.error ?? 'module-unresolved', activation: 'failed' });
      continue;
    }
    if (typeof ctx?.plugin !== 'function') {
      mounted.push({ id, fiber: null, error: 'ctx.plugin-missing', activation: 'failed' });
      continue;
    }
    const ns = item.module;
    const config = { ...(familyConfig?.[id] ?? {}) };
    if (typeof workdir === 'string' && workdir !== '' && config.workdir === undefined) config.workdir = workdir;

    let markApplied;
    const applied = new Promise((resolve) => { markApplied = resolve; });
    let applyError = null;
    const wrapper = {
      name: `${ns?.name ?? item.entry.pkg}#facade-mount`,
      inject: Array.isArray(ns?.inject) ? [...ns.inject] : [],
      apply: async (scope, cfgArg) => {
        try {
          return typeof ns?.apply === 'function' ? await ns.apply(scope, cfgArg) : undefined;
        } catch (e) {
          applyError = e;
          throw e;
        } finally {
          markApplied();
        }
      },
    };

    let fiber = null;
    try {
      fiber = ctx.plugin(wrapper, config);
    } catch (e) {
      const error = `装载失败：${e?.message ?? e}`;
      mounted.push({ id, fiber: null, error, activation: 'failed' });
      errors.push(`${id} (${item.entry.pkg}) ${error}`);
      warn(`${id} (${item.entry.pkg}) ${error}`);
      continue;
    }

    const outcome = await Promise.race([
      applied.then(() => 'applied'),
      delay(sequenceTimeoutMs).then(() => 'timeout'),
    ]);
    if (outcome === 'timeout') {
      const msg = `${id} (${item.entry.pkg}) ${sequenceTimeoutMs}ms 内未激活（依赖未满足或装载过慢）——按清单继续，后续激活顺序不保证`;
      warn(msg);
      mounted.push({ id, fiber, error: applyError ? String(applyError?.message ?? applyError) : null, activation: 'timeout' });
      continue;
    }
    if (applyError) {
      const error = `apply 抛错：${applyError?.message ?? applyError}`;
      mounted.push({ id, fiber, error, activation: 'failed' });
      errors.push(`${id} (${item.entry.pkg}) ${error}`);
      warn(`${id} (${item.entry.pkg}) ${error}`);
      continue;
    }
    mounted.push({ id, fiber, error: null, activation: 'applied' });
  }
  return { mounted, errors };
}

/** 有界等待（毫秒）；只用于装载序上限，不做业务节流。 */
function delay(ms) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, Math.max(0, Number(ms) || 0));
    if (typeof t?.unref === 'function') t.unref();
  });
}
