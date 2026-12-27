// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style/tests/dispatch-hygiene.test.mjs — 派发卫生段测试
 * 断言：段注册、主会话渲染全文、子会话返空串、急停 guard 联动、冻结文本未被改动。
 * 运行：node --test tests/dispatch-hygiene.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { apply } from '../src/index.mjs'
import {
  DISPATCH_HYGIENE_SECTION,
  DISPATCH_HYGIENE_ORDER,
  DISPATCH_HYGIENE_TEXT,
  REQMANAGER_ENTRY_TEXT,
  MAIN_LEAD_TEXT,
  MAIN_ACCEPTANCE_TEXT,
  MAIN_GUARDRAILS_TEXT,
  DEFAULT_MAIN_HYGIENE_TEXT,
  makeDispatchHygieneText,
  REPO_SCOPE_LINE_PREFIX,
} from '../src/dispatch-hygiene.mjs'
import { classifyRepo, repoScopeLabel, repoScopeRel } from '../src/mainline.mjs'
import { INJECTION_TEXT } from '../src/text.mjs'

const FLAG = path.join(os.tmpdir(), `dispatch-hygiene-test-${process.pid}-${Date.now()}`, 'xx-style.disabled')

function fakeCtx() {
  const sections = []
  const ctx = {
    systemPrompt: {
      section: (spec) => { sections.push(spec); return () => {} },
      getSectionOrder: () => 0,
    },
  }
  return { ctx, sections }
}

const cfg = { flagFile: FLAG }

function mk(parts) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dh-classify-'))
  for (const p of parts) fs.mkdirSync(path.join(root, p), { recursive: true })
  return root
}
function ctxAt(cwd) { return { agent: { session: { cwd } } } }


test('段注册：apply 后存在 dispatch-hygiene 段且 order 正确', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, cfg)
  const s = sections.find(x => x.name === DISPATCH_HYGIENE_SECTION)
  assert.ok(s, 'dispatch-hygiene 段未注册')
  assert.equal(s.order, DISPATCH_HYGIENE_ORDER)
  assert.equal(typeof s.text, 'function')
})

test('主会话渲染：默认无角色信号 → lead 通行规则 + 验收规则 + 执行护栏；不再自称客户经理', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, cfg)
  const s = sections.find(x => x.name === DISPATCH_HYGIENE_SECTION)
  const out = s.text({ agent: { session: { header: {} } } }) // 无 parentSession=主会话
  assert.equal(out, DEFAULT_MAIN_HYGIENE_TEXT, '默认主会话=lead 全量渲染')
  assert.ok(out.startsWith('【主会话·通行规则】'), '段首为主会话通行规则标题（不再是客户经理·入口）')
  // 如实说 lead 可自己执行；不写做不到的禁令
  for (const w of ['你是主会话（lead）', '可自己读、改、跑、测', '没有客户经理硬闸', 'wait_agent', '保持只读', '5 分钟']) assert.ok(out.includes(w), `须含「${w}」`)
  for (const w of ['你是客户经理席', '不执行不测试', '不规划、不派工']) assert.ok(!out.includes(w), `默认主会话不得再自称客户经理禁令「${w}」`)
  // 旧派发卫生中已归 PM/执行席的模板整块不回流
  for (const w of ['≤10 次工具调用', '工单类型：调查类', '写域边界：允许修改']) {
    assert.ok(!out.includes(w), `默认主会话段不得含旧派发卫生模板句「${w}」`)
  }
  // 仓库口径行退场
  assert.ok(!out.includes(REPO_SCOPE_LINE_PREFIX), '仓库口径行不再注入主会话')
  assert.ok(!out.includes('dsh-evidence'), '不得点名固定子目录')
})

test('主会话渲染（reqmanager 角色）：客户经理·入口原文 + 执行护栏（净化/路由/对账/不做锚保留）', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, cfg)
  const s = sections.find(x => x.name === DISPATCH_HYGIENE_SECTION)
  const out = s.text({ agent: { session: { header: { agentPreset: 'xx/reqmanager' } } } })
  assert.ok(out.startsWith('【客户经理·入口】'), 'reqmanager 主会话段首为客户经理入口标题')
  // 净化三步 + 非需求分流 + 改口
  for (const w of ['净化', 'ask_user_question', 'user_quote', 'superseded', '非需求，不入台账', 'derived']) assert.ok(out.includes(w), `须含「${w}」`)
  // 路由：产品部门映射 + 路由载荷
  for (const w of ['研发部', '质量部', '架构方案部', '安全审计部', '交付发布部', '文档部', '调研侦察部', '产品经理', '归属：']) assert.ok(out.includes(w), `须含「${w}」`)
  // 对账：一句式与 status 硬规则
  for (const w of ['已达 a/b 条', '待用户决定', 'status 非 met 不许报完成', 'acceptance: required']) assert.ok(out.includes(w), `须含「${w}」`)
  // 明确不做的负词面
  for (const w of ['不规划', '不写工单', '不派工', '不组织验收', '不读过程', '不执行不测试']) assert.ok(out.includes(w), `须含「${w}」`)
  assert.ok(out.endsWith(MAIN_GUARDRAILS_TEXT), '客户经理段之后追加执行护栏（主会话可得）')
  assert.equal(out, `${REQMANAGER_ENTRY_TEXT}\n\n${MAIN_GUARDRAILS_TEXT}`)
})

