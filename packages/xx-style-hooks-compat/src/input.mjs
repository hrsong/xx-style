// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * input.mjs — 组装发送到 hook 子进程 stdin 的事件输入 JSON（snake_case 协议字段）。
 *
 * 公共底座为 session_id / transcript_path / cwd；可选字段仅在调用方给值时落键。
 */

/** 公共底座字段；可选键给了才落键 */
export function baseHookInput({ sessionId, transcriptPath, cwd, permissionMode, agentId, agentType } = {}) {
  const o = {
    session_id: sessionId,
    transcript_path: transcriptPath,
    cwd,
  }
  if (agentId !== undefined) o.agent_id = agentId
  if (agentType !== undefined) o.agent_type = agentType
  if (permissionMode !== undefined) o.permission_mode = permissionMode
  return o
}

/** PreToolUse 事件输入 */
export function preToolUseInput(base, exec) {
  return {
    ...base,
    hook_event_name: 'PreToolUse',
    tool_name: exec?.name,
    tool_input: exec?.arguments ?? {},
    tool_use_id: exec?.callId,
  }
}

/** PostToolUse 事件输入 */
export function postToolUseInput(base, exec, resultView) {
  const o = {
    ...base,
    hook_event_name: 'PostToolUse',
    tool_name: exec?.name,
    tool_input: exec?.arguments ?? {},
    tool_use_id: exec?.callId,
  }
  if (resultView !== undefined) o.tool_response = resultView
  return o
}

/** PostToolUseFailure 事件输入（带中断与超时标记） */
export function postToolUseFailureInput(base, exec, failure = {}) {
  return {
    ...base,
    hook_event_name: 'PostToolUseFailure',
    tool_name: exec?.name,
    tool_input: exec?.arguments ?? {},
    tool_use_id: exec?.callId,
    error: failure?.message ?? '',
    error_type: failure?.errorName ?? null,
    is_interrupt: failure?.isInterrupt === true,
    is_timeout: failure?.isTimeout === true,
  }
}

/** PermissionRequest 事件输入 */
export function permissionRequestInput(base, exec) {
  return {
    ...base,
    hook_event_name: 'PermissionRequest',
    tool_name: exec?.name,
    tool_input: exec?.arguments ?? {},
    tool_use_id: exec?.callId,
  }
}

/** Stop 事件输入；last_assistant_message 缺省时不落键 */
export function stopInput(base, { stopHookActive = false, lastAssistantMessage } = {}) {
  const o = {
    ...base,
    hook_event_name: 'Stop',
    stop_hook_active: stopHookActive,
  }
  if (lastAssistantMessage !== undefined) o.last_assistant_message = lastAssistantMessage
  return o
}

/** 从内容块数组（或字符串）提取纯文本，块间以换行拼接 */
export function extractTextFromBlocks(blocks) {
  if (blocks === undefined || blocks === null) return ''
  if (typeof blocks === 'string') return blocks
  if (!Array.isArray(blocks)) {
    if (typeof blocks === 'object' && Array.isArray(blocks.content)) return extractTextFromBlocks(blocks.content)
    return ''
  }
  const parts = []
  for (const b of blocks) {
    if (typeof b === 'string') parts.push(b)
    else if (b && typeof b === 'object' && typeof b.text === 'string' && (b.type === undefined || b.type === 'text')) parts.push(b.text)
  }
  return parts.join('\n')
}

/** SubagentStop 事件输入 */
export function subagentStopInput(base, info = {}) {
  const o = {
    ...base,
    hook_event_name: 'SubagentStop',
    agent_id: info?.id,
    agent_transcript_path: '',
  }
  if (info?.lastAssistantMessage !== undefined) {
    o.last_assistant_message = extractTextFromBlocks(info.lastAssistantMessage)
  }
  return o
}

/** SubagentStart 事件输入 */
export function subagentStartInput(base, info = {}) {
  return {
    ...base,
    hook_event_name: 'SubagentStart',
    agent_id: info?.id,
    agent_type: info?.provider,
  }
}

/** SessionStart 事件输入 */
export function sessionStartInput(base, source) {
  return {
    ...base,
    hook_event_name: 'SessionStart',
    source,
  }
}

/** SessionEnd 事件输入（reason 缺省 other） */
export function sessionEndInput(base, reason) {
  return {
    ...base,
    hook_event_name: 'SessionEnd',
    reason: reason === undefined || reason === null ? 'other' : reason,
  }
}

/** 序列化为 JSON 字符串（runner 负责再加换行） */
export function serializeHookInput(input) {
  return JSON.stringify(input)
}
