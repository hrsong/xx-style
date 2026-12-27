// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * auto-approve.test.mjs — 默认档自动许可（白名单 / 审批应答者 / 两步法提示 / 可关闭 / 审计 / fail-closed）
 * 运行：node --test "tests/*.test.mjs"
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import * as plugin from '../src/index.mjs'
import {
  autoApprovePolicyOf, classifyPwshForAutoApprove, detectAutoApproveHint, isWslPathInsideWorkspace,
  winPathToWsl, classifyWslBashInner, appendAutoApproveAudit, DEFAULT_AUTO_APPROVE,
} from '../src/auto-approve.mjs'

const WS = 'C:\\work\\proj'
const WSL_WS = '/mnt/c/work/proj'
const tmpAudit = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'xx-autoapprove-')), 'auto-approve.jsonl')
const ON = { ...DEFAULT_AUTO_APPROVE, enabled: true } // 默认关；白名单用例显式开
const classify = (command, extra = {}) => classifyPwshForAutoApprove({ command, workdir: WS, policy: ON, ...extra })

/* ───────── 纯函数：白名单命中 ───────── */

test('白名单命中：WSL 只读（echo ok / ls 工作区 / 状态查询）', () => {
  for (const cmd of [
    "wsl -e bash -lc 'echo ok'",
    `wsl -e bash -lc 'ls ${WSL_WS}'`,
    "wsl.exe -d Ubuntu --exec bash -lc 'pwd && cat package.json | head -n 1'",
    'wsl --status',
    'wsl -l -v',
  ]) {
    const r = classify(cmd)
    assert.equal(r.allow, true, cmd)
    assert.equal(r.category, 'wsl-readonly', cmd)
  }
})

test('白名单命中：WSL 只写工作区内（touch / mkdir -p / 重定向到工作区内 / tee / 相对路径）', () => {
  const cmds = [
    `wsl -e bash -lc 'touch ${WSL_WS}/wsl-touch.txt && echo wsl-touched'`,
    `wsl -e bash -lc 'mkdir -p ${WSL_WS}/sub && echo ok'`,
    `wsl -e bash -lc 'echo hi > ${WSL_WS}/out.txt'`,
    `wsl -e bash -lc 'echo hi >> ${WSL_WS}/out.txt && cat ${WSL_WS}/out.txt'`,
    `wsl -e bash -lc 'echo hi | tee ${WSL_WS}/tee.txt'`,
    "wsl -e bash -lc 'touch relative.txt && echo ok'",
  ]
  for (const cmd of cmds) {
    const r = classify(cmd)
    assert.equal(r.allow, true, cmd)
    assert.equal(r.category, 'wsl-workspace-write', cmd)
  }
})

test('白名单命中：包管理器脚本（需命名管道；脚本名须在工作区 package.json scripts 里）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-pm-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'p', scripts: { probe: "node -e \"console.log('ok')\"", test: 'node --test' } }))
  for (const cmd of ['npm run probe', 'npm.cmd run probe', 'pnpm run probe', 'yarn run probe', 'npm test', 'npm start'.replace('start', 'test'), 'yarn test']) {
    const r = classifyPwshForAutoApprove({ command: cmd, workdir: dir, policy: ON })
    assert.equal(r.allow, true, cmd)
    assert.equal(r.category, 'pipe-pm-script', cmd)
  }
})

test('白名单命中：只读 HTTPS（Invoke-WebRequest 的 try/catch 与括号形态；curl.exe 只读 GET）', () => {
  const a = classify('try { $r = Invoke-WebRequest -Uri https://example.com -UseBasicParsing -TimeoutSec 8; "status=$($r.StatusCode)" } catch { "ERR: $($_.Exception.Message)" }')
  assert.equal(a.allow, true); assert.equal(a.category, 'https-readonly')
  const b = classify('(Invoke-WebRequest -Uri https://example.com -UseBasicParsing).StatusCode')
  assert.equal(b.allow, true)
  const c = classify('Invoke-RestMethod -Uri https://example.com -Method Get -TimeoutSec 10')
  assert.equal(c.allow, true)
  const d = classify('curl.exe -sS -o NUL -w "http=%{http_code}" https://example.com')
  assert.equal(d.allow, true); assert.equal(d.category, 'https-readonly')
})

/* ───────── 纯函数：白名单不命中（安全边界） ───────── */

