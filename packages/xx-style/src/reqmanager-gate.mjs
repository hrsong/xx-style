// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/reqmanager-gate.mjs — 客户经理席（xx/reqmanager）/ 产品经理席（xx/product-manager）的工具调用硬闸（tools/pre-execute）
 *
 * 三层架构对齐——参数化 gate，按会话角色分流；
 * 会话角色双键判定（gateRoleOfSession）：header.agentPreset 命中，或会话首条工单/用户消息的角色信号
 * （「角色：客户经理」「角色：产品经理」等，判定口径同 subagent-system.mjs 的 subagentRoleOfSignals）。
 *
 * 客户经理席（preset xx/reqmanager 或角色信号 reqmanager）：
 *   台账写闸（净化侧，保留）：如下。
 *   派给产品经理的路由调用（agent_preset=xx/product-manager 或 prompt 首行「角色：产品经理」）直接放行，不套工单模板。
 *   （兼容保留）非路由的 subagent/send_message 调用仍按工单模板校验——preset 形态下 dispatchTargets 只许 product-manager，
 *   这一支对客户经理实际不可达；保留只为旧行为回归不破。
 *
 * 产品经理席（preset xx/product-manager、兼容别名 xx/dispatcher，或角色信号 product-manager）：
 *   工单模板闸（规划/派工侧）＋ acceptance 验收字段闸（本版）：
 *     每次非豁免派工（subagent prompt / send_message message）必带一行
 *       acceptance: required   或   acceptance: waived(<static-self-review|target-files-le-2|no-runnable-entry>)
 *     缺行或理由码不合法 → deny（dispatch-acceptance-denied），reason 附一步可达补句。
 *
 *   台账写闸（客户经理）↓
 *
 *   台账写闸（每批新输入一次整写）：同一批新输入内对 REQ.jsonl 的写调用至多放行 1 次；第 2 次起返回 deny，
 *       提示把本批已到的变更合并一次整写。
 *       · 复位点 ① = 宿主 session/event 的 turn/start（data.turn）：每次新回合重置该会话计数。
 *       · 复位点 ② = user/message 且 data.source.kind ∈ {user, subagent-settled, agent-message}：
 *         新的用户/子席输入到达即开新一批，重置写额度。xx-style-reqmanager-buffer 打回 steer
 *         （kind=xx-style-reqmanager-buffer）、time-context 等通知类注入不在白名单，不重置额度。
 *       · 计数点在 pre-execute 放行时：被其它闸拒掉的调用到不了这里、不计数；本闸放行即计数。
 *         边界：首次写若在宿主侧失败，该批不再放行第二次（fail-closed，下个 turn 或下一批新输入恢复）。
 *       · 目标判定：写面工具名 ∈ {write, edit, apply_patch}，arguments.file_path（或 path/filePath）
 *         的 basename 为 REQ.jsonl（大小写不敏感、认 / 与 \ 分隔）。
 *
 *   工单模板闸（产品经理席；客户经理路由给 PM 的调用豁免）：同席发出的 subagent 调用与 send_message 续单，按工单类型校验文本必带句；缺任一 → deny，
 *       reason 以 dispatch-template-denied 开头并附该类型「工单模板整块」——整块补进 prompt/message 即可重发。
 *       · subagent 读 prompt；send_message 读 message、收件人读 agent（兼容 to/name/recipient）。
 *       · 不套模板（直接放行）：验收席（description/name/agent 以 accept 开头，或 prompt 以「验收席」/
 *         「验收：」/「只读验收」开头，或收件人为 xx/tester）、只读小席（description/name/agent 以
 *         memo-read/readonly/read-only 开头，或 prompt 以「只读小席」开头）。
 *       · 类型判定：文本内显式「工单类型：调查类|测试类|实现类|通用类」优先；缺类型行时按首行
 *         标题与强信号启发式判定（旧式工单与不带类型行的续单按关键词分型，也拦）。
 *       · 类型 → 必带句：
 *           调查类：D-2 通道级读码禁令 + E-4 精读一次 + E-1 调查预算 + §8 已读文件清单
 *           测试类：D-2 + E-4 + D-3 检查攒批 + §8 已读文件清单 + E-5 build 还原 + F-5 重写测试席预算
 *           实现类：D-2 + E-4 + D-3 + §8 + E-5 + 测试质量（测试必须 import src/ 真实代码入口）+ 写域「允许 packages/<包>/src」
 *                   + 写域按本卡原话当场判定（历史写域/暂缓不跨单继承）+ 修复/过测试类卡必须允许修改现有实现文件（含评分入口所 import 的模块）
 *                   + 修改现有实现文件必须保留原公开接口与既有输出字段格式 + 改完核对评分/测试入口的返回类型与输出字段 regex（PRESERVE-API-FORMAT）
 *           通用类：D-2 + E-4
 *
 *   写闸前的指令型出口拒（directive-open-denied）：首次写 REQ.jsonl 的内容里，任一行 status=open 且
 *       criterion_owner=user，在 next_action/其它文本写「待确认开工/待用户确认/待用户决定开工」（且该行 user_quote
 *       未明确保留决定权：wait for my go / 先别动 / do not implement 等）→ deny 并附「开工令」提示；此拒不计写次数。
 *
 * waterfall 纪律：放行路径必须且只能调用一次 next()；拒绝路径不调 next、直接返回 { kind:'deny', reason }。
 * 判定自身抛错 → warn + next()（不阻塞宿主，不隐藏告警）；gate() 命中急停时直接 next()。
 * 台账只落插件 stateDir 证据面（ledgerFile，可不传=不记），不写用户工作区。
 */
import fs from 'node:fs'
import path from 'node:path'
import { REQMANAGER_PRESET } from './reqmanager-buffer.mjs'
import { collectSubagentSignals, subagentRoleOfSignals } from './subagent-system.mjs'

