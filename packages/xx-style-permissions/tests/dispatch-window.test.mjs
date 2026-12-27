// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/dispatch-window.test.mjs — 派发窗口状态机单测
 * 运行：node --test tests/dispatch-window.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { createDispatchWindow, writeTargetOf, isWriteToolName, dispatchFreezeDenyReason, isReqmanagerLedgerExempt } from '../src/dispatch-window.mjs'

const childPayload = (childId, parentId) => ({
  agent: { id: childId, session: { id: childId, header: { parentSession: parentId } } },
})

test('窗口开：agent/registered 带父链 → 冻结判定成立', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  const s = w.checkWrite('p1', 'C:/ws/src/a.mjs')
  assert.equal(s.activeCount, 1)
  assert.deepEqual(s.children, ['c1'])
})

test('窗口关：agent/disposed 三形态 payload 均可解冻', () => {
  for (const payload of [
    { agent: { id: 'c1', session: { id: 'c1' } } },   // subagent-system.mjs:263 形态 1
    { agent: { id: 'c1' } },                            // 形态 2
    { sessionId: 'c1' },                                // 形态 3
  ]) {
    const w = createDispatchWindow()
    w.onAgentCreated(childPayload('c1', 'p1'))
    w.onAgentDisposed(payload)
    assert.equal(w.checkWrite('p1', 'x').activeCount, 0, `payload=${JSON.stringify(payload)}`)
  }
})

test('窗口关：subagent/end payload（askback 形态 {id}）可解冻', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSubagentEnd({ id: 'c1', runId: 'r1', stopReason: 'completed' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0)
})

test('多子席：全部终结才解冻（部分回报不提前开闸）', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onAgentCreated(childPayload('c2', 'p1'))
  w.onAgentDisposed({ sessionId: 'c1' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1)
  w.onAgentDisposed({ sessionId: 'c2' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0)
})

test('非子代理（无 parentSession）不注册，不产生窗口', () => {
  const w = createDispatchWindow()
  w.onAgentCreated({ agent: { id: 'main-1', session: { id: 'main-1' } } })
  assert.equal(w.checkWrite('main-1', 'x').activeCount, 0)
})

test('孙席注册到子键下，不影响祖父会话判定', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))   // 父→子
  w.onAgentCreated(childPayload('g1', 'c1'))   // 子→孙
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1)   // p1 只有自己的直接子席
  assert.equal(w.checkWrite('c1', 'x').activeCount, 1)   // c1 名下是孙席
  assert.equal(w.checkWrite('g1', 'x').activeCount, 0)
})

test('验收面（N3）：主会话写历史不进冻结判据——noteWrite 后开窗也不冻；只有子席读过才冻', () => {
  const w = createDispatchWindow()
  // 无窗口：touched 也不冻
  w.noteWrite('p1', 'C:/ws/src/a.mjs')
  assert.equal(w.checkWrite('p1', 'C:/ws/src/a.mjs').frozen, false)
  // 开窗：旧判据（写历史）会冻，N3 下子席没读过 → 不冻（今天四次死锁的形态：冻了子席根本不读的文件）
  w.onAgentCreated(childPayload('c1', 'p1'))
  assert.equal(w.checkWrite('p1', 'C:/ws/src/a.mjs').touched, true)
  assert.equal(w.checkWrite('p1', 'C:/ws/src/a.mjs').frozen, false)
  // 子席读过 → 冻
  w.noteChildRead('p1', 'C:/ws/src/a.mjs')
  assert.equal(w.checkWrite('p1', 'C:/ws/src/a.mjs').frozen, true)
  // 开窗但没读过 → 不冻（验收范围外的合法并行）
  assert.equal(w.checkWrite('p1', 'C:/other/b.mjs').frozen, false)
})

