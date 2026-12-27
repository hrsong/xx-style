// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/telemetry.mjs — 行为遥测接线（ETA 约定制）
 *
 * 台账路径 <DSH_HOME 或 ~/.dsh>/xx-style/evidence/（本包无包内写路径）。
 *
 * 事件面=session/event（与 askback 同通道）。纯台账、零拦截、零猜测。
 *
 * ETA 约定事件机制（进度询问「ETA 约定」）：
 *   记四类约定事件（全部客观事实，零命令内容判定）：
 *     eta-initial / eta-revised / eta-check / progress-at-eta
 *   违约判定=（当前 ETA 到点）∧（无进展事件）——两客观事实合取，由台账消费方计算，本层只记事实。
 *   保留 spawn/todo-call 两类遥测。
 *
 * 来源可信不变量：会话身份只来自宿主上下文（ctx.id 必须为自有属性且非空 string，其次 session 对象 id）；
 *   callId 必须为非空 string 且去重重放不计；ctx.id 缺失/非自有 → 一律 telemetry-untrusted。
 * 台账口径：路径超长/非法/写入失败 → 返回 false，调用方 errors 显性化，不静默丢。
 */
import fs from 'node:fs'
import path from 'node:path'
import { resolveDshStateDir } from './home.mjs'

export const DEFAULT_TELEMETRY_LEDGER = path.join(resolveDshStateDir(), 'xx-style', 'evidence', 'telemetry.jsonl')

const MAX_LEDGER_PATH = 32767
function ledgerAppend(file, record) {
  try {
    if (typeof file !== 'string' || !file || file.length > MAX_LEDGER_PATH || file.includes('\u0000')) return false
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.appendFileSync(file, `${JSON.stringify(record)}\n`, 'utf8')
    return true
  } catch {
    return false
  }
}

export function wireTelemetry(ctx, { ledgerFile, enabled = true } = {}) {
  if (typeof ctx?.on !== 'function') return null
  const ledger = path.resolve(ledgerFile ?? DEFAULT_TELEMETRY_LEDGER)
  const append = (rec) => ledgerAppend(ledger, rec)
  // 会话身份优先级=ctx.id 自有非空 string > session 对象 id（handler 第一参，宿主产生的可信源）> 无（untrusted 常驻落账）。
  let ctxSid = null
  try {
    const hasOwnId = ctx && typeof ctx === 'object' && Object.prototype.hasOwnProperty.call(ctx, 'id')
    if (hasOwnId && typeof ctx.id === 'string' && ctx.id.trim()) ctxSid = ctx.id
  } catch {
    ctxSid = null
  }
  const sessionSid = (session) => {
    try {
      if (typeof session !== 'object' || session === null) return null
      const hid = session.header?.id
      if (typeof hid === 'string' && hid.trim()) return hid
      const sid = session.id
      return typeof sid === 'string' && sid.trim() ? sid : null
    } catch {
      return null
    }
  }
  const seenCallIds = new Set() // 同会话 callId 重放去重
  let off = null
  try {
    off = ctx.on('session/event', (session, event) => {
      try {
        if (!enabled) return
        if (event?.type !== 'tool/call') return
        const data = event?.data ?? {}
        const name = String(data?.name ?? '')
        const rawArgs = data?.arguments ?? {}
        const argsObj =
          typeof rawArgs === 'string'
            ? (() => {
                try {
                  return JSON.parse(rawArgs)
                } catch {
                  return {}
                }
              })()
            : rawArgs && typeof rawArgs === 'object'
              ? rawArgs
              : {}
        const ts = Date.now()
        // 会话身份解析：ctx.id > session.id；都不可信 → untrusted 常驻可见（绝不静默零落）
        const sid = ctxSid ?? sessionSid(session)
        if (!sid) {
          append({ ts: new Date(ts).toISOString(), kind: 'telemetry-untrusted', sessionId: 'no-trusted-session-id', tool: name, hasCallId: !!data?.callId, reason: 'ctx.id and session.id both missing/non-string' })
          return
        }
        const callId = data?.callId
        const callIdOk = typeof callId === 'string' && callId.length > 0
        if (!callIdOk || seenCallIds.has(callId)) {
          append({ ts: new Date(ts).toISOString(), kind: 'telemetry-untrusted', sessionId: sid, tool: name, reason: callIdOk ? 'callId-replay' : 'callId-invalid' })
          return
        }
        seenCallIds.add(callId)
        if (/^subagent/i.test(name)) {
          append({ ts: new Date(ts).toISOString(), kind: 'spawn', sessionId: sid, tool: name, callId })
          return
        }
        if (/todo/i.test(name)) {
          append({ ts: new Date(ts).toISOString(), kind: 'todo-call', sessionId: sid, tool: name, callId })
          return
        }
        // ETA 约定事件（工具名 eta；参数为结构化字段 kind/eta/from/progress，零内容猜测）
        if (name === 'eta') {
          const kind = String(argsObj?.kind ?? argsObj?.type ?? '')
          const etaOk = (v) => {
            try {
              if (typeof v !== 'string' || v.length > 64) return false
              const n = Number(v)
              const d = Number.isFinite(n) && v.trim() !== '' ? new Date(n) : new Date(v)
              return !Number.isNaN(d.getTime())
            } catch {
              return false
            }
          }
          const rec = { ts: new Date(ts).toISOString(), sessionId: sid, callId, reportedAt: typeof argsObj?.at === 'string' ? argsObj.at.slice(0, 64) : null }
          if (kind === 'initial') {
            if (etaOk(argsObj?.eta)) append({ ...rec, kind: 'eta-initial', eta: argsObj?.eta })
            else append({ ...rec, kind: 'eta-invalid', field: 'eta', declared: kind })
          } else if (kind === 'revised') {
            const from = argsObj?.from
            const to = argsObj?.to
            if (etaOk(from) && etaOk(to)) append({ ...rec, kind: 'eta-revised', from, to })
            else append({ ...rec, kind: 'eta-invalid', field: 'from/to', declared: kind })
          } else if (kind === 'check') {
            append({ ...rec, kind: 'eta-check', at: new Date(ts).toISOString() })
          } else if (kind === 'progress') append({ ...rec, kind: 'progress-at-eta', progress: argsObj?.progress === true })
          else append({ ...rec, kind: 'eta-unclassified', declared: kind || null })
          return
        }
      } catch {
        /* 遥测失败绝不影响主流程 */
      }
    })
  } catch {
    return null
  }
  return {
    ledgerFile: ledger,
    dispose: () => {
      try {
        off?.()
      } catch {
        /* ignore */
      }
    },
  }
}
