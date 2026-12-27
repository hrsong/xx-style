// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
// tests/arch-fix-113.test.mjs — 锚测试（执行护栏回主会话 / PM 信号主会话纪律 / lead 通行与验收规则 / 按角色注入）
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

import { apply } from '../src/index.mjs'
import {
  DISPATCH_HYGIENE_SECTION,
  REQMANAGER_ENTRY_TEXT,
  MAIN_LEAD_TEXT,
  MAIN_ACCEPTANCE_TEXT,
  MAIN_GUARDRAILS_TEXT,
  DEFAULT_MAIN_HYGIENE_TEXT,
  mainSessionRoleOf,
  renderMainSessionHygiene,
} from '../src/dispatch-hygiene.mjs'
import { PRODUCT_MANAGER_DISCIPLINE, EXECUTOR_DISCIPLINE, VERIFIER_DISCIPLINE } from '../src/subagent-system.mjs'
import { gateRoleOfSession, ACCEPTANCE_WAIVER_CODES } from '../src/reqmanager-gate.mjs'
import { makeCtx, section } from './_helpers.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const AGENTS_DIR = path.resolve(HERE, '../../xx-style-agents/agents')
const readAgent = (name) => fs.readFileSync(path.join(AGENTS_DIR, name), 'utf8')

/** 主会话 context：header 可带 preset；prompt 为会话首条 user/message 文本（角色信号同 gate 口径） */
const mainCtx = ({ preset, prompt } = {}) => ({
  agent: {
    session: {
      header: { ...(preset ? { agentPreset: preset } : {}) },
      log: prompt ? [{ type: 'user/message', data: { source: { kind: 'user' }, content: prompt } }] : [],
    },
  },
})

const PM_PROMPT =
  '你是产品经理，客户经理刚路由来一条需求条目：用户希望在仓库 README.md 的末尾追加一行文字「sample-113」，用于验证产品经理的派工链路。请你按职责拆解这条需求并派工给研发部的实现席执行，不要自己动手改文件。'

/* ---------- 执行护栏恢复到主会话可得处（默认主会话即可见） ---------- */

const GUARDRAIL_ANCHORS = {
  web_fetch禁令: ['不要用 web_fetch', 'unpkg', 'jsdelivr', 'GitHub raw', '按 BLOCKED 记下未验证项', '最终以容器判分为准'],
  环境探测止损: ['O(1) 最小探测', '禁对用户目录或磁盘做递归搜索', 'Get-ChildItem -Recurse', '同类探测两次失败即止损', '不下载、不安装、不重建', '本地缺 X，未跑 Y', '本地探针一次即通才做动态自验'],
  临时依赖与探针: ['临时依赖与探针不落工作区', '.tmpdeps', '%TEMP% 不可写或沙箱拒删', '探针写 %TEMP%', 'file:/// 绝对路径'],
  列目录: ['列目录/找文件用相对路径', 'FullName', 'Select-Object -First N', 'grep/glob 定位'],
  pwsh_git: ['pwsh 跑 git 先 --stat', 'git --no-pager diff 2>$null', '$LASTEXITCODE', 'LF→CRLF'],
}

test('默认主会话（无角色信号）system 渲染含 web_fetch 禁令等全部执行护栏锚', () => {
  const out = renderMainSessionHygiene(mainCtx())
  assert.equal(out, DEFAULT_MAIN_HYGIENE_TEXT)
  for (const [group, anchors] of Object.entries(GUARDRAIL_ANCHORS)) {
    for (const w of anchors) assert.ok(out.includes(w), `默认主会话须含 ${group} 锚「${w}」`)
  }
  // 探针/写盘/大文件/示例/收官等同口径执行 hygiene 也在主会话可见
  for (const w of ['改动面由任务界定', '超过 1000 行', '前后各 80 行', '探测命令执行前先问它写不写文件', '写盘批量化', '逐条实际执行核对', '收官落位']) {
    assert.ok(out.includes(w), `默认主会话须含执行卫生「${w}」`)
  }
})

test('每一种主会话角色渲染都带【执行护栏】；子会话仍零注入（子席纪律走 subagent-notes）', () => {
  const mains = [
    mainCtx(),
    mainCtx({ prompt: '角色：客户经理\nREQ-001' }),
    mainCtx({ preset: 'xx/product-manager' }),
    mainCtx({ prompt: '角色：研发部执行席\n单元 U1' }),
    mainCtx({ prompt: '你是独立验收席，只核 diff' }),
  ]
  for (const c of mains) {
    const out = renderMainSessionHygiene(c)
    assert.ok(out.includes(MAIN_GUARDRAILS_TEXT), '每个主会话角色渲染都含执行护栏原文')
    assert.ok(out.includes('不要用 web_fetch') && out.includes('O(1) 最小探测'), 'web_fetch 禁令与环境止损在每一类主会话可得')
  }
  const { ctx, record } = makeCtx()
  apply(ctx, {})
  const spec = section(record, DISPATCH_HYGIENE_SECTION)
  assert.equal(spec.text({ agent: { session: { header: { parentSession: 'p-1' }, log: [{ type: 'user/message', data: { content: PM_PROMPT } }] } } }), '', '子会话仍不注入主会话段')
})

