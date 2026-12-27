// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
// tests/arch-align-113.test.mjs — 架构对齐锚测试（净化+路由 / PM 承接 / 双键 / acceptance / 主会话最小段）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.mjs'
import { DISPATCH_HYGIENE_TEXT, DISPATCH_HYGIENE_SECTION, REQMANAGER_MAIN_SECTION, REPO_SCOPE_LINE_PREFIX } from '../src/dispatch-hygiene.mjs'
import {
  PRODUCT_MANAGER_DISCIPLINE,
  EXECUTOR_DISCIPLINE,
  VERIFIER_DISCIPLINE,
  subagentRoleOfSignals,
  disciplineForRole,
  buildSubagentSystem,
} from '../src/subagent-system.mjs'
import {
  gateRoleOfSession,
  isProductManagerRoute,
  acceptanceVerdict,
  acceptanceDenyReason,
  ACCEPTANCE_WAIVER_CODES,
  ACCEPTANCE_DENY_CODE,
  wireReqmanagerToolGate,
  PRODUCT_MANAGER_PRESET,
} from '../src/reqmanager-gate.mjs'
import { REQMANAGER_PRESET } from '../src/reqmanager-buffer.mjs'
import { REQMANAGER_BUFFER_NAME } from '../src/reqmanager-buffer.mjs'
import { IDENTITY_NOTES, identityNoteFor } from '../src/identity-notes.mjs'
import { makeCtx, section, tmpDir, ledgerRows } from './_helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENTS_DIR = path.resolve(HERE, '../../xx-style-agents/agents')
const readAgent = (name) => fs.readFileSync(path.join(AGENTS_DIR, name), 'utf8')

const ctxOf = (identity) => ({ agent: { session: { header: { agentPreset: identity } } } })
const sigOf = (session) => ({ agent: { session } })
const sessionWithPrompt = (preset, prompt) => ({
  header: { id: 's-x', agentPreset: preset },
  log: [{ type: 'user/message', data: { source: { kind: 'user' }, content: prompt } }],
})

/* ---------- 1. reqmanager.md persona：只路由+净化；负词表 ---------- */
test('reqmanager.md：含净化/路由/对账正词；不含规划职责负词表；dispatchTargets 只指 product-manager', () => {
  const md = readAgent('reqmanager.md')
  for (const w of ['净化', '路由', '对账', 'xx/product-manager', '产品经理', 'ask_user_question', 'user_quote', 'superseded']) {
    assert.ok(md.includes(w), `须含「${w}」`)
  }
  for (const w of ['解耦四步法', '调度席', '工单模板', '独立验收', '派发业务线', '调度计划表', 'xx/dispatcher']) {
    assert.ok(!md.includes(w), `不得含「${w}」（规划职责已归产品经理）`)
  }
  assert.match(md, /dispatchTargets:\s*product-manager/)
  assert.ok(!/dispatchTargets:[^\n]*dispatcher/.test(md))
  assert.ok(md.length < 12000, `瘦身后应远小于旧实现文本（现 ${md.length} 字符）`)
})

/* ---------- 2. product-manager.md：新 persona；承接规划职责；acceptance 字段 ---------- */
test('product-manager.md：存在；含拆解/方案/排期/工单/派工/验收安排；acceptance 理由码；dispatchTargets 九执行席', () => {
  const md = readAgent('product-manager.md')
  for (const w of ['产品经理', '拆解', '解耦', '排期', '工单模板', '派工', '验收安排', 'acceptance: required', 'waived(static-self-review)', 'accept-req-xxx', 'xx/implementer', 'xx/tester']) {
    assert.ok(md.includes(w), `须含「${w}」`)
  }
  const fm = md.split('---')[1] ?? ''
  assert.match(fm, /name:\s*product-manager/)
  assert.match(fm, /dispatchTargets:[^\n]*implementer/)
  assert.ok(!/dispatchTargets:[^\n]*reqmanager/.test(fm), 'PM dispatchTargets 不得含 reqmanager（防反向派客户经理）')
})

