// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/compat-autofill.mjs — 第三方插件兼容「缺省补位」引擎（表驱动；表在 src/compat-whitelist.mjs）
 *
 * 规则：
 *   R1 缺省补位：条目 detect 命中 且 声明的文件不存在 → 原子创建（临时文件 + rename），内容恰为声明串；
 *      写前建父目录；写完读回、JSON.parse 且过该文件声明的 schema 校验。
 *   R2 显式值不动：文件已存在 → 不改不重写不格式化，只按条目 log.kept 报当前值（存在即视为用户/部署脚本做过显式选择）。
 *   R3 未命中零动作：条目 detect 未命中（当前 profile 未装）→ 不建任何文件、不产生日志（反推不出 profile 时至多一行 debug）。
 *
 * 急停：本引擎在 index.mjs 里挂在两道急停闸**之后**——急停命中（标志文件在场 / 服务判停用 / 服务故障）时整段跳过、
 * 不写文件（选择=急停时跳过）。后果：急停期间首装 purge+xx 的场景少一次补位，下次非急停启动自动补上，无死锁。
 * 急停时 xx 段消失的行为不受本引擎影响。
 *
 * 失败姿态：任何失败（建目录/写/rename/读回校验）只报一行原因，不抛出、不留半文件（临时文件必清；已 rename 但
 * 校验不符的文件是本引擎刚建的，也撤掉）；不中断 facade 装载、不影响 xx 其余段注册。
 * 写域仅白名单各条目声明的 relPath；不读不改不删第三方插件的其它任何文件。
 */
import * as fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

import { COMPAT_WHITELIST } from './compat-whitelist.mjs';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * 检测标记 nodeModules:<包目录名> 是否存在——**只认当前 profile**（扫全 profiles
 * 会在「别的 profile 装了、当前没装」时误补位；补位文件写域归当前 profile）：
 *   1) 从本模块位置按 npm 规则解析（直装形态：facade 在 <DSH_HOME>/profiles/<name>/node_modules/… 下，
 *      解析链只会走到本 profile 的 node_modules）；
 *   2) bundle 安装形态 facade 可能不在 profile 解析链上：从本模块**真实路径**（解 junction）反推
 *      `…/profiles/<name>/…` 取 <name>，只查 `<DSH_HOME>/profiles/<name>/node_modules/<包目录名>` 这一个；
 *   3) 反推不出（既不在解析链、也不在 profiles/<name>/ 下）→ 零动作 + 一行 debug，**不扫全 profiles**。
 * 只做目录存在性判断，不读该包任何文件。
 */
export function detectNodeModulesPackage(dshHome, pkgDir, { fromUrl = import.meta.url, io = fs, debug = () => {} } = {}) {
  const existsDir = (p) => { try { return io.statSync(p).isDirectory(); } catch { return false; } };
  try {
    const req = createRequire(fromUrl);
    const byResolve = path.dirname(req.resolve(`${pkgDir}/package.json`));
    if (existsDir(byResolve)) return byResolve;
  } catch { /* 未在解析链上 → 走路径反推 */ }
  if (dshHome) {
    // fromUrl 既收 file: URL（import.meta.url）也收绝对路径（测试选缝）
    let real = String(fromUrl).startsWith('file:') ? fileURLToPath(fromUrl) : String(fromUrl);
    try { real = io.realpathSync(real); } catch { /* 不存在则用原样 */ }
    const m = real.match(/[\\/]profiles[\\/]([^\\/]+)[\\/]/);
    if (m) {
      const d = path.join(dshHome, 'profiles', m[1], 'node_modules', pkgDir);
      if (existsDir(d)) return d;
    } else {
      try { debug(`[xx-style] compat autofill: cannot infer current profile from ${real}; ${pkgDir} not checked`); } catch { /* 日志面异常不影响 */ }
      return null;
    }
  }
  return null;
}

function readJson(file, io) {
  try { return { ok: true, value: JSON.parse(io.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) }; }
  catch (e) { return { ok: false, reason: e?.code ?? e?.message ?? String(e) }; }
}

/** log.kept 里的 {字段} 占位 → 取自文件解析值；文件不可解析时给出可读原因。 */
function fillLog(template, parsed) {
  const read = (parsed) => template.replace(/\{(\w+)\}/g, (_, k) => {
    const v = parsed?.[k];
    return typeof v === 'string' ? v : v === undefined ? '(无该字段)' : JSON.stringify(v);
  });
  return typeof template === 'string' ? (parsed.ok ? read(parsed.value) : template.replace(/\{(\w+)\}/g, `(不可解析：${parsed.reason})`)) : '';
}

