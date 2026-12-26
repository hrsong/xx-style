// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * meta.mjs — 钩子兼容层的事件元数据表（已支持 9 类 / 未覆盖 18 类：6 + 12）。
 *
 * 事件名与字段名保持与兼容风格钩子协议格式兼容；本表只做本插件自己的能力声明与白名单。
 */

export const SOURCE_EVENT = Object.freeze({
  PRE_TOOL_USE: 'PreToolUse',
  POST_TOOL_USE: 'PostToolUse',
  POST_TOOL_USE_FAILURE: 'PostToolUseFailure',
  PERMISSION_REQUEST: 'PermissionRequest',
  STOP: 'Stop',
  SUBAGENT_STOP: 'SubagentStop',
  SUBAGENT_START: 'SubagentStart',
  SESSION_START: 'SessionStart',
  SESSION_END: 'SessionEnd',
})

/** 各事件普通 stdout 的去向：toModel=进模型上下文；transcript=仅记转录/台账；none=不承载 */
export const STDOUT_SEMANTICS = Object.freeze({
  PreToolUse: 'transcript',
  PostToolUse: 'transcript',
  PostToolUseFailure: 'transcript',
  PermissionRequest: 'none',
  Stop: 'transcript',
  SubagentStop: 'transcript',
  SubagentStart: 'toModel',
  SessionStart: 'toModel',
  SessionEnd: 'none',
})

/** 支持的 9 类事件：名称 → 元数据（阻断型、stdout 去向、对应宿主事件位） */
export const PHASE1_EVENTS = Object.freeze({
  PreToolUse: Object.freeze({ blocking: true, stdoutSemantics: STDOUT_SEMANTICS.PreToolUse, host: 'tools/pre-execute' }),
  PostToolUse: Object.freeze({ blocking: false, stdoutSemantics: STDOUT_SEMANTICS.PostToolUse, host: 'tools/post-execute' }),
  PostToolUseFailure: Object.freeze({ blocking: false, stdoutSemantics: STDOUT_SEMANTICS.PostToolUseFailure, host: 'tools/post-execute' }),
  PermissionRequest: Object.freeze({ blocking: true, stdoutSemantics: STDOUT_SEMANTICS.PermissionRequest, host: 'tools/pre-execute' }),
  Stop: Object.freeze({ blocking: true, stdoutSemantics: STDOUT_SEMANTICS.Stop, host: 'agent/turn-stopping' }),
  SubagentStop: Object.freeze({ blocking: true, stdoutSemantics: STDOUT_SEMANTICS.SubagentStop, host: 'subagent/end' }),
  SubagentStart: Object.freeze({ blocking: false, stdoutSemantics: STDOUT_SEMANTICS.SubagentStart, host: 'subagent/start' }),
  SessionStart: Object.freeze({ blocking: false, stdoutSemantics: STDOUT_SEMANTICS.SessionStart, host: 'agent/created' }),
  SessionEnd: Object.freeze({ blocking: false, stdoutSemantics: STDOUT_SEMANTICS.SessionEnd, host: 'agent/disposed + session/disposed' }),
})

/** 可把 exit 2 升级为阻断的事件（其余事件 exit 2 只告警） */
export const BLOCKING_EVENTS = Object.freeze(['PreToolUse', 'Stop', 'SubagentStop'])

/** 未覆盖的事件清单：6 类 + 12 类（合计 9 + 6 + 12 = 27） */
export const NOT_PHASE1 = Object.freeze({
  phase2: Object.freeze([
    'Notification',
    'UserPromptSubmit',
    'PreCompact',
    'TeammateIdle',
    'TaskCompleted',
    'InstructionsLoaded',
  ]),
  gapC: Object.freeze([
    'ConfigChange',
    'WorktreeCreate',
    'WorktreeRemove',
    'Elicitation',
    'ElicitationResult',
    'PermissionDenied',
    'PostCompact',
    'PromptSubmit',
    'ToolError',
    'SessionResume',
    'AgentStart',
    'AgentStop',
  ]),
})

/** 各事件输入/输出支持面说明（结构元数据，供诊断与文档生成） */
export const HOOK_FIELD_SUPPORT = Object.freeze({
  PreToolUse: Object.freeze({ input: ['tool_name', 'tool_input', 'tool_use_id'], output: ['permissionDecision', 'permissionDecisionReason', 'updatedInput', 'additionalContext'] }),
  PostToolUse: Object.freeze({ input: ['tool_name', 'tool_input', 'tool_use_id', 'tool_response'], output: ['additionalContext', 'updatedMCPToolOutput'] }),
  PostToolUseFailure: Object.freeze({ input: ['tool_name', 'tool_input', 'tool_use_id', 'error', 'error_type', 'is_interrupt', 'is_timeout'], output: ['additionalContext'] }),
  PermissionRequest: Object.freeze({ input: ['tool_name', 'tool_input', 'tool_use_id'], output: ['decision.behavior', 'decision.message', 'decision.updatedInput'] }),
  Stop: Object.freeze({ input: ['stop_hook_active', 'last_assistant_message'], output: ['decision', 'reason', 'continue', 'stopReason', 'systemMessage'] }),
  SubagentStop: Object.freeze({ input: ['agent_id', 'agent_transcript_path', 'last_assistant_message'], output: ['decision', 'reason', 'continue', 'stopReason'] }),
  SubagentStart: Object.freeze({ input: ['agent_id', 'agent_type'], output: ['additionalContext'] }),
  SessionStart: Object.freeze({ input: ['source'], output: ['additionalContext', 'systemMessage'] }),
  SessionEnd: Object.freeze({ input: ['reason'], output: [] }),
})
