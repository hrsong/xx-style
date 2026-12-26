// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/src/read-before-write.mjs — 写前必读状态机（纯数据；形态照 dispatch-window.mjs）
 *
 * 作用：工单/任务书点名的必读文件（「背景指针：<路径>」「必读：<路径>」行），本会话没 read 过其中
 *   任一个之前，write/edit/shell 类调用被拒，并给出一步可达路径（先 read 它，再重发本调用）。
 *   v1.0.12 里「先读源头」只是注入文本一句（xx-style text.mjs:14），无工具层机制；本件把它落到闸。
 *
 * 必读清单来源（接线层喂进来，本模块只存状态）：
 *   ① 本会话 **人写的** user/message（工单/任务书以用户消息到达，含上述两种行）→ setRequired；
 *      清单是会话级：父会话自己的清单只来自它自己收到的、人写的消息。
 *      宿主把子席回报通知（source.kind='subagent-settled'）与代理转发（'agent-message'）也以 user/message
 *      形态送进父会话（dsh-subagent continuation-messages.js createSettlementMessage），其中常原样引用工单里的
 *      「背景指针：…」行——这些**不是人写的**，不入清单（isHumanAuthoredMessage），否则子席工单的指针会污染父清单。
 *   ② 主会话派 subagent 时 prompt 里的同类行 → noteDispatch 暂存到父会话名下（pending，不是清单），
 *      子席 agent/created（parentSession 指向该父会话）时**只写进子席的清单**（key=子会话 id）；父会话清单从不经此路径写入。
 *   无清单 → checkWrite 返回 required=[] → 接线层不拦（不能因为没有清单就拦一切写）。
 *
 * 读过的判定：本会话 tool/call 里 name=read 且参数路径（归一化后）∈ 清单。
 *   归一 = 按会话 cwd 解析成绝对路径后转 posix 小写（与 dispatch-window.mjs normFile 同口径）。
 *   工单写相对路径、read 用绝对路径且文件不在会话 cwd 下时（工单的相对路径常相对工单点名的目录）：
 *   相对清单条目另认**路径段后缀**（read 的绝对路径以 `/条目` 结尾即算读过；大小写不敏感）。
 *
 * 已知边界（如实）：
 *   - 指针记号支持引号包裹（"…"、'…'、`…`、“…”、‘…’、「…」、<…>）：引号内可含空格。
 *     不带引号的记号取到换行/引号/括号/分号为止（可含空格，如「背景指针：docs/sp ace/k.md」）；
 *     含空格时清单记整段，派单层存在性核先核整段、再核首个词（S9 修复：不再把真实文件截成半截判不存在）。
 *   - URL（http:// https://）入必读清单但不做文件存在性核；read 工具读不了 URL 时由写前必读拦（文案同路径）。
 *   - 入清单/核存在的「像路径」判据（looksLikePath）：含分隔符，或以 ~/ .//../盘符/%TEMP% 开头；带引号的另认含 . 的记号；
 *     **裸文件名**（无分隔符、无前缀）带扩展名（`\.\w{1,8}$`）时：带引号 → 入清单；不带引号且含空格（「bg a.md」）→ 入清单但
 *       不做存在性核（核不到不拒）；不带引号的单词（「README.md」）→ 文件存在才入。
 *     裸词（如「见下文」）不入清单、不核、不拦。
 *   - 读过只认 read 工具；用 shell（Get-Content/cat）读不算——拒绝文案已指明用 read（一步可达）。
 *   - shell 写面按会话判：pwsh/bash 在硬拦面，但命令文本可判为「只读查询」时放行（isReadOnlyShellCommand：
 *     白名单命令 + 无链式/管道/重定向/子表达式元字符；git 只认只读子命令并拒 --output 等落盘参数）。
 *     只读查询不产生写入，拦它只会逼只读验收席先读无关文件；判不准的 shell 仍按写面拦。
 *     与派发窗口（不拦 shell）口径不同，因为本闸不需要判定「写到哪个文件」。
 *   - isReadOnlyShellCommand 是命令文本分类，不是沙箱：仓库自身 git 配置里的外部 diff 驱动/文本转换、
 *     白名单命令自身的落盘选项不在判据内——与任何 git 调用同一边界，写到别的路径另由宿主沙箱/规则引擎管。
 */

import os from 'node:os'
import path from 'node:path'
import fs from 'node:fs'
import { slashPath } from './rules.mjs'
import { resolveUserHome } from './home.mjs'

