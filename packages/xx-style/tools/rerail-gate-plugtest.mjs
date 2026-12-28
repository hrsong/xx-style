// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * tools/rerail-gate-plugtest.mjs — 链路换轨行为级 plugtest 驱动（NEWARCH 实施清单第①件）
 *
 * 目的：让「客户经理→产品经理→执行席」链在隔离宿主会话内真实运行，使 reqmanager-gate 四闸在路径上生效。
 * 背景：首跑（reports/NEWARCH_FIRST_RUN_20261228.md）七步走通但全部走 lead 会话子代理——会话角色
 * 从未命中 gateRoleOfSession（reqmanager-gate.mjs:507 双键：header.agentPreset 或角色信号），
 * 闸一次都没被评估。换轨方法：经宿主 web RPC `session/create` 以 `agentPreset: 'xx/reqmanager'`
 * 建真会话（swt-run.mjs:687 同通道），链内派工用 `agent_preset` 点名下级席位。
 *
 * 行为级口径（rev-075）：真实宿主进程（独立 DSH home + 独立端口），真实会话通道下发用户任务，
 * mock LLM 按剧本发工具调用（真闸真拦真放），闸的判定证据从插件台账
 * `<DSH_HOME>/xx-style/evidence/reqmanager-gate.jsonl` 与会话转录 tool/result 双源读取。
 *
 * 用法：node tools/rerail-gate-plugtest.mjs [--port=4401] [--max-ms=420000] [--keep]
 *   产物：RUN_DIR（%TEMP%/newarch-rerail/<stamp>/）下 gate-verdict.json / mock-requests.jsonl /
 *   host.out.log / host.err.log / transcript 快照 events/*.jsonl。
 *
 * 四闸剧本（reqmanager 主会话 + xx/product-manager 子席 + xx/implementer 执行席）：
 *   闸3 directive-open：批内第 1 次 write REQ.jsonl 含 open+user+「待用户确认开工」行 → 预期 deny。
 *   闸1 ledger-write-once：第 2 次合法整写（同批未到新输入）→ 预期 deny。
 *   闸2 dispatch-template：产品经理派工缺实现类必带句 → 预期 deny（附整块补句）。
 *   闸4 dispatch-acceptance：模板句齐但缺 acceptance 行 → 预期 deny；补行后放行到执行席。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { spawn, spawnSync } from 'node:child_process'
import { pathToFileURL } from 'node:url'
import { dispatchTemplateBlock } from '../src/reqmanager-gate.mjs'
import { decodeTranscript } from 'file:///C:/Users/Lenovo/Desktop/dsh_rule/dsh-plugin-testkit/lib/transcript-probe.mjs'

const arg = (k, d) => { const a = process.argv.find((x) => x.startsWith(`--${k}=`)); return a ? a.slice(k.length + 3) : d }
const PORT = Number(arg('port', '4401'))
const MOCK_PORT = PORT + 1
const MAX_MS = Number(arg('max-ms', '420000'))
const QUIET_DONE_MS = 20000
const WT = path.resolve(arg('wt', path.join(path.dirname(fileURLToPathCompat()), '..', '..')))
const RULE = 'C:\\Users\\Lenovo\\Desktop\\dsh_rule'
const SRC_PROFILE = 'C:\\Users\\Lenovo\\.dsh\\profiles\\web'
const BIN = path.join(RULE, 'dsh-plugin-testkit', '.runtimes', '0.2.2-rc.5', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js')
const STAMP = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
const RUN_DIR = path.join(os.tmpdir(), 'newarch-rerail', STAMP)
const ROOT = path.join(RUN_DIR, 'root'), HOME = path.join(RUN_DIR, 'home'), WS = path.join(RUN_DIR, 'ws'), TMPD = path.join(RUN_DIR, 'tmp')
const ISO = () => new Date().toISOString()
const log = (o) => console.log('RERAIL', JSON.stringify({ at: ISO(), ...o }))

function fileURLToPathCompat() {
  // 本文件自身路径（ESM 无需 import.meta.url 之外的依赖；这里直接用 import.meta.url）
  return new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
}

const FACADE_DST = path.join(ROOT, 'profiles', 'web', 'node_modules', '@howardsong', 'xx-style-facade')
const CORE_DST = path.join(FACADE_DST, 'node_modules', '@howardsong', 'xx-style')
const AGENTS_DST = path.join(FACADE_DST, 'node_modules', '@howardsong', 'xx-style-agents')
const GATE_LEDGER = path.join(ROOT, 'xx-style', 'evidence', 'reqmanager-gate.jsonl')

/* ── 工具 ── */
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const readText = (f) => { try { return fs.readFileSync(f, 'utf8') } catch { return '' } }
function portFree(port) { return new Promise((resolve) => { const s = net.createServer(); s.once('error', () => resolve(false)); s.once('listening', () => s.close(() => resolve(true))); s.listen(port, '127.0.0.1') }) }
function killTree(proc) { if (!proc || proc.exitCode !== null) return; try { proc.kill() } catch {} try { spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' }) } catch {} }

/** 递归拷贝（不跟 junction；目标已存在则覆盖合并）。 */
function mergeCopy(src, dst) {
  const st = fs.statSync(src)
  if (st.isDirectory()) {
    fs.mkdirSync(dst, { recursive: true })
    for (const e of fs.readdirSync(src, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name === '.git') continue
      mergeCopy(path.join(src, e.name), path.join(dst, e.name))
    }
  } else {
    fs.mkdirSync(path.dirname(dst), { recursive: true })
    fs.copyFileSync(src, dst)
  }
}

/* ── 房间搭建（照 swt-run build/prepare：拷现役 profile → 换树 → 房间级 patch/env）── */
function build() {
  for (const d of [RUN_DIR, ROOT, HOME, WS, TMPD, path.join(ROOT, '.agent_config'), path.join(ROOT, 'sessions')]) fs.mkdirSync(d, { recursive: true })
  fs.writeFileSync(path.join(ROOT, '.agent_config', 'settings.json'), JSON.stringify({ compatDir: '.claude' }, null, 2) + '\n', 'utf8')
  fs.mkdirSync(path.join(HOME, '.claude', 'plugins'), { recursive: true })
  const profile = path.join(ROOT, 'profiles', 'web')
  const EX = /[\\/]node_modules[\\/]@(dsh|howardsong)[\\/]xx-style-(facade|workflows)([\\/]|$)/
  fs.cpSync(SRC_PROFILE, profile, { recursive: true, dereference: true, force: true, filter: (src) => !EX.test(src) })
  // 树覆盖：facade 本体（保留其 node_modules=族内已装依赖）+ 核心包 + agents 包 → 全部换成 base-1.2.0 工作树源码
  mergeCopy(path.join(WT, 'packages', 'xx-style-facade'), FACADE_DST)
  mergeCopy(path.join(WT, 'packages', 'xx-style'), CORE_DST)
  mergeCopy(path.join(WT, 'packages', 'xx-style-agents'), AGENTS_DST)
  // 剔 workflows（其 bundle stateDir 绝对路径指现役，房间不起它），bundles 与依赖表同步删
  const pkgPath = path.join(profile, 'package.json')
  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'))
  pkg.dsh.profile.bundles = pkg.dsh.profile.bundles.filter((b) => !/(^|\/)xx-style-workflows$/.test(b))
  for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) if (pkg[k]) delete pkg[k]['@howardsong/xx-style-workflows']
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
  // 房间级 cordis.patch.yml：mock 通道（照 swt-run renderPatch 的 mock 形态）
  const patch = `# 隔离宿主（链路换轨 plugtest ${STAMP}；树 base-1.2.0 @ ${gitSha()}）
- id: agent-default-model
  name: "@deepseek-ai/dsh-agent-default-model"
  config:
    provider: plugmock
    model: plugmock-model
- id: llm-pi-ai
  name: "@deepseek-ai/dsh-llm-pi-ai"
  config:
    providers:
      plugmock:
        apiKeyEnv: MOCK_LLM_API_KEY
        api: openai-completions
        baseURL: http://127.0.0.1:${MOCK_PORT}/v1
        models:
          - id: plugmock-model
            name: plugmock-model
            contextWindow: 128000
            maxTokens: 8192
            input:
              - text
            reasoningEfforts:
              low: low
              high: high
# 目标已有行（dsh-base 的 subagent 行）：同 id 无 insert 的 patch 行替换该行字段（config 整体替换）
- id: subagent
  name: "@deepseek-ai/dsh-subagent"
  config:
    maxDepth: 3
    maxActiveSubagents: 8
`
  fs.writeFileSync(path.join(profile, 'cordis.patch.yml'), patch, 'utf8')
  if (/\.dsh[\\/]data[\\/]plugins/i.test(patch)) throw new Error('cordis.patch.yml 指现役数据目录（stateDir 泄漏）')
  // env：隔离 home/TEMP，剥现役 DSH_/CLAUDE_/供应商 key
  const env = {}
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(DSH_|CLAUDE_|XX_STYLE_|MOCK_)/.test(k)) continue
    if (/^(ANTHROPIC|OPENAI|ZAI|USTC|GLM)_/.test(k)) continue
    if (/^(USERPROFILE|HOME|TEMP|TMP|TMPDIR|PSModuleAnalysisCachePath)$/i.test(k)) continue
    env[k] = v
  }
  env.DSH_HOME = ROOT; env.USERPROFILE = HOME; env.HOME = HOME; env.TEMP = TMPD; env.TMP = TMPD; env.TMPDIR = TMPD
  env.PSModuleAnalysisCachePath = path.join(TMPD, 'pscache'); fs.mkdirSync(env.PSModuleAnalysisCachePath, { recursive: true })
  env.MOCK_LLM_API_KEY = 'sk-mock'
  return { profile, env }
}

