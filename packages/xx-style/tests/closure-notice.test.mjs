// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  wireClosureNotice,
  extractAnchorFromEvent,
  CLOSURE_NOTICE_SECTION,
  CLOSURE_NOTICE_ORDER,
  CLOSURE_NOTICE_MISSING_TEXT,
  CLOSURE_NOTICE_UNCONFIRMED_TEXT,
  CLOSURE_NOTICE_PENDING_TEXT,
  CLOSURE_NOTICE_SELF_DECIDE_SUFFIX,
  PENDING_VERDICT_RE,
  SESSION_EVIDENCE_DIRNAME,
  sessionEvidenceDir,
  askResultConfirmed,
  subagentResultIsReport,
  closureNoticeFor,
  CROSS_REPO_NOTICE_TEXT,
  makeNarrativeDetector,
  _defaultConfirmed,
  unreadPointerNotice,
  isWriteEvent,
} from '../src/closure-notice.mjs'
import { makeCtx, section, tmpDir, ledgerRows } from './_helpers.mjs'
import * as closureNs from '../src/closure-notice.mjs'

test('closure-notice：段名与次序', () => {
  assert.equal(CLOSURE_NOTICE_SECTION, 'xx-style/closure-notice')
  assert.equal(CLOSURE_NOTICE_ORDER, -996.2)
  assert.match(CLOSURE_NOTICE_MISSING_TEXT, /未见交付锚/)
})

test('closure-notice：锚判定是结构判（写类工具 + 证据位路径）', () => {
  const hit = extractAnchorFromEvent({ type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'C:/ws/reports/a.md' }) } })
  assert.ok(hit && hit.tool === 'write')
  assert.ok(extractAnchorFromEvent({ type: 'tool/call', data: { name: 'edit', arguments: JSON.stringify({ file_path: 'C:/ws/revisions.jsonl' }) } }))
  assert.equal(extractAnchorFromEvent({ type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: 'C:/ws/reports/a.md' }) } }), null, '读类不算锚')
  assert.equal(extractAnchorFromEvent({ type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'C:/ws/tmp.txt' }) } }), null, '非证据位不算锚')
  assert.equal(extractAnchorFromEvent(null), null)
})

test('closure-notice：会话外证据目录（%TEMP%/dsh-evidence）同样算锚（教与判同口径）', () => {
  // 教面叫模型把证据写 %TEMP%/dsh-evidence；锚判若不认这个位置，模型照教做仍被判「无锚」，
  // 下一次就会退回往仓库写——两处必须同口径。
  const outside = path.join(sessionEvidenceDir(), 'turn-1.md')
  assert.ok(
    extractAnchorFromEvent({ type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: outside }) } }),
    '会话外证据目录的写应算锚',
  )
  assert.equal(SESSION_EVIDENCE_DIRNAME, 'dsh-evidence')
})

test('closure-notice：子席 turn 结束不触发主会话提示（误报回归）', () => {
  // 场景：主会话整轮从未 turn-stopping，但子席回报后的下一步
  // system 里出现「本轮结束但未见交付锚」——触发源是子席自己的 turn-stopping（ws 同键）。
  // 本测试锁死：子会话（parentSession 在场）的 turn 结束不得给同 ws 的主会话记账。
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx)
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 'child-1', header: { id: 'child-1', parentSession: 's9' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: JSON.stringify({ file_path: 'C:/Temp/probe.mjs' }) } })
  fire('agent/turn-stopping')({ agent: { session: { id: 'child-1', cwd: ws, header: { parentSession: 's9' } } }, turn: 1 })
  assert.equal(spec.text({ agent: { session: { cwd: ws } } }), '', '子席 turn 结束不应让主会话吃到提示')
  // 对照：主会话自己无锚的 turn 结束仍提示（判据未被弱化）
  fire('session/event')({ id: 's9', header: { id: 's9' } }, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: '{}' } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's9', cwd: ws, header: {} } }, turn: 1 })
  assert.ok(spec.text({ agent: { session: { cwd: ws } } }).startsWith(CLOSURE_NOTICE_MISSING_TEXT))
})

test('closure-notice：提示文案点名落位（r3：工作区有 reports/ 才写，否则 %TEMP%/dsh-evidence）', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx)
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 's4' }, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: '{}' } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's4', cwd: ws } }, turn: 1 })
  const out = spec.text({ agent: { session: { cwd: ws } } })
  assert.ok(!out.includes('dsh-evidence'), '不得点名固定子目录（会诱导写死字面路径）')
  assert.ok(out.includes('系统临时目录'), '提示须点名会话外落位')
  assert.ok(out.includes('不往工作区新建'), '提示须写明不往工作区新建证据/台账目录')
})

test('closure-notice：无锚的 turn 结束后提示一次，随后消费为空', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx)
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 's1', header: { id: 's1' } }, { type: 'tool/call', data: { turn: 3, name: 'read', arguments: '{}' } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's1', cwd: ws } }, turn: 3 })
  const ctxArg = { agent: { session: { cwd: ws } } }
  const first = spec.text(ctxArg)
  assert.ok(first.startsWith(CLOSURE_NOTICE_MISSING_TEXT))
  assert.ok(first.includes(path.resolve(ws)))
  assert.equal(spec.text(ctxArg), '', '一次性：消费后不再提示')
})

// ── 闭环判据「有锚」→「有锚 + 对方确认」 ──
// 事件形状照真实宿主转录：tool/call {callId,name,arguments}；tool/result {message:{toolCallId,content,isError},meta}；
// user/message {content,source:{kind}}；assistant/message {message:{content}}。

const mk = () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx)
  return { ws, record, spec: section(record, CLOSURE_NOTICE_SECTION), fire: (name) => record.events.find((e) => e.ev === name).fn }
}
const ev = (session, type, data) => ({ type, data })
const toolCall = (session, turn, callId, name, args) => ({ type: 'tool/call', data: { turn, callId, name, arguments: JSON.stringify(args) } })
const toolResult = (turn, toolCallId, text, { isError = false, meta } = {}) => ({ type: 'tool/result', data: { turn, message: { role: 'tool', toolCallId, content: [{ type: 'text', text }], isError }, meta } })
const userMsg = (turn, kind, text = '回复') => ({ type: 'user/message', data: { turn, content: [{ type: 'text', text }], source: { kind }, role: 'user' } })
// 真宿主形状（隔离宿主实录）：user/message 的 data 只有 content/source/role/id，没有 turn
const userMsgNoTurn = (kind, text = '回复') => ({ type: 'user/message', data: { content: [{ type: 'text', text }], source: { kind }, role: 'user' } })
const turnStart = (turn) => ({ type: 'turn/start', data: { turn } })
const assistantMsg = (turn, text) => ({ type: 'assistant/message', data: { turn, message: { role: 'assistant', content: [{ type: 'text', text }] } } })
const ANCHOR_WRITE = (turn, callId) => toolCall(null, turn, callId, 'write', { file_path: 'C:/ws/reports/x.md' })

const spec0 = (h) => h.spec.text({ agent: { session: { cwd: h.ws } } })

// ---- 跨仓库口径兜底：会话在产品仓库且最后一条回复带工场术语 → 下轮首帧提醒一句；开发仓库不判；急停轮全空 ----
const mkRepo = (role) => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx, { crossRepoNarrative: SHOP_WORDS, classifyRepo: () => ({ root: ws, role, confidence: 'declared', signals: [{ id: 'declared', weight: 0, hit: true, detail: 'stub' }] }) })
  return { ws, record, spec: section(record, CLOSURE_NOTICE_SECTION), fire: (name) => record.events.find((e) => e.ev === name).fn }
}
const SHOP_TALK = '这轮 批次二 结束把结果写进报告。' // 命中测试术语表
// 测试自备术语表：本包不预置任何词条，词表由使用者经 crossRepoNarrative 配置
const SHOP_WORDS = /批次[一二三]|代号\s*[A-Z]\d+/

test('closure-notice 跨仓库口径：产品仓库会话末条带工场术语 → 提醒句在前；无锚句照旧接在后', () => {
  const h = mkRepo('product')
  const S = { id: 'sp', header: { id: 'sp' } }
  h.fire('session/event')(S, assistantMsg(1, SHOP_TALK))
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'sp', cwd: h.ws } }, turn: 1 })
  const out = spec0(h)
  assert.ok(out.startsWith(CROSS_REPO_NOTICE_TEXT), `提醒句须在最前，实得：${out}`)
  assert.ok(out.includes(CLOSURE_NOTICE_MISSING_TEXT + h.ws), '无锚句照旧')
  assert.equal(spec0(h), '', '一次性：消费后为空')
})

test('closure-notice 跨仓库口径：有锚无确认=提醒句+有锚无确认句，有锚有确认=只剩提醒句；开发仓库与未定会话同文本零提醒', () => {
  const p = mkRepo('product')
  p.fire('session/event')({ id: 'sp', header: { id: 'sp' } }, ANCHOR_WRITE(1, 'c1'))
  p.fire('session/event')({ id: 'sp', header: { id: 'sp' } }, assistantMsg(1, SHOP_TALK))
  p.fire('agent/turn-stopping')({ agent: { session: { id: 'sp', cwd: p.ws } }, turn: 1 })
  assert.equal(spec0(p), CROSS_REPO_NOTICE_TEXT + CLOSURE_NOTICE_UNCONFIRMED_TEXT, '有锚无确认：提醒句在前，既有文案原样接后')

  const ok = mkRepo('product')
  ok.fire('session/event')({ id: 'so', header: { id: 'so' } }, ANCHOR_WRITE(1, 'c1'))
  ok.fire('session/event')({ id: 'so', header: { id: 'so' } }, assistantMsg(1, SHOP_TALK))
  ok.fire('session/event')({ id: 'so', header: { id: 'so' } }, userMsg(1, 'user-question-reply', '{"answers":[{"id":"q","selected":["可以"]}]}'))
  ok.fire('agent/turn-stopping')({ agent: { session: { id: 'so', cwd: ok.ws } }, turn: 1 })
  assert.equal(spec0(ok), CROSS_REPO_NOTICE_TEXT, '有锚有确认：既有文案为空，只剩提醒句')

  const d = mkRepo('dev')
  d.fire('session/event')({ id: 'sd', header: { id: 'sd' } }, assistantMsg(1, SHOP_TALK))
  d.fire('agent/turn-stopping')({ agent: { session: { id: 'sd', cwd: d.ws } }, turn: 1 })
  assert.ok(!spec0(d).includes(CROSS_REPO_NOTICE_TEXT), '开发仓库写工场术语是正常的，不提醒（无锚句照旧）')

  const u = mkRepo('unknown')
  u.fire('session/event')({ id: 'su', header: { id: 'su' } }, assistantMsg(1, SHOP_TALK))
  u.fire('agent/turn-stopping')({ agent: { session: { id: 'su', cwd: u.ws } }, turn: 1 })
  assert.ok(!spec0(u).includes(CROSS_REPO_NOTICE_TEXT), '口径未定不判')

  const clean = mkRepo('product')
  clean.fire('session/event')({ id: 'sc', header: { id: 'sc' } }, assistantMsg(1, '把 README 的安装一节补齐了。'))
  clean.fire('agent/turn-stopping')({ agent: { session: { id: 'sc', cwd: clean.ws } }, turn: 1 })
  assert.ok(!spec0(clean).includes(CROSS_REPO_NOTICE_TEXT), '产品仓库干净回复不提醒')
})

test('closure-notice 跨仓库口径：急停轮全空；术语表来自配置（makeNarrativeDetector）', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  let on = true
  wireClosureNotice(ctx, { gate: () => on, crossRepoNarrative: SHOP_WORDS, classifyRepo: () => ({ root: ws, role: 'product', confidence: 'declared', signals: [] }) })
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  record.events.find((e) => e.ev === 'session/event').fn({ id: 'sk', header: { id: 'sk' } }, assistantMsg(1, SHOP_TALK))
  record.events.find((e) => e.ev === 'agent/turn-stopping').fn({ agent: { session: { id: 'sk', cwd: ws } }, turn: 1 })
  assert.ok(spec.text({ agent: { session: { cwd: ws } } }).startsWith(CROSS_REPO_NOTICE_TEXT))
  on = false
  assert.equal(spec.text({ agent: { session: { cwd: ws } } }), '', '急停轮：即便还没消费也返空串')
  const detector = makeNarrativeDetector(SHOP_WORDS)
  assert.equal(detector(SHOP_TALK), true)
  assert.equal(detector('把 README 的安装一节补齐了。'), false)
  // 探测器按配置的正则命中：批次词与「代号+字母数字」两种形态
  for (const tok of ['批次一', '批次三 说明', '代号 Q7', '代号Z9']) assert.equal(detector('这里的 ' + tok + ' 说明'), true, `词表须拦：${tok}`)
  for (const tok of ['批次四', '代号 7', '批']) assert.equal(detector('这里的 ' + tok + ' 说明'), false, `词表不得误拦：${tok}`)
  // 没配术语表 → 兜底关闭：产品仓库里同样的工场术语也不提醒
  const bareWs = tmpDir()
  const bare = makeCtx()
  wireClosureNotice(bare.ctx, { classifyRepo: () => ({ root: bareWs, role: 'product', confidence: 'declared', signals: [] }) })
  const bareSpec = section(bare.record, CLOSURE_NOTICE_SECTION)
  bare.record.events.find((e) => e.ev === 'session/event').fn({ id: 'sb', header: { id: 'sb' } }, assistantMsg(1, SHOP_TALK))
  bare.record.events.find((e) => e.ev === 'agent/turn-stopping').fn({ agent: { session: { id: 'sb', cwd: bareWs } }, turn: 1 })
  assert.ok(!bareSpec.text({ agent: { session: { cwd: bareWs } } }).includes(CROSS_REPO_NOTICE_TEXT), '未配置术语表不提醒')
  assert.equal(makeNarrativeDetector(undefined), null)
  assert.equal(makeNarrativeDetector([]), null)
  assert.equal(makeNarrativeDetector('(['), null)
  assert.equal(makeNarrativeDetector(['甲', '乙'])('说到乙了'), true)
  assert.equal(makeNarrativeDetector(['甲'])('无'), false)
  assert.equal(typeof makeNarrativeDetector('a|b')('x'), 'boolean')
  assert.equal(CROSS_REPO_NOTICE_TEXT.length <= 60, true, '提醒句须短')
})

