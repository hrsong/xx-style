// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * 家目录解析（M3 permissions）：tests/home.test.mjs
 *   M3 不直读配置目录（由 M1 合并后的配置驱动）；两个不变量：
 *   ① `~/` 路径规则的 root 与 `~` 展开 = 操作系统用户 home（不随配置档走）；opts.home 注入口保留；
 *   ② 自动编辑危险目录含 DSH 自有配置档目录 .agent_config（与 兼容配置目录 同受保护）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'
import { compileEngine } from '../src/engine.mjs'
import { loadCompatConfig } from '@howardsong/xx-style-settings'
import { DANGEROUS_DIRECTORIES, autoEditTargetsProtectedPath } from '../src/rules.mjs'
import { resolveCompatDir, normalizeCompatDir } from '../src/home.mjs'

// 造一份空配置（显式兼容配置档 + 夹具根，避免读到开发机真实配置）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'xx-style-m3-home-'))
const cfg = loadCompatConfig(tmp, { compatDir: '.claude', compatConfigDir: path.join(tmp, 'none') })

test('invariant ① home 注入口保留：opts.home 覆盖 → engine.home = 它；不传 = 操作系统用户 home', () => {
  const e1 = compileEngine(cfg, { home: path.resolve('/injected-home') })
  assert.equal(e1.home, path.resolve('/injected-home'))
  const e2 = compileEngine(cfg)
  assert.equal(e2.home, path.resolve(os.homedir()))
})

test('invariant ② 危险目录：.agent_config 与 兼容配置目录 同受保护（自动编辑判定）', () => {
  assert.ok(DANGEROUS_DIRECTORIES.includes('.agent_config'))
  assert.ok(DANGEROUS_DIRECTORIES.includes('.claude'))
  assert.equal(autoEditTargetsProtectedPath('proj/.agent_config/settings.json'), true)
  assert.equal(autoEditTargetsProtectedPath('proj/.claude/settings.json'), true)
  assert.equal(autoEditTargetsProtectedPath('proj/src/.agent_config-like/x.ts'), false)
})

test('profile ① 档表解析（本包自带同一份 home.mjs）：显式 > env > 探测缺省', () => {
  assert.equal(resolveCompatDir({ compatDir: '.zcode', env: {}, home: path.join(tmp, 'nohome') }).compatDir, '.zcode')
  assert.equal(normalizeCompatDir('no-dot'), null)
  assert.equal(normalizeCompatDir('.cursor'), null, '不支持自定义目录名')
})

test('guard：src 下 os.homedir() 只出现在 home.mjs', () => {
  const src = path.resolve(new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'), '..', 'src')
  const offenders = []
  for (const f of fs.readdirSync(src)) {
    if (!/\.(mjs|js)$/.test(f) || f === 'home.mjs') continue
    const code = fs.readFileSync(path.join(src, f), 'utf8').split('\n').filter((l) => !/^\s*(\/\/|\*)/.test(l)).join('\n')
    if (/os\.homedir\(\)|homedir\(\)/.test(code)) offenders.push(f)
  }
  assert.deepEqual(offenders, [])
})
