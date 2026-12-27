// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * subagent-notes.mjs — 子代理会话的 Notes 与环境块 section 接线（只对子会话渲染）。
 *
 * 判定：context.agent.session.header.parentSession 在场即子代理会话；父会话返回空串不注入。
 */
import * as os from 'node:os'
import path from 'node:path'
import { SUBAGENT_NOTES, VERIFIER_DISCIPLINE, isVerifierSubagent } from './subagent-system.mjs'

export const SUBAGENT_NOTES_SECTION = 'xx-style/subagent-notes'
const SECTION_ORDER = 60

/** 环境块：首行标题 + 工作目录 / 平台 / 系统版本 / 日期 */
export function envBlock(cwd) {
  const dir = path.resolve(typeof cwd === 'string' && cwd ? cwd : process.cwd())
  const d = new Date()
  const date = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return [
    '## Runtime environment',
    `- Working directory: ${dir}`,
    `- Platform: ${process.platform}`,
    `- OS version: ${os.release()}`,
    `- Date: ${date}`,
  ].join('\n')
}

/** 注册子代理 Notes 段；ctx 无 systemPrompt.section 时返回 null（不抛） */
export function wireSubagentNotes(ctx) {
  if (!ctx || typeof ctx !== 'object') return null
  let sp
  try {
    sp = ctx.systemPrompt
  } catch {
    return null
  }
  if (!sp || typeof sp.section !== 'function') return null
  const spec = {
    name: SUBAGENT_NOTES_SECTION,
    order: SECTION_ORDER,
    text(context) {
      const header = context?.agent?.session?.header
      if (!header || !header.parentSession) return ''
      const cwd = context?.agent?.session?.cwd
      // 验收子席（descriptor.label/name 含 accept/verify/验收，或工单开头以验收身份自述）追加专用纪律段；其余子席零变化
      const extra = isVerifierSubagent(context) ? `\n\n${VERIFIER_DISCIPLINE}` : ''
      return `${SUBAGENT_NOTES}${extra}\n\n${envBlock(cwd)}`
    },
  }
  let dispose = null
  try {
    dispose = sp.section(spec)
  } catch {
    return null
  }
  return {
    name: SUBAGENT_NOTES_SECTION,
    order: SECTION_ORDER,
    dispose: typeof dispose === 'function' ? dispose : () => {},
  }
}
