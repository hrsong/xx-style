// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { INJECTION_TEXT, THIRD_PARTY_TEST_TEXT, TENDENCIES } from '../src/text.mjs'

const sha16 = (s) => crypto.createHash('sha256').update(s, 'utf8').digest('hex').slice(0, 16)

test('text：七条倾向齐全且与 TENDENCIES 同源', () => {
  const lines = INJECTION_TEXT.split('\n').filter((l) => l.startsWith('- '))
  assert.equal(lines.length, 7, '正文须有 7 条倾向行')
  assert.equal(TENDENCIES.length, 7)
  for (const t of TENDENCIES) {
    assert.ok(INJECTION_TEXT.includes(t.name), `正文须含倾向名 ${t.name}`)
  }
  assert.deepEqual(
    TENDENCIES.map((t) => t.id),
    ['T1', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'],
  )
})

test('text：保留「环境事实」段（runtime context 非人格）', () => {
  assert.match(INJECTION_TEXT, /【环境事实】/)
  assert.match(INJECTION_TEXT, /回复用简体中文/)
})

test('text：文本冻结——不含实验变量措辞与外来指令', () => {
  assert.ok(!INJECTION_TEXT.includes('说人话」位次'), '注释不得混入正文')
  assert.ok(INJECTION_TEXT.length > 400 && INJECTION_TEXT.length < 2000, '长度须在冻结稿量级')
  assert.ok(!/\p{Emoji_Presentation}/u.test(INJECTION_TEXT), '正文不得含 emoji')
})

test('text：每条倾向带「一步可达」的闸说明', () => {
  for (const t of TENDENCIES) {
    assert.ok(Array.isArray(t.gates) && t.gates.length > 0, `${t.id} 须声明闸挂点`)
  }
})

test('text：修订反向锁（段 C T6 第三分支 + 段 D 压缩事实句 + 冻结 sha 锚）', () => {
  // 段 C：T6 第三分支语义锚（删关键句必红）
  assert.ok(
    INJECTION_TEXT.includes('对方给的规格不足以唯一确定动作（对象/选项未指明、非专业表述需翻译、指代多候选）」三种情形才停下来问'),
    '段 C 反向锁：T6 须含第三分支且为三种情形',
  )
  assert.ok(!INJECTION_TEXT.includes('或「对方侧事实未明」才停下来问'), '段 C 反向锁：不得回退到旧两分支措辞')

  // 段 D：环境事实压缩句语义锚（删关键句或回退旧句必红）
  assert.ok(
    INJECTION_TEXT.includes('本环境在上下文增长时自动摘要，摘要可能丢失或改写约束——跨过第一次压缩即按复杂档处理，不要假定摘要忠实。'),
    '段 D 反向锁：环境事实须写明摘要可能丢失或改写约束及跨压缩升格',
  )
  assert.ok(!INJECTION_TEXT.includes('自动摘要并保留有效指令'), '段 D 反向锁：不得包含「自动摘要并保留有效指令」旧句')

  // 冻结 sha 锚：d7e4877072228fe2 / 744577fcda0d2b5c（现行）
  assert.equal(sha16(INJECTION_TEXT), 'd7e4877072228fe2', 'INJECTION_TEXT 冻结 sha 锚须匹配现行版')
  assert.equal(sha16(THIRD_PARTY_TEST_TEXT), '744577fcda0d2b5c', 'THIRD_PARTY_TEST_TEXT 冻结 sha 锚须匹配现行无数字版')
})

test('text：THIRD_PARTY 派工条例外为引用式、冻结文本不带数字（引用式例外）反向锁', () => {
  assert.ok(
    THIRD_PARTY_TEST_TEXT.includes('（简单档除外——简单档按派发卫生段当前的规模线判定，不派验收席，自测并如实写明「自测=我自己测过，不算通过」）'),
    '反向锁：派工条例外须为引用式（引用派发卫生段当前规模线），不得自持数字',
  )
  // 冻结文本不带数字：阈值由派发卫生段当前规模线决定
  assert.ok(!/[0-9]/.test(THIRD_PARTY_TEST_TEXT), '反向锁：冻结文本不得含任何阿拉伯数字')
  assert.ok(!/[≤≦]\s*\d/.test(THIRD_PARTY_TEST_TEXT), '反向锁：冻结文本不得出现 ≤数字 形式')
  assert.ok(!/次工具调用|个文件/.test(THIRD_PARTY_TEST_TEXT), '反向锁：不得在本段再持有规模阈值措辞（应只引用）')
  assert.ok(!THIRD_PARTY_TEST_TEXT.includes('缺这一栏不许派。'), '反向锁：不得回退到无例外的旧句')
})
