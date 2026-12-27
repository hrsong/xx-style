// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { buildArtifactManifest } from '../src/artifacts.mjs'
import { tmpDir, write } from './_helpers.mjs'

test('artifacts：清单覆盖 src/lib/bin/manifest 且按相对路径排序', () => {
  const d = tmpDir()
  write(path.join(d, 'src', 'a.mjs'), 'export const a = 1\n')
  write(path.join(d, 'lib', 'old.js'), 'module.exports = 2\n')
  write(path.join(d, 'bin', 'cli.mjs'), '#!/usr/bin/env node\n')
  write(path.join(d, 'manifest.json'), '{}\n')
  const m = buildArtifactManifest(d)
  assert.equal(m.version, 'xx-style-artifacts/1')
  assert.equal(m.root, path.resolve(d))
  assert.deepEqual(Object.keys(m.artifacts), ['bin/cli.mjs', 'lib/old.js', 'manifest.json', 'src/a.mjs'])
})

test('artifacts：sha256 与文件原始字节一致', () => {
  const d = tmpDir()
  const file = write(path.join(d, 'src', 'b.mjs'), 'export const b = 42\n')
  const m = buildArtifactManifest(d)
  const expect = crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
  assert.equal(m.artifacts['src/b.mjs'].sha256, expect)
})
