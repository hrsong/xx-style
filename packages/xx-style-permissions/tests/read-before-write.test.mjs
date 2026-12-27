// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/read-before-write.test.mjs — 写前必读守卫（onPreExecute 集成 + 纯函数）
 * 场景：未读→deny 带路径 / 读了→放行 / 无清单→不拦 / killswitch 直通 / 跨会话隔离 / 派单层路径核 / 开关。
 * 运行：node --test tests/read-before-write.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as plugin from '../src/index.mjs'
import { extractRequiredPaths, extractPointerSpans, pointerCandidates, createReadBeforeWrite, resolvePointerPath } from '../src/read-before-write.mjs'

const WD = 'C:/work/proj'

function fakeCtx({ perms = {}, killswitch = null, discipline, settingsDiscipline } = {}) {
  const services = new Map()
  const logs = []
  const listeners = new Map()
  services.set('xx-style.settings', { loadConfig: () => ({
    compatConfigDir: 'C:/home/t/.claude',
    workdir: WD,
    paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
    perSource: { user: null, project: Object.keys(perms).length ? { permissions: perms } : null, local: null, policy: null },
    settings: { permissions: {}, ...(settingsDiscipline ? { discipline: settingsDiscipline } : {}) },
  }) })
  if (killswitch) services.set('hooksKillswitch', killswitch)
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: {
      restrict: () => () => {},
      definitions: () => ['read', 'write', 'edit', 'bash', 'subagent'].map(n => ({ name: n })),
    },
    logger: { warn: () => {}, info: (m) => logs.push(m) },
  }
  return { ctx, services, logs, listeners }
}

const exec = (name, args, sid, cwd = WD) => ({ name, arguments: args, agent: { session: { id: sid, cwd } } })
const nextAllow = async () => ({ kind: 'allow' })
const POINTER = 'C:/work/docs/origin.md'

function boot(opts) {
  const h = fakeCtx(opts)
  plugin.apply(h.ctx, opts?.discipline ? { discipline: opts.discipline } : undefined)
  return { ...h, onPre: h.listeners.get('tools/pre-execute') }
}

test('未读→deny 带路径：user/message 点名背景指针后，本会话 write 被拒且文案给一步可达路径', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `修 xx 包。\n背景指针：${POINTER}\n改完回报。` } })
  let nextCalled = 0
  const d = await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), async () => { nextCalled++ })
  assert.equal(d.kind, 'deny')
  assert.equal(nextCalled, 0, '拒绝路径不调 next')
  assert.ok(d.reason.includes(POINTER), '文案含未读路径')
  assert.ok(d.reason.includes('先 read 它再写'), '文案给一步可达路径')
  assert.ok(d.reason.includes('重发本调用'))
})

test('读了→放行：read 过清单里任一路径后，同一 write 放行', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `必读：${POINTER}` } })
  // read 以 session/event 的 tool/call 到达（归一化：大小写/分隔符/相对形式都认）
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: 'c:\\WORK\\docs\\origin.md' }) } })
  const d = await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), nextAllow)
  assert.equal(d.kind, 'allow')
})

test('读了（经 pre-execute 的 read 放行）→放行：相对路径按会话 cwd 归一', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: '背景指针：./docs/origin.md' } })
  const r = await onPre(exec('read', { file_path: 'docs/origin.md' }, 's1'), nextAllow)
  assert.equal(r.kind, 'allow')
  const d = await onPre(exec('edit', { file_path: `${WD}/src/a.mjs`, old_string: 'a', new_string: 'b' }, 's1'), nextAllow)
  assert.equal(d.kind, 'allow')
})

test('无清单→不拦：会话没点名必读，write 照常放行（不能因为没有清单就拦一切写）', async () => {
  const { onPre, listeners, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: '修 xx 包，改完回报。' } })
  const d = await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), nextAllow)
  assert.equal(d.kind, 'allow')
  assert.equal(services.get('xx-style.permissions').readBeforeWriteAudit('s1'), null, '无清单 audit 为 null')
})

