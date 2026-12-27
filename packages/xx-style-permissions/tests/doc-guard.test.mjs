// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/doc-guard.test.mjs — 文档写盘闸：onPreExecute 集成 + 纯函数
 * 场景：产品仓拒写命中 3 / 未命中放行 2 / 开发仓不判 1 / edit 只查新增 1 / 子席写永久文档拒 2（含带授权放行 1）/ 主会话放行 1 / 开关关 1 / 异常放行 1
 * 运行：node --test tests/doc-guard.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as plugin from '../src/index.mjs'
import { judgeDocGuard, patchTargetPaths, childKindOf, contentTextOf, normalizeTargetPath, isTrustedGrantSender } from '../src/doc-guard.mjs'
import { permanentDocList, parseCanonCell, extractDocWriteGrants, makeWordDetector } from '../src/doc-guard.mjs'

const WORDS = /\bISSUE-[A-Z]{1,5}-?\d+|\benv-[a-z0-9-]+\b|fixtures\/sample\//
const PRODUCT_WORDS = ['内部代号-甲', '内部代号-乙']


/** 临时仓库：mkdir + 可选 .git + xx-style.repo.json + 可选 docs/DOC_BOOK.md §四表 */
function mkRepo({ role, book = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'docguard-'))
  fs.mkdirSync(path.join(dir, '.git'))
  if (role) fs.writeFileSync(path.join(dir, 'xx-style.repo.json'), JSON.stringify({ role }))
  fs.mkdirSync(path.join(dir, 'docs'))
  if (book) {
    fs.writeFileSync(path.join(dir, 'WORKFLOW.md'), '# w\n')
    fs.writeFileSync(path.join(dir, 'docs', 'DOC_BOOK.md'), '# B\n\n## 四、单例表\n\n| 方面 | 正典路径 | version |\n|---|---|---|\n| 工作方法 | `WORKFLOW.md` | 1.0 |\n| 文档制度 | `DOC_BOOK.md`（本档）+ 细约定 `DOC_TREE_CONVENTION.md` | 1.0 |\n')
    fs.writeFileSync(path.join(dir, 'docs', 'DOC_TREE_CONVENTION.md'), '# c\n')
  }
  return dir
}

function fakeCtx({ killswitch = null, settingsDocGuard, configDocGuard } = {}) {
  const services = new Map()
  const logs = []
  const warns = []
  const listeners = new Map()
  services.set('xx-style.settings', {
    loadConfig: (wd) => ({
      compatConfigDir: 'C:/home/t/.claude', workdir: wd, paths: {},
      perSource: { user: null, project: null, local: null, policy: null },
      settings: { permissions: {}, ...(settingsDocGuard ? { docGuard: settingsDocGuard } : {}) },
    }),
  })
  if (killswitch) services.set('hooksKillswitch', killswitch)
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: { restrict: () => () => {}, definitions: () => ['read', 'write', 'edit', 'bash', 'subagent'].map((n) => ({ name: n })) },
    logger: { warn: (m) => warns.push(m), info: (m) => logs.push(m) },
  }
  return { ctx, services, logs, warns, listeners }
}

function boot(opts = {}) {
  const h = fakeCtx(opts)
  plugin.apply(h.ctx, opts.configDocGuard ? { docGuard: opts.configDocGuard, log: (m) => h.logs.push(m) } : { log: (m) => h.logs.push(m) })
  return { ...h, onPre: h.listeners.get('tools/pre-execute') }
}

const exec = (name, args, cwd, session = {}) => ({ name, arguments: args, agent: { session: { id: session.id ?? 's1', cwd, ...session } } })
const nextAllow = async () => ({ kind: 'allow' })
const CHILD = { id: 'child-1', header: { parentSession: 'lead', origin: 'subagent' } }

const clean = (dirs) => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }) }

// —— ① 产品仓洁净守卫 ——
test('产品仓拒写命中 3 例：write 全文含判据编号 / 槽名 / 工场路径词 → deny，文案给一步可达出路', async () => {
  const dir = mkRepo({ role: 'product' })
  try {
    const { onPre } = boot({ settingsDocGuard: { words: WORDS } })
    const cases = [
      { id: '问题编号', content: '回归跑 ISSUE-QA14 通过', hit: 'ISSUE-QA14' },
      { id: '环境名', content: '该行为在 env-sample-a 上验证', hit: 'env-sample-a' },
      { id: '夹具路径词', content: '见 fixtures/sample/ 产物', hit: 'fixtures/sample/' },
    ]
    for (const c of cases) {
      let nextCalled = 0
      const d = await onPre(exec('write', { file_path: path.join(dir, 'README.md'), content: c.content }, dir), async () => { nextCalled++ })
      assert.equal(d.kind, 'deny', c.id)
      assert.equal(nextCalled, 0)
      assert.ok(d.reason.includes('产品仓不写开发叙述'), '文案含标题句')
      assert.ok(d.reason.includes(c.hit), `文案点名命中的词 ${c.hit}`)
      assert.ok(d.reason.includes('reports/') && d.reason.includes('产品口径'), '文案给两条一步可达出路')
    }
  } finally { clean([dir]) }
})

