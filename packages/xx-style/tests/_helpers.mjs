// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
// tests/_helpers.mjs — 测试夹具（非测试文件：不匹配 tests/*.test.mjs）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

export const tempDirs = []

export function tmpDir(prefix = 'xx-style-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  tempDirs.push(d)
  return d
}

export function cleanupAll() {
  for (const d of tempDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true })
    } catch {
      /* 清理失败不影响判据 */
    }
  }
}

export function write(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, text, 'utf8')
  return p
}

/**
 * 假 cordis ctx：记录 section 注册 / 事件监听 / 告警。
 * systemPromptThrows → 读 ctx.systemPrompt 即抛（防御路径测试）。
 */
export function makeCtx({ services = {}, withLogger = true, sectionThrows = false, systemPromptThrows = false } = {}) {
  const store = new Map(Object.entries(services))
  const record = { sections: [], events: [], warnings: [], disposed: [] }
  const ctx = {
    get: (n) => store.get(n),
    systemPrompt: {
      section: (spec) => {
        if (sectionThrows) throw new Error('section-boom')
        record.sections.push(spec)
        return () => {
          record.disposed.push(spec.name)
        }
      },
    },
    on: (ev, fn) => {
      record.events.push({ ev, fn })
      return () => {}
    },
  }
  if (withLogger) ctx.logger = { warn: (m) => record.warnings.push(m) }
  if (systemPromptThrows) {
    Object.defineProperty(ctx, 'systemPrompt', {
      get() {
        throw new Error('sp-boom')
      },
    })
  }
  return { ctx, store, record }
}

export const section = (record, name) => record.sections.find((s) => s.name === name)

export function ledgerRows(file) {
  try {
    const out = []
    for (const raw of fs.readFileSync(file, 'utf8').split('\n')) {
      const line = raw.trim()
      if (line) out.push(JSON.parse(line))
    }
    return out
  } catch {
    return []
  }
}

/** 生成标记：让 resolveMemoryPath 认定「本插件生成」，直取记忆主文件名而不回落。 */
export const MEM = '<!-- dsh-xx-init:project-memory v1 -->\n'
