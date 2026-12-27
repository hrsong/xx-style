// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import {
  wireIdentityNotes,
  IDENTITY_NOTES_SECTION,
  IDENTITY_NOTES_ORDER,
  IDENTITY_NOTES,
  identityNoteFor,
} from '../src/identity-notes.mjs'
import { makeCtx, section } from './_helpers.mjs'

// roster 真 id：本包十一席（与 xx-style-agents/agents/ 目录逐个对应）
const IDS = [
  'xx/dispatcher',
  'xx/implementer',
  'xx/scout',
  'xx/reviewer',
  'xx/tester',
  'xx/architect',
  'xx/debugger',
  'xx/auditor',
  'xx/techwriter',
  'xx/preflight',
  'xx/reqmanager',
  'xx/product-manager',
]
const ctxOf = (identity) => ({ agent: { session: { header: identity === undefined ? {} : { agentPreset: identity } } } })

test('identity-notes：段名与 order 固定', () => {
  assert.equal(IDENTITY_NOTES_SECTION, 'xx-style/identity-notes')
  assert.equal(IDENTITY_NOTES_ORDER, 65)
  const { ctx, record } = makeCtx()
  const h = wireIdentityNotes(ctx)
  assert.ok(h && h.name === IDENTITY_NOTES_SECTION)
  assert.equal(section(record, IDENTITY_NOTES_SECTION).order, IDENTITY_NOTES_ORDER)
  assert.equal(typeof section(record, IDENTITY_NOTES_SECTION).text, 'function')
})

test('identity-notes：ctx 无 systemPrompt.section 时返回 null（不崩）', () => {
  assert.equal(wireIdentityNotes({}), null)
  assert.equal(wireIdentityNotes(null), null)
})

test('identity-notes：未知/缺失身份一律空串（零注入）', () => {
  const { ctx, record } = makeCtx()
  wireIdentityNotes(ctx)
  const spec = section(record, IDENTITY_NOTES_SECTION)
  assert.equal(spec.text({}), '')
  assert.equal(spec.text(), '')
  assert.equal(spec.text(ctxOf(undefined)), '')
  assert.equal(spec.text(ctxOf('expert-team')), '')
  assert.equal(spec.text(ctxOf('agent/nope:no-such-agent')), '')
  assert.equal(spec.text(ctxOf('constructor')), '')
  assert.equal(spec.text(ctxOf('toString')), '')
  assert.equal(spec.text(ctxOf(123)), '')
  assert.equal(identityNoteFor('expert-team'), '')
  assert.equal(identityNoteFor(undefined), '')
})

test('identity-notes：十一个身份各返回对应文本（非空、互异、每条 ≤360 字）', () => {
  const { ctx, record } = makeCtx()
  wireIdentityNotes(ctx)
  const spec = section(record, IDENTITY_NOTES_SECTION)
  const texts = new Set()
  for (const id of IDS) {
    const t = spec.text(ctxOf(id))
    assert.equal(t, IDENTITY_NOTES[id], `${id} 应返回映射表原文`)
    assert.ok(t.length > 0, `${id} 文本非空`)
    assert.ok(t.length <= 360, `${id} 文本 ${t.length} 字须 ≤360`)
    assert.ok(t.startsWith('【身份纪律'), `${id} 文本须带段首标识`)
    texts.add(t)
  }
  assert.equal(texts.size, IDS.length, '十一个身份文本互不相同')
})

test('identity-notes：身份只取自 context.agent.session.header.agentPreset（树形取值）', () => {
  const { ctx, record } = makeCtx()
  wireIdentityNotes(ctx)
  const spec = section(record, IDENTITY_NOTES_SECTION)
  const id = 'xx/debugger'
  assert.equal(spec.text({ agent: { session: { header: { agentPreset: id } } } }), IDENTITY_NOTES[id])
  // 放到其它位置/旧字段名 → 不命中（身份判定不得读错字段）
  assert.equal(spec.text({ agent: { session: { header: { preset: id } } } }), '')
  assert.equal(spec.text({ agent: { session: { agentPreset: id } } }), '')
  assert.equal(spec.text({ agent: { agentPreset: id } }), '')
  assert.equal(spec.text({ agentPreset: id }), '')
  // header 读取抛错 → 空串（不崩）
  const throwing = { agent: { session: { get header() { throw new Error('boom') } } } }
  assert.equal(spec.text(throwing), '')
})

test('identity-notes：映射表键与 roster 真 id 一致（12 键写死断言，全部 xx/ 前缀）', () => {
  assert.deepEqual(Object.keys(IDENTITY_NOTES).sort(), [...IDS].sort())
  assert.ok(IDS.every((id) => id.startsWith('xx/')), '席表只认本包身份')
  for (const id of IDS) {
    assert.equal(typeof IDENTITY_NOTES[id], 'string')
    assert.ok(IDENTITY_NOTES[id].length > 0)
    assert.equal(identityNoteFor(id), IDENTITY_NOTES[id])
  }
})

test('identity-notes：gate 关闭返空串，恢复后重新注入', () => {
  const { ctx, record } = makeCtx()
  let on = true
  wireIdentityNotes(ctx, { gate: () => on })
  const spec = section(record, IDENTITY_NOTES_SECTION)
  const id = 'xx/dispatcher'
  assert.equal(spec.text(ctxOf(id)), IDENTITY_NOTES[id])
  on = false
  assert.equal(spec.text(ctxOf(id)), '', '急停命中返空串（宿主不注入空段）')
  on = true
  assert.equal(spec.text(ctxOf(id)), IDENTITY_NOTES[id], '恢复后重新注入')
})