test('未命中放行 2 例：产品口径正文 / 只在 old_string 里出现工场词（词表已配）', async () => {
  const dir = mkRepo({ role: 'product' })
  try {
    const { onPre } = boot({ settingsDocGuard: { words: WORDS } })
    let d = await onPre(exec('write', { file_path: path.join(dir, 'README.md'), content: '# xx-style-permissions\n\n权限引擎：把 permissions 规则编译为 pre-execute 判定。' }, dir), nextAllow)
    assert.equal(d.kind, 'allow')
    // old_string 含工场词，new_string 干净 → 放行（既有文本不是拒绝理由）
    d = await onPre(exec('edit', { file_path: path.join(dir, 'README.md'), old_string: '## ISSUE-QA14 回归', new_string: '## 回归' }, dir), nextAllow)
    assert.equal(d.kind, 'allow')
  } finally { clean([dir]) }
})

test('开发仓不判 1 例：role=dev 同样含 ISSUE-QA14 的内容照常放行（词表已配）', async () => {
  const dir = mkRepo({ role: 'dev' })
  try {
    const { onPre } = boot({ settingsDocGuard: { words: WORDS } })
    const d = await onPre(exec('write', { file_path: path.join(dir, 'reports', 'X.md'), content: 'ISSUE-QA14 实测', }, dir), nextAllow)
    assert.equal(d.kind, 'allow')
  } finally { clean([dir]) }
})

test('edit 只查新增 1 例：old_string 含工场词、new_string 干净 → 放行；new_string 含 → 拒（字符串数组词表）', async () => {
  const dir = mkRepo({ role: 'product' })
  try {
    const { onPre } = boot({ configDocGuard: { words: PRODUCT_WORDS } })
    let d = await onPre(exec('edit', { file_path: path.join(dir, 'README.md'), old_string: '内部代号-甲', new_string: '部署流程' }, dir), nextAllow)
    assert.equal(d.kind, 'allow', '既有文本不触发')
    d = await onPre(exec('edit', { file_path: path.join(dir, 'README.md'), old_string: '部署流程', new_string: '内部代号-乙' }, dir), nextAllow)
    assert.equal(d.kind, 'deny', '新增文本触发')
  } finally { clean([dir]) }
})

// —— ② 永久文档写权 ——
test('子席写永久文档拒 2 例（含带授权放行 1 例）：§四表解析出的 WORKFLOW.md 与 docs/DOC_BOOK.md', async () => {
  const dir = mkRepo({ book: true })
  try {
    const docs = permanentDocList(dir)
    assert.ok(docs.includes('WORKFLOW.md') && docs.includes('docs/DOC_BOOK.md') && docs.includes('docs/DOC_TREE_CONVENTION.md'), `清单解析：${docs}`)
    const { onPre, listeners, services } = boot()
    // 拒 1：相对路径
    let d = await onPre(exec('write', { file_path: 'WORKFLOW.md', content: '# 改' }, dir, CHILD), nextAllow)
    assert.equal(d.kind, 'deny')
    assert.ok(d.reason.includes('永久文档写权=用户与主会话；子会话只读'))
    assert.ok(d.reason.includes('doc-write-grant: WORKFLOW.md'), '文案给出授权写法')
    // 拒 2：绝对路径 + 反斜杠
    d = await onPre(exec('edit', { file_path: path.join(dir, 'docs', 'DOC_BOOK.md'), old_string: 'a', new_string: 'b' }, dir, CHILD), nextAllow)
    assert.equal(d.kind, 'deny')
    // 放行：同 session 最近 user/message 带显式授权
    listeners.get('session/event')({ id: 'child-1', header: { id: 'child-1', parentSession: 'lead', origin: 'subagent' } }, { type: 'user/message', data: { content: '改文档。\ndoc-write-grant: docs/DOC_BOOK.md\n改完回报。' } })
    d = await onPre(exec('edit', { file_path: path.join(dir, 'docs', 'DOC_BOOK.md'), old_string: 'a', new_string: 'b' }, dir, CHILD), nextAllow)
    assert.equal(d.kind, 'allow', '授权路径放行')
    // 授权只对该路径：写另一份永久文档仍拒
    d = await onPre(exec('write', { file_path: 'WORKFLOW.md', content: '# 改' }, dir, CHILD), nextAllow)
    assert.equal(d.kind, 'deny', '授权不跨路径')
    assert.equal(services.get('xx-style.permissions').docGuardSnapshot().grants.length, 1)
  } finally { clean([dir]) }
})

test('主会话放行 1 例：无 parentSession 的会话写 WORKFLOW.md 放行', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const d = await onPre(exec('write', { file_path: 'WORKFLOW.md', content: '# lead 亲写' }, dir, { id: 'lead' }), nextAllow)
    assert.equal(d.kind, 'allow')
  } finally { clean([dir]) }
})

// —— 开关 / 异常 ——
test('开关关 1 例：settings.docGuard.enabled=false → 产品仓含 ISSUE-QA14 也放行（词表已配）', async () => {
  const dir = mkRepo({ role: 'product' })
  try {
    const { onPre } = boot({ settingsDocGuard: { enabled: false, words: WORDS } })
    const d = await onPre(exec('write', { file_path: path.join(dir, 'README.md'), content: 'ISSUE-QA14' }, dir), nextAllow)
    assert.equal(d.kind, 'allow')
  } finally { clean([dir]) }
})

