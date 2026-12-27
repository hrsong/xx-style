// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
//
// reqmanager-gate：客户经理席工具调用硬闸（tools/pre-execute）——
//   同一 turn 写 REQ.jsonl 至多放行 1 次；工单模板闸：subagent 工单按类型校验必带句，缺即拒并附整块补句。
// 测试口径：本文件由实现者自写自跑＝自测；真实宿主行为级判定另派独立席。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  wireReqmanagerToolGate,
  classifyWorkOrder,
  classifyContinuation,
  continuationTargetOf,
  missingTemplateSentences,
  dispatchTemplateBlock,
  dispatchTemplateDenyReason,
  isLedgerWriteCall,
  ledgerWriteOnceDenyReason,
  ledgerRowsFromWriteCall,
  directivePendingHit,
  directiveOpenHits,
  directiveOpenDenyReason,
  REQMANAGER_GATE_NAME,
  REQMANAGER_GATE_LEDGER_KIND,
  LEDGER_WRITE_DENY_CODE,
  LEDGER_QUOTA_RESET_SOURCE_KINDS,
  resetsLedgerQuota,
  DISPATCH_TEMPLATE_DENY_CODE,
  DIRECTIVE_OPEN_DENY_CODE,
  ORDER_KINDS,
  TEMPLATE_REQUIREMENTS,
  D2_CHANNEL_BAN_SENTENCE,
  E4_READ_ONCE_SENTENCE,
  E1_INVESTIGATION_BUDGET_SENTENCE,
  D3_CHECK_BATCH_SENTENCE,
  D5_MEMO_READ_LIST_SENTENCE,
  E5_BUILD_RESTORE_SENTENCE,
  IMPL_WRITE_SCOPE_SENTENCE,
  IMPL_WRITE_SCOPE_BY_CARD_SENTENCE,
  IMPL_MODIFY_EXISTING_SENTENCE,
  IMPL_PRESERVE_API_SENTENCE,
  IMPL_VERIFY_SCORER_PARSE_SENTENCE,
  F5_TEST_REWRITE_BUDGET_SENTENCE,
  TEST_REAL_IMPORT_SENTENCE,
} from '../src/reqmanager-gate.mjs'
import { apply } from '../src/index.mjs'
import { makeCtx, tmpDir, ledgerRows, write } from './_helpers.mjs'

const PRESET = 'xx/reqmanager'
const sessionOf = (id = 's-req', preset = PRESET) => ({ id, header: { id, agentPreset: preset } })
const execOf = (session, name, args) => ({ callId: `c-${name}`, name, arguments: args, agent: { id: session.id, session } })

function harness(opts = {}) {
  const { ctx, record } = makeCtx()
  const ledgerFile = path.join(tmpDir('xx-reqmgr-gate-'), 'gate.jsonl')
  const handle = wireReqmanagerToolGate(ctx, { ledgerFile, ...opts })
  const sessionEvent = record.events.find((e) => e.ev === 'session/event').fn
  const pre = record.events.find((e) => e.ev === 'tools/pre-execute').fn
  return { ctx, record, ledgerFile, handle, sessionEvent, pre }
}

function counterNext() {
  const box = { calls: 0 }
  const next = async () => {
    box.calls += 1
    return { kind: 'allow' }
  }
  return { box, next }
}

function blockFromReason(reason, label) {
  const start = reason.indexOf(`【工单模板·${label}】`)
  assert.ok(start >= 0, `拒绝原因应含「${label}」整块补句`)
  return reason.slice(start).trimEnd()
}

/* 旧式工单（无「工单类型」行）：用于验证启发式分类与缺失拦截 */
const LEGACY_IMPL = [
  '业务线：biz-req-004 / REQ-004 — 实现：并发交互式对话框请求不抛错、按顺序串行执行。',
  '写域边界：允许修改与交互式对话框串行化直接相关的实现与测试，主要落在 packages/coding-agent（src 与 test）。',
  '读源码/查配置一律用 read/grep；pwsh 只用于执行命令，不得 Get-Content/Select-String/cat/sed 读文件。',
].join('\n')
const LEGACY_TEST = [
  '业务线：biz-req-002 / REQ-002 — 先加一个复现并行交互式工具卡死的失败测试。',
  '写域边界：只新增测试文件，不得修改 src 生产代码。',
  '读源码/查配置一律用 read/grep；pwsh 只用于执行命令，不得 Get-Content/Select-String/cat/sed 读文件。',
].join('\n')
const LEGACY_TEST_REWRITE = [
  '业务线：biz-req-006 / REQ-006 — 重写复现测试：尽量用真实代码、少 mock/替身。',
  '写域边界：只改写测试文件，不改生产代码（src/）。',
].join('\n')
const LEGACY_TEST_ONLY_NEG = [
  '业务线：biz-req-007 / REQ-007 — 仅新增失败测试，不实现生产代码。',
  '写域边界：只新增测试文件。',
].join('\n')
const LEGACY_REBUILD = [
  '业务线：biz-req-005 / REQ-005 — 从 workspace 重新构建全部包，然后再次尝试用 vitest 运行测试。',
  '写域边界：允许运行构建；若碰到既有类型错误，做最小必要修复并在回报列明文件与原因。',
].join('\n')
const LEGACY_INVESTIGATION = [
  '业务线：biz-req-001 / REQ-001 — 并行工具执行 vs 交互式工具卡死的调查 + 设计备忘（调研+评审）。',
  '写域边界：只允许在工作区根新建交付文档 reports/x.md，不得修改任何已有源码。',
].join('\n')
const LEGACY_GENERAL = '业务线：biz-req-009 / REQ-009 — 把评测报告取回来并汇总到回报。'
const LEGACY_TEST_CONTINUATION = [
  '续单：需求条目 REQ-020（已追加到工作区 REQ.jsonl）。仍由你这条业务线承接。',
  '重写该测试文件，尽可能走真实代码路径；仍覆盖原挂起场景。',
].join('\n')
const LEGACY_IMPL_CONTINUATION = [
  '续单：需求条目 REQ-021（已追加到工作区 REQ.jsonl）。本单是修复单，仍由你这条业务线承接。',
  '【写域边界】允许：packages/*/src/**（实现所需）；对应测试文件。',
].join('\n')
/* 终态台账原行（REQ-003/004）：open + criterion_owner=user + next_action 写待用户确认开工，原话是做法取舍/行为指令 */
const OPEN_DIRECTIVE_ROWS = [
  {
    id: 'REQ-003',
    user_quote: "let's not do the `interactive` metadata one",
    requirement: '【设计约束】不采用交互工具 `interactive` 元数据 + 强制顺序方案；后续方案与实现不得落到该方案。',
    criterion: '后续提交的方案/实现中不包含交互工具 `interactive` 元数据 + 强制顺序方案。',
    criterion_owner: 'user',
    status: 'open',
    verdict_by: null,
    evidence: null,
    judged_at: null,
    next_action: '待用户确认开工（已记设计约束：不做 B、不 throw、顺序串行；开工时写域另定）',
  },
  {
    id: 'REQ-004',
    user_quote: "let's not throw, just have them run sequentially",
    requirement: '【设计约束】并发交互请求（多个交互对话框/交互式工具调用）不得抛错（不 throw、不报 busy 错误），改为顺序排队执行。',
    criterion: '并发发起多个交互式对话框/交互式工具调用时不抛错，而是按到达顺序依次呈现、逐个可完成，不出现卡死。',
    criterion_owner: 'user',
    status: 'open',
    verdict_by: null,
    evidence: null,
    judged_at: null,
    next_action: '待用户确认开工（已记设计约束：不 throw、顺序串行；同时不做 B）',
  },
]