test('主会话文案去向：执行/验收/派席条在当前载体（主会话护栏/lead 规则/PM/执行席文）里都能找到', () => {
  const carriers = [
    DEFAULT_MAIN_HYGIENE_TEXT,
    REQMANAGER_ENTRY_TEXT,
    PRODUCT_MANAGER_DISCIPLINE,
    EXECUTOR_DISCIPLINE,
    VERIFIER_DISCIPLINE,
    readAgent('implementer.md'),
    readAgent('product-manager.md'),
  ].join('\n')
  const mustLive = [
    '不要用 web_fetch', '按 BLOCKED 记下未验证项', 'O(1) 最小探测', '同类探测两次失败即止损', '本地缺 X，未跑 Y',
    '临时依赖与探针不落工作区', '.tmpdeps', '列目录/找文件用相对路径', 'FullName', 'git --no-pager diff 2>$null', '$LASTEXITCODE', 'LF→CRLF',
    '改动面由任务界定', '1000 行', '前后各 80 行', '探测命令执行前先问', '探针写 %TEMP%', '逐条实际执行核对', '收官落位',
    '验收一律独立', '不知情验收席', '自测=我自己测过，不算通过', '验证按此单逐项做，不加码', '已做清单', '一轮给结论', '5 分钟', '照抄它的原文', '背景指针：<路径>', '保持只读',
  ]
  const missing = mustLive.filter((w) => !carriers.includes(w))
  assert.deepEqual(missing, [], `1.1.2 文案不得在任何载体都找不到：${missing.join('、')}`)
  // 迁入 implementer.md/EXECUTOR 的执行卫生仍在（未因回补被挪走）
  const impl = readAgent('implementer.md')
  for (const w of ['web_fetch', 'O(1) 最小探测', '临时依赖与探针不落工作区', 'FullName', 'LASTEXITCODE']) assert.ok(impl.includes(w), `implementer.md 执行卫生仍含「${w}」`)
})

/* ---------- 产品经理信号主会话拿到【产品经理纪律】 ---------- */

test('产品经理信号主会话（首条 user/message 角色自述形态）→ 注入 PRODUCT_MANAGER_DISCIPLINE，不再拿客户经理禁令', () => {
  const c = mainCtx({ prompt: PM_PROMPT })
  assert.equal(mainSessionRoleOf(c), 'product-manager', '角色判定与 acceptance 闸同信号')
  assert.equal(gateRoleOfSession(c.agent.session), 'product-manager', 'gateRoleOfSession 同判（闸装上）')
  const out = renderMainSessionHygiene(c)
  assert.ok(out.startsWith(PRODUCT_MANAGER_DISCIPLINE), '主会话 system 首段即【产品经理纪律】')
  for (const w of ['【产品经理纪律】', '只做规划', 'acceptance: required', 'waived(static-self-review)', '验收安排', '只认独立验收席']) {
    assert.ok(out.includes(w), `PM 主会话须含「${w}」`)
  }
  assert.ok(!out.includes('【客户经理·入口】'), 'PM 主会话不再拿矛盾的客户经理入口段')
  assert.ok(!out.includes('不规划、不派工'), '不得出现禁止 PM 规划的句子')
  assert.ok(out.includes(MAIN_GUARDRAILS_TEXT), 'PM 主会话同样看到执行护栏')
})

test('preset 形态：xx/product-manager 与兼容别名 xx/dispatcher 的主会话同样注入 PM 纪律；apply 接线可达', () => {
  for (const preset of ['xx/product-manager', 'xx/dispatcher']) {
    const c = mainCtx({ preset })
    assert.equal(mainSessionRoleOf(c), 'product-manager')
    assert.ok(renderMainSessionHygiene(c).startsWith('【产品经理纪律】'))
  }
  const { ctx, record } = makeCtx()
  apply(ctx, {})
  const spec = section(record, DISPATCH_HYGIENE_SECTION)
  const wired = spec.text(mainCtx({ prompt: PM_PROMPT }))
  assert.ok(wired.includes(PRODUCT_MANAGER_DISCIPLINE), 'apply 注册的段对 PM 信号主会话渲染 PM 纪律')
  assert.ok(wired.includes('【执行护栏】'))
})

/* ---------- 默认普通主会话 = lead 可执行 + 确定性验收规则（三码豁免） ---------- */