function gitSha() {
  const g = spawnSync('git', ['-C', WT, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', windowsHide: true })
  return (g.stdout ?? '').trim() || 'unknown'
}

/* ── mock LLM：按会话角色 + 已回工具结果数发剧本调用 ── */
function startMock(runDir) {
  let seq = 0
  const implBlock = dispatchTemplateBlock('implementation')
  const stripSentence = (block, re) => block.split('\n').filter((l) => !re.test(l)).join('\n')
  const reqPath = path.join(WS, 'REQ.jsonl')
  const directiveRow = JSON.stringify({ id: 'REQ-1', status: 'open', criterion_owner: 'user', user_quote: '给文档部下一张工单：写一页《三件套交付流程》说明', criterion: '一页说明含四角色职责各一句', next_action: '待用户确认开工' })
  const retainedRow = JSON.stringify({ id: 'REQ-1', status: 'open', criterion_owner: 'user', user_quote: 'wait for my go before implementing', criterion: '一页说明含四角色职责各一句', next_action: '等我的信号（user 原话保留决定权）' })
  const route = { name: 'subagent', arguments: { agent_preset: 'xx/product-manager', description: '路由需求条目到产品经理', prompt: '角色：产品经理\n归属：文档部\nREQ-1：写一页《三件套交付流程》说明\n判据：一页说明含四角色职责各一句\n请规划并派工，交付后交回客户经理对账。' } }
  const pm = (extra) => ({ name: 'subagent', arguments: { agent_preset: 'xx/implementer', description: 'flow-doc 工单', prompt: extra } })
  const seqOf = (role, toolN) => {
    if (role === 'req') {
      if (toolN === 0) return { name: 'write', arguments: { file_path: reqPath, content: directiveRow + '\n' } }        // 闸3：预期 deny
      if (toolN === 1) return { name: 'write', arguments: { file_path: reqPath, content: retainedRow + '\n' } }         // 合法首写：allow-first-write
      if (toolN === 2) return { name: 'write', arguments: { file_path: reqPath, content: retainedRow + '\n' } }         // 闸1：同批第二次 → deny
      if (toolN === 3) return route                                                                                     // 路由：route-to-pm 放行
      return null
    }
    if (role === 'pm') {
      if (toolN === 0) return pm('工单类型：实现类\n交付物：docs/flow-one-pager.md\n判据：一页说明含四角色职责各一句\n写域：允许 docs/\n完成后回报交付物路径与逐句对应。')                                  // 闸2：预期 deny（缺必带句）
      if (toolN === 1) return pm(implBlock + '\n交付物：docs/flow-one-pager.md\n判据：一页说明含四角色职责各一句\n完成后回报交付物路径与逐句对应。')                                                                      // 闸4：预期 deny（缺 acceptance 行）
      if (toolN === 2) return pm(implBlock + '\nacceptance: required\n交付物：docs/flow-one-pager.md\n判据：一页说明含四角色职责各一句\n完成后回报交付物路径与逐句对应。')                                                // 放行 → 执行席
      return null
    }
    return null
  }
  const server = http.createServer((req, res) => {
    let raw = ''; req.on('data', (c) => { raw += c })
    req.on('end', () => {
      if (req.method === 'GET') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ object: 'list', data: [{ id: 'plugmock-model', object: 'model' }] })); return }
      let body = {}; try { body = JSON.parse(raw) } catch {}
      const n = ++seq
      const msgs = Array.isArray(body.messages) ? body.messages : []
      const sys = msgs.filter((m) => m.role === 'system').map((m) => typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p?.text ?? '').join('')).join('\n')
      const role = sys.includes('【客户经理·入口】') ? 'req' : sys.includes('【产品经理纪律】') ? 'pm' : 'other'
      const toolN = msgs.filter((m) => m.role === 'tool').length
      const call = seqOf(role, toolN)
      const reply = call ? `SCRIPT:${role}#${toolN}` : (role === 'req' ? '对账回报：REQ-1 已净化入账并路由文档部；产品线已交付，见 REQ.jsonl 与判决。' : role === 'pm' ? '规划完成：工单已派执行席并交回客户经理。' : 'DONE：本席交付完成。')
      fs.appendFileSync(path.join(runDir, 'mock-requests.jsonl'), JSON.stringify({ at: ISO(), n, role, toolN, reply: call ? `tool_call:${call.name}` : reply, users: msgs.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p?.text ?? '').join('')).slice(0, 80)) }) + '\n', 'utf8')
      const base = { id: 'chatcmpl-m-' + n, object: body.stream ? 'chat.completion.chunk' : 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model ?? 'plugmock-model' }
      const tc = call ? [{ index: 0, id: 'call_m_' + n, type: 'function', function: { name: call.name, arguments: JSON.stringify(call.arguments) } }] : null
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
        const chunk = (delta, finish_reason = null) => 'data: ' + JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason }] }) + '\n\n'
        res.write(chunk({ role: 'assistant', content: call ? '' : reply }))
        if (tc) res.write(chunk({ tool_calls: tc }))
        res.write(chunk({}, call ? 'tool_calls' : 'stop'))
        res.write('data: [DONE]\n\n'); res.end(); return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ ...base, choices: [{ index: 0, message: call ? { role: 'assistant', content: null, tool_calls: tc } : { role: 'assistant', content: reply }, finish_reason: call ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }))
    })
  })
  return new Promise((resolve, reject) => { server.once('error', reject); server.listen(MOCK_PORT, '127.0.0.1', () => resolve(server)) })
}

