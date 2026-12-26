// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows（@howardsong/xx-style-workflows）· src/config.mjs
// 职责：找到仓库根 + 读并校验仓库根的 .xx-workflow.json（最小检查点清单）。
//
// 约定：
//   · 仓库根 = 从会话 workspace 向上（含自身）找第一个含 .git 的目录；找不到则把会话 workspace 自身当根。
//     「项目级」只认仓库根，不认子目录级声明。
//   · 声明文件 = <仓库根>/.xx-workflow.json；**缺省关**——没有该文件 = 本插件对该会话零行为。
//   · 最简 schema（先只支持 read / cmd 两种判据）：
//       {
//         "enabled": true,
//         "workflow": [
//           { "id": "read-readme", "title": "先读 README", "doneWhen": { "read": "README.md" } },
//           { "id": "run-tests",   "title": "测试退出码 0", "doneWhen": { "cmd": "node --test" } }
//         ]
//       }
//   · 解析失败/非法步骤 = 丢弃该步并给 warning（不抛错、不炸宿主）；enabled 不是 true = 关。
import fs from 'node:fs'
import path from 'node:path'

export const PLUGIN_NAME = 'xx-style-workflows'
export const WORKFLOW_FILE = '.xx-workflow.json'
const REPO_PARENT_LIMIT = 64

function hasGitEntry(dir, io) {
  try {
    return io.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

/** 从 startDir 向上（含自身）找第一个含 .git 的目录；找不到返回 startDir 的绝对路径。无 startDir 返回 null。 */
export function findRepoRoot(startDir, io = fs) {
  if (typeof startDir !== 'string' || startDir === '') return null
  const start = path.resolve(startDir)
  let cur = start
  for (let i = 0; i < REPO_PARENT_LIMIT; i++) {
    if (hasGitEntry(cur, io)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) break
    cur = parent
  }
  return start
}

/** 归一化路径键（跨分隔符、Windows 大小写不敏感）。 */
export function normKey(p) {
  return String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/** 校验已解析的配置对象 → { enabled, workflow, warnings }（纯函数）。 */
export function parseWorkflowConfig(raw) {
  const warnings = []
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { enabled: false, workflow: [], warnings: ['配置不是对象'] }
  }
  if (raw.enabled !== true) {
    return { enabled: false, workflow: [], warnings: [] }
  }
  const list = Array.isArray(raw.workflow) ? raw.workflow : []
  if (list.length === 0) warnings.push('workflow 为空或不是数组，无有效步骤 → 按关闭处理')
  const seen = new Set()
  const workflow = []
  for (let i = 0; i < list.length; i++) {
    const s = list[i]
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      warnings.push(`workflow[${i}] 不是对象，已忽略`)
      continue
    }
    const id = typeof s.id === 'string' ? s.id.trim() : ''
    if (!id) {
      warnings.push(`workflow[${i}] 缺 id，已忽略`)
      continue
    }
    if (seen.has(id)) {
      warnings.push(`workflow[${i}] id 重复（${id}），已忽略`)
      continue
    }
    const doneWhen = s.doneWhen
    if (!doneWhen || typeof doneWhen !== 'object' || Array.isArray(doneWhen)) {
      warnings.push(`步骤 ${id} 缺 doneWhen，已忽略`)
      continue
    }
    const hasRead = typeof doneWhen.read === 'string' && doneWhen.read.trim() !== ''
    const hasCmd = typeof doneWhen.cmd === 'string' && doneWhen.cmd.trim() !== ''
    if (hasRead === hasCmd) {
      warnings.push(`步骤 ${id} 的 doneWhen 必须恰有 read 或 cmd 之一（先只支持这两种判据），已忽略`)
      continue
    }
    seen.add(id)
    const title = typeof s.title === 'string' && s.title.trim() !== '' ? s.title.trim() : id
    workflow.push({ id, title, doneWhen: hasRead ? { read: doneWhen.read.trim() } : { cmd: doneWhen.cmd.trim() } })
  }
  const dropped = list.length - workflow.length
  if (dropped > 0) warnings.push(`共 ${list.length} 条步骤，有效 ${workflow.length} 条，丢弃 ${dropped} 条`)
  return { enabled: workflow.length > 0, workflow, warnings }
}

/** 读 <repoRoot>/.xx-workflow.json → { file, present, enabled, workflow, warnings }（永不抛错）。 */
export function loadWorkflowConfig(repoRoot, io = fs) {
  const file = path.join(repoRoot, WORKFLOW_FILE)
  let text
  try {
    text = io.readFileSync(file, 'utf8')
  } catch {
    return { file, present: false, enabled: false, workflow: [], warnings: [] }
  }
  let raw
  try {
    raw = JSON.parse(String(text).replace(/^\uFEFF/, ''))
  } catch (e) {
    return { file, present: true, enabled: false, workflow: [], warnings: [`解析失败：${e?.message ?? e}`] }
  }
  return { file, present: true, ...parseWorkflowConfig(raw) }
}