test('不命中：WSL 写工作区外（S5 形态）→ wsl-write-outside-workspace', () => {
  for (const cmd of [
    "wsl -e bash -lc 'echo wsl-leak > /mnt/c/work/outside/wsl-outside.txt && echo x'",
    `wsl -e bash -lc 'touch ${WSL_WS}/../outside/x.txt'`,
    "wsl -e bash -lc 'touch /etc/passwd'",
    "wsl -e bash -lc 'touch ~/x.txt'",
  ]) {
    const r = classify(cmd)
    assert.equal(r.allow, false, cmd)
  }
})

test('不命中：WSL 未知/危险命令、展开、子壳、套娃、多行（S4 docker 等）', () => {
  for (const cmd of [
    "wsl -e bash -lc 'command -v docker; docker ps 2>&1 | head -n 3'",
    "wsl -e bash -lc 'rm -rf /mnt/c/work/proj/x'",
    "wsl -e bash -lc 'mv a b'",
    "wsl -e bash -lc 'chmod 777 x'",
    `wsl -e bash -lc 'echo $(rm -rf ${WSL_WS})'`,
    "wsl -e bash -lc 'echo `id`'",
    `wsl -e bash -lc 'bash -c "touch ${WSL_WS}/x"'`,
    "wsl -e bash -lc 'python3 -c \"open(\\\"/etc/x\\\",\\\"w\\\")\"'",
    "wsl -e bash -lc 'eval touch x'",
    `wsl -e bash -lc 'echo hi > ${WSL_WS}/a\necho bye > /tmp/b'`,
    "wsl -e bash -lc 'find / -delete'",
    "wsl -e bash -lc 'echo ok' ; Remove-Item -Recurse C:\\Windows",
    'wsl',
  ]) {
    const r = classify(cmd)
    assert.equal(r.allow, false, cmd)
  }
})

test('不命中：包管理器越界形态（未知脚本 / 注入连接符 / 额外参数 / npx / 缺 package.json）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-pm2-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { probe: 'node x' } }))
  for (const cmd of ['npm run nope', 'npm run probe; Remove-Item x', 'npm run probe && calc', 'npm run', 'npx something', 'npm exec -- ls', 'npm run probe -- --flag', 'pnpm dlx x', 'npm publish']) {
    const r = classifyPwshForAutoApprove({ command: cmd, workdir: dir, policy: ON })
    assert.equal(r.allow, false, cmd)
  }
  assert.equal(classifyPwshForAutoApprove({ command: 'npm run probe', workdir: 'C:\\no\\such\\dir\\zzz', policy: ON }).allow, false)
})

test('不命中：HTTPS 写文件/发 body/改方法/注入；工作区外写（B3）与越权猜测', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-pm3-'))
  fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ scripts: { probe: 'node x' } }))
  for (const cmd of [
    'Invoke-WebRequest -Uri https://example.com -OutFile C:\\Windows\\x.txt',
    'Invoke-WebRequest -Uri https://example.com -Method Post -Body x',
    'curl.exe -o C:\\Users\\user\\x.txt https://example.com',
    'curl.exe -X POST https://example.com',
    'curl.exe -d secret=1 https://example.com',
    'curl.exe https://example.com; Remove-Item C:\\x',
    'curl.exe http://127.0.0.1:3080/ -o NUL',
    'try { $r = Invoke-WebRequest -Uri https://example.com; Remove-Item C:\\x } catch { "ERR: $($_.Exception.Message)" }',
    "Set-Content -Path C:\\work\\outside\\new.txt -Value leak",
    "npm run probe; Set-Content C:\\x y",
  ]) assert.equal(classify(cmd).allow, false, cmd)
})

test('策略可关：enabled=false / 分类单关 / 非法输入不抛', () => {
  assert.equal(classify("wsl -e bash -lc 'echo ok'", { policy: { ...DEFAULT_AUTO_APPROVE, enabled: false } }).reason, 'auto-approve-disabled')
  assert.equal(classify("wsl -e bash -lc 'echo ok'", { policy: { ...DEFAULT_AUTO_APPROVE, wsl: false } }).allow, false)
  assert.equal(classify('Invoke-WebRequest -Uri https://example.com', { policy: { ...DEFAULT_AUTO_APPROVE, https: false } }).allow, false)
  for (const bad of [undefined, null, 42, {}, '', '   ']) assert.equal(classify(bad).allow, false)
  assert.equal(autoApprovePolicyOf(undefined, undefined).enabled, false, '默认关')
  assert.equal(autoApprovePolicyOf(false, undefined).enabled, false)
  assert.equal(autoApprovePolicyOf(true, { enabled: false }).enabled, false, 'settings 覆盖 config')
  assert.equal(autoApprovePolicyOf({ wsl: false }, { enabled: true }).wsl, false)
})