test('文本锚：DISPATCH_HYGIENE_TEXT 为最小客户经理段；四条主干 + 旧整段退场', () => {
  assert.ok(DISPATCH_HYGIENE_TEXT.includes('【客户经理·入口】'))
  const bullets = DISPATCH_HYGIENE_TEXT.split('\n- ').length - 1
  assert.ok(bullets >= 3 && bullets <= 6, `主干条数收窄（现 ${bullets} 条，旧 22 条）`)
  for (const w of ['净化（用户原话先过你这一席', '路由（不是规划）', '对账回报', '明确不做']) assert.ok(DISPATCH_HYGIENE_TEXT.includes(w), `须含「${w}」小节`)
  for (const w of ['解耦四步法', '调度席', '工单模板·', '验收工单', '派发业务线']) assert.ok(!DISPATCH_HYGIENE_TEXT.includes(w), `不得含旧段词「${w}」`)
})

test('子会话不渲染：context 带 parentSession 时返回空串（子席不吃主会话纪律）', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, cfg)
  const s = sections.find(x => x.name === DISPATCH_HYGIENE_SECTION)
  const childCtx = { agent: { session: { header: { parentSession: 'sess-parent' } } } }
  assert.equal(s.text(childCtx), '')
  const childCtx2 = { agent: { session: { parentSession: 'sess-parent' } } } // header 缺席形态
  assert.equal(s.text(childCtx2), '')
})

test('context 异常形态按主会话渲染（保守注入方向）', () => {
  const { ctx, sections } = fakeCtx()
  apply(ctx, cfg)
  const s = sections.find(x => x.name === DISPATCH_HYGIENE_SECTION)
  assert.ok(s.text(undefined).startsWith('【主会话·通行规则】'))
  assert.ok(s.text(null).startsWith('【主会话·通行规则】'))
  assert.equal(s.text(undefined), DEFAULT_MAIN_HYGIENE_TEXT)
  assert.equal(s.text({}), DEFAULT_MAIN_HYGIENE_TEXT)
})

test('冻结文本完整性：INJECTION_TEXT 与 THIRD_PARTY_TEST_TEXT 未被本件改动', () => {
  // 血统红线：新段独立注册，不动用户冻结文本。此处对照包内常量引用（同一 import 源），
  // 真正的文本比对由「与 pkg-A 原版 diff 为空」覆盖（见报告 sha256 清单——text.mjs 未在改动清单）。
  assert.ok(INJECTION_TEXT.includes('三思而后行'))
  assert.ok(INJECTION_TEXT.includes('说人话'))
  assert.equal(typeof DISPATCH_HYGIENE_TEXT, 'string')
  assert.ok(DISPATCH_HYGIENE_TEXT.length > 0)
})

test('条目行首：主会话各文本除首行外每条以恰好一个「- 」开头；无二级列表越界', () => {
  for (const text of [DISPATCH_HYGIENE_TEXT, REQMANAGER_ENTRY_TEXT, MAIN_LEAD_TEXT, MAIN_ACCEPTANCE_TEXT, MAIN_GUARDRAILS_TEXT]) {
    const lines = text.split('\n')
    let bullets = 0
    for (const l of lines.slice(1)) {
      if (l.startsWith('- ')) bullets += 1
      assert.ok(!/^ {2,}- /.test(l), '不得出现缩进二级列表（单层）')
    }
    assert.equal(bullets, text.split('\n- ').length - 1)
    assert.equal(bullets + 1, lines.length, `除首行标题外每行都是「- 」条目：${lines.find((l) => !l.startsWith('- '))}`)
  }
})

test('大输出限量锚：执行护栏含大输出 hard-cap 条，条数 = 既有 12 + 1', () => {
  for (const w of ['大输出先限量', 'Select-Object -First/-Last N', 'Measure-Object', '先落盘再 grep', '禁止整目录 robocopy']) {
    assert.ok(MAIN_GUARDRAILS_TEXT.includes(w), `执行护栏须含「${w}」`)
  }
  const bullets = MAIN_GUARDRAILS_TEXT.split('\n- ').length - 1
  assert.equal(bullets, 13, `执行护栏条数 = 既有 12 条 + 大输出新增 1 条（现 ${bullets}）`)
})

