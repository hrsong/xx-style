// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import {
  workspaceOf,
  resolveAnchoredPath,
  resolveMainlinePath,
  resolveIssuesPath,
  resolveGoalsPath,
  resolveWishlistPath,
  resolveMemoryRoot,
  makeMainlineReader,
  makeIssuesReader,
  selectOpenIssues,
  makeGoalsReader,
  makeWishlistReader,
  selfcheckMainline,
  checkWriteBoundary,
  MAINLINE_SECTION,
  MAINLINE_MISSING_TEXT,
  ISSUES_SECTION,
  GOALS_SECTION,
  WISHLIST_SECTION,
} from '../src/mainline.mjs'
import { tmpDir, write } from './_helpers.mjs'

const ws = () => {
  const d = tmpDir()
  return d
}
const ctxOf = (cwd) => ({ agent: { session: { cwd } } })

test('mainline：四个段名固定', () => {
  assert.equal(MAINLINE_SECTION, 'xx-style/mainline')
  assert.equal(ISSUES_SECTION, 'xx-style/issues')
  assert.equal(GOALS_SECTION, 'xx-style/goals')
  assert.equal(WISHLIST_SECTION, 'xx-style/wishlist')
})

test('mainline：workspaceOf 取会话 cwd，取不到返 null', () => {
  const d = ws()
  assert.equal(workspaceOf(ctxOf(d)), path.resolve(d))
  assert.equal(workspaceOf({ agent: { session: { header: { cwd: d } } } }), path.resolve(d))
  assert.equal(workspaceOf({ agent: { cwd: d } }), path.resolve(d))
  assert.equal(workspaceOf({}), null)
  assert.equal(workspaceOf(null), null)
})

test('mainline：路径优先级 显式 config > 会话 workspace > cwd 兜底', () => {
  const d = ws()
  const explicit = path.join(d, 'custom.md')
  assert.equal(resolveAnchoredPath(explicit, ctxOf(d), ['X.md']), path.resolve(explicit))
  assert.equal(resolveAnchoredPath(null, ctxOf(d), ['X.md']), path.join(path.resolve(d), 'X.md'))
  assert.equal(resolveAnchoredPath(null, {}, ['X.md']), path.join(process.cwd(), 'X.md'))
})

test('mainline：四条缺省路径按会话 workspace 拼装', () => {
  const d = ws()
  const ctx = ctxOf(d)
  assert.equal(resolveMainlinePath({}, ctx), path.join(path.resolve(d), 'MAINLINE.md'))
  assert.equal(resolveIssuesPath({}, ctx), path.join(path.resolve(d), 'reports', 'ISSUES.md'))
  assert.equal(resolveGoalsPath({}, ctx), path.join(path.resolve(d), 'reports', 'GOAL_TREE.md'))
  assert.equal(resolveWishlistPath({}, ctx), path.join(path.resolve(d), 'WISHLIST.md'))
  assert.equal(resolveMemoryRoot({}, ctx), path.resolve(d))
})

test('mainline：读取器——文件在场返全文，缺席返显式警示（带预期路径，且声明缺失不构成创建许可）', () => {
  const d = ws()
  const file = write(path.join(d, 'MAINLINE.md'), '# 主线\n做 XX\n')
  const reader = makeMainlineReader({ mainlinePath: file })
  assert.equal(reader({}), '# 主线\n做 XX\n')
  const missing = makeMainlineReader({ mainlinePath: path.join(d, 'nope.md') })
  const text = missing({})
  assert.ok(text.startsWith(MAINLINE_MISSING_TEXT))
  assert.ok(text.includes(path.join(d, 'nope.md')))
  // 「预期路径」会被读成创建授权（模型引用这些路径后在 ws 建档），
  // 故缺失文案必须同时带否许可句——警示照旧（M3 不静默），但不构成创建许可。
  assert.ok(text.includes('缺失不构成创建许可'))
})

test('mainline：空白文件按缺失处理（不注入空段）', () => {
  const d = ws()
  const file = write(path.join(d, 'ISSUES.md'), '  \n\t\n')
  assert.ok(makeIssuesReader({ issuesPath: file })({}).includes('问题清单缺失'))
})