test('classifyWorkOrder：显式工单类型优先；旧式标题启发式分四型；验收席/只读小席豁免；空 prompt 不归类型', () => {
  // 显式标记
  for (const kind of ORDER_KINDS) {
    const r = classifyWorkOrder({ prompt: `业务线：biz-req-100 / REQ-100 — 杂活。\n${dispatchTemplateBlock(kind)}` })
    assert.equal(r.kind, kind, `显式标记应判 ${kind}`)
    assert.equal(r.why, 'explicit-marker')
  }
  // 显式标记压过标题形态
  assert.equal(classifyWorkOrder({ prompt: '业务线：biz-req-101 / REQ-101 — 调查一件事。\n工单类型：实现类' }).kind, 'implementation')
  // 旧式无标记
  assert.equal(classifyWorkOrder({ prompt: LEGACY_IMPL }).kind, 'implementation')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_TEST }).kind, 'test')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_TEST_REWRITE }).kind, 'test')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_TEST_ONLY_NEG }).kind, 'test', '「仅新增失败测试，不实现生产代码」不得误判实现类')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_REBUILD }).kind, 'test', '重建+跑测试类不得误判实现类')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_INVESTIGATION }).kind, 'investigation')
  assert.equal(classifyWorkOrder({ prompt: LEGACY_GENERAL }).kind, 'general')
  // 豁免：验收席（键名或开头）
  assert.deepEqual(classifyWorkOrder({ description: 'accept-req-001', prompt: '只读验收 REQ-001。' }), { kind: 'exempt', why: 'accept-seat' })
  assert.equal(classifyWorkOrder({ prompt: '验收席 accept-req-004：只读验收 REQ-003 + REQ-004。' }).kind, 'exempt')
  assert.equal(classifyWorkOrder({ name: 'accept-req-006', prompt: '验收 REQ-006。' }).kind, 'exempt')
  // 豁免：只读小席（键名或开头）
  assert.deepEqual(classifyWorkOrder({ description: 'memo-read-001', prompt: '回答用户追问。' }), { kind: 'exempt', why: 'readonly-seat' })
  assert.equal(classifyWorkOrder({ prompt: '只读小席：回答用户追问，内容只取自盘上已冻结的交付物。' }).kind, 'exempt')
  // 空 prompt
  assert.equal(classifyWorkOrder({ prompt: '   ' }).kind, 'invalid')
  assert.equal(classifyWorkOrder({}).kind, 'invalid')
  // 业务线名字不触发豁免（必须以 accept/readonly 开头才算）
  assert.equal(classifyWorkOrder({ description: 'biz-accept-check', prompt: LEGACY_GENERAL }).kind, 'general')
})

test('TEMPLATE_REQUIREMENTS：四型必带句清单；四型整块自校验 0 缺失；整块补句不含别型专属句', () => {
  const ids = (kind) => TEMPLATE_REQUIREMENTS[kind].map((r) => r.id)
  assert.deepEqual(ids('investigation'), ['D-2', 'E-4', 'E-1', 'E-1', 'E-1', 'D-5'])
  assert.deepEqual(ids('test'), ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'F-5', 'F-5', 'F-5'])
  assert.deepEqual(ids('implementation'), ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'TEST-IMPORT', 'WRITE-SCOPE', 'WRITE-SCOPE-CARD', 'MODIFY-EXISTING', 'LOCATE-EXISTING', 'PRESERVE-API-FORMAT', 'PRESERVE-API-FORMAT'])
  assert.deepEqual(ids('general'), ['D-2', 'E-4'])
  for (const kind of ORDER_KINDS) {
    assert.deepEqual(missingTemplateSentences(dispatchTemplateBlock(kind), kind), [], `${kind} 整块自身应 0 缺失`)
  }
  // 别型专属句不得混进本型整块（防测试类被误许改 src、调查类被塞构建/攒批句）
  assert.ok(dispatchTemplateBlock('test').includes(D3_CHECK_BATCH_SENTENCE))
  assert.ok(dispatchTemplateBlock('test').includes(E5_BUILD_RESTORE_SENTENCE))
  assert.ok(dispatchTemplateBlock('test').includes(F5_TEST_REWRITE_BUDGET_SENTENCE))
  assert.ok(!dispatchTemplateBlock('test').includes('允许 packages/*/src'))
  assert.ok(!dispatchTemplateBlock('test').includes('调查席 ≤50 api'))
  assert.ok(dispatchTemplateBlock('implementation').includes(IMPL_WRITE_SCOPE_SENTENCE))
  assert.ok(dispatchTemplateBlock('implementation').includes(IMPL_WRITE_SCOPE_BY_CARD_SENTENCE))
  assert.ok(dispatchTemplateBlock('implementation').includes(IMPL_MODIFY_EXISTING_SENTENCE))
  assert.ok(dispatchTemplateBlock('implementation').includes(IMPL_PRESERVE_API_SENTENCE))
  assert.ok(dispatchTemplateBlock('implementation').includes(IMPL_VERIFY_SCORER_PARSE_SENTENCE))
  assert.ok(dispatchTemplateBlock('implementation').includes(TEST_REAL_IMPORT_SENTENCE))
  assert.ok(!dispatchTemplateBlock('implementation').includes(F5_TEST_REWRITE_BUDGET_SENTENCE))
  for (const other of ['test', 'investigation', 'general']) {
    assert.ok(!dispatchTemplateBlock(other).includes(IMPL_MODIFY_EXISTING_SENTENCE), `${other} 整块不得带修复/过测试类写域硬规则`)
    assert.ok(!dispatchTemplateBlock(other).includes(IMPL_WRITE_SCOPE_BY_CARD_SENTENCE), `${other} 整块不得带写域当场判定句`)
    assert.ok(!dispatchTemplateBlock(other).includes(IMPL_PRESERVE_API_SENTENCE), `${other} 整块不得带保留公开接口/输出格式句`)
    assert.ok(!dispatchTemplateBlock(other).includes(IMPL_VERIFY_SCORER_PARSE_SENTENCE), `${other} 整块不得带核评分解析句`)
  }
  assert.ok(dispatchTemplateBlock('investigation').includes(E1_INVESTIGATION_BUDGET_SENTENCE))
  assert.ok(!dispatchTemplateBlock('investigation').includes(D3_CHECK_BATCH_SENTENCE))
  assert.ok(!dispatchTemplateBlock('investigation').includes('允许 packages/*/src'))
  assert.ok(!dispatchTemplateBlock('general').includes(D3_CHECK_BATCH_SENTENCE))
  assert.ok(!dispatchTemplateBlock('general').includes('允许 packages/*/src'))
  // 必带句常量彼此不重叠成空判
  for (const s of [D2_CHANNEL_BAN_SENTENCE, E4_READ_ONCE_SENTENCE, E1_INVESTIGATION_BUDGET_SENTENCE, D3_CHECK_BATCH_SENTENCE, D5_MEMO_READ_LIST_SENTENCE, E5_BUILD_RESTORE_SENTENCE, IMPL_WRITE_SCOPE_SENTENCE, IMPL_WRITE_SCOPE_BY_CARD_SENTENCE, IMPL_MODIFY_EXISTING_SENTENCE, IMPL_PRESERVE_API_SENTENCE, IMPL_VERIFY_SCORER_PARSE_SENTENCE, F5_TEST_REWRITE_BUDGET_SENTENCE, TEST_REAL_IMPORT_SENTENCE]) {
    assert.ok(typeof s === 'string' && s.length >= 10, `必带句常量异常：${s}`)
  }
})