export const REQMANAGER_GATE_NAME = 'xx-style/reqmanager-gate'
export const REQMANAGER_GATE_LEDGER_KIND = 'reqmanager-tool-gate'
export const LEDGER_WRITE_DENY_CODE = 'ledger-write-once-denied'
export const DISPATCH_TEMPLATE_DENY_CODE = 'dispatch-template-denied'
export const DIRECTIVE_OPEN_DENY_CODE = 'directive-open-denied'
/** 产品经理席 preset id（新建；dispatcher 为兼容别名） */
export const PRODUCT_MANAGER_PRESET = 'xx/product-manager'
/** acceptance: waived(<理由码>) 允许的理由码（题面可观测信号；轻量档判定归产品经理规划、程序校验） */
export const ACCEPTANCE_WAIVER_CODES = Object.freeze(['static-self-review', 'target-files-le-2', 'no-runnable-entry'])
export const ACCEPTANCE_DENY_CODE = 'dispatch-acceptance-denied'
const ACCEPTANCE_FIELD_RE = /^[ \t>*_-]*acceptance[ \t]*[:：][ \t]*(required|waived[ \t]*[（(][ \t]*([a-z0-9-]+)[ \t]*[)）])[ \t]*$/im
/** 能作为「新输入批次」边界、重置写额度的 user/message 来源（data.source.kind）。 */
export const LEDGER_QUOTA_RESET_SOURCE_KINDS = Object.freeze(['user', 'subagent-settled', 'agent-message'])

/**
 * 这条 session/event 是否开启新一批输入（重置写额度）。
 * 只认 user/message + 白名单 source.kind；xx-style-reqmanager-buffer 打回 steer、time-context 等通知类注入不算。
 */
export function resetsLedgerQuota(event) {
  if (String(event?.type ?? '') !== 'user/message') return false
  const kind = String(event?.data?.source?.kind ?? event?.source?.kind ?? '')
  return LEDGER_QUOTA_RESET_SOURCE_KINDS.includes(kind)
}

/* —— 必带句（工单模板整块与 persona 共用同一批句子；句尾句号由模板拼） —— */
export const D2_CHANNEL_BAN_SENTENCE =
  '读源码/查配置只能用 read/grep；不得经任何 shell 间接读（含 pwsh 的 Get-Content/Select-String，以及 wsl/docker exec 内的 grep/cat/sed/awk/head/tail）；pwsh 只用于执行命令（构建/测试/git/docker）'
export const E4_READ_ONCE_SENTENCE = '同一文件只读一次，证够就停：先 grep 定位、按需读段，不通读'
export const E1_INVESTIGATION_BUDGET_SENTENCE =
  '调查席 ≤50 api；memo 一次写完；§8 已读文件清单 ≤12 条（只列后继席会用到的文件）'
export const D3_CHECK_BATCH_SENTENCE = '仓库既有构建/类型检查命令每逻辑单元跑一次，不逐 edit'
export const D5_MEMO_READ_LIST_SENTENCE =
  'memo 七章之后加 §8 已读文件清单+每文件一句话结论（后继席读 memo 补上下文不重读源文件）'
export const E5_BUILD_RESTORE_SENTENCE = '`仓库既有构建命令` 后还原构建改写的生成产物（build 产物不提交）'
export const IMPL_WRITE_SCOPE_SENTENCE = '写域：允许 packages/*/src 及对应测试（按本单判据最小必要改动）'
export const IMPL_WRITE_SCOPE_BY_CARD_SENTENCE = '写域按本卡用户原话当场判定，历史卡的写域/暂缓不得跨单继承'
export const IMPL_MODIFY_EXISTING_SENTENCE =
  '修复 / 修好 / 让测试通过 / 让它通过 / implement / make it pass 类卡：写域必须允许修改现有实现文件——包括评分入口/测试入口所 import 的现有实现模块（具体文件由业务线按本单题面与仓库实际文件定位）；不得自定「只新建文件」「不改任何已有文件」，除非用户原话如此；不知道要改哪个文件时，工单写「按仓库现有测试/评分入口定位需改的现有实现文件，写域允许修改评分入口所 import 的相关现有源码（含测试入口文件本身）」，让业务线去定位'
export const IMPL_PRESERVE_API_SENTENCE =
  '修改现有实现文件时必须保留其原公开接口（导出名、函数签名、入参、返回类型/返回结构）与既有输出字段格式（如某行 `key=value` 里评分/测试入口的正则所解析的字段名与形态）；只改内部实现，不得重命名/改写导致评分器正则或导入解析失配；若原输出字段名/格式与评分器要求的正则不一致，必须在保留既有格式的前提下兼容两种取数，或按评分器要求输出且不破坏既有调用方'
export const IMPL_VERIFY_SCORER_PARSE_SENTENCE =
  '改完后必须核评分/测试入口怎么解析你的输出（读评分器/测试脚本或题面指定验证命令——如仓库 tests/ 下既有测试脚本或项目 manifest 里的测试命令，确认返回类型与打印字段命中所要求的 regex）'
export const F5_TEST_REWRITE_BUDGET_SENTENCE =
  '重写测试席 ≤50 api；禁重读已定位行段（同文件同段不重读）；同一测试文件、同一判据的重写卡合并续用同一席（同文件同判据＝同相）'
export const TEST_REAL_IMPORT_SENTENCE =
  '测试必须 import src/ 真实代码入口并驱动真实行为；不许自建替身/mock/假类替代真实导入；不允许只写失败测试不改生产码——除非用户/判据明确要求先写失败测试（以本单用户原话为准）'