test('验收面归一：大小写与反斜杠不影响命中（Windows 路径口径；子席读过集合）', () => {
  const w = createDispatchWindow()
  w.noteChildRead('p1', 'C:\\WS\\SRC\\A.MJS')
  w.onAgentCreated(childPayload('c1', 'p1'))
  assert.equal(w.checkWrite('p1', 'c:/ws/src/a.mjs').frozen, true)
  assert.equal(w.checkWrite('p1', 'C:/WS/SRC/A.MJS').frozen, true)
})

/** 子席会话事件：session 以 id 标识子席；tool/call 形态照宿主（data.name + data.arguments 对象或 JSON 串） */
function childReadEvent(childId, name, args) {
  return [{ id: childId }, { type: 'tool/call', data: { name, arguments: args } }]
}

test('N3 ①：子席 tool/call read/grep/glob 的路径 → 记入父会话读过集合 → 父会话写它被冻', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSessionEvent(...childReadEvent('c1', 'read', { file_path: 'C:/ws/src/a.mjs' }))
  w.onSessionEvent(...childReadEvent('c1', 'grep', { pattern: 'x', path: 'C:/ws/src/b.mjs' }))
  w.onSessionEvent(...childReadEvent('c1', 'glob', { pattern: '**/*.mjs', path: 'C:/ws/src/c.mjs' }))
  // arguments 为 JSON 字符串形态亦收
  w.onSessionEvent(...childReadEvent('c1', 'read', JSON.stringify({ file_path: 'C:/ws/src/d.mjs' })))
  for (const f of ['a', 'b', 'c', 'd']) assert.equal(w.checkWrite('p1', `C:/ws/src/${f}.mjs`).frozen, true, f)
  assert.equal(w.checkWrite('p1', 'C:/ws/src/e.mjs').frozen, false)
})

test('N3 ②：子席没读过的文件（主会话写过）→ 不冻；非读面工具（write/edit/pwsh）不记读过；陌生会话（未注册）读了不记', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.noteWrite('p1', 'C:/ws/deploy-live.mjs')
  assert.equal(w.checkWrite('p1', 'C:/ws/deploy-live.mjs').frozen, false)
  w.onSessionEvent(...childReadEvent('c1', 'edit', { file_path: 'C:/ws/x.mjs' }))
  w.onSessionEvent(...childReadEvent('c1', 'pwsh', { command: 'cat C:/ws/y.mjs' }))
  assert.equal(w.checkWrite('p1', 'C:/ws/x.mjs').frozen, false)
  assert.equal(w.checkWrite('p1', 'C:/ws/y.mjs').frozen, false)
  w.onSessionEvent(...childReadEvent('stranger', 'read', { file_path: 'C:/ws/z.mjs' }))
  assert.equal(w.checkWrite('p1', 'C:/ws/z.mjs').frozen, false)
})

test('N3 ③：子席结束（turn/end）→ 窗口关、不冻；续聊（turn/start）重开 → 读过集合仍在、再冻；session/disposed 清读过集合', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSessionEvent(...childReadEvent('c1', 'read', { file_path: 'C:/ws/a.mjs' }))
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, true)
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/end' })
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').activeCount, 0)
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, false)
  w.onSessionEvent({ id: 'c1' }, { type: 'turn/start' })
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, true)
  w.onSessionDisposed({ id: 'p1' })
  w.onAgentCreated(childPayload('c2', 'p1'))
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, false)
  assert.ok(Object.keys(w.snapshot().childReads).length === 0)
})

test('N3 变异锁（撤读事件记录）：onSessionEvent 删掉 tool/call 记读过分支 → ① 红；撤「只认子席」→ ② 陌生会话段红', () => {
  // 这条锁的是两个不变量在真函数上同时成立：读过才冻（正向）、非子席不记（反向）
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.onSessionEvent(...childReadEvent('c1', 'read', { file_path: 'C:/ws/a.mjs' }))
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, true)
  const w2 = createDispatchWindow()
  w2.onSessionEvent(...childReadEvent('c1', 'read', { file_path: 'C:/ws/a.mjs' })) // 未注册先读
  w2.onAgentCreated(childPayload('c1', 'p1'))
  assert.equal(w2.checkWrite('p1', 'C:/ws/a.mjs').frozen, false)
})