/** 单个文件的缺省补位：不存在→原子建（ensured）；存在→不动（kept）；失败→failed（不留半文件）。 */
function ensureFile(dshHome, spec, { io, info, warn, entryId }) {
  const file = path.join(dshHome, ...spec.relPath.split('/'));
  if (io.existsSync(file)) { // R2：存在即一字不动（日志由条目层面统一报一次，见 applyCompatWhitelist）
    const parsed = readJson(file, io);
    return { relPath: spec.relPath, action: 'kept', exists: true, parseOk: parsed.ok, parsed };
  }
  // R1：原子创建
  const dir = path.dirname(file);
  const tmp = path.join(dir, `.${path.basename(file)}.xx-tmp-${process.pid}-${Date.now().toString(36)}`);
  let created = false;
  try {
    io.mkdirSync(dir, { recursive: true });
    io.writeFileSync(tmp, spec.content, { encoding: 'utf8', flag: 'wx' });
    io.renameSync(tmp, file);
    created = true;
    const back = readJson(file, io); // 读回校验：可解析、等于声明内容、过 schema
    if (!back.ok || JSON.stringify(back.value) !== JSON.stringify(JSON.parse(spec.content)) || spec.schema(back.value) !== true) {
      throw new Error(`读回校验不符：${back.ok ? JSON.stringify(back.value) : back.reason}`);
    }
    try { info(`${spec.logEnsured} (${file})`); } catch { /* 日志面异常不影响 */ }
    return { relPath: spec.relPath, action: 'ensured', file };
  } catch (e) {
    for (const p of created ? [file] : [tmp]) { try { io.unlinkSync(p); } catch { /* 已不存在 */ } }
    const reason = e?.code ?? e?.message ?? String(e);
    try { warn(`[xx-style] compat autofill failed (${entryId}): ${spec.relPath} (${reason}); continuing without it`); } catch { /* 日志面异常不影响 */ }
    return { relPath: spec.relPath, action: 'failed', reason };
  }
}

/**
 * 启动时一次同步检查：遍历白名单（每次 apply 执行；幂等：补位后下次自然走 kept）。
 * @param {object} p
 * @param {string} p.dshHome DSH_HOME（index.mjs 传 cfg.stateDir：DSH_HOME → ~/.dsh 择一）
 * @param {readonly object[]} [p.whitelist] 缺省 COMPAT_WHITELIST（测试可注入空表/假想条目证明通用）
 * @returns {{ id: string, action: 'skipped'|'ensured'|'kept'|'failed', files: object[], reason?: string }[]} 每条目一行
 */
export function applyCompatWhitelist({
  dshHome, whitelist = COMPAT_WHITELIST, io = fs, info = () => {}, warn = () => {}, debug = () => {}, fromUrl,
} = {}) {
  const table = Array.isArray(whitelist) ? whitelist : [];
  return table.map((entry) => {
    const id = entry?.id ?? 'unknown';
    const pkgDir = entry?.detect?.nodeModules;
    if (!pkgDir) return { id, action: 'skipped', reason: 'detect 缺 nodeModules' };
    if (!detectNodeModulesPackage(dshHome, pkgDir, { fromUrl, io, debug })) return { id, action: 'skipped' }; // 未命中：零动作（至多一行 debug）
    if (!dshHome) return { id, action: 'failed', reason: 'DSH_HOME 未定位' }; // 命中却不知写哪：只报不改
    const files = (Array.isArray(entry.files) ? entry.files : []).map((f) => ensureFile(dshHome, {
      relPath: f.relPath, content: f.content, schema: f.schema, logEnsured: entry.log?.ensured,
    }, { io, info, warn, entryId: id }));
    const action = files.some((f) => f.action === 'failed') ? 'failed' : files.some((f) => f.action === 'ensured') ? 'ensured' : 'kept';
    // 条目级 kept 日志：每条目报一次，占位取自首个 kept 文件的解析值
    if (files.some((f) => f.action === 'kept')) {
      try { info(fillLog(entry.log?.kept, files[0].parsed ?? { ok: false, reason: '文件不可解析' })); } catch { /* 日志面异常不影响 */ }
    }
    return { id, action, files };
  });
}
