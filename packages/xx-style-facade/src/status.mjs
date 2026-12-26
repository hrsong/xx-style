// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/status.mjs — 族状态快照（HTTP 端点与自测共用的唯一数据源）
 *
 * 事实口径：
 *   · 版本/测试数来自各包 package.json 与 tests/ 静态扫描，字段 source='static-scan' 如实标注，
 *     不冒充"测试已绿"。
 *   · 装载状态来自 cordis fiber.state 实读（FiberState 枚举见 @deepseek-ai/cordis lib/types/fiber.d.ts：
 *     0 PENDING / 1 LOADING / 2 ACTIVE / 3 FAILED / 4 DISPOSED / 5 UNLOADING）；
 *     观察模式（族由 profile 外部装载）下除 M1 可经 xx-style.settings 服务实查外，其余标 external-unknown，
 *     不猜。
 */
import nodeFs from 'node:fs';

import { ENV_NAME, KILLSWITCH_COVERAGE, PLUGIN_NAME, VERSION, noticeText } from './defaults.mjs';
import { FAMILY, FAMILY_SERVICES, fiberStateName } from './family.mjs';
import { globalMarkerPath, markerDirOf, pluginMarkerPath } from './killswitch.mjs';

/**
 * @param {object} deps
 * @param {object} deps.cfg normalizeConfig 产物
 * @param {object} deps.gate createGate 产物
 * @param {object} deps.svc resolveKillswitchService 产物
 * @param {object} deps.familyState {mode, packagesRoot, entries, mounted, validation}
 * @param {string[]} deps.warnings
 * @param {string[]} deps.sections 已注册段名
 * @param {(name:string)=>unknown} deps.getService
 * @param {object} [deps.fs]
 * @param {() => string} [deps.now]
 */
