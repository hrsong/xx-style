// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * plan-mode.mjs — EnterPlanMode / ExitPlanMode 两个接口位工具（候 M3 接入）。
 *
 * 目前 execute 统一返回带 "pending M3" 的错误对象（不假装成功）；schema 与描述按最终形态给出。
 */
import { declareSideEffects } from './metadata.mjs'
import { textBlocks } from './util.mjs'

export const ENTER_PLAN_MODE_TOOL_NAME = 'EnterPlanMode'
export const EXIT_PLAN_MODE_TOOL_NAME = 'ExitPlanMode'

export const ENTER_PLAN_MODE_PROMPT = `在开始一项非平凡的实现任务前，使用 EnterPlanMode 进入计划模式：先只读调研代码库与需求，形成实现方案并交由用户确认。只做简单改动、用户已经给出明确步骤、或不需要用户拍板时，不要进入计划模式——直接动手或先派一个子代理（agent）调研即可。进入计划模式后不要修改文件，方案完成后用 ExitPlanMode 提交。`

export const EXIT_PLAN_MODE_PROMPT = `当你已处于计划模式、并把计划文件写好或方案已就绪时，使用 ExitPlanMode 提交给用户审批：说明要执行的步骤与涉及的文件，供用户决定是否开始实现。该工具没有 plan 入参，计划正文写在对话或计划 file 中；提交后等待用户批准再动手。`

const PENDING_MESSAGE = '该工具接口位尚未接入（pending M3）：请等待权限/计划模式接线完成后再调用。'

function pendingResult() {
  return { error: PENDING_MESSAGE }
}

export function defineEnterPlanMode() {
  return {
    name: ENTER_PLAN_MODE_TOOL_NAME,
    description: '进入计划模式（只读调研并制定实现方案，待用户批准后再动手）。',
    prompt: ENTER_PLAN_MODE_PROMPT,
    parameters: {
      type: 'object',
      properties: {},
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        const text = value && typeof value.error === 'string' && value.error ? value.error : PENDING_MESSAGE
        return textBlocks(text)
      },
    },
    async execute() {
      return pendingResult()
    },
  }
}

export function defineExitPlanMode() {
  return {
    name: EXIT_PLAN_MODE_TOOL_NAME,
    description: '离开计划模式：提交当前方案与涉及的文件供用户审批。',
    prompt: EXIT_PLAN_MODE_PROMPT,
    parameters: {
      type: 'object',
      additionalProperties: true,
      properties: {
        allowedPrompts: {
          type: 'array',
          description: '请求预先批准的提示/操作清单：每项说明允许的工具（如 Bash）与用途。',
          items: {
            type: 'object',
            properties: {
              tool: { type: 'string', enum: ['Bash'], description: '允许本次计划执行期间使用的工具（当前仅支持 Bash）。' },
              prompt: { type: 'string', description: '该操作要做什么，供用户审批时参考。' },
            },
          },
        },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        const text = value && typeof value.error === 'string' && value.error ? value.error : PENDING_MESSAGE
        return textBlocks(text)
      },
    },
    async execute() {
      return pendingResult()
    },
  }
}

/** M6 副作用声明：Enter 只读；Exit 不写盘但会改变流程状态（readOnly=false） */
export function planModeMetadata() {
  return {
    [ENTER_PLAN_MODE_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'none',
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      compatAnchor: 'tool-spec:EnterPlanMode',
      note: '只切换/请求计划模式，接口位阶段无副作用',
    }),
    [EXIT_PLAN_MODE_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'none',
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      compatAnchor: 'tool-spec:ExitPlanMode',
      note: '提交计划并请求离开计划模式，非只读',
    }),
  }
}