/* —— 必带句校验规则：re 不带 g（exec/test 无状态）；措辞容错（空白、反引号、全半角） —— */
const RULE_D2 = Object.freeze({ id: 'D-2', label: '读码/查配置通道级禁令（D-2）', re: /不得经任何\s*shell\s*间接读/ })
const RULE_E4 = Object.freeze({
  id: 'E-4',
  label: '精读一次句（E-4）',
  re: /同一文件只读一次[，,、/\s]*(?:证|结论)够就停/,
})
const RULE_E1_API = Object.freeze({ id: 'E-1', label: '调查预算·调查席 ≤50 api（E-1）', re: /调查席\s*≤\s*50\s*api/i })
const RULE_E1_MEMO = Object.freeze({ id: 'E-1', label: '调查预算·memo 一次写完（E-1）', re: /memo\s*一次写完/ })
const RULE_E1_LIST = Object.freeze({ id: 'E-1', label: '调查预算·§8 已读文件清单 ≤12 条（E-1）', re: /§8[^\n]{0,20}?≤\s*12\s*条/ })
const RULE_D3 = Object.freeze({
  id: 'D-3',
  label: '检查攒批句（D-3）',
  re: /仓库既有构建\s*\/\s*类型检查命令\s*每逻辑单元跑一次\s*[，,]\s*不逐\s*edit/i,
})
// D-5 只认「§8 已读文件清单 + 每文件结论」这一整句：E-1 预算句里也有「§8 已读文件清单 ≤12 条」，不得互相顶替
const RULE_D5 = Object.freeze({
  id: 'D-5',
  label: 'memo §8 已读文件清单句（D-5）',
  re: /§8[^\n]{0,4}已读文件清单[^\n]{0,24}(?:每文件一句话结论|每个已读源文件一行)/,
})
const RULE_E5 = Object.freeze({ id: 'E-5', label: 'build 还原句（E-5）', re: /还原构建改写的生成产物/ })
const RULE_IMPL_SCOPE = Object.freeze({
  id: 'WRITE-SCOPE',
  label: '写域允许 packages/*/src（实现类必带）',
  re: /允许\s*`?packages\/\*\/src`?/,
})
const RULE_IMPL_SCOPE_BY_CARD = Object.freeze({
  id: 'WRITE-SCOPE-CARD',
  label: '写域按本卡用户原话当场判定·历史写域/暂缓不跨单继承（实现类必带）',
  re: /写域按本卡用户原话当场判定[，,]\s*历史卡的写域\s*\/\s*暂缓不得跨单继承/,
})
const RULE_IMPL_MODIFY_EXISTING = Object.freeze({
  id: 'MODIFY-EXISTING',
  label: '修复/过测试类卡写域必须允许修改现有实现文件·含评分入口所 import 的模块（实现类必带）',
  re: /写域必须允许修改现有实现文件[^\n]{0,40}评分入口\s*\/\s*测试入口所\s*import\s*的(?:现有实现)?模块/,
})
const RULE_IMPL_LOCATE_EXISTING = Object.freeze({
  id: 'LOCATE-EXISTING',
  label: '不知道改哪个文件时的工单句·按仓库现有测试/评分入口定位并允许改相关现有源码（实现类必带）',
  re: /不得自定[^\n]{0,8}只新建文件[^\n]{0,24}不改任何已有文件[^\n]{0,120}按仓库现有测试\s*\/\s*评分入口定位需改的现有实现文件[^\n]{0,60}写域允许修改评分入口所\s*import\s*的相关现有源码/,
})
const RULE_IMPL_PRESERVE_API = Object.freeze({
  id: 'PRESERVE-API-FORMAT',
  label: '保留原公开接口与既有输出字段格式（实现类必带）',
  re: /必须保留其原公开接口[^\n]{0,80}既有输出字段格式[^\n]{0,160}不得重命名\s*\/\s*改写导致评分器正则或导入解析失配/,
})
const RULE_IMPL_VERIFY_SCORER_PARSE = Object.freeze({
  id: 'PRESERVE-API-FORMAT',
  label: '改完核对评分/测试入口的返回类型与输出字段 regex（实现类必带）',
  re: /改完后必须核评分\s*\/\s*测试入口怎么解析你的输出[^\n]{0,120}确认返回类型与打印字段命中所要求的\s*regex/,
})
const RULE_F5_API = Object.freeze({
  id: 'F-5',
  label: '重写测试席预算·重写测试席 ≤50 api（F-5）',
  re: /重写测试席\s*≤\s*50\s*api/i,
})
const RULE_F5_NO_REREAD = Object.freeze({
  id: 'F-5',
  label: '重写测试席预算·禁重读已定位行段（F-5）',
  re: /禁重读已定位行段\s*[（(]\s*同文件同段不重读\s*[）)]/,
})
const RULE_F5_SAME_SEAT = Object.freeze({
  id: 'F-5',
  label: '重写测试席预算·同文件重写合并续用同一席（F-5）',
  re: /同一测试文件\s*[、,，]\s*同一判据的?\s*重写卡?\s*合并续用同一席/,
})
const RULE_TEST_REAL_IMPORT = Object.freeze({
  id: 'TEST-IMPORT',
  label: '测试质量句·测试必须 import src/ 真实代码入口（实现类必带）',
  re: /测试必须\s*import\s*src\/\s*真实代码入口/,
})

export const ORDER_KINDS = Object.freeze(['investigation', 'test', 'implementation', 'general'])
export const ORDER_KIND_LABEL = Object.freeze({
  investigation: '调查类',
  test: '测试类',
  implementation: '实现类',
  general: '通用类',
  exempt: '豁免席',
  invalid: '无 prompt',
})

export const TEMPLATE_REQUIREMENTS = Object.freeze({
  investigation: Object.freeze([RULE_D2, RULE_E4, RULE_E1_API, RULE_E1_MEMO, RULE_E1_LIST, RULE_D5]),
  test: Object.freeze([RULE_D2, RULE_E4, RULE_D3, RULE_D5, RULE_E5, RULE_F5_API, RULE_F5_NO_REREAD, RULE_F5_SAME_SEAT]),
  implementation: Object.freeze([
    RULE_D2,
    RULE_E4,
    RULE_D3,
    RULE_D5,
    RULE_E5,
    RULE_TEST_REAL_IMPORT,
    RULE_IMPL_SCOPE,
    RULE_IMPL_SCOPE_BY_CARD,
    RULE_IMPL_MODIFY_EXISTING,
    RULE_IMPL_LOCATE_EXISTING,
    RULE_IMPL_PRESERVE_API,
    RULE_IMPL_VERIFY_SCORER_PARSE,
  ]),
  general: Object.freeze([RULE_D2, RULE_E4]),
})

