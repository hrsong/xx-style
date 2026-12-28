// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import * as entry from '../src/index.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))

test('package：包名与 manifest 契约（@howardsong/xx-style，不重复后缀）', () => {
  assert.equal(pkg.name, '@howardsong/xx-style')
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.license, 'SEE LICENSE IN LICENSE')
  assert.equal(pkg.engines.dsh, '>=0.2.2-rc.5 <0.4.0-0')
  assert.ok(pkg.engines.node)
  for (const f of ['src/', 'README.md', 'LICENSE', 'NOTICE']) {
    assert.ok(pkg.files.includes(f), `files 须含 ${f}`)
  }
  assert.ok(!pkg.files.includes('tests/'), 'tests 不随包分发（测试留仓库）')
  assert.ok(fs.existsSync(path.join(root, 'LICENSE')))
  assert.ok(fs.existsSync(path.join(root, 'NOTICE')))
})

test('package：cordis 入口契约（name/inject/apply）', () => {
  assert.equal(entry.name, 'xx-style')
  assert.deepEqual(entry.inject, ['systemPrompt'])
  assert.equal(typeof entry.apply, 'function')
})

test('package：xx-style 不落在标识符位置（连字符非法；应用 xxStyle 驼峰）', () => {
  const bad = []
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const f = path.join(dir, e.name)
      if (e.isDirectory()) walk(f)
      else if (e.name.endsWith('.mjs')) {
        const t = fs.readFileSync(f, 'utf8')
        // 挂载点/变量名/函数名位置出现带连字符的 xx-style → 语法错误或运行期错误
        if (/window\.__?xx-style|globalThis\.[A-Za-z_$]*xx-style|(?:const|let|var|function|class)\s+[A-Za-z_$]*xx-style/.test(t)) {
          bad.push(path.relative(root, f))
        }
      }
    }
  }
  walk(path.join(root, 'src'))
  assert.deepEqual(bad, [])
})
