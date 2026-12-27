// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import path from 'node:path'
import {
  DEFAULT_CONFIG,
  STYLE_ORDER,
  MEMORY_ORDER,
  MAINLINE_ORDER,
  STYLE_SECTION,
  MEMORY_SECTION,
  MAINLINE_SECTION,
  KILLSWITCH_NOTICE_SECTION,
  KILLSWITCH_NOTICE_ORDER,
  normalizeConfig,
} from '../src/defaults.mjs'
import { tmpDir } from './_helpers.mjs'

test('defaults：段名与基准 order', () => {
  assert.equal(STYLE_ORDER, -998)
  assert.equal(MEMORY_ORDER, -997)
  assert.equal(MAINLINE_ORDER, -996)
  assert.equal(KILLSWITCH_NOTICE_ORDER, -997.5)
  assert.equal(STYLE_SECTION, 'xx-style/constraint')
  assert.equal(MEMORY_SECTION, 'xx-style/project-memory')
  assert.equal(MAINLINE_SECTION, 'xx-style/mainline')
  assert.equal(KILLSWITCH_NOTICE_SECTION, 'xx-style/killswitch-notice')
})

test('defaults：DEFAULT_CONFIG 关键项', () => {
  assert.equal(DEFAULT_CONFIG.primaryMemoryName, 'AGENTS.md')
  assert.equal(DEFAULT_CONFIG.fallbackMemoryName, 'xx-init-memory.md')
  assert.equal(DEFAULT_CONFIG.memoryRoot, null)
  assert.equal(DEFAULT_CONFIG.mainlinePath, null)
  assert.equal(DEFAULT_CONFIG.ledgerPath, null)
  assert.equal(DEFAULT_CONFIG.includeCompatSources, false, '默认关（不读兼容配置根目录）')
  // tests/_isolate-dsh-home.mjs 预加载后 DSH_HOME 恒有值；两条断言互斥，按条件择一
  assert.equal(DEFAULT_CONFIG.stateDir, path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh')))
  assert.ok(DEFAULT_CONFIG.flagFile.endsWith('xx-style.disabled'))
})

test('defaults：stateDir 注入决定标志文件位置', () => {
  const dir = tmpDir()
  const cfg = normalizeConfig({ stateDir: dir })
  assert.equal(cfg.stateDir, path.resolve(dir))
  assert.equal(cfg.flagFile, path.join(path.resolve(dir), 'xx-style.disabled'))
  assert.equal(cfg.manifestPath, path.join(path.resolve(dir), 'xx-style-manifest.json'))
})

test('defaults：非法 order 回落默认；显式 order 被采纳', () => {
  assert.equal(normalizeConfig({ styleOrder: 'abc' }).styleOrder, -998)
  assert.equal(normalizeConfig({ styleOrder: NaN }).styleOrder, -998)
  assert.equal(normalizeConfig({ memoryOrder: 42 }).memoryOrder, 42)
})

test('defaults：路径 ~ 展开并绝对化；非法类型回落 null', () => {
  const cfg = normalizeConfig({ memoryRoot: '~/ws', mainlinePath: 123 })
  assert.equal(cfg.memoryRoot, path.join(os.homedir(), 'ws'))
  assert.equal(cfg.mainlinePath, null)
})

test('defaults：原型污染字段不采纳（只读自有属性）', () => {
  const raw = Object.create({ styleOrder: 1, flagFile: 'C:/evil.flag' })
  raw.issuesPath = 'reports/ISSUES.md'
  const cfg = normalizeConfig(raw)
  assert.equal(cfg.styleOrder, -998, '原型上的 styleOrder 不得被采纳')
  assert.ok(cfg.flagFile.endsWith('xx-style.disabled'))
  assert.ok(cfg.issuesPath.endsWith(path.join('reports', 'ISSUES.md')))
})

test('defaults：抛错 getter 逐项回落默认（不炸）', () => {
  const raw = {
    get styleOrder() {
      throw new Error('boom')
    },
    get memoryRoot() {
      throw new Error('boom')
    },
  }
  const cfg = normalizeConfig(raw)
  assert.equal(cfg.styleOrder, -998)
  assert.equal(cfg.memoryRoot, null)
})

test('defaults：includeCompatSources 默认关、只认显式 true 才开（不读兼容配置根目录）', () => {
  assert.equal(normalizeConfig({}).includeCompatSources, false, '默认不直接聚合 兼容配置根目录——由 M4 经懒移植读副本')
  assert.equal(normalizeConfig({ includeCompatSources: true }).includeCompatSources, true, '显式 true 可开（单装本包、无 M4 场景）')
  assert.equal(normalizeConfig({ includeCompatSources: false }).includeCompatSources, false)
  assert.equal(normalizeConfig({ includeCompatSources: 'no' }).includeCompatSources, false, '非法值按关处理（保守）')
})

// 配置键改名过渡（批 2）：旧键保留一个大版本。宿主把 yml 解析成对象后交给 normalizeConfig，测试从这个对象起步。
function withWarn(fn) {
  const lines = []
  const orig = console.warn
  console.warn = (m) => lines.push(String(m))
  try { fn() } finally { console.warn = orig }
  return lines
}

test('defaults 配置键过渡：yml 里只写旧键 → 生效（不静默变关）+ 一行弃用日志', () => {
  const lines = withWarn(() => {
    assert.equal(normalizeConfig({ includeCcSources: true }).includeCompatSources, true, '旧键 true 仍开')
    assert.equal(normalizeConfig({ includeCcSources: false }).includeCompatSources, false)
  })
  assert.equal(lines.length, 2, '每次命中旧键一行')
  assert.ok(lines.every((l) => l.startsWith('[xx-style]') && l.includes('已改名') && l.includes('includeCompatSources')), lines.join('\n'))
})

test('defaults 配置键过渡：yml 里只写新键 → 生效、零日志', () => {
  const lines = withWarn(() => {
    assert.equal(normalizeConfig({ includeCompatSources: true }).includeCompatSources, true)
    assert.equal(normalizeConfig({}).includeCompatSources, false)
  })
  assert.equal(lines.length, 0)
})

test('defaults 配置键过渡：yml 里新旧都写 → 新键优先 + 一行告警', () => {
  const lines = withWarn(() => {
    assert.equal(normalizeConfig({ includeCcSources: true, includeCompatSources: false }).includeCompatSources, false, '新键优先')
    assert.equal(normalizeConfig({ includeCcSources: false, includeCompatSources: true }).includeCompatSources, true, '新键优先')
  })
  assert.equal(lines.length, 2)
  assert.ok(lines.every((l) => l.includes('同时出现') && l.includes('已按新键')), lines.join('\n'))
})

test('defaults：flagFile 非字符串时跟随 stateDir 派生', () => {
  const dir = tmpDir()
  const cfg = normalizeConfig({ stateDir: dir, flagFile: 7 })
  assert.equal(cfg.flagFile, path.join(path.resolve(dir), 'xx-style.disabled'))
})