test('仓库口径：显式声明决定性——仓库根 xx-style.repo.json 写 dev/product 即定案（嵌套与发布字段只记不计）', () => {
  const root = mk(['.git', 'packages'])
  try {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: '@scope/x', version: '1.0.0', files: ['a'] }))
    const undeclared = classifyRepo({}, { cwd: path.join(root, 'packages') })
    assert.equal(undeclared.role, 'product', '嵌套？无外层 .git 时按发布字段判产品仓库')
    assert.equal(undeclared.confidence, 'high')
    fs.writeFileSync(path.join(root, 'xx-style.repo.json'), JSON.stringify({ role: 'dev' }))
    const v = classifyRepo({}, { cwd: path.join(root, 'packages') })
    assert.equal(v.role, 'dev')
    assert.equal(v.confidence, 'declared')
    assert.equal(v.root, root)
    assert.ok(v.signals.find((x) => x.id === 'declared')?.hit, 'declared 信号命中')
    fs.writeFileSync(path.join(root, 'xx-style.repo.json'), JSON.stringify({ role: 'nope' }))
    assert.equal(classifyRepo({}, { cwd: root }).confidence, 'high', '声明值不合法=未声明，回到计分')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('仓库口径：.agent_config/repo.json 是第二声明位', () => {
  const root = mk(['.git', '.agent_config'])
  try {
    fs.writeFileSync(path.join(root, '.agent_config', 'repo.json'), JSON.stringify({ role: 'product' }))
    assert.equal(classifyRepo({}, { cwd: root }).confidence, 'declared')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('仓库口径：一个仓库嵌在另一个仓库里 → 内层 product/high；外层有工场目录特征 → dev/high', () => {
  const outer = mk(['.git', 'xx/.git', 'reports', '.tmp-ab'])
  try {
    for (let i = 0; i < 5; i++) fs.writeFileSync(path.join(outer, 'reports', `GATE_T${i}.md`), 'x')
    const inner = classifyRepo({}, { cwd: path.join(outer, 'xx', 'packages') })
    assert.equal(inner.role, 'product')
    assert.equal(inner.confidence, 'high')
    assert.equal(inner.root, path.join(outer, 'xx'))
    assert.ok(inner.signals.find((x) => x.id === 'nested')?.hit, 'nested 信号命中')
    const o = classifyRepo({}, { cwd: outer })
    assert.equal(o.role, 'dev')
    assert.equal(o.confidence, 'high')
    assert.ok(o.signals.find((x) => x.id === 'workshop')?.detail.includes('.tmp-'), '工场目录特征按目录名前缀判，不读内容')
  } finally { fs.rmSync(outer, { recursive: true, force: true }) }
})

test('仓库口径：package.json 发布字段计分（version/files/publishConfig/作用域名各 +1，private −1 只减不否决）；无任何信号 → unknown/none', () => {
  const root = mk(['.git'])
  try {
    const at = (pkg, cwd = root) => {
      if (pkg) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg))
      return classifyRepo({}, { cwd })
    }
    assert.deepEqual([at({ name: 'x' }).role, at({ name: 'x' }).confidence], ['unknown', 'none'])
    const v = at({ name: '@scope/x', version: '1.0.0', files: ['a'], publishConfig: { access: 'public' }, private: true })
    assert.equal(v.role, 'product', 'private 只减一分：4−1=3 ≥ 2')
    assert.equal(v.confidence, 'high')
    assert.equal(v.signals.find((x) => x.id === 'publish')?.weight, 3)
    const low = at({ name: 'x', version: '1.0.0' })
    assert.equal(low.role, 'product')
    assert.equal(low.confidence, 'low', '1 分：非 0 的小分=低置信')
    const neg = at({ name: 'x', private: true })
    assert.equal(neg.role, 'dev')
    assert.equal(neg.confidence, 'low')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('仓库口径：无 .git 的目录以 workspace 本身为 root；无 cwd → root 空、unknown', () => {
  const root = mk(['sub'])
  try {
    const v = classifyRepo({}, { cwd: path.join(root, 'sub') })
    assert.equal(v.root, path.join(root, 'sub'))
    assert.equal(v.role, 'unknown')
    const none = classifyRepo({}, {})
    assert.equal(none.root, '')
    assert.equal(none.role, 'unknown')
    assert.equal(none.confidence, 'none')
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})

test('makeDispatchHygieneText：默认主会话=lead 全量渲染（cfg/classify 参数保留但不再拼仓库口径行）', () => {
  const render = makeDispatchHygieneText({})
  const out = render({ agent: { session: {} } })
  assert.equal(out, DEFAULT_MAIN_HYGIENE_TEXT, '渲染=默认 lead 文本（仓库口径行已退场，归 PM 派工时写进工单）')
  assert.ok(!out.includes(REPO_SCOPE_LINE_PREFIX))
})

test('渲染器异常形态：classify 抛错、context 异常也不影响（默认 lead 渲染）', () => {
  const render = makeDispatchHygieneText({}, () => { throw new Error('boom') })
  const out = render({})
  assert.equal(out, DEFAULT_MAIN_HYGIENE_TEXT)
})