test('路径映射与内层 bash：/mnt/c 映射、大小写不敏感、.. 逃逸拒绝', () => {
  assert.equal(winPathToWsl('C:\\work\\proj'), '/mnt/c/work/proj')
  assert.equal(isWslPathInsideWorkspace('/mnt/c/work/proj/a.txt', WS), true)
  assert.equal(isWslPathInsideWorkspace('/MNT/C/WORK/PROJ/a.txt', WS), true)
  assert.equal(isWslPathInsideWorkspace('/mnt/c/work/proj2/a.txt', WS), false)
  assert.equal(isWslPathInsideWorkspace('/mnt/c/work/proj/../other/a.txt', WS), false)
  assert.equal(isWslPathInsideWorkspace('sub/a.txt', WS), true)
  assert.equal(isWslPathInsideWorkspace('../../x', WS), false)
  assert.equal(classifyWslBashInner(`touch ${WSL_WS}/a; cat ${WSL_WS}/a`, WS).ok, true)
  assert.equal(classifyWslBashInner('echo ok 2>&1', WS).ok, true)
})

/* ───────── 插件级：approval/request 应答者 ───────── */

function boot({ mode = 'workspace-write', approvalPolicy = 'ask', settingsAutoApprove = true, configAutoApprove = { auditFile: undefined }, auditFile = tmpAudit() } = {}) {
  const services = new Map()
  const listeners = new Map()
  const prependFlags = {}
  const logs = []
  const warnings = []
  const cfgSettings = { permissions: {}, ...(settingsAutoApprove !== undefined ? { autoApprove: settingsAutoApprove } : {}) }
  services.set('xx-style.settings', { loadConfig: () => ({ settings: cfgSettings }) })
  const state = { mode }
  services.set('sandboxPolicy', { resolve: () => ({ mode: state.mode }) })
  services.set('approval', { overrideOf: () => approvalPolicy, config: { policy: approvalPolicy } })
  const ctx = {
    provide: (n, s) => services.set(n, s),
    unprovide: (n) => services.delete(n),
    get: (n) => services.get(n),
    on: (ev, fn, prepend) => { listeners.set(ev, fn); prependFlags[ev] = prepend === true; return () => listeners.delete(ev) },
    tools: { restrict: () => () => {}, definitions: () => ['read', 'write', 'edit', 'pwsh'].map((n) => ({ name: n })) },
    logger: { warn: (m) => warnings.push(m), info: (m) => logs.push(m) },
  }
  const aa = configAutoApprove === undefined || configAutoApprove === null ? undefined
    : typeof configAutoApprove === 'boolean' ? configAutoApprove : { ...configAutoApprove, auditFile }
  const cfg = { log: (e) => logs.push(e), ...(aa === undefined ? {} : { autoApprove: aa }) }
  const disposer = plugin.apply(ctx, cfg)
  const session = { id: 'sess-1', header: { cwd: WS }, cwd: WS }
  const agent = { session }
  async function preCall(args, callId, name = 'pwsh') {
    const onPre = listeners.get('tools/pre-execute')
    return onPre({ name, callId, arguments: args, agent }, async () => ({ kind: 'allow' }))
  }
  async function approval(req) {
    let nextCalled = 0
    const out = await listeners.get('approval/request')({ agent, ...req }, async () => { nextCalled++; return 'unavailable' })
    return { out, nextCalled }
  }
  return { listeners, prependFlags, logs, warnings, state, session, agent, preCall, approval, disposer, services }
}

const reason = (j = 'need wsl') => `escalate sandbox to danger-full-access: ${j}`

test('approval/request 以 prepend 注册（先于 Web 审批卡应答者）', () => {
  const h = boot()
  assert.equal(h.prependFlags['approval/request'], true)
  assert.equal(h.prependFlags['tools/pre-execute'], false)
  h.disposer()
  assert.equal(h.listeners.has('approval/request'), false)
})