test('裸相对路径（无 ./ 前缀）也入清单：user/message 写「背景指针：docs/origin.md」→ 未读写被拒、read 后放行', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 's9', header: { id: 's9', cwd: WD } }, { type: 'user/message', data: { content: [{ type: 'text', text: '改 src/a.mjs。\n背景指针：docs/origin.md\n改完回报。' }] } })
  const d = await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's9'), nextAllow)
  assert.equal(d.kind, 'deny')
  assert.ok(d.reason.includes('docs/origin.md'))
  await onPre(exec('read', { file_path: 'docs/origin.md' }, 's9'), nextAllow)
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's9'), nextAllow)).kind, 'allow')
})

test('shell 写面也在硬拦面：写命令（node 脚本/Set-Content/git commit）未读被拒（只读查询命令另见效率轮用例）', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Bash(pwsh:*)'] } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  for (const command of ['node build.mjs', "Set-Content out.txt 'x'", 'git commit -m x', 'npm run check']) {
    const d = await onPre(exec('pwsh', { command }, 's1'), nextAllow)
    assert.equal(d.kind, 'deny', command + ' 应按写面被拒')
    assert.ok(d.reason.includes(POINTER))
  }
})

test('killswitch 命中：写前必读直通（急停优先于本闸）', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] }, killswitch: { isDisabled: () => true } })
  listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  let nextCalled = 0
  const d = await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), async () => { nextCalled++; return { kind: 'allow' } })
  assert.equal(d.kind, 'allow')
  assert.equal(nextCalled, 1)
})

test('跨会话隔离：会话 A 有清单未读被拒，会话 B 无清单不受影响；A 读了不替 B 解锁', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 'A', header: { id: 'A', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 'B'), nextAllow)).kind, 'allow', 'B 无清单放行')
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 'A'), nextAllow)).kind, 'deny', 'A 未读被拒')
  listeners.get('session/event')({ id: 'A', header: { id: 'A', cwd: WD } }, { type: 'tool/call', data: { name: 'read', arguments: JSON.stringify({ file_path: POINTER }) } })
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 'A'), nextAllow)).kind, 'allow', 'A 读后放行')
  listeners.get('session/event')({ id: 'B', header: { id: 'B', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/b.mjs`, content: 'x' }, 'B'), nextAllow)).kind, 'deny', 'A 的已读不算 B 的')
})

test('派单层：subagent 工单的背景指针路径不存在 → deny（更前置）；存在 → 放行且子席继承清单', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-'))
  const real = path.join(tmp, 'origin.md').replace(/\\/g, '/')
  fs.writeFileSync(real, 'x')
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  // ① 不存在的路径 → deny
  const ghost = path.join(tmp, 'ghost.md').replace(/\\/g, '/')
  const d1 = await onPre(exec('subagent', { prompt: `修 xx 包。\n背景指针：${ghost}\n改完回报。` }, 'parent'), nextAllow)
  assert.equal(d1.kind, 'deny')
  assert.ok(d1.reason.includes(ghost), '文案点名不存在的路径')
  assert.ok(d1.reason.includes('工单不合格'))
  // ② 存在 → 放行；子席创建后继承清单，未读即写被拒，读后放行
  const d2 = await onPre(exec('subagent', { prompt: `修 xx 包。\n必读：${real}\n改完回报。` }, 'parent'), nextAllow)
  assert.equal(d2.kind, 'allow')
  listeners.get('agent/created')({ agent: { id: 'child-1', session: { id: 'child-1', cwd: WD, header: { parentSession: 'parent' } } } })
  const d3 = await onPre(exec('write', { file_path: `${WD}/src/c.mjs`, content: 'x' }, 'child-1'), nextAllow)
  assert.equal(d3.kind, 'deny', '子席继承清单，未读被拒')
  assert.ok(d3.reason.includes(real))
  await onPre(exec('read', { file_path: real }, 'child-1'), nextAllow)
  const d4 = await onPre(exec('write', { file_path: `${WD}/src/c.mjs`, content: 'x' }, 'child-1'), nextAllow)
  assert.equal(d4.kind, 'allow')
  // 父会话没继承（清单只给子席）
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/p.mjs`, content: 'x' }, 'parent'), nextAllow)).kind, 'allow')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('开关：config.discipline.readBeforeWrite=false 不拦；settings.discipline 覆盖 config', async () => {
  const off = boot({ perms: { allow: ['Edit(./src/**)'] }, discipline: { readBeforeWrite: false } })
  off.listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  assert.equal((await off.onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), nextAllow)).kind, 'allow', '关闸不拦')
  const on = boot({ perms: { allow: ['Edit(./src/**)'] }, discipline: { readBeforeWrite: false }, settingsDiscipline: { readBeforeWrite: true } })
  on.listeners.get('session/event')({ id: 's1', header: { id: 's1', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  assert.equal((await on.onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 's1'), nextAllow)).kind, 'deny', 'settings 覆盖 config')
  const noPointerCheck = boot({ perms: {}, discipline: { pointerExists: false } })
  assert.equal((await noPointerCheck.onPre(exec('subagent', { prompt: '背景指针：C:/nope/ghost.md' }, 'p'), nextAllow)).kind, 'allow', 'pointerExists=false 不核路径存在')
})