/* —— 工单模板整块：与 persona「工单模板整块」一节逐行同文（测试比对两处一致） —— */
const dot = (s) => `${s}。`
const TEMPLATE_BLOCK = Object.freeze({
  investigation: [
    '【工单模板·调查类】',
    '工单类型：调查类',
    dot(D2_CHANNEL_BAN_SENTENCE),
    dot(E4_READ_ONCE_SENTENCE),
    dot(E1_INVESTIGATION_BUDGET_SENTENCE),
    dot(D5_MEMO_READ_LIST_SENTENCE),
  ].join('\n'),
  test: [
    '【工单模板·测试类】',
    '工单类型：测试类',
    dot(D2_CHANNEL_BAN_SENTENCE),
    dot(E4_READ_ONCE_SENTENCE),
    dot(D3_CHECK_BATCH_SENTENCE),
    dot(D5_MEMO_READ_LIST_SENTENCE),
    dot(E5_BUILD_RESTORE_SENTENCE),
    dot(F5_TEST_REWRITE_BUDGET_SENTENCE),
  ].join('\n'),
  implementation: [
    '【工单模板·实现类】',
    '工单类型：实现类',
    dot(D2_CHANNEL_BAN_SENTENCE),
    dot(E4_READ_ONCE_SENTENCE),
    dot(D3_CHECK_BATCH_SENTENCE),
    dot(D5_MEMO_READ_LIST_SENTENCE),
    dot(E5_BUILD_RESTORE_SENTENCE),
    dot(TEST_REAL_IMPORT_SENTENCE),
    dot(IMPL_WRITE_SCOPE_SENTENCE),
    dot(IMPL_WRITE_SCOPE_BY_CARD_SENTENCE),
    dot(IMPL_MODIFY_EXISTING_SENTENCE),
    dot(IMPL_PRESERVE_API_SENTENCE),
    dot(IMPL_VERIFY_SCORER_PARSE_SENTENCE),
  ].join('\n'),
  general: [
    '【工单模板·通用类】',
    '工单类型：通用类',
    dot(D2_CHANNEL_BAN_SENTENCE),
    dot(E4_READ_ONCE_SENTENCE),
  ].join('\n'),
})

/** 某工单类型对应的「工单模板整块」原文；未知类型回落通用类。 */
export function dispatchTemplateBlock(kind) {
  return Object.prototype.hasOwnProperty.call(TEMPLATE_BLOCK, kind) ? TEMPLATE_BLOCK[kind] : TEMPLATE_BLOCK.general
}

/** 校验 prompt 对某工单类型缺了哪些必带句 → [{id,label}]（空数组 = 通过）。 */
export function missingTemplateSentences(prompt, kind) {
  const s = typeof prompt === 'string' ? prompt : ''
  const reqs = Object.prototype.hasOwnProperty.call(TEMPLATE_REQUIREMENTS, kind)
    ? TEMPLATE_REQUIREMENTS[kind]
    : TEMPLATE_REQUIREMENTS.general
  const missing = []
  for (const r of reqs) {
    if (!r.re.test(s)) missing.push({ id: r.id, label: r.label })
  }
  return missing
}

/** 派单模板闸的拒绝原因：缺哪几条 + 该类型整块补句（一步可达）。opts.tool='send_message' 时按续单措辞指引补进 message。 */
export function dispatchTemplateDenyReason(kind, missing, opts = {}) {
  const k = Object.prototype.hasOwnProperty.call(ORDER_KIND_LABEL, kind) ? kind : 'general'
  const list = Array.isArray(missing) ? missing : []
  const labels = list.map((m) => (m && m.label ? m.label : String(m?.id ?? ''))).join('、')
  const isMessage = opts?.tool === 'send_message'
  const where = isMessage ? 'message' : 'prompt'
  return [
    `${DISPATCH_TEMPLATE_DENY_CODE}：本单按「${ORDER_KIND_LABEL[k]}」工单校验，${where} 缺 ${list.length} 条必带句：${labels}。`,
    isMessage
      ? '修法（一步可达）：这是 send_message 续单，与首派同受工单模板闸校验——把下面整块原样补进 message（放在续单正文开头或末尾即可，硬句一条不删）后重发同一个 send_message 调用；整块已按本单类型选好，照抄即可通过。'
      : '修法（一步可达）：把下面整块原样补进 prompt（放在验收判据/写域边界旁即可，硬句一条不删）后重发同一个 subagent 调用；整块已按本单类型选好，照抄即可通过。',
    '',
    dispatchTemplateBlock(k),
  ].join('\n')
}

/* —— 工单类型判定 —— */
const EXPLICIT_TYPE_RE = /工单类型\s*[:：]\s*(调查类?|调研类?|测试类?|实现类?|通用类?|其他类?)/
const ACCEPT_DESC_RE = /^accept\b/i
const READONLY_DESC_RE = /^(?:memo-read|readonly|read-only)\b/i
const ACCEPT_PROMPT_RE = /^(?:验收席|验收\s*[:：]|只读验收)/
const READONLY_PROMPT_RE = /^只读小席/
const TITLE_IMPL_RE = /(?:^|[\s—–\-－:：、，,])实现(?:类|修复)?\s*[:：]|实现修复|实现类|实现该需求|去实现|实现这个/
const TITLE_TEST_RE = /测试|复现|重写|\btest\b|\bvitest\b|\bjest\b|\bspec\b/i
const TITLE_INVESTIGATION_RE = /调查|调研|设计备忘|investigation|\bresearch\b|分析报告|评估报告|评审备忘/i
const BODY_IMPL_RE = /实现类|(?:—|–|－|\s-\s)\s*实现\s*[:：]|允许[^\n。]{0,24}packages\/\*\/src|允许修改[^\n。]{0,30}(?:src|实现|生产码|生产代码)/
const BODY_TEST_RE = /失败测试|测试文件|重写测试|新增[^\n。]{0,12}测试|测试\/行为类|先加[^\n。]{0,12}测试/
const BODY_INVESTIGATION_RE = /设计备忘|调研|调查报告|只读调查|investigation\s*\+\s*design/i

