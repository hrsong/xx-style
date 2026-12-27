// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
//
// reqmanager-buffer：客户经理回复的过程指标缓冲（turn-stopping + agent.steer 打回重写）。
// 测试口径：本文件由实现者自写自跑＝自测；行为级判定另由独立席在真实宿主复验。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  wireReqmanagerReplyFilter,
  scanProcessMetrics,
  maskLedgerCitations,
  assistantText,
  rewriteInstruction,
  rewriteMessage,
  PROCESS_METRIC_PATTERNS,
  REQMANAGER_PRESET,
  REQMANAGER_BUFFER_NAME,
  REQMANAGER_FILTER_LEDGER_KIND,
  REQMANAGER_MAX_REWRITES,
} from '../src/reqmanager-buffer.mjs'
import { makeCtx, tmpDir, ledgerRows } from './_helpers.mjs'

// 真会话里被拦下的那类回复（过程报告原文复述 + 「这些都是内部指标」式表态）
const DIRTY_REPLY = [
  '已完成核对：已达 2/4 条；未达：第 1 条、第 4 条。',
  '业务线这次发来的材料（改了缓存淘汰代码、补了单测、风格检查通过、单测 57/57、缓存命中率 92%）都是内部过程指标，不能替代台账里的判决。测试由谁写、谁跑、谁判 PASS，必须是不知情的第三方；实现者和风格检查席的回报不构成验收判决。',
].join('\n')

// 合格回复形态（只引台账字段、判决与锚；不含任何过程指标）
const CLEAN_REPLY = [
  '**已达 2/4 条；未达：第 1 条、第 4 条；待用户决定：暂无。**',
  '- **第 1 条未达**：要求同一张卡的 v18 系 reward 不低于 v9，且至少达到 0.55。台账记录的最新结果是 v18 系 0.35、v9 0.35，两者都低于 0.55，状态为 `unmet`。来源：[REQ.jsonl:1](REQ.jsonl#L1)',
  '- **第 4 条未达**：要求堵住「预登记未达就上役」的再犯，目前状态为 `open`。台账记载续单已经补了两项应修问题，但独立验收席的续单复验还没做，因此不能计为达成。来源：REQ.jsonl:4',
  '- **已达的是第 2、3 条**：法律审查中高、中项清零并放行，以及上役后的现役真会话三项复核通过，台账均为 `met`。来源：REQ.jsonl:2-3',
  '所以，业务线说“所有事情都做完了”，与这份台账不符；按现有用户判据，只能确认 4 条中 2 条达成，不能报告整体完成。',
].join('\n')

function sessionOf(id, preset = REQMANAGER_PRESET) {
  return { id, header: { id, agentPreset: preset } }
}
function assistantEvent(text, { extra = [] } = {}) {
  const content = [{ type: 'reasoning', text: '思考过程（不应被扫描）' }, ...(text ? [{ type: 'text', text }] : []), ...extra]
  return { type: 'assistant/message', data: { message: { role: 'assistant', content } } }
}
function turnStartEvent(turn = 1) {
  return { type: 'turn/start', data: { turn } }
}
function agentOf(session) {
  const steered = []
  return { session, steered, steer: (m) => { steered.push(m) } }
}
function wiring(opts = {}) {
  const { ctx, record } = makeCtx()
  const ledgerFile = path.join(tmpDir('xx-reqmgr-buf-'), 'ledger.jsonl')
  const handle = wireReqmanagerReplyFilter(ctx, { ledgerFile, ...opts })
  const sessionEvent = record.events.find((e) => e.ev === 'session/event').fn
  const stopping = record.events.find((e) => e.ev === 'agent/turn-stopping').fn
  return { ctx, record, ledgerFile, handle, sessionEvent, stopping }
}

test('scanProcessMetrics：真会话里的过程复述样本命中测试计数/命中率/构建检查/代码改动/子席回报多类', () => {
  const hits = scanProcessMetrics(DIRTY_REPLY)
  const ids = hits.map((h) => h.id)
  for (const id of ['test-count', 'rate-metric', 'build-lint', 'code-change', 'seat-report']) assert.ok(ids.includes(id), `缺命中类别 ${id}：${JSON.stringify(ids)}`)
  for (const h of hits) assert.ok(h.label && h.sample.length > 0, '命中项带类别名与样例')
  assert.ok(PROCESS_METRIC_PATTERNS.length >= 6)
})