export function buildSnapshot({ cfg, gate, svc, familyState, warnings = [], sections = [], getService, fs = nodeFs, now = () => new Date().toISOString() } = {}) {
  const io = fs && typeof fs.existsSync === 'function' ? fs : nodeFs;
  const cls = gate.classify();
  const flag = gate.flag();
  const exists = (p) => { try { return Boolean(p) && io.existsSync(p); } catch { return false; } };

  const mountedById = new Map((familyState?.mounted ?? []).map((m) => [m.id, m]));
  const validationById = new Map((familyState?.validation?.issues ?? []).map((i) => [i.id, i]));
  const mode = familyState?.mode ?? 'observe';

  const entries = (familyState?.entries ?? []).map((item) => {
    const id = item.entry.id;
    const m = mountedById.get(id);
    const fiber = m?.fiber ?? null;
    let state;
    let fiberState = null;
    let mountError = m?.error ?? null;
    if (fiber) {
      fiberState = fiber.state;
      state = fiberStateName(fiberState);
    } else if (m?.activation === 'blocked') {
      // 装载途中被 killswitch 中止，剩余包明确标 blocked（不是 failed、不是 not-mounted）
      state = 'blocked';
      mountError = m.error ?? 'killswitch-stopped';
    } else if (!item.resolved) {
      // 模块不可解析＝本包缺失（与"装载时抛错"分开：absent ≠ failed）
      state = 'absent';
      mountError = m?.error ?? item.error ?? 'module-unresolved';
    } else if (mountError) {
      state = 'failed';
    } else if (mode === 'observe') {
      // 观察模式：仅 M1 可经自有服务实查；其余外部装载状态在宿主未暴露枚举面的情况下不可观测
      if (id === 'M1') {
        let present = false;
        try { present = Boolean(getService?.('xx-style.settings')); } catch { present = false; }
        state = present ? 'active-external' : 'absent';
      } else {
        state = 'external-unknown';
      }
    } else {
      state = 'not-mounted';
    }
    return {
      id,
      name: item.entry.pkg,
      pkg: item.entry.pkg,
      entryFile: item.file ?? null,
      version: item.version ?? null,
      moduleResolved: Boolean(item.resolved),
      moduleError: item.error ?? null,
      moduleSource: item.source ?? null,
      needs: [...(item.entry.needs ?? [])],
      injectDeclared: Array.isArray(item.module?.inject) ? [...item.module.inject] : null,
      provides: [...(item.entry.provides ?? [])],
      missingDeps: [...(validationById.get(id)?.missing ?? [])],
      why: item.entry.why ?? null,
      state,
      fiberState,
      mountError,
      activation: m?.activation ?? null,
      tests: item.tests ?? null,
    };
  });

  const active = entries.filter((e) => e.state === 'active').length;
  const mountAttempts = (familyState?.mounted ?? []).length;
  const mountSucceeded = (familyState?.mounted ?? []).filter((m) => m?.fiber).length;
  return {
    plugin: PLUGIN_NAME,
    version: VERSION,
    at: now(),
    running: true,
    killswitch: {
      state: cls.state,
      fault: cls.fault ?? null,
      source: svc?.source ?? null,
      provided: Boolean(svc?.provided),
      visibleAtApply: svc?.visibleAtApply ?? null,
      // forceOwnGate 观测面：隔离作用域、通道集、宿主服务实况（只读，不参与判定）
      forced: Boolean(svc?.forced),
      isolated: svc?.isolated ?? null,
      channels: svc?.channels ?? (svc?.forced ? 'flag-only' : (svc?.provided ? 'full' : null)),
      externalState: svc?.externalState ?? null,
      // 按实况分支的文案同源（consumed/自建/未提供/故障 四形）
      notice: noticeText(cfg ?? { flagFile: null }, svc ?? {}),
      // 族级急停覆盖面（单测按九包源码实读校验，见 src/defaults.mjs）
      coverage: KILLSWITCH_COVERAGE,
      selfProvideReason: svc?.reason ?? null,
      queryName: PLUGIN_NAME,
      flagFile: { path: flag.path, exists: flag.exists, error: flag.error ?? null },
      env: { name: ENV_NAME, value: cfg?.env?.[ENV_NAME] ?? null },
      markers: {
        dir: markerDirOf(cfg?.home ?? '', cfg?.stateDir),
        global: { path: globalMarkerPath(cfg?.home ?? '', cfg?.stateDir), exists: exists(globalMarkerPath(cfg?.home ?? '', cfg?.stateDir)) },
        plugin: { path: pluginMarkerPath(cfg?.home ?? '', PLUGIN_NAME, cfg?.stateDir), exists: exists(pluginMarkerPath(cfg?.home ?? '', PLUGIN_NAME, cfg?.stateDir)) },
      },
    },
    family: {
      order: FAMILY.map((e) => e.id),
      familyServices: [...FAMILY_SERVICES],
      mode,
      packagesRoot: familyState?.packagesRoot ?? null,
      expected: FAMILY.length,
      resolved: entries.filter((e) => e.moduleResolved).length,
      mountAttempts,
      mounted: mountSucceeded,
      active,
      validationOk: familyState?.validation ? Boolean(familyState.validation.ok) : null,
      entries,
    },
    integrity: {
      enabled: Boolean(cfg?.integrity?.enabled),
      sections: [...sections],
      paths: cfg?.integrity
        ? {
            mainline: cfg.integrity.mainlinePath,
            issues: cfg.integrity.issuesPath,
            goals: cfg.integrity.goalsPath,
            // null = 按 context.agent.session.cwd 逐次解析（路径形态）；非 null = 显式 config 绝对路径
            anchor: 'explicit-or-session-workspace',
          }
        : null,
      conflictNote: cfg?.integrity?.enabled
        ? null
        : '未启用：宿主内既有注入件已注入 mainline|issues|goals 段，同 profile 双份会造成每轮重复段',
    },
    warnings: [...warnings],
  };
}
