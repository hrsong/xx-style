// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/compat-api.mjs — 配置档端点（POST /api/xx-style/compat；注册形态照本包 statusRoute）
 *
 * 本端点：设置表单只投影「插件导出的 schemastery Config 的 volatile 字段」，而本族插件解析不到
 * `@deepseek-ai/schemastery`（ERR_MODULE_NOT_FOUND），因此不用宿主表单，由本端点读写
 * `$DSH_HOME/.agent_config/settings.json` 的 compatDir，
 * M1 每次解析重读该文件（不缓存），设置页的 XX_STYLE 节下拉经本端点读写。
 *
 * 写盘位置**固定**是 `$DSH_HOME/.agent_config/settings.json`（本族自己的家），**不随 compatDir 变**——
 * 选兼容配置档时也绝不写进 兼容配置根目录（不污染对面 harness）。
 *
 * 方法语义：
 *   { method:'get' }            → { dir, source, settingsFile, options:[三档], prevCompatDir, pendingMigrate }
 *   { method:'set', dir:'…', migrate?:true|false }
 *                              → 写文件并返回 { dir, prevCompatDir, settingsFile, restartHint, migrate, pendingMigrate }
 *   set 同时记 prevCompatDir = 切换前的选择（旧值存在且 ≠ 新值才写；首次不写）。
 *   migrate:true 只写懒迁移标识符 pendingMigrate:{from,to,at,done:[],conflicts:[],reminded:0}，**不搬任何文件**
 *   （各包首次扫描时搬；冲突不覆盖、登记后由模型在对话里问用户）。没勾选 → 清掉旧标识符。
 * 非法 dir → 400；killswitch fault → 503（fail-closed）；停用（hit/标志文件）→ 只读，set 返回 applied:false。
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  COMPAT_OPTION_DESC,
  COMPAT_OPTION_ORDER,
  compatSettingsFile,
  detectCompatPreselect,
  makePendingMigrate,
  normalizeCompatDir,
  readCompatSettings,
  resolveCompatProfile,
  resolveUserHome,
} from './home.mjs';

/** 某些消费面在 apply 期建表（M9 agent 预设、M5 命令表），换档后需重载插件；如实告知，不假装热生效。 */
export const RESTART_HINT = '换档立即对每轮装配的面（记忆注入、输出样式、settings 读取）生效；M9 agent 预设与 M5 命令表在插件装载时建表，需重载插件（或重启宿主）才换档。';

function reply(body, status) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/** 三档选项（下拉用；序 = COMPAT_OPTION_ORDER，带一句后果说明）。 */
export function compatOptions() {
  return COMPAT_OPTION_ORDER.map((id) => ({ id, label: id, description: COMPAT_OPTION_DESC[id] }));
}

/**
 * @param {object} [deps]
 * @param {object} [deps.gate] createGate 产物（首行查 killswitch；fault 即 503）
 * @param {object} [deps.env] 环境（测试注入）
 * @param {string} [deps.home] 用户 home（测试注入）
 * @param {object} [deps.fs] 只用 readFileSync/writeFileSync/mkdirSync（测试注入）
 * @returns {(request: Request) => Promise<Response>}
 */