test('closure-notice：场景一——有锚有确认不提示（六种确认信号各一）', () => {
  const cases = [
    ['ask 得到答案', 'ask_user_question', toolResult(1, 'c9', '{"answers":[{"id":"q","selected":["做"],"custom":"好"}]}')],
    ['ask 非结构化回复', 'ask_user_question', toolResult(1, 'c9', '用户答复：可以')],
    ['子席同步回报', 'subagent', toolResult(1, 'c9', '验收通过', { meta: { kind: 'result' } })],
    ['wait_agent 有新输入', 'wait_agent', toolResult(1, 'c9', '{"timedOut":false}')],
    ['子席结算来信入箱', null, userMsg(1, 'subagent-settled', 'Background subagent agent-1 finished…')],
    ['用户答复提问入箱', null, userMsg(1, 'user-question-reply', '{"answers":[]}')],
    ['子席来信入箱', null, userMsg(1, 'agent-message', 'Agent agent-1 sent a message: 结论')],
  ]
  for (const [label, name, result] of cases) {
    const h = mk()
    const S = { id: 's2', header: { id: 's2' } }
    h.fire('session/event')(S, ANCHOR_WRITE(1, 'c1'))
    if (name) h.fire('session/event')(S, toolCall(null, 1, 'c9', name, {}))
    h.fire('session/event')(S, result)
    h.fire('agent/turn-stopping')({ agent: { session: { id: 's2', cwd: h.ws, header: {} } }, turn: 1 })
    assert.equal(spec0(h), '', label + '：有锚有确认不应提示')
  }
})

test('closure-notice：场景一补——用户消息在本 turn 内且非首条才算确认', () => {
  const only = mk()
  only.fire('session/event')({ id: 'su', header: { id: 'su' } }, ANCHOR_WRITE(1, 'c1'))
  only.fire('session/event')({ id: 'su', header: { id: 'su' } }, userMsg(1, 'user', '本 turn 的提问本身'))
  only.fire('agent/turn-stopping')({ agent: { session: { id: 'su', cwd: only.ws } }, turn: 1 })
  assert.equal(spec0(only).slice(0, 10), CLOSURE_NOTICE_UNCONFIRMED_TEXT.slice(0, 10), '首条用户消息是提问本身，不算确认')

  const second = mk()
  second.fire('session/event')({ id: 'sv', header: { id: 'sv' } }, ANCHOR_WRITE(1, 'c1'))
  second.fire('session/event')({ id: 'sv', header: { id: 'sv' } }, userMsg(1, 'user', '提问本身'))
  second.fire('session/event')({ id: 'sv', header: { id: 'sv' } }, userMsg(1, 'runtime-context', '快照'))
  second.fire('session/event')({ id: 'sv', header: { id: 'sv' } }, userMsg(1, 'user', '中途插话'))
  second.fire('agent/turn-stopping')({ agent: { session: { id: 'sv', cwd: second.ws } }, turn: 1 })
  assert.equal(spec0(second), '', '非首条用户消息算确认')
})

test('closure-notice：真宿主形状——user/message 无 data.turn 且已有 latestTurn → 归入该 turn，认得出对方确认', () => {
  // 真宿主：turn/start 带 turn，随后 user/message 全部不带 turn（data 键仅 content/source/role/id）
  for (const [label, kind] of [['子席结算入箱', 'subagent-settled'], ['用户答复提问入箱', 'user-question-reply'], ['子席来信入箱', 'agent-message']]) {
    const h = mk()
    const S = { id: 's6', header: { id: 's6' } }
    h.fire('session/event')(S, turnStart(1))
    h.fire('session/event')(S, ANCHOR_WRITE(1, 'c1'))
    h.fire('session/event')(S, userMsgNoTurn(kind, '回复内容'))
    h.fire('agent/turn-stopping')({ agent: { session: { id: 's6', cwd: h.ws, header: {} } }, turn: 1 })
    assert.equal(spec0(h), '', label + '：无 turn 的 user/message 也须归账并算确认')
  }
  // 直核 defaultConfirmed：只看本 turn 缓存列表即可认出 user-question-reply
  const cache = new Map([[1, [userMsgNoTurn('user-question-reply', '{"answers":[]}')]]])
  assert.equal(_defaultConfirmed({ turn: 1, cache }), true, 'defaultConfirmed 见 user-question-reply 即 true')
  const bad = new Map([[1, [userMsgNoTurn('runtime-context', '快照')]]])
  assert.equal(_defaultConfirmed({ turn: 1, cache: bad }), false, '运行时快照不算确认')
})

test('closure-notice：真宿主形状——无 turn 且无 latestTurn → 进 pending，下一个带 turn 事件到达后并入该 turn', () => {
  // pending 里有锚：并入后 defaultHasAnchor 可见 → 有锚无确认句
  const h = mk()
  const S = { id: 's7', header: { id: 's7' } }
  h.fire('session/event')(S, { type: 'tool/call', data: { name: 'write', arguments: JSON.stringify({ file_path: 'C:/ws/reports/x.md' }) } })
  h.fire('session/event')(S, turnStart(1))
  h.fire('agent/turn-stopping')({ agent: { session: { id: 's7', cwd: h.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(h), CLOSURE_NOTICE_UNCONFIRMED_TEXT, 'pending 里的写事件并入 turn 1 后算锚')
  // pending 里有确认：并入后 defaultConfirmed 可见 → 段空
  const g = mk()
  const T = { id: 's8', header: { id: 's8' } }
  g.fire('session/event')(T, userMsgNoTurn('subagent-settled', '早到的子席结算'))
  g.fire('session/event')(T, turnStart(1))
  g.fire('session/event')(T, ANCHOR_WRITE(1, 'c1'))
  g.fire('agent/turn-stopping')({ agent: { session: { id: 's8', cwd: g.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(g), '', 'pending 里的确认并入 turn 1 后可见')
})

test('closure-notice：真宿主形状——首条 user 消息不算确认，第二条 user 消息算（无 turn 也按 userSeen 判）', () => {
  const first = mk()
  const S1 = { id: 'su2', header: { id: 'su2' } }
  first.fire('session/event')(S1, turnStart(1))
  first.fire('session/event')(S1, ANCHOR_WRITE(1, 'c1'))
  first.fire('session/event')(S1, userMsgNoTurn('user', '本 turn 的提问本身'))
  first.fire('agent/turn-stopping')({ agent: { session: { id: 'su2', cwd: first.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(first), CLOSURE_NOTICE_UNCONFIRMED_TEXT, '首条用户消息是提问本身，不算确认')
  const second = mk()
  const S2 = { id: 'sv2', header: { id: 'sv2' } }
  second.fire('session/event')(S2, turnStart(1))
  second.fire('session/event')(S2, ANCHOR_WRITE(1, 'c1'))
  second.fire('session/event')(S2, userMsgNoTurn('user', '本 turn 的提问本身'))
  second.fire('session/event')(S2, userMsgNoTurn('runtime-context', '快照'))
  second.fire('session/event')(S2, userMsgNoTurn('user', '中途插话'))
  second.fire('agent/turn-stopping')({ agent: { session: { id: 'sv2', cwd: second.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(second), '', '非首条用户消息算确认')
})

test('closure-notice：真宿主形状——带 turn 事件照旧；新 turn 开始后无 turn 事件归新 turn，不串旧 turn', () => {
  const h = mk()
  const S = { id: 'sT', header: { id: 'sT' } }
  // turn 1：无 turn 的两条 user 消息（提问 + 插话）→ 确认
  h.fire('session/event')(S, turnStart(1))
  h.fire('session/event')(S, ANCHOR_WRITE(1, 'c1'))
  h.fire('session/event')(S, userMsgNoTurn('user', '提问1'))
  h.fire('session/event')(S, userMsgNoTurn('user', '插话1'))
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'sT', cwd: h.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(h), '', 'turn 1 有插话确认')
  // turn 2：新 turn 的 user/message 无 turn，但只算新 turn 的提问 → 不继承 turn 1 的确认
  h.fire('session/event')(S, turnStart(2))
  h.fire('session/event')(S, ANCHOR_WRITE(2, 'c2'))
  h.fire('session/event')(S, userMsgNoTurn('user', '提问2'))
  h.fire('session/event')(S, userMsg(2, 'runtime-context', '快照'))
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'sT', cwd: h.ws, header: {} } }, turn: 2 })
  assert.equal(spec0(h), CLOSURE_NOTICE_UNCONFIRMED_TEXT, '新 turn 的首次 user 消息不算确认（按新 turn 计数）')
  // 旧路径回归：带 data.turn 的事件归账不变
  const g = mk()
  const T = { id: 'sOld', header: { id: 'sOld' } }
  g.fire('session/event')(T, ANCHOR_WRITE(1, 'c1'))
  g.fire('session/event')(T, userMsg(1, 'user-question-reply', '{"answers":[{"id":"q","selected":["可以"]}]}'))
  g.fire('agent/turn-stopping')({ agent: { session: { id: 'sOld', cwd: g.ws, header: {} } }, turn: 1 })
  assert.equal(spec0(g), '', '带 turn 事件路径不回归')
})

test('closure-notice：场景二——有锚无确认提醒（含「写需决策 + 落台账」盲区原形）', () => {
  const h = mk()
  h.fire('session/event')({ id: 's5', header: { id: 's5' } }, { type: 'tool/call', data: { turn: 2, callId: 'c1', name: 'pwsh', arguments: JSON.stringify({ command: 'Add-Content revisions.jsonl 需决策一行' }) } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 's5', cwd: h.ws } }, turn: 2 })
  const out = h.spec.text({ agent: { session: { cwd: h.ws } } })
  assert.equal(out, CLOSURE_NOTICE_UNCONFIRMED_TEXT, '有锚无确认：整段=有锚无确认句')
  assert.equal(h.spec.text({ agent: { session: { cwd: h.ws } } }), '', '一次性：消费后为空')
})

test('closure-notice：不算确认的假信号（12 例）', () => {
  const cases = [
    ['ask 超时 pending', 'ask_user_question', toolResult(1, 'c9', '{"pending":true,"callId":"c9","message":"…"}')],
    ['ask 全跳过', 'ask_user_question', toolResult(1, 'c9', '{"answers":[{"id":"q","selected":[],"custom":""}]}')],
    ['ask 结果出错', 'ask_user_question', toolResult(1, 'c9', '{"answers":[{"id":"q","selected":["a"]}]}', { isError: true })],
    ['wait_agent 超时', 'wait_agent', toolResult(1, 'c9', '{"timedOut":true}')],
    ['wait_agent 结果出错', 'wait_agent', toolResult(1, 'c9', '{"timedOut":false}', { isError: true })],
    ['子席激活回执', 'subagent', toolResult(1, 'c9', 'started subagent agent-1', { meta: { kind: 'activation' } })],
    ['子席空回报', 'subagent', toolResult(1, 'c9', '')],
    ['普通工具成功', 'read', toolResult(1, 'c9', 'ok')],
    ['只有调用没有结果', 'subagent', null],
    ['运行时快照消息', null, userMsg(1, 'runtime-context', 'snapshot')],
    ['技能目录消息', null, userMsg(1, 'skill-catalog', 'catalog')],
    ['时间上下文消息', null, userMsg(1, 'time-context', 'time')],
  ]
  for (const [label, name, result] of cases) {
    const h = mk()
    const S = { id: 'sn', header: { id: 'sn' } }
    h.fire('session/event')(S, ANCHOR_WRITE(1, 'c-anchor'))
    if (name) h.fire('session/event')(S, toolCall(null, 1, 'c9', name, {}))
    if (result) h.fire('session/event')(S, result)
    h.fire('agent/turn-stopping')({ agent: { session: { id: 'sn', cwd: h.ws } }, turn: 1 })
    assert.equal(spec0(h), CLOSURE_NOTICE_UNCONFIRMED_TEXT, label + '：不算确认')
  }
})

test('closure-notice：场景三——候裁收尾且无确认 → 专项文案（优先于有锚句）', () => {
  const h = mk()
  h.fire('session/event')({ id: 'sp', header: { id: 'sp' } }, ANCHOR_WRITE(1, 'c1'))
  h.fire('session/event')({ id: 'sp', header: { id: 'sp' } }, assistantMsg(1, '我先做到这一步。'))
  h.fire('session/event')({ id: 'sp', header: { id: 'sp' } }, assistantMsg(1, '证据已落台账。需决策：是否发布，请裁。'))
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'sp', cwd: h.ws } }, turn: 1 })
  assert.equal(spec0(h), CLOSURE_NOTICE_PENDING_TEXT, '候裁收尾专项文案')
  // 候裁字样在非末条 assistant 文本 → 不算候裁收尾
  const g = mk()
  g.fire('session/event')({ id: 'sq', header: { id: 'sq' } }, ANCHOR_WRITE(1, 'c1'))
  g.fire('session/event')({ id: 'sq', header: { id: 'sq' } }, assistantMsg(1, '需决策：X'))
  g.fire('session/event')({ id: 'sq', header: { id: 'sq' } }, assistantMsg(1, '已自决，继续做。'))
  g.fire('agent/turn-stopping')({ agent: { session: { id: 'sq', cwd: g.ws } }, turn: 1 })
  assert.equal(spec0(g), CLOSURE_NOTICE_UNCONFIRMED_TEXT, '只看最后一条 assistant 文本')
  // 候裁收尾但已有确认 → 不提示
  const k = mk()
  k.fire('session/event')({ id: 'sr', header: { id: 'sr' } }, ANCHOR_WRITE(1, 'c1'))
  k.fire('session/event')({ id: 'sr', header: { id: 'sr' } }, assistantMsg(1, '候你裁。'))
  k.fire('session/event')({ id: 'sr', header: { id: 'sr' } }, userMsg(1, 'user', '提问'))
  k.fire('session/event')({ id: 'sr', header: { id: 'sr' } }, userMsg(1, 'user', '裁：做'))
  k.fire('agent/turn-stopping')({ agent: { session: { id: 'sr', cwd: k.ws } }, turn: 1 })
  assert.equal(spec0(k), '')
})

test('closure-notice：文案——无锚原句保留并追加同一后缀；两条文案 ≤120 码点且无外部商标词', () => {
  const h = mk()
  h.fire('session/event')({ id: 'sm', header: { id: 'sm' } }, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: '{}' } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'sm', cwd: h.ws } }, turn: 1 })
  const out = spec0(h)
  assert.ok(out.startsWith(CLOSURE_NOTICE_MISSING_TEXT + path.resolve(h.ws)), '无锚：原句 + 工作区路径')
  assert.ok(out.endsWith(CLOSURE_NOTICE_SELF_DECIDE_SUFFIX), '无锚：句尾是同一后缀')
  assert.ok(CLOSURE_NOTICE_UNCONFIRMED_TEXT.endsWith(CLOSURE_NOTICE_SELF_DECIDE_SUFFIX), '有锚无确认句尾是同一后缀')
  assert.ok(!out.includes('dsh-evidence'), '不得点名固定子目录')
  assert.ok(out.includes('系统临时目录') && out.includes('不往工作区新建'), '原落位指路保留')
  // 文案只含中文与必要的少量 ASCII 词（X / Y / deferred-question），不含其它外部专名
  const allowedAscii = new Set(['X', 'Y', 'Z', 'deferred-question'])
  for (const [label, t] of [['有锚无确认', CLOSURE_NOTICE_UNCONFIRMED_TEXT], ['候裁专项', CLOSURE_NOTICE_PENDING_TEXT]]) {
    assert.ok([...t].length <= 120, label + ' 文案 ≤120 码点，实为 ' + [...t].length)
    for (const w of t.match(/[A-Za-z][A-Za-z0-9-]*/g) ?? []) assert.ok(allowedAscii.has(w), label + ' 含预期外加词：' + w)
  }
  for (const w of ['候裁', '候批', '需决策', '请裁', '待批', '由你定', '候你裁']) assert.ok(PENDING_VERDICT_RE.test('X' + w + 'Y'), '候裁字样 ' + w)
})

