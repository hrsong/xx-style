// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-commands-skills/src/migrate-tool.mjs — xx-style_migrate 工具 + 冲突提醒取文
 *
 * 切换隐藏目录格式时可勾选「迁移」；不冲突直接搬，**冲突在对话中向用户提出并询问处理方式**
 * （「毕竟我们是 ai」）。冲突 = 新档已有同名文件——懒迁移不覆盖，只登记在 pendingMigrate.conflicts。
 *
 * 两个面：
 *   1. defaultMigrateNotice()：pre-step 每轮取一段冲突清单文本（conflicts 非空且提醒次数 < MIGRATE_REMIND_MAX），
 *      取到即提醒计数 +1。≥3 次不再注（防每轮刷屏；用户随时可让模型直接调本工具）。
 *   2. xx-style_migrate 工具：{ file, action:'keep-new'|'overwrite'|'keep-both' }。模型只给登记里的 file 名与动作，
 *      **路径一律取登记记录**（不信模型给的路径）；执行走 home.mjs applyMigrateDecision（overwrite 先备份新档）。
 */

import {
  MIGRATE_REMIND_MAX,
  applyMigrateDecision,
  bumpMigrateReminded,
  migrateNoticeText,
  readPendingMigrate,
} from './home.mjs'

export const MIGRATE_TOOL_NAME = 'xx-style_migrate'

/** 取本轮该注入模型的冲突清单（无冲突 / 已达提醒上限 → ''）。取到非空即计数 +1。 */
export function defaultMigrateNotice(opts = {}) {
  let pending = null
  try {
    pending = readPendingMigrate(opts)
  } catch {
    return ''
  }
  if (!pending || !pending.conflicts?.length) return ''
  if ((pending.reminded ?? 0) >= MIGRATE_REMIND_MAX) return ''
  const text = migrateNoticeText(pending)
  if (text) bumpMigrateReminded(opts)
  return text
}

export const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['file', 'action'],
  properties: {
    file: {
      type: 'string',
      description: '冲突清单里的文件标识，原样照抄（如 agents/reviewer.md，或 memory/…→AGENTS.md 这样的记忆文件改名项）。',
    },
    action: {
      type: 'string',
      enum: ['keep-new', 'overwrite', 'keep-both'],
      description:
        "keep-new = 保留新档现有文件，丢弃旧档版本；overwrite = 用旧档文件覆盖新档（新档原文件先备份为 .before-migrate）；keep-both = 两个都留，旧档另存为 .from-<旧档名>。先向用户确认再执行。对「项目根记忆文件」这类待问项（目标尚不存在）：overwrite = 搬过去（项目根新增一个可见文件），keep-new = 不搬。",
    },
  },
}

const outputSchema = {
  type: 'object',
  additionalProperties: true,
  required: ['ok', 'file'],
  properties: {
    ok: { type: 'boolean' },
    file: { type: 'string' },
    action: { type: 'string' },
    error: { type: 'string' },
  },
}

const DESCRIPTION = '解决一次配置目录切换（如兼容配置档 → .zcode 档）留下的文件冲突：保留新档 / 用旧档覆盖 / 两者并存'

const PROMPT = `A profile switch (for example .claude to .zcode) migrated content files lazily. Files that already existed in the new profile were NOT overwritten and are listed in the "[xx-style 迁移]" notice.

For each listed file, ask the user with ask_user_question which they want, then call this tool once per file with the exact \`file\` label from the notice:
- \`keep-new\`: keep the new profile's file, drop the old one.
- \`overwrite\`: replace the new profile's file with the old profile's version (the new one is backed up first as .before-migrate).
- \`keep-both\`: keep both; the old version is saved next to it with a .from-<profile> suffix.

Never guess a file label that is not in the notice, and never act before the user answers.

A second group in the notice lists project-root memory files (for example a CLAUDE.md at the project root that the new profile would read as AGENTS.md). Those were NOT migrated because doing so adds a visible file at the project root. Ask the user whether to copy it (\`overwrite\`) or leave it (\`keep-new\`).`

/** execute 主体（路径只取登记记录）。 */
export async function migrateExecute(args, exec) {
  const cwd = exec?.agent?.session?.cwd ?? process.cwd()
  const { file, action } = args ?? {}
  if (typeof file !== 'string' || file === '') {
    return { ok: false, file: '', error: 'file 必须是冲突清单里的文件标识' }
  }
  const pending = readPendingMigrate()
  const hit = pending?.conflicts?.find((c) => c.file === file)
  if (!hit) {
    return { ok: false, file, error: '该文件不在冲突清单里（清单以「[xx-style 迁移]」提醒为准；可能已处理完）' }
  }
  const r = applyMigrateDecision(hit.kind, file, action)
  if (!r.ok) return { ok: false, file, action, error: r.error }
  return { ok: true, file, action, cwd }
}

function render(_args, value) {
  if (!value?.ok) return [{ type: 'text', text: `xx-style 迁移：处理失败（${value?.file ?? '?'}）：${value?.error ?? '未知错误'}` }]
  const label = { 'keep-new': '保留新档', overwrite: '已用旧档覆盖（新档原文件已备份）', 'keep-both': '两者并存（旧档另存）' }[value.action] ?? value.action
  return [{ type: 'text', text: `xx-style 迁移：${value.file} → ${label}` }]
}

export function defineMigrateTool() {
  return {
    name: MIGRATE_TOOL_NAME,
    description: DESCRIPTION,
    prompt: PROMPT,
    parameters,
    output: { schema: outputSchema, render },
    isConcurrencySafe() {
      return false // 改文件；逐条串行
    },
    execute: migrateExecute,
  }
}

/**
 * xx-style_migrate 会改文件（覆盖/另存/搬到项目根）。某会话连 write/edit 都看不到（只读席：
 * preset 行层已把它们裁掉），就不该看到本工具。判据同 tools-extras 的 notebookEditAdmittedFor；
 * 两判据分属两个包、十包之间不互相 import（同源拷贝纪律），故复制一份最小判据。
 * 判不出（拿不到 agent、tools.view 抛错）⇒ 放行（保持原有行为）。
 *
 * @param visible 该 agent 可见的工具名集合（tools.view(agent).visible 的键）
 * @returns 是否让 xx-style_migrate 参与本步
 */
export function migrateAdmittedFor(visible) {
  return visible.has('edit') || visible.has('write')
}

/** 注册到宿主（ctx.tools.register；缺席或失败 → null，不影响 M5 其余面）。返回 disposer。
 *  注意：M5 的 inject 必须含 'tools'——cordis 未经 inject 访问 ctx.tools 会抛
 *  `cannot get property "tools" without inject`，且抛在 try 之外会中断 apply（宿主行为）。 */
export function registerMigrateTool(ctx) {
  try {
    const tools = ctx?.tools
    if (!tools || typeof tools.register !== 'function') return null
    // 步级激活条件——按发起本步的 agent 的工具视图判（宿主注册选项 when，与 tools-extras 的 NotebookEdit 同法）
    const migrateWhen = (context) => {
      try {
        const agent = context?.agent
        if (!agent || typeof tools.view !== 'function') return true
        return migrateAdmittedFor(tools.view(agent).visible)
      } catch {
        return true
      }
    }
    const d = tools.register(defineMigrateTool(), { when: migrateWhen })
    return typeof d === 'function' ? d : null
  } catch (e) {
    console.warn(`[xx-style_migrate] 工具注册失败（冲突仍可由对话处理）：${e?.message ?? e}`)
    return null
  }
}
