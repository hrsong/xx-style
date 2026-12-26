// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * structured-output.mjs — StructuredOutput 工具：把结构化结果作为工具入参原样交回。
 *
 * 缺省不注册（门控 structuredOutput:true 才启用）；createStructuredOutputTool(schema) 提供
 * 按 JSON Schema 根/必填属性检查的工厂版本，并如实标注 ajvGap（未接入完整 JSON Schema 校验器）。
 */
import { declareSideEffects } from './metadata.mjs'
import { textBlocks } from './util.mjs'

export const STRUCTURED_OUTPUT_TOOL_NAME = 'StructuredOutput'

export const parameters = {
  type: 'object',
  properties: {
    result: { type: 'object', description: '符合调用方给定 JSON Schema 的结构化结果对象' },
  },
  additionalProperties: true,
}

export const outputSchema = {
  type: 'object',
  properties: {},
  additionalProperties: true,
}

function assertPlainObject(value, where) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    const kind = value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value
    throw new Error(`${where} 需要 JSON 对象（JSON object）入参，收到 ${kind}；请传入符合 schema 的对象`)
  }
}

async function structuredOutputExecute(args) {
  if (args === null || typeof args !== 'object' || Array.isArray(args)) {
    throw new Error('StructuredOutput 需要 JSON 对象（JSON object）入参；数组、字符串或 null 不允许')
  }
  return args
}

function renderResult(value) {
  return `结构化输出已提供（structured output ok / success）：${JSON.stringify(value)}`
}

export function defineStructuredOutput() {
  return {
    name: STRUCTURED_OUTPUT_TOOL_NAME,
    description: '以结构化结果结束本轮：把符合约定 JSON Schema 的对象原样交回调用方（passthrough）。',
    prompt:
      '调用 StructuredOutput 提交结构化结果：入参必须是一个 JSON 对象（object），字段与类型遵循调用方给出的 JSON Schema；工具会把该对象原样交回。',
    parameters,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return textBlocks(renderResult(value))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args) {
      return structuredOutputExecute(args)
    },
  }
}

/** 按给定 JSON Schema 构造工具：根必须是 object；检查必填属性；ajvGap:true 如实标注校验缺口 */
export function createStructuredOutputTool(jsonSchema) {
  if (!jsonSchema || typeof jsonSchema !== 'object' || Array.isArray(jsonSchema) || jsonSchema.type !== 'object') {
    return {
      error: 'StructuredOutput 需要对象根 JSON Schema（root schema must be an object with type:"object"）',
    }
  }
  const required = Array.isArray(jsonSchema.required) ? jsonSchema.required.filter((k) => typeof k === 'string') : []
  const tool = {
    name: STRUCTURED_OUTPUT_TOOL_NAME,
    description: '以结构化结果结束本轮：入参须为符合给定 JSON Schema 的 JSON 对象。',
    prompt: '按调用方提供的 JSON Schema 填写一个 JSON 对象并传给 StructuredOutput；必填属性必须齐全。',
    parameters: jsonSchema,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return textBlocks(renderResult(value))
      },
    },
    async execute(args) {
      if (args === null || typeof args !== 'object' || Array.isArray(args)) {
        throw new Error('StructuredOutput 需要 JSON 对象（JSON object）入参；数组、字符串或 null 不允许')
      }
      for (const key of required) {
        if (!Object.hasOwn(args, key)) {
          throw new Error(`StructuredOutput 缺少必填属性 "${key}"（required property "${key}" is missing）`)
        }
      }
      return args
    },
  }
  return { error: undefined, tool, ajvGap: true }
}

/** 单条声明（直接返回 declareSideEffects 产物：index.sideEffectRegistry 以 registry.StructuredOutput = ... 挂入） */
export function structuredOutputMetadata() {
  return declareSideEffects({
    sideEffectScope: 'none',
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    compatAnchor: 'tool-spec:StructuredOutput',
    note: '仅把结构化结果原样交回调用方，不写盘不改状态',
  })
}

export { renderResult, structuredOutputExecute }