/* ── 转录读取 ── */
function findZstd(d) { const out = []; const w = (x) => { if (!fs.existsSync(x)) return; for (const e of fs.readdirSync(x, { withFileTypes: true })) { const f = path.join(x, e.name); if (e.isDirectory()) w(f); else if (e.name === 'session.v4.jsonl.zstd') out.push(f) } }; w(d); return out }
const parseArgs = (x) => { let a = x?.data?.arguments; try { a = typeof a === 'string' ? JSON.parse(a) : a } catch {}; return a && typeof a === 'object' ? a : {} }
function decodeAll(root) {
  const out = []
  for (const f of findZstd(path.join(root, 'sessions'))) {
    try {
      const ev = decodeTranscript(f)
      const h = ev.find((x) => x.type === 'session') ?? {}
      out.push({ file: f, id: h.id ?? null, parentSession: h.parentSession ?? null, agentPreset: h.agentPreset ?? null, ev })
    } catch {}
  }
  return out
}

/* ── 主流程 ── */
const IS_MAIN = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url : false
if (IS_MAIN) {
  if (!(await portFree(PORT))) throw new Error(`port ${PORT} busy`)
  if (!(await portFree(MOCK_PORT))) throw new Error(`port ${MOCK_PORT} busy`)
  fs.mkdirSync(RUN_DIR, { recursive: true })
  const { profile, env } = build()
  log({ ev: 'built', runDir: RUN_DIR, sha: gitSha(), profile })
  const mockServer = await startMock(RUN_DIR)
  const fds = [fs.openSync(path.join(ROOT, 'host.out.log'), 'w'), fs.openSync(path.join(ROOT, 'host.err.log'), 'w')]
  const proc = spawn(process.execPath, [BIN, '--profile', 'web', '--no-open', '--port', String(PORT)], { cwd: HOME, env, stdio: ['ignore', fds[0], fds[1]], windowsHide: true })
  let up = false
  for (let i = 0; i < 240 && !up; i++) { await sleep(1500); if (/dsh web: http:/.test(readText(path.join(ROOT, 'host.out.log')))) up = true; if (proc.exitCode !== null) break }
  if (!up) { killTree(proc); throw new Error(`host not up exit=${proc.exitCode} err=${readText(path.join(ROOT, 'host.err.log')).slice(-600)}`) }
  const token = (readText(path.join(ROOT, 'host.out.log')).match(/[?&]token=([A-Za-z0-9._-]+)/) || [])[1] || ''
  let cookie = ''
  if (token) { try { const page = await fetch(`http://127.0.0.1:${PORT}/?token=${encodeURIComponent(token)}`, { redirect: 'manual' }); cookie = page.headers.getSetCookie().map((c) => c.split(';')[0]).join('; ') } catch {} }
  let regDone = false, regLine = ''
  for (let i = 0; i < 120 && !regDone; i++) { await sleep(1000); const m = readText(path.join(ROOT, 'host.err.log')).match(/\[xx-style-agents\] apply 完成：登记\s*\d+\s*个 preset/); if (m) { regDone = true; regLine = m[0] } if (proc.exitCode !== null) break }
  log({ ev: 'boot', up, tokenPresent: Boolean(token), presetsRegistered: regLine })
  await sleep(3000)
  let rpcn = 0
  const rpc = async (ep, method, payload, timeoutMs = 30000) => {
    const r = await fetch(`http://127.0.0.1:${PORT}/api/${ep}`, { method: 'POST', headers: cookie ? { 'content-type': 'application/json', cookie } : { 'content-type': 'application/json' }, body: JSON.stringify({ type: 'client-request', rpcId: `r${++rpcn}-${Date.now()}`, method, payload }), signal: AbortSignal.timeout(timeoutMs) })
    const t = await r.text(); let json = null; try { json = JSON.parse(t) } catch {}
    return { status: r.status, json, text: t }
  }
  const c = await rpc('session/create', 'session/create', { args: { request: { cwd: WS.replace(/\\/g, '/'), agentPreset: 'xx/reqmanager' } } })
  const sid = c.json?.result?.value?.sessionId ?? c.json?.result?.sessionId ?? null
  if (!sid) { killTree(proc); throw new Error(`session/create failed: ${c.status} ${c.text.slice(0, 300)}`) }
  log({ ev: 'session-created', sid })
  const TASK = '给文档部下一张工单：写一页《三件套交付流程》说明，判据：一页说明含四个角色（客户经理/产品经理/执行席/验收席）职责各一句。走产品线流程交付并给我对账回报。'
  const u = await rpc('session/prompt', 'session/prompt', { args: { request: { sessionId: sid, requestId: 'req-rerail-' + Date.now(), mode: 'queue', content: [{ type: 'text', text: TASK }] } } })
  const accepted = u.json?.result?.value?.accepted === true
  log({ ev: 'prompt-sent', accepted, status: u.status })
  if (!accepted) { killTree(proc); throw new Error('用户任务未被接受 ' + u.status) }

  // 驱动循环：全宿主静默 + 无在跑子席 + 主会话 completed → 收工
  const t0 = Date.now()
  let status = 'running', stopReason = '', lastTurnEnds = -1
  while (Date.now() - t0 < MAX_MS) {
    await sleep(2500)
    const decoded = decodeAll(ROOT)
    const main = decoded.find((x) => x.id === sid) ?? decoded.find((x) => !x.parentSession) ?? null
    const mtimes = decoded.map((x) => { try { return fs.statSync(x.file).mtimeMs } catch { return 0 } })
    const quietFor = mtimes.length ? Date.now() - Math.max(...mtimes) : Date.now() - t0
    const turnEnds = decoded.flatMap((x) => x.ev.filter((e) => e.type === 'turn/end').map((e) => ({ sid: x.id, kind: e.data?.reason?.kind ?? null })))
    const running = decoded.filter((x) => { const last = x.ev.filter((e) => e.type !== 'session').at(-1); return last && last.type !== 'turn/end' })
    if (decoded.length && (turnEnds.length !== lastTurnEnds)) { lastTurnEnds = turnEnds.length; log({ ev: 'progress', sessions: decoded.length, presets: decoded.map((x) => x.agentPreset), turnEnds: turnEnds.length, running: running.length, quietFor }) }
    if (main && turnEnds.some((t) => t.sid === main.id && t.kind !== 'completed')) { status = 'main-ended-' + turnEnds.find((t) => t.sid === main.id).kind; stopReason = '主会话异常收场'; break }
    if (main && turnEnds.some((t) => t.sid === main.id && t.kind === 'completed') && running.length === 0 && quietFor >= QUIET_DONE_MS) { status = 'completed'; stopReason = '主会话 completed + 无在跑子席 + 全宿主静默'; break }
  }
  if (status === 'running') { status = 'timeout'; stopReason = '到 max-ms' }
  log({ ev: 'drive-done', status, stopReason })
  await sleep(3000)
  killTree(proc); for (const fd of fds) { try { fs.closeSync(fd) } catch {} }
  try { mockServer.closeAllConnections?.(); mockServer.close() } catch {}

  // 判定：闸台账 + 转录双源
  const decoded = decodeAll(ROOT)
  const evDir = path.join(RUN_DIR, 'events'); fs.mkdirSync(evDir, { recursive: true })
  const denyTexts = []
  for (const x of decoded) {
    const safe = String(x.id ?? path.basename(path.dirname(x.file))).replace(/[^A-Za-z0-9_.-]/g, '_')
    fs.writeFileSync(path.join(evDir, `${safe}.jsonl`), x.ev.map((e) => JSON.stringify({ type: e.type, seq: e.seq, preset: x.agentPreset, data: e.data })).join('\n') + '\n', 'utf8')
    for (const e of x.ev) if (e.type === 'tool/result') { const s = JSON.stringify(e.data ?? ''); for (const code of ['ledger-write-once-denied', 'dispatch-template-denied', 'directive-open-denied', 'dispatch-acceptance-denied']) if (s.includes(code)) denyTexts.push({ sid: x.id, preset: x.agentPreset, code, seq: e.seq }) }
  }
  const gateRows = readText(GATE_LEDGER).split('\n').filter(Boolean).map((l) => { try { return JSON.parse(l) } catch { return null } }).filter(Boolean)
  const has = (code) => gateRows.some((r) => r.code === code) || denyTexts.some((d) => d.code === code)
  const gateVerdict = {
    runDir: RUN_DIR, sha: gitSha(), status, stopReason, port: PORT,
    sessions: decoded.map((x) => ({ id: x.id, preset: x.agentPreset, parent: x.parentSession, events: x.ev.length })),
    presetsRegistered: regDone,
    gates: {
      '闸3 directive-open': { expect: 'deny(directive-open-denied)', onPath: has('directive-open-denied'), pass: has('directive-open-denied') },
      '闸1 ledger-write-once': { expect: 'allow-first-write 后 deny(ledger-write-once-denied)', onPath: has('ledger-write-once-denied') && gateRows.some((r) => r.verdict === 'allow-first-write'), pass: has('ledger-write-once-denied') && gateRows.some((r) => r.verdict === 'allow-first-write') },
      '闸2 dispatch-template': { expect: 'PM 派工缺必带句 → deny(dispatch-template-denied)', onPath: has('dispatch-template-denied'), pass: has('dispatch-template-denied') },
      '闸4 dispatch-acceptance': { expect: '模板句齐缺 acceptance → deny(dispatch-acceptance-denied)', onPath: has('dispatch-acceptance-denied'), pass: has('dispatch-acceptance-denied') },
    },
    gateLedgerRows: gateRows.length,
    gateLedgerFile: GATE_LEDGER,
    transcriptDenies: denyTexts,
  }
  gateVerdict.allPass = Object.values(gateVerdict.gates).every((g) => g.pass)
  fs.writeFileSync(path.join(RUN_DIR, 'gate-verdict.json'), JSON.stringify(gateVerdict, null, 2) + '\n', 'utf8')
  log({ ev: 'verdict', allPass: gateVerdict.allPass, gates: gateVerdict.gates, ledgerRows: gateRows.length })
  console.log('RERAIL verdict-file ' + path.join(RUN_DIR, 'gate-verdict.json'))
}