test('identity-notes：xx/dispatcher 文本是选身份纪律', () => {
  const t = IDENTITY_NOTES['xx/dispatcher']
  assert.ok(t.startsWith('【身份纪律·调度席】'))
  assert.ok(t.includes('选身份') && t.includes('agent_preset'), '调度席纪律须写选身份与 agent_preset')
  assert.ok(!t.includes('检查节点'), '不再写检查节点')
})

// ---- 十席工作席带「数字现跑」（变异点：identity-notes 任一工作席键去掉该条即红）；客户经理席不执行命令，不套用 ----
const WRITER_SEATS = ['xx/dispatcher', 'xx/architect', 'xx/implementer', 'xx/debugger', 'xx/tester', 'xx/auditor', 'xx/techwriter', 'xx/preflight']
const READ_ONLY_SEATS = ['xx/scout', 'xx/reviewer']
test('identity-notes 十席都带「数字现跑」四要素；八个写席带「新建文件前说明依据及路径」，两个只读席不带', () => {
  for (const id of IDS) {
    if (id === 'xx/reqmanager' || id === 'xx/product-manager') continue
    const t = identityNoteFor(id)
    assert.ok(t.includes('数字现跑'), `${id} 缺数字现跑`)
    for (const k of ['回报前最后一次命令的原始输出', '写明命令与单位', '行号以宿主 read 工具为准', '-Encoding utf8']) assert.ok(t.includes(k), `${id} 缺：${k}`)
    assert.equal(t.length <= 360, true, `${id} ${t.length} 字 > 360`)
  }
  for (const id of WRITER_SEATS) assert.ok(identityNoteFor(id).includes('新建文件或目录前，一句话说明依据哪条指令及路径'), `${id} 是写席，缺说明依据及路径`)
  for (const id of READ_ONLY_SEATS) assert.ok(!identityNoteFor(id).includes('新建文件或目录前'), `${id} 是只读席，不该带写席句`)
})

// ---- 成本纪律：十个工作席各带一句（九席「只读一次」，调度席「不重跑验证」+ M1 读码「同一文件只读一次，结论够就停」；变异点：任一工作席键撤句即红）----
test('identity-notes 十席都带成本纪律句：九席含「只读一次」「不分子节」，验收/评审/审计含「只重复跑」口径，调度席含「不重跑验证」「不追发回修」「推理一次定方案」「不当子席派」「每单元四行」+ M1「同一文件只读一次，结论够就停」「先 grep 定位、按需读段，不通读」', () => {
  for (const id of IDS) {
    if (id === 'xx/reqmanager' || id === 'xx/product-manager') continue
    const t = identityNoteFor(id)
    if (id === 'xx/dispatcher') {
      for (const k of ['不重跑验证', '不追发回修', '推理一次定方案', '不把 xx/dispatcher 当子席派', 'REPORT 每单元四行', '同一文件只读一次，结论够就停', '先 grep 定位、按需读段，不通读']) assert.ok(t.includes(k), `调度席缺「${k}」`)
      continue
    }
    assert.ok(t.includes('同一文件只读一次'), `${id} 缺「只读一次」`)
    assert.ok(t.includes('一次回报写完'), `${id} 缺「一次回报写完」`)
    assert.ok(t.includes('不展开过程、不分子节'), `${id} 缺「不分子节」句（M35 回报只写结论与锚）`)
    if (['xx/tester', 'xx/reviewer', 'xx/auditor'].includes(id)) assert.ok(t.includes('只跑一次') && t.includes('一次列全'), `${id} 缺「测试只跑一次、问题一次列全」`)
  }
})

test('identity-notes：十二席键集 = 本包 agents/ 目录文件名（席表单一来源）', () => {
  const dir = new URL('../../xx-style-agents/agents/', import.meta.url)
  const names = fs.readdirSync(dir).filter((f) => f.endsWith('.md')).map((f) => f.replace(/\.md$/, '')).sort()
  assert.equal(names.length, 12, `agents/ 应恰好 12 份，实得 ${names.length}`)
  assert.deepEqual(Object.keys(IDENTITY_NOTES).map((k) => k.replace(/^xx\//, '')).sort(), names)
})

test('identity-notes：xx/reqmanager 文本是客户经理纪律（净化+路由+对账；不派工不写工单；路由给产品经理）', () => {
  const t = IDENTITY_NOTES['xx/reqmanager']
  assert.ok(t.startsWith('【身份纪律·客户经理】'))
  for (const k of ['净化', '路由', '对账', 'user_quote', 'ask_user_question', '不许报完成', 'derived 不标 user', 'verdict_by 只填独立验收席', '不规划', '不写工单', '不派执行席或验收席', '不读过程']) assert.ok(t.includes(k), `客户经理身份纪律缺「${k}」`)
  assert.ok(t.includes('角色：产品经理'), '路由口径写「角色：产品经理」')
  assert.ok(t.includes('归属部门'), '路由载荷含归属部门')
  assert.ok(t.length <= 360, `客户经理身份纪律 ${t.length} 字 > 360`)
  for (const w of ['xx/dispatcher', '先入账再派', '业务线自报', '只派业务线调度席']) assert.ok(!t.includes(w), `客户经理身份纪律不得再含旧口径「${w}」`)
})

test('identity-notes：xx/product-manager 文本是产品经理纪律（规划 + acceptance 字段；不写码不直连用户）', () => {
  const t = IDENTITY_NOTES['xx/product-manager']
  assert.ok(t.startsWith('【身份纪律·产品经理】'))
  for (const k of ['规划', '拆解', '工单', 'acceptance', 'required', 'waived', '执行席', '不写码', '不改 REQ.jsonl']) assert.ok(t.includes(k), `产品经理身份纪律缺「${k}」`)
  assert.ok(t.length <= 360, `产品经理身份纪律 ${t.length} 字 > 360`)
})
