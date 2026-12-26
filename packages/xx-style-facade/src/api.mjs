// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/api.mjs — 族状态端点 handler（POST，buffered body）
 *
 * 首行查 killswitch：
 *   · fault → 503 且 fail-closed（宁可停不可漏），响应体带 fault 原因；
 *   · hit / 标志文件 → 200 但 running=false + stoppedBy，便于面板展示"已停用"而非假装正常；
 *   · 其余 → 200 正常快照。
 * 读接口不写任何状态（无 setHookEnabled 类方法）——本端点只回答"族现在什么样"。
 */

function reply(body, status) {
  return Response.json(body, { status, headers: { 'cache-control': 'no-store' } });
}

/**
 * @param {object} deps
 * @param {object} deps.gate createGate 产物
 * @param {() => object} deps.snapshot buildSnapshot 绑定的快照函数
 * @returns {(request: Request) => Promise<Response>}
 */
export function createStatusHandler({ gate, snapshot } = {}) {
  return async function handler(request) {
    const st = gate.allowed();
    if (st.state === 'fault') {
      return reply({ ok: false, error: `killswitch fault (fail-closed): ${st.fault ?? 'unknown'}` }, 503);
    }
    let data;
    try {
      data = snapshot();
    } catch (e) {
      return reply({ ok: false, error: String(e?.message ?? e) }, 500);
    }
    if (!st.ok) return reply({ ok: true, data: { ...data, running: false, stoppedBy: st.reason } }, 200);
    return reply({ ok: true, data: { ...data, running: true, stoppedBy: null } }, 200);
  };
}

/** 路由描述（宿主 connection.fetch.register 的入参形态，照 super-manager）。 */
export function statusRoute({ path, handler }) {
  return { path, methods: ['POST'], requestBody: 'buffered', fetch: handler };
}

// 审批面已摘除：pending/answer handler 与路由不注册（M3 不再产 ask）。
