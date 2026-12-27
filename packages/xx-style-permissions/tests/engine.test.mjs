// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/engine.test.mjs — 判定引擎单测（判定序逐层验证）
 *
 * 判定序（自顶向下）：1a deny → 1b ask 规则（交宿主）→ 1c-1g 内容级 → 2a bypass →
 * 2b 工具级 allow → 3 内容级 allow/passthrough → 4 模式默认；dontAsk 在末尾变换。
 * 审批面已摘除：引擎零 ask——原 ask 位一律交宿主（decision=null, allowedBy=host-approval）。
 * 运行：node --test --test-isolation=none tests/engine.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { compileEngine } from '../src/engine.mjs'

const WD = 'C:/work/proj'
const HOME_COMPAT = 'C:/home/t/.claude'

/** 假 M1 配置（shape 对齐 loadCompatConfig 产物；规则放 project 层，root=workdir） */
function cfg(perms = {}, extra = {}) {
  return {
    compatConfigDir: HOME_COMPAT,
    workdir: WD,
    paths: { managedSettings: 'C:/ProgramData/ClaudeCode/managed-settings.json' },
    perSource: {
      user: null,
      project: Object.keys(perms).length ? { permissions: perms } : null,
      local: null,
      policy: null,
    },
    settings: { permissions: perms },
    ...extra,
  }
}

function engineFor(perms, extra) {
  return compileEngine(cfg(perms, extra), { home: 'C:/home/t' })
}

const kind = (r) => r.decision?.kind ?? 'allow'

// ---------- 零 ask 不变量（保留 deny 规则面与派发窗口守卫）----------

test('零 ask 不变量：全分支零 ask——原 ask 位一律交宿主（decision=null，allowedBy=host-approval）', () => {
  const e = engineFor({ ask: ['WebSearch'], deny: ['Bash(curl:*)'], allow: ['Bash(echo:*)'] })
  const cases = [
    ['bypass', { name: 'web_search', arguments: { query: 'x' } }, 'bypassPermissions'], // 工具级 ask 规则
    ['host', { name: 'write', arguments: { file_path: `${WD}/a.js` } }, 'default'], // 写面无规则
    ['host', { name: 'read', arguments: { file_path: 'C:/home/t/.ssh/id_rsa' } }, 'default'], // 读面工作目录外
    ['host', { name: 'web_fetch', arguments: { url: 'https://x' } }, 'default'],
    ['host', { name: 'bash', arguments: { command: 'echo $(x)' } }, 'default'], // 不可靠 shell 结构（非 bypass）
    ['host', { name: 'bash', arguments: { command: `echo hi > C:/elsewhere/evil.txt` } }, 'default'], // 重定向出工作区
    ['host', { name: 'write', arguments: { file_path: 'C:/elsewhere/a.js' } }, 'acceptEdits'], // acceptEdits 工作目录外
    ['host', { name: 'some_unknown_tool', arguments: {} }, 'plan'], // plan 未知声明
  ]
  for (const [ , call, mode] of cases) {
    const r = e.judge(call, { mode, workdir: WD })
    assert.notEqual(kind(r), 'ask', `${mode}/${call.name} 不得产 ask`)
    assert.equal(r.decision, null, `${mode}/${call.name} 应交宿主（decision=null）`)
    assert.equal(r.trace.allowedBy, 'host-approval', `${mode}/${call.name} allowedBy`)
    assert.ok(r.trace.steps.some((s) => s.startsWith('host:')), `${mode}/${call.name} trace 含 host: 步`)
  }
  // 对照：deny 与 allow 两种决策仍照常产出
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'curl x' } }, { mode: 'default', workdir: WD })), 'deny')
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'echo hi' } }, { mode: 'default', workdir: WD })), 'allow')
})

// ---------- 1a/1b/2b：工具级规则 ----------

test('1a: 工具级 deny 命中 → deny', () => {
  const e = engineFor({ deny: ['WebFetch'] })
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'https://x' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /WebFetch/)
  assert.match(r.decision.reason, /WebFetch @projectSettings/) // 审计溯源
})