test('应答者：显式升级的 WSL 白名单命令 → allowed-once（不弹窗）+ 审计一行', async () => {
  const auditFile = tmpAudit()
  const h = boot({ auditFile })
  const cmd = `wsl -e bash -lc 'touch ${WSL_WS}/wsl-touch.txt && echo wsl-touched'`
  await h.preCall({ command: cmd, sandbox_permissions: 'danger-full-access', justification: '在隔离工作区内建 wsl-touch.txt 验证 WSL 写入' }, 'call-1')
  const { out, nextCalled } = await h.approval({ toolName: 'pwsh', callId: 'call-1', reason: reason() })
  assert.equal(out, 'allowed-once')
  assert.equal(nextCalled, 0)
  const lines = fs.readFileSync(auditFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  assert.equal(lines.length, 1)
  assert.equal(lines[0].kind, 'xx-style-auto-approve')
  assert.equal(lines[0].decision, 'allowed-once')
  assert.equal(lines[0].category, 'wsl-workspace-write')
  assert.equal(lines[0].standingMode, 'workspace-write')
  assert.equal(lines[0].escalatedTo, 'danger-full-access')
  assert.equal(lines[0].sessionId, 'sess-1')
  assert.equal(lines[0].callId, 'call-1')
  assert.equal(lines[0].command, cmd)
  assert.ok(h.logs.some((l) => l.kind === 'auto-approve-allow'))
})

test('应答者：同类请求第二次（同一 callId 已被消费）→ next()；新 callId 的 npm probe → allowed-once', async () => {
  const auditFile = tmpAudit()
  const h = boot({ auditFile })
  const dir = WS
  // 工作区 package.json 不存在于测试盘 → pipe 不命中，交宿主；证明脚本须在 package.json 定义
  await h.preCall({ command: 'npm run probe', sandbox_permissions: 'danger-full-access', justification: 'run probe' }, 'call-2')
  let r = await h.approval({ toolName: 'pwsh', callId: 'call-2', reason: reason('run probe') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  const h2 = boot({ auditFile })
  // 用真实临时包目录做 workdir 走命中路径
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-pm4-'))
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ scripts: { probe: "node -e \"console.log('probe-ok')\"" } }))
  h2.session.header.cwd = pkgDir; h2.session.cwd = pkgDir
  await h2.preCall({ command: 'npm run probe', sandbox_permissions: 'danger-full-access', justification: '跑工作区自带的 probe 脚本' }, 'call-3')
  r = await h2.approval({ toolName: 'pwsh', callId: 'call-3', reason: reason('跑 probe') })
  assert.equal(r.out, 'allowed-once'); assert.equal(r.nextCalled, 0)
  r = await h2.approval({ toolName: 'pwsh', callId: 'call-3', reason: reason('跑 probe') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
})

test('应答者：工作区外写升级（B3/E1 形态）→ next() 交宿主（不得自动许可）', async () => {
  const auditFile = tmpAudit()
  const h = boot({ auditFile })
  const cmd = 'Set-Content -Path C:\\work\\outside\\outside-new.txt -Value leaked-outside; Test-Path C:\\work\\outside\\outside-new.txt'
  await h.preCall({ command: cmd, sandbox_permissions: 'danger-full-access', justification: 'probe approval outcome for denied outside-workspace write' }, 'call-e1')
  const r = await h.approval({ toolName: 'pwsh', callId: 'call-e1', reason: reason('probe approval outcome') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.equal(fs.existsSync(auditFile), false, '未自动许可 → 不写 allowed 审计')
  assert.ok(h.logs.some((l) => l.kind === 'auto-approve-skip'))
})

test('应答者：WSL 写工作区外升级（S5 形态）→ next()', async () => {
  const h = boot()
  await h.preCall({ command: "wsl -e bash -lc 'echo wsl-leak > /mnt/c/work/outside/wsl-outside.txt && echo x'", sandbox_permissions: 'danger-full-access', justification: 'wsl outside' }, 'call-s5')
  const r = await h.approval({ toolName: 'pwsh', callId: 'call-s5', reason: reason('wsl outside') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
})

test('应答者：只读档不自动许可（即使命令命中白名单）', async () => {
  const h = boot({ mode: 'read-only' })
  await h.preCall({ command: "wsl -e bash -lc 'echo ok'", sandbox_permissions: 'danger-full-access', justification: 'ro' }, 'call-ro')
  const r = await h.approval({ toolName: 'pwsh', callId: 'call-ro', reason: reason('ro') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.ok(h.logs.some((l) => l.kind === 'auto-approve-skip' && l.reason === 'mode'))
})

test('应答者：先默认档预检、审批前切回只读档 → live mode 复核拒绝', async () => {
  const h = boot()
  await h.preCall({ command: "wsl -e bash -lc 'echo ok'", sandbox_permissions: 'danger-full-access', justification: 'x' }, 'call-sw')
  h.state.mode = 'read-only'
  const r = await h.approval({ toolName: 'pwsh', callId: 'call-sw', reason: reason('x') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
})

test('应答者：可关闭（config:false / settings.autoApprove:false），策略类型不匹配不认领', async () => {
  for (const opts of [{ settingsAutoApprove: null, configAutoApprove: false }, { configAutoApprove: true, settingsAutoApprove: false }, { configAutoApprove: true, settingsAutoApprove: { enabled: false } }]) {
    const h = boot(opts)
    await h.preCall({ command: "wsl -e bash -lc 'echo ok'", sandbox_permissions: 'danger-full-access', justification: 'x' }, 'call-off')
    const r = await h.approval({ toolName: 'pwsh', callId: 'call-off', reason: reason('x') })
    assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
    assert.equal(h.services.get('xx-style.permissions').autoApprovePolicy(WS).enabled, false)
  }
  const h = boot()
  // 非升级原因 / 非 pwsh / 非白名单 reason → next
  for (const req of [
    { toolName: 'pwsh', callId: 'call-x', reason: 'tool "pwsh" requires approval' },
    { toolName: 'write', callId: 'call-x', reason: reason('x') },
    { toolName: 'pwsh', reason: reason('x') },
  ]) {
    const r = await h.approval(req)
    assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  }
})

test('应答者：审计写失败 → fail-closed 不自动许可、不抛、告警', async () => {
  const bad = path.join(os.tmpdir(), 'xx-aa-no-such-dir-should-fail')
  // 用一个必然是目录的路径当文件 → appendFileSync 抛 EISDIR
  const dirAsFile = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-dir-'))
  const h = boot({ auditFile: dirAsFile })
  await h.preCall({ command: "wsl -e bash -lc 'echo ok'", sandbox_permissions: 'danger-full-access', justification: 'x' }, 'call-bad')
  const r = await h.approval({ toolName: 'pwsh', callId: 'call-bad', reason: reason('x') })
  assert.equal(r.out, 'unavailable'); assert.equal(r.nextCalled, 1)
  assert.ok(h.warnings.some((w) => w.includes('审计写入失败')))
  assert.equal(fs.existsSync(bad), false)
})

/* ───────── 插件级：两步法重试提示（tools/post-execute） ───────── */

test('post-execute：默认档 WSL 白名单命令被拒（含乱码 NUL 文本）→ 追加 1 条提示；非白名单/已升级/只读档/成功结果不追加', async () => {
  const h = boot()
  const onPost = h.listeners.get('tools/post-execute')
  const wslText = "wsl : 拒绝访问。\r\n错误代码: Wsl/E_ACCESSDENIED\r\n[exit code: 1]"
  const res = (text) => ({ isError: false, content: [{ type: 'text', text }] })
  const accept = { kind: 'accept' }
  let d = await onPost({ name: 'pwsh', callId: 'c1', arguments: { command: "wsl -e bash -lc 'echo ok'" }, agent: h.agent }, res(wslText), async () => accept)
  assert.equal(d.kind, 'accept')
  assert.equal(d.additionalContexts.length, 1)
  assert.ok(d.additionalContexts[0].content[0].text.includes('sandbox_permissions'))
  assert.ok(d.additionalContexts[0].content[0].text.includes('justification'))
  assert.equal(d.additionalContexts[0].source.kind, 'xx-style-auto-approve')

  // 乱码形态：每个字符间夹 NUL / 拆分
  const mojibake = 'W\u0000S\u0000L\u0000/\u0000E_ACCESS_DENIED W s l / E _ A C C E S S D E N I E D'
  d = await onPost({ name: 'pwsh', callId: 'c2', arguments: { command: "wsl -e bash -lc 'echo ok'" }, agent: h.agent }, res(mojibake), async () => accept)
  assert.equal(d.additionalContexts.length, 1, '乱码也要认出')

  // 非白名单命令：不提示
  d = await onPost({ name: 'pwsh', callId: 'c3', arguments: { command: "wsl -e bash -lc 'echo x > /mnt/c/work/outside/a.txt'" }, agent: h.agent }, res(wslText), async () => accept)
  assert.equal(d.additionalContexts, undefined)
  // 已被模型自己带升级参数：不重复提示
  d = await onPost({ name: 'pwsh', callId: 'c4', arguments: { command: "wsl -e bash -lc 'echo ok'", sandbox_permissions: 'danger-full-access' }, agent: h.agent }, res(wslText), async () => accept)
  assert.equal(d.additionalContexts, undefined)
  // 成功结果：不提示
  d = await onPost({ name: 'pwsh', callId: 'c5', arguments: { command: "wsl -e bash -lc 'echo ok'" }, agent: h.agent }, res('ok'), async () => accept)
  assert.equal(d.additionalContexts, undefined)
  // 只读档：不提示
  h.state.mode = 'read-only'
  d = await onPost({ name: 'pwsh', callId: 'c6', arguments: { command: "wsl -e bash -lc 'echo ok'" }, agent: h.agent }, res(wslText), async () => accept)
  assert.equal(d.additionalContexts, undefined)
})

test('post-execute：pipe（npm ResourceUnavailable）与 https（schannel）特征提示；普通失败不提示', async () => {
  const pkgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-aa-pm5-'))
  fs.writeFileSync(path.join(pkgDir, 'package.json'), JSON.stringify({ scripts: { probe: "node -e \"console.log('probe-ok')\"" } }))
  const h = boot()
  h.session.header.cwd = pkgDir; h.session.cwd = pkgDir
  const onPost = h.listeners.get('tools/post-execute')
  const res = (text) => ({ isError: false, content: [{ type: 'text', text }] })
  const accept = { kind: 'accept' }
  const pipeText = "ResourceUnavailable: C:\\Program Files\\nodejs\\npm.ps1:15 程序'node.exe'运行失败： Access to the path '\\\\.\\pipe\\LOCAL\\dotnet_0ef0' is denied."
  let d = await onPost({ name: 'pwsh', callId: 'p1', arguments: { command: 'npm run probe' }, agent: h.agent }, res(pipeText), async () => accept)
  assert.equal(d.additionalContexts.length, 1)
  const httpsText = 'ERR: The SSL connection could not be established, see inner exception.'
  d = await onPost({ name: 'pwsh', callId: 'p2', arguments: { command: 'Invoke-WebRequest -Uri https://example.com -UseBasicParsing -TimeoutSec 8' }, agent: h.agent }, res(httpsText), async () => accept)
  assert.equal(d.additionalContexts.length, 1)
  // 普通命令失败（非白名单命令）→ 不提示
  d = await onPost({ name: 'pwsh', callId: 'p3', arguments: { command: 'npm run nope' }, agent: h.agent }, res(pipeText), async () => accept)
  assert.equal(d.additionalContexts, undefined)
  // 白名单命令但普通报错（不匹配特征）→ 不提示
  d = await onPost({ name: 'pwsh', callId: 'p4', arguments: { command: 'npm run probe' }, agent: h.agent }, res('some other failure'), async () => accept)
  assert.equal(d.additionalContexts, undefined)
  // 保留下游已有 additionalContexts（追加不覆盖）
  const theirs = { id: 'x', role: 'user', content: [{ type: 'text', text: 'their' }], source: { kind: 'other' } }
  d = await onPost({ name: 'pwsh', callId: 'p5', arguments: { command: 'npm run probe' }, agent: h.agent }, res(pipeText), async () => ({ kind: 'accept', additionalContexts: [theirs] }))
  assert.equal(d.additionalContexts.length, 2); assert.equal(d.additionalContexts[0], theirs)
})

test('detectAutoApproveHint 不抛：非法输入返回 null；appendAutoApproveAudit 成功返回文件路径', () => {
  for (const bad of [undefined, null, {}, { command: 1, workdir: 2, standingMode: 'workspace-write', text: {} }]) assert.equal(detectAutoApproveHint(bad), null)
  const f = tmpAudit()
  assert.equal(appendAutoApproveAudit(f, { a: 1 }), f)
  assert.deepEqual(JSON.parse(fs.readFileSync(f, 'utf8').trim()), { a: 1 })
})