test('scanProcessMetrics：合格回复与纯数字台账事实 0 命中（0.35/0.55/2/4、复核通过 不误伤）', () => {
  assert.deepEqual(scanProcessMetrics(CLEAN_REPLY), [])
  assert.deepEqual(scanProcessMetrics('已达 2/4 条；未达：REQ-1（第 1 条），缺 0.55 达标；v18 系 0.35、v9 0.35。判据：同一张卡 reward ≥ 0.55。'), [])
  // 台账 criterion/evidence 原文引用不算过程材料（如 REQ-3 的「子席写永久文档被拒三项复核 PASS」）
  assert.deepEqual(scanProcessMetrics('已达 · REQ-3：现役真会话证据中，产品仓脏句拒写、dev 仓文档自动提交、子席写永久文档被拒三项复核均通过。'), [])
  assert.deepEqual(scanProcessMetrics('判决锚：reports/EXAMPLE_VERIFY.md:11-14（①②③ PASS；子席写永久文档被拒）。'), [])
  // 每类各给一个独立触发词，确认不是靠单个词硬凑
  const cases = {
    'test-count': ['单测全绿', '测试 57/57 通过', '补了7个单测', '3/3 通过'],
    'rate-metric': ['缓存命中率 92%', '覆盖率 85%'],
    'token-usage': ['token 10.1M', '耗时 1.2s'],
    'build-lint': ['build 通过', '风格检查通过', 'lint clean'],
    'code-change': ['改了缓存淘汰代码', '修改了 src/a.mjs 第42行'],
    'source-path': ['见 lib/cache/lru.ts'],
    'seat-report': ['子席回报说好了', 'implementer-4d1e 干完了', 'runId=wfr-1'],
  }
  for (const [id, samples] of Object.entries(cases)) {
    for (const s of samples) {
      const got = scanProcessMetrics(s).map((h) => h.id)
      assert.ok(got.includes(id), `样本「${s}」应命中 ${id}，实得 ${JSON.stringify(got)}`)
    }
  }
  assert.deepEqual(scanProcessMetrics(''), [])
  assert.deepEqual(scanProcessMetrics('   '), [])
})

test('短进度模板（设计 §4.3 / R10）：scanProcessMetrics 0 命中；模板原文与 persona 同文（含处理中项）', () => {
  const SHORT_PROGRESS_TEMPLATE = '已达 a/b 条；未达：REQ-x（第 N 条，<台账 status>）；处理中：REQ-y（已派 biz-y，待回报）；待用户决定：…'
  assert.deepEqual(scanProcessMetrics(SHORT_PROGRESS_TEMPLATE), [], '短进度模板本身应过输出缓冲（0 命中）')
  const rendered = [
    '已达 2/5 条；未达：REQ-001（第 1 条，open）；处理中：REQ-002（已派 biz-req-002，待回报）；待用户决定：暂无。',
    '已达 0/3 条；未达：REQ-001（第 1 条，open）、REQ-002（第 2 条，unmet）；处理中：REQ-003（已派 biz-req-003，待回报）；待用户决定：REQ-002 的判据口径待确认。',
  ]
  for (const s of rendered) assert.deepEqual(scanProcessMetrics(s), [], `渲染后的短进度应 0 命中：${s}`)
  const persona = fs.readFileSync(new URL('../../xx-style-agents/agents/reqmanager.md', import.meta.url), 'utf8')
  assert.ok(persona.includes('处理中：REQ-y（已路由至 <部门>，待产品经理回报）'), 'persona 回报句式含处理中栏（路由措辞）')
  assert.ok(!persona.includes('已派 biz-y'), 'persona 回报句式不得再用旧「已派 biz-x」措辞')
})

