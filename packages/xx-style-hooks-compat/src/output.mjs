// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * output.mjs — 钩子输出解析与退出码语义归一。
 *
 * 退出码语义：0=成功（解析 stdout 的 JSON 或纯文本）；2=阻断（blocking）；其他非零=非阻塞错误。
 * 纯文本 stdout 的去向由事件元数据决定；JSON 输出经字段白名单与取值校验后归一为统一 outcome。
 */

/** 调用方取消后回传给模型/用户的反馈文案（完整说明，非空串） */
export const CANCELLED_FEEDBACK =
  '本次钩子检查因调用方取消（cancelled）而停止，已拒绝/中止该操作；如需继续，请重新发起请求。'

const VALID_TOP_DECISIONS = ['approve', 'block']
const VALID_PERMISSION_DECISIONS = ['allow', 'deny', 'ask']

/**
 * 解析 stdout：
 *   - 空串 → 无 JSON、空纯文本；
 *   - 合法 JSON 对象 → json（带校验）；
 *   - JSON 数组或校验失败 → validationError；
 *   - 解析失败 → 当作纯文本保留原文。
 */
export function parseHookOutput(stdout) {
  const text = typeof stdout === 'string' ? stdout : stdout === undefined || stdout === null ? '' : String(stdout)
  if (!text.trim()) return { json: null, plainText: text, validationError: null }

  let parsed
  try {
    parsed = JSON.parse(text)
  } catch {
    return { json: null, plainText: text, validationError: null }
  }

  if (Array.isArray(parsed)) {
    return { json: null, plainText: text, validationError: 'hook 输出必须是 JSON 对象，不能是数组（must be a JSON object, not an array）' }
  }
  if (!parsed || typeof parsed !== 'object') {
    return { json: null, plainText: text, validationError: null }
  }

  if (Object.hasOwn(parsed, 'decision') && !VALID_TOP_DECISIONS.includes(parsed.decision)) {
    return {
      json: null,
      plainText: '',
      validationError: `invalid/unknown decision value "${String(parsed.decision)}"；有效值（valid values）: ${VALID_TOP_DECISIONS.join(', ')}`,
    }
  }

  if (Object.hasOwn(parsed, 'hookSpecificOutput') && parsed.hookSpecificOutput !== undefined && parsed.hookSpecificOutput !== null) {
    const hso = parsed.hookSpecificOutput
    if (typeof hso !== 'object' || Array.isArray(hso)) {
      return { json: null, plainText: '', validationError: 'hookSpecificOutput must be an object（requires a JSON object）' }
    }
    if (typeof hso.hookEventName !== 'string' || !hso.hookEventName) {
      return {
        json: null,
        plainText: '',
        validationError: 'hookSpecificOutput requires a string hookEventName（必须提供 hookEventName）',
      }
    }
    if (Object.hasOwn(hso, 'permissionDecision') && !VALID_PERMISSION_DECISIONS.includes(hso.permissionDecision)) {
      return {
        json: null,
        plainText: '',
        validationError: `invalid/unknown permissionDecision value "${String(hso.permissionDecision)}"；有效值（valid values）: ${VALID_PERMISSION_DECISIONS.join(', ')}`,
      }
    }
  }

  return { json: parsed, plainText: '', validationError: null }
}

function nonBlocking(message) {
  return `非阻塞错误（non-blocking failure）：${message}`
}