/**
 * 判定一条 reqmanager → subagent 工单的类型。
 * @param {{prompt?: unknown, description?: unknown, name?: unknown}} args
 * @returns {{kind: 'exempt'|'invalid'|'investigation'|'test'|'implementation'|'general', why: string}}
 */
export function classifyWorkOrder(args = {}) {
  const text = typeof args?.prompt === 'string' ? args.prompt : ''
  const desc = String(args?.description ?? '').trim()
  const nm = String(args?.name ?? '').trim()
  if (ACCEPT_DESC_RE.test(desc) || ACCEPT_DESC_RE.test(nm) || ACCEPT_PROMPT_RE.test(text.trimStart())) {
    return { kind: 'exempt', why: 'accept-seat' }
  }
  if (READONLY_DESC_RE.test(desc) || READONLY_DESC_RE.test(nm) || READONLY_PROMPT_RE.test(text.trimStart())) {
    return { kind: 'exempt', why: 'readonly-seat' }
  }
  if (!text.trim()) return { kind: 'invalid', why: 'empty-prompt' }

  const explicit = EXPLICIT_TYPE_RE.exec(text)
  if (explicit) {
    const w = explicit[1]
    if (/^调查|^调研/.test(w)) return { kind: 'investigation', why: 'explicit-marker' }
    if (/^测试/.test(w)) return { kind: 'test', why: 'explicit-marker' }
    if (/^实现/.test(w)) return { kind: 'implementation', why: 'explicit-marker' }
    return { kind: 'general', why: 'explicit-marker' }
  }

  const title = (text.split(/\r?\n/).find((l) => l.trim()) ?? '').trim()
  if (TITLE_IMPL_RE.test(title)) return { kind: 'implementation', why: 'title-impl' }
  if (TITLE_TEST_RE.test(title)) return { kind: 'test', why: 'title-test' }
  if (TITLE_INVESTIGATION_RE.test(title)) return { kind: 'investigation', why: 'title-investigation' }

  if (BODY_IMPL_RE.test(text)) return { kind: 'implementation', why: 'body-impl' }
  if (BODY_TEST_RE.test(text)) return { kind: 'test', why: 'body-test' }
  if (BODY_INVESTIGATION_RE.test(text)) return { kind: 'investigation', why: 'body-investigation' }
  return { kind: 'general', why: 'default' }
}

const CONT_ACCEPT_TARGET_RE = /^(?:accept\b|(?:xx\/)?tester$)/i
const CONT_ACCEPT_BASE_RE = /^(?:accept\b|tester$)/i
const CONT_READONLY_BASE_RE = /^(?:memo-read|readonly|read-only)\b/i

/** send_message 收件人（宿主参数名 agent；兼容 to/name/recipient）。 */
export function continuationTargetOf(args = {}) {
  const a = toolArgsOf(args)
  return String(a.agent ?? a.to ?? a.name ?? a.recipient ?? '').trim()
}

/**
 * 判定一条 reqmanager → send_message 续单的类型（与首派同一套模板规则）。
 * 收件人是验收席（accept-* / xx/tester）或只读小席（memo-read-* 等）→ exempt；
 * 其余按 message 文本走 classifyWorkOrder（显式「工单类型：」优先，否则首行标题/全文关键词分型）。
 * 边界：这是关键词分类——续单若不含任何类型关键词会归 general（只索 D-2 + E-4）；要精确类型就在 message 里写「工单类型：…」行。
 */
export function classifyContinuation(args = {}) {
  const a = toolArgsOf(args)
  const target = continuationTargetOf(a)
  const base = target.split(/[\\/]/).pop() ?? ''
  if (CONT_ACCEPT_TARGET_RE.test(target) || CONT_ACCEPT_BASE_RE.test(base)) return { kind: 'exempt', why: 'accept-seat' }
  if (CONT_READONLY_BASE_RE.test(target) || CONT_READONLY_BASE_RE.test(base)) return { kind: 'exempt', why: 'readonly-seat' }
  return classifyWorkOrder({ prompt: a.message, description: target, name: target })
}

/* —— 台账写闸辅助 —— */
const LEDGER_WRITE_TOOL_NAMES = Object.freeze(new Set(['write', 'edit', 'apply_patch']))
const LEDGER_BASENAME = 'req.jsonl'

/** 工具参数对象化（宿主给对象；单测/旧形态可能是 JSON 串）。 */
export function toolArgsOf(args) {
  if (args && typeof args === 'object') return args
  if (typeof args === 'string' && args.trim()) {
    try {
      const parsed = JSON.parse(args)
      return parsed && typeof parsed === 'object' ? parsed : {}
    } catch {
      return {}
    }
  }
  return {}
}

/** 该调用是否写 REQ.jsonl（basename 大小写不敏感；认 / 与 \ 分隔）。 */
export function isLedgerWriteCall(toolName, args) {
  if (!LEDGER_WRITE_TOOL_NAMES.has(String(toolName ?? ''))) return false
  const a = toolArgsOf(args)
  const fp = a.file_path ?? a.path ?? a.filePath
  if (typeof fp !== 'string' || !fp.trim()) return false
  const base = fp.trim().split(/[\\/]/).pop() ?? ''
  return base.toLowerCase() === LEDGER_BASENAME
}