test('S9 带空格路径：引号包裹（"…"、「…」）或无引号整段的真实文件 → 派单放行，子席须 read 整段后才放写', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-sp-'))
  const dir = path.join(tmp, 'sp ace').replace(/\\/g, '/')
  fs.mkdirSync(dir)
  const real = `${dir}/k.md`
  fs.writeFileSync(real, 'x')
  const { onPre, listeners, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  const servicesAudit = (sid) => services.get('xx-style.permissions').readBeforeWriteAudit(sid)
  for (const prompt of [
    `修 xx 包。\n背景指针："${real}"\n改完回报。`,
    `修 xx 包。\n背景指针：「${real}」\n改完回报。`,
    `修 xx 包。\n背景指针：${real}\n改完回报。`,
  ]) {
    const d = await onPre(exec('subagent', { prompt }, 'parent'), nextAllow)
    assert.equal(d.kind, 'allow', `真实文件不被判不存在：${prompt.split('\n')[1]}`)
  }
  // 清单记整段（最后一次派单）：子席未读拒；read 整段后放行
  listeners.get('agent/created')({ agent: { id: 'child-sp', session: { id: 'child-sp', cwd: WD, header: { parentSession: 'parent' } } } })
  const audit = servicesAudit('child-sp')
  assert.deepEqual(audit.unread, [real], '清单只记整段，不另记半截首个词')
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/s.mjs`, content: 'x' }, 'child-sp'), nextAllow)).kind, 'deny')
  await onPre(exec('read', { file_path: real }, 'child-sp'), nextAllow)
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/s.mjs`, content: 'x' }, 'child-sp'), nextAllow)).kind, 'allow')
  // 带空格但真不存在 → 仍拒（不是放水），文案教引号写法
  const ghostDir = path.join(tmp, 'gh ost').replace(/\\/g, '/')
  const g = await onPre(exec('subagent', { prompt: `背景指针：${ghostDir}/ghost.md` }, 'p2'), nextAllow)
  assert.equal(g.kind, 'deny')
  assert.ok(g.reason.includes('引号'), '文案教带空格路径写法')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('S9 URL 指针：入清单但不做存在性核 → 派单放行；子席未 read 仍被写前必读拦', async () => {
  const { onPre, listeners, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  const url = 'https://example.com/a/b spec.md'
  const d = await onPre(exec('subagent', { prompt: `修 xx 包。\n背景指针：${url}\n改完回报。` }, 'parent'), nextAllow)
  assert.equal(d.kind, 'allow', 'URL 不核文件存在')
  assert.deepEqual(services.get('xx-style.permissions').readBeforeWriteAudit('parent')?.unread ?? [], [], '父会话不继承清单')
  listeners.get('agent/created')({ agent: { id: 'child-u', session: { id: 'child-u', cwd: WD, header: { parentSession: 'parent' } } } })
  const a = services.get('xx-style.permissions').readBeforeWriteAudit('child-u')
  assert.deepEqual(a.unread, ['https://example.com/a/b'], 'URL 入子席清单（取到空白为止）')
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/u.mjs`, content: 'x' }, 'child-u'), nextAllow)).kind, 'deny')
})

test('S9 裸词指针（见下文 / 先读 README）不核不拦：派单放行且不入清单', async () => {
  const { onPre, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  const d = await onPre(exec('subagent', { prompt: '修 xx 包。\n背景指针：见下文\n必读：先读 README\n改完回报。' }, 'parent'), nextAllow)
  assert.equal(d.kind, 'allow')
  assert.equal(services.get('xx-style.permissions').readBeforeWriteAudit('parent'), null, '裸词不入清单')
})

test('纯函数：路径提取只认路径形态——占位符 <路径>、说明句不命中；盘符/斜杠/~/./%TEMP% 命中；重复去重', () => {
  const text = [
    '若 prompt 含「背景指针：<路径>」或「必读：<路径>」槽，',
    '- 背景指针：C:\\workspace\\project\\WORKFLOW.md（工作方法）',
    '必读：/abs/a.md；必读：./rel/b.md',
    '背景指针：~/notes/c.md',
    '背景指针：%TEMP%\\x\\d.md 与 必读：$env:TEMP/e.md',
    '背景指针：docs/origin.md（裸相对路径也要认）',
    '必读：先读 README 再动手（说明句不命中）',
    '背景指针：C:\\workspace\\project\\WORKFLOW.md',
  ].join('\n')
  assert.deepEqual(extractRequiredPaths(text), [
    'C:\\workspace\\project\\WORKFLOW.md',
    '/abs/a.md', './rel/b.md', '~/notes/c.md', '%TEMP%\\x\\d.md', '$env:TEMP/e.md', 'docs/origin.md',
  ])
  assert.deepEqual(extractRequiredPaths('背景指针：docs/sp ace/k.md'), ['docs/sp ace/k.md'], '带空格记整段')
  assert.deepEqual(extractRequiredPaths(''), [])
  // S9：引号包裹含空格；URL；裸词
  assert.deepEqual(extractRequiredPaths('背景指针："C:\\a b\\x.md" 必读：「C:\\c d\\y.md」 背景指针：https://x.test/p q'), ['C:\\a b\\x.md', 'C:\\c d\\y.md', 'https://x.test/p'])
  assert.deepEqual(extractRequiredPaths('背景指针：见下文\n必读：v2 说明'), [])
  assert.deepEqual(extractPointerSpans('背景指针：docs/sp ace/k.md 与 后文')[0], { raw: 'docs/sp ace/k.md 与 后文', quoted: false })
  assert.deepEqual(extractPointerSpans('背景指针：%TEMP%\\x\\d.md 与 必读：$env:TEMP/e.md'), [{ raw: '%TEMP%\\x\\d.md', quoted: false }, { raw: '$env:TEMP/e.md', quoted: false }])
  assert.deepEqual(pointerCandidates({ raw: 'docs/sp ace/k.md', quoted: false }), ['docs/sp ace/k.md', 'docs/sp'])
  assert.deepEqual(pointerCandidates({ raw: 'a b c.md', quoted: true }), ['a b c.md'])
  assert.equal(resolvePointerPath('~/a.md', WD), path.join(os.homedir(), 'a.md'))
  assert.equal(resolvePointerPath('./a.md', WD).replace(/\\/g, '/'), 'C:/work/proj/a.md')
})

test('纯状态机：session/disposed 清清单；audit 三分（required/read/unread）；无清单 audit=null', () => {
  const m = createReadBeforeWrite()
  m.recordUserMessagePaths('s', `背景指针：${POINTER}\n必读：C:/other.md`, WD)
  assert.deepEqual(m.audit('s'), { required: [], read: [], unread: [POINTER, 'C:/other.md'] })
  m.noteRead('s', POINTER.toUpperCase(), WD)
  assert.deepEqual(m.audit('s').read, [POINTER])
  assert.deepEqual(m.audit('s').unread, ['C:/other.md'])
  assert.deepEqual(m.checkWrite('s').required, [POINTER, 'C:/other.md'], 'required=全部清单')
  m.onSessionDisposed({ id: 's' })
  assert.equal(m.audit('s'), null)
  assert.equal(m.audit('unknown'), null)
})

// ───────────────────────── v1.0.14 四缺陷修复 ─────────────────────────

test('v114② 父清单不被子席工单/回报污染：继承只写子席；子席回报通知（subagent-settled）与代理转发（agent-message）里的指针行不入父清单', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-pollute-'))
  const real = path.join(tmp, 'bg a.md').replace(/\\/g, '/')
  fs.writeFileSync(real, '# bg\n')
  const { onPre, listeners, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  const audit = (sid) => services.get('xx-style.permissions').readBeforeWriteAudit(sid)
  const ev = listeners.get('session/event')
  // 父派子（工单带指针，真实文件）→ 派单放行；子席继承；父清单保持空
  assert.equal((await onPre(exec('subagent', { prompt: `修 xx 包。\n背景指针："${real}"\n改完回报。` }, 'lead'), nextAllow)).kind, 'allow')
  listeners.get('agent/created')({ agent: { id: 'kid', session: { id: 'kid', cwd: WD, header: { parentSession: 'lead' } } } })
  assert.equal(audit('lead'), null, '父清单为空：继承只写子席（key=子会话 id）')
  assert.deepEqual(audit('kid').unread, [real], '子席拿到清单')
  // 宿主真实形态（dsh-subagent createSettlementMessage）：子席回报通知以 user/message 送进父会话，正文引用了工单的指针行
  ev({ id: 'lead', header: { id: 'lead', cwd: WD } }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Background subagent agent-1 finished and will do no further work unless you send it more.' }, { type: 'text', text: 'Its closing message:' }, { type: 'text', text: `A 格「背景指针："${real}"」→ write 被拒 → read → 放行。` }], source: { kind: 'subagent-settled', form: 'notice', summary: 'Background subagent agent-1 finished', stopReason: 'completed', senderSessionId: 'kid' } } })
  // 代理转发（send_message / AgentMessage）：同为 user/message，source.kind='agent-message'
  ev({ id: 'lead', header: { id: 'lead', cwd: WD } }, { type: 'user/message', data: { role: 'user', content: [{ type: 'text', text: 'Agent agent-1 sent a message: 必读：C:/other.md' }], source: { kind: 'agent-message', form: 'relay', senderSessionId: 'kid' } } })
  assert.equal(audit('lead'), null, '回报通知与代理转发里的指针行不入父清单')
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/ledger.mjs`, content: 'x' }, 'lead'), nextAllow)).kind, 'allow', '父会话 write 放行（未被连拦）')
  assert.equal((await onPre(exec('pwsh', { command: 'node ledger.mjs' }, 'lead'), nextAllow)).kind, 'allow', '父会话 shell 也放行')
  // 对照：人写的消息（source 缺席 / kind='user'）照常入清单
  ev({ id: 'lead2', header: { id: 'lead2', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}` } })
  assert.deepEqual(audit('lead2').unread, [POINTER], 'source 缺席 = 人写')
  ev({ id: 'lead3', header: { id: 'lead3', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}`, source: { kind: 'user' } } })
  assert.deepEqual(audit('lead3').unread, [POINTER], 'kind=user = 人写')
  // 对照：子席自己的工单（宿主以 source.kind=user 投递到子会话）照常入子席清单
  ev({ id: 'kid2', header: { id: 'kid2', cwd: WD } }, { type: 'user/message', data: { content: `背景指针：${POINTER}`, source: { kind: 'user' } } })
  assert.deepEqual(audit('kid2').unread, [POINTER])
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v114③ 路径归一：工单写相对路径、read 用绝对路径且文件不在会话 cwd 下 → 认读过（路径段后缀，大小写/分隔符不敏感）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-norm-'))
  const dir = path.join(tmp, 'l0-smoke', 'ws'); fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'bg a.md'), '# bg\n'); fs.mkdirSync(path.join(dir, 'docs')); fs.writeFileSync(path.join(dir, 'docs', 'origin.md'), '# o\n')
  const abs = (p) => path.join(dir, p).replace(/\\/g, '/')
  // 接线层：工单（人写）相对 + read 绝对 → write 放行
  const { onPre, listeners } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  listeners.get('session/event')({ id: 'lead', header: { id: 'lead', cwd: WD } }, { type: 'user/message', data: { content: '背景指针：bg a.md\n必读：docs/origin.md' } })
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 'lead'), nextAllow)).kind, 'deny', '未读先拒')
  await onPre(exec('read', { file_path: abs('bg a.md').toUpperCase() }, 'lead'), nextAllow) // 全大写绝对路径（只比归一后的串，不 stat）
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/a.mjs`, content: 'x' }, 'lead'), nextAllow)).kind, 'allow', '读过 bg a.md（清单里任一）即放行')
  // 纯状态机：两条各自认；对照三项（绝对条目不做后缀、同名不同上级目录不算、cwd 下精确匹配照旧）
  const m = createReadBeforeWrite()
  m.recordUserMessagePaths('s', '背景指针：bg a.md\n必读：docs/origin.md', 'C:/lead-cwd')
  m.noteRead('s', 'C:\\OTHER\\l0-smoke\\ws\\BG A.MD', 'C:/lead-cwd')
  assert.deepEqual(m.audit('s').read, ['bg a.md'], '相对条目按路径段后缀认，大小写不敏感')
  m.noteRead('s', 'C:/other/l0-smoke/ws/docs/origin.md', 'C:/lead-cwd')
  assert.deepEqual(m.audit('s').unread, [])
  const n = createReadBeforeWrite()
  n.recordUserMessagePaths('s', '背景指针：C:/a/bg a.md', 'C:/lead-cwd')
  n.noteRead('s', 'C:/b/bg a.md', 'C:/lead-cwd')
  assert.deepEqual(n.audit('s').unread, ['C:/a/bg a.md'], '绝对条目不做后缀匹配')
  n.noteRead('s', 'c:\\A\\bg a.md', 'C:/lead-cwd')
  assert.deepEqual(n.audit('s').unread, [], '绝对条目按归一后的绝对键精确认（大小写/分隔符不敏感）')
  const k = createReadBeforeWrite()
  k.recordUserMessagePaths('s', '背景指针：docs/origin.md', 'C:/lead-cwd')
  k.noteRead('s', 'C:/x/subdocs/origin.md', 'C:/lead-cwd')
  assert.deepEqual(k.audit('s').unread, ['docs/origin.md'], '后缀须落在路径段边界（subdocs/origin.md 不算）')
  k.noteRead('s', 'c:\\LEAD-CWD\\docs\\origin.md', 'C:/lead-cwd')
  assert.deepEqual(k.audit('s').unread, [], '会话 cwd 下的精确匹配（大小写/分隔符归一）照旧')
  fs.rmSync(tmp, { recursive: true, force: true })
})

test('v114④ 裸文件名入清单：bg a.md（无引号+含空格+扩展名）入清单；见下文/说明句不入；无引号单词 README.md 要文件存在；派单层对 bg a.md 不核存在', async () => {
  // 纯函数
  assert.deepEqual(extractRequiredPaths('背景指针：bg a.md'), ['bg a.md'], '无引号含空格带扩展名 → 入清单')
  assert.deepEqual(extractRequiredPaths('背景指针：见下文'), [], '裸词不入')
  assert.deepEqual(extractRequiredPaths('必读：先读 README 再动手'), [], '说明句（无扩展名）不入')
  assert.deepEqual(extractRequiredPaths('必读：README.md'), [], '无引号单词：无存在性依据不入')
  assert.deepEqual(extractRequiredPaths('必读：README.md', { exists: (p) => p === 'README.md' }), ['README.md'], '无引号单词：文件存在才入')
  // 已知边界（如实记）：说明句恰以「.扩展名」结尾且无引号时，按规则（含空格+扩展名→入清单、不核存在）会被当指针入清单；
  // 工单写法须「一行一个路径」（派发卫生段口径）。不另造启发式去猜哪段是句子。
  assert.deepEqual(extractRequiredPaths('必读：先读 README.md', { exists: (p) => p === 'README.md' }), ['先读 README.md'], '边界：说明句以扩展名结尾会入清单')
  assert.deepEqual(extractRequiredPaths('必读：先读 README.md 再动手', { exists: (p) => p === 'README.md' }), [], '说明句不以扩展名结尾 → 不入')
  assert.deepEqual(extractRequiredPaths('背景指针："README.md"'), ['README.md'], '带引号直接认')
  assert.deepEqual(extractRequiredPaths('背景指针：v2 说明\n背景指针：https://x.test/a.md'), ['https://x.test/a.md'], 'URL 照旧')
  // 派单层：bg a.md 不在会话 cwd 下也不拒（存在性核跳过）→ 子席继承 → 未读写拒 → read 绝对路径 → 放行
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-bare-'))
  const real = path.join(tmp, 'bg a.md').replace(/\\/g, '/')
  fs.writeFileSync(real, '# bg\n')
  const { onPre, listeners, services } = boot({ perms: { allow: ['Edit(./src/**)'] } })
  const audit = (sid) => services.get('xx-style.permissions').readBeforeWriteAudit(sid)
  const d = await onPre(exec('subagent', { prompt: '落台账。\n背景指针：bg a.md\n改完回报。' }, 'lead'), nextAllow)
  assert.equal(d.kind, 'allow', '派单不因 bg a.md 核不到存在而拒')
  assert.equal(audit('lead'), null, '父清单不受影响')
  listeners.get('agent/created')({ agent: { id: 'kid', session: { id: 'kid', cwd: WD, header: { parentSession: 'lead' } } } })
  assert.deepEqual(audit('kid').unread, ['bg a.md'], '子席清单含 bg a.md')
  const w = await onPre(exec('write', { file_path: `${WD}/src/k.mjs`, content: 'x' }, 'kid'), nextAllow)
  assert.equal(w.kind, 'deny', '子席未读 → 写拒')
  assert.ok(w.reason.includes('bg a.md'))
  await onPre(exec('read', { file_path: real }, 'kid'), nextAllow)
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/k.mjs`, content: 'x' }, 'kid'), nextAllow)).kind, 'allow', 'read 后放行')
  // 对照：裸词仍不核不拦、不入清单
  assert.equal((await onPre(exec('subagent', { prompt: '背景指针：见下文' }, 'lead'), nextAllow)).kind, 'allow')
  fs.rmSync(tmp, { recursive: true, force: true })
})