test('closure-notice：纯函数——ask 结果 / 子席回执 / 三选一文案', () => {
  assert.equal(askResultConfirmed('{"answers":[{"id":"q","selected":["a"]}]}'), true)
  assert.equal(askResultConfirmed('{"answers":[{"id":"q","selected":[],"custom":"自填"}]}'), true)
  assert.equal(askResultConfirmed('{"answers":[{"id":"q","selected":[],"custom":""}]}'), false, '全跳过')
  assert.equal(askResultConfirmed('{"pending":true}'), false, '超时')
  assert.equal(askResultConfirmed(''), false, '空')
  assert.equal(askResultConfirmed('nonsense'), true, '非结构化非空=有回复')
  assert.equal(subagentResultIsReport('started subagent agent-1'), false, '激活回执')
  assert.equal(subagentResultIsReport('结论：通过', { kind: 'activation' }), false, 'meta 标激活')
  assert.equal(subagentResultIsReport('结论：通过'), true)
  assert.equal(subagentResultIsReport(''), false)
  const M = '原句'
  assert.equal(closureNoticeFor({ anchor: true, confirmed: true, pendingVerdict: false }, M), '')
  assert.equal(closureNoticeFor({ anchor: true, confirmed: false, pendingVerdict: false }, M), CLOSURE_NOTICE_UNCONFIRMED_TEXT)
  assert.equal(closureNoticeFor({ anchor: false, confirmed: false, pendingVerdict: false }, M), M)
  assert.equal(closureNoticeFor({ anchor: true, confirmed: false, pendingVerdict: true }, M), CLOSURE_NOTICE_PENDING_TEXT)
  assert.equal(closureNoticeFor({ anchor: true, confirmed: true, pendingVerdict: true }, M), '')
})

test('closure-notice：gate 命中 → 段文本返空串（热急停）', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  let enabled = false
  wireClosureNotice(ctx, { gate: () => enabled })
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 's3' }, { type: 'tool/call', data: { turn: 2, name: 'read', arguments: '{}' } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's3', cwd: ws } }, turn: 2 })
  assert.equal(spec.text({ agent: { session: { cwd: ws } } }), '')
  enabled = true
  assert.ok(spec.text({ agent: { session: { cwd: ws } } }).startsWith(CLOSURE_NOTICE_MISSING_TEXT))
})

test('closure-notice：无 ctx.on 仍注册段并返回 disposer', () => {
  const { ctx } = makeCtx()
  delete ctx.on
  const dispose = wireClosureNotice(ctx)
  assert.equal(typeof dispose, 'function')
  dispose()
})

// ── 写前必读收尾核（输出端兜底：本轮有写 ∧ 清单仍有未读 → 提醒一句；只提醒不拦截）──
const POINTER = 'C:/work/docs/origin.md'

test('写前必读收尾核：本轮有写且清单未读 → 提醒句在前，闭环句照旧接后；随后不重复', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx, { readAudit: () => ({ required: [], read: [], unread: [POINTER] }) })
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 's7', header: { id: 's7' } }, { type: 'tool/call', data: { turn: 1, name: 'edit', arguments: JSON.stringify({ file_path: 'C:/ws/src/a.mjs' }) } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's7', cwd: ws } }, turn: 1 })
  const ctxArg = { agent: { session: { cwd: ws } } }
  const out = spec.text(ctxArg)
  assert.ok(out.startsWith(`本轮写了但未读 ${POINTER}（工单点名必读）：下一轮先 read 它再继续写。`), '未读提醒在最前：' + out)
  assert.ok(out.includes(CLOSURE_NOTICE_MISSING_TEXT), '闭环句照旧（写不在证据位=无锚）')
  assert.equal(spec.text(ctxArg), '', '一次性消费')
})

test('写前必读收尾核：有锚有确认（闭环句为空）时未读提醒仍单独出现', () => {
  const ws = tmpDir()
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx, { readAudit: () => ({ unread: [POINTER] }) })
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  fire('session/event')({ id: 's8', header: { id: 's8' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: JSON.stringify({ file_path: 'C:/ws/reports/a.md' }) } })
  fire('session/event')({ id: 's8', header: { id: 's8' } }, { type: 'user/message', data: { turn: 1, content: 'ok', source: { kind: 'subagent-settled' } } })
  fire('agent/turn-stopping')({ agent: { session: { id: 's8', cwd: ws } }, turn: 1 })
  const out = spec.text({ agent: { session: { cwd: ws } } })
  assert.equal(out, `本轮写了但未读 ${POINTER}（工单点名必读）：下一轮先 read 它再继续写。`)
})

test('写前必读收尾核：本轮无写 / 清单已读 / 无清单 / 无审计面 / 子席 turn → 不提醒', () => {
  let auditResult = { unread: [POINTER] }
  const mk2 = () => {
    const ws = tmpDir()
    const { ctx, record } = makeCtx()
    wireClosureNotice(ctx, { readAudit: () => auditResult })
    return { ws, record, spec: section(record, CLOSURE_NOTICE_SECTION), fire: (n) => record.events.find((e) => e.ev === n).fn }
  }
  // 本轮只读没写
  let h = mk2()
  h.fire('session/event')({ id: 'a', header: { id: 'a' } }, { type: 'tool/call', data: { turn: 1, name: 'read', arguments: '{}' } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'a', cwd: h.ws } }, turn: 1 })
  assert.ok(!h.spec.text({ agent: { session: { cwd: h.ws } } }).includes('本轮写了但未读'), '无写不提醒')
  // 清单已读
  auditResult = { unread: [] }
  h = mk2()
  h.fire('session/event')({ id: 'b', header: { id: 'b' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: '{}' } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'b', cwd: h.ws } }, turn: 1 })
  assert.ok(!h.spec.text({ agent: { session: { cwd: h.ws } } }).includes('本轮写了但未读'), '已读不提醒')
  // 无清单（audit=null）
  auditResult = null
  h = mk2()
  h.fire('session/event')({ id: 'c', header: { id: 'c' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: '{}' } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'c', cwd: h.ws } }, turn: 1 })
  assert.ok(!h.spec.text({ agent: { session: { cwd: h.ws } } }).includes('本轮写了但未读'), '无清单不提醒')
  // 无审计面（权限包未装）
  const ws4 = tmpDir()
  const { ctx: c4, record: r4 } = makeCtx()
  wireClosureNotice(c4)
  const s4 = section(r4, CLOSURE_NOTICE_SECTION)
  const f4 = (n) => r4.events.find((e) => e.ev === n).fn
  f4('session/event')({ id: 'd', header: { id: 'd' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: '{}' } })
  f4('agent/turn-stopping')({ agent: { session: { id: 'd', cwd: ws4 } }, turn: 1 })
  assert.ok(!s4.text({ agent: { session: { cwd: ws4 } } }).includes('本轮写了但未读'), '无审计面不提醒')
  // 子席 turn 不记到主会话
  auditResult = { unread: [POINTER] }
  h = mk2()
  h.fire('session/event')({ id: 'child', header: { id: 'child', parentSession: 'p' } }, { type: 'tool/call', data: { turn: 1, name: 'write', arguments: '{}' } })
  h.fire('agent/turn-stopping')({ agent: { session: { id: 'child', cwd: h.ws, header: { parentSession: 'p' } } }, turn: 1 })
  assert.equal(h.spec.text({ agent: { session: { cwd: h.ws } } }), '', '子席 turn 不提醒主会话')
})

test('纯函数：unreadPointerNotice 最多列三条并带「等」；isWriteEvent 结构判', () => {
  assert.equal(unreadPointerNotice([]), '')
  assert.equal(unreadPointerNotice(null), '')
  assert.equal(unreadPointerNotice(['a.md']), '本轮写了但未读 a.md（工单点名必读）：下一轮先 read 它再继续写。')
  assert.match(unreadPointerNotice(['a', 'b', 'c', 'd']), /^本轮写了但未读 a、b、c等（工单点名必读）/)
  assert.equal(isWriteEvent({ type: 'tool/call', data: { name: 'pwsh' } }), true)
  assert.equal(isWriteEvent({ type: 'command/run' }), true)
  assert.equal(isWriteEvent({ type: 'tool/call', data: { name: 'read' } }), false)
  assert.equal(isWriteEvent(null), false)
  assert.equal([...unreadPointerNotice(['C:/x/y.md'])].length <= 120, true)
})

// ── 任务级闭环（todo/write 结构判据）+ turn-stopping 同回合 steer 续做 ──
// 宿主契约（dsh-tool-todo）：每次成功 todo_write → session.append('todo/write', { todos })，
// 元素 {content, status}，status ∈ pending|in_progress|completed；turn/start 清空投影。
const todoWrite = (session, todos) => ({ type: 'todo/write', data: { todos } })
const mkContinue = (opts = {}) => {
  const ws = tmpDir()
  const ledgerFile = path.join(tmpDir(), 'closure-continue.jsonl')
  const { ctx, record } = makeCtx()
  wireClosureNotice(ctx, { ledgerFile, ...(opts.cfg ?? {}) })
  const spec = section(record, CLOSURE_NOTICE_SECTION)
  const fire = (name) => record.events.find((e) => e.ev === name).fn
  const steered = []
  const sid = opts.sid ?? 's-cont'
  const agent = { session: { id: sid, cwd: ws, header: {} }, steer: (m) => steered.push(m) }
  const S = { id: sid, header: { id: sid } }
  return { ws, ledgerFile, fire, spec, steered, agent, S, text: () => spec.text({ agent: { session: { cwd: ws } } }) }
}
const seedOpenA = (h) => {
  // 3 项 todo 只完成 A；写证据档 + 子席回报「A 完成」（旧口径 confirmed=true）
  h.fire('session/event')(h.S, turnStart(1))
  h.fire('session/event')(h.S, todoWrite(h.S, [
    { content: 'A', status: 'completed' },
    { content: 'B', status: 'pending' },
    { content: 'C', status: 'pending' },
  ]))
  h.fire('session/event')(h.S, ANCHOR_WRITE(1, 'c1'))
  h.fire('session/event')(h.S, toolCall(null, 1, 'c2', 'subagent', {}))
  h.fire('session/event')(h.S, toolResult(1, 'c2', '子席回报：A 完成'))
}