/** 写闸拒绝原因：含「每批新输入一次整写」提示与下一步可执行动作。 */
export function ledgerWriteOnceDenyReason() {
  return [
    `${LEDGER_WRITE_DENY_CODE}：本批新输入已整写过一次 REQ.jsonl，同一批输入内第 2 次写被拒。`,
    '台账按批整写（每批新输入一次整写，写在回合末）：把这一批已到的变更（新卡入账、已到判决、改口）攒齐，合并成同一份 REQ.jsonl 一次写完；不等未到的回报凑写盘。新的用户消息、业务线结算或验收席结算到达后写额度自动恢复；输出缓冲打回、时间等通知类注入不算新输入批次，不恢复额度。同一批内额度已用后又到判决：先攒到下一批新输入到达再写；最终回复明示「判决已得待落账」，不把未落账的判决说成已入账。',
  ].join('\n')
}

/* —— 指令型 open 出口拒（directive-open-denied）：首次写 REQ.jsonl 的内容预检 —— */
/** 用户原话明确保留决定权（wait for my go / 先别动 / do not implement yet 等）：仅按该行 user_quote 判。 */
export const RETENTION_QUOTE_RE =
  /wait\s+for\s+(?:my|the)\s+(?:go|approval|confirmation|signal|go[- ]ahead|word)|wait\s+until\s+i\s+say|do\s+not\s+implement|don['’]t\s+implement|do\s+not\s+start|don['’]t\s+start\b|hold\s+off|先别动|先不要动|先别开工|先不要开工|先别改|先别实现|先别写|先不实现|暂不实现|暂不开工|等我(?:确认|通知|发话|说)|未经我(?:确认|同意|允许)|等我的(?:信号|通知|确认)/i

/** 待确认开工类出口措辞（next_action/文本）；中英文常见写法。 */
export const PENDING_CONFIRMATION_RE =
  /待(?:用户|你)?(?:确认|决定)(?:是否)?开工|待用户确认|待你确认|待用户决定开工|wait(?:ing)?\s+for\s+(?:the\s+)?user\s+to\s+(?:confirm|approve|decide)|await(?:ing)?\s+user\s+(?:confirmation|approval)|pending\s+user\s+(?:confirmation|approval)|user\s+(?:confirmation|approval)\s+(?:needed|required)/i

const DIRECTIVE_PENDING_SKIP_FIELDS = new Set(['id', 'user_quote', 'criterion_owner', 'status', 'verdict_by', 'evidence', 'judged_at'])

function tryParseJsonObject(text) {
  if (typeof text !== 'string') return null
  const t = text.trim()
  if (!t.startsWith('{')) return null
  try {
    const o = JSON.parse(t)
    return o && typeof o === 'object' && !Array.isArray(o) ? o : null
  } catch {
    return null
  }
}

/**
 * 从一次写 REQ.jsonl 的调用参数里解析候选台账行（只读预检，不改文件）。
 * write：读 content（整份 JSON 或多行 JSONL）；edit：读 new_string；apply_patch：读补丁新增行（+ 开头）。
 * 边界：reqmanager 工具面只有 write，edit/apply_patch 为防御性覆盖；解析不出完整 JSON 对象的片段不判（交宿主/校验脚本）。
 */
export function ledgerRowsFromWriteCall(toolName, args) {
  const a = toolArgsOf(args)
  const tool = String(toolName ?? '')
  if (tool !== 'write' && tool !== 'edit' && tool !== 'apply_patch') return []
  let lines = []
  if (tool === 'write' || tool === 'edit') {
    const text = tool === 'write'
      ? (typeof a.content === 'string' ? a.content : (typeof a.text === 'string' ? a.text : ''))
      : (typeof a.new_string === 'string' ? a.new_string : (typeof a.text === 'string' ? a.text : ''))
    if (!text.trim()) return []
    const whole = tryParseJsonObject(text)
    if (whole) return [whole]
    lines = text.split(/\r?\n/)
  } else {
    const raw = [a.patch, a.input, a.diff].filter((x) => typeof x === 'string').join('\n')
    if (!raw.trim()) return []
    lines = raw.split(/\r?\n/).filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1))
  }
  const rows = []
  for (const line of lines) {
    const o = tryParseJsonObject(line)
    if (o) rows.push(o)
  }
  return rows
}

/**
 * 单行判定：status=open 且 criterion_owner=user，next_action 或文本含待确认开工类措辞，
 * 且该行 user_quote 未明确保留决定权（wait for my go / 先别动 / do not implement 等）→ {id, fields}；否则 null。
 * 边界：user_quote 只按该行自带的原话字符串判（闸看不到对话史）；保留决定权的措辞须逐字写进该行 user_quote。
 */
export function directivePendingHit(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null
  const status = typeof row.status === 'string' ? row.status.trim() : ''
  const owner = typeof row.criterion_owner === 'string' ? row.criterion_owner.trim() : ''
  if (status !== 'open' || owner !== 'user') return null
  const keys = Object.keys(row)
  const ordered = ['next_action', ...keys.filter((k) => k !== 'next_action')]
  const fields = []
  for (const k of ordered) {
    if (DIRECTIVE_PENDING_SKIP_FIELDS.has(k)) continue
    const v = row[k]
    if (typeof v === 'string' && PENDING_CONFIRMATION_RE.test(v)) fields.push(k)
  }
  if (fields.length === 0) return null
  const quote = typeof row.user_quote === 'string' ? row.user_quote : ''
  if (RETENTION_QUOTE_RE.test(quote)) return null
  return { id: typeof row.id === 'string' && row.id.trim() ? row.id : '(无 id)', fields }
}

/** 一次写调用里命中「open+user+待确认开工」的行 → [{id, fields}]。 */
export function directiveOpenHits(toolName, args) {
  const hits = []
  for (const row of ledgerRowsFromWriteCall(toolName, args)) {
    const h = directivePendingHit(row)
    if (h) hits.push(h)
  }
  return hits
}