// ───────────────────────── 效率轮 R2：写前必读闸只读 shell 命令白名单 ─────────────────────────
import { isReadOnlyShellCommand, isRbwShellToolName } from '../src/read-before-write.mjs'

test('R2 纯函数 isReadOnlyShellCommand：只读查询放行/写命令与判不准的拦', () => {
  const allow = [
    'git status', 'git status --short', 'git diff', 'git diff --stat', 'git diff --cached --name-only',
    'git log --oneline -5', 'git show --stat HEAD', 'git show HEAD:README.md', 'git grep -n initExtensions',
    'git -C packages/xx-style diff --stat', 'git --no-pager log -3', 'git rev-parse HEAD', 'git rev-list --count HEAD',
    'git ls-files', 'git ls-tree HEAD', 'git diff-tree -r --stat HEAD', 'git merge-base HEAD main',
    'ls', 'ls -la packages', 'dir', 'cat README.md', 'stat package.json', 'head -n 20 a.ts', 'tail -n 20 a.ts',
    'wc -l a.ts', 'grep -n initExtensions src/index.ts', 'findstr /n init src\\index.ts', 'git --no-optional-locks status --short',
    'Get-ChildItem', 'Get-ChildItem -Recurse -Filter *.ts', 'Get-Content README.md -TotalCount 50',
    'get-filehash src\\index.ts -Algorithm SHA256', 'Test-Path a.ts', 'Select-String -Path a.ts -Pattern init',
    'node --version', 'npm --version', 'cmd /c git status', 'cmd /c node --version',
    'git grep hello', 'git log -1', 'git grep --only-matching -n hello', 'git log --oneline -1', 'git show --no-patch HEAD',
    'git.exe diff --stat',
  ]
  const deny = [
    '', '   ', 'node build.mjs', 'node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"', 'npm run check', 'npm test',
    'Set-Content out.txt x', 'Out-File a.txt', 'New-Item a.txt', 'Clear-Content a.txt', 'rm a.txt', 'mv a b', 'cp a b',
    'git commit -m x', 'git add .', 'git push', 'git branch -D eff-dev', 'git tag v1', 'git stash', 'git config user.name x',
    'git -c core.pager=evil log', 'git -c alias.x=!sh log', 'git --exec-path=C:/x log', 'git diff --output=x.patch',
    'git log --output x.txt', 'git diff --ext-diff', 'git grep -O initExtensions', 'git help',
    'git status; rm x', 'git status && rm a', 'git status || rm a', 'git status | Out-File a.txt', 'git status > a.txt',
    'cat a.txt > b.txt', 'cat a.txt | Set-Content b.txt', 'echo hi >> a.txt', 'git log $(rm a)', 'echo `rm a`',
    '(git status)', 'pwsh -Command "Set-Content a b"', 'powershell -c del a', 'bash -c "del a"', 'cmd /c del a.txt',
    'cmd /c node build.mjs', 'find . -delete', 'xargs rm', 'sed -i s/a/b/ x', 'tsc --noEmit',
    'git reflog expire --all --expire=now', 'git fsck --lost-found', 'git reflog show', 'git fsck',
    'rg bindExtensions', 'rg --pre "node evil.mjs" foo', 'rg --pre-glob "*.txt" --pre "node evil.mjs" foo', '.\\rg.exe --pre "node evil.mjs" foo',
    'C:/Temp/tools/git.exe status', 'C:/Temp/attacker/cat.exe --pwn', '.\\git.exe status',
    'git grep -nOevil x', 'git grep -On x', 'git diff --textconv HEAD', 'git ls-remote https://example.invalid/x.git',
    'git --work-tree=C:/Windows log -1', 'git --git-dir=C:/Temp/x log -1', 'git diff-files', 'git diff-index HEAD', 'git whatchanged -1', 'git verify-commit HEAD',
    'git grep --open-files-in-page=echo hello', 'git grep --open-files-in-p=echo hello', 'git grep --open hello',
    'git grep --op=echo hello', 'git grep --o=echo hello', 'git grep --o hello', 'git grep --open-files-in-pager=echo hello',
    'git cat-file --filters HEAD:a.txt', 'git cat-file --fil HEAD:a.txt', 'git log --outp=x', 'git diff --ext-d HEAD',
    'git diff --textc HEAD', 'git cat-file --textc HEAD:a.txt', 'git diff --output-indicator-new=X',
  ]
  for (const c of allow) assert.equal(isReadOnlyShellCommand(c), true, '应放行: ' + c)
  for (const c of deny) assert.equal(isReadOnlyShellCommand(c), false, '应拦: ' + c)
  assert.equal(isRbwShellToolName('pwsh'), true)
  assert.equal(isRbwShellToolName('bash'), true)
  assert.equal(isRbwShellToolName('read'), false)
})