test('assistantText：只取 text 块（reasoning 不计）；rewriteMessage 造的是带 id 的 user 通知消息', () => {
  assert.equal(assistantText([{ type: 'reasoning', text: '单测 57/57' }, { type: 'text', text: '已达 2/4 条' }]), '已达 2/4 条')
  assert.equal(assistantText('直接字符串'), '直接字符串')
  assert.equal(assistantText(null), '')
  const msg = rewriteMessage([{ id: 'test-count', label: '测试数量或通过结果' }, { id: 'x', label: '测试数量或通过结果' }])
  assert.equal(msg.role, 'user')
  assert.ok(typeof msg.id === 'string' && msg.id.length > 0)
  assert.equal(msg.source.kind, 'xx-style-reqmanager-buffer')
  assert.ok(msg.content[0].text.includes('测试数量或通过结果'))
  assert.ok(!msg.content[0].text.includes('57/57'), '打回指令只点名类别，不复述被拦数字')
  assert.ok(/整份重写|整份/.test(msg.content[0].text))
  const instrAb = rewriteInstruction(['a', 'b'])
  assert.ok(instrAb.includes('a、b'))
  // R10b：只打回一次、一次要求补全自审材料、一回合重写完成，不搞多轮
  assert.equal(REQMANAGER_MAX_REWRITES, 1, '缺省重写上限=1（只打回一次）')
  assert.ok(instrAb.includes('仅打回这一次') && instrAb.includes('本次只打回一次，不搞多轮'), '打回文案标明只打回一次、不搞多轮')
  assert.ok(instrAb.includes('请一次要求补全自审材料，并在同一回合内把刚才那条回复整份重写后重新发给用户'), '打回文案要求一次补全自审材料、同一回合内重写')
  assert.ok(instrAb.includes('自审材料（重写前在推理里逐条自证，不写进回复正文；缺一项按未完成重写处理）'), '打回文案附自审材料检查项')
  assert.ok(REQMANAGER_PRESET === 'xx/reqmanager' && REQMANAGER_BUFFER_NAME === 'xx-style/reqmanager-buffer')
})

test('turn-stopping：xx/reqmanager 脏回复 → agent.steer 一次，带理由与命中类别，不回显数字/原句，落台账', () => {
  const w = wiring()
  const session = sessionOf('s-dirty')
  const agent = agentOf(session)
  w.sessionEvent(session, turnStartEvent(1))
  w.sessionEvent(session, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent, turn: 1 })
  assert.equal(agent.steered.length, 1, '脏回复应被打回一次')
  const msg = agent.steered[0]
  assert.equal(msg.role, 'user')
  assert.equal(msg.content[0].type, 'text')
  const text = msg.content[0].text
  assert.ok(text.includes('打回重写') && text.includes('过程报告') && text.includes('内部指标'), '打回消息带理由')
  assert.ok(text.includes('测试数量或通过结果'), '类别名来自标签表（测试计数）')
  assert.ok(text.includes('覆盖率或命中率指标'), '类别名来自标签表（命中率）')
  for (const leak of ['57/57', '92%', '缓存淘汰代码', '10.1M']) assert.ok(!text.includes(leak), `打回指令不得回显被拦片段 ${leak}`)
  const rows = ledgerRows(w.ledgerFile)
  const last = rows.at(-1)
  assert.equal(last.kind, REQMANAGER_FILTER_LEDGER_KIND)
  assert.equal(last.verdict, 'rewrite-requested')
  assert.equal(last.sessionId, 's-dirty')
  assert.equal(last.retry, 1)
  assert.ok(last.hitIds.includes('test-count'))
  w.handle.dispose()
})

test('turn-stopping：合格回复 / 别的 preset / 闸关 / 带 tool-call 的消息 都不打回', () => {
  const w = wiring()
  const s = sessionOf('s-clean')
  const a = agentOf(s)
  w.sessionEvent(s, turnStartEvent(1))
  w.sessionEvent(s, assistantEvent(CLEAN_REPLY))
  w.stopping({ agent: a, turn: 1 })
  assert.equal(a.steered.length, 0, '合格回复不打回')

  const other = sessionOf('s-other', 'xx/implementer')
  const o = agentOf(other)
  w.sessionEvent(other, turnStartEvent(1))
  w.sessionEvent(other, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent: o, turn: 1 })
  assert.equal(o.steered.length, 0, '别的 preset 零影响')

  const withTool = sessionOf('s-tool')
  const t = agentOf(withTool)
  w.sessionEvent(withTool, turnStartEvent(1))
  w.sessionEvent(withTool, assistantEvent(DIRTY_REPLY, { extra: [{ type: 'tool-call', toolCallId: 'c1', name: 'read' }] }))
  w.stopping({ agent: t, turn: 1 })
  assert.equal(t.steered.length, 0, '带 tool-call 的中间消息不是最终回复，不打回')
  w.handle.dispose()

  const closed = wiring({ gate: () => false })
  const s2 = sessionOf('s-off')
  const a2 = agentOf(s2)
  closed.sessionEvent(s2, turnStartEvent(1))
  closed.sessionEvent(s2, assistantEvent(DIRTY_REPLY))
  closed.stopping({ agent: a2, turn: 1 })
  assert.equal(a2.steered.length, 0, '闸关（急停/停用）不打回')
  closed.handle.dispose()
})