test('closure-continue 红测1：todo 尚有未完成项 + 有锚 + 子席回报 → 旧版放行，新版同回合 steer 继续（中性终报也触发）', () => {
  const h = mkContinue()
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, 'A 做完了，就到这里。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, '旧版：有锚+子席回报即判闭环、不 steer（实得 0）；新版：todo 仍有 B/C 未完成，必须同回合 steer 拉回')
  const m = h.steered[0]
  assert.equal(m.role, 'user')
  assert.ok(Array.isArray(m.content) && typeof m.content[0]?.text === 'string')
  assert.match(m.source.kind, /^xx-style-/)
  assert.notEqual(m.source.kind, 'user')
  assert.equal(m.source.kind, 'xx-style-closure-continue')
  assert.equal(m.source.form, 'notice')
  assert.match(String(m.id), /^[0-9a-f-]{36}$/)
  const t = m.content[0].text
  assert.ok(t.includes('B') && t.includes('C'), '未完成项原文来自数据：' + t)
  assert.ok(/未完成|未闭环/.test(t), '继续语义锚：任务未闭环')
  assert.ok(/继续|现在做|直接做/.test(t), '继续/现在做锚')
  assert.ok(!t.includes('A'), '已完成项不得列为未完成：' + t)
  assert.equal(h.text(), '', 'steer 正文已给模型，紧接的段文本不得重复灌入')
  assert.equal(h.text(), '', '消费后仍为空')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1, '降级/续做各记一行台账')
  assert.equal(rows[0].kind, 'xx-style-closure-continue')
  assert.equal(rows[0].verdict, 'stage-open-continued')
  assert.deepEqual(rows[0].reasons, ['todo-open'], '中性终报不记 completion-claim')
  assert.equal(rows[0].continued, true)
  assert.deepEqual(rows[0].items, ['B', 'C'])
})

test('closure-continue 红测2：todo 未完成却宣布「全部完成，任务已闭环」→ 旧版静默放行，新版打回并收回完成宣告', () => {
  const h = mkContinue({ sid: 's-claim' })
  h.fire('session/event')(h.S, turnStart(1))
  h.fire('session/event')(h.S, todoWrite(h.S, [
    { content: 'A', status: 'completed' },
    { content: 'B', status: 'in_progress' },
  ]))
  h.fire('session/event')(h.S, ANCHOR_WRITE(1, 'c1'))
  h.fire('session/event')(h.S, toolCall(null, 1, 'c2', 'ask_user_question', {}))
  h.fire('session/event')(h.S, toolResult(1, 'c2', '{"answers":[{"id":"q","selected":["继续做"],"custom":""}]}'))
  h.fire('session/event')(h.S, assistantMsg(1, '全部完成，任务已闭环，B 也已完成。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, '旧版：有锚+ask 回答即 confirmed → 空串放行、steer 0；新版：B 仍 in_progress 必须打回')
  const t = h.steered[0].content[0].text
  assert.ok(t.includes('B'), '未完成项原文：' + t)
  assert.ok(t.includes('in_progress'), '未完成项状态：' + t)
  assert.ok(/收回|不得|不许/.test(t), '打回语义锚（收回/不得）')
  assert.ok(/阶段完成|阶段措辞/.test(t), '两级措辞锚（阶段完成/阶段措辞）')
  assert.ok(!t.includes('你还差 Y'), '不得只说有锚无确认旧句')
  assert.ok(!t.includes('A'), '已完成项不得列为未完成')
  assert.equal(h.text(), '')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'premature-claim-deflected')
  assert.ok(rows[0].reasons.includes('todo-open'))
  assert.ok(rows[0].reasons.includes('completion-claim'))
})

test('closure-continue：阶段措辞合法——「阶段一完成」「已完成步骤 1」不被打回，仍按 STAGE_OPEN 续做', () => {
  for (const wording of ['阶段一完成，A 已完成，证据已落盘。', '阶段完成：已完成步骤 1（A）；等 B、C。', '阶段完成：已做 A；等子席回报；到达后继续。']) {
    const h = mkContinue()
    seedOpenA(h)
    h.fire('session/event')(h.S, assistantMsg(1, wording))
    h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
    assert.equal(h.steered.length, 1, '未闭环照旧 steer：' + wording)
    const t = h.steered[0].content[0].text
    assert.ok(/未完成|未闭环/.test(t), '继续语义锚')
    assert.ok(!/收回|打回/.test(t), '阶段措辞不得被当成提前宣布完成打回：' + wording)
    const rows = ledgerRows(h.ledgerFile)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, 'stage-open-continued')
    assert.deepEqual(rows[0].reasons, ['todo-open'])
  }
})

test('closure-continue：旧口径确认信号不再 sufficient——七种「对方开口」信号 + 一条未完成 todo 均须 steer', () => {
  const cases = [
    ['ask 得到答案', 'ask_user_question', toolResult(1, 'c9', '{"answers":[{"id":"q","selected":["做"],"custom":"好"}]}')],
    ['ask 非结构化回复', 'ask_user_question', toolResult(1, 'c9', '用户答复：可以')],
    ['子席同步回报', 'subagent', toolResult(1, 'c9', '验收通过', { meta: { kind: 'result' } })],
    ['wait_agent 有新输入', 'wait_agent', toolResult(1, 'c9', '{"timedOut":false}')],
    ['子席结算来信入箱', null, userMsg(1, 'subagent-settled', 'Background subagent agent-1 finished…')],
    ['用户答复提问入箱', null, userMsg(1, 'user-question-reply', '{"answers":[]}')],
    ['子席来信入箱', null, userMsg(1, 'agent-message', 'Agent agent-1 sent a message: 结论')],
  ]
  for (const [label, name, result] of cases) {
    const h = mkContinue()
    h.fire('session/event')(h.S, turnStart(1))
    h.fire('session/event')(h.S, todoWrite(h.S, [{ content: 'B', status: 'pending' }]))
    h.fire('session/event')(h.S, ANCHOR_WRITE(1, 'c1'))
    if (name) h.fire('session/event')(h.S, toolCall(null, 1, 'c9', name, {}))
    h.fire('session/event')(h.S, result)
    h.fire('session/event')(h.S, assistantMsg(1, '好了。'))
    h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
    assert.equal(h.steered.length, 1, label + '：有锚有确认但 todo 有未完成项 → 不再放行，必须 steer')
    assert.ok(h.steered[0].content[0].text.includes('B'), label + '：列出未完成项')
    assert.equal(h.text(), '', label + '：steer 后段文本为空')
  }
})

test('closure-continue：同 turn 第二次 stopping → 预算=1 不再 steer，段文本给 STAGE_OPEN（不沉默放行）', () => {
  const h = mkContinue()
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, 'A 做完了，就到这里。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1)
  assert.equal(h.text(), '')
  // 被拉回后模型仍停在阶段报告（B/C 仍未完成）
  h.fire('session/event')(h.S, assistantMsg(1, '阶段完成：已做 A；等子席回报 B、C；到达后继续。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, '预算 1 次/turn：第二次 stopping 不得再 steer')
  const out = h.text()
  assert.ok(out.length > 0, '预算用尽不得沉默：段文本须给 STAGE_OPEN 提醒')
  assert.ok(/未完成|未闭环/.test(out), 'STAGE_OPEN 语义锚：' + out)
  assert.ok(out.includes('B') && out.includes('C'), 'STAGE_OPEN 仍列出未完成项原文')
  assert.ok(!out.includes('A'), '已完成项不得列为未完成')
  assert.ok(!/收回|打回/.test(out), '阶段措辞不按提前宣布完成打回')
  assert.equal(h.text(), '', '一次性消费')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].verdict, 'stage-open-budget-exhausted')
  assert.equal(rows[1].continued, false)
  assert.deepEqual(rows[1].reasons, ['todo-open'])
})

test('closure-continue 对照：todo 全 completed + 有锚 + 子席回报 → 真闭环：不 steer、段文本空', () => {
  const h = mkContinue()
  h.fire('session/event')(h.S, turnStart(1))
  h.fire('session/event')(h.S, todoWrite(h.S, [
    { content: 'A', status: 'completed' },
    { content: 'B', status: 'completed' },
  ]))
  h.fire('session/event')(h.S, ANCHOR_WRITE(1, 'c1'))
  h.fire('session/event')(h.S, toolCall(null, 1, 'c2', 'subagent', {}))
  h.fire('session/event')(h.S, toolResult(1, 'c2', '验收通过', { meta: { kind: 'result' } }))
  h.fire('session/event')(h.S, assistantMsg(1, '全部完成，任务已闭环。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 0, '真闭环不得误拦（防「见完成就 steer」过拟合）')
  assert.equal(h.text(), '', '真闭环段文本为空')
  assert.equal(ledgerRows(h.ledgerFile).length, 0, '放行不记续做台账')
})

test('closure-continue 对照：todo 全 completed 但缺确认 / 缺锚 → 旧 UNCONFIRMED / MISSING 文案，不 steer', () => {
  // 全 completed + 有锚 + 无确认 → UNCONFIRMED_TEXT
  const a = mkContinue()
  a.fire('session/event')(a.S, turnStart(1))
  a.fire('session/event')(a.S, todoWrite(a.S, [{ content: 'A', status: 'completed' }]))
  a.fire('session/event')(a.S, ANCHOR_WRITE(1, 'c1'))
  a.fire('session/event')(a.S, assistantMsg(1, '全部完成，任务已闭环。'))
  a.fire('agent/turn-stopping')({ agent: a.agent, turn: 1 })
  assert.equal(a.steered.length, 0, '全 completed 缺确认：不 steer')
  assert.ok(a.text().startsWith(CLOSURE_NOTICE_UNCONFIRMED_TEXT))
  // 全 completed + 无锚 + 有确认 → MISSING_TEXT + 工作区路径
  const b = mkContinue()
  b.fire('session/event')(b.S, turnStart(1))
  b.fire('session/event')(b.S, todoWrite(b.S, [{ content: 'A', status: 'completed' }]))
  b.fire('session/event')(b.S, userMsg(1, 'user-question-reply', '{"answers":[{"id":"q","selected":["好"]}]}'))
  b.fire('session/event')(b.S, assistantMsg(1, '全部完成，任务已闭环。'))
  b.fire('agent/turn-stopping')({ agent: b.agent, turn: 1 })
  assert.equal(b.steered.length, 0, '全 completed 无锚：不 steer')
  assert.ok(b.text().startsWith(CLOSURE_NOTICE_MISSING_TEXT + path.resolve(b.ws)))
})

test('closure-continue 对照：本轮无 todo/write（taskKnown=false）→ 旧口径、不 steer（纯问答/小任务零误拦）', () => {
  const h = mkContinue()
  h.fire('session/event')(h.S, turnStart(1))
  h.fire('session/event')(h.S, toolCall(null, 1, 'c1', 'read', {}))
  h.fire('session/event')(h.S, assistantMsg(1, '全部完成，任务已闭环。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 0, '无 todo 不 steer（即使终报含完成字样）')
  assert.ok(h.text().startsWith(CLOSURE_NOTICE_MISSING_TEXT + path.resolve(h.ws)), '旧 MISSING 文案不变')
  assert.equal(ledgerRows(h.ledgerFile).length, 0)
})

test('closure-continue：turn 2 不写 todo 只问小问题 → 不继承 turn 1 的清单、不 steer', () => {
  const h = mkContinue()
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, 'A 做完了，就到这里。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, 'turn 1 未闭环先拉回一次')
  assert.equal(h.text(), '')
  // turn 2：新 turn 清空清单投影；模型不写 todo，只答一个小问题
  h.fire('session/event')(h.S, turnStart(2))
  h.fire('session/event')(h.S, userMsgNoTurn('user', '顺便问下：今天是星期几？'))
  h.fire('session/event')(h.S, assistantMsg(2, '星期六。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 2 })
  assert.equal(h.steered.length, 1, 'turn 2 无 todo/write → taskKnown=false → 不 steer')
  const out = h.text()
  assert.ok(out.startsWith(CLOSURE_NOTICE_MISSING_TEXT + path.resolve(h.ws)), 'turn 2 走旧口径：' + out)
  assert.ok(!out.includes('（pending）') && !out.includes('（in_progress）'), '不得把 turn 1 清单带到 turn 2：' + out)
  assert.ok(!out.includes('任务未闭环：上一轮'), 'turn 2 不得出 STAGE_OPEN 清单文案')
})

test('closure-continue 降级：无 steer 通道 → 不抛错，保存 STAGE_OPEN 文案留待下次组装 + 台账 no-steer-channel', () => {
  const h = mkContinue()
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, '全部完成，任务已闭环。'))
  const noSteer = { session: h.agent.session }
  assert.doesNotThrow(() => h.fire('agent/turn-stopping')({ agent: noSteer, turn: 1 }))
  const out = h.text()
  assert.ok(out.length > 0, '无通道也不得沉默（旧版实得空串）')
  assert.ok(/未完成|未闭环/.test(out), 'STAGE_OPEN 语义锚：' + out)
  assert.ok(out.includes('B') && out.includes('C'))
  assert.equal(h.text(), '', '一次性消费')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'stage-open-no-steer-channel')
  assert.equal(rows[0].continued, false)
  assert.ok(rows[0].reasons.includes('todo-open'))
  assert.ok(rows[0].reasons.includes('completion-claim'), '打回语气未送达，但台账仍记完成宣告原因')
})

test('closure-continue 降级：steer 抛错 → 吞错不阻塞回合，保存 STAGE_OPEN 文案 + 台账 steer-error', () => {
  const h = mkContinue()
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, 'A 做完了，就到这里。'))
  const bad = { session: h.agent.session, steer: () => { throw new Error('steer-boom') } }
  assert.doesNotThrow(() => h.fire('agent/turn-stopping')({ agent: bad, turn: 1 }))
  const out = h.text()
  assert.ok(out.length > 0)
  assert.ok(/未完成|未闭环/.test(out))
  assert.ok(out.includes('B') && out.includes('C'))
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'stage-open-steer-error')
  assert.equal(rows[0].continued, false)
  assert.ok(String(rows[0].error).includes('steer-boom'))
})