/** 本闸硬拦的写面工具（含 shell：会话级判定；shell 里可判为只读查询的命令另经 isReadOnlyShellCommand 放行） */
export const RBW_WRITE_TOOLS = ['write', 'edit', 'pwsh', 'bash', 'apply_patch', 'NotebookEdit']
/** 写面里的 shell 工具名（只读命令分类只对这些工具生效） */
export const RBW_SHELL_TOOLS = ['pwsh', 'bash', 'powershell', 'sh']
export const RBW_READ_TOOL = 'read'
/** 派席工具名（宿主 subagent；兼容 Agent/Task 别名） */
export const SUBAGENT_TOOL_RE = /^(?:subagent|agent|task)$/i

export function isRbwWriteToolName(name) {
  return RBW_WRITE_TOOLS.includes(String(name ?? ''))
}

export function isRbwShellToolName(name) {
  return RBW_SHELL_TOOLS.includes(String(name ?? ''))
}

/** 只读查询命令白名单（小写裸命令名，不含路径/参数）：只读文件、列目录、查内容、算哈希。
 *  rg 不入表：`rg --pre=COMMAND` 可执行任意程序（ripgrep 官方文档）；判不准的一律走写面拦。 */
const READONLY_SHELL_COMMANDS = new Set([
  'ls', 'dir', 'cat', 'stat', 'head', 'tail', 'wc', 'pwd', 'echo', 'grep', 'findstr',
  'get-childitem', 'gci', 'get-content', 'get-item', 'get-filehash', 'get-location', 'test-path',
  'select-string', 'measure-object',
])
/** git 只读子命令（最小集）。不入表：branch/tag/stash/config/remote/checkout/switch/reset/clean（可写）；
 *  reflog（expire 可清 reflog）、fsck（--lost-found 写 .git/lost-found）、ls-remote（联网）、
 *  diff-index/diff-files/whatchanged/verify-commit/verify-tag（可刷新元数据或起外部程序，宁保守）。内置名不可被 alias 覆盖。 */
const READONLY_GIT_SUBCOMMANDS = new Set([
  'status', 'diff', 'log', 'show', 'grep', 'rev-parse', 'rev-list', 'ls-files', 'ls-tree',
  'cat-file', 'blame', 'describe', 'shortlog', 'diff-tree', 'merge-base', 'name-rev', 'show-ref',
  'for-each-ref', 'check-ignore', 'count-objects', 'version',
])
/** git 子命令里会落盘或起外部程序的参数（按前缀拒，覆盖 Git 长选项唯一缩写）：
 *  --output[=<file>]（含 --out/--outp）写文件；--ext-diff（含 --ext…）/ --textconv（含 --textc…）/ --open-files-in-pager
 *  （含 --open-files-in-page=、--open-files-in-p=、--open…）起外部程序；--filters（含 --fil…）走配置的 filter 外部驱动；
 *  其余 --o* 除白名单 --oneline/--only-matching 外一律不认（拒 --o/--op/--out… 等缩写/歧义形态）；
 *  短选项 -O 含组合形态（如 grep -nOevil、-On、-O）。 */
