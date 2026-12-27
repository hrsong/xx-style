// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { apply, makeMemoryReader } from '../src/index.mjs'
import { INJECTION_TEXT } from '../src/text.mjs'
import { ledgerRows, makeCtx, section, tmpDir, write, MEM } from './_helpers.mjs'


function workspace() {
  const d = tmpDir()
  write(path.join(d, 'AGENTS.md'), MEM + '# 项目记忆\n- SELF-MEMORY-哨兵\n')
  write(path.join(d, 'MAINLINE.md'), '# 主线\n- 做 XX\n')
  write(path.join(d, 'WISHLIST.md'), '| W-a | 愿望甲 |\n')
  write(path.join(d, 'reports', 'ISSUES.md'), '| I01 | 问题甲 |\n')
  write(path.join(d, 'reports', 'GOAL_TREE.md'), '# GOAL_TREE\n\n## L3 本周\n- 目标甲\n\n## 维护规则\n- 规则\n')
  return d
}

function baseConfig(ws) {
  return {
    stateDir: path.join(ws, 'state'),
    memoryRoot: ws,
    mainlinePath: path.join(ws, 'MAINLINE.md'),
    issuesPath: path.join(ws, 'reports', 'ISSUES.md'),
    goalsPath: path.join(ws, 'reports', 'GOAL_TREE.md'),
    wishlistPath: path.join(ws, 'WISHLIST.md'),
    includeCompatSources: false,
  }
}

const ctxOf = (cwd) => ({ agent: { session: { cwd } } })

test('index：缺省形态注册十二段（含第三方测试段、派发卫生段、压缩次数事实段与身份分流段；急停段已移交 facade）', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  const dispose = apply(ctx, baseConfig(ws))
  const names = record.sections.map((s) => s.name).sort()
  assert.deepEqual(names, [
    'xx-style/closure-notice',
    'xx-style/compaction-facts', // 压缩次数事实段（只报事实）
    'xx-style/constraint',
    'xx-style/dispatch-hygiene', // 派发卫生段
    'xx-style/goals',
    'xx-style/identity-notes', // 槽2：身份分流纪律段（按 header.agentPreset 分流）
    'xx-style/issues',
    'xx-style/mainline',
    'xx-style/project-memory',
    'xx-style/subagent-notes',
    'xx-style/third-party-test',
    'xx-style/wishlist',
  ])
  assert.ok(!names.includes('xx-style/strategy'), 'xx-style/strategy 段不注册')
  assert.equal(typeof dispose, 'function')
  dispose()
})

test('index：closureNotice:false → 闭环提醒段不注册，其余段照旧', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  const dispose = apply(ctx, { ...baseConfig(ws), closureNotice: false })
  const names = record.sections.map((s) => s.name)
  assert.ok(!names.includes('xx-style/closure-notice'), 'closure-notice 段不注册')
  assert.ok(names.includes('xx-style/constraint'), '风格段不受开关影响')
  dispose()
})

test('index：各段文本内容正确（风格/记忆/主线/目标树）', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  apply(ctx, baseConfig(ws))
  assert.equal(section(record, 'xx-style/constraint').text(), INJECTION_TEXT)
  assert.match(section(record, 'xx-style/project-memory').text(ctxOf(ws)), /SELF-MEMORY-哨兵/)
  assert.match(section(record, 'xx-style/mainline').text(ctxOf(ws)), /做 XX/)
  assert.match(section(record, 'xx-style/goals').text(ctxOf(ws)), /目标甲/)
  assert.ok(!section(record, 'xx-style/goals').text(ctxOf(ws)).includes('规则'), '维护规则不注入')
  // 急停提示段不在本包（已移交 facade）
})

test('index：本包不注册急停提示段（已移交 facade），但 killswitchNoticeText 函数仍可用于诊断且指向实际 flagFile', async () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  apply(ctx, baseConfig(ws))
  assert.equal(section(record, 'xx-style/killswitch-notice'), undefined, '同名段由 facade 注册，本包不重复')
  const { killswitchNoticeText } = await import('../src/defaults.mjs')
  const text = killswitchNoticeText(path.join(path.resolve(ws), 'state', 'xx-style.disabled'))
  assert.match(text, /急停说明/)
  assert.ok(text.includes(path.join(path.resolve(ws), 'state', 'xx-style.disabled')), '文案须用实际 flagFile')
})

test('index：第三方测试段——含三条一步可达的动作要求；冻结文本一字不动', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  apply(ctx, baseConfig(ws))
  const s = section(record, 'xx-style/third-party-test')
  assert.ok(s, '段已注册')
  const text = s.text(ctxOf(ws))
  assert.match(text, /^【测试谁说了算】/, '段首标识')
  assert.match(text, /不知情的第三方/, '规则本体')
  assert.match(text, /验收席：___（非实现者）/, '动作①：派工时工单里写验收席')
  assert.match(text, /独立席的原文回报/, '动作②：报 PASS 附独立席原文')
  assert.match(text, /拿新包重跑同一脚本/, '动作③：改完让同一独立席重跑')
  // 冻结文本一字不动
  assert.equal(section(record, 'xx-style/constraint').text(ctxOf(ws)), INJECTION_TEXT)
})