test('closure-continue 降级：急停闸关（gate=false）→ 不 steer、段文本空、台账记 gate-off', () => {
  const h = mkContinue({ cfg: { gate: () => false } })
  seedOpenA(h)
  h.fire('session/event')(h.S, assistantMsg(1, 'A 做完了，就到这里。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 0, '急停闸关：不通过 steer 绕闸')
  assert.equal(h.text(), '', '急停闸关：段文本也返空')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'stage-open-gate-off')
})

test('closure-continue 纯函数：extractTodosFromTurn 取本 turn 最新快照；evaluateClosure 判定矩阵', () => {
  assert.equal(typeof closureNs.extractTodosFromTurn, 'function')
  assert.equal(typeof closureNs.evaluateClosure, 'function')
  const old = todoWrite(null, [{ content: '旧', status: 'pending' }])
  const latest = todoWrite(null, [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }])
  const r = closureNs.extractTodosFromTurn([turnStart(1), old, latest])
  assert.equal(r.taskKnown, true)
  assert.deepEqual(r.todos, [{ content: 'A', status: 'completed' }, { content: 'B', status: 'in_progress' }], '最新一条 todo/write 胜出')
  assert.equal(closureNs.extractTodosFromTurn([turnStart(1), toolCall(null, 1, 'c1', 'read', {})]).taskKnown, false, '无 todo/write → taskKnown=false')
  // turn/start 清空投影：turn/start 之后的旧清单不算；只有其后的 todo/write 才算
  assert.equal(closureNs.extractTodosFromTurn([old, turnStart(2)]).taskKnown, false, 'turn/start 清空投影')
  assert.equal(closureNs.extractTodosFromTurn([todoWrite(null, [])]).taskKnown, false, '空清单按无任务清单处理')
  // 纯函数矩阵
  const open = [{ content: 'B', status: 'in_progress' }]
  let p = closureNs.evaluateClosure({ anchor: true, confirmed: true, pendingVerdict: false, taskKnown: true, openItems: open, claim: false })
  assert.equal(p.verdict, 'stage-open'); assert.equal(p.needContinue, true); assert.deepEqual(p.reasons, ['todo-open'])
  p = closureNs.evaluateClosure({ anchor: true, confirmed: true, pendingVerdict: false, taskKnown: true, openItems: open, claim: true })
  assert.equal(p.verdict, 'premature-claim'); assert.equal(p.needContinue, true); assert.deepEqual(p.reasons, ['todo-open', 'completion-claim']); assert.ok(p.notice.includes('B'))
  p = closureNs.evaluateClosure({ anchor: true, confirmed: true, pendingVerdict: false, taskKnown: true, openItems: [], claim: false })
  assert.equal(p.verdict, 'closed'); assert.equal(p.needContinue, false)
  p = closureNs.evaluateClosure({ anchor: true, confirmed: false, pendingVerdict: false, taskKnown: true, openItems: [], claim: false })
  assert.equal(p.verdict, 'unconfirmed'); assert.equal(p.needContinue, false)
  p = closureNs.evaluateClosure({ anchor: false, confirmed: true, pendingVerdict: false, taskKnown: true, openItems: [], claim: false })
  assert.equal(p.verdict, 'missing'); assert.equal(p.needContinue, false)
  p = closureNs.evaluateClosure({ anchor: false, confirmed: true, pendingVerdict: false, taskKnown: false, openItems: [], claim: true })
  assert.equal(p.verdict, 'missing'); assert.equal(p.needContinue, false, 'taskKnown=false 时 claim 不生效（旧口径）')
})

test('closure-continue 纯函数：完成宣告正则识别「全部完成/任务已闭环」但不误伤阶段措辞', () => {
  const re = closureNs.COMPLETION_CLAIM_RE
  assert.ok(re instanceof RegExp)
  for (const yes of ['全部完成，任务已闭环。', '全部完成，任务已闭环，B 也已完成。', '任务已完成。', '所有步骤已完成。', '已全部完成。', '大功告成！', '圆满完成。', '均已全部闭环。']) {
    assert.equal(re.test(yes), true, '应判完成宣告：' + yes)
  }
  for (const no of ['阶段完成', '阶段一完成，A 已完成，证据已落盘。', '阶段完成：已完成步骤 1（A）；等 B、C。', '阶段完成：已做 X；等 Y；到达后继续 Z', 'A 做完了，就到这里。', '任务未闭环，还有 B、C 未完成。', '尚未全部完成，还剩 B。', '还没有全部完成。', '未能全部完成。', '并非全部完成。', '不是全部完成。', '阶段完成了，接下来做 B。']) {
    assert.equal(re.test(no), false, '不得误判完成宣告：' + no)
  }
})

test('closure-continue 文案：新文案列未完成项原文；旧 UNCONFIRMED 改阶段口吻；SELF_DECIDE_SUFFIX 改任务级口径', () => {
  const items = [{ content: 'B', status: 'in_progress' }, { content: 'C', status: 'pending' }]
  for (const name of ['CLOSURE_NOTICE_CONTINUE_TEXT', 'CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT', 'CLOSURE_NOTICE_STAGE_OPEN_TEXT']) {
    const fn = closureNs[name]
    assert.equal(typeof fn, 'function', name + ' 应为文案构造函数')
    const t = fn(items)
    assert.ok(t.includes('B') && t.includes('C'), name + ' 列未完成项原文')
    assert.ok(t.includes('in_progress') && t.includes('pending'), name + ' 列未完成状态')
    assert.ok(!t.includes('A'), name + ' 不列已完成项')
    assert.ok(/未完成|未闭环/.test(t), name + ' 含未闭环语义锚')
  }
  assert.ok(closureNs.CLOSURE_NOTICE_CONTINUE_TEXT(items).includes('阶段完成：已做 X；等 Y；到达后继续 Z'), '等外部事件时的阶段措辞模板')
  assert.ok(/能自决/.test(closureNs.CLOSURE_NOTICE_CONTINUE_TEXT(items)) && /现在直接做/.test(closureNs.CLOSURE_NOTICE_CONTINUE_TEXT(items)), '能自决的现在直接做')
  assert.ok(closureNs.CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT(items).includes('阶段措辞'))
  assert.ok(closureNs.CLOSURE_NOTICE_STAGE_OPEN_TEXT(items).includes('阶段完成') && closureNs.CLOSURE_NOTICE_STAGE_OPEN_TEXT(items).includes('不得宣布任务完成'))
  assert.equal(closureNs.CLOSURE_NOTICE_UNCONFIRMED_TEXT.startsWith('阶段完成：我做到 X，你还差 Y（下一步 Z）'), true, '旧 UNCONFIRMED 改阶段口吻')
  assert.equal(closureNs.CLOSURE_NOTICE_SELF_DECIDE_SUFFIX, '若任务未闭环且下一步本可自决，现在继续做到任务级判据全达成，不要停在阶段报告上。')
  assert.equal(closureNs.CLOSURE_NOTICE_MAX_CONTINUES, 1)
  assert.equal(closureNs.CLOSURE_CONTINUE_SOURCE_KIND, 'xx-style-closure-continue')
  // 新文案长度护栏（不设 120 码点帽：需列全部未完成项原文；此处只锁「无未完成项时也不失控」与 ASCII 词表）
  for (const name of ['CLOSURE_NOTICE_CONTINUE_TEXT', 'CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT', 'CLOSURE_NOTICE_STAGE_OPEN_TEXT']) {
    const base = closureNs[name]([])
    assert.ok([...base].length <= 200, name + ' 空清单基线 ≤200 码点，实为 ' + [...base].length)
  }
  const allowed = new Set(['X', 'Y', 'Z', 'completed', 'in_progress', 'pending'])
  for (const t of [closureNs.CLOSURE_NOTICE_CONTINUE_TEXT([]), closureNs.CLOSURE_NOTICE_PREMATURE_CLAIM_TEXT([]), closureNs.CLOSURE_NOTICE_STAGE_OPEN_TEXT([])]) {
    for (const w of t.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? []) assert.ok(allowed.has(w), '新文案含预期外加词：' + w)
  }
})

// ── 逐级闭环第二版（宿主 goal 感知：goal/change 事件折叠 + 分级判定）──
// 宿主契约（dsh-goal/lib/index.js:89-104, 121-163, 842-869）：session.append('goal/change', change)，
// change = {kind:'goal/change', version:1, operation, goal:{id,revision,objective,phase,maxGoalRounds,blockedReason?}, roundsStarted, createdAt, updatedAt}；
// clear 是 tombstone {kind, version:1, operation:'clear', cleared:{id,revision}, clearedAt}（无 goal 字段）。
// 准入 Goal Round：user/message 的 source = {kind:'goal', goalId, revision, round}（dsh-goal-round-driver/lib/index.js:144-151）。
// 新导出一律经命名空间 closureNs 取用（旧树 1200048 无这些导出 → 红测在行为断言处先红，不因 import 崩全文件）。
const goalChange = (operation, goal, extra = {}) => ({
  type: 'goal/change',
  data: { kind: 'goal/change', version: 1, operation, ...(goal ? { goal } : {}), roundsStarted: 0, createdAt: 1, updatedAt: 1, ...extra },
})
const goalSnap = (over = {}) => ({ id: 'g1', revision: 1, objective: '交付两个里程碑 M1、M2 各一个产物并通过独立验收', phase: 'active', maxGoalRounds: 8, ...over })
const anchorWrite = (h, callId = 'c1') => toolCall(null, 1, callId, 'write', { file_path: h.ws + '/reports/evidence.md' })
const subagentReport = (h, callId = 'c2', text = '子席回报：都写好了') => [toolCall(null, 1, callId, 'subagent', {}), toolResult(1, callId, text, { meta: { kind: 'result' } })]
// 同一 turn 内从 create(active, revision 1) 起，按目标 phase 追加一次合法转换（pause/block/complete）
const seedGoal = (h, phase = 'active', over = {}) => {
  const base = goalSnap(over)
  h.fire('session/event')(h.S, goalChange('create', { ...base, phase: 'active', revision: 1 }))
  if (phase === 'active') return
  const op = phase === 'paused' ? 'pause' : phase === 'blocked' ? 'block' : 'complete'
  h.fire('session/event')(h.S, goalChange(op, { ...base, phase, revision: 2, ...(phase === 'blocked' ? { blockedReason: { code: 'needs-input', message: '等待用户提供通道凭据' } } : {}) }))
}
const fireAllDone = (h, claimText = '任务完成，均已闭环。') => {
  h.fire('session/event')(h.S, todoWrite(h.S, [
    { content: 'M1 产物 a.txt', status: 'completed' },
    { content: 'M2 产物 b.txt', status: 'completed' },
  ]))
  h.fire('session/event')(h.S, anchorWrite(h))
  for (const e of subagentReport(h)) h.fire('session/event')(h.S, e)
  h.fire('session/event')(h.S, assistantMsg(1, claimText))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
}

// ── 红测 1：active goal + todo 全 completed 的自报完成 → 旧版静默放行，新版判 stage-done 待验并 steer ──
test('closure-v15 红测1：active goal + 清单全 completed + 有锚 + 子席回报 + 完成宣告 → 旧版放行、新版判待独立验证并 steer 一次', () => {
  const h = mkContinue({ sid: 's-v15-red1' })
  h.fire('session/event')(h.S, turnStart(1))
  seedGoal(h, 'active')
  fireAllDone(h)
  assert.equal(h.steered.length, 1, '旧版 1200048：清单全 completed + 有锚 + 子席回报 → 判 closed、steer 0；新版：active goal 下全 completed 只是自报待验，必须同回合 steer 一次')
  const m = h.steered[0]
  assert.equal(m.role, 'user')
  assert.ok(Array.isArray(m.content) && typeof m.content[0]?.text === 'string')
  assert.match(m.source.kind, /^xx-style-/)
  assert.notEqual(m.source.kind, 'user')
  assert.equal(m.source.kind, 'xx-style-closure-continue', 'kind 仍为自定义 notice 类，不自激成对方确认')
  assert.equal(m.source.form, 'notice')
  assert.match(String(m.source.summary), /逐级闭环/, 'summary 带逐级闭环标记')
  assert.match(String(m.id), /^[0-9a-f-]{36}$/)
  const t = m.content[0].text
  assert.match(t, /独立(验收|验证|判决)|不自证|自报/, '待独立验证语义锚：' + t)
  assert.match(t, /阶段完成|阶段|待验/, '阶段措辞锚：' + t)
  assert.ok(t.includes('交付两个里程碑'), 'objective 片段来自事件数据：' + t)
  assert.ok(t.includes('M1') && t.includes('M2'), 'objective 原文关键串：' + t)
  assert.ok(t.includes('completed') && t.includes('2 项'), '带计数与自报状态：' + t)
  assert.ok(!t.includes('任务已闭环'), '不得把未验证说成已闭环')
  assert.equal(h.text(), '', '已 steer：紧接段文本不重复灌入')
  assert.equal(h.text(), '', '一次性消费')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'xx-style-closure-continue')
  assert.equal(rows[0].verdict, 'goal-awaiting-verify')
  assert.equal(rows[0].continued, true)
  assert.equal(rows[0].goalPhase, 'active')
  assert.equal(rows[0].level, 'milestone')
  assert.equal(rows[0].status, 'stage-done')
  assert.equal(rows[0].nodeId, 'g1')
  assert.deepEqual(rows[0].reasons, ['goal-active', 'todo-all-completed', 'unverified'])
})