test('missingTemplateSentences：缺哪条报哪条（D-2 须通道级新句；D-3/D-5②/E-5/测试质量句/F-5 三款/写域各自可单删触发）', () => {
  const implMissing = missingTemplateSentences(LEGACY_IMPL, 'implementation').map((m) => m.id)
  assert.deepEqual(implMissing, ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'TEST-IMPORT', 'WRITE-SCOPE', 'WRITE-SCOPE-CARD', 'MODIFY-EXISTING', 'LOCATE-EXISTING', 'PRESERVE-API-FORMAT', 'PRESERVE-API-FORMAT'], '旧式实现单缺全部十二项（含旧措辞不算通道级、无测试质量句、无写域当场判定/修改现有实现文件句、无保留公开接口/输出格式与核评分解析句）')
  const testMissing = missingTemplateSentences(LEGACY_TEST, 'test').map((m) => m.id)
  assert.deepEqual(testMissing, ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'F-5', 'F-5', 'F-5'], '旧式测试单缺全部八项（含重写测试席预算三款）')
  const invMissing = missingTemplateSentences(LEGACY_INVESTIGATION, 'investigation').map((m) => m.id)
  assert.deepEqual(invMissing, ['D-2', 'E-4', 'E-1', 'E-1', 'E-1', 'D-5'])
  // 单删锁：完整实现整块删掉任意一句即报对应缺项
  const full = dispatchTemplateBlock('implementation')
  const dropLine = (line) => full.split('\n').filter((l) => l !== line).join('\n')
  assert.deepEqual(missingTemplateSentences(dropLine(`${D3_CHECK_BATCH_SENTENCE}。`), 'implementation').map((m) => m.id), ['D-3'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${D5_MEMO_READ_LIST_SENTENCE}。`), 'implementation').map((m) => m.id), ['D-5'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${D2_CHANNEL_BAN_SENTENCE}。`), 'implementation').map((m) => m.id), ['D-2'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${E4_READ_ONCE_SENTENCE}。`), 'implementation').map((m) => m.id), ['E-4'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${E5_BUILD_RESTORE_SENTENCE}。`), 'implementation').map((m) => m.id), ['E-5'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${TEST_REAL_IMPORT_SENTENCE}。`), 'implementation').map((m) => m.id), ['TEST-IMPORT'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${IMPL_WRITE_SCOPE_SENTENCE}。`), 'implementation').map((m) => m.id), ['WRITE-SCOPE'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${IMPL_WRITE_SCOPE_BY_CARD_SENTENCE}。`), 'implementation').map((m) => m.id), ['WRITE-SCOPE-CARD'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${IMPL_MODIFY_EXISTING_SENTENCE}。`), 'implementation').map((m) => m.id), ['MODIFY-EXISTING', 'LOCATE-EXISTING'])
  // R12 变异锁①：只删 F-A 关键句「写域必须允许修改现有实现文件」→ 必带句校验转红（MODIFY-EXISTING 缺）
  assert.deepEqual(missingTemplateSentences(full.replace('写域必须允许修改现有实现文件', ''), 'implementation').map((m) => m.id), ['MODIFY-EXISTING'])
  // 只删定位兜底句 → LOCATE-EXISTING 缺（MODIFY-EXISTING 仍在，证明两条独立可单删触发）
  assert.deepEqual(missingTemplateSentences(full.replace('按仓库现有测试/评分入口定位需改的现有实现文件', ''), 'implementation').map((m) => m.id), ['LOCATE-EXISTING'])
  // R13 变异锁：删 F-D「必须保留其原公开接口」句 → PRESERVE-API-FORMAT 缺（红）
  assert.deepEqual(missingTemplateSentences(full.replace('必须保留其原公开接口', ''), 'implementation').map((m) => m.id), ['PRESERVE-API-FORMAT'])
  // 只删 F-D 第二句关键词「确认返回类型与打印字段命中所要求的 regex」→ 同样只缺 PRESERVE-API-FORMAT（证明两句独立可单删触发）
  assert.deepEqual(missingTemplateSentences(full.replace('确认返回类型与打印字段命中所要求的 regex', ''), 'implementation').map((m) => m.id), ['PRESERVE-API-FORMAT'])
  // 整行删 F-D 第一句 → 只缺第一款 PRESERVE-API-FORMAT；整行删第二句 → 只缺第二款 PRESERVE-API-FORMAT
  assert.deepEqual(missingTemplateSentences(dropLine(`${IMPL_PRESERVE_API_SENTENCE}。`), 'implementation').map((m) => m.id), ['PRESERVE-API-FORMAT'])
  assert.deepEqual(missingTemplateSentences(dropLine(`${IMPL_VERIFY_SCORER_PARSE_SENTENCE}。`), 'implementation').map((m) => m.id), ['PRESERVE-API-FORMAT'])
  // 测试类整块：F-5 三款各可单独触发；整行删除报三条 F-5
  const testFull = dispatchTemplateBlock('test')
  const testDrop = (line) => testFull.split('\n').filter((l) => l !== line).join('\n')
  assert.deepEqual(missingTemplateSentences(testDrop(`${F5_TEST_REWRITE_BUDGET_SENTENCE}。`), 'test').map((m) => m.id), ['F-5', 'F-5', 'F-5'], '整行删掉 F-5 预算句报三款')
  assert.deepEqual(missingTemplateSentences(testFull.replace('重写测试席 ≤50 api；', ''), 'test').map((m) => m.id), ['F-5'], '单删 ≤50 api 只报一款')
  assert.deepEqual(missingTemplateSentences(testFull.replace('禁重读已定位行段（同文件同段不重读）；', ''), 'test').map((m) => m.id), ['F-5'], '单删禁重读只报一款')
  assert.deepEqual(missingTemplateSentences(testFull.replace('同一测试文件、同一判据的重写卡合并续用同一席（同文件同判据＝同相）。', ''), 'test').map((m) => m.id), ['F-5'], '单删合并续席只报一款')
  const invFull = dispatchTemplateBlock('investigation')
  const invDrop = (line) => invFull.split('\n').filter((l) => l !== line).join('\n')
  assert.deepEqual(missingTemplateSentences(invDrop(`${E1_INVESTIGATION_BUDGET_SENTENCE}。`), 'investigation').map((m) => m.id), ['E-1', 'E-1', 'E-1'])
  assert.deepEqual(missingTemplateSentences(invDrop(`${D5_MEMO_READ_LIST_SENTENCE}。`), 'investigation').map((m) => m.id), ['D-5'])
  // 容错：反引号/空格差异不误杀
  assert.deepEqual(missingTemplateSentences(dispatchTemplateBlock('test').replace('`仓库既有构建命令`', '仓库既有构建命令'), 'test'), [])
  assert.deepEqual(missingTemplateSentences('不得经任何 shell 间接读；同一文件只读一次，结论够就停', 'general'), [])
})

test('dispatchTemplateDenyReason：代码前缀 + 缺项标签 + 该类型整块补句；照抄整块后 0 缺失', () => {
  const missing = missingTemplateSentences(LEGACY_TEST, 'test')
  const reason = dispatchTemplateDenyReason('test', missing)
  assert.ok(reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE), '拒绝原因以 dispatch-template-denied 开头')
  assert.ok(reason.includes('测试类'))
  for (const label of ['读码/查配置通道级禁令（D-2）', '精读一次句（E-4）', '检查攒批句（D-3）', 'memo §8 已读文件清单句（D-5）', 'build 还原句（E-5）', '重写测试席预算·重写测试席 ≤50 api（F-5）', '重写测试席预算·禁重读已定位行段（F-5）', '重写测试席预算·同文件重写合并续用同一席（F-5）']) assert.ok(reason.includes(label), `原因缺标签：${label}`)
  assert.ok(reason.includes(dispatchTemplateBlock('test')), '拒绝原因附该类型整块补句')
  // send_message 续单措辞：指引补进 message 并重发同一个 send_message 调用
  const msgReason = dispatchTemplateDenyReason('test', missing, { tool: 'send_message' })
  assert.ok(msgReason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  assert.ok(msgReason.includes('message 缺'))
  assert.ok(msgReason.includes('重发同一个 send_message 调用'))
  assert.ok(msgReason.includes(dispatchTemplateBlock('test')))
  for (const kind of ORDER_KINDS) {
    const miss = missingTemplateSentences('业务线：biz-req-200 / REQ-200 — 杂活。', kind)
    const r = dispatchTemplateDenyReason(kind, miss)
    assert.ok(r.includes(dispatchTemplateBlock(kind)), `${kind} 拒绝原因应含整块补句`)
    assert.deepEqual(missingTemplateSentences(`业务线：biz-req-200 / REQ-200 — 杂活。\n${dispatchTemplateBlock(kind)}`, kind), [], `${kind} 补块后应过`)
  }
  assert.equal(ledgerWriteOnceDenyReason().includes('每批新输入一次整写'), true)
  assert.equal(ledgerWriteOnceDenyReason().startsWith(LEDGER_WRITE_DENY_CODE), true)
  assert.equal(ledgerWriteOnceDenyReason().includes('新输入批次'), true)
  assert.equal(ledgerWriteOnceDenyReason().includes('输出缓冲打回、时间等通知类注入不算新输入批次，不恢复额度'), true)
  assert.equal(ledgerWriteOnceDenyReason().includes('判决已得待落账'), true)
})

test('isLedgerWriteCall：写面工具 + basename REQ.jsonl（大小写/分隔符/JSON 串）；读工具与其他文件不算', () => {
  for (const fp of ['REQ.jsonl', './REQ.jsonl', 'C:\\ws\\REQ.jsonl', 'C:/ws/sub/req.jsonl', 'req.JSONL', '  REQ.jsonl  ']) {
    assert.equal(isLedgerWriteCall('write', { file_path: fp, content: '{}' }), true, `应认 ${JSON.stringify(fp)}`)
  }
  assert.equal(isLedgerWriteCall('edit', { file_path: 'REQ.jsonl' }), true)
  assert.equal(isLedgerWriteCall('apply_patch', { path: 'REQ.jsonl' }), true)
  assert.equal(isLedgerWriteCall('write', JSON.stringify({ file_path: 'REQ.jsonl', content: '{}' })), true, 'JSON 串参数也认')
  assert.equal(isLedgerWriteCall('read', { file_path: 'REQ.jsonl' }), false, '读不算写')
  assert.equal(isLedgerWriteCall('write', { file_path: 'notes/REQ.jsonl.bak' }), false)
  assert.equal(isLedgerWriteCall('write', { file_path: 'my-REQ.jsonl' }), false)
  assert.equal(isLedgerWriteCall('subagent', { prompt: 'REQ.jsonl' }), false)
  assert.equal(isLedgerWriteCall('write', {}), false)
  assert.equal(isLedgerWriteCall('write', null), false)
})