export function createCompatHandler({ gate, env = process.env, home, fs: io = fs } = {}) {
  return async function handler(request) {
    const st = gate?.allowed?.() ?? { ok: true, state: 'ok', reason: 'no-gate' };
    if (st.state === 'fault') {
      return reply({ ok: false, error: `killswitch fault (fail-closed): ${st.fault ?? 'unknown'}` }, 503);
    }
    let body = {};
    try {
      const text = typeof request?.text === 'function' ? await request.text() : '';
      body = text.trim() === '' ? {} : JSON.parse(text);
    } catch {
      return reply({ ok: false, error: 'invalid JSON body' }, 400);
    }
    const method = body?.method === undefined ? 'get' : body?.method;
    if (method !== 'get' && method !== 'set') {
      return reply({ ok: false, error: "method 只支持 'get' | 'set'" }, 400);
    }
    const opts = { env, ...(home === undefined ? {} : { home }) };
    if (method === 'get') {
      let p;
      try {
        p = resolveCompatProfile(opts);
      } catch (e) {
        return reply({ ok: false, error: String(e?.message ?? e) }, 500);
      }
      const s = readCompatSettings(opts);
      // 首次进入必须由用户主动确认（第一次进入插件生效时弹窗要求用户主动设置；
      // 静默 detected 即生效不合格）。
      // needsChoice=true 的条件：来源是探测/缺省（用户从未显式选过），且设置文件里没有落盘选择。
      // 探测值仍随 dir 一并返回——作为弹窗里的「推荐项」（默认值采用探测值），
      // 但下游不得把它当「用户已选」；各包读档链不改，弹窗在首次进入时拦住用户视线直到确认。
      const explicitChoice = p.source === 'file' || p.source === 'env' || p.source === 'explicit';
      const needsChoice = !explicitChoice && normalizeCompatDir(s.compatDir) === null;
      // 首次弹窗里的「是否迁移」询问（软件根在首次弹窗的时候可以询问是否迁移
      // （如果检测到有的话））：
      //   · 检测到他人根目录里**真实存在**的配置（detectCompatPreselect 的 reason 非「未检测到」）才问；
      //   · 询问 = 返回 migrateOffer（来源档 + 该档根下有哪些可搬项），客户端弹窗显示勾选框；
      //   · **不勾不搬**（无授权绝不搬）；勾了 → set 带 migrate:true 才登记 pendingMigrate。
      let migrateOffer = null;
      if (needsChoice) {
        const pre = detectCompatPreselect({ home: opts.home });
        if (!/^未检测到/.test(pre.reason)) {
          const from = normalizeCompatDir(pre.preselect);
          if (from) {
            // 他人根目录（兼容配置根目录或 ~/.zcode）——**只用来判断「那里有没有东西可搬」并如实告知，
            // 不读内容**。resolveCompatProfile().globalRoot 恒是自有目录，
            // 故这里直接按档名拼来源根。用户不勾 → 一个字节都不碰。
            const userHome = resolveUserHome({ home: opts.home });
            const ownerRoot = from === '.claude' ? path.join(userHome, '.claude') : path.join(userHome, '.zcode');
            const memName = from === '.claude' ? 'CLAUDE.md' : 'AGENTS.md';
            const found = [];
            for (const [k, rel] of [['memory', memName], ['agents', 'agents'], ['commands', 'commands'], ['skills', 'skills'], ['styles', 'output-styles']]) {
              if (!rel) continue;
              try { if (io.existsSync(path.join(ownerRoot, rel))) found.push(k); } catch { /* 读失败=没有 */ }
            }
            if (found.length > 0) {
              migrateOffer = { from, fromRoot: ownerRoot, kinds: found, reason: pre.reason };
            }
          }
        }
      }
      return reply({
        ok: true,
        data: {
          dir: p.compatDir,
          source: p.source,
          // 用户未显式选过 → 客户端弹模态框要求选择（三档必选，不选不消失）
          needsChoice,
          // 弹窗里的推荐项（探测结果；仅提示，不是代选）
          suggested: p.compatDir,
          // 弹窗里的「是否迁移」询问（检测到他人根目录有东西才非 null）；不勾不搬
          migrateOffer,
          settingsFile: compatSettingsFile(opts),
          options: compatOptions(),
          // 设置页「迁移」勾选框用：从哪档切（切换前的选择）+ 是否还有未搬完/待处理的标识符
          prevCompatDir: s.prevCompatDir,
          pendingMigrate: s.pendingMigrate,
        },
      }, 200);
    }
    // set：停用态只读（不写盘），如实回 applied:false
    const dir = normalizeCompatDir(body?.dir);
    if (!dir) {
      return reply({ ok: false, error: `dir 只接受 ${COMPAT_OPTION_ORDER.join(' | ')}` }, 400);
    }
    if (!st.ok) {
      const p = resolveCompatProfile(opts);
      return reply({ ok: true, data: { dir: p.compatDir, applied: false, stoppedBy: st.reason ?? 'stopped' } }, 200);
    }
    const file = compatSettingsFile(opts);
    try {
      let data = {};
      try {
        data = JSON.parse(String(io.readFileSync(file, 'utf8')));
      } catch {
        /* 缺席/非法 JSON → 从空对象起写 */
      }
      if (!data || typeof data !== 'object' || Array.isArray(data)) data = {};
      // 记录切换前的选择：旧值存在且 ≠ 新值才写 prevCompatDir（首次不写）
      const prev = normalizeCompatDir(data.compatDir);
      const changed = prev !== null && prev !== dir;
      const next = { ...data, compatDir: dir };
      if (changed) next.prevCompatDir = prev;
      // 懒迁移标识符：migrate:true 只落标识符不搬文件，各包首次扫描时才搬；
      // 冲突（新档已有同名）不覆盖，登记后由模型在对话里问用户。没勾选 = 清掉旧标识符。
      //
      // 懒迁移从他人根目录复制到自有软件根，须有用户明确授权；
      // 软件根在首次弹窗的时候可以询问是否迁移（如果检测到有的话）——
      // 故：
      //   · 搬的**唯一条件**是用户勾了迁移（body.migrate === true）＝明确授权。
      //   · 首次选档（prev 为空）：来源档来自 get 返回的 migrateOffer.from（探测到的真实存在档）；
      //     用户不勾 → 不搬，也不碰来源目录任何文件。
      //   · 切档（prev 存在）：来源档 = prev。不勾 → 不搬。
      //   · 绝不自动搬：没有 migrate:true 就不登记 pendingMigrate。
      const migrate = body?.migrate === true;
      let migrateFrom = null;
      let authorized = false;
      if (migrate) {
        if (prev !== null) {
          // 切档：来源=旧档，只在项目层搬（项目兼容配置目录 → <wd>/.agent_config）；不碰软件根
          migrateFrom = changed ? prev : null;
        } else {
          // 首次弹窗勾选：来源=探测到的他人根（兼容配置根目录或 ~/.zcode）。
          // 用户勾了=对「他人软件根 → 自有软件根」这一层搬运的明确授权。
          // 注意：from（他人根的档名）与 dir（用户选的项目层目录名）是两个坐标，**不比较**——
          // 探测到兼容配置根目录且用户也选兼容配置档时，勾了照样要把兼容配置根目录的内容复制进自有根
          // （`from !== dir` 的比较在这里不适用）。
          const pre = detectCompatPreselect({ home: opts.home });
          if (!/^未检测到/.test(pre.reason)) {
            const from = normalizeCompatDir(pre.preselect);
            if (from) { migrateFrom = from; authorized = true; }
          }
        }
      }
      if (migrateFrom !== null) {
        next.pendingMigrate = makePendingMigrate(migrateFrom, dir, Date.now(), { authorized });
      } else if (data.pendingMigrate !== undefined) {
        next.pendingMigrate = null;
      }
      io.mkdirSync(path.dirname(file), { recursive: true });
      io.writeFileSync(file, JSON.stringify(next, null, 2) + '\n', 'utf8');
      return reply({
        ok: true,
        data: {
          dir,
          prevCompatDir: changed ? prev : null,
          settingsFile: file,
          restartHint: RESTART_HINT,
          migrate,
          // 勾了但没东西可迁移（首次选档 / 选的还是当前档）时如实回 false
          pendingMigrate: next.pendingMigrate !== null && next.pendingMigrate !== undefined,
        },
      }, 200);
    } catch (e) {
      return reply({ ok: false, error: String(e?.message ?? e) }, 500);
    }
  };
}

/** 路由描述（宿主 connection.fetch.register 的入参形态，照 statusRoute）。 */
export function compatRoute({ path: routePath, handler }) {
  return { path: routePath, methods: ['POST'], requestBody: 'buffered', fetch: handler };
}
