// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * doc-guard-equivalence.test.mjs — 锁「本包 permanentDocList()」与开发仓脚本
 * xx-versions/scripts/doc-check-fast.mjs 的 permanentDocList().docs 同口径（同一 root 下路径序列相等）。
 * 开发仓脚本不在场（包独立发布时）→ skip（不是失败）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { permanentDocList } from '../src/doc-guard.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const devRoot = path.resolve(here, '..', '..', '..', '..')           // repo root
const script = path.join(devRoot, 'xx-versions', 'scripts', 'doc-check-fast.mjs')
const present = fs.existsSync(script)

test('permanentDocList 与 doc-check-fast.permanentDocList().docs 等价（开发仓根）', { skip: !present && '开发仓脚本不在场' }, async () => {
  const mod = await import('file://' + script.replace(/\\/g, '/'))
  const ref = mod.permanentDocList(devRoot).docs.map((p) => p.replace(/\\/g, '/'))
  const mine = permanentDocList(devRoot).map((p) => p.replace(/\\/g, '/'))
  assert.deepEqual(mine, ref)
})

test('permanentDocList 与 doc-check-fast 兜底清单等价（doc-tree.json permanent 声明路径）', { skip: !present && '开发仓脚本不在场' }, async () => {
  const mod = await import('file://' + script.replace(/\\/g, '/'))
  const tmp = fs.mkdtempSync(path.join(here, '..', '.eq-'))
  try {
    fs.mkdirSync(path.join(tmp, '.claude'))
    fs.writeFileSync(path.join(tmp, '.claude', 'doc-tree.json'), JSON.stringify({ permanent: ['A.md', { path: 'docs/B.md' }] }))
    assert.deepEqual(permanentDocList(tmp), mod.permanentDocList(tmp).docs)
    // 无声明、无 DOC_BOOK → 两边都走兜底；本包兜底须是脚本兜底的子集（通用路标）
    const none = fs.mkdtempSync(path.join(tmp, 'n'))
    const ref = new Set(mod.permanentDocList(none).docs)
    for (const p of permanentDocList(none)) assert.ok(ref.has(p), `本包兜底多出脚本没有的路径：${p}`)
  } finally { fs.rmSync(tmp, { recursive: true, force: true }) }
})