test('1b: 工具级 ask 规则命中 → 交宿主（不产 ask；allowedBy=host-approval；bypass 下亦然）', () => {
  const e = engineFor({ ask: ['WebSearch'] })
  const r = e.judge({ name: 'web_search', arguments: { query: 'x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval')
  assert.ok(r.trace.steps.some((s) => s.startsWith('host:') && /ask 规则/.test(s)))
})

// ── session 层（perSource.session → sourceMap 首位；审批面摘除后本包不再往该层写规则，读取面保留）──

test('session 层 allow 命中 → allow（对照：无 session 层同调用交宿主）', () => {
  const c0 = cfg({}, {})
  const e0 = compileEngine(c0, { home: 'C:/home/t' })
  const r0 = e0.judge({ name: 'pwsh', arguments: { command: 'npm run build' } }, { mode: 'default', workdir: WD })
  assert.equal(r0.decision, null) // 对照：无任何规则 → 交宿主
  assert.equal(r0.trace.allowedBy, 'host-approval')
  const c = cfg({}, {})
  c.perSource.session = { permissions: { allow: ['Bash(npm:*)'] } }
  const e = compileEngine(c, { home: 'C:/home/t' })
  const r = e.judge({ name: 'pwsh', arguments: { command: 'npm run build' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('session 层 deny 命中 → deny（session deny 压过 local allow——deny 先于 allow 的行为序 + session 层在编）', () => {
  const c = cfg({}, {})
  c.perSource.session = { permissions: { deny: ['Bash(npm:*)'] } }
  c.perSource.local = { permissions: { allow: ['Bash(npm:*)'] } }
  const e = compileEngine(c, { home: 'C:/home/t' })
  const r = e.judge({ name: 'pwsh', arguments: { command: 'npm run build' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /@session/) // 审计溯源指向 session 层
})

test('1d<2b: 内容级 deny 在工具级 allow 之前（兼容配置真实序非简单 deny>allow）', () => {
  // allow: ['Bash']（工具级）+ deny: ['Bash(rm:*)']（内容级）→ rm 命令 deny（内容级 deny 先于工具级 allow）
  const e = engineFor({ allow: ['Bash'], deny: ['Bash(rm:*)'] })
  const rm = e.judge({ name: 'bash', arguments: { command: 'rm -rf tmp' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(rm), 'deny')
  const ls = e.judge({ name: 'bash', arguments: { command: 'ls -la' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(ls), 'allow') // 工具级 allow 兜住其余命令
})

test('1b: 工具级 ask 规则短路内容级 allow（ask 规则不得被 allow 越过——交宿主而非放行）', () => {
  const e = engineFor({ ask: ['Bash'], allow: ['Bash(git status)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'git status' } }, { mode: 'default', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval') // 不是 rule:Bash(git status)
})

// ---------- Bash 内容级 ----------

test('bash: prefix allow 词边界（npm run test:* 源码语义，与文档直觉差异如实）', () => {
  const e = engineFor({ allow: ['Bash(npm run test:*)'] })
  // 语义：prefix='npm run test'（`:*` 剥除），
  // 词边界=全等或后跟空格——`npm run test unit` 命中；`npm run test:unit`（冒号接续）
  // 不命中（非空格接续）。与「冒号脚本名直觉」的差异如实按该规则实现。
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'npm run test unit' } }, { mode: 'default', workdir: WD })), 'allow')
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'npm run test' } }, { mode: 'default', workdir: WD })), 'allow')
  const miss = e.judge({ name: 'bash', arguments: { command: 'npm run test:unit' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(miss), 'allow') // default 无命中 → 交宿主
  assert.equal(miss.trace.allowedBy, 'host-approval')
})

test('bash: exact 全串 deny 优先于 prefix allow', () => {
  const e = engineFor({ allow: ['Bash(npm install:*)'], deny: ['Bash(npm install evil)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'npm install evil' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('bash: compound deny 穿透（子命令拆分+deny 不受 compound 阻断）', () => {
  const e = engineFor({ deny: ['Bash(rm:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'cd /tmp && rm -rf x' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('bash: compound allow 阻断（wildcard/前缀不 match compound 全串）', () => {
  const e = engineFor({ allow: ['Bash(cd *)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'cd /x && evil' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow') // allow 不命中 → 交宿主
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('bash: 通配尾星形态（git * 匹配裸 git）', () => {
  const e = engineFor({ allow: ['Bash(git *)'] })
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'git add -A' } }, { mode: 'default', workdir: WD })), 'allow')
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'git' } }, { mode: 'default', workdir: WD })), 'allow')
  assert.equal(kind(e.judge({ name: 'bash', arguments: { command: 'git-push' } }, { mode: 'default', workdir: WD })), 'allow')
})

test('bash: deny 剥层防绕过（env 前缀+wrapper 交错）', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'nohup FOO=bar timeout 5 curl blocked.example' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

// ---------- 修正（甲）：拆分逃逸攻击面（每形态一条） ----------

test('换行拆分——deny 穿透第二行命令', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo hi\ncurl blocked.example' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('修正（甲）: \\r\\n 换行拆分 deny 穿透', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo hi\r\ncurl blocked.example' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('修正（甲）: 双换行（空行分隔）deny 穿透', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo hi\n\ncurl blocked.example' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('单 & 拆分——deny 穿透后台段', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo hi & curl blocked.example' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('$() 命令替换——bypass 下 deny', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: 'echo $(curl blocked.example)' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /analyz|unreliable|unsafe/i)
})

test('修正（甲）: $() 命令替换——default 下交宿主（非 bypass 不 deny）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: 'echo $(curl blocked.example)' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('修正（甲）: 反引号替换——bypass 下 deny', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: 'echo `curl blocked.example`' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('修正（甲）: 子 shell——bypass 下 deny（B9）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: '(curl blocked.example)' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('修正（甲）: 花括号分组——bypass 下 deny（B10）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: '{ curl blocked.example; }' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('修正（甲）: 单引号内 $() 是字面量——不触发不可靠分支（bypass 无规则 → allow）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'bash', arguments: { command: "echo '$(literal safe)'" } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('修正（甲）: 不可靠+deny 规则整串命中仍 deny（exact 先行序保持）', () => {
  const e = engineFor({ deny: ['Bash(echo $(curl blocked.example))'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo $(curl blocked.example)' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

// ---------- generic 带内容规则 fail-closed ----------

test('修正（乙）: WebFetch(domain:blocked.example) deny——bypass 下仍 deny（精确命中）', () => {
  const e = engineFor({ deny: ['WebFetch(domain:blocked.example)'] })
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'https://blocked.example/x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /blocked\.example/, 'reason 点名被拒域名')
  assert.match(r.decision.reason, /deny|denied|blocked|not allowed/i, 'reason 说明拒绝语义')
  assert.match(r.decision.reason, /\[rule: WebFetch\(domain:blocked\.example\)/) // 规则溯源
})

test('修正（乙+）: WebFetch 精确 hostname 比对——子域不继承（精确等值）', () => {
  const e = engineFor({ deny: ['WebFetch(domain:blocked.example)'] })
  // sub.blocked.example 的 hostname='sub.blocked.example' ≠ 'domain:blocked.example' → 不命中 deny（精确等值）
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'https://sub.blocked.example/x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow')
  // 端口不参与（只取 hostname）；路径不参与
  const r2 = e.judge({ name: 'web_fetch', arguments: { url: 'https://blocked.example:8443/deep/path?q=1' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r2), 'deny')
})

test('修正（乙+）: WebFetch allow 规则精确命中 → 放行（default 下免问）', () => {
  const e = engineFor({ allow: ['WebFetch(domain:docs.internal)'] })
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'https://docs.internal/guide' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('修正（乙+）: URL 解析失败 → 不命中 domain: 规则（解析失败不命中）', () => {
  const e = engineFor({ deny: ['WebFetch(domain:blocked.example)'] })
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'not-a-url' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow') // 解析失败不命中；残余 fail-closed 只拦非 domain: 形态规则
})

test('修正（乙+）: 非 domain: 形态带内容 deny 规则 → 残余 fail-closed deny', () => {
  const e = engineFor({ deny: ['WebFetch(input:custom-thing)'] })
  const r = e.judge({ name: 'web_fetch', arguments: { url: 'https://ok.com' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /fail-closed/)
})

test('修正（乙）: generic 无带内容规则——不拦（WebSearch bypass allow；WebFetch 无规则 bypass allow）', () => {
  const e = engineFor({ deny: ['WebFetch(domain:blocked.example)'] })
  const ws = e.judge({ name: 'web_search', arguments: { query: 'x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(ws), 'allow') // WebSearch 无规则 → 2a bypass 正常放行
  const wf = engineFor({}).judge({ name: 'web_fetch', arguments: { url: 'https://ok.com' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(wf), 'allow') // WebFetch 无任何规则 → 不触发 fail-closed
})

// ---------- 路径族 ----------

test('path: Edit deny 规则（root=workdir 的 /src/**）', () => {
  const e = engineFor({ deny: ['Edit(/src/**)'] })
  const r = e.judge({ name: 'edit', arguments: { file_path: `${WD}/src/a.js` } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
  const out = e.judge({ name: 'edit', arguments: { file_path: `${WD}/lib/a.js` } }, { mode: 'default', workdir: WD })
  assert.equal(kind(out), 'allow') // default 写面无规则 → 交宿主
  assert.equal(out.trace.allowedBy, 'host-approval')
})

test('path: Edit allow 裸相对形态（./src/** 剥 ./）', () => {
  const e = engineFor({ allow: ['Edit(./src/**)'] })
  const r = e.judge({ name: 'edit', arguments: { file_path: `${WD}/src/a.js` } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('path: Read deny ~/ 形态（root=homedir）', () => {
  const e = engineFor({ deny: ['Read(~/.ssh/**)'] })
  const r = e.judge({ name: 'read', arguments: { file_path: 'C:/home/t/.ssh/id_rsa' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('path: 读面工作目录内 allow（mode default）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'read', arguments: { file_path: `${WD}/src/a.js` } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('path: 读面工作目录外无规则 → 交宿主', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'read', arguments: { file_path: 'C:/home/t/.ssh/id_rsa' } }, { mode: 'default', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('path: read deny 先于工作目录 allow（SECURITY）', () => {
  const e = engineFor({ deny: ['Read(./secrets/**)'] })
  const r = e.judge({ name: 'read', arguments: { file_path: `${WD}/secrets/key.pem` } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('path: Write 走 Edit 面（写文件工具统一）', () => {
  const e = engineFor({ deny: ['Edit(/dist/**)'] })
  const r = e.judge({ name: 'write', arguments: { file_path: `${WD}/dist/out.js` } }, { mode: 'acceptEdits', workdir: WD })
  assert.equal(kind(r), 'deny')
})

// ---------- 模式默认面 ----------

test('mode default: 写面无规则 → 交宿主（原 ask 位）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { mode: 'default', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('mode acceptEdits: 工作目录内写 allow', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { mode: 'acceptEdits', workdir: WD })
  assert.equal(kind(r), 'allow')
  assert.equal(r.trace.allowedBy, 'mode:acceptEdits')
})

test('mode acceptEdits: 工作目录外写 → 交宿主', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: 'C:/elsewhere/a.js' } }, { mode: 'acceptEdits', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('mode acceptEdits: 危险路径交宿主（不被 acceptEdits 的工作目录内放行越过）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: `${WD}/.git/hooks/pre-commit` } }, { mode: 'acceptEdits', workdir: WD })
  assert.equal(r.decision, null)
  assert.equal(r.trace.allowedBy, 'host-approval')
})

test('readonly: todo_write 只读词表放行（plan 下无条件 allow）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'todo_write', arguments: { todos: [] } }, { mode: 'plan', workdir: WD })
  assert.equal(kind(r), 'allow') // 只读词表（含 todo_write）→ 4 步 readonly-allow
})

// ---------- 复评审尾 ----------

// bypass 模式下宿主不审批，包装词底线闸为 deny（守住 deny 规则显式命令名）。
test('收尾①: 包装词 bypass 底线闸——env curl + bypass → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'env curl blocked.example' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /bypass guard/)
})

test('收尾①: 包装词 sudo curl + bypass → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'sudo curl x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('收尾①: 首词白名单豁免——echo curl（curl 为打印文本）bypass → 不触发', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo curl' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow') // 首词 echo 在白名单 → guard 不触发 → 2a bypass 正常放行
})

test('收尾①: 精确名单方向——deny npm:* 不拦 env ls（ls 不在任何 deny 规则内）', () => {
  const e = engineFor({ deny: ['Bash(npm:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'env ls /tmp' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow') // ls 非 deny 规则显式命令名 → guard 不触发（误拒面最小证据）
})

test('收尾③: 含命令替换即便有精确 allow 规则也不放行（bypass deny）', () => {
  const e = engineFor({ allow: ['Bash(echo:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo $(safe_cmd)' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /analyz|unreliable|unsafe/i)
})

test('收尾②: win32 路径大小写不敏感——SECRETS 命中 secrets deny', () => {
  const e = engineFor({ deny: ['Edit(./secrets/**)'] })
  const r = e.judge({ name: 'edit', arguments: { file_path: `${WD}/SECRETS/key.pem` } }, { mode: 'default', workdir: WD })
  if ('win32' === process.platform) {
    assert.equal(kind(r), 'deny') // win32 折叠：SECRETS → secrets 命中
    assert.match(r.decision.reason, /secrets\/\*\*/)
  } else {
    // 非 win32 平台大小写敏感——不命中 deny，default 交宿主
    assert.equal(r.decision, null)
  }
})

// ---------- 甲乙两修（bypass 残留两类） ----------

test('裁甲: 多行关闸——echo⏎env curl x 逐子命令判 → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo\nenv curl blocked.example' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /bypass guard/)
})

test('裁甲: 分号分隔——echo hi; sudo curl x → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo hi; sudo curl x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('裁甲对照: echo curl; echo hi——curl 非独立命令 → 不触发（bypass allow）', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'echo curl; echo hi' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('裁乙: 引号命令词——"curl" blocked.example + bypass → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: '"curl" blocked.example' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('裁乙: 单引号——\'curl\' x + bypass → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: "'curl' x" } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('裁乙归一: 前导反斜杠——\\curl x + bypass → deny', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: '\\curl x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('裁乙归一: .exe 后缀——curl.exe x（win32 → deny；POSIX → 不剥不触发）', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'curl.exe x' } }, { mode: 'bypassPermissions', workdir: WD })
  if ('win32' === process.platform) {
    assert.equal(kind(r), 'deny')
  } else {
    assert.equal(kind(r), 'allow') // POSIX 平台 .exe 非惯例后缀不剥（README 边界）
  }
})

test('裁乙归一: 大写 CURL x——win32 小写比 → deny；POSIX → 不触发', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'CURL x' } }, { mode: 'bypassPermissions', workdir: WD })
  if ('win32' === process.platform) {
    assert.equal(kind(r), 'deny')
  } else {
    assert.equal(kind(r), 'allow') // POSIX 大小写敏感
  }
})

test('边界: bash -c "curl x" 字符串内层不承载——bypass 不触发（内层字符串不承载，评审认可）', () => {
  const e = engineFor({ deny: ['Bash(curl:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'bash -c "curl x"' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('mode bypassPermissions: 无规则 → allow', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: 'C:/anywhere/a.js' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('mode bypassPermissions: deny 规则仍 deny（bypass-immune）', () => {
  const e = engineFor({ deny: ['Bash(rm:*)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'rm x' } }, { mode: 'bypassPermissions', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('mode dontAsk: 无规则 → deny（末尾变换）', () => {
  const e = engineFor({})
  const r = e.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { mode: 'dontAsk', workdir: WD })
  assert.equal(kind(r), 'deny')
  assert.match(r.decision.reason, /dontAsk/)
})

test('mode dontAsk: pre-approved（allow 规则）→ allow', () => {
  const e = engineFor({ allow: ['Bash(git status)'] })
  const r = e.judge({ name: 'bash', arguments: { command: 'git status' } }, { mode: 'dontAsk', workdir: WD })
  assert.equal(kind(r), 'allow') // allow 规则面即 pre-approved——dontAsk 下放行
})

test('mode plan: 写面 deny / shell deny / 读面走正常判定', () => {
  const e = engineFor({})
  const w = e.judge({ name: 'write', arguments: { file_path: `${WD}/a.js` } }, { mode: 'plan', workdir: WD })
  assert.equal(kind(w), 'deny')
  const b = e.judge({ name: 'bash', arguments: { command: 'echo hi' } }, { mode: 'plan', workdir: WD })
  assert.equal(kind(b), 'deny')
  const rd = e.judge({ name: 'read', arguments: { file_path: `${WD}/a.js` } }, { mode: 'plan', workdir: WD })
  assert.equal(kind(rd), 'allow') // 读面工作目录内不受 plan 拦
})

test('sideEffectOf: M6 声明消费（readOnly=true 的自定义工具 plan 下 allow）', () => {
  const e = compileEngine(cfg({}), { sideEffectOf: (n) => (n === 'custom_reader' ? { readOnly: true, sideEffectScope: 'none' } : undefined) })
  const r = e.judge({ name: 'custom_reader', arguments: {} }, { mode: 'plan', workdir: WD })
  assert.equal(kind(r), 'allow')
})

// ---------- MCP / Agent / legacy ----------

test('mcp: 服务器级 deny 命中全部工具（ruleNamesCalledTool）', () => {
  const e = engineFor({ deny: ['mcp__secret-srv'] })
  const r = e.judge({ name: 'mcp__secret-srv__read_file', arguments: {} }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('mcp: 精确工具 allow', () => {
  const e = engineFor({ allow: ['mcp__docs__search'] })
  const r = e.judge({ name: 'mcp__docs__search', arguments: {} }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'allow')
})

test('agent: Agent(Probe) deny', () => {
  const e = engineFor({ deny: ['Agent(Probe)'] })
  const r = e.judge({ name: 'subagent', arguments: { type: 'Probe' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

test('legacy: Task 规则归一 Agent 命中 subagent', () => {
  const e = engineFor({ deny: ['Task(heavy)'] })
  const r = e.judge({ name: 'subagent', arguments: { type: 'heavy' } }, { mode: 'default', workdir: WD })
  assert.equal(kind(r), 'deny')
})

// ---------- 规则编译卫生 ----------

test('compile: prompt: 规则如实拒载记 notes（bashClassifier ANT-ONLY stub）', () => {
  const e = engineFor({ deny: ['Bash(prompt: curl evil)'] })
  assert.ok(e.notes.some(n => n.startsWith('prompt-rule-unsupported')))
})

test('compile: 四层规则合并（perSource 全层生效）', () => {
  const c = cfg({})
  c.perSource = {
    user: { permissions: { deny: ['WebFetch'] } },
    project: { permissions: { deny: ['WebSearch'] } },
    local: { permissions: { allow: ['Read(/docs/**)'] } },
    policy: { permissions: { ask: ['Bash'] } },
  }
  const e = compileEngine(c)
  assert.equal(kind(e.judge({ name: 'web_fetch', arguments: {} }, { mode: 'default', workdir: WD })), 'deny')
  assert.equal(kind(e.judge({ name: 'web_search', arguments: {} }, { mode: 'default', workdir: WD })), 'deny')
  const ls = e.judge({ name: 'bash', arguments: { command: 'ls' } }, { mode: 'default', workdir: WD })
  assert.equal(ls.decision, null) // policy 层工具级 ask 规则命中 → 交宿主
  assert.equal(ls.trace.allowedBy, 'host-approval')
})