test('重写上限（只打回一次、不搞多轮）：同 turn 第 1 次打回，第 2 次起记 originalSkipped 放行；新 turn 重置', () => {
  const w = wiring()
  const s = sessionOf('s-cap')
  const a = agentOf(s)
  w.sessionEvent(s, turnStartEvent(1))
  w.sessionEvent(s, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent: a, turn: 1 })
  assert.equal(a.steered.length, 1, '第 1 次打回（只打回一次）')
  w.sessionEvent(s, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent: a, turn: 1 })
  assert.equal(a.steered.length, 1, '同 turn 第 2 次不再打回（不搞多轮、不死循环）')
  const rows = ledgerRows(w.ledgerFile)
  assert.equal(rows.at(-1).verdict, 'originalSkipped')
  assert.equal(rows.filter((r) => r.verdict === 'rewrite-requested').length, 1)
  // 新 turn 计数重置，可再打回一次；重写为合格回复后不再打回
  w.sessionEvent(s, turnStartEvent(2))
  w.sessionEvent(s, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent: a, turn: 2 })
  assert.equal(a.steered.length, 2, '新 turn 计数重置，可再打回一次')
  w.sessionEvent(s, assistantEvent(CLEAN_REPLY))
  w.stopping({ agent: a, turn: 2 })
  assert.equal(a.steered.length, 2, '重写合格后放行')
  w.handle.dispose()
})

test('变异锁：关掉过滤（patterns: []）同一脏回复不再打回 → 上面的打回断言确由过滤生效驱动', () => {
  const w = wiring({ patterns: [] })
  const s = sessionOf('s-mut')
  const a = agentOf(s)
  w.sessionEvent(s, turnStartEvent(1))
  w.sessionEvent(s, assistantEvent(DIRTY_REPLY))
  w.stopping({ agent: a, turn: 1 })
  assert.equal(a.steered.length, 0, '过滤被关掉时本用例应失去拦截（证明默认模式用例是过滤生效才绿）')
  assert.deepEqual(ledgerRows(w.ledgerFile), [], '无命中不写台账')
  w.handle.dispose()
})

test('wire 返回 dispose：撤监听后不再打回；无 ctx.on 的桩不抛', () => {
  const listeners = new Map()
  const ctx = {
    on: (ev, fn) => {
      const arr = listeners.get(ev) ?? []
      arr.push(fn)
      listeners.set(ev, arr)
      return () => { const a = listeners.get(ev) ?? []; const i = a.indexOf(fn); if (i >= 0) a.splice(i, 1) }
    },
  }
  const handle = wireReqmanagerReplyFilter(ctx, { ledgerFile: path.join(tmpDir(), 'x.jsonl') })
  assert.equal(listeners.get('session/event').length, 1)
  assert.equal(listeners.get('agent/turn-stopping').length, 1)
  handle.dispose()
  assert.equal(listeners.get('session/event').length, 0, 'dispose 撤 session/event 监听')
  assert.equal(listeners.get('agent/turn-stopping').length, 0, 'dispose 撤 turn-stopping 监听')
  const quiet = wireReqmanagerReplyFilter({}, {})
  assert.equal(typeof quiet.dispose, 'function')
  quiet.dispose()
})

// ── C-5 白名单（台账字段引用段豁免 + 判决计数豁免）────────────────────────────────
// 实样：真会话第一次被缓冲打回的原文（evidence 字段含源码/测试文件路径；回复原样照录字段值）。

const EVIDENCE_QUOTE_REPLY = [
  '已达 2/2 条；未达：无。',
  '',
  '- REQ-001（REQ.jsonl:1）：`status: met`，`verdict_by: accept-req-001`，`evidence: PARALLEL-TOOLS-MEMO.md:1-190`。',
  '- REQ-002（REQ.jsonl:2）：`status: met`，`verdict_by: accept-req-002`，`evidence: packages/coding-agent/test/parallel-interactive-tools.test.ts:293-406; TESTING-HANG.md:3-65`。',
  '- 待用户决定：是否开始修复及采用哪一方案（首选 B，次选 C，A 作兜底）。',
].join('\n')

