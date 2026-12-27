// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * auto-approve.harden.test.mjs — 自动许可的反向/对照测试：
 *   H1 默认关闭；H2 args.workdir 伪造（判定根只认会话工作区）；H3 curl -w 写文件（封闭格式白名单）；
 *   H4 reason 正则只认本机形态；H5 应答者比对 sessionId。
 * 运行：node --test "tests/*.test.mjs"
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as plugin from '../src/index.mjs'
import { autoApprovePolicyOf, classifyPwshForAutoApprove, DEFAULT_AUTO_APPROVE } from '../src/auto-approve.mjs'

const ON = { enabled: true, wsl: true, pipe: true, https: true }
const classify = (command, workdir = 'C:\\work\\proj', policy = ON) => classifyPwshForAutoApprove({ command, workdir, policy })

function mkWs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-harden-'))
  const ws = path.join(root, 'ws-main')
  const out = path.join(root, 'outside-dir')
  fs.mkdirSync(ws); fs.mkdirSync(out)
  return { root, ws, out }
}

function boot({ ws, settingsAutoApprove, auditFile } = {}) {
  const services = new Map()
  const listeners = new Map()
  const logs = []
  const warnings = []
  services.set('xx-style.settings', { loadConfig: () => ({ settings: { permissions: {}, ...(settingsAutoApprove !== undefined ? { autoApprove: settingsAutoApprove } : {}) } }) })
  services.set('sandboxPolicy', { resolve: () => ({ mode: 'workspace-write' }) })
  services.set('approval', { overrideOf: () => 'ask', config: { policy: 'ask' } })
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn) => { listeners.set(ev, fn); return () => listeners.delete(ev) },
    tools: { restrict: () => () => {}, definitions: () => ['read', 'write', 'edit', 'pwsh'].map((n) => ({ name: n })) },
    logger: { warn: (m) => warnings.push(m), info: (m) => logs.push(m) },
  }
  const cfg = { log: (e) => logs.push(e), ...(auditFile ? { autoApprove: { auditFile } } : {}) }
  const disposer = plugin.apply(ctx, cfg)
  const mkSession = (id, cwd) => ({ id, header: { cwd }, cwd })
  const session = mkSession('sess-main', ws)
  const agent = { session }
  async function preCall(sessAgent, args, callId) {
    return listeners.get('tools/pre-execute')({ name: 'pwsh', callId, arguments: args, agent: sessAgent }, async () => ({ kind: 'allow' }))
  }
  async function approval(reqAgent, req) {
    let nextCalled = 0
    const out = await listeners.get('approval/request')({ agent: reqAgent ?? agent, ...req }, async () => { nextCalled++; return 'unavailable' })
    return { out, nextCalled }
  }
  async function post(sessAgent, args, callId, text) {
    return listeners.get('tools/post-execute')({ name: 'pwsh', callId, arguments: args, agent: sessAgent }, { isError: false, content: [{ type: 'text', text }] }, async () => ({ kind: 'accept' }))
  }
  const esc = (command, extra = {}) => ({ command, sandbox_permissions: 'danger-full-access', justification: '按提示重试', ...extra })
  return { listeners, logs, warnings, services, session, agent, mkSession, preCall, approval, post, esc, disposer }
}
const reason = () => 'escalate sandbox to danger-full-access: need wsl'
const WSL_DENIED = "wsl : 拒绝访问。\r\n错误代码: Wsl/E_ACCESSDENIED\r\n[exit code: 1]"

/* ───────── H1 默认关 ───────── */
test('H1 默认关：未配置时 enabled=false；settings 顶层或插件配置显式 true 才开', () => {
  assert.equal(DEFAULT_AUTO_APPROVE.enabled, false)
  assert.equal(autoApprovePolicyOf(undefined, undefined).enabled, false)
  assert.equal(autoApprovePolicyOf(true, undefined).enabled, true)
  assert.equal(autoApprovePolicyOf(undefined, true).enabled, true)
  assert.equal(autoApprovePolicyOf(undefined, { wsl: true }).enabled, false, '只给分类开关不等于开启')
  assert.equal(classify("wsl -e bash -lc 'echo ok'", 'C:\\work\\proj', autoApprovePolicyOf(undefined, undefined)).reason, 'auto-approve-disabled')
})