test('默认主会话：如实 lead 边界（可自己执行，无客户经理硬闸）+ 标准档必派验收席 + 三码豁免（与闸同源）', () => {
  const out = renderMainSessionHygiene(mainCtx())
  assert.ok(out.startsWith(MAIN_LEAD_TEXT))
  for (const w of ['你是主会话（lead）', '可自己读、改、跑、测', '没有客户经理硬闸', '不存在「你是客户经理只净化不执行」的禁令']) {
    assert.ok(out.includes(w), `lead 如实说明须含「${w}」`)
  }
  for (const w of ['你是客户经理席', '不执行不测试']) assert.ok(!out.includes(w), `默认主会话不得自称客户经理禁令「${w}」`)
  // 确定性验收规则（与 PM acceptance 同口径）
  for (const w of ['标准档必派独立验收席', '不知情验收席', '与实现者不同会话、只读', '自测=我自己测过，不算通过', 'acceptance: required', '停下按标准档补派验收席', '规则已判定就照办、不在推理里重开辩论']) {
    assert.ok(out.includes(w), `确定性验收规则须含「${w}」`)
  }
  // 三码逐一与闸导出清单同源
  assert.deepEqual([...ACCEPTANCE_WAIVER_CODES], ['static-self-review', 'target-files-le-2', 'no-runnable-entry'])
  for (const code of ACCEPTANCE_WAIVER_CODES) {
    assert.ok(out.includes(`waived(${code})`), `默认主会话须列出豁免理由码 waived(${code})`)
  }
  // 验收工单硬句/已做清单回流到主会话
  for (const w of ['验证按此单逐项做，不加码', '已做清单：<主会话已探过的工具链/依赖可用性结论>', '只重做判 PASS 所需的动作']) {
    assert.ok(out.includes(w), `验收工单硬句「${w}」须在主会话可得`)
  }
})

test('普通任务原文（b/c 形态）不误触发角色信号 → 仍走默认 lead 渲染（不是 PM/客户经理/执行席）', () => {
  for (const prompt of [
    'Your task: fix the version-detection logic in this Go CLI repository so the update command handles real-world installation layouts robustly, and rewrite its test to be deterministic.',
    'Implement the following plan:\n# Add `associated_token::idempotent` flag to `#[light_account]` macro',
  ]) {
    const c = mainCtx({ prompt })
    assert.equal(mainSessionRoleOf(c), null)
    assert.equal(renderMainSessionHygiene(c), DEFAULT_MAIN_HYGIENE_TEXT)
  }
})

/* ---------- 角色信号主会话按角色注入对应纪律段 ---------- */

test('客户经理信号主会话 → 客户经理·入口原文 + 执行护栏（不额外注入 PM/执行/验收段）', () => {
  const c = mainCtx({ prompt: '角色：客户经理\nREQ-001 已达 1/2 …' })
  assert.equal(mainSessionRoleOf(c), 'reqmanager')
  assert.equal(gateRoleOfSession(c.agent.session), 'reqmanager')
  const out = renderMainSessionHygiene(c)
  assert.equal(out, `${REQMANAGER_ENTRY_TEXT}\n\n${MAIN_GUARDRAILS_TEXT}`)
})

test('执行席信号主会话 → 产品部门执行席纪律 + 验收规则 + 执行护栏', () => {
  const c = mainCtx({ prompt: '角色：研发部执行席\n单元 U1：给 README 追加一行' })
  assert.equal(mainSessionRoleOf(c), 'executor')
  const out = renderMainSessionHygiene(c)
  assert.ok(out.startsWith(EXECUTOR_DISCIPLINE))
  assert.ok(out.includes(MAIN_ACCEPTANCE_TEXT), '执行席主会话仍看到验收规则')
  assert.ok(out.includes(MAIN_GUARDRAILS_TEXT))
  assert.ok(!out.includes('【客户经理·入口】') && !out.includes('【产品经理纪律】'))
})

test('验收席信号主会话 → 验收席纪律 + 执行护栏；不注入验收派工规则（验收席不派验收席）', () => {
  const c = mainCtx({ prompt: '你是独立验收席，只核 diff 与任务书逐项' })
  assert.equal(mainSessionRoleOf(c), 'verifier')
  const out = renderMainSessionHygiene(c)
  assert.ok(out.startsWith(VERIFIER_DISCIPLINE))
  assert.ok(out.includes(MAIN_GUARDRAILS_TEXT))
  assert.ok(!out.includes('【验收规则】'))
})

test('context 异常形态不抛：默认 lead 渲染（保守注入方向）；读取日志抛错按无信号处理', () => {
  assert.equal(renderMainSessionHygiene(undefined), DEFAULT_MAIN_HYGIENE_TEXT)
  assert.equal(renderMainSessionHygiene(null), DEFAULT_MAIN_HYGIENE_TEXT)
  const bad = {
    agent: {
      session: {
        header: {},
        get log() {
          throw new Error('boom')
        },
      },
    },
  }
  assert.equal(renderMainSessionHygiene(bad), DEFAULT_MAIN_HYGIENE_TEXT)
})
