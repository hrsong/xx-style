// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  buildSubagentSystem,
  gatherSubagentEnv,
  DEFAULT_ROLE_PROMPT,
  SUBAGENT_NOTES,
  makeSubagentCleanupRegistry,
} from '../src/subagent-system.mjs'
import { ledgerRows, tmpDir, write } from './_helpers.mjs'

test('subagent-system：默认装修顺序＝席位 prompt → Notes → 环境块', async () => {
  const out = await buildSubagentSystem({ cwd: tmpDir() })
  assert.ok(out.startsWith(DEFAULT_ROLE_PROMPT))
  assert.ok(out.includes(SUBAGENT_NOTES))
  const envAt = out.search(/#+ [^\n]*[Ee]nvironment/)
  assert.ok(envAt >= 0, '环境块标题在场')
  assert.ok(out.indexOf(SUBAGENT_NOTES) < envAt, 'Notes 段先于环境块')
  assert.match(out, /Working directory: /)
})

test('subagent-system：自定义席位 prompt 与 cwd 被采纳', async () => {
  const d = tmpDir()
  const out = await buildSubagentSystem({ seatPrompt: '你是专席。', cwd: d })
  assert.ok(out.startsWith('你是专席。'))
  assert.match(out, /working director(y|ies)[^\n]*/i)
  assert.ok(out.includes(path.resolve(d)), '环境块含解析后的工作目录')
})

test('subagent-system：合法 env 普通对象整体采纳（不重探）', async () => {
  const env = { cwd: 'C:/fake', isGit: false, branch: null, platform: 'plat-x', osVersion: 'os-y', date: '2030-01-01' }
  const out = await buildSubagentSystem({ env })
  assert.ok(out.includes('C:/fake'))
  assert.match(out, /working director(y|ies)[^\n]*C:\/fake/i)
  assert.match(out, /platform[^\n]*plat-x/i)
  assert.match(out, /os[ _-]?version[^\n]*os-y/i)
})

test('subagent-system：非普通对象 env 被拒并回落真实环境', async () => {
  const out = await buildSubagentSystem({ env: ['not', 'plain'] })
  assert.match(out, /platform/i)
  assert.ok(out.includes(process.platform), '环境块含当前平台值')
})

test('subagent-system：gatherSubagentEnv 读 .git/HEAD 得分支', async () => {
  const d = tmpDir()
  write(path.join(d, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  const env = await gatherSubagentEnv({ cwd: d })
  assert.equal(env.isGit, true)
  assert.equal(env.branch, 'main')
  assert.equal(env.cwd, path.resolve(d))
})

test('subagent-system：收尾清场注册表——注册/回收/幂等/落账', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'evidence', 'cleanup.jsonl')
  const reg = makeSubagentCleanupRegistry({ ledgerFile: ledger })
  let cleaned = 0
  reg.register('s1', { disposers: [() => { cleaned += 1 }], todoKeys: [] })
  const first = reg.run('s1')
  assert.equal(first.ran, true)
  assert.equal(first.disposers, 1)
  assert.equal(cleaned, 1)
  assert.equal(first.ledgerWritten, true)
  assert.equal(reg.run('s1').ran, false, '二次 run 必须 no-op')
  const rows = ledgerRows(ledger)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].type, 'subagent-cleanup')
  assert.equal(rows[0].sessionId, 's1')
})

test('subagent-system：非法 sessionId 被拒且不落账', () => {
  const d = tmpDir()
  const ledger = path.join(d, 'cleanup.jsonl')
  const reg = makeSubagentCleanupRegistry({ ledgerFile: ledger })
  const r = reg.register(123)
  assert.equal(r.error, 'invalid-session-id')
  assert.equal(reg.run(42).ran, false)
  assert.equal(fs.existsSync(ledger), false)
})