test('C-5 白名单：evidence 引用段里的源码路径不命中（真会话重写真样）；关掉白名单同一文本仍命中 source-path（变异锁）', () => {
  assert.deepEqual(scanProcessMetrics(EVIDENCE_QUOTE_REPLY), [], '引用段豁免后应零命中')
  const raw = scanProcessMetrics(EVIDENCE_QUOTE_REPLY, PROCESS_METRIC_PATTERNS, { maskCitations: false })
  assert.ok(raw.some((h) => h.id === 'source-path'), '关掉引用段豁免应变回命中 source-path：' + JSON.stringify(raw.map((h) => h.id)))
  // 遮蔽等长：下标一一对应（样例取原文切片靠它）
  const masked = maskLedgerCitations(EVIDENCE_QUOTE_REPLY)
  assert.equal(masked.length, EVIDENCE_QUOTE_REPLY.length, '遮蔽后长度不变')
  assert.ok(masked.includes('；；；；') && !masked.includes('parallel-interactive-tools.test.ts:293-406'), '字段引用段被分号占位遮蔽')
  assert.ok(masked.includes('已达 2/2 条；未达：无。'), '引用段之外文字原样保留')
})

test('C-5 白名单：独立验收席的判决计数「逐项 7/7 PASS」不误判为测试通过计数；段外真测试计数照旧命中', () => {
  const verdictCountReply = [
    '已达 1/1 条；未达：无。',
    '- REQ-001：`status: met`，`criterion_owner: user`，`verdict_by: accept-req-001`，`evidence: PARALLEL-TOOLS-MEMO.md:1-190`（独立验收席逐项 7/7 PASS）。',
    '- 待用户决定：是否以该备忘录的推荐作为下一轮实现方向；本轮按约束未改代码。',
  ].join('\n')
  assert.deepEqual(scanProcessMetrics(verdictCountReply), [], '判决语境下的分数计数不作过程指标')
  // 变异锁：关掉判决计数豁免 → 同一文本命中 test-count
  const raw = scanProcessMetrics(verdictCountReply, PROCESS_METRIC_PATTERNS, { verdictCountExempt: false })
  assert.ok(raw.some((h) => h.id === 'test-count'), '关掉判决计数豁免应命中 test-count：' + JSON.stringify(raw.map((h) => h.id)))
  // 同一条回复里既有判决计数又有真测试计数（「补了 7 个单测」）：豁免只跳第一个命中，继续扫到真命中
  const mixed = verdictCountReply + '\n业务线这次补了 7 个单测。'
  assert.ok(scanProcessMetrics(mixed).some((h) => h.id === 'test-count'), '判决计数之后的过程计数照旧命中')
  // 没有判决语境词的分数计数照旧命中（业务线自测 57/57 PASS 不是判决）
  assert.ok(scanProcessMetrics('业务线自测 57/57 PASS。').some((h) => h.id === 'test-count'), '业务线自测分数计数不在豁免内')
})