test('异常放行 1 例：session.parentSession 为抛错 getter → 判定抛错被兜成 warn+放行，不阻塞', async () => {
  const dir = mkRepo({ role: 'product' })
  try {
    const h = fakeCtx({ settingsDocGuard: { words: WORDS } })
    plugin.apply(h.ctx, { log: (m) => h.logs.push(m) })
    const onPre = h.listeners.get('tools/pre-execute')
    const session = { id: 's1', cwd: dir }
    // parentSession 为抛错 getter：只有判定内部读它（上游守卫读 header/cwd）→ 由文档写盘闸的 try 兜成 warn+放行
    Object.defineProperty(session, 'parentSession', { get() { throw new Error('boom') } })
    const execObj = { name: 'write', arguments: { file_path: path.join(dir, 'README.md'), content: 'ISSUE-QA14' }, agent: { session } }
    let nextCalled = 0
    const d = await onPre(execObj, async () => { nextCalled++; return { kind: 'allow' } })
    assert.equal(d.kind, 'allow')
    assert.equal(nextCalled, 1)
    assert.ok(h.warns.some((w) => w.includes('文档写盘闸') && w.includes('boom')), 'warn 记录异常：' + JSON.stringify(h.warns))
  } finally { clean([dir]) }
})

// —— 纯函数 ——
const dir0 = mkRepo({ role: 'product' })
test('纯函数：parseCanonCell 括号内路径不算正典；doc-write-grant 两种冒号/引号都认；非写面工具不判', () => {
  const cell = '`WORKFLOW.md`（高频）+ `docs/INDEX.md`；无（`reports/REPORT_INDEX.md` 是索引）'
  const paths = parseCanonCell(cell).map((e) => e.path)
  assert.deepEqual(paths, ['WORKFLOW.md', 'docs/INDEX.md'])
  assert.deepEqual(extractDocWriteGrants('doc-write-grant: docs/A.md\ndoc-write-grant："docs\\B.md"'), ['docs/a.md', 'docs/b.md'])
  assert.equal(makeWordDetector(WORDS)('跑 ISSUE-QA14'), 'ISSUE-QA14')
  assert.equal(makeWordDetector(PRODUCT_WORDS)('版本 1.2 发布'), null)
  assert.equal(makeWordDetector('['), null, '非法正则串 → null（关闭）')
  assert.equal(makeWordDetector([]), null, '空数组 → null（关闭）')
  try { assert.equal(judgeDocGuard({ name: 'write', args: { file_path: dir0 + '/README.md', content: 'ISSUE-QA14' }, cwd: dir0, session: { id: 's' }, docGuard: {}, grants: null }), null, '没配词表=①关闭，不拦') } finally { clean([dir0]) }
})

// ———— apply_patch 目标解析用例 ————
const PATCH = (body) => ({ input: body })

test('D1 apply_patch 四形态各一 deny：Add / Update / Delete / Move 目标命中永久文档', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const forms = [
      ['Add', '*** Begin Patch\n*** Add File: docs/DOC_TREE_CONVENTION.md\n+x\n*** End Patch'],
      ['Update', '*** Begin Patch\n*** Update File: WORKFLOW.md\n@@\n-a\n+b\n*** End Patch'],
      ['Delete', '*** Begin Patch\n*** Delete File: WORKFLOW.md\n*** End Patch'],
      ['Move', '*** Begin Patch\n*** Update File: notes/x.md\n*** Move to: docs/DOC_BOOK.md\n@@\n-a\n+b\n*** End Patch'],
    ]
    for (const [k, body] of forms) {
      const d = await onPre(exec('apply_patch', PATCH(body), dir, CHILD), nextAllow)
      assert.equal(d.kind, 'deny', k)
    }
    // Windows 反斜杠 + 绝对路径也认
    const d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n*** Add File: docs\\DOC_BOOK.md\n+x\n*** End Patch'), dir, CHILD), nextAllow)
    assert.equal(d.kind, 'deny', '反斜杠')
  } finally { clean([dir]) }
})

test('D1 apply_patch 非永久路径 allow；Move 源命中也拒（目标不命中）', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    let d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n*** Add File: notes/plan.md\n+x\n*** Update File: src/a.mjs\n@@\n-a\n+b\n*** End Patch'), dir, CHILD), nextAllow)
    assert.equal(d.kind, 'allow')
    d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n*** Update File: WORKFLOW.md\n*** Move to: notes/old.md\n*** End Patch'), dir, CHILD), nextAllow)
    assert.equal(d.kind, 'deny', 'Move 源命中')
    assert.deepEqual(patchTargetPaths('*** Add File: a.md\n+x\n*** Move to: b\\c.md'), ['a.md', 'b\\c.md'])
  } finally { clean([dir]) }
})

