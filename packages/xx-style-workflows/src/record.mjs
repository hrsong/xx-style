// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows（@howardsong/xx-style-workflows）· src/record.mjs
// 职责：记录模式的事实集 + 判据求值 + 记录行（JSONL）。**零拦截**：本模块只算事实、只写记录，不作任何拦截决定。
//
// 事实从宿主的 session/event 流累计，事件形状：
//   tool/call   data: { callId, name, arguments }（arguments 是 JSON 字符串；name 为工具名）
//   tool/result data: { message: { toolCallId, content:[{type:'text',text}], isError } }
// 判据（先只支持两种）：
//   read <相对仓库根的路径>：本会话观察到对该文件的非错 read 工具结果（只认 read 工具，shell 读不算）
//   cmd  <命令子串>      ：本会话观察到一次 pwsh/bash/shell 结果——命令含该子串、非 isError、退出码 0
//                           真实 pwsh 渲染（dsh-tool-pwsh lib/index.js:162-183）：退出码 0 无标记；
//                           非 0 追加 `[exit code: N]`；超时/信号/沙箱拒绝追加各自标记；isError=基础设施失败或被拒。
//
// 记录行（每条=「步骤 id + 判据 + 事实是否满足 + 若强制拦截会拦谁」）：
//   { ts, mode:'record', checkpoint, repo, session, step, title, criterion, satisfied, fact, [turn|tool|target], wouldBlock }
//   wouldBlock = null（满足时）或 { hook, target, reason }（若不满足：强制模式会在哪个钩子拦谁）
// 状态文件：<stateDir>/<repoKey>/<sessionKey>.jsonl（缺省 stateDir=<本包根>/state，即 xx-style-workflows\state\）
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { normKey } from './config.mjs'

export const SHELL_TOOLS = Object.freeze(['pwsh', 'bash', 'shell', 'sh'])
export const READ_TOOL = 'read'

/** 路径键：posix 小写，与 config.normKey 同口径。 */
export function pathKey(p) {
  return normKey(p)
}