/** 指令型 open 出口拒原因：列出命中条目 + 开工令提示 + 一步可达修法。 */
export function directiveOpenDenyReason(hits) {
  const list = (Array.isArray(hits) ? hits : [])
    .map((h) => `${h?.id ?? '(无 id)'}（${Array.isArray(h?.fields) ? h.fields.join('、') : ''}）`)
    .join('；')
  return [
    `${DIRECTIVE_OPEN_DENY_CODE}：台账写被拒——${list} 是 status=open 且 criterion_owner=user 的条目，却在 next_action/文本里写「待确认开工 / 待用户确认 / 待用户决定开工」。`,
    '用户已给做法取舍＝开工令，当轮或下一轮必须派实现单：入账后派实现单（subagent 传「工单类型：实现类」并带实现类整块；同一交付相续单用 send_message 也带实现类整块），写域由经理自定 packages/*/src/**（不得请用户点名写域）；派单后把这些条目的 next_action 改写为「已派 biz-req-xxx 实现单」。',
    '只有用户原话明确保留决定权（如 wait for my go / 先别动 / do not implement yet 并且仍有效）才可用待确认出口——此时 user_quote 逐字保留该原话。',
    '修法（一步可达）：先派实现单或改写 next_action，再把修正后的完整 REQ.jsonl 重发同一次写；本次拒绝未占用本回合的写次数。',
  ].join('\n')
}

/** 会话角色双键判定（header.agentPreset 或首条工单/用户消息角色信号）→ 'reqmanager' | 'product-manager' | null */
export function gateRoleOfSession(session, opts = {}) {
  const reqPreset = typeof opts.reqPreset === 'string' && opts.reqPreset ? opts.reqPreset : REQMANAGER_PRESET
  const preset = session?.header?.agentPreset
  if (preset === reqPreset) return 'reqmanager'
  if (preset === PRODUCT_MANAGER_PRESET || preset === 'xx/dispatcher') return 'product-manager'
  try {
    const role = subagentRoleOfSignals(collectSubagentSignals({ agent: { session } }))
    return role === 'reqmanager' || role === 'product-manager' ? role : null
  } catch {
    return null
  }
}

/** 这条派发调用是不是「客户经理路由给产品经理」（路由不是工单，豁免工单模板与 acceptance 校验）。
 * 目标判定只认显式 PM 名（xx/product-manager / pm-* 席名）；xx/dispatcher 是产品经理的兼容别名但客户经理
 * 本版起不再直接派它（旧式 biz-* 工单经 dispatcher 仍按工单模板校验，不豁免）。 */
