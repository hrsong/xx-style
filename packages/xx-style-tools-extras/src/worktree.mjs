// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * worktree.mjs — EnterWorktree / ExitWorktree：为会话创建与退出 git worktree。
 *
 * 工作树落在 <repo>/兼容配置目录/worktrees/<slug 折叠名>，分支 worktree-<slug 折叠名>；
 * 基线优先取 origin/main 尖端（无则 HEAD）。退出 remove 前检查未提交改动（fail-closed），
 * discard_changes=true 才强制删除工作树与分支。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { declareSideEffects } from './metadata.mjs'
import { execGit, textBlocks } from './util.mjs'

export const ENTER_WORKTREE_TOOL_NAME = 'EnterWorktree'
export const EXIT_WORKTREE_TOOL_NAME = 'ExitWorktree'

export const ENTER_WORKTREE_PROMPT = `仅当用户明确提到 worktree（例如“在 worktree 里做”）时才调用 EnterWorktree：它会基于仓库当前基线创建一个独立 git 工作树，供本次任务隔离改动。普通的切分支、修 bug 或新功能请留在常规 git 流程里。注意：会话当前工作目录不会自动切换，返回的路径需要你后续自行进入。`

export const EXIT_WORKTREE_PROMPT = `退出由 EnterWorktree 创建的 worktree 会话。action='keep' 保留工作树目录与分支；action='remove' 询问删除，若工作树有未提交改动会拒绝（fail-closed），只有显式传 discard_changes=true 才强制丢弃并删除工作树及其分支。`

const sessions = new Map()