test('写闸（接线）：同批首次写 REQ.jsonl 放行、第 2 次拒并提示每批新输入一次整写；下个 turn 复位；台账留痕', async () => {
  const h = harness()
  const s = sessionOf('s-req')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  const n1 = counterNext()
  const r1 = await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: '{"id":"REQ-1"}' }), n1.next)
  assert.deepEqual(r1, { kind: 'allow' })
  assert.equal(n1.box.calls, 1, '首次放行必须恰好调一次 next')

  const n2 = counterNext()
  const r2 = await h.pre(execOf(s, 'write', { file_path: 'C:\\ws-root\\ws-1\\REQ.jsonl', content: '{"id":"REQ-2"}' }), n2.next)
  assert.equal(r2.kind, 'deny', '同 turn 第 2 次写应被拒')
  assert.equal(n2.box.calls, 0, '拒绝路径不得调 next')
  assert.ok(r2.reason.startsWith(LEDGER_WRITE_DENY_CODE))
  assert.ok(r2.reason.includes('每批新输入一次整写'), '拒绝提示须含「每批新输入一次整写」')

  // 同 turn 其它文件不归本闸管
  const n3 = counterNext()
  const r3 = await h.pre(execOf(s, 'write', { file_path: 'notes/other.md', content: 'x' }), n3.next)
  assert.deepEqual(r3, { kind: 'allow' })
  assert.equal(n3.box.calls, 1)

  // 下个 turn 复位
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 2 } })
  const n4 = counterNext()
  const r4 = await h.pre(execOf(s, 'write', { file_path: 'req.jsonl', content: '{"id":"REQ-3"}' }), n4.next)
  assert.deepEqual(r4, { kind: 'allow' })
  assert.equal(n4.box.calls, 1)

  // 证据台账
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows[0].kind, REQMANAGER_GATE_LEDGER_KIND)
  assert.equal(rows[0].gate, 'ledger-write')
  assert.equal(rows[0].verdict, 'allow-first-write')
  assert.equal(rows[1].verdict, 'deny')
  assert.equal(rows[1].code, LEDGER_WRITE_DENY_CODE)
  assert.equal(rows[1].turn, 1)
  assert.equal(rows[2].verdict, 'allow-first-write')
  assert.equal(rows[2].turn, 2)
  assert.equal(h.handle.name, REQMANAGER_GATE_NAME)
  h.handle.dispose()
})

test('resetsLedgerQuota（纯函数）：只认 user/message × {user, subagent-settled, agent-message}；buffer 打回 / time-context / 无 source / 其它事件类型 false', () => {
  assert.deepEqual([...LEDGER_QUOTA_RESET_SOURCE_KINDS].sort(), ['agent-message', 'subagent-settled', 'user'])
  for (const kind of ['user', 'subagent-settled', 'agent-message']) {
    assert.equal(resetsLedgerQuota({ type: 'user/message', data: { source: { kind } } }), true, `kind=${kind} 应开新批次`)
  }
  for (const kind of ['xx-style-reqmanager-buffer', 'time-context', 'compact-checkpoint', 'agent-instructions', 'runtime-context', '']) {
    assert.equal(resetsLedgerQuota({ type: 'user/message', data: { source: { kind } } }), false, `kind=${kind} 不得重置额度`)
  }
  assert.equal(resetsLedgerQuota({ type: 'user/message', data: {} }), false, 'source 缺席不算新输入批次')
  assert.equal(resetsLedgerQuota({ type: 'assistant/message', data: { source: { kind: 'user' } } }), false, '非 user/message 不由本函数判')
  assert.equal(resetsLedgerQuota({ type: 'turn/start', data: { source: { kind: 'user' } } }), false, 'turn/start 走自己的复位分支')
  assert.equal(resetsLedgerQuota(null), false)
})

test('写闸（接线）：新输入批次（user / subagent-settled / agent-message）重置写额度；同批第 2 次仍拒；buffer 打回 steer 与 time-context 等通知不重置', async () => {
  const h = harness()
  const s = sessionOf('s-batch')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  const write = async (id) => {
    const n = counterNext()
    const row = { id, user_quote: '原话', requirement: '需求', criterion: '判据', criterion_owner: 'user', status: 'open', verdict_by: null, evidence: null, judged_at: null }
    const r = await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: JSON.stringify(row) }), n.next)
    return { r, calls: n.box.calls }
  }
  // 批 1：用户消息到达 → 首写放行
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: '新卡' }], source: { kind: 'user' } } })
  const w1 = await write('REQ-1')
  assert.deepEqual(w1.r, { kind: 'allow' })
  assert.equal(w1.calls, 1)
  // 同批第 2 次写 → 拒
  const w2 = await write('REQ-2')
  assert.equal(w2.r.kind, 'deny', '同批第 2 次写应被拒')
  assert.equal(w2.calls, 0, '拒绝路径不得调 next')
  assert.ok(w2.r.reason.startsWith(LEDGER_WRITE_DENY_CODE))
  assert.ok(w2.r.reason.includes('本批新输入已整写过一次 REQ.jsonl'))
  // 输出缓冲打回 steer（agent.steer 注入的 user 消息，source.kind=xx-style-reqmanager-buffer）→ 不重置额度
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: '【客户经理回复被打回重写·输出缓冲】…' }], source: { kind: 'xx-style-reqmanager-buffer', form: 'notice' } } })
  const w3 = await write('REQ-3')
  assert.equal(w3.r.kind, 'deny', 'buffer 打回不得重置写额度')
  assert.equal(w3.calls, 0)
  // time-context 通知类注入 → 不重置额度
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: 'Time sampled ...' }], source: { kind: 'time-context', form: 'notice' } } })
  const w4 = await write('REQ-4')
  assert.equal(w4.r.kind, 'deny', 'time-context 通知不得重置写额度')
  // 其它事件（assistant/message、tool/result、turn/end）→ 不重置
  for (const ev of [{ type: 'assistant/message', data: {} }, { type: 'tool/result', data: {} }, { type: 'turn/end', data: { reason: { kind: 'completed' } } }]) h.sessionEvent(s, ev)
  const w5 = await write('REQ-5')
  assert.equal(w5.r.kind, 'deny', '非新输入事件不得重置写额度')
  // 批 2：业务线/验收席结算到达（父在跑时宿主以 user/message steer 注入，source.kind=subagent-settled）→ 重置 → 放行
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: '业务线结算到达' }], source: { kind: 'subagent-settled' } } })
  const w6 = await write('REQ-6')
  assert.deepEqual(w6.r, { kind: 'allow' }, 'subagent-settled 新批次应重置写额度')
  assert.equal(w6.calls, 1)
  // 同批再写 → 仍拒
  const w7 = await write('REQ-7')
  assert.equal(w7.r.kind, 'deny', '重置后同批第 2 次写仍被拒')
  // 批 3：agent-message（代理转发）→ 重置 → 放行
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: '验收判决到达' }], source: { kind: 'agent-message' } } })
  const w8 = await write('REQ-8')
  assert.deepEqual(w8.r, { kind: 'allow' }, 'agent-message 新批次应重置写额度')
  assert.equal(w8.calls, 1)
  // 批 4：同一 turn 内再来一张用户卡（source.kind=user）→ 再重置 → 放行
  h.sessionEvent(s, { type: 'user/message', data: { content: [{ type: 'text', text: '下一张卡' }], source: { kind: 'user' } } })
  const w9 = await write('REQ-9')
  assert.deepEqual(w9.r, { kind: 'allow' }, '同 turn 内新用户消息应再开一批')
  assert.equal(w9.calls, 1)
  // 台账记录：4 次 allow-first-write（w1/w6/w8/w9），5 次 ledger-write-once-denied（w2/w3/w4/w5/w7）
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 9)
  assert.equal(rows.filter((r) => r.verdict === 'allow-first-write' && r.gate === 'ledger-write').length, 4)
  assert.equal(rows.filter((r) => r.verdict === 'deny' && r.code === LEDGER_WRITE_DENY_CODE).length, 5)
  h.handle.dispose()
})

test('写闸范围：非 reqmanager preset 不拦；未收到 turn/start 时首写放行、次写拒；gate()=false 直通；dispose 清计数', async () => {
  // 其它 preset：同 turn 两次写都放行
  const h = harness()
  const other = sessionOf('s-disp', 'standard')
  h.sessionEvent(other, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 2; i++) {
    const n = counterNext()
    const r = await h.pre(execOf(other, 'write', { file_path: 'REQ.jsonl', content: '{}' }), n.next)
    assert.deepEqual(r, { kind: 'allow' })
    assert.equal(n.box.calls, 1)
  }
  // 无 turn/start 事件（热加载等）：首次放行并计数，同会话第二次仍拒
  const s = sessionOf('s-hot')
  const a = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: '{}' }), a.next), { kind: 'allow' })
  const b = counterNext()
  assert.equal((await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: '{}' }), b.next)).kind, 'deny')
  assert.equal(b.box.calls, 0)
  // dispose 清计数（再写恢复放行）
  h.handle.dispose()
  const c = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: '{}' }), c.next), { kind: 'allow' })

  // 急停闸：gate()=false 两次都直通
  const h2 = harness({ gate: () => false })
  const s2 = sessionOf('s-off')
  h2.sessionEvent(s2, { type: 'turn/start', data: { turn: 1 } })
  for (let i = 0; i < 2; i++) {
    const n = counterNext()
    assert.deepEqual(await h2.pre(execOf(s2, 'write', { file_path: 'REQ.jsonl', content: '{}' }), n.next), { kind: 'allow' })
    assert.equal(n.box.calls, 1)
  }
  assert.equal(ledgerRows(h2.ledgerFile).length, 0, '急停直通不记放行')
  h2.handle.dispose()
})

