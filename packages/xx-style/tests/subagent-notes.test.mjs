// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import path from 'node:path'
import { envBlock, wireSubagentNotes, SUBAGENT_NOTES_SECTION } from '../src/subagent-notes.mjs'
import { makeCtx, section, tmpDir } from './_helpers.mjs'

const childCtx = (cwd) => ({ agent: { session: { cwd, header: { parentSession: 'parent-1' } } } })

test('subagent-notes：段名固定', () => {
  assert.equal(SUBAGENT_NOTES_SECTION, 'xx-style/subagent-notes')
})

test('subagent-notes：envBlock 含工作目录与环境行', () => {
  const d = tmpDir()
  const text = envBlock(d)
  assert.match(text, /^#+ [^\n]*environment/i, '首行是环境块标题')
  assert.ok(text.includes(path.resolve(d)), '环境块含工作目录')
  assert.match(text, /platform/i)
  assert.ok(text.includes(process.platform), '环境块含当前平台值')
})

test('subagent-notes：只对子代理渲染（父会话返空串）', () => {
  const d = tmpDir()
  const { ctx, record } = makeCtx()
  const handle = wireSubagentNotes(ctx)
  assert.ok(handle && handle.name === SUBAGENT_NOTES_SECTION)
  const spec = section(record, SUBAGENT_NOTES_SECTION)
  assert.equal(spec.text({ agent: { session: { cwd: d } } }), '', '父会话不得注入 Notes')
  const childText = spec.text(childCtx(d))
  assert.match(childText, /notes/i, '子代理文本含 Notes 段')
  assert.match(childText, /environment/i, '子代理文本含环境块')
  assert.ok(childText.includes(path.resolve(d)))
})

test('subagent-notes：ctx 无 systemPrompt.section 时返回 null（不崩）', () => {
  assert.equal(wireSubagentNotes({}), null)
})