function flattenSlug(slug) {
  return String(slug ?? '').replace(/\//g, '+')
}

/** 分支名：worktree-<slug 中 / 换成 +> */
export const branchForWorktree = (slug) => 'worktree-' + String(slug ?? '').split('/').join('+')

const SLUG_TOO_LONG = 64
const SLUG_TRAVERSAL_SHAPES = [
  (s) => s.includes('..'),
  (s) => s.includes('\\'),
  (s) => s.startsWith('/'),
  (s) => s.includes('\0'),
]
const SLUG_CHARSET = /^[A-Za-z0-9._/-]+$/

/**
 * 工作树 slug 是否可用；可用返回 true，否则抛 Error（文案供模型直接读）。检查顺序：
 *  ① 必须是非空白字符串  ② ≤64 字符  ③ 不得含 ..、反斜杠、以 / 开头、NUL  ④ 只含字母数字与 . _ - /
 */
export function assertWorktreeSlugIsSafe(slug) {
  const fail = (text) => {
    throw new Error(text)
  }
  if (typeof slug !== 'string' || slug.trim() === '') {
    fail('worktree slug 不能为空（invalid slug：must not be empty）')
  }
  if (slug.length > SLUG_TOO_LONG) {
    fail(`worktree slug 超过长度上限 ${SLUG_TOO_LONG} 个字符（at most ${SLUG_TOO_LONG} characters）`)
  }
  if (SLUG_TRAVERSAL_SHAPES.some((shape) => shape(slug))) {
    fail('worktree slug 不得包含 .. 或路径穿越段（path traversal is not allowed / invalid slug）')
  }
  if (!SLUG_CHARSET.test(slug)) {
    fail('worktree slug 只允许字母、数字与 . _ - /（letters, digits and . _ - / only；illegal characters）')
  }
  return true
}

function sessionKey(session) {
  const id = session?.id ?? session?.sessionId
  if (typeof id === 'string' && id) return `id:${id}`
  return `cwd:${session?.cwd ?? process.cwd()}`
}

/** 清空会话 worktree 状态表（测试隔离用） */
export function _clearWorktreeSessions() {
  sessions.clear()
}

/** 数一行文本里有内容的行数（空白行不算） */
function nonBlankLineCount(text) {
  return text.split(/\r?\n/).reduce((n, oneLine) => (oneLine.trim() === '' ? n : n + 1), 0)
}

/**
 * 工作树相对基线提交的差异：{changedFiles 未提交改动条数, commits 基线之后的新提交数}。
 * 任何一步拿不到可信结果就返回 null（fail-closed）：没有基线、路径不是非空字符串、git status 失败。
 * rev-list 失败（如基线提交不存在）时 commits 记 0。
 */
export async function summarizeWorktreeDelta(dir, base) {
  const trustable = base && typeof dir === 'string' && dir !== ''
  if (!trustable) return null
  const folder = { cwd: dir }
  const porcelain = await execGit(['status', '--porcelain'], folder)
  if (porcelain.code !== 0) return null
  const listed = await execGit(['rev-list', '--count', 'HEAD', `^${base}`], folder)
  const commits = listed.code === 0 ? Number(listed.stdout.trim()) || 0 : 0
  return { changedFiles: nonBlankLineCount(porcelain.stdout), commits }
}

async function resolveBaseCommit(repoRoot) {
  const origin = await execGit(['rev-parse', '--verify', 'refs/remotes/origin/main'], { cwd: repoRoot })
  if (origin.code === 0 && origin.stdout.trim()) return origin.stdout.trim()
  const head = await execGit(['rev-parse', 'HEAD'], { cwd: repoRoot })
  if (head.code === 0 && head.stdout.trim()) return head.stdout.trim()
  return null
}

/** EnterWorktree 执行核心 */
export async function enterWorktree(args, exec) {
  const session = exec?.agent?.session ?? {}
  const cwd = typeof session.cwd === 'string' && session.cwd ? session.cwd : process.cwd()
  const key = sessionKey(session)
  if (sessions.has(key)) {
    return {
      error: `该会话已在 worktree 会话中（already in a worktree session）：${sessions.get(key).worktreePath}；请先 ExitWorktree`,
    }
  }

  const inside = await execGit(['rev-parse', '--is-inside-work-tree'], { cwd })
  if (inside.code !== 0 || inside.stdout.trim() !== 'true') {
    return { error: `当前目录不是 git 仓库，无法创建 worktree（not a git repository / cannot create worktree）：${cwd}` }
  }

  const rawName = args && typeof args.name === 'string' && args.name.trim() ? args.name.trim() : 'session'
  let slug
  try {
    assertWorktreeSlugIsSafe(rawName)
    slug = rawName
  } catch (e) {
    return { error: String(e?.message ?? e) }
  }

  const top = await execGit(['rev-parse', '--show-toplevel'], { cwd })
  const repoRoot = top.code === 0 && top.stdout.trim() ? top.stdout.trim() : cwd
  const flat = flattenSlug(slug)
  const branch = branchForWorktree(slug)
  const worktreePath = path.join(repoRoot, '.claude', 'worktrees', flat)

  const base = await resolveBaseCommit(repoRoot)
  if (!base) return { error: '无法解析仓库基线提交（cannot resolve HEAD or origin/main），worktree 未创建' }

  const added = await execGit(['worktree', 'add', '-b', branch, worktreePath, base], { cwd: repoRoot })
  if (added.code !== 0) {
    return { error: `创建 worktree 失败（git worktree add failed）：${(added.stderr || added.stdout || '').trim()}` }
  }

  sessions.set(key, {
    repoRoot,
    worktreePath,
    branch,
    slug,
    originalHead: base,
    originalCwd: cwd,
  })

  return {
    worktreePath,
    worktreeBranch: branch,
    slug,
    message: `Created worktree at ${worktreePath}（分支 ${branch}）。注意：宿主不会自动切换会话 cwd（an approximation：需你后续自行进入该目录）；退出请用 ExitWorktree。`,
  }
}

/** ExitWorktree 执行核心 */
export async function exitWorktree(args, exec) {
  const session = exec?.agent?.session ?? {}
  const key = sessionKey(session)
  const state = sessions.get(key)
  const action = args?.action === 'remove' ? 'remove' : args?.action === 'keep' ? 'keep' : args?.action
  if (!state) {
    return {
      action: action ?? 'none',
      message: `当前没有活动的 worktree 会话（No active worktree session / no-op）：无需退出，未做任何改变。`,
    }
  }
  if (action !== 'keep' && action !== 'remove') {
    return { error: `action 必须是 remove 或 keep（收到 ${String(action)}）` }
  }
  if (action === 'keep') {
    sessions.delete(key)
    return {
      action: 'keep',
      worktreePath: state.worktreePath,
      worktreeBranch: state.branch,
      message: `已退出 worktree 会话并保留工作树与分支（worktree preserved / kept intact）：${state.worktreePath}（${state.branch}）`,
    }
  }

  const summary = await summarizeWorktreeDelta(state.worktreePath, state.originalHead)
  if (summary === null) {
    return { error: '无法计算 worktree 改动（no baseline commit or status failed），拒绝 remove（fail-closed）' }
  }
  if (summary.changedFiles > 0 && args?.discard_changes !== true) {
    return {
      error: `worktree 中有 ${summary.changedFiles} 个未提交改动（uncommitted/dirty changes）；如确认丢弃并删除，请显式传 discard_changes=true`,
    }
  }

  const rm = await execGit(['worktree', 'remove', '--force', state.worktreePath], { cwd: state.repoRoot })
  if (rm.code !== 0) {
    try {
      fs.rmSync(state.worktreePath, { recursive: true, force: true })
    } catch {
      /* 删目录失败仍尝试 prune */
    }
    await execGit(['worktree', 'prune'], { cwd: state.repoRoot })
  }
  await execGit(['branch', '-D', state.branch], { cwd: state.repoRoot })
  sessions.delete(key)
  return {
    action: 'remove',
    discardedFiles: summary.changedFiles,
    worktreePath: state.worktreePath,
    worktreeBranch: state.branch,
    message: `已移除 worktree 并退出会话（worktree removed / deleted）：${state.worktreePath}；分支 ${state.branch} 已删除。`,
  }
}

export function defineEnterWorktree() {
  return {
    name: ENTER_WORKTREE_TOOL_NAME,
    description: '基于当前仓库创建隔离的 git worktree 并进入 worktree 会话（仅在用户明确提到 worktree 时使用）。',
    prompt: ENTER_WORKTREE_PROMPT,
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'worktree 的 slug（≤64 字符，可含 / 表示子路径，禁止 .. 与非法字符）' },
      },
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          worktreePath: { type: 'string' },
          worktreeBranch: { type: 'string' },
          message: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value && typeof value.error === 'string' && value.error) return textBlocks(`EnterWorktree 失败：${value.error}`)
        return textBlocks(`${value?.message ?? ''}\npath: ${value?.worktreePath ?? ''}\nbranch: ${value?.worktreeBranch ?? ''}`)
      },
    },
    async execute(args, exec) {
      return enterWorktree(args, exec)
    },
  }
}