test('H1 默认关（插件级）：无任何配置时白名单升级请求 → next()，不写审计；显式 true 才 allowed-once', async () => {
  const { ws } = mkWs()
  const auditFile = path.join(ws, 'audit', 'auto-approve.jsonl')
  const off = boot({ ws, auditFile })
  await off.preCall(off.agent, off.esc("wsl -e bash -lc 'echo ok'"), 'c-off')
  let r = await off.approval(undefined, { toolName: 'pwsh', callId: 'c-off', reason: reason() })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.equal(fs.existsSync(auditFile), false)
  assert.equal(off.services.get('xx-style.permissions').autoApprovePolicy(ws).enabled, false)
  off.disposer()

  const on = boot({ ws, auditFile, settingsAutoApprove: true })
  await on.preCall(on.agent, on.esc("wsl -e bash -lc 'echo ok'"), 'c-on')
  r = await on.approval(undefined, { toolName: 'pwsh', callId: 'c-on', reason: reason() })
  assert.equal(r.out, 'allowed-once'); assert.equal(r.nextCalled, 0)
  on.disposer()
})

/* ───────── H2 args.workdir 伪造 ───────── */
test('H2 workdir 伪造：会话 cwd=ws-main、升级参数 workdir=outside-dir、wsl 相对写 → 不认领、不记审计、不提示', async () => {
  const { ws, out } = mkWs()
  const auditFile = path.join(ws, 'audit', 'auto-approve.jsonl')
  const h = boot({ ws, auditFile, settingsAutoApprove: true })
  await h.preCall(h.agent, h.esc("wsl -e bash -lc 'touch x && echo done'", { workdir: out }), 'c-spoof')
  let r = await h.approval(undefined, { toolName: 'pwsh', callId: 'c-spoof', reason: reason() })
  assert.equal(r.out, 'unavailable', '不得 allowed-once')
  assert.equal(r.nextCalled, 1)
  assert.equal(fs.existsSync(auditFile), false, '不写审计')
  // `..` 逃逸形态
  await h.preCall(h.agent, h.esc("wsl -e bash -lc 'touch x && echo done'", { workdir: '..\\outside-dir' }), 'c-spoof2')
  r = await h.approval(undefined, { toolName: 'pwsh', callId: 'c-spoof2', reason: reason() })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  // post-execute：同形态普通调用被拒 → 不追加提示
  const d = await h.post(h.agent, { command: "wsl -e bash -lc 'touch x && echo done'", workdir: out }, 'p-spoof', WSL_DENIED)
  assert.equal(d.additionalContexts, undefined, '不得提示')
  // 对照：workdir 在会话工作区内的子目录 → 仍 allowed-once，审计 workdir 记实际值
  const sub = path.join(ws, 'sub'); fs.mkdirSync(sub)
  await h.preCall(h.agent, h.esc("wsl -e bash -lc 'touch x && echo done'", { workdir: sub }), 'c-ok')
  r = await h.approval(undefined, { toolName: 'pwsh', callId: 'c-ok', reason: reason() })
  assert.equal(r.out, 'allowed-once'); assert.equal(r.nextCalled, 0)
  const rows = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(rows.length, 1); assert.equal(rows[0].workdir, sub)
  h.disposer()
})