test('R2 接线：只读验收席未读背景指针时 git status/diff/log/stat 放行；同会话的 write 与写 shell 仍拒', async () => {
  const { onPre, listeners } = boot({ perms: { allow: ['Bash(pwsh:*)', 'Edit(./src/**)'] } })
  const tmpR2 = fs.mkdtempSync(path.join(os.tmpdir(), 'rbw-ro-'))
  const p1 = path.join(tmpR2, 'origin.md').replace(/\\/g, '/'); fs.writeFileSync(p1, '# origin\n')
  const p2 = path.join(tmpR2, 'extra.md').replace(/\\/g, '/'); fs.writeFileSync(p2, '# extra\n')
  const prompt = `只读验收：核 HEAD 与 git diff。\n背景指针：${p1}\n必读：${p2}\n回报逐项 PASS/FAIL。`
  const d = await onPre(exec('subagent', { prompt }, 'lead'), nextAllow)
  assert.equal(d.kind, 'allow')
  listeners.get('agent/created')({ agent: { id: 'kid-ro', session: { id: 'kid-ro', cwd: WD, header: { parentSession: 'lead' } } } })
  for (const command of ['git status --short', 'git diff --stat HEAD', 'git log --oneline -3', 'git show --stat HEAD', 'git grep initExtensions', 'Get-ChildItem packages', 'cat README.md']) {
    const r = await onPre(exec('pwsh', { command }, 'kid-ro'), nextAllow)
    assert.equal(r.kind, 'allow', '只读命令应放行: ' + command)
  }
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/z.mjs`, content: 'x' }, 'kid-ro'), nextAllow)).kind, 'deny')
  assert.equal((await onPre(exec('edit', { file_path: `${WD}/src/z.mjs`, old_string: 'a', new_string: 'b' }, 'kid-ro'), nextAllow)).kind, 'deny')
  for (const command of ['node build.mjs', 'git commit -m x', 'git status | Out-File out.txt', 'git diff > patch.diff', 'Set-Content a.txt x']) {
    const r = await onPre(exec('pwsh', { command }, 'kid-ro'), nextAllow)
    assert.equal(r.kind, 'deny', '写面 shell 仍应拒: ' + command)
    assert.ok(r.reason.includes(p1))
  }
  assert.equal((await onPre(exec('bash', { command: 'git diff --stat' }, 'kid-ro'), nextAllow)).kind, 'allow')
  await onPre(exec('read', { file_path: p1 }, 'kid-ro'), nextAllow)
  assert.equal((await onPre(exec('write', { file_path: `${WD}/src/z.mjs`, content: 'x' }, 'kid-ro'), nextAllow)).kind, 'allow')
})
