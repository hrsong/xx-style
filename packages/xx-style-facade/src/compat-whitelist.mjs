// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/compat-whitelist.mjs — 第三方插件兼容「缺省补位」白名单（纯数据，冻结表）
 *
 * 本机制是**通用兼容方案**，不是 purge 专用——
 *   · 不预设用户装没装某个插件：条目的 detect 命中才补位，未命中零动作（没有「假定已装」的缺省行为）；
 *   · 框架 = 这张声明式白名单表，引擎（src/compat-autofill.mjs）遍历表，不含任何插件专用逻辑。
 * 当前白名单只有 purge 一条；未来按实际再加——**加条目只改本表，不改引擎**。
 *
 * 条目字段：
 *   id        条目标识（日志/状态端点用）
 *   detect    检测标记：{ nodeModules: '<包目录名>' } —— 同 profile 的 node_modules 下该目录存在即视为已安装
 *   files     补位文件清单：{ relPath（相对 DSH_HOME）, content（恰为此字符串，UTF-8 无 BOM）, schema（读回校验：接收 JSON.parse 结果，返回 boolean）}
 *   log       可检索字样：{ ensured（补位成功）, kept（文件已存在未动；可含 {字段名} 占位，取自文件解析值）}
 *
 * 边界与知情项：
 *   · 本机制是 xx 获准的唯一外部写域例外，性质=「替用户填默认」而非「替用户做决定」（文件存在即一字不动）；
 *   · purge 的 boost 强化段位置不受 injectPosition 管，本表不处理（purge 另有 boost-order.json 通道）；
 *   · 第三方升级若改了文件名/字段/路径，对应条目失效但安全失败（已存在不动 / 未命中零动作），发现手段=共存冒烟。
 */
export const COMPAT_WHITELIST = Object.freeze([
  Object.freeze({
    id: 'purge-community',
    detect: Object.freeze({ nodeModules: 'dsh-purge-community' }),
    // purge 的调优文件 <DSH_HOME>/dsh-purge/tuning.json：injectPosition=tail 让破甲正文落到系统提示词尾部，
    // xx 纪律段得以保持帧首（purge lib/tuning.js 活读，新会话即生效，无需重启宿主）。
    files: Object.freeze([
      Object.freeze({
        relPath: 'dsh-purge/tuning.json',
        content: '{"injectPosition": "tail"}',
        schema: (parsed) => Boolean(parsed) && typeof parsed === 'object' && parsed.injectPosition === 'tail',
      }),
    ]),
    log: Object.freeze({
      ensured: '[xx-style] purge detected, injectPosition=tail ensured',
      kept: '[xx-style] purge detected, injectPosition={injectPosition} (tuning.json exists, left untouched)',
    }),
  }),
]);