/** 目录/文件名安全化（去非法字符、限长）。 */
export function sanitizeKey(name, fallback = 'unknown') {
  const s = String(name ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .replace(/^_+|_+$/g, '')
  const cut = s.slice(0, 64)
  return cut !== '' ? cut : fallback
}

/** <repo> = 目录名-路径哈希前 8 位（同名目录不串桶）。 */
export function repoKeyOf(repoRoot) {
  const base = sanitizeKey(path.basename(String(repoRoot ?? '')), 'repo')
  const hash = crypto.createHash('sha256').update(normKey(repoRoot)).digest('hex').slice(0, 8)
  return `${base}-${hash}`
}

/** 状态文件路径：<stateDir>/<repoKey>/<sessionKey>.jsonl。 */
export function stateFileFor(stateDir, repoRoot, sessionId) {
  return path.join(stateDir, repoKeyOf(repoRoot), sanitizeKey(sessionId, 'session') + '.jsonl')
}

/** tool/result.message 文本提取（content 可能是字符串或块数组；块取其 text 字段，裸字符串成员原样收）。 */
export function textOfToolResult(result) {
  const carried = result?.content
  if (typeof carried === 'string') return carried
  if (!Array.isArray(carried)) return ''
  let text = ''
  for (const piece of carried) text += typeof piece === 'string' ? piece : String(piece?.text ?? '')
  return text
}

/**
 * 从 shell 工具结果文本判退出码（真实 pwsh 渲染约定，见文件头）。
 * @returns {number|null} 0 或非 0 退出码；isError / 超时 / 被杀 / 沙箱拒绝 → null（不算成功）
 */
export function exitCodeOfShellResult(text, isError) {
  if (isError === true) return null
  const t = String(text ?? '')
  const m = /\[exit code: (-?\d+)\]/.exec(t)
  if (m) return Number(m[1])
  if (/\[timed out after \d+ms\]/.test(t) || /\[killed by signal:/.test(t) || /\[stopped:/.test(t)) return null
  if (/\[sandbox: /.test(t)) return null
  return 0
}

/** 新建一个会话事实集（空）。 */
export function createFacts(repoRoot) {
  return { repoRoot, readKeys: new Set(), cmdRuns: [], calls: new Map() }
}

/**
 * 把一条 session/event 累计进事实集。
 * @returns {null | {kind:'call'|'read'|'cmd', ...}} 摘要（测试/诊断用；无影响则 null）
 */
export function applyEventToFacts(facts, event, { cwd } = {}) {
  if (!event || typeof event !== 'object') return null
  const type = String(event.type ?? '')
  const data = event.data ?? {}

  if (type === 'tool/call') {
    const id = data.callId ?? data.id ?? null
    if (id == null) return null
    const toolName = String(data.name ?? data.toolName ?? data.tool ?? '')
    let args = data.arguments ?? data.args ?? data.input ?? {}
    if (typeof args === 'string') {
      try {
        args = JSON.parse(args)
      } catch {
        args = {}
      }
    }
    if (!args || typeof args !== 'object') args = {}
    facts.calls.set(String(id), { name: toolName, args })
    return { kind: 'call', name: toolName }
  }

  if (type === 'tool/result') {
    const m = data.message ?? {}
    const callId = m.toolCallId ?? data.toolCallId ?? m.source?.callId ?? data.callId ?? null
    const info = callId != null ? facts.calls.get(String(callId)) : undefined
    if (!info) return null
    const text = textOfToolResult(m)
    const isError = m.isError === true

    if (info.name === READ_TOOL) {
      if (isError) return null
      const p = info.args.file_path ?? info.args.path ?? info.args.filePath
      if (typeof p !== 'string' || p.trim() === '') return null
      const abs = path.resolve(cwd || facts.repoRoot, p)
      facts.readKeys.add(pathKey(abs))
      return { kind: 'read', path: p }
    }

    if (SHELL_TOOLS.includes(info.name)) {
      const command = String(info.args.command ?? info.args.cmd ?? info.args.script ?? '')
      const exitCode = exitCodeOfShellResult(text, isError)
      facts.cmdRuns.push({
        command,
        exitCode,
        isError,
        at: typeof event.time === 'number' ? event.time : null,
      })
      return { kind: 'cmd', command, exitCode, isError }
    }
  }
  return null
}

/**
 * 对单个步骤求值（纯函数）。
 * @returns {{id, title, criterion, satisfied, fact}}
 */
export function evaluateStep(step, facts) {
  const doneWhen = step?.doneWhen ?? {}
  if (typeof doneWhen.read === 'string') {
    const rel = doneWhen.read
    const target = path.resolve(facts.repoRoot, rel)
    const read = facts.readKeys.has(pathKey(target))
    return {
      id: step.id,
      title: step.title,
      criterion: doneWhen,
      satisfied: read,
      fact: { kind: 'read', path: rel, resolved: target, read },
    }
  }
  if (typeof doneWhen.cmd === 'string') {
    const needle = doneWhen.cmd.toLowerCase()
    const runs = facts.cmdRuns.filter((r) => String(r.command).toLowerCase().includes(needle))
    const passed = runs.filter((r) => r.isError !== true && r.exitCode === 0)
    const last = runs.length ? runs[runs.length - 1] : null
    return {
      id: step.id,
      title: step.title,
      criterion: doneWhen,
      satisfied: passed.length > 0,
      fact: {
        kind: 'cmd',
        cmd: doneWhen.cmd,
        runs: runs.length,
        passed: passed.length,
        lastExitCode: last ? last.exitCode : null,
        lastIsError: last ? last.isError : null,
      },
    }
  }
  return { id: step?.id ?? '?', title: step?.title ?? '?', criterion: doneWhen, satisfied: false, fact: { kind: 'unknown' } }
}

/** 对全部步骤求值。 */
export function evaluateAll(workflow, facts) {
  return (Array.isArray(workflow) ? workflow : []).map((s) => evaluateStep(s, facts))
}

/** 记录行（字段顺序固定便于人读；extra 只放 turn/tool/target 这类定位字段）。 */
export function makeRecordRow({ repoRoot, sessionId, checkpoint, evaluation, wouldBlock = null, extra = null }) {
  return {
    ts: new Date().toISOString(),
    mode: 'record',
    checkpoint,
    repo: repoRoot,
    session: sessionId,
    step: evaluation.id,
    title: evaluation.title,
    criterion: evaluation.criterion,
    satisfied: evaluation.satisfied === true,
    fact: evaluation.fact,
    ...(extra && typeof extra === 'object' ? extra : {}),
    wouldBlock: wouldBlock ?? null,
  }
}

/** 追加一行 JSONL；失败返回 false（不抛错——记录失败不阻塞宿主）。 */
export function appendRecord(file, row, io = fs) {
  try {
    io.mkdirSync(path.dirname(file), { recursive: true })
    io.appendFileSync(file, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch {
    return false
  }
}