test('session/disposed：窗口与验收面整键清理', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.noteWrite('p1', 'C:/ws/a.mjs')
  w.onSessionDisposed({ id: 'p1' })
  assert.equal(w.checkWrite('p1', 'C:/ws/a.mjs').frozen, false)
  assert.deepEqual(w.snapshot().activeParents, {})
  // 反向索引同步清（子席再 disposed 不复活任何键）
  w.onAgentDisposed({ sessionId: 'c1' })
  assert.deepEqual(w.snapshot().activeParents, {})
})

test('解冻双通道：agent/disposed 与 subagent/end 任一到达即可关窗（单一事件不可靠的对冲）', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  // 无关 id 不误清
  w.onSubagentEnd({ id: 'unknown-x' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 1)
  // 正确 id 经 subagent/end 通道解冻
  w.onSubagentEnd({ id: 'c1' })
  assert.equal(w.checkWrite('p1', 'x').activeCount, 0)
})

test('writeTargetOf/isWriteToolName：写面工具与目标提取', () => {
  assert.deepEqual(isWriteToolName('write'), true)
  assert.deepEqual(isWriteToolName('edit'), true)
  assert.deepEqual(isWriteToolName('pwsh'), false)  // shell 不硬拦（边界，头注）
  assert.deepEqual(isWriteToolName('read'), false)
  assert.equal(writeTargetOf({ file_path: 'C:/x' }), 'C:/x')
  assert.equal(writeTargetOf({ path: 'C:/y' }), 'C:/y')
  assert.equal(writeTargetOf({ command: 'x' }), null)
  assert.equal(writeTargetOf(undefined), null)
})

test('deny 文案：含两条一步可达出路（疏优于堵）', () => {
  const msg = dispatchFreezeDenyReason('C:/ws/src/a.mjs', 2)
  assert.ok(msg.includes('等全部子席回报'))
  assert.ok(msg.includes('interrupt_agent'))
  assert.ok(msg.includes('2 个子代理'))
})

test('snapshot：观察面形状稳定（测试/总装消费）', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('c1', 'p1'))
  w.noteWrite('p1', 'C:/ws/a.mjs')
  const s = w.snapshot()
  assert.deepEqual(s.activeParents, { p1: ['c1'] })
  assert.deepEqual(s.touchedFiles, { p1: ['c:/ws/a.mjs'] })
})

// ── A4 陈旧读集修复（N3_FIX_IMPL_20261223）：冻结集只算当前活跃子席的读桶；dispose 剔读 ──
test('A4 ①陈旧读集：子席 A 读 X 后 turn/end，换派 B（没读 X）→ 写 X 不冻；B 自己读的 Y 仍冻', () => {
  const w = createDispatchWindow()
  const X = 'C:/ws/deploy-live.mjs'
  const Y = 'C:/ws/other.mjs'
  w.onAgentCreated(childPayload('A', 'P'))
  w.onSessionEvent(...childReadEvent('A', 'read', { file_path: X }))
  assert.equal(w.checkWrite('P', X).frozen, true)
  w.onSessionEvent({ id: 'A' }, { type: 'turn/end' })
  w.onAgentCreated(childPayload('B', 'P'))
  w.onSessionEvent(...childReadEvent('B', 'read', { file_path: Y }))
  // 反向（不误冻）：A 的历史读不借给 B
  assert.equal(w.checkWrite('P', X).frozen, false)
  // 正向（不放松）：B 自己读的照冻
  assert.equal(w.checkWrite('P', Y).frozen, true)
  // 观察面：A 只是 turn/end 未 dispose，其读仍在快照（供审计），但不进冻结判据
  assert.deepEqual(w.snapshot().childReads.P.sort(), ['c:/ws/deploy-live.mjs', 'c:/ws/other.mjs'])
})