export function isProductManagerRoute(name, args = {}) {
  const target = name === 'subagent' ? String(args?.agent_preset ?? args?.agentPreset ?? '') : String(args?.agent ?? args?.to ?? args?.name ?? args?.recipient ?? '')
  if (/product[-_ ]?manager/i.test(target)) return true
  if (/^pm-/.test(target)) return true
  const text = name === 'subagent' ? args?.prompt : args?.message
  return typeof text === 'string' && /^\s*(?:#+\s*)?(?:角色|role)\s*[:：]\s*(?:xx\/)?(?:产品经理|product[-_ ]?manager)/i.test(text)
}

/**
 * 读工单/续单文本里的 acceptance 验收字段。
 * @returns {{present: boolean, ok: boolean, code: string|null, raw: string|null}}
 */
export function acceptanceVerdict(text) {
  const m = ACCEPTANCE_FIELD_RE.exec(String(text ?? ''))
  if (!m) return { present: false, ok: false, code: null, raw: null }
  const raw = m[1].trim()
  if (/^required$/i.test(raw)) return { present: true, ok: true, code: 'required', raw }
  const code = String(m[2] ?? '').trim()
  return { present: true, ok: ACCEPTANCE_WAIVER_CODES.includes(code), code, raw }
}

/** acceptance 字段拒绝原因（缺行 / 理由码不合法 + 一步可达补句） */
export function acceptanceDenyReason(verdict) {
  const fix = `在工单 prompt（续单为 message）里补一行：\`acceptance: required\` 或 \`acceptance: waived(<理由码>)\`（理由码只用：${ACCEPTANCE_WAIVER_CODES.join(' | ')}；按题面可观测信号取：题面写明 static self-review → static-self-review；题面点名目标文件 ≤2 → target-files-le-2；工作区无可运行测试/构建命令 → no-runnable-entry；都不是 → required）。`
  if (!verdict?.present) return `${ACCEPTANCE_DENY_CODE}：缺 acceptance 验收字段。${fix}`
  return `${ACCEPTANCE_DENY_CODE}：acceptance 理由码 \`${verdict.code}\` 不合法。${fix}`
}

/**
 * 接线：tools/pre-execute 硬闸 + session/event（turn/start 重置写计数）。
 * @param {object} ctx cordis ctx（需有 on 方法；缺则只登记不接线）
 * @param {{gate?: () => boolean, ledgerFile?: string | null, warn?: (m: string) => void, presetId?: string}} [opts]
 * @returns {{name: string, dispose: () => void}}
 */
export function wireReqmanagerToolGate(ctx, opts = {}) {
  const gate = typeof opts.gate === 'function' ? opts.gate : () => true
  const presetId = typeof opts.presetId === 'string' && opts.presetId ? opts.presetId : REQMANAGER_PRESET
  const ledgerFile = typeof opts.ledgerFile === 'string' && opts.ledgerFile ? opts.ledgerFile : null
  const warn = typeof opts.warn === 'function' ? opts.warn : () => {}
  const turns = new Map() // sessionKey → { turn: number|null, wrote: boolean }

  const sessionKeyOf = (session, fallback) => String(session?.id ?? session?.header?.id ?? fallback ?? '?')
  const ledger = (rec) => {
    if (!ledgerFile) return
    try {
      fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
      fs.appendFileSync(
        ledgerFile,
        `${JSON.stringify({ ts: new Date().toISOString(), kind: REQMANAGER_GATE_LEDGER_KIND, ...rec })}\n`,
        'utf8',
      )
    } catch {
      /* 证据台账写失败不影响闸判定 */
    }
  }

  const onSessionEvent = (session, event) => {
    try {
      const type = String(event?.type ?? '')
      if (type === 'turn/start') {
        const turn = event?.data?.turn
        turns.set(sessionKeyOf(session), { turn: typeof turn === 'number' ? turn : null, wrote: false })
        return
      }
      // 新的用户/子席输入到达（user/message 且 source.kind ∈ user/subagent-settled/agent-message）
      // 即开新一批，重置写额度；buffer 打回 steer、time-context 等通知类注入不在白名单，不重置。
      if (resetsLedgerQuota(event)) {
        const sid = sessionKeyOf(session)
        const st = turns.get(sid)
        if (st) st.wrote = false
        else turns.set(sid, { turn: null, wrote: false })
      }
    } catch {
      /* 计数复位失败不阻塞事件分发 */
    }
  }

  const onPreExecute = async (exec, next) => {
    if (!gate()) return next()
    let denial = null
    try {
      const agent = exec?.agent
      const session = agent?.session
      // 双键角色：header.agentPreset 命中（reqmanager / product-manager / 别名 dispatcher），或首条工单角色信号
      const role = gateRoleOfSession(session, { reqPreset: presetId })
      const sid = sessionKeyOf(session, agent?.id)
      const name = String(exec?.name ?? '')
      const args = toolArgsOf(exec?.arguments)
      const isDispatch = (name === 'subagent' && typeof args.prompt === 'string') || (name === 'send_message' && typeof args.message === 'string')
      /** 工单模板句校验 +（产品经理席）acceptance 字段校验；返回 deny 对象或 null。 */
      const checkDispatchText = (requireAcceptance) => {
        const isCont = name === 'send_message'
        const text = isCont ? args.message : args.prompt
        const cls = isCont
          ? classifyContinuation({ message: args.message, agent: args.agent, to: args.to, name: args.name, recipient: args.recipient })
          : classifyWorkOrder({ prompt: args.prompt, description: args.description, name: args.name })
        const target = isCont ? continuationTargetOf(args) : null
        if (cls.kind === 'exempt' || cls.kind === 'invalid') {
          ledger({ verdict: 'skip', gate: 'dispatch-template', sessionId: sid, tool: name, ...(isCont ? { target } : {}), orderKind: cls.kind, why: cls.why })
          return null
        }
        const missing = missingTemplateSentences(text, cls.kind)
        if (missing.length > 0) {
          ledger({
            verdict: 'deny',
            gate: 'dispatch-template',
            code: DISPATCH_TEMPLATE_DENY_CODE,
            sessionId: sid,
            tool: name,
            ...(isCont ? { target } : {}),
            orderKind: cls.kind,
            why: cls.why,
            missing: missing.map((m) => m.id),
          })
          return { kind: 'deny', reason: dispatchTemplateDenyReason(cls.kind, missing, { tool: name }) }
        }
        if (requireAcceptance) {
          const acc = acceptanceVerdict(text)
          if (!acc.ok) {
            ledger({ verdict: 'deny', gate: 'dispatch-acceptance', code: ACCEPTANCE_DENY_CODE, sessionId: sid, tool: name, ...(isCont ? { target } : {}), orderKind: cls.kind, acceptance: acc.raw, why: acc.present ? 'invalid-waiver-code' : 'missing' })
            return { kind: 'deny', reason: acceptanceDenyReason(acc) }
          }
        }
        ledger({ verdict: 'allow', gate: 'dispatch-template', sessionId: sid, tool: name, ...(isCont ? { target } : {}), orderKind: cls.kind, why: cls.why, ...(requireAcceptance ? { acceptance: acceptanceVerdict(text).code } : {}) })
        return null
      }

      if (role === 'reqmanager') {
        if (isLedgerWriteCall(name, args)) {
          let st = turns.get(sid)
          if (!st) {
            st = { turn: null, wrote: false }
            turns.set(sid, st)
          }
          if (st.wrote) {
            ledger({ verdict: 'deny', gate: 'ledger-write', code: LEDGER_WRITE_DENY_CODE, sessionId: sid, tool: name, target: 'REQ.jsonl', turn: st.turn })
            denial = { kind: 'deny', reason: ledgerWriteOnceDenyReason() }
          } else {
            const hits = directiveOpenHits(name, args)
            if (hits.length > 0) {
              ledger({ verdict: 'deny', gate: 'ledger-write', code: DIRECTIVE_OPEN_DENY_CODE, sessionId: sid, tool: name, target: 'REQ.jsonl', turn: st.turn, ids: hits.map((h) => h.id) })
              denial = { kind: 'deny', reason: directiveOpenDenyReason(hits) }
            } else {
              st.wrote = true
              ledger({ verdict: 'allow-first-write', gate: 'ledger-write', sessionId: sid, tool: name, target: 'REQ.jsonl', turn: st.turn })
            }
          }
        } else if (isDispatch) {
          // 客户经理→产品经理的路由调用豁免工单模板；其余派发调用保留校验（兼容，preset 形态下 dispatchTargets 已先拒非 PM 目标）
          if (isProductManagerRoute(name, args)) ledger({ verdict: 'allow', gate: 'route-to-pm', sessionId: sid, tool: name })
          else denial = checkDispatchText(false)
        }
      } else if (role === 'product-manager') {
        // 产品经理席：工单模板闸 + acceptance 验收字段闸（规划/派工侧）
        if (isDispatch) denial = checkDispatchText(true)
      }
    } catch (e) {
      warn(`xx-style/reqmanager-gate: ${e?.message ?? e}`)
      denial = null
    }
    if (denial) return denial
    return next()
  }

  const offs = []
  const on = (ev, fn) => {
    try {
      if (typeof ctx?.on !== 'function') return
      const off = ctx.on(ev, fn)
      if (typeof off === 'function') offs.push(off)
    } catch (e) {
      warn(`xx-style/reqmanager-gate: 监听 ${ev} 失败: ${e?.message ?? e}`)
    }
  }
  on('session/event', onSessionEvent)
  on('tools/pre-execute', onPreExecute)

  return {
    name: REQMANAGER_GATE_NAME,
    dispose: () => {
      for (const off of offs.splice(0)) {
        try {
          off?.()
        } catch {
          /* 幂等 */
        }
      }
      turns.clear()
    },
  }
}