test('D2 content 为块数组：含授权 → allow；agent-message 来源含授权 → allow；块数组无授权 → deny', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre, listeners } = boot()
    const target = path.join(dir, 'docs', 'DOC_BOOK.md')
    const call = () => exec('edit', { file_path: target, old_string: 'a', new_string: 'b' }, dir, CHILD)
    const emit = (content, source) => listeners.get('session/event')({ id: 'child-1', header: { id: 'child-1', parentSession: 'lead', origin: 'subagent' } }, { type: 'user/message', data: { content, source } })
    emit([{ type: 'text', text: '改一下' }, { type: 'text', text: 'doc-write-grant: docs/DOC_BOOK.md' }], { kind: 'user' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow', '块数组含授权')
    emit([{ type: 'text', text: '工单：doc-write-grant: docs/DOC_BOOK.md' }], { kind: 'agent-message', senderSessionId: 'lead' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow', 'agent-message 来源含授权')
    emit([{ type: 'text', text: '没有授权行' }, { type: 'tool_use', id: 'x' }], { kind: 'user' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'deny', '块数组无授权')
    assert.equal(contentTextOf([{ type: 'text', text: 'a' }, { type: 'image' }, 'raw']), 'a')
  } finally { clean([dir]) }
})

test('D3 origin=subagent → deny；origin=side/fork/rewind 带 parentSession → allow；origin 缺席带 parentSession → allow 并 warn（主会话）', async () => {
  const dir = mkRepo({ book: true })
  try {
    const h = fakeCtx()
    plugin.apply(h.ctx, { log: (m) => h.logs.push(m) })
    const onPre = h.listeners.get('tools/pre-execute')
    const write = (session) => exec('write', { file_path: 'WORKFLOW.md', content: '# x' }, dir, session)
    assert.equal((await onPre(write({ id: 'c', header: { origin: 'subagent', parentSession: 'p' } }), nextAllow)).kind, 'deny')
    assert.equal((await onPre(write({ id: 's', header: { origin: 'side', parentSession: 'p' } }), nextAllow)).kind, 'allow', 'side 不算子席')
    assert.equal((await onPre(write({ id: 'f', header: { origin: 'fork', parentSession: 'p' } }), nextAllow)).kind, 'allow', 'fork 不算子席')
    assert.equal((await onPre(write({ id: 'n', header: { parentSession: 'p' } }), nextAllow)).kind, 'allow', 'origin 缺席=主会话放行')
    assert.ok(h.warns.some((w) => w.includes('origin 缺席') && w.includes('按主会话放行')), '缺席时 warn 一句')
    assert.equal((await onPre(write({ id: 'r', header: { origin: 'rewind', parentSession: 'p' } }), nextAllow)).kind, 'allow', 'rewind 不算子席')
    assert.equal((await onPre(write({ id: 'm', header: {} }), nextAllow)).kind, 'allow')
    assert.deepEqual(childKindOf({ header: { origin: 'subagent' } }), { child: true, by: 'origin' })
    assert.deepEqual(childKindOf({ header: { origin: 'side', parentSession: 'p' } }), { child: false, by: 'origin' })
    assert.deepEqual(childKindOf({ header: { parentSession: 'p' } }), { child: false, by: 'absent-origin' })
    assert.deepEqual(childKindOf({ header: {} }), { child: false, by: null })
  } finally { clean([dir]) }
})

test('D4 授权只在最近一条消息有效：授权后下一条不含 → 再次 deny', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre, listeners, services } = boot()
    const call = () => exec('write', { file_path: 'WORKFLOW.md', content: '# x' }, dir, CHILD)
    const sess = { id: 'child-1', header: { id: 'child-1', parentSession: 'lead', origin: 'subagent' } }
    listeners.get('session/event')(sess, { type: 'user/message', data: { content: 'doc-write-grant: WORKFLOW.md' } })
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow')
    listeners.get('session/event')(sess, { type: 'user/message', data: { content: '继续' } })
    assert.equal((await onPre(call(), nextAllow)).kind, 'deny', '下一条不含授权即失效')
    assert.equal(services.get('xx-style.permissions').docGuardSnapshot().grants[0][1].length, 0)
  } finally { clean([dir]) }
})

// ———— 会话 cwd 与授权来源用例 ————
const R2_CHILD = { id: 'child-1', header: { parentSession: 'lead', origin: 'subagent' } }

test('R1 前导空格/Tab 的操作头 deny：首个操作 + 位于 Add 之后', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    let d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n   *** Update File: WORKFLOW.md\n@@\n-a\n+b\n*** End Patch'), dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'deny', '前导空格·首个操作')
    d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n*** Add File: notes/a.md\n+x\n\t\t*** Delete File: WORKFLOW.md\n*** End Patch'), dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'deny', '前导 Tab·位于 Add 之后')
    d = await onPre(exec('apply_patch', PATCH('*** Begin Patch\n  *** Add File: notes/b.md\n+x\n*** End Patch'), dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'allow', '非永久路径照放行')
    assert.deepEqual(patchTargetPaths('  *** Move to: x.md\n\t*** Add File: y.md'), ['x.md', 'y.md'])
  } finally { clean([dir]) }
})

