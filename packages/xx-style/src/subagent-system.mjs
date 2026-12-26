// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * subagent-system.mjs — 子代理 system 段组装（席位提示 → 协作 Notes → 环境块）与收尾清场注册表。
 *
 * 清场注册表按 sessionId 登记 disposers；run(id) 只执行一次（幂等），并把清理结果写一行 JSON 台账。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'

export const SUBAGENT_SYSTEM_VERSION = 'xx-subagent-system/1'

/** 默认席位提示：强调完整交付与简洁回报 */
export const DEFAULT_ROLE_PROMPT =
  '你是被委派执行任务的子代理。请完整完成工单目标：不要过度扩展范围，但也不要半途而废。任务完成后用简洁的文字汇报你做了什么、关键发现是什么——调用方（父代理）只读你的文本输出，因此只保留要点即可。'

/** 子代理协作 Notes：强调回报、自查与边界 */
export const SUBAGENT_NOTES = `Notes:
- 你是子代理，只负责本次工单；结论与证据写入最终回复，由父代理转述。
- 交回结果前先自查：产物是否落盘、证据路径是否写全、是否还有未完成的步骤。
- 遇到无法自行决定的阻塞或越界操作，停止该步并在回报中说明缺什么、需要谁决策。
- 不要修改工单范围之外的文件；不要自行派发新的子代理。`

function ymd(d = new Date()) {
  const y = d.getFullYear()
  const m = String(d.getMonth() + 1).padStart(2, '0')
  const day = String(d.getDate()).padStart(2, '0')
  return `${y}-${m}-${day}`
}

/** 读取工作目录环境事实：.git/HEAD 判定仓库与分支 */
export async function gatherSubagentEnv({ cwd } = {}) {
  const dir = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd())
  let isGit = false
  let branch = null
  try {
    const head = fs.readFileSync(path.join(dir, '.git', 'HEAD'), 'utf8')
    isGit = true
    const m = head.match(/^ref:\s*refs\/heads\/(.+)$/m)
    if (m) branch = m[1].trim()
    else branch = head.trim().slice(0, 40) || null
  } catch {
    isGit = false
    branch = null
  }
  return {
    cwd: dir,
    isGit,
    branch,
    platform: process.platform,
    osVersion: os.release(),
    date: ymd(),
  }
}

function isPlainObject(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

function formatEnvBlock(env) {
  const lines = [
    '## Runtime environment',
    `- Working directory: ${env.cwd ?? ''}`,
    `- Platform: ${env.platform ?? process.platform}`,
  ]
  if (env.osVersion) lines.push(`- OS version: ${env.osVersion}`)
  if (env.date) lines.push(`- Date: ${env.date}`)
  if (env.isGit !== undefined) lines.push(`- Git repository: ${env.isGit ? 'yes' : 'no'}`)
  if (env.branch) lines.push(`- Git branch: ${env.branch}`)
  return lines.join('\n')
}

/** 组装子代理 system 文本：席位提示 + Notes + 环境块 */
export async function buildSubagentSystem(rawArgs = {}) {
  const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {}
  const seat =
    typeof args.seatPrompt === 'string' && args.seatPrompt.length > 0 ? args.seatPrompt : DEFAULT_ROLE_PROMPT

  let env
  if (isPlainObject(args.env)) {
    env = { ...args.env }
  } else {
    const cwdForProbe = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined
    env = await gatherSubagentEnv({ cwd: cwdForProbe })
  }
  if (!isPlainObject(args.env) && typeof args.cwd === 'string' && args.cwd) {
    env = { ...env, cwd: path.resolve(args.cwd) }
  }

  return `${seat}\n\n${SUBAGENT_NOTES}\n\n${formatEnvBlock(env)}`
}

/** 收尾清场注册表：按会话登记 disposers，run 幂等并落台账 */
export function makeSubagentCleanupRegistry({ ledgerFile } = {}) {
  const entries = new Map()

  function register(id, opts = {}) {
    if (typeof id !== 'string' || !id) return { error: 'invalid-session-id' }
    const disposers = Array.isArray(opts?.disposers) ? opts.disposers.filter((d) => typeof d === 'function') : []
    const todoKeys = Array.isArray(opts?.todoKeys) ? [...opts.todoKeys] : []
    entries.set(id, { disposers, todoKeys })
    return { ok: true }
  }

  function run(id) {
    if (typeof id !== 'string' || !id) return { ran: false }
    const entry = entries.get(id)
    if (!entry) return { ran: false }
    entries.delete(id)
    let ran = 0
    for (const d of entry.disposers) {
      try {
        d()
        ran += 1
      } catch {
        /* 单个清理器异常不影响其余与台账 */
      }
    }
    let ledgerWritten = false
    if (typeof ledgerFile === 'string' && ledgerFile) {
      try {
        fs.mkdirSync(path.dirname(ledgerFile), { recursive: true })
        const row = {
          type: 'subagent-cleanup',
          sessionId: id,
          disposers: ran,
          todoKeys: entry.todoKeys,
          at: new Date().toISOString(),
        }
        fs.appendFileSync(ledgerFile, JSON.stringify(row) + '\n', 'utf8')
        ledgerWritten = true
      } catch {
        ledgerWritten = false
      }
    }
    return { ran: true, disposers: ran, ledgerWritten }
  }

  return { register, run }
}

/** 把清场注册表接到宿主事件：agent/disposed 时回收该会话登记的资源 */
export function wireSubagentCleanup(ctx, { ledgerFile } = {}) {
  if (!ctx || typeof ctx.on !== 'function') return null
  const registry = makeSubagentCleanupRegistry({ ledgerFile })
  const disposers = []
  const offDisposed = ctx.on('agent/disposed', (payload) => {
    const id = payload?.agent?.session?.id
    if (typeof id === 'string' && id) registry.run(id)
  })
  if (typeof offDisposed === 'function') disposers.push(offDisposed)
  return {
    registry,
    dispose() {
      for (const d of disposers.splice(0)) {
        try {
          d()
        } catch {
          /* ignore */
        }
      }
    },
  }
}