const GIT_SAFE_O_FLAGS = new Set(['--oneline', '--only-matching'])
function isDangerousGitFlag(t) {
  if (/^-[^-]*O/.test(t)) return true
  if (/^--(?:out|ext|textc|open|fil)/.test(t)) return true
  if (t.startsWith('--o') && !GIT_SAFE_O_FLAGS.has(t)) return true
  return false
}
/** 改变命令语义的 shell 元字符：链式执行、管道、重定向、变量/子表达式、反引号、脚本块、换行 */
const SHELL_META_RE = /[;&|<>`$(){}\r\n]/

/** 命令词只认裸命令名（可带 .exe 后缀）；带任何路径分隔符（C:/Temp/tools/git.exe、.\\rg.exe、/tmp/cat）一律不认——
 *  不按 basename 认白名单，防任意路径同名可执行文件冒充只读命令。 */
function normalizeCommandWord(tok) {
  const s = String(tok ?? '').toLowerCase().replace(/\.exe$/, '')
  if (!s || /[\\/]/.test(s)) return null
  return s
}

/** git 命令文本是否只读：全局选项只认 -C <dir> / --no-pager / --no-optional-locks / --no-replace-objects / --literal-pathspecs。
 *  --git-dir= / --work-tree= 可把仓库/工作树指到任意目录，不认；-c / --config-env 等改配置的全局选项不认。
 *  文本判据堵不住的（边界如实记）：仓库自身 .git/config 的 diff.external / textconv / core.pager / core.fsmonitor、
 *  环境变量 GIT_EXTERNAL_DIFF / GIT_PAGER、git status 的 index 元数据刷新；-C <dir> 可把 git 指到任意仓库
 *  （`git -C C:/Windows log -1` 仍判 true，任意外部仓的自有配置不读命令文本）。这些由宿主沙箱/规则引擎兜底，
 *  只读放行只是省 token 的纪律捷径，不是安全授权。 */
function isReadOnlyGit(tokens) {
  let i = 1
  while (i < tokens.length) {
    const t = tokens[i]
    if (t === '-C') { i += 2; continue }
    if (t.startsWith('-C') && t.length > 2) { i += 1; continue }
    if (t === '--no-pager' || t === '--no-optional-locks' || t === '--no-replace-objects' || t === '--literal-pathspecs') { i += 1; continue }
    if (t.startsWith('-')) return false // -c / --config-env 等改配置的全局选项一律不认
    break
  }
  const sub = String(tokens[i] ?? '').toLowerCase()
  if (!READONLY_GIT_SUBCOMMANDS.has(sub)) return false
  return !tokens.slice(i + 1).some((t) => isDangerousGitFlag(t))
}

/**
 * pwsh/bash 命令文本能否判为只读查询（true → 写前必读闸放行；false/判不准 → 按写面拦）。
 * 判据刻意保守：整条命令不得含链式/管道/重定向/子表达式/反引号元字符；首个命令词在只读白名单内；
 *   命令词须为裸命令名（带路径一律判 false）；git 只认只读子命令并拒 --out…/--ext…/--textc…/--open…/--fil…/其余 --o* 与 -O（含组合短选项与长选项缩写）；
 *   node/npm 只认 --version/-v；cmd /c 剥壳后再判；pwsh/powershell 嵌套不判只读。
 */
export function isReadOnlyShellCommand(command) {
  const s = String(command ?? '').trim()
  if (!s) return false
  if (SHELL_META_RE.test(s)) return false
  const tokens = s.split(/\s+/).filter(Boolean).map((t) => t.replace(/^['"]|['"]$/g, ''))
  if (tokens.length === 0) return false
  const cmd = normalizeCommandWord(tokens[0])
  if (cmd === null) return false
  const args = tokens.slice(1)
  // cmd /c "<命令>"：剥掉外壳按同一判据再判（Windows 上原生 exe 常经 cmd /c 直跑）
  if (cmd === 'cmd' && args.length >= 2 && /^\/c$/i.test(args[0])) return isReadOnlyShellCommand(args.slice(1).join(' '))
  if (cmd === 'git') return isReadOnlyGit(tokens)
  if (cmd === 'node' || cmd === 'npm') return args.length === 1 && /^(?:--version|-v)$/i.test(args[0])
  if (cmd === 'pwsh' || cmd === 'powershell' || cmd === 'bash' || cmd === 'sh' || cmd === 'cmd') return false
  return READONLY_SHELL_COMMANDS.has(cmd)
}

/**
 * 从一段文本里抽出「背景指针：<路径>」「必读：<路径>」的指针记号（原始整段 + 是否带引号）。
 * 冒号后：带引号（"…"、'…'、`…`、“…”、‘…’、「…」、<…>）→ 取到对应闭引号，内可含空格；
 *   不带引号 → 取到换行/引号/括号/分号/逗号/句号为止（可含空格）。
 * 占位符（如「背景指针：<路径>」里的「路径」）、说明句（「必读：先读 README」）由 looksLikePath 滤掉。
 * @returns {{ raw: string, quoted: boolean }[]}
 */
/** 引号包裹的七种写法各占一个捕获组（1-7），第 8 组是不带引号的记号 */
const QUOTED_GROUP_COUNT = 7

export const REQUIRED_POINTER_RE = new RegExp(
  '(?:背景指针|必读)\\s*[:：=]\\s*(?:' +
    '"([^"\\n]*)"|\'([^\'\\n]*)\'|`([^`\\n]*)`|“([^”\\n]*)”|‘([^‘\\n]*)’|「([^」\\n]*)」|<([^>\\n]*)>' +
    '|((?:(?!背景指针|必读)[^\\n「」"\'`<>“”‘’;；，,。()（）])*)' +
    ')',
  'g',
)

/** 清单里 URL 指针的写法：取到第一个空白为止（无引号记号可跨空白） */
const urlToken = (p) => p.match(/^https?:\/\/\S+/i)?.[0] ?? p

export function extractPointerSpans(text) {
  const out = []
  const re = new RegExp(REQUIRED_POINTER_RE.source, 'g')
  let m
  while ((m = re.exec(String(text ?? ''))) !== null) {
    let raw = null
    let quoted = false
    for (let i = 1; i <= QUOTED_GROUP_COUNT; i++) {
      if (m[i] !== undefined) { raw = m[i]; quoted = true; break }
    }
    if (raw === null) raw = m[QUOTED_GROUP_COUNT + 1]
    raw = String(raw ?? '').trim().replace(/[.,;:]+$/, '')
    // 无引号记号行尾的连接词（「a.md 与」「a.md、」）不是路径的一部分
    let prev
    do { prev = raw; raw = raw.replace(/\s*(?:与|和|及|、|\b(?:or|and))$/i, '') } while (raw !== prev)
    if (/^https?:\/\//i.test(raw) && !quoted) raw = urlToken(raw)
    if (raw && !out.some((s) => s.raw === raw)) out.push({ raw, quoted })
  }
  return out
}

/** URL 指针：入清单，不做文件存在性核 */
export function isUrlPointer(p) {
  return /^https?:\/\/\S+$/i.test(String(p ?? ''))
}

/** 像路径才入清单/核存在：含分隔符，或以 ~/ ./ ../ 盘符 %TEMP% $env:TEMP 开头；带引号的另认含 . 的记号；
 *  裸文件名带扩展名：带引号直接认；无引号含空格入清单（不核存在）；无引号单词要 exists(p)===true 才认 */
export function looksLikePath(p, quoted = false, exists = null) {
  if (!p || p === '/' || p === '\\') return false
  if (
    p === '~' || /^~[\\/]/.test(p) || /^\.{1,2}[\\/]/.test(p) || /^[A-Za-z]:[\\/]/.test(p) ||
    /^%TEMP%/i.test(p) || /^\$env:TEMP/i.test(p) || /[\\/]/.test(p) || (quoted && /\./.test(p))
  ) return true
  if (!hasFileExtension(p)) return false
  if (quoted || /\s/.test(p)) return true
  return typeof exists === 'function' ? exists(p) === true : exists === true
}

/** 裸文件名判据：以「.扩展名」结尾（扩展名 1-8 个字母数字，如 .md .mjs .json） */
const FILE_EXT_RE = /\.\w{1,8}$/
export function hasFileExtension(p) {
  return FILE_EXT_RE.test(String(p ?? ''))
}

/** 裸文件名指针里「不带引号且含空格」的那一类（如「bg a.md」）：只入清单，派单层不核存在 */
export function isBareSpacedFilePointer(span) {
  return !span?.quoted && hasFileExtension(span.raw) && /\s/.test(span.raw) && !/[\\/]/.test(span.raw)
}

export function extractRequiredPaths(text, opts = {}) {
  const out = []
  const exists = typeof opts.exists === 'function' ? opts.exists : null
  for (const s of extractPointerSpans(text)) {
    if (!isUrlPointer(s.raw) && !looksLikePath(s.raw, s.quoted, exists ? (p) => exists(p) : null)) continue
    const p = s.raw // 清单一律记整段（带空格也是）；已读判定对带空格条目同时认首个词（见 audit）
    if (!out.includes(p)) out.push(p)
  }
  return out
}

/** 含空格的不带引号记号在清单里的写法：取首个词（整段只用于派单层存在性核的补匹配） */
const firstWord = (p) => p.split(/\s+/)[0]

/**
 * 派单层存在性核的候选写法（按序试，任一存在即过）。
 * 不带引号且含空格的整段记号（如「docs/sp ace/k.md 与」）：先核整段，再核首个词；其余只核自身。
 */
export function pointerCandidates(span) {
  if (span.quoted || !/\s/.test(span.raw)) return [span.raw]
  return [span.raw, firstWord(span.raw)]
}

/** 路径展开与解析：~ → 用户主目录；%TEMP%/$env:TEMP → 系统临时目录；相对路径按 cwd 解析 */
export function resolvePointerPath(p, cwd) {
  let s = String(p ?? '')
  const home = resolveUserHome()
  if (s.startsWith('~/') || s.startsWith('~\\')) s = path.join(home, s.slice(2))
  else if (s === '~') s = home
  s = s.replace(/^%TEMP%/i, os.tmpdir()).replace(/^\$env:TEMP/i, os.tmpdir())
  if (!path.isAbsolute(s) && cwd) s = path.resolve(cwd, s)
  return path.resolve(s)
}

/** 路径归一（跨 sep/大小写；与 dispatch-window.mjs normFile 同口径） */
export function normReadPath(p, cwd) {
  try {
    return slashPath(resolvePointerPath(p, cwd)).toLowerCase()
  } catch {
    return slashPath(String(p ?? '')).toLowerCase()
  }
}

/** 相对清单条目的路径段后缀键（posix 小写，前置 /）：read 的绝对路径以它结尾即算读过；绝对条目与 URL 无后缀键 */
function relSuffixKey(p) {
  const s = slashPath(String(p ?? '')).toLowerCase()
  if (isUrlPointer(s) || /^[A-Za-z]:/.test(s) || s.startsWith('/') || /^\\\\/.test(s)) return null
  return `/${s.replace(/^\.\//, '')}`
}

/**
 * 人写的消息才算工单来源：source 缺席或 kind==='user'。
 * 宿主把子席回报通知（'subagent-settled'）与代理转发（'agent-message'）也以 user/message 送进接收会话——
 * 它们不是人写的，其中的指针行不得入清单。
 */
export function isHumanAuthoredMessage(data) {
  const kind = data?.source?.kind
  return kind === undefined || kind === null || kind === 'user'
}

const contentText = (content) =>
  typeof content === 'string' ? content : Array.isArray(content) ? content.map((x) => (typeof x === 'string' ? x : String(x?.text ?? ''))).join('\n') : ''

/**
 * 创建写前必读状态机。
 * @returns {{
 *   setRequired(sessionId, paths, cwd): string[],
 *   recordUserMessagePaths(sessionId, content, cwd): string[],
 *   noteDispatch(parentSessionId, prompt, cwd): string[],
 *   onAgentCreated(agent, cwd): string[],
 *   onSessionEvent(session, event): void,
 *   onSessionDisposed(session): void,
 *   noteRead(sessionId, filePath, cwd): void,
 *   checkWrite(sessionId): { required: string[], read: string[], unread: string[] },
 *   audit(sessionId): { required: string[], read: string[], unread: string[] }|null,
 *   snapshot(): object,
 *   reset(): void,
 * }}
 */
export function createReadBeforeWrite({ exists = null } = {}) {
  // sessionId -> { paths: string[]（原始写法）, cwd: string|null }
  const required = new Map()
  // sessionId -> Set<normPath>（本会话 read 过的路径）
  const read = new Map()
  // parentSessionId -> { paths, cwd }（最近一次派 subagent 的清单，子席创建时继承；**不是**父会话的清单）
  const pending = new Map()
  // 存在性探针（裸单词文件名入清单的条件）：注入优先，缺省按 cwd 解析后真 stat
  const existsFn = typeof exists === 'function' ? exists : (p, cwd) => { try { return fs.existsSync(resolvePointerPath(p, cwd)) } catch { return false } }

  const sessionCwd = (session) => {
    const h = session?.header?.cwd
    if (typeof h === 'string' && h !== '') return h
    const d = session?.cwd
    return typeof d === 'string' && d !== '' ? d : null
  }

  function setRequired(sessionId, paths, cwd) {
    if (sessionId == null || !Array.isArray(paths) || paths.length === 0) return []
    const cur = required.get(sessionId)
    if (cur) {
      for (const p of paths) if (!cur.paths.includes(p)) cur.paths.push(p)
    } else {
      required.set(sessionId, { paths: [...paths], cwd: cwd ?? null })
    }
    return paths
  }

  function recordUserMessagePaths(sessionId, content, cwd) {
    const text = typeof content === 'string' ? content : contentText(content)
    const paths = extractRequiredPaths(text, { exists: (p) => existsFn(p, cwd) })
    return setRequired(sessionId, paths, cwd)
  }

  function noteDispatch(parentSessionId, prompt, cwd, paths = extractRequiredPaths(prompt)) {
    if (parentSessionId == null || paths.length === 0) return []
    pending.set(parentSessionId, { paths, cwd: cwd ?? null })
    return paths
  }

  function onAgentCreated(agent) {
    const parent = agent?.session?.header?.parentSession ?? agent?.session?.parentSession ?? null
    const childId = agent?.id ?? agent?.session?.id ?? null
    if (parent == null || childId == null) return []
    const pend = pending.get(parent)
    if (!pend) return []
    pending.delete(parent) // 一次派单对应一个子席；领取即清
    return setRequired(childId, pend.paths, pend.cwd ?? sessionCwd(agent?.session))
  }

  function onSessionEvent(session, event) {
    const sid = session?.id ?? session?.header?.id ?? session?.sessionId
    if (sid == null || !event || typeof event !== 'object') return
    const type = String(event.type ?? '')
    const data = event.data ?? {}
    if (type === 'user/message') {
      // 只收人写的：子席回报通知 / 代理转发（source.kind 非 'user'）里的指针行不入清单
      if (!isHumanAuthoredMessage(data)) return
      recordUserMessagePaths(sid, data.content ?? data.message?.content, sessionCwd(session))
      return
    }
    if (type === 'tool/call' && String(data.name ?? data.toolName ?? '') === RBW_READ_TOOL) {
      const args = data.args ?? data.arguments ?? data.input ?? {}
      const a = typeof args === 'string' ? safeParse(args) : args
      noteRead(sid, a?.file_path ?? a?.path ?? a?.filePath, sessionCwd(session))
    }
  }

  function onSessionDisposed(session) {
    const sid = session?.id ?? session?.header?.id ?? session?.sessionId
    if (sid == null) return
    required.delete(sid)
    read.delete(sid)
    pending.delete(sid)
  }

  function noteRead(sessionId, filePath, cwd) {
    if (sessionId == null || typeof filePath !== 'string' || filePath === '') return
    let s = read.get(sessionId)
    if (!s) { s = new Set(); read.set(sessionId, s) }
    s.add(normReadPath(filePath, cwd))
  }

  function audit(sessionId) {
    const req = required.get(sessionId)
    if (!req) return null
    const seen = read.get(sessionId)
    // 已读键：归一绝对键（清单 cwd 下解析）+ 相对条目的路径段后缀键（read 的绝对路径以 `/条目` 结尾）；
    // 带空格条目另认首个词的两种键。全部 posix 小写（Windows 大小写不敏感）。
    const norm = req.paths.map((p) => {
      const variants = /\s/.test(p) ? [p, p.split(/\s+/)[0]] : [p]
      return {
        raw: p,
        keys: variants.map((v) => normReadPath(v, req.cwd)),
        suffixes: variants.map((v) => relSuffixKey(v)).filter(Boolean),
      }
    })
    const hit = (x) => {
      if (!seen) return false
      if (x.keys.some((k) => seen.has(k))) return true
      return x.suffixes.some((sfx) => { for (const k of seen) if (k.endsWith(sfx)) return true; return false })
    }
    return {
      required: norm.filter(hit).map((x) => x.raw),
      read: norm.filter(hit).map((x) => x.raw),
      unread: norm.filter((x) => !hit(x)).map((x) => x.raw),
    }
  }

  /** 写前判定：清单非空且一条都没读 → 接线层 deny（清单里读过任一即放行） */
  function checkWrite(sessionId) {
    const a = audit(sessionId)
    if (!a) return { required: [], read: [], unread: [] }
    return { required: [...a.read, ...a.unread], read: a.read, unread: a.unread }
  }

  function snapshot() {
    const out = { required: {}, read: {}, pending: {} }
    for (const [s, v] of required) out.required[s] = [...v.paths]
    for (const [s, set] of read) out.read[s] = [...set]
    for (const [s, v] of pending) out.pending[s] = [...v.paths]
    return out
  }

  function reset() {
    required.clear(); read.clear(); pending.clear()
  }

  return {
    setRequired, recordUserMessagePaths, noteDispatch, onAgentCreated, onSessionEvent, onSessionDisposed,
    noteRead, checkWrite, audit, snapshot, reset,
  }
}

function safeParse(s) {
  try { return JSON.parse(s) } catch { return null }
}

/** deny 文案（一步可达：先 read 再重发本调用） */
export function readBeforeWriteDenyReason(unread, read) {
  const first = unread[0]
  const others = unread.slice(1, 4)
  return (
    `本会话还未读 ${first}（工单/任务书点名的背景指针）：先 read 它再写。读完后重发本调用即可。` +
    (others.length ? `其余未读：${others.join('、')}。` : '')
  )
}

/** deny 文案（派单层：背景指针路径不存在） */
export function pointerMissingDenyReason(missing) {
  return (
    `派单被拦：工单里的背景指针路径不存在：${missing.join('、')}。` +
    '派前先确认文件真实存在——改成存在的路径（或先 read 核对）后重发本调用；路径带空格时用引号包起来（背景指针："C:\\a b\\x.md"）；写了不存在的路径＝工单不合格。'
  )
}