test('A4 ②dispose 剔读：agent/disposed 后该子席读桶从父会话剔除；多子席只剔该席的贡献', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('A', 'P'))
  w.onAgentCreated(childPayload('B', 'P'))
  w.onSessionEvent(...childReadEvent('A', 'read', { file_path: 'C:/ws/x.mjs' }))
  w.onSessionEvent(...childReadEvent('B', 'read', { file_path: 'C:/ws/y.mjs' }))
  assert.equal(w.checkWrite('P', 'C:/ws/x.mjs').frozen, true)
  assert.equal(w.checkWrite('P', 'C:/ws/y.mjs').frozen, true)
  w.onAgentDisposed({ sessionId: 'A' })
  assert.equal(w.checkWrite('P', 'C:/ws/x.mjs').frozen, false) // A 的贡献已剔
  assert.equal(w.checkWrite('P', 'C:/ws/y.mjs').frozen, true) // B 仍在，y 仍冻
  assert.deepEqual(w.snapshot().childReads.P, ['c:/ws/y.mjs'])
  w.onAgentDisposed({ sessionId: 'B' })
  assert.equal(w.snapshot().childReads.P, undefined) // 桶空 → 父键一起删
})

test('A4 ③dispose 三通道都剔读：subagent/end 与 session/disposed（子席）后，新子席不继承旧读', () => {
  for (const [label, dispose] of [
    ['subagent/end', (w) => w.onSubagentEnd({ id: 'A' })],
    ['session/disposed', (w) => w.onSessionDisposed({ id: 'A' })],
  ]) {
    const w = createDispatchWindow()
    w.onAgentCreated(childPayload('A', 'P'))
    w.onSessionEvent(...childReadEvent('A', 'read', { file_path: 'C:/ws/x.mjs' }))
    assert.equal(w.checkWrite('P', 'C:/ws/x.mjs').frozen, true, label)
    dispose(w)
    assert.equal(w.checkWrite('P', 'C:/ws/x.mjs').activeCount, 0, label)
    w.onAgentCreated(childPayload('B', 'P'))
    assert.equal(w.checkWrite('P', 'C:/ws/x.mjs').frozen, false, label)
    assert.equal(w.snapshot().childReads.P, undefined, label)
  }
})

// ── 目录 grep 漏冻修复：读面不展开文件系统，写入路径按目录前缀命中（零 IO、成本有界）──
test('①子席 grep 目录 → 目录内写入被冻（正向）；目录外与同前缀兄弟目录不冻（反向）', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('A', 'P'))
  w.onSessionEvent(...childReadEvent('A', 'grep', { pattern: 'foo', path: 'C:\\ws\\packages' }))
  // 正向：目录内任意深度（含新文件）都冻
  assert.equal(w.checkWrite('P', 'C:/ws/packages/xx-style-foo/src/a.mjs').frozen, true)
  assert.equal(w.checkWrite('P', 'C:\\WS\\Packages\\b.mjs').frozen, true)
  // 反向：目录外不冻；同前缀字符串但非该目录的兄弟（packages-v2）也不冻
  assert.equal(w.checkWrite('P', 'C:/ws/packages-v2/c.mjs').frozen, false)
  assert.equal(w.checkWrite('P', 'C:/ws/other/d.mjs').frozen, false)
})

