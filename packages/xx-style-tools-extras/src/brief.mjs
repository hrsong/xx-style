// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * brief.mjs — SendUserMessage 工具：向用户发送一条消息（支持 Markdown 与附件）。
 *
 * 附件路径支持 ~ 展开与相对会话工作目录解析；缺失或非常规文件时在 execute 内返回 error 对象，
 * inspectAttachmentList 为可单独调用的校验入口（异常抛穿）。
 */
import * as fs from 'node:fs'
import { declareSideEffects } from './metadata.mjs'
import { attachmentPath, textBlocks } from './util.mjs'

export const BRIEF_TOOL_NAME = 'SendUserMessage'

const IMAGE_RE = /\.(png|jpe?g|gif|webp|bmp|svg|ico)$/i

export const parameters = {
  type: 'object',
  properties: {
    message: { type: 'string', description: '发给用户的消息正文（支持 Markdown）' },
    status: {
      type: 'string',
      enum: ['normal', 'proactive'],
      description: "消息状态：'normal' 为普通回复或进度更新，'proactive' 为主动汇报或待决策事项",
    },
    attachments: {
      type: 'array',
      items: { type: 'string' },
      description: '要随消息附上的本地文件路径列表（相对路径按会话工作目录解析）',
    },
  },
  required: ['message', 'status'],
}

export const outputSchema = {
  type: 'object',
  properties: {
    message: { type: 'string' },
    status: { type: 'string' },
    sentAt: { type: 'string' },
    attachments: { type: 'array' },
    error: { type: 'string' },
  },
}

const PROMPT = `向用户发送一条消息（SendUserMessage），让用户在对话里直接看到你的输出。
- Markdown works in \`message\`：message 承载正文，可使用标题、列表与代码块。
- status 只有两个取值：'normal' 表示普通回复/进度说明；'proactive' 表示你主动汇报刚完成的事项或需要用户决策的问题。
- \`attachments\` accepts file paths：可选，传本地文件的路径（绝对路径，或相对当前会话工作目录的路径）；图片文件会以 isImage 标记。
- 执行后返回 message、sentAt 与附件元数据；附件缺失或不是常规文件时返回 error，不会发送成功。`

/** 单个附件条目 → 元数据；不合规直接抛错（文案供模型读） */
function attachmentMeta(entry, baseDir) {
  if (typeof entry !== 'string' || !entry.trim()) {
    throw new Error('附件路径必须是非空字符串（invalid attachment path）')
  }
  const located = attachmentPath(entry, baseDir)
  if (!fs.existsSync(located)) {
    throw new Error(`附件不存在（does not exist / not found）：${entry}（解析路径 ${located}）`)
  }
  const info = fs.statSync(located)
  if (!info.isFile()) {
    throw new Error(`附件不是常规文件（not a regular file，是 directory 或特殊文件）：${entry}（解析路径 ${located}）`)
  }
  return { path: located, size: info.size, isImage: IMAGE_RE.test(located) }
}

/** 校验附件路径；异常直接抛给调用方（validate 入口） */
export function inspectAttachmentList(requested, baseDir) {
  const entries = Array.isArray(requested) ? requested : []
  const resolved = []
  for (const entry of entries) resolved.push(attachmentMeta(entry, baseDir))
  return { ok: true, resolved }
}

/** 解析附件为元数据数组（不抛版：返回 {error} 或 {attachments}） */
export function resolveAttachments(rawPaths, cwd) {
  try {
    const v = inspectAttachmentList(rawPaths, cwd)
    return { attachments: v.resolved }
  } catch (e) {
    return { error: String(e?.message ?? e) }
  }
}

/** SendUserMessage 执行核心：无附件直返，附件经校验后带元数据返回 */
export async function sendUserMessage(args, exec) {
  const a = args && typeof args === 'object' ? args : {}
  const cwd = exec?.agent?.session?.cwd ?? process.cwd()
  const rawAttachments = Array.isArray(a.attachments) ? a.attachments : []
  let attachments = []
  if (rawAttachments.length > 0) {
    const r = resolveAttachments(rawAttachments, cwd)
    if (r.error) return { error: r.error }
    attachments = r.attachments
  }
  return {
    message: a.message ?? '',
    status: a.status ?? 'normal',
    sentAt: new Date().toISOString(),
    attachments,
  }
}

export function renderResult(value) {
  const v = value && typeof value === 'object' ? value : {}
  if (typeof v.error === 'string' && v.error) {
    return `消息发送失败：${v.error}`
  }
  const n = Array.isArray(v.attachments) ? v.attachments.length : 0
  const attachLine = n > 0 ? `；附件 ${n} 个 attachment(s)：${v.attachments.map((x) => x.path ?? x).join(', ')}` : ''
  return `消息已发送给用户（message delivered / sent），状态：${v.status ?? 'normal'}${attachLine}`
}

export function defineBrief() {
  return {
    name: BRIEF_TOOL_NAME,
    description: '向用户发送一条可见消息（支持 Markdown 与本地附件），用于汇报进度、结论或待决策事项。',
    prompt: PROMPT,
    parameters,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return textBlocks(renderResult(value))
      },
    },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      return sendUserMessage(args, exec)
    },
  }
}

export function briefMetadata() {
  return {
    [BRIEF_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'none',
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      compatAnchor: 'tool-spec:SendUserMessage',
      note: '只读附件元数据并向用户发送消息，不修改工作区文件',
    }),
  }
}