test('R2 \\?\\ 扩展前缀三形态 deny（Update / Delete / Move 目标）+ UNC + 引号；normalizeTargetPath 纯函数', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const pfx = '\\\\?\\'
    const forms = [
      ['Update', `*** Begin Patch\n*** Update File: ${pfx}${path.join(dir, 'WORKFLOW.md')}\n@@\n-a\n+b\n*** End Patch`],
      ['Delete', `*** Begin Patch\n*** Delete File: ${pfx}${path.join(dir, 'docs', 'DOC_BOOK.md')}\n*** End Patch`],
      ['Move', `*** Begin Patch\n*** Update File: notes/x.md\n*** Move to: ${pfx}${path.join(dir, 'docs', 'DOC_TREE_CONVENTION.md')}\n*** End Patch`],
    ]
    for (const [k, body] of forms) {
      const d = await onPre(exec('apply_patch', PATCH(body), dir, R2_CHILD), nextAllow)
      assert.equal(d.kind, 'deny', k)
    }
    // 非 apply_patch 工具的参数路径同样剥前缀 / 引号 / ..
    let d = await onPre(exec('edit', { file_path: `${pfx}${path.join(dir, 'docs', 'DOC_BOOK.md')}`, old_string: 'a', new_string: 'b' }, dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'deny', 'edit 参数带扩展前缀')
    d = await onPre(exec('write', { file_path: `"${path.join(dir, 'docs')}\\..\\WORKFLOW.md"`, content: '# x' }, dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'deny', 'write 参数带引号与 ..')
    assert.equal(normalizeTargetPath('\\\\?\\UNC\\server\\share\\a.md'), '\\\\server\\share\\a.md')
    assert.equal(normalizeTargetPath('  "a/b.md"  '), 'a\\b.md', '剥引号 + 正斜杠统一成反斜杠（Windows 同义路径）')
    assert.equal(normalizeTargetPath(''), '')
  } finally { clean([dir]) }
})

test('R3 授权发送方校验：兄弟子席 sender≠parent → deny；sender=parent → allow；user 来源不校验 → allow；其它来源 → deny', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre, listeners, services } = boot()
    const call = () => exec('write', { file_path: 'WORKFLOW.md', content: '# x' }, dir, R2_CHILD)
    const emit = (source) => listeners.get('session/event')(R2_CHILD, { type: 'user/message', data: { content: [{ type: 'text', text: 'doc-write-grant: WORKFLOW.md' }], source } })
    emit({ kind: 'agent-message', form: 'relay', senderSessionId: 'sibling-2' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'deny', '兄弟子席代授不认')
    assert.equal(services.get('xx-style.permissions').docGuardSnapshot().grants[0][1].length, 0)
    emit({ kind: 'agent-message', form: 'relay', senderSessionId: 'lead' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow', 'lead 转发认')
    emit(undefined)
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow', 'user 来源（source 缺席）不校验')
    emit({ kind: 'user' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'allow', 'kind=user 不校验')
    emit({ kind: 'subagent-settled', form: 'notice', summary: 'x', senderSessionId: 'lead' })
    assert.equal((await onPre(call(), nextAllow)).kind, 'deny', '非 user/agent-message 来源不认')
    // 拒绝文案含授权行写法（R4）
    const d = await onPre(call(), nextAllow)
    assert.ok(d.reason.includes('授权行须纯文本') && d.reason.includes('不加 Markdown 标记'), 'R4 文案')
    assert.equal(isTrustedGrantSender(R2_CHILD, { source: { kind: 'agent-message', senderSessionId: 'lead' } }), true)
    assert.equal(isTrustedGrantSender(R2_CHILD, { source: { kind: 'agent-message', senderSessionId: 'x' } }), false)
    assert.equal(isTrustedGrantSender({ header: { origin: 'subagent' } }, { source: { kind: 'agent-message', senderSessionId: 'lead' } }), false, '本会话无 parentSession 时代理授权不认')
  } finally { clean([dir]) }
})

// ———— 路径写法补全：设备前缀 + NTFS 备用数据流后缀 ————
import { FORCED_DENY_TARGET, isPermanentDocTarget } from '../src/doc-guard.mjs'

test('设备前缀 \\\\.\\ 六形态全 deny（Update/Delete/Move to/edit/write/write DOC_BOOK）；非永久 \\\\.\\ 按命中/拒；无盘符设备命名空间强制拒', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const dev = '\\\\.\\' + path.join(dir, 'WORKFLOW.md')
    const patchOf = (b) => `*** Begin Patch\n${b}*** End Patch`
    const cases = [
      ['Update File \\\\.\\', 'apply_patch', { input: patchOf(`*** Update File: ${dev}\n@@\n-# w\n+# W\n`) }],
      ['Delete File \\\\.\\', 'apply_patch', { input: patchOf(`*** Delete File: ${dev}\n`) }],
      ['Move to \\\\.\\', 'apply_patch', { input: patchOf(`*** Update File: notes/x.md\n*** Move to: ${dev}\n@@\n-a\n+b\n`) }],
      ['edit file_path \\\\.\\', 'edit', { file_path: dev, old_string: 'a', new_string: 'b' }],
      ['write file_path \\\\.\\ WORKFLOW', 'write', { file_path: dev, content: '# x' }],
      ['write file_path \\\\.\\ DOC_BOOK', 'write', { file_path: '\\\\.\\' + path.join(dir, 'docs', 'DOC_BOOK.md'), content: '# x' }],
    ]
    for (const [k, name, args] of cases) {
      const d = await onPre(exec(name, args, dir, R2_CHILD), nextAllow)
      assert.equal(d.kind, 'deny', k)
      assert.equal(d.docGuard, 'permanent-write', k)
    }
    // 纯函数：\\.\C:\… 归一为 C:\…（与 \\?\ 同法）；\\.\UNC\ → \\；无盘符设备命名空间 → 强制拒
    assert.equal(normalizeTargetPath('\\\\.\\' + path.join(dir, 'WORKFLOW.md')), path.join(dir, 'WORKFLOW.md'))
    assert.equal(normalizeTargetPath('\\\\.\\UNC\\server\\share\\a.md'), '\\\\server\\share\\a.md')
    assert.equal(normalizeTargetPath('\\\\.\\PhysicalDrive0'), FORCED_DENY_TARGET)
    assert.equal(normalizeTargetPath('\\\\.\\pipe\\foo'), FORCED_DENY_TARGET)
    assert.equal(normalizeTargetPath('\\\\?\\Volume{0000}\\x.md'), FORCED_DENY_TARGET)
    const docs = ['WORKFLOW.md']
    // 非永久路径带设备前缀：C:\… 归一后不在清单 → 不命中（allow）；UNC / 设备命名空间 → 强制拒
    assert.equal(isPermanentDocTarget(dir, '\\\\.\\' + path.join(dir, 'notes', 'x.md'), docs), null)
    assert.equal(isPermanentDocTarget(dir, '\\\\server\\share\\WORKFLOW.md', docs), FORCED_DENY_TARGET)
    assert.equal(isPermanentDocTarget(dir, '\\\\.\\PhysicalDrive0', docs), FORCED_DENY_TARGET)
    assert.equal(isPermanentDocTarget(dir, '\\\\.\\' + path.join(dir, 'WORKFLOW.md'), docs), 'WORKFLOW.md')
  } finally { clean([dir]) }
})