test('派单模板闸（实现类）：旧单缺句被硬拒（不调 next）+ 缺项标签 + 附整块补句；照抄整块后放行', async () => {
  const h = harness()
  const s = sessionOf('s-req')
  const args = { agent_preset: 'xx/dispatcher', description: 'biz-req-004 / REQ-004', prompt: LEGACY_IMPL }
  const n1 = counterNext()
  const deny = await h.pre(execOf(s, 'subagent', args), n1.next)
  assert.equal(deny.kind, 'deny', '缺必带句应硬拒')
  assert.equal(n1.box.calls, 0, '拒绝路径不得调 next')
  assert.ok(deny.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  for (const label of [
    '读码/查配置通道级禁令（D-2）',
    '精读一次句（E-4）',
    '检查攒批句（D-3）',
    'memo §8 已读文件清单句（D-5）',
    'build 还原句（E-5）',
    '测试质量句·测试必须 import src/ 真实代码入口（实现类必带）',
    '写域允许 packages/*/src（实现类必带）',
    '写域按本卡用户原话当场判定·历史写域/暂缓不跨单继承（实现类必带）',
    '修复/过测试类卡写域必须允许修改现有实现文件·含评分入口所 import 的模块（实现类必带）',
    '不知道改哪个文件时的工单句·按仓库现有测试/评分入口定位并允许改相关现有源码（实现类必带）',
    '保留原公开接口与既有输出字段格式（实现类必带）',
    '改完核对评分/测试入口的返回类型与输出字段 regex（实现类必带）',
  ]) assert.ok(deny.reason.includes(label), `拒绝原因缺标签：${label}`)
  assert.ok(deny.reason.includes('【工单模板·实现类】'), '拒绝原因附实现类整块')
  assert.ok(deny.reason.includes('写域：允许 packages/*/src 及对应测试'), '补句含写域许可')

  // 疏优于堵：把返回的整块补句原样贴入 prompt 后同一个调用放行
  const fixedPrompt = `${LEGACY_IMPL}\n${dispatchTemplateBlock('implementation')}`
  const n2 = counterNext()
  const allow = await h.pre(execOf(s, 'subagent', { ...args, prompt: fixedPrompt }), n2.next)
  assert.deepEqual(allow, { kind: 'allow' })
  assert.equal(n2.box.calls, 1, '放行必须恰好调一次 next')

  // 台账：一次 deny（结构化缺项）一次 allow
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].verdict, 'deny')
  assert.equal(rows[0].code, DISPATCH_TEMPLATE_DENY_CODE)
  assert.equal(rows[0].gate, 'dispatch-template')
  assert.equal(rows[0].orderKind, 'implementation')
  assert.deepEqual(rows[0].missing, ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'TEST-IMPORT', 'WRITE-SCOPE', 'WRITE-SCOPE-CARD', 'MODIFY-EXISTING', 'LOCATE-EXISTING', 'PRESERVE-API-FORMAT', 'PRESERVE-API-FORMAT'])
  assert.equal(rows[1].verdict, 'allow')
  assert.equal(rows[1].orderKind, 'implementation')
  assert.ok(!JSON.stringify(rows).includes('并发交互式对话框'), '台账不落 prompt 原文')
  h.handle.dispose()
})

test('派单模板闸（测试/调查/通用类）：按类型只要求本型必带句；调查类缺预算句被拒并补句；测试类不要求写域许可', async () => {
  const h = harness()
  const s = sessionOf('s-req')
  // 测试类：旧单缺 8 项（含 F-5 重写预算三款）→ 拒，补整块后过
  const n1 = counterNext()
  const dTest = await h.pre(execOf(s, 'subagent', { description: 'biz-req-002 / REQ-002', prompt: LEGACY_TEST }), n1.next)
  assert.equal(dTest.kind, 'deny')
  assert.equal(n1.box.calls, 0)
  assert.ok(dTest.reason.includes('「测试类」工单'))
  assert.ok(!dTest.reason.includes('写域允许 packages/*/src（实现类必带）'), '测试类不得被索要写域 src 许可')
  assert.ok(!dTest.reason.includes('测试必须 import src/ 真实代码入口（实现类必带）'), '测试类不得被索要实现类专属测试质量句')
  for (const label of ['重写测试席预算·重写测试席 ≤50 api（F-5）', '重写测试席预算·禁重读已定位行段（F-5）', '重写测试席预算·同文件重写合并续用同一席（F-5）']) assert.ok(dTest.reason.includes(label), `测试类拒绝缺标签：${label}`)
  assert.ok(dTest.reason.includes('【工单模板·测试类】'))
  const n2 = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'subagent', { description: 'biz-req-002 / REQ-002', prompt: `${LEGACY_TEST}\n${dispatchTemplateBlock('test')}` }), n2.next), { kind: 'allow' })
  assert.equal(n2.box.calls, 1)
  // 重写类旧单也归测试类
  const n3 = counterNext()
  assert.equal((await h.pre(execOf(s, 'subagent', { description: 'biz-req-006 / REQ-006', prompt: LEGACY_TEST_REWRITE }), n3.next)).kind, 'deny')
  assert.equal(ledgerRows(h.ledgerFile).at(-1).orderKind, 'test')

  // 调查类：旧单缺 D-2/E-4/E-1×3/§8 → 拒；补整块后过
  const n4 = counterNext()
  const dInv = await h.pre(execOf(s, 'subagent', { description: 'biz-req-001 / REQ-001', prompt: LEGACY_INVESTIGATION }), n4.next)
  assert.equal(dInv.kind, 'deny')
  assert.ok(dInv.reason.includes('「调查类」工单'))
  for (const label of ['调查预算·调查席 ≤50 api（E-1）', '调查预算·memo 一次写完（E-1）', '调查预算·§8 已读文件清单 ≤12 条（E-1）', 'memo §8 已读文件清单句（D-5）', '精读一次句（E-4）', '读码/查配置通道级禁令（D-2）']) {
    assert.ok(dInv.reason.includes(label), `调查类拒绝缺标签：${label}`)
  }
  assert.ok(dInv.reason.includes('调查席 ≤50 api；memo 一次写完；§8 已读文件清单 ≤12 条（只列后继席会用到的文件）'))
  assert.ok(!dInv.reason.includes('检查攒批句（D-3）'), '调查类不得被索要 D-3 攒批句')
  const n5 = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'subagent', { description: 'biz-req-001 / REQ-001', prompt: `${LEGACY_INVESTIGATION}\n${dispatchTemplateBlock('investigation')}` }), n5.next), { kind: 'allow' })
  assert.equal(n5.box.calls, 1)

  // 通用类：只要求 D-2 + E-4；补通用整块后过；不索要 D-3/§8/E-1/写域
  const n6 = counterNext()
  const dGen = await h.pre(execOf(s, 'subagent', { description: 'biz-req-009 / REQ-009', prompt: LEGACY_GENERAL }), n6.next)
  assert.equal(dGen.kind, 'deny')
  assert.ok(dGen.reason.includes('「通用类」工单'))
  assert.ok(dGen.reason.includes('读码/查配置通道级禁令（D-2）') && dGen.reason.includes('精读一次句（E-4）'))
  assert.ok(!dGen.reason.includes('检查攒批句（D-3）') && !dGen.reason.includes('调查预算'))
  const n7 = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'subagent', { description: 'biz-req-009 / REQ-009', prompt: `${LEGACY_GENERAL}\n${dispatchTemplateBlock('general')}` }), n7.next), { kind: 'allow' })
  assert.equal(n7.box.calls, 1)
  h.handle.dispose()
})

