// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import {
  GENERATION_MARKER,
  LEGACY_GENERATION_MARKER,
  GENERATION_MARKERS,
  MAX_LINES,
  TRUNCATION_MARKER,
  LEGACY_TRUNCATION_MARKER,
  TRUNCATION_MARKERS,
  isTruncated,
  isGeneratedByUs,
  resolveMemoryPath,
  analyzeRepo,
  runInit,
  upgradeLegacyMarker,
} from '../src/init.mjs'
import { tmpDir, write } from './_helpers.mjs'

test('init：生成标记识别（新标记）', () => {
  assert.equal(isGeneratedByUs(`${GENERATION_MARKER}\n# x`), true)
  assert.equal(isGeneratedByUs('# 人工写的'), false)
  assert.equal(isGeneratedByUs(null), false)
  assert.equal(MAX_LINES, 200)
  assert.match(TRUNCATION_MARKER, /truncated at 200 lines/)
})

test('init 标记迁移：旧截断标记文件被认出（双认）；新截断标记照旧认出', () => {
  const old = `# 旧\n内容\n${LEGACY_TRUNCATION_MARKER}\n`
  assert.equal(isTruncated(old), true)
  assert.equal(isTruncated(`# 新\n${TRUNCATION_MARKER}\n`), true)
  assert.equal(isTruncated('# 没截断\n'), false)
  assert.equal(isTruncated(null), false)
  assert.ok(TRUNCATION_MARKERS.includes(LEGACY_TRUNCATION_MARKER))
})

test('init 标记迁移：旧标记文件被认出 + 重跑就地换新（幂等）；新标记文件被认出', () => {
  assert.notEqual(GENERATION_MARKER, LEGACY_GENERATION_MARKER)
  assert.ok(GENERATION_MARKERS.includes(LEGACY_GENERATION_MARKER) && GENERATION_MARKERS.includes(GENERATION_MARKER))
  assert.match(GENERATION_MARKER, /^<!-- dsh-xx-init:project-memory v1 -->$/)
  // ① 旧标记：识别端双认 → 当作本插件生成，不回落
  assert.equal(isGeneratedByUs(`${LEGACY_GENERATION_MARKER}\n# x`), true)
  const d = tmpDir()
  const f = path.join(d, 'AGENTS.md')
  write(f, `${LEGACY_GENERATION_MARKER}\n# 旧\n`)
  const r = resolveMemoryPath(d)
  assert.equal(r.fallbackUsed, false)
  assert.equal(path.basename(r.resolved), 'AGENTS.md')
  // ② 就地换新：只换标记，正文不动；第二次调用无事可做（幂等，不写盘）
  assert.equal(upgradeLegacyMarker(f), true)
  assert.equal(fs.readFileSync(f, 'utf8'), `${GENERATION_MARKER}\n# 旧\n`)
  const mtime = fs.statSync(f).mtimeMs
  assert.equal(upgradeLegacyMarker(f), false)
  assert.equal(fs.statSync(f).mtimeMs, mtime)
  // ③ 重跑 init：旧标记文件被整份重写为新标记，migrated=true；已是新标记时 migrated=false
  write(f, `${LEGACY_GENERATION_MARKER}\n# 旧\n`)
  const a = runInit(d)
  assert.equal(a.migrated, true)
  assert.equal(path.basename(a.writtenPath), 'AGENTS.md')
  assert.ok(fs.readFileSync(a.writtenPath, 'utf8').startsWith(GENERATION_MARKER))
  assert.ok(!fs.readFileSync(a.writtenPath, 'utf8').includes(LEGACY_GENERATION_MARKER))
  const b = runInit(d)
  assert.equal(b.migrated, false)
  // ④ 新标记文件被认出
  assert.equal(isGeneratedByUs(fs.readFileSync(a.writtenPath, 'utf8')), true)
  // ⑤ 人工文件不被动
  write(path.join(d, 'hand.md'), '# 人工\n')
  assert.equal(upgradeLegacyMarker(path.join(d, 'hand.md')), false)
  assert.equal(fs.readFileSync(path.join(d, 'hand.md'), 'utf8'), '# 人工\n')
})

test('init 标记迁移：回落文件名读旧写新——新名不在而旧名回落文件在时读旧名', () => {
  const d = tmpDir()
  write(path.join(d, 'AGENTS.md'), '# 人工记忆\n')
  write(path.join(d, 'cc-init-memory.md'), `${GENERATION_MARKER}\n# 旧名回落\n`)
  const r = resolveMemoryPath(d)
  assert.equal(r.fallbackUsed, true)
  assert.equal(path.basename(r.resolved), 'cc-init-memory.md')
  // 新名文件在场时以新名为准
  write(path.join(d, 'xx-init-memory.md'), `${GENERATION_MARKER}\n# 新名回落\n`)
  assert.equal(path.basename(resolveMemoryPath(d).resolved), 'xx-init-memory.md')
})

test('init：已存在的非生成 AGENTS.md → 回落 xx-init-memory.md', () => {
  const d = tmpDir()
  write(path.join(d, 'AGENTS.md'), '# 人工记忆\n')
  const r = resolveMemoryPath(d)
  assert.equal(r.fallbackUsed, true)
  assert.equal(path.basename(r.resolved), 'xx-init-memory.md')
})

test('init：本插件生成的 AGENTS.md → 直接用；force 也直取首选', () => {
  const d = tmpDir()
  write(path.join(d, 'AGENTS.md'), `${GENERATION_MARKER}\n# 生成\n`)
  const r = resolveMemoryPath(d)
  assert.equal(r.fallbackUsed, false)
  assert.equal(path.basename(r.resolved), 'AGENTS.md')
  write(path.join(d, 'AGENTS.md'), '# 人工\n')
  assert.equal(path.basename(resolveMemoryPath(d, 'AGENTS.md', 'xx-init-memory.md', true).resolved), 'AGENTS.md')
})

test('init：analyzeRepo 扫描 package.json/README 并守 ≤200 行', () => {
  const d = tmpDir()
  write(path.join(d, 'package.json'), JSON.stringify({ name: 'demo-pkg', version: '1.2.3', type: 'module', scripts: { test: 'node --test' } }))
  write(path.join(d, 'README.md'), '# Demo\n一句话描述。\n')
  const { content, facts } = analyzeRepo(d)
  assert.ok(content.startsWith(GENERATION_MARKER))
  assert.match(content, /## 构建命令/)
  assert.match(content, /demo-pkg@1\.2\.3/)
  assert.match(content, /node --test/)
  assert.equal(facts.pkg, true)
  assert.ok(content.split('\n').length <= MAX_LINES)
})

test('init：runInit 落盘并回报行数', () => {
  const d = tmpDir()
  const out = path.join(d, 'out', 'MEM.md')
  const r = runInit(d, { out })
  assert.equal(r.writtenPath, path.resolve(out))
  assert.ok(r.lines > 0)
  const text = fs.readFileSync(out, 'utf8')
  assert.ok(text.startsWith(GENERATION_MARKER))
})