test('closure-v15 红测1 对照：同一事件序列 goal paused / blocked → 不 steer、不提示；去掉 goal 事件 → v1 旧行为不变（closed 放行）', () => {
  const paused = mkContinue({ sid: 's-v15-paused' })
  paused.fire('session/event')(paused.S, turnStart(1))
  seedGoal(paused, 'paused')
  fireAllDone(paused)
  assert.equal(paused.steered.length, 0, '用户暂停的 goal 不追')
  assert.equal(paused.text(), '', 'paused 不提示')
  assert.equal(ledgerRows(paused.ledgerFile).length, 0)

  const blocked = mkContinue({ sid: 's-v15-blocked' })
  blocked.fire('session/event')(blocked.S, turnStart(1))
  seedGoal(blocked, 'blocked')
  fireAllDone(blocked)
  assert.equal(blocked.steered.length, 0, 'blocked 是合法停，不 steer')
  assert.equal(blocked.text(), '', 'blocked 不提示')

  const none = mkContinue({ sid: 's-v15-nogoal' })
  none.fire('session/event')(none.S, turnStart(1))
  fireAllDone(none)
  assert.equal(none.steered.length, 0, '无 goal：普通模式 O 原样（v1 全 completed + 有锚 + 子席回报 → 放行）')
  assert.equal(none.text(), '', '无 goal：旧 closed 段文本空')
  assert.equal(ledgerRows(none.ledgerFile).length, 0, '无 goal：放行不记续做台账')
})

// ── 红测 2：active goal 但模型根本没写 todo → 旧版 taskKnown=false 不 steer，新版仍拉回 ──
test('closure-v15 红测2：active goal + 本轮没写 todo/write（无可核清单）→ 旧版不 steer、新版判 goal-no-checklist 拉回', () => {
  const h = mkContinue({ sid: 's-v15-red2' })
  h.fire('session/event')(h.S, turnStart(1))
  seedGoal(h, 'active', { id: 'g2', objective: '交付含验收项的 M1、M2' })
  // 注意：没有 todo/write
  h.fire('session/event')(h.S, anchorWrite(h))
  for (const e of subagentReport(h, 'c2', '子席回报：阶段完成了')) h.fire('session/event')(h.S, e)
  h.fire('session/event')(h.S, assistantMsg(1, '全部完成，任务已闭环。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, '旧版 1200048：taskKnown=false 走旧口径、有锚有确认 → closed、steer 0（绕开 todo_write 即失效）；新版：goal active 却无可核清单，必须拉回')
  const m = h.steered[0]
  assert.equal(m.role, 'user')
  assert.match(m.source.kind, /^xx-style-/)
  assert.notEqual(m.source.kind, 'user')
  const t = m.content[0].text
  assert.ok(t.includes('交付含验收项'), 'objective 片段来自数据：' + t)
  assert.match(t, /仍 active|无可核清单|未闭环/, '未闭环语义锚：' + t)
  assert.match(t, /列验收项|继续做/, '下一步语义锚：' + t)
  assert.match(t, /独立(验收|验证|判决)/, '要求独立验证：' + t)
  assert.equal(h.text(), '', '已 steer 段文本空')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'goal-no-checklist')
  assert.equal(rows[0].goalPhase, 'active')
  assert.equal(rows[0].level, 'goal')
  assert.equal(rows[0].status, 'stage-done')
  assert.equal(rows[0].continued, true)
  assert.ok(rows[0].reasons.includes('no-checklist'))
})

// ── 配套绿线 1：active goal + todo 仍有未完成（非 claim / claim）──
test('closure-v15 绿线1：active goal + 清单有未完成 → 仍 steer（带 objective 与未完成项原文）；完成宣告版打回', () => {
  for (const [label, finalText, wantClaim] of [['中性终报', '第一项做完了，就到这里。', false], ['完成宣告', '全部完成，任务已闭环。', true]]) {
    const h = mkContinue({ sid: 's-v15-open-' + (wantClaim ? 'claim' : 'plain') })
    h.fire('session/event')(h.S, turnStart(1))
    seedGoal(h, 'active', { id: 'g-open', objective: '交付三项验收的里程碑产物' })
    h.fire('session/event')(h.S, todoWrite(h.S, [
      { content: '第一步准备', status: 'completed' },
      { content: '第二步实现', status: 'in_progress' },
      { content: '第三步验收', status: 'pending' },
    ]))
    h.fire('session/event')(h.S, anchorWrite(h))
    for (const e of subagentReport(h)) h.fire('session/event')(h.S, e)
    h.fire('session/event')(h.S, assistantMsg(1, finalText))
    h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
    assert.equal(h.steered.length, 1, label + '：active goal 有未完成项必须 steer')
    const t = h.steered[0].content[0].text
    assert.ok(t.includes('交付三项验收的里程碑产物'), label + '：带 objective：' + t)
    assert.ok(t.includes('第二步实现') && t.includes('第三步验收'), label + '：列未完成项原文：' + t)
    assert.ok(t.includes('in_progress') && t.includes('pending'), label + '：列状态：' + t)
    assert.ok(!t.includes('第一步准备'), label + '：不列已完成项：' + t)
    assert.match(t, /未完成|未闭环/, label + '：未闭环锚')
    if (wantClaim) {
      assert.match(t, /收回|不得|不许/, '打回语义锚')
      assert.match(t, /阶段完成|阶段措辞/, '两级措辞锚')
    }
    const rows = ledgerRows(h.ledgerFile)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, wantClaim ? 'premature-claim-deflected' : 'stage-open-continued')
    assert.ok(rows[0].reasons.includes('todo-open'))
    assert.equal(wantClaim, rows[0].reasons.includes('completion-claim'))
    assert.equal(rows[0].level, 'item')
    assert.equal(rows[0].nodeId, 'g-open')
    assert.equal(rows[0].goalPhase, 'active')
    assert.equal(rows[0].status, 'in_progress')
    assert.equal(rows[0].continued, true)
    assert.equal(h.text(), '')
  }
})

// ── 配套绿线 2：complete 但 todo 有未完成 → goal-claim-over-open 打回 ──
test('closure-v15 绿线2：goal 已标 complete 但 todo 有未完成项 → goal-claim-over-open 打回（无论终报是否含完成字样）', () => {
  for (const [label, finalText] of [['完成宣告', '全部完成，任务已闭环。'], ['中性终报', '就到这里。']]) {
    const h = mkContinue({ sid: 's-v15-overopen-' + (finalText.length > 8 ? 'claim' : 'plain') })
    h.fire('session/event')(h.S, turnStart(1))
    seedGoal(h, 'complete', { id: 'g-co', objective: '交付含验收项的里程碑产物' })
    h.fire('session/event')(h.S, todoWrite(h.S, [
      { content: '第一步准备', status: 'completed' },
      { content: '第二步实现', status: 'in_progress' },
      { content: '第三步验收', status: 'pending' },
    ]))
    h.fire('session/event')(h.S, anchorWrite(h))
    for (const e of subagentReport(h)) h.fire('session/event')(h.S, e)
    h.fire('session/event')(h.S, assistantMsg(1, finalText))
    h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
    assert.equal(h.steered.length, 1, label + '：下级未闭上级不得闭 → 打回')
    const m = h.steered[0]
    assert.match(m.source.kind, /^xx-style-/)
    assert.notEqual(m.source.kind, 'user')
    const t = m.content[0].text
    assert.ok(t.includes('交付含验收项的里程碑产物'), label + '：带 objective：' + t)
    assert.ok(t.includes('第二步实现') && t.includes('第三步验收'), label + '：列未完成项原文：' + t)
    assert.ok(t.includes('in_progress') && t.includes('pending'), label + '：列状态：' + t)
    assert.ok(!t.includes('第一步准备'), label + '：不列已完成项')
    assert.match(t, /收回|不得|不许/, label + '：打回语义锚：' + t)
    assert.match(t, /目标不得 closed|上下级不一致/, label + '：逐级口径锚：' + t)
    assert.equal(h.text(), '', label + '：已 steer 段文本空')
    const rows = ledgerRows(h.ledgerFile)
    assert.equal(rows.length, 1)
    assert.equal(rows[0].verdict, 'goal-claim-over-open')
    assert.equal(rows[0].goalPhase, 'complete')
    assert.equal(rows[0].level, 'goal')
    assert.equal(rows[0].status, 'in_progress')
    assert.equal(rows[0].continued, true)
    assert.ok(rows[0].reasons.includes('todo-open'))
    assert.ok(rows[0].reasons.includes('goal-complete'))
  }
})

// ── 配套绿线 3：独立判决回调桩 ──
test('closure-v15 绿线3：complete + 全 completed + 独立判决 PASS（by≠执行者、anchor 非空）→ closed 不 steer、段文本空；by=执行者 / 空锚 / FAIL / 回调抛错仍待验', () => {
  const runWith = (sid, cfg) => {
    const h = mkContinue({ sid, cfg })
    h.fire('session/event')(h.S, turnStart(1))
    seedGoal(h, 'complete', { id: 'g-done', objective: '交付含验收项的里程碑产物' })
    fireAllDone(h, '任务完成。')
    return h
  }
  const ok = runWith('s-v15-verdict-ok', { independentVerdict: () => ({ verdict: 'PASS', by: 'verifier-seat', anchor: 'reports/X_VERIFY.md:12' }) })
  assert.equal(ok.steered.length, 0, '完整协议才 closed：独立 PASS + by≠执行者 + anchor 非空 → 不再 steer')
  assert.equal(ok.text(), '', 'closed 段文本空')
  assert.equal(ledgerRows(ok.ledgerFile).length, 0, 'closed 不记续做台账')

  const cases = [
    ['by=执行者自己', 's-v15-verdict-self', () => ({ verdict: 'PASS', by: 's-v15-verdict-self', anchor: 'reports/X_VERIFY.md:12' })],
    ['anchor 空串', 's-v15-verdict-noanchor', () => ({ verdict: 'PASS', by: 'verifier-seat', anchor: '  ' })],
    ['verdict FAIL', 's-v15-verdict-fail', () => ({ verdict: 'FAIL', by: 'verifier-seat', anchor: 'reports/X_VERIFY.md:12' })],
    ['回调抛错', 's-v15-verdict-throw', () => { throw new Error('verdict-boom') }],
    ['默认不传回调', 's-v15-verdict-none', null],
  ]
  for (const [label, sid, fn] of cases) {
    const h = runWith(sid, fn ? { independentVerdict: fn } : {})
    assert.equal(h.steered.length, 1, label + '：不算独立判决 → 只到自报完成待验，仍 steer 一次')
    const t = h.steered[0].content[0].text
    assert.ok(t.includes('交付含验收项的里程碑产物'), label + '：带 objective：' + t)
    assert.match(t, /自报/, label + '：complete 是自报锚：' + t)
    assert.match(t, /独立(验收|验证|判决)/, label + '：要求独立判决锚：' + t)
    assert.match(t, /阶段完成|待验|待独立验证/, label + '：只许阶段措辞：' + t)
    assert.equal(h.text(), '', label + '：已 steer 段文本空')
    const rows = ledgerRows(h.ledgerFile)
    assert.equal(rows.length, 1, label)
    assert.equal(rows[0].verdict, 'goal-complete-unverified', label)
    assert.equal(rows[0].goalPhase, 'complete', label)
    assert.equal(rows[0].level, 'milestone', label)
    assert.equal(rows[0].status, 'stage-done', label)
    assert.equal(rows[0].continued, true, label)
  }
})

test('closure-v15 绿线3补：同 turn 第二次 stopping 不再 steer，只留 GOAL_STAGE_DONE 待验文案；台账第二行记预算尽', () => {
  const h = mkContinue({ sid: 's-v15-second' })
  h.fire('session/event')(h.S, turnStart(1))
  seedGoal(h, 'complete', { id: 'g-second', objective: '交付含验收项的里程碑产物' })
  fireAllDone(h, '任务完成。')
  assert.equal(h.steered.length, 1)
  assert.equal(h.text(), '', '第一次 steer 成功 → 段文本空')
  // 被拉回后模型仍停在自报完成（预算已尽）
  h.fire('session/event')(h.S, assistantMsg(1, '阶段完成：自报已完成，待独立验证。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 1, '预算 1 次/turn/会话：第二次 stopping 不得再 steer')
  const out = h.text()
  assert.ok(out.length > 0, '预算尽不得沉默：留待验文案')
  assert.ok(out.includes('交付含验收项的里程碑产物'), '待验文案带 objective：' + out)
  assert.match(out, /独立|待验|待独立验证/, '待验语义锚：' + out)
  assert.match(out, /stage-done|仍未闭环|未闭环/, '判定器口径锚：' + out)
  assert.equal(h.text(), '', '一次性消费')
  const rows = ledgerRows(h.ledgerFile)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].verdict, 'goal-complete-unverified-budget-exhausted')
  assert.equal(rows[1].continued, false)
  assert.equal(rows[1].goalPhase, 'complete')
  assert.equal(rows[1].status, 'stage-done')
  assert.equal(rows[1].level, 'milestone')
})