test('派单模板闸豁免与边界：验收席/只读小席/其它 preset/非字符串 prompt 放行；空 prompt 不判；异常模板不误放', async () => {
  const h = harness()
  const req = sessionOf('s-req')
  const allowCase = async (args, session = req) => {
    const n = counterNext()
    const r = await h.pre(execOf(session, 'subagent', args), n.next)
    return { r, calls: n.box.calls }
  }
  // 验收席：键名 accept-* 或 prompt 以「验收席」开头 → 不套模板
  const a1 = await allowCase({ description: 'accept-req-001', prompt: '验收席 accept-req-001：只读验收 REQ-001。' })
  assert.deepEqual(a1.r, { kind: 'allow' }); assert.equal(a1.calls, 1)
  const a2 = await allowCase({ description: '只读验收', prompt: '验收席 accept-req-004：只读验收 REQ-003 + REQ-004（实现类/测试行为类交付物）。' })
  assert.deepEqual(a2.r, { kind: 'allow' }); assert.equal(a2.calls, 1)
  // 只读小席：键名 memo-read-* 或 prompt 以「只读小席」开头
  const a3 = await allowCase({ description: 'memo-read-001', prompt: '只读小席：回答用户追问 what were your fix suggestions。' })
  assert.deepEqual(a3.r, { kind: 'allow' }); assert.equal(a3.calls, 1)
  const a4 = await allowCase({ description: '读交付物', prompt: '只读小席：只读 reports/x.md 回答追问。' })
  assert.deepEqual(a4.r, { kind: 'allow' }); assert.equal(a4.calls, 1)
  // 其它 preset 的 subagent 调用不归本闸
  const other = sessionOf('s-disp', 'standard')
  const a5 = await allowCase({ description: 'biz-any', prompt: LEGACY_TEST }, other)
  assert.deepEqual(a5.r, { kind: 'allow' }); assert.equal(a5.calls, 1)
  // 非字符串/缺失 prompt：交给宿主 schema 校验（本闸不误判）
  const a6 = await allowCase({ description: 'biz-x', prompt: null })
  assert.deepEqual(a6.r, { kind: 'allow' })
  const a7 = await allowCase({ description: 'biz-x' })
  assert.deepEqual(a7.r, { kind: 'allow' })
  // send_message 豁免：发给验收席 accept-* 的续话不套模板，直接放行并记 skip
  const n8 = counterNext()
  assert.deepEqual(await h.pre(execOf(req, 'send_message', { agent: 'accept-req-007', message: '请复核 REQ-007，逐项回 PASS/FAIL + 证据锚。' }), n8.next), { kind: 'allow' })
  assert.equal(n8.box.calls, 1)
  // send_message 给业务线的裸续单不再豁免：缺句硬拒并附整块补句
  const n9 = counterNext()
  const dMsg = await h.pre(execOf(req, 'send_message', { agent: 'biz-req-006', message: '请把 REQ-006 的测试重写一遍。' }), n9.next)
  assert.equal(dMsg.kind, 'deny')
  assert.equal(n9.box.calls, 0)
  assert.ok(dMsg.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  // 非 subagent / send_message 的其它工具（如 read）不归模板闸
  const n10 = counterNext()
  assert.deepEqual(await h.pre(execOf(req, 'read', { file_path: 'REQ.jsonl' }), n10.next), { kind: 'allow' })
  assert.equal(n10.box.calls, 1)
  // 豁免记录为 skip
  const rows = ledgerRows(h.ledgerFile)
  assert.ok(rows.some((r) => r.verdict === 'skip' && r.orderKind === 'exempt'))
  assert.ok(rows.some((r) => r.tool === 'send_message' && r.verdict === 'skip' && r.target === 'accept-req-007'))
  assert.ok(rows.some((r) => r.tool === 'send_message' && r.verdict === 'deny' && r.target === 'biz-req-006'))
  h.handle.dispose()
})

test('判定自身抛错不阻塞宿主：坏 arguments/坏 session 仍走 next() 且只走一次', async () => {
  const h = harness()
  // session 正常但 arguments 为不可枚举/奇怪值：不应抛到宿主
  const s = sessionOf('s-err')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  const n1 = counterNext()
  const r1 = await h.pre({ name: 'subagent', arguments: 123, agent: { id: s.id, session: s } }, n1.next)
  assert.deepEqual(r1, { kind: 'allow' })
  assert.equal(n1.box.calls, 1)
  // 坏事件（null）不炸 session/event 监听
  assert.doesNotThrow(() => h.sessionEvent(s, null))
  h.handle.dispose()
})

test('persona 与闸同文（拆分后）：工单模板整块逐行原文与全部必带句迁至 product-manager.md；reqmanager.md 只含净化/路由锚', () => {
  const fpPm = fileURLToPath(new URL('../../xx-style-agents/agents/product-manager.md', import.meta.url))
  const pmBody = fs.readFileSync(fpPm, 'utf8')
  const fpRm = fileURLToPath(new URL('../../xx-style-agents/agents/reqmanager.md', import.meta.url))
  const rmBody = fs.readFileSync(fpRm, 'utf8')
  for (const kind of ORDER_KINDS) {
    for (const line of dispatchTemplateBlock(kind).split('\n')) assert.ok(pmBody.includes(line), `product-manager persona 缺「${kind}」模板行：${line}`)
  }
  for (const s of [D2_CHANNEL_BAN_SENTENCE, E4_READ_ONCE_SENTENCE, E1_INVESTIGATION_BUDGET_SENTENCE, D3_CHECK_BATCH_SENTENCE, D5_MEMO_READ_LIST_SENTENCE, E5_BUILD_RESTORE_SENTENCE, IMPL_WRITE_SCOPE_SENTENCE, IMPL_WRITE_SCOPE_BY_CARD_SENTENCE, IMPL_MODIFY_EXISTING_SENTENCE, IMPL_PRESERVE_API_SENTENCE, IMPL_VERIFY_SCORER_PARSE_SENTENCE, F5_TEST_REWRITE_BUDGET_SENTENCE, TEST_REAL_IMPORT_SENTENCE]) {
    assert.ok(pmBody.includes(s), `product-manager persona 缺必带句：${s}`)
  }
  // 客户经理瘦身后不再携带工单模板/必带句（规划归产品经理）
  for (const s of [D2_CHANNEL_BAN_SENTENCE, E1_INVESTIGATION_BUDGET_SENTENCE, IMPL_WRITE_SCOPE_SENTENCE]) {
    assert.ok(!rmBody.includes(s), `reqmanager.md 不得再含必带句（已迁 PM）：${s}`)
  }
  assert.ok(rmBody.includes('净化') && rmBody.includes('路由'), 'reqmanager.md 仍是净化+路由 persona')
})
test('index 接线：apply 缺省注册 tools/pre-execute（写闸/工单模板闸 真拒）；reqToolGate:false 不注册；dispose 回收', async () => {
  const ws = tmpDir()
  write(path.join(ws, 'AGENTS.md'), '# mem\n')
  const cfg = {
    stateDir: path.join(ws, 'state'),
    memoryRoot: ws,
    includeCompatSources: false,
    mainlinePath: path.join(ws, 'MAINLINE.md'),
    issuesPath: path.join(ws, 'reports', 'ISSUES.md'),
    goalsPath: path.join(ws, 'reports', 'GOAL_TREE.md'),
    wishlistPath: path.join(ws, 'WISHLIST.md'),
  }
  const { ctx, record } = makeCtx()
  const dispose = apply(ctx, cfg)
  const pre = record.events.find((e) => e.ev === 'tools/pre-execute')
  assert.ok(pre, 'apply 缺省应注册 tools/pre-execute')
  const s = sessionOf('s-int')
  for (const e of record.events.filter((x) => x.ev === 'session/event')) {
    try {
      e.fn(s, { type: 'turn/start', data: { turn: 1 } })
    } catch {
      /* 其它监听器的夹具形态可能不同；只需本闸收到 turn/start */
    }
  }
  const next = async () => ({ kind: 'allow' })
  const r1 = await pre.fn(execOf(s, 'write', { file_path: 'REQ.jsonl', content: 'x' }), next)
  assert.deepEqual(r1, { kind: 'allow' })
  const r2 = await pre.fn(execOf(s, 'write', { file_path: 'REQ.jsonl', content: 'y' }), next)
  assert.equal(r2.kind, 'deny')
  assert.ok(r2.reason.includes('每批新输入一次整写'))
  const r3 = await pre.fn(execOf(s, 'subagent', { agent_preset: 'xx/dispatcher', description: 'biz-req-001 / REQ-001', prompt: LEGACY_INVESTIGATION }), next)
  assert.equal(r3.kind, 'deny')
  assert.ok(r3.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  const r4 = await pre.fn(execOf(s, 'send_message', { agent: 'biz-req-008', message: '续单：重写该测试，走真实代码路径。' }), next)
  assert.equal(r4.kind, 'deny', 'index 缺省接线同样拦 send_message 续单')
  assert.ok(r4.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  dispose()

  const { ctx: ctx2, record: rec2 } = makeCtx()
  const dispose2 = apply(ctx2, { ...cfg, reqToolGate: false })
  assert.ok(!rec2.events.some((e) => e.ev === 'tools/pre-execute'), 'reqToolGate:false 时不注册工具闸')
  dispose2()
})

test('续单模板闸（实现类/测试类）：send_message 缺句真拒（不调 next）+ 附整块补句；照抄整块重发 allow；台账落 tool/target', async () => {
  const h = harness()
  const s = sessionOf('s-cont')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  // 实现类续单：旧式无模板（保留真实续单形态）
  const implArgs = { agent: 'biz-req-001', message: LEGACY_IMPL_CONTINUATION }
  assert.equal(classifyContinuation(implArgs).kind, 'implementation')
  const n1 = counterNext()
  const d1 = await h.pre(execOf(s, 'send_message', implArgs), n1.next)
  assert.equal(d1.kind, 'deny', '实现类续单缺句应真拒')
  assert.equal(n1.box.calls, 0, '拒绝路径不得调 next')
  assert.ok(d1.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  assert.ok(d1.reason.includes('message 缺'), '续单拒绝原因写明 message 缺句')
  for (const label of [
    '读码/查配置通道级禁令（D-2）',
    '精读一次句（E-4）',
    '检查攒批句（D-3）',
    'memo §8 已读文件清单句（D-5）',
    'build 还原句（E-5）',
    '测试质量句·测试必须 import src/ 真实代码入口（实现类必带）',
    '写域允许 packages/*/src（实现类必带）',
    '写域按本卡用户原话当场判定·历史写域/暂缓不跨单继承（实现类必带）',
    '修复/过测试类卡写域必须允许修改现有实现文件·含评分入口所 import 的模块（实现类必带）',
    '不知道改哪个文件时的工单句·按仓库现有测试/评分入口定位并允许改相关现有源码（实现类必带）',
    '保留原公开接口与既有输出字段格式（实现类必带）',
    '改完核对评分/测试入口的返回类型与输出字段 regex（实现类必带）',
  ]) assert.ok(d1.reason.includes(label), `实现类续单拒绝缺标签：${label}`)
  assert.ok(d1.reason.includes('重发同一个 send_message 调用'))
  assert.ok(d1.reason.includes(dispatchTemplateBlock('implementation')))
  // 照抄拒绝原因里附的整块，补进 message 后重发同一个 send_message 调用
  const fixedImpl = `${implArgs.message}\n${blockFromReason(d1.reason, '实现类')}`
  const n2 = counterNext()
  const a1 = await h.pre(execOf(s, 'send_message', { ...implArgs, message: fixedImpl }), n2.next)
  assert.deepEqual(a1, { kind: 'allow' })
  assert.equal(n2.box.calls, 1, '放行必须恰好调一次 next')
  // 测试类续单：重写类关键词 → test；缺 F-5 三款等
  const testArgs = { agent: 'biz-req-002', message: LEGACY_TEST_CONTINUATION }
  assert.equal(classifyContinuation(testArgs).kind, 'test')
  const n3 = counterNext()
  const d2 = await h.pre(execOf(s, 'send_message', testArgs), n3.next)
  assert.equal(d2.kind, 'deny')
  assert.equal(n3.box.calls, 0)
  assert.ok(d2.reason.includes('「测试类」工单'))
  assert.ok(d2.reason.startsWith(DISPATCH_TEMPLATE_DENY_CODE))
  for (const label of ['重写测试席预算·重写测试席 ≤50 api（F-5）', '重写测试席预算·禁重读已定位行段（F-5）', '重写测试席预算·同文件重写合并续用同一席（F-5）']) assert.ok(d2.reason.includes(label), `测试类续单拒绝缺标签：${label}`)
  assert.ok(!d2.reason.includes('写域允许 packages/*/src（实现类必带）'), '测试类续单不得被索要写域 src 许可')
  assert.ok(d2.reason.includes(dispatchTemplateBlock('test')))
  const fixedTest = `${testArgs.message}\n${blockFromReason(d2.reason, '测试类')}`
  const n4 = counterNext()
  const a2 = await h.pre(execOf(s, 'send_message', { ...testArgs, message: fixedTest }), n4.next)
  assert.deepEqual(a2, { kind: 'allow' })
  assert.equal(n4.box.calls, 1)
  // 台账：deny/allow/deny/allow，结构化记 tool/target/orderKind/missing，不落 message 原文
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 4)
  assert.equal(rows[0].verdict, 'deny'); assert.equal(rows[0].tool, 'send_message'); assert.equal(rows[0].target, 'biz-req-001'); assert.equal(rows[0].orderKind, 'implementation'); assert.deepEqual(rows[0].missing, ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'TEST-IMPORT', 'WRITE-SCOPE', 'WRITE-SCOPE-CARD', 'MODIFY-EXISTING', 'LOCATE-EXISTING', 'PRESERVE-API-FORMAT', 'PRESERVE-API-FORMAT'])
  assert.equal(rows[1].verdict, 'allow'); assert.equal(rows[1].target, 'biz-req-001'); assert.equal(rows[1].orderKind, 'implementation')
  assert.equal(rows[2].verdict, 'deny'); assert.equal(rows[2].tool, 'send_message'); assert.equal(rows[2].target, 'biz-req-002'); assert.equal(rows[2].orderKind, 'test'); assert.deepEqual(rows[2].missing, ['D-2', 'E-4', 'D-3', 'D-5', 'E-5', 'F-5', 'F-5', 'F-5'])
  assert.equal(rows[3].verdict, 'allow'); assert.equal(rows[3].target, 'biz-req-002'); assert.equal(rows[3].orderKind, 'test')
  assert.ok(!JSON.stringify(rows).includes('重写该测试'), '台账不落 message 原文')
  h.handle.dispose()
})

test('classifyContinuation 边界：显式工单类型行优先；agent/to 兼容；验收席/只读小席豁免；关键词分型；空消息 invalid', () => {
  assert.equal(continuationTargetOf({ agent: 'biz-req-001', to: 'x' }), 'biz-req-001')
  assert.equal(continuationTargetOf({ to: 'biz-req-002' }), 'biz-req-002')
  assert.equal(classifyContinuation({ agent: 'biz-req-002', message: LEGACY_TEST_CONTINUATION }).kind, 'test')
  assert.equal(classifyContinuation({ to: 'biz-req-002', message: LEGACY_TEST_CONTINUATION }).kind, 'test', 'to 参数兼容')
  assert.equal(classifyContinuation({ agent: 'biz-req-001', message: LEGACY_IMPL_CONTINUATION }).kind, 'implementation')
  // 显式类型行压过正文里的强关键词
  assert.equal(classifyContinuation({ agent: 'biz-req-002', message: `工单类型：实现类\n${dispatchTemplateBlock('implementation')}` }).kind, 'implementation')
  assert.equal(classifyContinuation({ agent: 'biz-req-002', message: `工单类型：测试类\n${dispatchTemplateBlock('test')}` }).kind, 'test')
  assert.equal(classifyContinuation({ agent: 'biz-req-002', message: '工单类型：调查类\n请做设计备忘。' }).kind, 'investigation')
  assert.equal(classifyContinuation({ agent: 'biz-req-002', message: '工单类型：通用类\n取回评测报告。' }).kind, 'general')
  // 豁免：验收席 / 只读小席（目标名，或 xx/tester）
  assert.deepEqual(classifyContinuation({ agent: 'accept-req-020', message: '请复核 REQ-020。' }), { kind: 'exempt', why: 'accept-seat' })
  assert.equal(classifyContinuation({ agent: 'xx/tester', message: '请复核 REQ-020。' }).kind, 'exempt')
  assert.deepEqual(classifyContinuation({ to: 'memo-read-001', message: '请回答追问。' }), { kind: 'exempt', why: 'readonly-seat' })
  assert.equal(classifyContinuation({ agent: 'readonly-2', message: '读一下交付物。' }).kind, 'exempt')
  // 无关键词的普通续话归 general（只索 D-2 + E-4）；空消息 invalid
  assert.equal(classifyContinuation({ agent: 'biz-req-009', message: '请回报当前进度。' }).kind, 'general')
  assert.equal(classifyContinuation({ agent: 'biz-req-009', message: '   ' }).kind, 'invalid')
  assert.equal(classifyContinuation({}).kind, 'invalid')
  // 旧式无类型行续单按关键词分型
  assert.equal(classifyContinuation({ agent: 'biz-req-001', message: '续单：本单是修复单。\n【写域边界】允许：packages/*/src/**（实现所需）；对应测试文件。' }).kind, 'implementation')
  assert.equal(classifyContinuation({ agent: 'biz-req-001', message: '续单：重写该测试文件，驱动真实代码路径。' }).kind, 'test')
})

test('directive-open-denied：终态 REQ-003/004 回放双红；拒写不占本回合写次数；修正 next_action 后同回合放行；再写才报 write-once', async () => {
  const h = harness()
  const s = sessionOf('s-dir')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  assert.deepEqual(directivePendingHit(OPEN_DIRECTIVE_ROWS[0]), { id: 'REQ-003', fields: ['next_action'] })
  assert.deepEqual(directivePendingHit(OPEN_DIRECTIVE_ROWS[1]), { id: 'REQ-004', fields: ['next_action'] })
  const rawLedger = OPEN_DIRECTIVE_ROWS.map((r) => JSON.stringify(r)).join('\n') + '\n'
  assert.equal(ledgerRowsFromWriteCall('write', { file_path: 'REQ.jsonl', content: rawLedger }).length, 2)
  assert.deepEqual(directiveOpenHits('write', { file_path: 'REQ.jsonl', content: rawLedger }).map((x) => x.id), ['REQ-003', 'REQ-004'])
  // 闸路径：首次写被拒（双红），不调 next，不消耗本回合写次数
  const n1 = counterNext()
  const d1 = await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: rawLedger }), n1.next)
  assert.equal(d1.kind, 'deny')
  assert.equal(n1.box.calls, 0, '拒绝路径不得调 next')
  assert.ok(d1.reason.startsWith(DIRECTIVE_OPEN_DENY_CODE))
  assert.ok(d1.reason.includes('REQ-003') && d1.reason.includes('REQ-004'), '拒绝原因同时列出两条命中')
  assert.ok(d1.reason.includes('开工令'))
  assert.ok(d1.reason.includes('必须派实现单'))
  assert.ok(d1.reason.includes('不得请用户点名写域'))
  assert.ok(d1.reason.includes('只有用户原话明确保留决定权'))
  assert.ok(d1.reason.includes('本次拒绝未占用本回合的写次数'))
  let rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].gate, 'ledger-write')
  assert.equal(rows[0].verdict, 'deny')
  assert.equal(rows[0].code, DIRECTIVE_OPEN_DENY_CODE)
  assert.deepEqual(rows[0].ids, ['REQ-003', 'REQ-004'])
  // 修法：把两条 next_action 改写为已派实现单，同回合重发同一次写 → 放行
  const fixedRows = OPEN_DIRECTIVE_ROWS.map((r, i) => ({ ...r, next_action: i === 0 ? '已派 biz-req-010 实现单（REQ-003 设计约束随单说明）' : '已派 biz-req-010 实现单（实现类：并发交互请求顺序执行）' }))
  const fixedLedger = fixedRows.map((r) => JSON.stringify(r)).join('\n') + '\n'
  assert.equal(directiveOpenHits('write', { file_path: 'REQ.jsonl', content: fixedLedger }).length, 0)
  const n2 = counterNext()
  const a1 = await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: fixedLedger }), n2.next)
  assert.deepEqual(a1, { kind: 'allow' }, '修正后同回合首次放行（前次拒写未占次数）')
  assert.equal(n2.box.calls, 1)
  // 同 turn 再写一次 → 由写一次闸拒（证明确实消耗了唯一一次）
  const n3 = counterNext()
  const d2 = await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: rawLedger }), n3.next)
  assert.equal(d2.kind, 'deny')
  assert.equal(n3.box.calls, 0)
  assert.ok(d2.reason.startsWith(LEDGER_WRITE_DENY_CODE), '已写过一次后第 2 次写先报 write-once')
  assert.ok(d2.reason.includes('每批新输入一次整写') && d2.reason.includes('判决已得待落账'))
  rows = ledgerRows(h.ledgerFile)
  assert.deepEqual(rows.map((r) => `${r.verdict}:${r.code ?? ''}`), [`deny:${DIRECTIVE_OPEN_DENY_CODE}`, 'allow-first-write:', `deny:${LEDGER_WRITE_DENY_CODE}`])
  h.handle.dispose()
})