/** 由退出码 + stdout/stderr 归一出 outcome 对象（dispatch 与 decision 消费） */
export function interpretHookResult({ exitCode, stdout, stderr, command, hookEvent } = {}) {
  const cmd = command || 'hook'
  const errText = typeof stderr === 'string' ? stderr.trim() : ''

  if (exitCode === 2) {
    const reason = errText
      ? `[${cmd}]: ${errText}`
      : `[${cmd}]: 阻断退出码 2，但 stderr 为空（empty stderr message provided）`
    return { outcome: 'blocking', behavior: 'deny', reason, stderrForUser: reason }
  }

  if (exitCode !== 0) {
    const detail = errText ? errText : 'stderr 为空（empty stderr）'
    return {
      outcome: 'non_blocking_error',
      exitCode,
      stderrForUser: nonBlocking(`命令 ${cmd} 以退出码 ${exitCode} 结束：${detail}`),
    }
  }

  const parsed = parseHookOutput(stdout)
  if (parsed.validationError) {
    return {
      outcome: 'non_blocking_error',
      stderrForUser: nonBlocking(`hook 输出格式校验失败：${parsed.validationError}`),
    }
  }

  if (!parsed.json) {
    return {
      outcome: 'success',
      plainStdout: parsed.plainText,
      stdoutForTranscript: parsed.plainText,
    }
  }

  const json = parsed.json
  const hso = json.hookSpecificOutput && typeof json.hookSpecificOutput === 'object' ? json.hookSpecificOutput : null

  if (hso && hso.hookEventName !== hookEvent) {
    return {
      outcome: 'non_blocking_error',
      stderrForUser: nonBlocking(
        `hookSpecificOutput.hookEventName 与当前事件不一致（event mismatch）：expect ${hookEvent}，got ${hso.hookEventName}`,
      ),
    }
  }

  const o = { outcome: 'success' }

  if (typeof json.systemMessage === 'string') o.systemMessage = json.systemMessage
  if (json.continue === false) o.preventContinuation = true
  if (typeof json.stopReason === 'string') o.stopReason = json.stopReason
  if (typeof json.reason === 'string') o.reason = json.reason

  if (json.decision === 'block') {
    o.behavior = 'deny'
    o.reason = typeof json.reason === 'string' && json.reason ? json.reason : `[${cmd}]: hook blocked the call`
  } else if (json.decision === 'approve') {
    o.behavior = 'allow'
  }

  if (hso) {
    if (typeof hso.permissionDecision === 'string') {
      o.behavior = hso.permissionDecision
      if (hso.permissionDecision === 'deny') {
        o.reason =
          typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason
            ? hso.permissionDecisionReason
            : typeof json.reason === 'string' && json.reason
              ? json.reason
              : `[${cmd}]: hook denied the call`
      } else if (hso.permissionDecision === 'ask') {
        o.decisionReason =
          typeof hso.permissionDecisionReason === 'string' && hso.permissionDecisionReason
            ? hso.permissionDecisionReason
            : typeof json.reason === 'string'
              ? json.reason
              : undefined
      }
    }
    if (hso.updatedInput !== undefined) o.updatedInput = hso.updatedInput
    if (typeof hso.additionalContext === 'string') o.additionalContext = hso.additionalContext
    if (hso.updatedMCPToolOutput !== undefined) o.updatedMCPToolOutput = hso.updatedMCPToolOutput
    if (hso.decision && typeof hso.decision === 'object') {
      const d = hso.decision
      if (d.behavior === 'deny') {
        o.behavior = 'deny'
        o.reason = typeof d.message === 'string' ? d.message : o.reason ?? `[${cmd}]: denied`
      } else if (d.behavior === 'allow') {
        o.behavior = 'allow'
        if (d.updatedInput !== undefined) o.updatedInput = d.updatedInput
      }
    }
  }

  return o
}

/** 调用方中止信号触发的取消 outcome */
export function cancelledOutcome() {
  return {
    outcome: 'cancelled',
    behavior: 'deny',
    cancelled: true,
    reason: CANCELLED_FEEDBACK,
    stderrForUser: CANCELLED_FEEDBACK,
  }
}

/** 子进程未能启动的 outcome */
export function spawnFailureOutcome(errorMessage) {
  const msg = errorMessage === undefined || errorMessage === null || errorMessage === '' ? 'unknown spawn error' : String(errorMessage)
  return {
    outcome: 'non_blocking_error',
    failedToRun: true,
    errorMessage: msg,
    stderrForUser: nonBlocking(`hook 启动失败（failed to run）：${msg}`),
  }
}

/** 超时的 outcome */
export function timeoutOutcome(command, timeoutSec) {
  const cmd = command || 'hook'
  const secText = timeoutSec === undefined || timeoutSec === null ? '?' : String(timeoutSec)
  return {
    outcome: 'non_blocking_error',
    timedOut: true,
    stderrForUser: nonBlocking(`hook 命令 ${cmd} 超时（timed out after ${secText}s），已终止`),
  }
}