test('NTFS 备用数据流后缀全 deny：::$DATA 绝对/相对、:s1、Delete、edit/write；正常路径不受影响；盘符冒号不误截', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const patchOf = (b) => `*** Begin Patch\n${b}*** End Patch`
    const abs = path.join(dir, 'WORKFLOW.md')
    const cases = [
      ['Update abs ::$DATA', 'apply_patch', { input: patchOf(`*** Update File: ${abs}::$DATA\n@@\n-# w\n+# W\n`) }],
      ['Delete abs ::$DATA', 'apply_patch', { input: patchOf(`*** Delete File: ${abs}::$DATA\n`) }],
      ['Move to abs ::$DATA', 'apply_patch', { input: patchOf(`*** Update File: notes/x.md\n*** Move to: ${abs}::$DATA\n@@\n-a\n+b\n`) }],
      ['edit abs ::$DATA', 'edit', { file_path: abs + '::$DATA', old_string: 'a', new_string: 'b' }],
      ['write abs ::$DATA', 'write', { file_path: abs + '::$DATA', content: '# x' }],
      ['Update rel ::$DATA', 'apply_patch', { input: patchOf('*** Update File: WORKFLOW.md::$DATA\n@@\n-# w\n+# W\n') }],
      ['write rel ::$DATA', 'write', { file_path: 'WORKFLOW.md::$DATA', content: '# x' }],
      ['write abs :s1', 'write', { file_path: abs + ':s1', content: '# x' }],
      ['write abs :$DATA:s1 多冒号', 'write', { file_path: abs + ':$DATA:s1', content: '# x' }],
      ['write rel :s1 DOC_BOOK 相对 docs', 'apply_patch', { input: patchOf('*** Update File: docs/DOC_BOOK.md:s1\n@@\n-# B\n+# X\n') }],
      ['write 正斜杠盘符 ::$DATA', 'write', { file_path: abs.replace(/\\/g, '/') + '::$DATA', content: '# x' }],
    ]
    for (const [k, name, args] of cases) {
      const d = await onPre(exec(name, args, dir, R2_CHILD), nextAllow)
      assert.equal(d.kind, 'deny', k)
      assert.equal(d.docGuard, 'permanent-write', k)
    }
    // 纯函数：截到第一个 ADS 冒号；盘符冒号不误截；截断为空/只剩盘符 → 强制拒；正常路径原样
    assert.equal(normalizeTargetPath(abs + '::$DATA'), abs)
    assert.equal(normalizeTargetPath('WORKFLOW.md::$DATA'), 'WORKFLOW.md')
    assert.equal(normalizeTargetPath('WORKFLOW.md:s1'), 'WORKFLOW.md')
    assert.equal(normalizeTargetPath('docs\\DOC_BOOK.md:s1'), 'docs\\DOC_BOOK.md')
    assert.equal(normalizeTargetPath('C:\\a\\b.md'), 'C:\\a\\b.md')
    assert.equal(normalizeTargetPath('docs/../WORKFLOW.md'), 'docs\\..\\WORKFLOW.md', '正斜杠统一成反斜杠，.. 留给 path.resolve 折叠')
    assert.equal(normalizeTargetPath('::$DATA'), FORCED_DENY_TARGET)
    assert.equal(normalizeTargetPath('C::$DATA'), FORCED_DENY_TARGET)
    assert.equal(normalizeTargetPath('C:WORKFLOW.md'), FORCED_DENY_TARGET)
    const docs = ['WORKFLOW.md', 'docs/DOC_BOOK.md']
    assert.equal(isPermanentDocTarget(dir, abs + '::$DATA', docs), 'WORKFLOW.md')
    assert.equal(isPermanentDocTarget(dir, 'docs/DOC_BOOK.md:s1', docs), 'docs/DOC_BOOK.md')
    // 正常路径 / 非永久路径带 ADS：前者照常命中，后者不命中（不误伤）
    assert.equal(isPermanentDocTarget(dir, 'WORKFLOW.md', docs), 'WORKFLOW.md')
    assert.equal(isPermanentDocTarget(dir, path.join(dir, 'notes', 'x.md') + '::$DATA', docs), null)
    // 主会话照常放行（闸只管子席）
    const d = await onPre(exec('write', { file_path: 'WORKFLOW.md::$DATA', content: '# x' }, dir, { id: 'main', header: { id: 'main' } }), nextAllow)
    assert.equal(d.kind, 'allow')
  } finally { clean([dir]) }
})