test('②目录读面尾斜杠归一 + 只归读它的活跃子席：glob 目录 / 换派后不继承 / dispose 后解冻', () => {
  const w = createDispatchWindow()
  w.onAgentCreated(childPayload('A', 'P'))
  w.onSessionEvent(...childReadEvent('A', 'glob', { pattern: '**/*.mjs', path: 'C:/ws/src/' }))
  assert.equal(w.checkWrite('P', 'C:/ws/src/deep/nested/x.mjs').frozen, true)
  assert.equal(w.checkWrite('P', 'C:/ws/src2/x.mjs').frozen, false)
  // 换派 B（未扫该目录）→ 不冻
  w.onSessionEvent({ id: 'A' }, { type: 'turn/end' })
  w.onAgentCreated(childPayload('B', 'P'))
  assert.equal(w.checkWrite('P', 'C:/ws/src/x.mjs').frozen, false)
  // B 自己 grep 该目录（无尾斜杠）→ 仍冻
  w.onSessionEvent(...childReadEvent('B', 'grep', { pattern: 'x', path: 'C:/ws/src' }))
  assert.equal(w.checkWrite('P', 'C:/ws/src/x.mjs').frozen, true)
  // B dispose → 目录前缀不再冻
  w.onAgentDisposed({ sessionId: 'B' })
  w.onAgentCreated(childPayload('C', 'P'))
  assert.equal(w.checkWrite('P', 'C:/ws/src/x.mjs').frozen, false)
})

// ── M5① 教句示例对齐 M6 看板节点行格式 ──
/** M6 parseTaskGraphRows 口径镜像（plugin/dsh-closure-gate/lib/check.js:141,205-222）：`- [ID] 名称 ── 状态 ── …`，状态以「完」开头＝已完 */
function parseM6Rows(text) {
  const rows = []
  for (const raw of String(text).split(/\r?\n/)) {
    const m = raw.match(/^\s*-\s*\[([^\]]+)\]\s*(.*)$/)
    if (!m) continue
    const parts = m[2].split('──').map((s) => s.replace(/\*\*/g, '').trim())
    rows.push({ id: m[1].trim(), name: parts[0] ?? '', status: parts[1] ?? '', done: /^完/.test(parts[1] ?? ''), raw })
  }
  return rows
}
const TEACH_EXAMPLE = '- [ID] <对象> ── 待派 ── <改期条件>'

test('M5① deny 教句示例可被 M6 解析器认作未完节点：b 段同标识条目 missing=0；旧示例 0 行', () => {
  const msg = dispatchFreezeDenyReason('C:/ws/deploy-live.mjs', 1)
  assert.ok(msg.includes(TEACH_EXAMPLE), 'deny 文案须含看板行示例')
  const filled = TEACH_EXAMPLE.replace('[ID]', '[N3-DEFER]').replace('<对象>', 'deploy-live.mjs').replace('<改期条件>', '全部子席回报后')
  const rows = parseM6Rows(`## 待落\n${filled}\n`)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].id, 'N3-DEFER')
  assert.equal(rows[0].name, 'deploy-live.mjs')
  assert.equal(rows[0].status, '待派')
  assert.equal(rows[0].done, false)
  // M6 第八类：b 段条目带 deploy-live.mjs → 命中该未完行 → missing=0（不误打回）
  const t = 'deploy-live.mjs'
  assert.equal(rows.some((r) => !r.done && (r.id.toLowerCase().includes(t) || r.name.toLowerCase().includes(t) || r.raw.toLowerCase().includes(t))), true)
  // 变异③护栏：旧示例（无方括号 ID）同一解析器 0 行
  assert.equal(parseM6Rows('- deploy-live.mjs ── 原意图 ── 改期条件').length, 0)
})

