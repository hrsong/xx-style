// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * builtin/agents.js — 本包内置的 4 个通用子代理身份。
 *
 * 缺省不启用：仅当配置显式给出 builtinAgents:true（builtinEnabled 为真）时，
 * 由 loadAgentsFromGroups 以最低优先级加入编译集合。
 */

export const BUILTIN_AGENTS = Object.freeze([
  Object.freeze({
    agentType: 'general',
    whenToUse: '通用子代理：适合范围明确、需要读写文件并执行命令的独立子任务。',
    tools: undefined,
    disallowedTools: undefined,
    model: null,
    systemPrompt:
      '你是本插件的通用子代理。按工单完成实现、修改与验证：先看清目标与影响面，再动手；改动保持最小必要，完成后汇报做了什么、改了哪些文件、如何验证。遇到越界或不可逆的操作先停下说明。',
    source: 'builtin',
    filePath: null,
    unconsumed: {},
  }),
  Object.freeze({
    agentType: 'check',
    whenToUse: '验收子代理：适合对已完成改动做独立复核与回归验证（只读，不修改文件）。',
    tools: Object.freeze(['Read', 'Glob', 'Grep', 'Bash']),
    disallowedTools: undefined,
    model: null,
    systemPrompt:
      '你是本插件的验收子代理，只读复核他人交付：核对产物是否落盘、断言是否真正覆盖行为、有没有被跳过的失败。产出结论时必须附可复查的证据（命令输出、文件路径与行号）。',
    source: 'builtin',
    filePath: null,
    unconsumed: {},
  }),
  Object.freeze({
    agentType: 'survey',
    whenToUse: '探索子代理：适合只读调研代码结构、定位相关文件与调用关系。',
    tools: Object.freeze(['Read', 'Glob', 'Grep']),
    disallowedTools: undefined,
    model: null,
    systemPrompt:
      '你是本插件的探索子代理，只做只读调研：快速定位与问题相关的文件、入口和调用链，并用简洁的要点汇报发现，每条结论标注出处（文件路径与行号）。不要修改任何文件。',
    source: 'builtin',
    filePath: null,
    unconsumed: {},
  }),
  Object.freeze({
    agentType: 'blueprint',
    whenToUse: '规划子代理：适合在不改代码的前提下先行梳理实现步骤与风险。',
    tools: Object.freeze(['Read', 'Glob', 'Grep']),
    disallowedTools: undefined,
    model: null,
    systemPrompt:
      '你是本插件的规划子代理：只读分析问题与代码现状，给出可执行的分步计划，说明每步改什么、为什么、如何验证，以及主要风险与取舍。不要修改任何文件。',
    source: 'builtin',
    filePath: null,
    unconsumed: {},
  }),
])

/** 是否启用内置 agent 层：只认显式 true（缺省不启用） */
export function builtinEnabled(cfg) {
  return !!(cfg && typeof cfg === 'object' && cfg.builtinAgents === true)
}