test('index：服务正常（ok）→ 同样十二段（含派发卫生、压缩次数事实段与身份分流段；急停段本就不在本包）', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx({ services: { hooksKillswitch: { isDisabled: () => false } } })
  apply(ctx, baseConfig(ws))
  assert.equal(record.sections.length, 12)
})

test('index：服务命中（hit）→ 零段注册', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx({ services: { hooksKillswitch: { isDisabled: () => true } } })
  apply(ctx, baseConfig(ws))
  assert.equal(record.sections.length, 0)
})

test('index：服务故障（fault）→ 零段 + 台账一行（只认显式 ledgerPath）', () => {
  const ws = workspace()
  const ledger = path.join(ws, 'state', 'revisions.jsonl')
  const { ctx, record } = makeCtx({ services: { hooksKillswitch: { isDisabled: () => 'nope' } } })
  apply(ctx, { ...baseConfig(ws), ledgerPath: ledger })
  assert.equal(record.sections.length, 0)
  const rows = ledgerRows(ledger)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].type, 'killswitch-fault')
  assert.equal(rows[0].plugin, 'xx-style')
})

test('index：标志文件在场 → 零段（第二道闸先于服务闸）', () => {
  const ws = workspace()
  const flag = path.join(ws, 'state', 'xx-style.disabled')
  write(flag, '')
  const { ctx, record } = makeCtx()
  apply(ctx, baseConfig(ws))
  assert.equal(record.sections.length, 0)
})

test('index：热急停——apply 后建标志 → 段文本返空串；删标志 → 恢复', () => {
  const ws = workspace()
  const flag = path.join(ws, 'state', 'xx-style.disabled')
  const { ctx, record } = makeCtx()
  apply(ctx, baseConfig(ws))
  const style = section(record, 'xx-style/constraint')
  assert.equal(style.text(), INJECTION_TEXT)

  write(flag, '')
  assert.equal(style.text(), '', '标志在场须返空串（宿主不注入空段）')
  assert.equal(section(record, 'xx-style/mainline').text(ctxOf(ws)), '')
  assert.equal(section(record, 'xx-style/closure-notice').text(ctxOf(ws)), '')
  assert.equal(section(record, 'xx-style/compaction-facts').text(ctxOf(ws)), '')

  fs.rmSync(flag)
  assert.equal(style.text(), INJECTION_TEXT, '删标志后下一轮恢复')
})

test('index：服务中途故障 → 已注册段每轮返空串（fail-closed 热生效）', () => {
  const ws = workspace()
  let broken = false
  const svc = {
    isDisabled() {
      if (broken) throw new Error('late-boom')
      return false
    },
  }
  const { ctx, record } = makeCtx({ services: { hooksKillswitch: svc } })
  apply(ctx, baseConfig(ws))
  const style = section(record, 'xx-style/constraint')
  assert.equal(style.text(), INJECTION_TEXT)
  broken = true
  assert.equal(style.text(), '')
})

test('index：ctx 为 null / systemPrompt 读取抛错 → 不崩，返回可清理句柄', () => {
  assert.equal(typeof apply(null), 'function')
  const { ctx, record } = makeCtx({ systemPromptThrows: true })
  const ws = workspace()
  assert.doesNotThrow(() => apply(ctx, baseConfig(ws)))
  assert.equal(record.sections.length, 0)
})

test('index：dispose 逐段回收', () => {
  const ws = workspace()
  const { ctx, record } = makeCtx()
  const dispose = apply(ctx, baseConfig(ws))
  const expected = record.sections.map((s) => s.name).sort()
  dispose()
  assert.deepEqual(record.disposed.sort(), expected)
})

test('index：记忆聚合器 includeCompatSources=false 只读自身记忆文件', () => {
  const ws = workspace()
  const reader = makeMemoryReader({ memoryRoot: ws, includeCompatSources: false, primaryMemoryName: 'AGENTS.md', fallbackMemoryName: 'xx-init-memory.md' })
  const text = reader(ctxOf(ws))
  assert.match(text, /SELF-MEMORY-哨兵/)
  assert.ok(!text.includes('来源:项目记忆文件'), '关掉兼容源后不得聚合项目记忆文件')
})

test('index：记忆聚合按 workspace 分桶，不串会话', () => {
  const a = workspace()
  const b = workspace()
  write(path.join(b, 'AGENTS.md'), MEM + '- B-ONLY-哨兵\n')
  const reader = makeMemoryReader({ includeCompatSources: false, primaryMemoryName: 'AGENTS.md', fallbackMemoryName: 'xx-init-memory.md' })
  assert.match(reader(ctxOf(a)), /SELF-MEMORY-哨兵/)
  assert.match(reader(ctxOf(b)), /B-ONLY-哨兵/)
  assert.ok(!reader(ctxOf(a)).includes('B-ONLY-哨兵'), 'A 会话不得读到 B 的记忆')
})

test('index：记忆超 200 行截断并带标记', () => {
  const ws = tmpDir()
  const body = Array.from({ length: 260 }, (_, i) => `- 行 ${i}`).join('\n')
  write(path.join(ws, 'AGENTS.md'), MEM + body + '\n')
  const reader = makeMemoryReader({ memoryRoot: ws, includeCompatSources: false, primaryMemoryName: 'AGENTS.md', fallbackMemoryName: 'xx-init-memory.md' })
  const text = reader(ctxOf(ws))
  assert.match(text, /truncated at 200 lines/)
  assert.equal(text.split('\n').length, 201)
})