test('M5① 三处教句同格式：write-guard 拒因与注入段（decide.js:56 / injection-config.json:86）同含看板行示例且 JSON 合法', async () => {
  const { existsSync, readFileSync } = await import('node:fs')
  const { fileURLToPath, pathToFileURL } = await import('node:url')
  const path = await import('node:path')
  // 向上找仓库根（含 plugin/write-guard）：权限包独立拷贝运行找不到时跳过该副本核（本仓内必命中）
  let dir = path.dirname(fileURLToPath(import.meta.url))
  let root = null
  for (let i = 0; i < 8; i++) {
    dir = path.dirname(dir)
    if (existsSync(path.join(dir, 'plugin', 'write-guard', 'lib', 'decide.js'))) { root = dir; break }
  }
  if (!root) return
  const { denyMessage } = await import(pathToFileURL(path.join(root, 'plugin', 'write-guard', 'lib', 'decide.js')).href)
  const msg = denyMessage()
  const cfg = JSON.parse(readFileSync(path.join(root, 'plugin', 'write-guard', 'injection-config.json'), 'utf8'))
  const sec = cfg.sections.find((s) => s.name === 'write-guard/constraint')
  assert.ok(sec && typeof sec.text === 'string')
  for (const [label, text] of [['decide.denyMessage', msg], ['injection-config write-guard/constraint', sec.text]]) {
    assert.ok(text.includes(TEACH_EXAMPLE), `${label} 须含同一看板行示例`)
    const extracted = text.match(/- \[[^\]\n]+\] [^─\n]+ ── 待派 ── [^（，。\n]+/)?.[0]
    assert.ok(extracted, `${label} 可抽出示例行`)
    const rows = parseM6Rows(`## 待落\n${extracted}\n`)
    assert.equal(rows.length, 1, `${label} 示例可被 M6 解析`)
    assert.equal(rows[0].status, '待派', label)
    assert.equal(rows[0].done, false, label)
  }
})

test('R12 台账豁免纯函数：仅 xx/reqmanager 写规范化的 <会话 cwd>/REQ.jsonl（大小写不敏感/任意分隔符）豁免；子目录、其它目录、..、UNC、缺 cwd、其它 preset/文件名不豁免', () => {
  const ROOT = 'C:/ws'
  for (const p of ['REQ.jsonl', 'C:/ws/REQ.jsonl', 'C:\\ws\\REQ.jsonl', 'c:/ws/req.JSONL', 'REQ.JSONL', 'C:/ws/REQ.jsonl/']) {
    assert.equal(isReqmanagerLedgerExempt(p, 'xx/reqmanager', ROOT), true, `应豁免：${p}`)
  }
  // 收紧反例：任意目录 basename 匹配一律不再豁免
  for (const p of ['C:/ws/src/REQ.jsonl', 'C:\\ws\\src\\REQ.jsonl', 'C:/ws/sub/REQ.jsonl', 'C:/ws/reports/REQ.jsonl', 'C:/other/REQ.jsonl', 'C:/other/project/data/REQ.jsonl', 'D:/ws/REQ.jsonl', '../REQ.jsonl', '..\\REQ.jsonl', 'C:/ws/../REQ.jsonl', 'C:/ws/src/../REQ.jsonl', '//server/share/REQ.jsonl', '\\\\server\\share\\REQ.jsonl', '\\\\?\\C:\\ws\\REQ.jsonl']) {
    assert.equal(isReqmanagerLedgerExempt(p, 'xx/reqmanager', ROOT), false, `不得豁免（非规范根路径）：${p}`)
  }
  // 缺会话 cwd / UNC 根 → 不豁免（fail-closed）
  for (const cwd of [undefined, null, '', '   ', '//server/share', '\\\\server\\share']) {
    assert.equal(isReqmanagerLedgerExempt('C:/ws/REQ.jsonl', 'xx/reqmanager', cwd), false, `缺/非法 cwd 不得豁免：${String(cwd)}`)
  }
  for (const p of ['C:/ws/REQ.jsonl.bak', 'C:/ws/REQ.jsonl.tmp', 'C:/ws/xREQ.jsonl', 'C:/ws/REQ.json', 'C:/ws/reports/REQ.jsonl.md', 'C:/ws/dequantize.py', '', null]) {
    assert.equal(isReqmanagerLedgerExempt(p, 'xx/reqmanager', ROOT), false, `不得豁免：${p}`)
  }
  for (const preset of ['xx/dispatcher', 'xx/tester', 'xx/implementer', 'default', '', null, undefined]) {
    assert.equal(isReqmanagerLedgerExempt('C:/ws/REQ.jsonl', preset, ROOT), false, `非 xx/reqmanager 不得豁免：${preset}`)
  }
})