test('mainline：目标树读取器只取 L3→维护规则段', () => {
  const d = ws()
  const file = write(
    path.join(d, 'GOAL_TREE.md'),
    '# GOAL_TREE\n\n说明行\n\n## L3 本周\n- 目标一\n\n## L4 当下\n- 动作一\n\n## 维护规则\n- 规则一\n',
  )
  const text = makeGoalsReader({ goalsPath: file })({})
  assert.match(text, /## L3 本周/)
  assert.match(text, /动作一/)
  assert.match(text, /完整树见 GOAL_TREE\.md/)
  assert.ok(!text.includes('规则一'), '维护规则段不得注入')
})

test('mainline：愿望读取器与缺失文案', () => {
  const d = ws()
  const file = write(path.join(d, 'WISHLIST.md'), '| W-a | 愿望 |')
  assert.match(makeWishlistReader({ wishlistPath: file })({}), /W-a/)
  assert.match(makeWishlistReader({ wishlistPath: path.join(d, 'none.md') })({}), /项目愿望缺失/)
})

test('mainline：selfcheckMainline 全部判据通过（缺失形态）', () => {
  const d = ws()
  const { results, mainlinePath } = selfcheckMainline({ mainlinePath: path.join(d, 'missing.md') })
  assert.ok(mainlinePath.endsWith('missing.md'))
  for (const r of results) assert.equal(r.pass, true, `${r.check} 应通过`)
})

test('mainline：只读边界扫描器能抓出写调用', () => {
  assert.equal(checkWriteBoundary('const x = fs.readFileSync(p)').pass, true)
  const bad = checkWriteBoundary('fs.writeFileSync(p, t)')
  assert.equal(bad.pass, false)
  assert.deepEqual(bad.hits, ['writeFileSync'])
})

// ── CTX-INJ：问题清单每轮注入只挑未闭合项 ──
const SAMPLE_ISSUES = [
  '# 清单',
  '',
  '> 原则：closed 必须带证据锚',
  '',
  '## 清单',
  '',
  '| ID | 问题 | 状态 | 回头条件 | test |',
  '|---|---|---|---|---|',
  '| Q01 | 开着的甲 | **open** | 条件甲 | TC-1 |',
  '| Q02 | 已关的乙 | **closed** | 已闭环 | none |',
  '| Q03 | 停泊的丙 | **parked** | 等窗口 | none |',
  '',
  '### Q01 开着的甲',
  '- 状态：open',
  '- 层级：项目',
  '- 证据档：—（未闭环，不要求）',
  '- 为什么没解决：原因甲',
  '- 回头条件：条件甲',
  '- 证据：原始证据甲',
  '',
  '### Q02 已关的乙',
  '- 状态：closed（独立验收 PASS）',
  '- 证据档：reports/X.md',
  '- 为什么没解决：已解决',
  '- 回头条件：—',
  '',
  '### Q03 停泊的丙',
  '- 状态：parked（等条件）',
  '- 证据档：—',
  '- 为什么没解决：等窗口',
  '- 回头条件：窗口开时',
  '',
  '## 维护规则',
  '1. 新问题：发现即加',
].join('\n')

test('CTX-INJ：未闭合行原样保留、closed 清单行与详情不进注入、未闭合详情只留三字段', () => {
  const r = selectOpenIssues(SAMPLE_ISSUES, 'reports/ISSUES.md')
  assert.equal(r.slim, true)
  assert.ok(r.text.includes('| Q01 | 开着的甲 | **open** | 条件甲 | TC-1 |'), '未闭合行原样')
  assert.ok(r.text.includes('| Q03 | 停泊的丙 | **parked** | 等窗口 | none |'), 'parked 行也在')
  assert.ok(!r.text.includes('| Q02 |'), 'closed 清单行不进注入')
  assert.ok(!r.text.includes('### Q02'), 'closed 详情不进注入')
  assert.ok(!r.text.includes('证据档：reports/X.md'), 'closed 详情的字段也不进')
  assert.ok(r.text.includes('### Q01 开着的甲'))
  assert.ok(r.text.includes('- 为什么没解决：原因甲'))
  assert.ok(r.text.includes('- 回头条件：条件甲'))
  assert.ok(!r.text.includes('原始证据甲'), '未闭合详情只留三字段：证据行不进')
  assert.ok(!r.text.includes('新问题：发现即加'), '维护规则段正文不进每轮注入')
  assert.ok(r.text.includes('需要时读全文：reports/ISSUES.md'), '末尾指针指全文')
  assert.ok(r.text.length < SAMPLE_ISSUES.length, '确实变短')
})

test('CTX-INJ：认不出格式（无状态行）→ 全文原样返回，不丢项', () => {
  const plain = '# 手写清单\n- 第一件事\n- 第二件事\n'
  const r = selectOpenIssues(plain, 'reports/ISSUES.md')
  assert.equal(r.slim, false)
  assert.equal(r.text, plain)
})

test('CTX-INJ：makeIssuesReader 走瘦身输出；缺失文件仍返缺失警示（带否许可句）', () => {
  const d = ws()
  const file = write(path.join(d, 'ISSUES.md'), SAMPLE_ISSUES)
  const text = makeIssuesReader({ issuesPath: file })({})
  assert.ok(text.includes('开着的甲'))
  assert.ok(!text.includes('已关的乙'))
  const missing = makeIssuesReader({ issuesPath: path.join(d, 'none.md') })({})
  assert.ok(missing.includes('问题清单缺失'))
  assert.ok(missing.includes('缺失不构成创建许可'))
})

test('CTX-INJ：散落在详情之间的追加清单行也按状态取舍', () => {
  const doc = [
    '## 清单',
    '| ID | 问题 | 状态 | 回头条件 | test |',
    '|---|---|---|---|---|',
    '| Q01 | 甲 | **open** | 条件甲 | none |',
    '',
    '### Q01 甲',
    '- 状态：open',
    '- 为什么没解决：原因甲',
    '- 回头条件：条件甲',
    '',
    '| Q02 | 乙 | **closed** | 已闭环 | none |',
    '| Q03 | 丙 | **open** | 条件丙 | none |',
    '',
    '### Q03 丙',
    '- 状态：open',
    '- 为什么没解决：原因丙',
    '- 回头条件：条件丙',
  ].join('\n')
  const r = selectOpenIssues(doc, 'x.md')
  assert.ok(r.text.includes('| Q03 | 丙 | **open** |'))
  assert.ok(!r.text.includes('| Q02 | 乙 |'))
  assert.ok(r.text.includes('### Q03 丙'))
  assert.ok(r.text.includes('- 回头条件：条件甲') && r.text.includes('- 回头条件：条件丙'))
})

test('CTX-INJ：详情节状态写成粗体 **closed** 也按 closed 丢（Q65 变体）', () => {
  const doc = [
    '## 清单',
    '| ID | 问题 | 状态 | 回头条件 | test |',
    '|---|---|---|---|---|',
    '| Q01 | 甲 | **open** | 条件甲 | none |',
    '| Q65 | 审批卡 UI | **closed**（随某件撤回） | 已闭环 | none |',
    '',
    '### Q01 甲',
    '- 状态：open',
    '- 为什么没解决：原因甲',
    '- 回头条件：条件甲',
    '',
    '### Q65 审批卡 UI：弹在右下方点不到 / 只出两键',
    '- 状态：**closed**（证据锚：reports/X.md）',
    '- 为什么没解决：已解决（工作副本未上役）',
    '- 回头条件：用户批上役后按四闸发布',
    '- 备注：粗体状态变体不应进注入',
  ].join('\n')
  const r = selectOpenIssues(doc, 'x.md')
  assert.ok(r.text.includes('### Q01 甲'))
  assert.ok(!r.text.includes('### Q65'), 'Q65 粗体 closed 标题不得进注入')
  assert.ok(!r.text.includes('**closed**'), 'Q65 粗体 closed 状态行不得进注入')
  assert.ok(!r.text.includes('审批卡 UI'), 'Q65 行与详情都不得进注入')
  assert.equal(r.dropped, 1)
  assert.equal(r.kept, 1)
})

test('CTX-INJ：未闭合详情节状态也带粗体（**open**）时照常保留', () => {
  const doc = [
    '## 清单',
    '| ID | 问题 | 状态 | 回头条件 | test |',
    '|---|---|---|---|---|',
    '| Q07 | 粗体开 | **open** | 条件 | none |',
    '| Q08 | 已关 | **closed** | 已闭环 | none |',
    '',
    '### Q07 粗体开',
    '- 状态：**open**',
    '- 为什么没解决：原因',
    '- 回头条件：条件',
    '',
    '### Q08 已关',
    '- 状态：**closed**（锚）',
    '- 为什么没解决：已解决',
  ].join('\n')
  const r = selectOpenIssues(doc, 'x.md')
  assert.ok(r.text.includes('### Q07 粗体开'), '粗体 open 照常保留')
  assert.ok(r.text.includes('| Q07 | 粗体开 |'))
  assert.ok(!r.text.includes('Q08'))
})