export function defineExitWorktree() {
  return {
    name: EXIT_WORKTREE_TOOL_NAME,
    description: '退出 EnterWorktree 创建的 worktree 会话：保留或移除工作树（移除前检查未提交改动）。',
    prompt: EXIT_WORKTREE_PROMPT,
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['remove', 'keep'], description: 'keep 保留工作树；remove 删除工作树与分支' },
        discard_changes: {
          type: 'boolean',
          description: 'remove 且有未提交改动时必须显式传 true 才强制丢弃',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        properties: {
          action: { type: 'string' },
          discardedFiles: { type: 'number' },
          message: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render(_args, value) {
        if (value && typeof value.error === 'string' && value.error) return textBlocks(`ExitWorktree 失败：${value.error}`)
        return textBlocks(value?.message ?? 'ExitWorktree 完成')
      },
    },
    async execute(args, exec) {
      return exitWorktree(args, exec)
    },
  }
}

export function worktreeMetadata() {
  return {
    [ENTER_WORKTREE_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'git',
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      compatAnchor: 'tool-spec:EnterWorktree',
      note: '创建 git worktree 与分支',
    }),
    [EXIT_WORKTREE_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'git',
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      refineDestructive: (args) => args?.action === 'remove',
      compatAnchor: 'tool-spec:ExitWorktree',
      note: 'remove 会删除工作树目录与分支（破坏性），keep 只退出会话',
    }),
  }
}