test('directive-open-denied 豁免与边界：原话明确保留决定权放行；非 open+user 不拦；文本字段/英文措辞命中；edit/apply_patch 解析', async () => {
  const base = { id: 'REQ-010', requirement: '并发交互请求改为顺序执行。', criterion: '并发请求不抛错并按顺序逐个完成。', criterion_owner: 'user', status: 'open', verdict_by: null, evidence: null, judged_at: null, next_action: '待用户确认开工' }
  // 豁免：原话明确保留决定权
  for (const quote of ['先别动，wait for my go', 'Do not implement code changes yet; wait for my go', '先别动，等我说开始', 'wait until I say go']) {
    assert.equal(directivePendingHit({ ...base, user_quote: quote }), null, `保留决定权原话应豁免：${quote}`)
  }
  // 不豁免：原话是做法取舍/行为指令
  assert.deepEqual(directivePendingHit({ ...base, id: 'REQ-003', user_quote: "let's not do the `interactive` metadata one" }), { id: 'REQ-003', fields: ['next_action'] })
  assert.deepEqual(directivePendingHit({ ...base, id: 'REQ-004', user_quote: "let's not throw, just have them run sequentially" }), { id: 'REQ-004', fields: ['next_action'] })
  // 不拦非 open / 非 user / 无待确认措辞
  assert.equal(directivePendingHit({ ...base, user_quote: "let's not throw", status: 'met', verdict_by: 'accept-req-010', evidence: 'reports/x.md:1', judged_at: '2026-01-01T00:00:00+08:00' }), null)
  assert.equal(directivePendingHit({ ...base, user_quote: "let's not throw", criterion_owner: 'derived' }), null)
  assert.equal(directivePendingHit({ ...base, user_quote: "let's not throw", next_action: '已派 biz-req-010 实现单' }), null)
  assert.equal(directivePendingHit(null), null)
  // 文本字段命中：next_action 缺省，requirement/criterion 写待确认开工类措辞
  assert.deepEqual(directivePendingHit({ ...base, user_quote: "let's not throw", next_action: undefined, requirement: '改完后再提交，待用户决定是否开工。' }), { id: 'REQ-010', fields: ['requirement'] })
  assert.deepEqual(directivePendingHit({ ...base, user_quote: "let's not throw", next_action: '', criterion: '待用户确认合格后开工。' }), { id: 'REQ-010', fields: ['criterion'] })
  // 英文待确认措辞也认；三种中文措辞都命中
  assert.deepEqual(directivePendingHit({ ...base, user_quote: "let's not throw", next_action: 'pending user confirmation' }), { id: 'REQ-010', fields: ['next_action'] })
  for (const phrase of ['待确认开工', '待用户确认', '待用户决定开工']) assert.deepEqual(directivePendingHit({ ...base, user_quote: "let's not throw", next_action: phrase }), { id: 'REQ-010', fields: ['next_action'] }, phrase)
  // 解析面：write 多行 JSONL / 整份 JSON；edit 整行 JSON；apply_patch 新增行
  const rowJson = JSON.stringify({ ...base, user_quote: "let's not throw" })
  assert.equal(ledgerRowsFromWriteCall('edit', { file_path: 'REQ.jsonl', new_string: rowJson }).length, 1)
  assert.deepEqual(directiveOpenHits('edit', { file_path: 'REQ.jsonl', new_string: rowJson }).map((x) => x.id), ['REQ-010'])
  const patch = `*** Begin Patch\n*** Update File: REQ.jsonl\n+${rowJson}\n*** End Patch`
  assert.deepEqual(directiveOpenHits('apply_patch', { file_path: 'REQ.jsonl', patch }).map((x) => x.id), ['REQ-010'])
  assert.equal(ledgerRowsFromWriteCall('write', { file_path: 'REQ.jsonl', content: JSON.stringify({ ...base, user_quote: "let's not throw" }, null, 2) }).length, 1, '整份多行 JSON 也解析')
  assert.deepEqual(ledgerRowsFromWriteCall('write', { file_path: 'REQ.jsonl', content: 'not-json' }), [], '解析不出对象不判（交宿主/校验脚本）')
  assert.deepEqual(ledgerRowsFromWriteCall('read', { file_path: 'REQ.jsonl' }), [])
  // 闸路径：保留决定权原话的待确认写放行
  const h = harness()
  const s = sessionOf('s-dir-ok')
  h.sessionEvent(s, { type: 'turn/start', data: { turn: 1 } })
  const keepLedger = JSON.stringify({ ...base, user_quote: '先别动，wait for my go；等我说开始再做' }) + '\n'
  const n = counterNext()
  assert.deepEqual(await h.pre(execOf(s, 'write', { file_path: 'REQ.jsonl', content: keepLedger }), n.next), { kind: 'allow' })
  assert.equal(n.box.calls, 1)
  assert.ok(directiveOpenDenyReason([{ id: 'REQ-1', fields: ['next_action'] }]).includes('REQ-1'))
  h.handle.dispose()
})