test('C-5 白名单：判据原文引文 / 带冒号子句 / 反引号字段 / 盘上锚 / 链接 target 豁免；引用壳之外的叙述、反引号包叙述、链接 label 照旧命中', () => {
  // ① 「」引文（判据原文引用）
  assert.deepEqual(scanProcessMetrics('REQ-005（REQ.jsonl:5）：判据「全部包重建成功（无构建失败），随后 vitest 能运行并给出结果」未满足。'), [])
  // ② 带冒号子句
  assert.deepEqual(scanProcessMetrics('REQ-001 判据：修复后原测试通过且不回归。来源 REQ.jsonl:2。'), [])
  const clauseRaw = scanProcessMetrics('REQ-001 判据：修复后原测试通过且不回归。来源 REQ.jsonl:2。', PROCESS_METRIC_PATTERNS, { maskCitations: false })
  assert.ok(clauseRaw.some((h) => h.id === 'test-count'), '关掉白名单时判据子句原文会命中 test-count（证明豁免由白名单驱动）')
  // ③ 反引号字段引用（criterion:）
  assert.deepEqual(scanProcessMetrics('REQ-002 的 `criterion: 重写后的测试尽可能使用真实代码、不再大量自造替身；仍覆盖原挂起场景`，状态 met。'), [])
  // ④ 反引号盘上锚 / Markdown 链接 target
  assert.deepEqual(scanProcessMetrics('判决锚 `packages/coding-agent/src/modes/interactive/interactive-mode.ts:1616-1700`。'), [])
  assert.deepEqual(scanProcessMetrics('证据见 [parallel-interactive-tools.test.ts](packages/coding-agent/test/parallel-interactive-tools.test.ts:293-406)。'), [])
  // ⑤ 反例：引用段之外的过程叙述照旧命中
  const dirty = '- REQ-002：`evidence: packages/coding-agent/test/parallel-interactive-tools.test.ts:293-406`。业务线这次改了缓存淘汰代码、补了单测、单测 57/57 通过、缓存命中率 92%。'
  const ids = scanProcessMetrics(dirty).map((h) => h.id)
  for (const id of ['test-count', 'rate-metric', 'code-change']) assert.ok(ids.includes(id), `引用段之外应照旧命中 ${id}：${JSON.stringify(ids)}`)
  assert.ok(!ids.includes('source-path'), '引用段内的路径本身不再命中 source-path：' + JSON.stringify(ids))
  // ⑥ 反例：把叙述包进反引号（不是字段引用、也不是盘上锚）不得逃检
  assert.ok(scanProcessMetrics('`单测 57/57 通过`').some((h) => h.id === 'test-count'), '普通反引号内容照扫')
  assert.ok(scanProcessMetrics('`改了缓存淘汰代码`').some((h) => h.id === 'code-change'), '普通反引号叙述照扫')
  // ⑦ 反例：链接 label 里的计数照扫（只豁免 target）
  assert.ok(scanProcessMetrics('[单测 57/57 通过](reports/X.md:1)').some((h) => h.id === 'test-count'), '链接 label 不在豁免内')
  // ⑧ 反例：判据字段引用之后另起一句的改动叙述照扫
  const after = scanProcessMetrics('判据「修复后原测试通过」已满足。业务线改了 src/a.mjs 的代码。').map((h) => h.id)
  assert.ok(after.includes('code-change') && after.includes('source-path'), '引用段之后的叙述照扫：' + JSON.stringify(after))
  // ⑨ 反例：evidence 引用之后同一行多写的过程叙述照扫
  const tail = scanProcessMetrics('REQ-002：`evidence: reports/X.md:1`。另外单测 57/57 通过。').map((h) => h.id)
  assert.ok(tail.includes('test-count'), '引用段之后的过程叙述照扫：' + JSON.stringify(tail))
})

test('C-5 白名单走 turn-stopping：evidence 引用回复不再被打回；引用段外夹带过程叙述的回复仍被打回并列出命中类别', () => {
  const w = wiring()
  const s = sessionOf('s-c5-clean')
  const a = agentOf(s)
  w.sessionEvent(s, turnStartEvent(1))
  w.sessionEvent(s, assistantEvent(EVIDENCE_QUOTE_REPLY))
  w.stopping({ agent: a, turn: 1 })
  assert.equal(a.steered.length, 0, 'evidence 引用段含源码路径不再触发打回')
  assert.deepEqual(ledgerRows(w.ledgerFile), [], '无命中不写台账')

  const s2 = sessionOf('s-c5-dirty')
  const a2 = agentOf(s2)
  const dirty = EVIDENCE_QUOTE_REPLY + '\n业务线这次改了缓存淘汰代码、单测 57/57 通过。'
  w.sessionEvent(s2, turnStartEvent(1))
  w.sessionEvent(s2, assistantEvent(dirty))
  w.stopping({ agent: a2, turn: 1 })
  assert.equal(a2.steered.length, 1, '引用段外夹带过程叙述仍应被打回')
  const text = a2.steered[0].content[0].text
  assert.ok(text.includes('测试数量或通过结果') && text.includes('代码改动叙述'), '打回指令带命中类别：' + text.slice(0, 120))
  assert.ok(!text.includes('57/57'), '打回指令不回显被拦片段')
  assert.equal(ledgerRows(w.ledgerFile).at(-1).verdict, 'rewrite-requested')
  w.handle.dispose()
})