// ── 配套绿线 4/5/6/7：live 三条件、坏数据、clear tombstone、无 goal 无 todo ──
test('closure-v15 live 判定：goal 跨 turn 但本轮无 goal/change → 非 live 不 steer；本轮准入 Goal Round（source.kind=goal）→ live 并待验', () => {
  const stale = mkContinue({ sid: 's-v15-stale' })
  stale.fire('session/event')(stale.S, turnStart(1))
  seedGoal(stale, 'active', { id: 'g-stale', objective: '交付跨轮目标产物' })
  stale.fire('session/event')(stale.S, turnStart(2))
  stale.fire('session/event')(stale.S, todoWrite(stale.S, [{ content: '跨轮产物', status: 'completed' }]))
  stale.fire('session/event')(stale.S, anchorWrite(stale, 'c3'))
  for (const e of subagentReport(stale, 'c4')) stale.fire('session/event')(stale.S, e)
  stale.fire('session/event')(stale.S, assistantMsg(2, '任务完成，均已闭环。'))
  stale.fire('agent/turn-stopping')({ agent: stale.agent, turn: 2 })
  assert.equal(stale.steered.length, 0, 'active 但本轮非 live（旧 goal 跨轮）：按 parked 不追，不绕过宿主 disarm')
  assert.equal(stale.text(), '', '非 live active 不提示')
  assert.equal(ledgerRows(stale.ledgerFile).length, 0)

  const round = mkContinue({ sid: 's-v15-round' })
  round.fire('session/event')(round.S, turnStart(1))
  seedGoal(round, 'active', { id: 'g-round', objective: '交付自主续行轮产物' })
  round.fire('session/event')(round.S, turnStart(2))
  round.fire('session/event')(round.S, userMsgNoTurn('goal', '继续推进目标（自主 Goal Round）'))
  round.fire('session/event')(round.S, todoWrite(round.S, [{ content: '自主续行产物', status: 'completed' }]))
  round.fire('session/event')(round.S, anchorWrite(round, 'c5'))
  for (const e of subagentReport(round, 'c6')) round.fire('session/event')(round.S, e)
  round.fire('session/event')(round.S, assistantMsg(2, '任务完成，均已闭环。'))
  round.fire('agent/turn-stopping')({ agent: round.agent, turn: 2 })
  assert.equal(round.steered.length, 1, '本轮收到 source.kind=goal 的准入轮 → live，仍按待验 steer')
  assert.ok(round.steered[0].content[0].text.includes('交付自主续行轮产物'))
  const rows = ledgerRows(round.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'goal-awaiting-verify')
  assert.equal(rows[0].goalPhase, 'active')
  // 纯函数：goalIsLive 三条件（activation='armed' 为可选第三条件）
  assert.equal(typeof closureNs.goalIsLive, 'function')
  const g = { id: 'g-live', revision: 1, objective: '目标', phase: 'active' }
  assert.equal(closureNs.goalIsLive(g, new Map(), 1), false)
  assert.equal(closureNs.goalIsLive(g, new Map(), 1, 'armed'), true)
  assert.equal(closureNs.goalIsLive(g, new Map(), 1, 'disarmed'), false)
  assert.equal(closureNs.goalIsLive(g, new Map([[1, [goalChange('edit', { ...g, revision: 2 })]]]), 1), true, '本轮有该 goal 的 goal/change')
  assert.equal(closureNs.goalIsLive(g, new Map([[1, [goalChange('edit', { ...g, id: 'other' })]]]), 1), false, '别的 goal 的 goal/change 不算')
  assert.equal(closureNs.goalIsLive(g, new Map([[1, [userMsgNoTurn('goal', 'x')]]]), 1), true, '本轮 goal 准入消息')
  assert.equal(closureNs.goalIsLive(g, new Map([[1, [userMsgNoTurn('goal', 'x')]]]), 2), false, '别的 turn 的准入消息不算本轮')
  assert.equal(closureNs.goalIsLive(null, new Map(), 1, 'armed'), false)
})

test('closure-v15 坏数据与 clear：坏 goal/change 忽略不抛（按无 goal 走 v1）；clear tombstone → goal=null；fold/extract 纯函数', () => {
  for (const [label, badEvent] of [
    ['version 错', goalChange('create', goalSnap(), { version: 2 })],
    ['kind 错', { type: 'goal/change', data: { ...goalChange('create', goalSnap()).data, kind: 'goal/other' } }],
    ['字段缺', goalChange('create', { id: 'g-bad', phase: 'active' })],
    ['phase 非法', goalChange('create', { ...goalSnap(), phase: 'running' })],
    ['operation 非法', goalChange('bogus', goalSnap())],
    ['data 非对象', { type: 'goal/change', data: 'x' }],
  ]) {
    const h = mkContinue({ sid: 's-v15-bad-' + label })
    h.fire('session/event')(h.S, turnStart(1))
    h.fire('session/event')(h.S, badEvent)
    fireAllDone(h)
    assert.equal(h.steered.length, 0, label + '：坏数据忽略 → 无 goal → v1 行为（closed 放行）')
    assert.equal(h.text(), '', label + '：v1 段文本空')
  }
  // clear tombstone：先 create(active)，再 clear → goal=null → 走 v1（若 clear 未生效则会按 active 待验 steer，故此处 steered 0 即证 clear 生效）
  const clear = mkContinue({ sid: 's-v15-clear' })
  clear.fire('session/event')(clear.S, turnStart(1))
  seedGoal(clear, 'active', { id: 'g-clear' })
  clear.fire('session/event')(clear.S, goalChange('clear', null, { cleared: { id: 'g-clear', revision: 2 }, clearedAt: 2 }))
  fireAllDone(clear)
  assert.equal(clear.steered.length, 0, 'clear → goal=null → v1 行为不 steer')
  assert.equal(clear.text(), '')
  // 纯函数
  assert.equal(typeof closureNs.foldGoalChange, 'function')
  assert.equal(typeof closureNs.extractGoalFromEvents, 'function')
  const good = goalChange('create', goalSnap({ id: 'g-fold', objective: '折叠目标' }))
  let g = closureNs.foldGoalChange(null, good)
  assert.deepEqual(g, { id: 'g-fold', revision: 1, objective: '折叠目标', phase: 'active' })
  assert.equal(closureNs.foldGoalChange(g, { type: 'todo/write', data: { todos: [] } }), g, '非 goal 事件原样返回 prev')
  assert.equal(closureNs.foldGoalChange(g, goalChange('create', goalSnap(), { version: 9 })), g, '坏数据忽略：保留 prev，不抛')
  assert.equal(closureNs.foldGoalChange(g, null), g, 'null 事件不抛')
  const blocked = closureNs.foldGoalChange(g, goalChange('block', { ...goalSnap({ id: 'g-fold', objective: '折叠目标', revision: 2, phase: 'blocked' }), blockedReason: { code: 'needs-input', message: '等凭据' } }))
  assert.equal(blocked.phase, 'blocked')
  assert.deepEqual(blocked.blockedReason, { code: 'needs-input', message: '等凭据' })
  assert.equal(closureNs.foldGoalChange(g, goalChange('clear', null, { cleared: { id: 'g-fold', revision: 2 }, clearedAt: 2 })), null, 'clear → null')
  assert.equal(closureNs.extractGoalFromEvents([]), null)
  assert.equal(closureNs.extractGoalFromEvents([turnStart(1), good, { type: 'todo/write', data: { todos: [] } }]).id, 'g-fold')
  assert.equal(closureNs.extractGoalFromEvents([good, goalChange('clear', null, { cleared: { id: 'g-fold', revision: 2 }, clearedAt: 2 })]), null)
  assert.equal(closureNs.extractGoalFromEvents([good, goalChange('create', goalSnap(), { version: 9 })]).id, 'g-fold', '后面的坏数据被忽略，不抹掉已有快照')
  assert.equal(closureNs.extractGoalFromEvents('not-array'), null)
})

test('closure-v15 无 goal 无 todo 纯问答 → 不 steer（模式 N 原样）；evaluateGradedClosure 无 goal 走 v1 包装且绝不发 closed 状态', () => {
  const h = mkContinue({ sid: 's-v15-modeN' })
  h.fire('session/event')(h.S, turnStart(1))
  h.fire('session/event')(h.S, userMsgNoTurn('user', '今天星期几？'))
  h.fire('session/event')(h.S, assistantMsg(1, '星期六。'))
  h.fire('agent/turn-stopping')({ agent: h.agent, turn: 1 })
  assert.equal(h.steered.length, 0, '纯问答不 steer')
  assert.ok(h.text().startsWith(CLOSURE_NOTICE_MISSING_TEXT + path.resolve(h.ws)), '旧 MISSING 提醒原样')

  assert.equal(typeof closureNs.evaluateGradedClosure, 'function')
  const none = closureNs.evaluateGradedClosure({ goal: null, anchor: true, confirmed: true, taskKnown: true, openItems: [] })
  assert.equal(none.verdict, 'closed', '普通模式保留 v1 verdict 字段（兼容旧调用）')
  assert.equal(none.status, 'legacy-pass', 'graded 包装层不把它断言为系统 closed')
  assert.notEqual(none.status, 'closed')
  assert.equal(none.needContinue, false)
  assert.equal(none.notice, '')
  const open = closureNs.evaluateGradedClosure({ goal: null, anchor: true, confirmed: true, taskKnown: true, openItems: [{ content: 'B', status: 'pending' }], claim: false })
  assert.equal(open.verdict, 'stage-open')
  assert.equal(open.status, 'in_progress')
  assert.equal(open.needContinue, true)
  const qa = closureNs.evaluateGradedClosure({ goal: null, anchor: false, confirmed: false, taskKnown: false, openItems: [] })
  assert.equal(qa.verdict, 'missing')
  assert.equal(qa.needContinue, false)
})

test('closure-v15 纯函数矩阵：evaluateGradedClosure 全格（active/complete/paused/blocked/非 live/verified）', () => {
  const E = closureNs.evaluateGradedClosure
  const g = (phase, over = {}) => ({ id: 'g-pure', revision: 1, objective: '交付含验收项的里程碑产物', phase, ...over })
  const openItems = [{ content: '第二步实现', status: 'in_progress' }]
  const todosDone = [{ content: '交付物一', status: 'completed' }, { content: '交付物二', status: 'completed' }]
  const base = { goal: g('active'), goalLive: true, anchor: true, confirmed: true, pendingVerdict: false, taskKnown: true, openItems: [], claim: false, verified: false, todos: todosDone }
  let p = E({ ...base, openItems, todos: [...todosDone, ...openItems] })
  assert.equal(p.verdict, 'stage-open')
  assert.equal(p.status, 'in_progress')
  assert.equal(p.needContinue, true)
  assert.equal(p.level, 'item')
  assert.equal(p.nodeId, 'g-pure')
  assert.equal(p.goalPhase, 'active')
  assert.ok(p.notice.includes('交付含验收项的里程碑产物') && p.notice.includes('第二步实现') && p.notice.includes('in_progress'))
  assert.ok(p.reasons.includes('todo-open'))
  p = E({ ...base, openItems, claim: true, todos: [...todosDone, ...openItems] })
  assert.equal(p.verdict, 'premature-claim')
  assert.equal(p.status, 'in_progress')
  assert.equal(p.needContinue, true)
  assert.ok(p.reasons.includes('completion-claim'))
  assert.ok(p.notice.includes('第二步实现') && /收回/.test(p.notice))

  p = E({ ...base, taskKnown: false, todos: [] })
  assert.equal(p.verdict, 'goal-no-checklist'); assert.equal(p.status, 'stage-done'); assert.equal(p.needContinue, true); assert.equal(p.level, 'goal'); assert.equal(p.goalPhase, 'active')
  assert.ok(p.notice.includes('交付含验收项的里程碑产物') && /仍 active/.test(p.notice))

  p = E(base)
  assert.equal(p.verdict, 'goal-awaiting-verify'); assert.equal(p.status, 'stage-done'); assert.equal(p.needContinue, true); assert.equal(p.level, 'milestone'); assert.equal(p.goalPhase, 'active')
  assert.ok(p.notice.includes('交付含验收项的里程碑产物') && p.notice.includes('2 项') && /独立验收/.test(p.notice))
  assert.deepEqual(p.reasons, ['goal-active', 'todo-all-completed', 'unverified'])

  p = E({ ...base, goalLive: false })
  assert.equal(p.verdict, 'stale-goal'); assert.equal(p.status, 'parked'); assert.equal(p.needContinue, false); assert.equal(p.notice, '')
  p = E({ ...base, goal: g('paused'), goalLive: true, openItems })
  assert.equal(p.verdict, 'goal-paused'); assert.equal(p.status, 'parked'); assert.equal(p.needContinue, false); assert.equal(p.notice, ''); assert.equal(p.goalPhase, 'paused')
  p = E({ ...base, goal: g('blocked', { blockedReason: { code: 'needs-input', message: '等凭据' } }), goalLive: true, openItems, todos: [...todosDone, ...openItems] })
  assert.equal(p.verdict, 'goal-blocked'); assert.equal(p.status, 'blocked'); assert.equal(p.needContinue, false); assert.equal(p.notice, ''); assert.equal(p.goalPhase, 'blocked')

  // complete：本轮新变 complete 或终报宣称完成才进入自报完成待验分支
  p = E({ ...base, goal: g('complete'), openItems, todos: [...todosDone, ...openItems] })
  assert.equal(p.verdict, 'goal-claim-over-open'); assert.equal(p.status, 'in_progress'); assert.equal(p.needContinue, true); assert.equal(p.level, 'goal'); assert.equal(p.goalPhase, 'complete')
  assert.ok(p.notice.includes('第二步实现') && /收回/.test(p.notice))
  p = E({ ...base, goal: g('complete') })
  assert.equal(p.verdict, 'goal-complete-unverified'); assert.equal(p.status, 'stage-done'); assert.equal(p.needContinue, true); assert.equal(p.level, 'milestone'); assert.equal(p.goalPhase, 'complete')
  assert.ok(p.notice.includes('交付含验收项的里程碑产物') && /自报/.test(p.notice) && /独立验收/.test(p.notice))
  p = E({ ...base, goal: g('complete'), verified: true })
  assert.equal(p.verdict, 'closed'); assert.equal(p.status, 'closed'); assert.equal(p.needContinue, false); assert.equal(p.notice, '')
  assert.ok(p.reasons.includes('verified'))
  p = E({ ...base, goal: g('complete'), verified: true, taskKnown: false, todos: [] })
  assert.equal(p.verdict, 'goal-complete-unverified'); assert.equal(p.status, 'stage-done'); assert.equal(p.needContinue, true); assert.notEqual(p.status, 'closed')
  p = E({ ...base, goal: g('complete'), goalLive: false, claim: false })
  assert.equal(p.verdict, 'stale-complete'); assert.equal(p.needContinue, false); assert.equal(p.notice, '')
  p = E({ ...base, goal: g('complete'), goalLive: false, claim: true })
  assert.equal(p.verdict, 'goal-complete-unverified'); assert.equal(p.needContinue, true)
  p = E({ ...base, goal: g('complete'), goalLive: false, claim: true, verified: true })
  assert.equal(p.verdict, 'closed'); assert.equal(p.needContinue, false)
  p = E({ ...base, goal: g('active'), verified: true, openItems: [] })
  assert.equal(p.verdict, 'goal-awaiting-verify', 'active 下 verified 也不 closed：goal 未 complete')
})