/* ───────── H3 curl -w 写文件 ───────── */
test('H3 curl -w：`%output{文件}` → deny（https-form-not-whitelisted）；封闭格式串 → allow', () => {
  const bad = [
    'curl.exe -sS -o NUL -w "%output{C:/x/y.txt}HELLO" https://example.com',
    'curl.exe -w "%output{w.txt}x" https://example.com',
    'curl.exe -w "%{http_code} %{output{a}}" https://example.com',
    'curl.exe -w "%{http_code}{x}" https://example.com',
    'curl.exe -w "%{http_code} C:/x" https://example.com',
    'curl.exe -w "%{http_code} C:\\x" https://example.com',
    'curl.exe -w "%{http_code} a:b" https://example.com',
    'curl.exe -w "%{http_code} a<b>" https://example.com',
    'curl.exe -w "%{http_code} a|b&c" https://example.com',
    'curl.exe -w "%{http_code} a`b" https://example.com',
    'curl.exe -w "%{http_code} a\\nb" https://example.com',
    'curl.exe -w "%{http_code}" -o out.txt https://example.com',
    'curl.exe -w "%{http_code}" --output-dir C:/x https://example.com',
    'curl.exe -w "%{http_code}" -O https://example.com',
    'curl.exe -w "%{http_code}" -D h.txt https://example.com',
    'curl.exe -w "%{http_code}" -c c.txt https://example.com',
    'curl.exe -w "%{http_code}" -T f https://example.com',
    'curl.exe -w "%{http_code}" -F a=b https://example.com',
    'curl.exe -w "%{http_code}" -K cfg https://example.com',
    'curl.exe -w "%{http_code}" --config cfg https://example.com',
    'curl.exe -w "%{http_code}" -J https://example.com',
    'curl.exe -w "%{http_code}" -X POST https://example.com',
    'curl.exe -w "%{http_code}" -d x https://example.com',
  ]
  for (const cmd of bad) {
    const r = classify(cmd)
    assert.equal(r.allow, false, cmd)
    assert.equal(r.reason, 'https-form-not-whitelisted', cmd)
  }
  for (const cmd of [
    'curl.exe -sS -o NUL -w "%{http_code} %{time_total}" https://example.com',
    'curl.exe -w "http=%{http_code}" https://example.com',
    'curl.exe -w "%{http_code};%{content_type};%{size_download};%{url_effective} [a-b] (c,d) e_f.g" https://example.com',
  ]) assert.equal(classify(cmd).allow, true, cmd)
})

test('H3 curl -w（插件级）：%output 形态升级请求 → next() 不记审计', async () => {
  const { ws } = mkWs()
  const auditFile = path.join(ws, 'audit', 'auto-approve.jsonl')
  const h = boot({ ws, auditFile, settingsAutoApprove: true })
  await h.preCall(h.agent, h.esc('curl.exe -sS -o NUL -w "%output{C:/x/y.txt}HELLO" https://example.com'), 'c-curl')
  const r = await h.approval(undefined, { toolName: 'pwsh', callId: 'c-curl', reason: reason() })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.equal(fs.existsSync(auditFile), false)
  h.disposer()
})

/* ───────── H4 reason 正则 ───────── */
test('H4 reason：只认 `^escalate sandbox to danger-full-access: `；带 ` on <host>` 的远程形态 → next()', async () => {
  const { ws } = mkWs()
  const h = boot({ ws, auditFile: path.join(ws, 'audit', 'auto-approve.jsonl'), settingsAutoApprove: true })
  await h.preCall(h.agent, h.esc("wsl -e bash -lc 'echo ok'"), 'c-host')
  const r = await h.approval(undefined, { toolName: 'pwsh', callId: 'c-host', reason: 'escalate sandbox to danger-full-access on myhost in /dir: need wsl' })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  h.disposer()
})

/* ───────── H5 sessionId 比对 ───────── */
test('H5 sessionId：A 会话记的 callId 由 B 会话发起审批 → 不认领', async () => {
  const { ws } = mkWs()
  const h = boot({ ws, auditFile: path.join(ws, 'audit', 'auto-approve.jsonl'), settingsAutoApprove: true })
  await h.preCall(h.agent, h.esc("wsl -e bash -lc 'echo ok'"), 'c-x')
  const other = { session: h.mkSession('sess-B', ws) }
  const r = await h.approval(other, { toolName: 'pwsh', callId: 'c-x', reason: reason() })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.equal(fs.existsSync(path.join(ws, 'audit', 'auto-approve.jsonl')), false)
  h.disposer()
})