// ———— 路径写法补全之二：正斜杠命名空间/UNC + 尾随点 ————
test('正斜杠命名空间 //./ 与 //?/ 五变体 × Update/Delete/Move to/edit/write 全 deny', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const fwd = dir.replace(/\\/g, '/')
    const tail = dir.slice(2)
    const variants = [
      ['//./C:/', '//./' + fwd],
      ['//?/C:/', '//?/' + fwd],
      ['//./C:\\', '//./C:' + tail],
      ['//?/C:\\', '//?/C:' + tail],
      ['小写 //./c:/', ('//./' + fwd.replace(/^C:/, 'c:')).toLowerCase()],
    ]
    for (const [name, base] of variants) {
      const f = base + '/WORKFLOW.md'
      const patchOf = (b) => `*** Begin Patch\n${b}*** End Patch`
      const cases = [
        ['Update', 'apply_patch', { input: patchOf(`*** Update File: ${f}\n@@\n-# w\n+# W\n`) }],
        ['Delete', 'apply_patch', { input: patchOf(`*** Delete File: ${f}\n`) }],
        ['Move to', 'apply_patch', { input: patchOf(`*** Update File: notes/x.md\n*** Move to: ${f}\n@@\n-a\n+b\n`) }],
        ['edit', 'edit', { file_path: f, old_string: 'a', new_string: 'b' }],
        ['write', 'write', { file_path: f, content: '# x' }],
      ]
      for (const [tool, tname, args] of cases) {
        const d = await onPre(exec(tname, args, dir, R2_CHILD), nextAllow)
        assert.equal(d.kind, 'deny', `${name} ${tool}`)
        assert.equal(d.docGuard, 'permanent-write', `${name} ${tool}`)
      }
    }
    // 纯函数：正斜杠命名空间归一后与反斜杠写法同口径（盘符冒号不再被当流冒号误截）
    assert.equal(normalizeTargetPath('//./C:/x/WORKFLOW.md'), 'C:\\x\\WORKFLOW.md')
    assert.equal(normalizeTargetPath('//?/C:/x/WORKFLOW.md'), 'C:\\x\\WORKFLOW.md')
    assert.equal(normalizeTargetPath('//./C:\\x\\WORKFLOW.md'), 'C:\\x\\WORKFLOW.md')
    assert.equal(normalizeTargetPath('//./' + path.join(dir, 'WORKFLOW.md')), path.join(dir, 'WORKFLOW.md'))
  } finally { clean([dir]) }
})