/* ---------- 3. dispatcher.md：兼容别名口径 ---------- */
test('dispatcher.md：降为产品经理兼容别名；客户经理改路由给产品经理；身份表含 product-manager', () => {
  const md = readAgent('dispatcher.md')
  assert.ok(md.includes('兼容别名'), 'description/正文须写明兼容别名')
  assert.ok(md.includes('xx/product-manager'))
  assert.ok(md.includes('客户经理'), '身份表须保留客户经理（路由口径）')
  assert.match(md, /\|\s*`xx\/product-manager`\s*\|/, '身份对照表须有产品经理行')
  assert.ok(!md.includes('主会话是客户经理席时由它派 `xx/dispatcher`'), '旧「客户经理派 dispatcher」例外句须移除')
})

/* ---------- 4. 主会话最小客户经理段 ---------- */
test('客户经理·入口/DISPATCH_HYGIENE_TEXT 原文锚：只含净化/路由/对账/不做；不含旧派发卫生句/仓库口径行；别名导出', () => {
  for (const w of ['净化', '路由', '对账', 'REQ.jsonl', 'ask_user_question', 'acceptance: required', '产品经理']) {
    assert.ok(DISPATCH_HYGIENE_TEXT.includes(w), `主会话段须含「${w}」`)
  }
  for (const w of ['简单档', '不知情验收席', '验收工单', '工单类型：调查类']) {
    assert.ok(!DISPATCH_HYGIENE_TEXT.includes(w), `主会话段不得含旧派发卫生句「${w}」`)
  }
  assert.ok(!DISPATCH_HYGIENE_TEXT.includes(REPO_SCOPE_LINE_PREFIX), '仓库口径行不再注入主会话')
  assert.equal(REQMANAGER_MAIN_SECTION, DISPATCH_HYGIENE_SECTION)
  assert.ok(DISPATCH_HYGIENE_TEXT.split('\n- ').length - 1 <= 6, `主会话段条数收窄（现 ${DISPATCH_HYGIENE_TEXT.split('\n- ').length - 1} 条）`)
})

test('apply 接线：默认主会话=lead 通行规则（不改名不改 order，宿主段序不破）；reqmanager 主会话=客户经理·入口', () => {
  const dir = tmpDir('xx-align-main-')
  const { ctx, record } = makeCtx()
  apply(ctx, {})
  const spec = section(record, DISPATCH_HYGIENE_SECTION)
  assert.ok(spec, '段名保留（dispatch-hygiene）')
  assert.equal(spec.order, -992.5)
  const out = spec.text({ agent: { session: { header: {} } } })
  assert.ok(out.startsWith('【主会话·通行规则】'), '无角色信号=默认 lead 渲染')
  assert.ok(out.includes('【验收规则】') && out.includes('【执行护栏】'), '默认主会话含确定性验收规则 + 执行护栏')
  assert.ok(!out.includes('【客户经理·入口】'), '默认主会话不自称客户经理')
  const rmOut = spec.text({ agent: { session: { header: { agentPreset: 'xx/reqmanager' } } } })
  assert.ok(rmOut.startsWith('【客户经理·入口】'))
  assert.ok(rmOut.includes('净化'))
  // 子会话不注入（主会话限定不变）
  assert.equal(spec.text({ agent: { session: { header: { parentSession: 'p-1' } } } }), '')
})