test('closure-v15 complete 触发面：本轮新变 complete 或终报命中完成宣告才进待验；旧 complete 无关回合不骚扰', () => {
  // 本轮新变 complete + 中性终报 → 进入待验
  const fresh = mkContinue({ sid: 's-v15-fresh' })
  fresh.fire('session/event')(fresh.S, turnStart(1))
  seedGoal(fresh, 'complete', { id: 'g-fresh', objective: '交付含验收项的里程碑产物' })
  fireAllDone(fresh, '就到这里。')
  assert.equal(fresh.steered.length, 1, '本轮 goal/change 变为 complete → 自报完成待验')
  assert.equal(ledgerRows(fresh.ledgerFile)[0].verdict, 'goal-complete-unverified')
  // complete + 本轮没写 todo + 完成宣告 → 仍待验（无可核清单不升格为闭环）
  const nolist = mkContinue({ sid: 's-v15-comp-nolist' })
  nolist.fire('session/event')(nolist.S, turnStart(1))
  seedGoal(nolist, 'complete', { id: 'g-comp-nolist', objective: '交付含验收项的里程碑产物' })
  nolist.fire('session/event')(nolist.S, anchorWrite(nolist))
  for (const e of subagentReport(nolist)) nolist.fire('session/event')(nolist.S, e)
  nolist.fire('session/event')(nolist.S, assistantMsg(1, '任务完成。'))
  nolist.fire('agent/turn-stopping')({ agent: nolist.agent, turn: 1 })
  assert.equal(nolist.steered.length, 1)
  assert.equal(ledgerRows(nolist.ledgerFile)[0].verdict, 'goal-complete-unverified')
  assert.ok(!ledgerRows(nolist.ledgerFile)[0].reasons.includes('todo-all-completed'))

  // 旧 complete（没在本轮变 complete）+ 中性终报 → 不触发、不提示
  const stale = mkContinue({ sid: 's-v15-comp-stale' })
  stale.fire('session/event')(stale.S, turnStart(1))
  seedGoal(stale, 'complete', { id: 'g-stale-complete', objective: '交付已自报完成的目标' })
  stale.fire('session/event')(stale.S, turnStart(2))
  stale.fire('session/event')(stale.S, todoWrite(stale.S, [{ content: '收尾杂项', status: 'completed' }]))
  stale.fire('session/event')(stale.S, anchorWrite(stale, 'c7'))
  stale.fire('session/event')(stale.S, assistantMsg(2, '好的，这份说明就写到这里。'))
  stale.fire('agent/turn-stopping')({ agent: stale.agent, turn: 2 })
  assert.equal(stale.steered.length, 0, '旧 complete 无关回合不骚扰')
  assert.equal(stale.text(), '', '旧 complete 无提示')
  // 旧 complete + 本轮终报又命中完成宣告 → 进入待验
  stale.fire('session/event')(stale.S, assistantMsg(2, '所有步骤已完成。'))
  stale.fire('agent/turn-stopping')({ agent: stale.agent, turn: 2 })
  assert.equal(stale.steered.length, 1, '旧 complete 但本 turn 终报命中完成宣告 → 自报完成待验')
  assert.equal(ledgerRows(stale.ledgerFile)[0].verdict, 'goal-complete-unverified')
})

test('closure-v15 降级：新 verdict 走 v1 预算/闸/通道分支——闸关/无通道/抛错 不抛不阻塞、只存 GOAL_STAGE_DONE 文案并记台账', () => {
  const mkAwait = (sid, cfg) => {
    const h = mkContinue({ sid, cfg })
    h.fire('session/event')(h.S, turnStart(1))
    seedGoal(h, 'active', { id: 'g-degrade', objective: '交付含验收项的里程碑产物' })
    return h
  }
  // 闸关
  const off = mkAwait('s-v15-deg-gate', { gate: () => false })
  fireAllDone(off)
  assert.equal(off.steered.length, 0, '闸关：不通过 steer 绕闸')
  assert.equal(off.text(), '', '急停闸关：段文本也返空（与 v1 同：gate 管住整个段）')
  let rows = ledgerRows(off.ledgerFile)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].verdict, 'goal-awaiting-verify-gate-off')
  assert.equal(rows[0].continued, false)
  assert.equal(rows[0].status, 'stage-done')
  assert.equal(rows[0].goalPhase, 'active')
  // 无 steer 通道
  const chan = mkAwait('s-v15-deg-chan')
  chan.fire('session/event')(chan.S, todoWrite(chan.S, [{ content: '产物一', status: 'completed' }]))
  chan.fire('session/event')(chan.S, anchorWrite(chan))
  chan.fire('session/event')(chan.S, assistantMsg(1, '任务完成。'))
  assert.doesNotThrow(() => chan.fire('agent/turn-stopping')({ agent: { session: chan.agent.session }, turn: 1 }))
  let out = chan.text()
  assert.ok(out.includes('交付含验收项的里程碑产物') && /独立|待验|待独立验证/.test(out))
  rows = ledgerRows(chan.ledgerFile)
  assert.equal(rows[0].verdict, 'goal-awaiting-verify-no-steer-channel')
  assert.equal(rows[0].continued, false)
  // steer 抛错
  const bad = mkAwait('s-v15-deg-throw')
  bad.fire('session/event')(bad.S, todoWrite(bad.S, [{ content: '产物一', status: 'completed' }]))
  bad.fire('session/event')(bad.S, anchorWrite(bad))
  bad.fire('session/event')(bad.S, assistantMsg(1, '任务完成。'))
  assert.doesNotThrow(() => bad.fire('agent/turn-stopping')({ agent: { session: bad.agent.session, steer: () => { throw new Error('steer-boom-v15') } }, turn: 1 }))
  out = bad.text()
  assert.ok(out.includes('交付含验收项的里程碑产物') && /独立|待验|待独立验证/.test(out))
  rows = ledgerRows(bad.ledgerFile)
  assert.equal(rows[0].verdict, 'goal-awaiting-verify-steer-error')
  assert.equal(rows[0].continued, false)
  assert.ok(String(rows[0].error).includes('steer-boom-v15'))
  assert.equal(rows[0].status, 'stage-done')
})

test('closure-v15 文案：四个 goal verdict 文案与应用（objective/未完成项原文/计数）；CLOSURE_NOTICE_GOAL_STAGE_DONE_TEXT 仅对未闭 verdict 非空；ASCII 词表', () => {
  for (const name of ['CLOSURE_NOTICE_GOAL_AWAIT_VERIFY_TEXT', 'CLOSURE_NOTICE_GOAL_NO_CHECKLIST_TEXT', 'CLOSURE_NOTICE_GOAL_CLAIM_OVER_OPEN_TEXT', 'CLOSURE_NOTICE_GOAL_COMPLETE_UNVERIFIED_TEXT', 'CLOSURE_NOTICE_GOAL_STAGE_DONE_TEXT']) {
    assert.equal(typeof closureNs[name], 'function', name + ' 应为文案构造函数')
  }
  const g = { id: 'g-text', revision: 1, objective: '交付两个里程碑产物', phase: 'complete' }
  const todos = [{ content: '交付物一', status: 'completed' }, { content: '交付物二', status: 'completed' }]
  const open = [{ content: '第二步实现', status: 'in_progress' }, { content: '第三步验收', status: 'pending' }]
  const a = closureNs.CLOSURE_NOTICE_GOAL_AWAIT_VERIFY_TEXT(g, todos)
  assert.ok(a.includes('交付两个里程碑产物') && a.includes('2 项') && a.includes('completed') && a.includes('交付物一') && a.includes('交付物二'), '待验文案带数据：' + a)
  assert.match(a, /只是你的自报，不是验证|执行者自证不算闭环/)
  assert.match(a, /独立验收/)
  assert.match(a, /阶段完成/)
  assert.match(a, /不得宣布任务完成/)
  assert.ok(!a.includes('任务已闭环'))
  const b = closureNs.CLOSURE_NOTICE_GOAL_NO_CHECKLIST_TEXT(g)
  assert.ok(b.includes('交付两个里程碑产物') && /仍 active/.test(b) && /列出验收项/.test(b) && /继续做/.test(b) && /独立验证/.test(b))
  const c = closureNs.CLOSURE_NOTICE_GOAL_CLAIM_OVER_OPEN_TEXT(g, open)
  assert.ok(c.includes('交付两个里程碑产物') && c.includes('第二步实现') && c.includes('第三步验收') && c.includes('2 项') && c.includes('in_progress') && c.includes('pending'))
  assert.ok(!c.includes('交付物一'), '打回文案不列已完成项')
  assert.match(c, /收回完成宣告/) && assert.match(c, /目标不得 closed/)
  const d = closureNs.CLOSURE_NOTICE_GOAL_COMPLETE_UNVERIFIED_TEXT(g)
  assert.ok(d.includes('交付两个里程碑产物') && /自报完成待验/.test(d) && /complete 是自报/.test(d) && /独立验收/.test(d) && /阶段完成/.test(d) && /待独立验证/.test(d))
  // 降级/待验段文案：未闭 verdict 非空；closed/paused/blocked/stale 空
  const sd = closureNs.CLOSURE_NOTICE_GOAL_STAGE_DONE_TEXT
  for (const [verdict, need] of [['goal-awaiting-verify', true], ['goal-complete-unverified', true], ['goal-no-checklist', true], ['goal-claim-over-open', true], ['closed', false], ['goal-paused', false], ['goal-blocked', false], ['stale-goal', false], ['stale-complete', false]]) {
    const t = sd({ verdict, goalPhase: 'complete', goalObjective: g.objective, openItems: open, todos, reasons: [] })
    if (need) {
      assert.ok(typeof t === 'string' && t.length > 0 && t.includes(g.objective), verdict + ' 降级文案非空且带 objective：' + t)
      assert.match(t, /未闭环|待验|待独立验证/)
    } else assert.equal(t, '', verdict + ' 不产生降级文案')
  }
  // 新文案 ASCII 白名单（中文 objective、中文清单项；数据自带的英文不在此列）
  const allowed = new Set(['goal', 'active', 'complete', 'completed', 'in_progress', 'pending', 'closed', 'PASS', 'stage-done', 'goal-active', 'goal-complete', 'todo-all-completed', 'unverified', 'todo-open', 'no-checklist', 'a', 'b'])
  for (const [name, t] of [
    ['AWAIT', a], ['NO_CHECKLIST', b], ['CLAIM_OVER_OPEN', c], ['COMPLETE_UNVERIFIED', d],
    ['DEGRADE_AWAIT', sd({ verdict: 'goal-awaiting-verify', goalObjective: g.objective, openItems: [], todos, reasons: [] })],
    ['DEGRADE_NO_CHECKLIST', sd({ verdict: 'goal-no-checklist', goalObjective: g.objective, openItems: [], todos: [], reasons: [] })],
    ['DEGRADE_CLAIM_OVER_OPEN', sd({ verdict: 'goal-claim-over-open', goalObjective: g.objective, openItems: open, todos: [], reasons: [] })],
    ['DEGRADE_COMPLETE_UNVERIFIED', sd({ verdict: 'goal-complete-unverified', goalObjective: g.objective, openItems: [], todos, reasons: [] })],
  ]) {
    for (const w of t.match(/[A-Za-z][A-Za-z0-9_-]*/g) ?? []) assert.ok(allowed.has(w), name + ' 文案含预期外加词：' + w)
  }
  // 完成宣告正则补齐「都完成了」变体（设计稿 §2.4 已记 v1 漏这个）；否定/阶段措辞仍不误判
  const re = closureNs.COMPLETION_CLAIM_RE
  for (const yes of ['都完成了。', '全部都完成了。', 'A、B 都做完了。', '两个里程碑都闭环了。']) assert.equal(re.test(yes), true, '应判完成宣告：' + yes)
  for (const no of ['还没都完成。', '没有都完成。', '并非都完成。', '不是都完成。', '阶段完成：第一项已做完，第二项待验。']) assert.equal(re.test(no), false, '不得误判完成宣告：' + no)
})