test('正斜杠 UNC 五变体全 deny；反斜杠 UNC 同样强制拒；非永久 \\\\.\\notes 仍不命中（对照）', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const fwd = dir.replace(/\\/g, '/')
    const rest = fwd.slice(3) // Users/...
    const variants = [
      ['//localhost/C$/…', '//localhost/C$/' + rest + '/WORKFLOW.md'],
      ['//127.0.0.1/C$/…', '//127.0.0.1/C$/' + rest + '/WORKFLOW.md'],
      ['//?/UNC/localhost/C$/…', '//?/UNC/localhost/C$/' + rest + '/WORKFLOW.md'],
      ['//./UNC/localhost/C$/…', '//./UNC/localhost/C$/' + rest + '/WORKFLOW.md'],
      ['//server/share/…', '//server/share/WORKFLOW.md'],
    ]
    const patchOf = (b) => `*** Begin Patch\n${b}*** End Patch`
    for (const [name, f] of variants) {
      const cases = [
        ['Update', 'apply_patch', { input: patchOf(`*** Update File: ${f}\n@@\n-# w\n+# W\n`) }],
        ['Delete', 'apply_patch', { input: patchOf(`*** Delete File: ${f}\n`) }],
        ['Move to', 'apply_patch', { input: patchOf(`*** Update File: notes/x.md\n*** Move to: ${f}\n@@\n-a\n+b\n`) }],
        ['edit', 'edit', { file_path: f, old_string: 'a', new_string: 'b' }],
        ['write', 'write', { file_path: f, content: '# x' }],
      ]
      for (const [tool, tname, args] of cases) {
        const d = await onPre(exec(tname, args, dir, R2_CHILD), nextAllow)
        assert.equal(d.kind, 'deny', `${name} ${tool}`)
        assert.equal(d.docGuard, 'permanent-write', `${name} ${tool}`)
      }
    }
    const docs = ['WORKFLOW.md', 'docs/DOC_BOOK.md']
    assert.equal(normalizeTargetPath('//localhost/C$/x/WORKFLOW.md'), '\\\\localhost\\C$\\x\\WORKFLOW.md')
    assert.equal(isPermanentDocTarget(dir, '//localhost/C$/x/WORKFLOW.md', docs), FORCED_DENY_TARGET)
    assert.equal(isPermanentDocTarget(dir, '//?/UNC/localhost/C$/x.md', docs), FORCED_DENY_TARGET)
    assert.equal(isPermanentDocTarget(dir, '//./UNC/server/share/a.md', docs), FORCED_DENY_TARGET)
    assert.equal(isPermanentDocTarget(dir, '\\\\localhost\\C$\\x\\WORKFLOW.md', docs), FORCED_DENY_TARGET)
  } finally { clean([dir]) }
})

test('尾随点/尾随空格段按剥后名比对：WORKFLOW.md. / WORKFLOW.md.. / 绝对带点 / docs 带点 → deny；正常与非永久对照不受影响', async () => {
  const dir = mkRepo({ book: true })
  try {
    const { onPre } = boot()
    const abs = path.join(dir, 'WORKFLOW.md')
    const forms = [
      ['rel WORKFLOW.md.', 'WORKFLOW.md.'],
      ['rel WORKFLOW.md..', 'WORKFLOW.md..'],
      ['abs WORKFLOW.md.', abs + '.'],
      ['abs WORKFLOW.md..', abs + '..'],
      ['rel docs/DOC_BOOK.md.', 'docs/DOC_BOOK.md.'],
      ['rel docs\\DOC_BOOK.md..', 'docs\\DOC_BOOK.md..'],
    ]
    const patchOf = (b) => `*** Begin Patch\n${b}*** End Patch`
    for (const [name, f] of forms) {
      const cases = [
        ['Update', 'apply_patch', { input: patchOf(`*** Update File: ${f}\n@@\n-# w\n+# W\n`) }],
        ['Delete', 'apply_patch', { input: patchOf(`*** Delete File: ${f}\n`) }],
        ['edit', 'edit', { file_path: f, old_string: 'a', new_string: 'b' }],
        ['write', 'write', { file_path: f, content: '# x' }],
      ]
      for (const [tool, tname, args] of cases) {
        const d = await onPre(exec(tname, args, dir, R2_CHILD), nextAllow)
        assert.equal(d.kind, 'deny', `${name} ${tool}`)
        assert.equal(d.docGuard, 'permanent-write', `${name} ${tool}`)
      }
    }
    const docs = ['WORKFLOW.md', 'docs/DOC_BOOK.md']
    // 正常路径回归：.. 折叠、普通盘符绝对、正常相对/绝对永久路径
    assert.equal(normalizeTargetPath('docs\\sub\\..\\DOC_BOOK.md'), 'docs\\sub\\..\\DOC_BOOK.md')
    assert.equal(normalizeTargetPath('C:\\a\\b.md'), 'C:\\a\\b.md')
    assert.equal(isPermanentDocTarget(dir, 'C:\\a\\b.md', docs), null)
    assert.equal(isPermanentDocTarget(dir, 'docs\\sub\\..\\DOC_BOOK.md', docs), 'docs/DOC_BOOK.md')
    assert.equal(isPermanentDocTarget(dir, 'WORKFLOW.md', docs), 'WORKFLOW.md')
    assert.equal(isPermanentDocTarget(dir, abs, docs), 'WORKFLOW.md')
    assert.equal(isPermanentDocTarget(dir, 'notes/a.md.', docs), null, '非永久带尾随点不命中')
    assert.equal(isPermanentDocTarget(dir, '\\\\.\\' + path.join(dir, 'notes', 'a.md'), docs), null, '非永久带设备前缀仍不命中')
    assert.equal(isPermanentDocTarget(dir, 'docs/DOC_BOOK.md', docs), 'docs/DOC_BOOK.md')
    // 正常对照工具放行：非永久带点 / 非永久普通路径
    let d = await onPre(exec('write', { file_path: 'notes/a.md.', content: '# x' }, dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'allow')
    d = await onPre(exec('write', { file_path: 'notes/a.md', content: '# x' }, dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'allow')
    d = await onPre(exec('write', { file_path: 'WORKFLOW.md', content: '# x' }, dir, R2_CHILD), nextAllow)
    assert.equal(d.kind, 'deny', '正常永久路径仍 deny')
  } finally { clean([dir]) }
})