/* ---------- 5. 子席角色信号：产品经理 / 执行席 / 客户经理（验收席不变） ---------- */
test('角色信号：角色判定四类 + 纪律段映射；验收席优先', () => {
  const pm = subagentRoleOfSignals({ labels: [], prompts: ['角色：产品经理\n归属：研发部\nREQ-001 …'] })
  assert.equal(pm, 'product-manager')
  const pm2 = subagentRoleOfSignals({ labels: ['产品经理派工'], prompts: [] })
  assert.equal(pm2, 'product-manager')
  const ex = subagentRoleOfSignals({ labels: [], prompts: ['角色：研发部执行席\n单元 U1：…'] })
  assert.equal(ex, 'executor')
  const ex2 = subagentRoleOfSignals({ labels: [], prompts: ['你是实现席，写 packages/a/src/x.ts'] })
  assert.equal(ex2, 'executor')
  const rm = subagentRoleOfSignals({ labels: [], prompts: ['角色：客户经理\nREQ-001 已达 1/2 …'] })
  assert.equal(rm, 'reqmanager')
  const ver = subagentRoleOfSignals({ labels: [], prompts: ['你是独立验收席，只核 diff'] })
  assert.equal(ver, 'verifier')
  const none = subagentRoleOfSignals({ labels: ['普通子席'], prompts: ['帮忙查一下'] })
  assert.equal(none, null)
  assert.equal(disciplineForRole('product-manager'), PRODUCT_MANAGER_DISCIPLINE)
  assert.equal(disciplineForRole('executor'), EXECUTOR_DISCIPLINE)
  assert.equal(disciplineForRole('verifier'), VERIFIER_DISCIPLINE)
  assert.equal(disciplineForRole(null), '')
})

test('buildSubagentSystem：产品经理子席注入 PM 纪律；执行席子席注入执行纪律；验收席不变', async () => {
  const pmSys = await buildSubagentSystem({ label: 'pm-req-1', prompt: '角色：产品经理\n归属：研发部\nREQ-001' })
  assert.ok(pmSys.includes(PRODUCT_MANAGER_DISCIPLINE))
  const exSys = await buildSubagentSystem({ label: 'impl-1', prompt: '角色：研发部执行席\n单元 U1' })
  assert.ok(exSys.includes(EXECUTOR_DISCIPLINE))
  const verSys = await buildSubagentSystem({ label: 'accept-req-1', prompt: '你是独立验收席，只核 diff' })
  assert.ok(verSys.includes(VERIFIER_DISCIPLINE))
  const plainSys = await buildSubagentSystem({ label: 'helper', prompt: '查一下文件数' })
  assert.ok(!plainSys.includes(PRODUCT_MANAGER_DISCIPLINE) && !plainSys.includes(EXECUTOR_DISCIPLINE) && !plainSys.includes(VERIFIER_DISCIPLINE))
})

test('部门映射一致性：reqmanager.md 与 product-manager.md 的部门执行席映射同表', () => {
  const rm = readAgent('reqmanager.md')
  const pm = readAgent('product-manager.md')
  for (const seat of ['xx/implementer', 'xx/debugger', 'xx/tester', 'xx/reviewer', 'xx/architect', 'xx/auditor', 'xx/preflight', 'xx/techwriter', 'xx/scout']) {
    assert.ok(rm.includes(seat) && pm.includes(seat), `两文件都须含 ${seat}`)
  }
})

/* ---------- 6. identity-notes：新键与改写 ---------- */
test('identity-notes：xx/reqmanager 改为净化+路由版；新增 xx/product-manager 键；席键无旧派工句', () => {
  assert.ok(Object.prototype.hasOwnProperty.call(IDENTITY_NOTES, 'xx/product-manager'))
  const rm = identityNoteFor('xx/reqmanager')
  assert.ok(rm.includes('净化') && rm.includes('路由'), '客户经理短纪律须为净化+路由版')
  assert.ok(!rm.includes('xx/dispatcher'), '客户经理短纪律不得再指 xx/dispatcher')
  assert.ok(!rm.includes('先入账再派'), '旧「先入账再派 xx/dispatcher」句须移除')
  const pm = identityNoteFor('xx/product-manager')
  assert.ok(pm.includes('acceptance') && pm.includes('拆解'), '产品经理短纪律须含规划与 acceptance 字段')
  assert.ok([...pm].length <= 360, `产品经理短纪律 ≤360 字（现 ${[...pm].length}）`)
  assert.ok([...rm].length <= 360, `客户经理短纪律 ≤360 字（现 ${[...rm].length}）`)
})

