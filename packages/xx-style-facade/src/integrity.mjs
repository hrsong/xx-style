// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/integrity.mjs — 防腐烂注入段（opt-in，默认关闭）
 *
 * 与 @howardsong/xx-style（核心包）的冲突判断（须确认不冲突）：
 *   · 核心包 已在做同一件事：无条件注册 mainline、issues、wishlist、goals 四段，
 *     数据源为 <ws>/MAINLINE.md、问题清单、GOAL_TREE.md 等（默认相对路径见本文件 REL_PATHS）。
 *   · 宿主没有"列出已注册 section"的查询面（ctx.systemPrompt 只有 section() 注册方法），
 *     插件层无法在 apply 时证明"本 profile 没装 核心包"。
 *   · 结论：同 profile 双份注入＝每轮两段同样内容（污染上下文、用户视角是重复噪声），
 *     因此默认 enabled=false；仅在未部署 核心包 的 profile 里经 config.integrity.enabled=true 开启。
 *     段名一律 xx-style/ 前缀（当前与 核心包 同前缀同名，故只在 核心包 缺席时开启）。
 *   · 缺失文件不静默：段文本给一行显式标注（缺失警示不静默）。
 *
 * 路径锚：三路径**不在 apply 时按 process.cwd() 固化**，reader 接收
 * context，按 context.agent.session.cwd 逐次解析（无 context 时回退 process.cwd()）；显式 config 路径优先。
 * 做法：（workspaceOf + resolveAnchoredPath）。
 *
 * 本文件只读文件、不写任何文件（插件只读纪律：主线/问题清单写入者是人）。
 */
import nodeFs from 'node:fs';
import path from 'node:path';
import { resolveUserHome } from './home.mjs';

import { INTEGRITY_ORDER, INTEGRITY_SECTIONS } from './defaults.mjs';

/** ≤200 行截断纪律（与 init MAX_LINES 同值）。 */
export const MAX_LINES = 200;

/** 段默认相对路径（无显式 config 时按会话 workspace 拼接）。 */
export const REL_PATHS = Object.freeze({
  mainline: Object.freeze(['MAINLINE.md']),
  issues: Object.freeze(['reports', 'ISSUES.md']),
  goals: Object.freeze(['GOAL_TREE.md']),
});

/** 会话 workspace（cwd）解析。 */
export function workspaceOf(context) {
  try {
    const agent = context?.agent;
    const cwd = agent?.session?.cwd ?? agent?.session?.header?.cwd ?? agent?.cwd;
    return typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd) : null;
  } catch {
    return null;
  }
}

/** 路径锚：显式 config（非空）绝对化优先；否则 join(会话 workspace ?? process.cwd(), 相对段)。 */
export function resolveAnchoredPath(explicit, context, relParts) {
  if (typeof explicit === 'string' && explicit.length > 0) return path.resolve(expandHome(explicit));
  return path.join(workspaceOf(context) ?? process.cwd(), ...relParts);
}

function expandHome(p) {
  const home = resolveUserHome();
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2));
  return p;
}

/**
 * 段读取器工厂：每步重读（文件小、天然跟随磁盘变化）；路径按 context 逐次解析；
 * 读失败/缺失给一行显式标注（含解析后的路径，便于多 workspace 排查）。
 *
 * @param {{explicit?: string|null, relParts: string[], label: string, fs?: object}} opts
 * @returns {(context?: object) => string}
 */
export function makeFileReader({ explicit = null, relParts, label, fs = nodeFs } = {}) {
  const io = fs && typeof fs.readFileSync === 'function' ? fs : nodeFs;
  return function read(context) {
    const file = resolveAnchoredPath(explicit, context, relParts);
    let text;
    try {
      text = String(io.readFileSync(file, 'utf8')).replace(/^\uFEFF/, '');
    } catch {
      return `<!-- xx-style/${label} 缺失：${file}（插件只读；缺失显式标注，不静默） -->`;
    }
    const lines = text.split('\n');
    if (lines.length > MAX_LINES) {
      return `${lines.slice(0, MAX_LINES).join('\n')}\n<!-- xx-style/${label}: truncated at ${MAX_LINES} lines; ${lines.length - MAX_LINES} omitted -->`;
    }
    return text;
  };
}

/** 三个 opt-in 段的注册清单（explicit=null 表示按会话 workspace 推导；order 依次错位防互插）。 */
export function integrityItems(cfg) {
  return [
    { section: INTEGRITY_SECTIONS.mainline, order: INTEGRITY_ORDER, label: 'mainline', explicit: cfg.integrity.mainlinePath, relParts: REL_PATHS.mainline },
    { section: INTEGRITY_SECTIONS.issues, order: INTEGRITY_ORDER + 1, label: 'issues', explicit: cfg.integrity.issuesPath, relParts: REL_PATHS.issues },
    { section: INTEGRITY_SECTIONS.goals, order: INTEGRITY_ORDER + 2, label: 'goals', explicit: cfg.integrity.goalsPath, relParts: REL_PATHS.goals },
  ];
}
