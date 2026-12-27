// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
// 配套测试（声明型）：三个写盘 xx 身份（调度/实现/验收）的身份纪律段带「新建前说明」短句（23 字），各 ≤360 字；
// 只读席、评审席与 agent/ 身份不带（agent/ 身份走 persona 后缀原句）。变异点：任一段撤句即红。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { wireIdentityNotes, IDENTITY_NOTES_SECTION, IDENTITY_NOTES, identityNoteFor } from '../src/identity-notes.mjs'
import { makeCtx, section } from './_helpers.mjs'

const SHORT = '新建文件或目录前，一句话说明依据哪条指令及路径'
const WRITERS = ['xx/dispatcher', 'xx/implementer', 'xx/tester']
const NON_WRITERS = ['xx/scout', 'xx/reviewer', ...Object.keys(IDENTITY_NOTES).filter((k) => k.startsWith('agent/'))]
const ctxOf = (identity) => ({ agent: { session: { header: { agentPreset: identity } } } })

test('：调度/实现/验收三个 xx 身份纪律段句尾带「新建文件或目录前」短句且各 ≤360 字；只读席、评审席、agent/ 身份不带', () => {
  assert.equal([...SHORT].length, 23, '短句 23 字')
  const { ctx, record } = makeCtx()
  wireIdentityNotes(ctx)
  const spec = section(record, IDENTITY_NOTES_SECTION)
  for (const id of WRITERS) {
    const t = identityNoteFor(id)
    assert.ok(t.endsWith('-Encoding utf8；' + SHORT), id + ' 句尾须为「…-Encoding utf8；' + SHORT + '」，实为：…' + t.slice(-40))
    assert.equal(t.split(SHORT).length - 1, 1, id + ' 短句恰好 1 次')
    assert.ok([...t].length <= 360, id + ' ' + [...t].length + ' 字 > 360')
    const viaCtx = spec.text(ctxOf(id))
    assert.equal(viaCtx, t, id + ' 经 section.text(context) 取到的须是同一段')
  }
  for (const id of NON_WRITERS) assert.ok(!identityNoteFor(id).includes(SHORT), id + ' 不该带短句')
})