/* ---------- 7. gate 双键：agentPreset 或角色信号 ---------- */
test('gate 双键：preset 命中 reqmanager/product-manager/别名 dispatcher；无 preset 时按首条工单角色信号判', () => {
  assert.equal(gateRoleOfSession({ header: { agentPreset: 'xx/reqmanager' } }), 'reqmanager')
  assert.equal(gateRoleOfSession({ header: { agentPreset: 'xx/product-manager' } }), 'product-manager')
  assert.equal(gateRoleOfSession({ header: { agentPreset: 'xx/dispatcher' } }), 'product-manager', 'dispatcher 别名按产品经理分流')
  assert.equal(gateRoleOfSession(sessionWithPrompt(null, '角色：产品经理\nREQ-001')), 'product-manager')
  assert.equal(gateRoleOfSession(sessionWithPrompt(null, '角色：客户经理\nREQ-001 已达')), 'reqmanager')
  assert.equal(gateRoleOfSession({ header: { agentPreset: 'standard' }, log: [] }), null)
})

/* ---------- 8. 客户经理路由豁免 + PM acceptance 闸 ---------- */
const next = () => ({ allowed: true })

const preExec = (handlers, exec) => handlers['tools/pre-execute'](exec, next)

test('客户经理→产品经理路由调用豁免工单模板（路由不是工单）', async () => {
  const dir = tmpDir('xx-align-route-')
  const handlers = {}
  const ctx2 = {
    on: (ev, fn) => {
      handlers[ev] = fn
      return () => {}
    },
  }
  const wire = wireReqmanagerToolGate(ctx2, { gate: () => true, ledgerFile: path.join(dir, 'g.jsonl') })
  const exec = {
    name: 'subagent',
    agent: { session: sessionWithPrompt('xx/reqmanager', '角色：客户经理\nREQ-001') },
    arguments: { prompt: '角色：产品经理\n归属：研发部\nREQ-001 criterion…', description: 'route-req-001' },
  }
  const r = await preExec(handlers, exec)
  assert.ok(r.allowed, '路由给产品经理的调用放行（不套工单模板）')
  const rows = ledgerRows(path.join(dir, 'g.jsonl'))
  assert.ok(rows.some((row) => row.gate === 'route-to-pm' && row.verdict === 'allow'), `台账须有 route-to-pm allow 行：${JSON.stringify(rows)}`)
  wire.dispose()
})

test('产品经理席派工：缺 acceptance 字段拒绝；waived 理由码不合法拒绝；合法放行', async () => {
  const dir = tmpDir('xx-align-acc-')
  const handlers = {}
  const ctx = {
    on: (ev, fn) => {
      handlers[ev] = fn
      return () => {}
    },
  }
  const wire = wireReqmanagerToolGate(ctx, { gate: () => true, ledgerFile: path.join(dir, 'g.jsonl') })
  const mk = (args) => ({
    name: 'subagent',
    agent: { session: sessionWithPrompt('xx/product-manager', '角色：产品经理\nREQ-001') },
    arguments: args,
  })
  const next = () => ({ allowed: true })

  const TEMPLATE_GENERAL =
    '【工单模板·通用类】\n工单类型：通用类\n读源码/查配置只能用 read/grep；不得经任何 shell 间接读（含 pwsh 的 Get-Content/Select-String，以及 wsl/docker exec 内的 grep/cat/sed/awk/head/tail）；pwsh 只用于执行命令（构建/测试/git/docker）。\n同一文件只读一次，证够就停：先 grep 定位、按需读段，不通读。\n'
  // 缺 acceptance（工单模板整块齐全，只缺 acceptance 字段）——onPreExecute 是 async，deny 走返回值 Promise
  const r1 = await handlers['tools/pre-execute'](mk({ prompt: TEMPLATE_GENERAL }), next)
  assert.ok(r1 && r1.kind === 'deny' && String(r1.reason).startsWith(ACCEPTANCE_DENY_CODE), `缺 acceptance 须拒：${JSON.stringify(r1)}`)

  // 理由码不合法
  const r2 = await handlers['tools/pre-execute'](mk({ prompt: TEMPLATE_GENERAL + 'acceptance: waived(because-i-feel-like)\n' }), next)
  assert.ok(r2 && r2.kind === 'deny' && String(r2.reason).startsWith(ACCEPTANCE_DENY_CODE), `非法理由码须拒：${JSON.stringify(r2)}`)

  // 合法：waived(static-self-review)
  const r3 = await handlers['tools/pre-execute'](mk({ prompt: TEMPLATE_GENERAL + 'acceptance: waived(static-self-review)\n' }), next)
  assert.ok(r3.allowed, `合法 waived 须放行：${JSON.stringify(r3)}`)

  const rows = ledgerRows(path.join(dir, 'g.jsonl'))
  assert.ok(rows.some((row) => row.code === ACCEPTANCE_DENY_CODE), '拒绝留痕')
  assert.ok(rows.some((row) => row.acceptance === 'static-self-review'), '放行留痕带 acceptance 理由码')
  wire.dispose()
})

test('acceptance 纯函数：verdict 三态 + 拒绝原因附一步可达补句 + 允许理由码清单', () => {
  assert.deepEqual(acceptanceVerdict('工单\nacceptance: required'), { present: true, ok: true, code: 'required', raw: 'required' })
  assert.deepEqual(acceptanceVerdict('> acceptance: waived(target-files-le-2)'), { present: true, ok: true, code: 'target-files-le-2', raw: 'waived(target-files-le-2)' })
  const miss = acceptanceVerdict('工单\n没有字段')
  assert.equal(miss.present, false)
  assert.ok(acceptanceDenyReason(miss).startsWith(ACCEPTANCE_DENY_CODE))
  assert.ok(acceptanceDenyReason(miss).includes('static-self-review'), '拒绝原因须列出合法理由码（一步可达）')
  const bad = acceptanceVerdict('acceptance: waived(unknown-code)')
  assert.equal(bad.ok, false)
  assert.ok(acceptanceDenyReason(bad).includes('不合法'))
  assert.deepEqual([...ACCEPTANCE_WAIVER_CODES], ['static-self-review', 'target-files-le-2', 'no-runnable-entry'])
})

test('isProductManagerRoute：agent_preset / prompt 首行 / send_message 收件人三形态', () => {
  assert.ok(isProductManagerRoute('subagent', { agent_preset: 'xx/product-manager', prompt: 'REQ-001' }))
  assert.ok(isProductManagerRoute('subagent', { prompt: '角色：产品经理\nREQ-001' }))
  assert.ok(isProductManagerRoute('send_message', { agent: 'pm-req-001', message: '角色：产品经理\n补充 REQ-001' }))
  assert.ok(!isProductManagerRoute('subagent', { prompt: '工单类型：实现类\n…' }))
})

/* ---------- 9. 缓冲双键（角色信号形态生效） ---------- */
test('reqmanager-buffer 双键：角色信号形态的会话 turn-stopping 也打回', async () => {
  const { wireReqmanagerReplyFilter } = await import('../src/reqmanager-buffer.mjs')
  const dir = tmpDir('xx-align-buf-')
  const handlers = {}
  const steered = []
  const ctx = {
    on: (ev, fn) => {
      handlers[ev] = fn
      return () => {}
    },
  }
  const wire = wireReqmanagerReplyFilter(ctx, { gate: () => true, ledgerFile: path.join(dir, 'b.jsonl') })
  const session = sessionWithPrompt(null, '角色：客户经理\nREQ-001 入账')
  // 模拟：先 user/message 建状态，再 assistant/message 带过程指标，再 turn/stopping
  handlers['session/event']?.(session, { type: 'user/message', data: { source: { kind: 'user' }, content: '改一下' } })
  handlers['session/event']?.(session, {
    type: 'assistant/message',
    data: { message: { content: [{ type: 'text', text: '我改了 3 个文件、补了 5 个测试，覆盖率 80%，耗时 12s' }] } },
  })
  const agent = { session, steer: (msg) => steered.push(msg) }
  const wireName = REQMANAGER_BUFFER_NAME
  handlers['agent/turn-stopping']?.({ agent, turn: 1 })
  void wireName
  assert.equal(steered.length, 1, `角色信号形态须打回一次：${JSON.stringify(steered)}`)
  wire.dispose()
  void ctxOf
  void sigOf
})
