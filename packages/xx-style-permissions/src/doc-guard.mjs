// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * doc-guard.mjs — 文档写盘闸：两条闸，永不阻塞（判定抛错=放行+warn）。
 *
 * ① 产品仓洁净守卫：会话所在仓库声明 role=product 时，写面工具「新增内容」命中使用者配置的工场术语
 *    （docGuard.words：RegExp / 字符串数组 / 正则串，形态与 xx-style 的 crossRepoNarrative 相同）→ deny，
 *    文案给一步可达出路（去开发仓 reports/ 记，或改成产品口径）。只查新增内容（edit 的 new_string /
 *    write 的 content / apply_patch 的 + 行），不因既有文本拒绝。本包不预置任何词条——没配词表=①关闭。
 * ② 永久文档写权：子席（session.header.origin === 'subagent'；origin 缺席=主会话不判）写永久文档 → deny；
 *    除非本 session 最近一条 user/message 里出现 `doc-write-grant: <路径>` 显式授权：来源 user 不校验发送方，
 *    来源 agent-message 须 senderSessionId === 本会话 parentSession（兄弟子席代授不认）；content 为 ContentBlock[]
 *    时取 text 块。主会话（含 side/rewind/fork）不受限。
 *    apply_patch 的目标从正文四形态头解析（Add/Update/Delete/Move to），任一命中即 deny。
 *
 * 仓库口径：只认会话所在 git 根的声明文件 xx-style.repo.json（或 .agent_config/repo.json）的 role 字段
 * （与 xx-style mainline.classifyRepo 的 declared 信号同义）；本包不依赖 xx-style 包，未声明=不判。
 * 永久文档清单：与文档库自带检查脚本的 permanentDocList() 同一解析口径（.claude/doc-tree.json
 * permanent > 文档书文件 §四「正典路径」列 > 兜底清单）；文档书文件是可选集成约定，仓库根存在才解析，不存在走兜底。tests/doc-guard-equivalence.test.mjs
 * 在该脚本在场时锁两条解析主路径等价（兜底清单只取通用路标子集，见 PERMANENT_DOCS_FALLBACK）。
 */
import fs from 'node:fs'
import path from 'node:path'

const posix = (p) => String(p).replace(/\\/g, '/')
const exists = (p) => { try { return fs.existsSync(p) } catch { return false } }
const readText = (p) => { try { return fs.readFileSync(p, 'utf8') } catch { return null } }
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '')) } catch { return null } }

const WRITE_TOOL_NAMES = new Set(['write', 'edit', 'apply_patch', 'applyPatch', 'NotebookEdit'])
/** 写面工具判定（闸只对写面工具取配置与判定；其余工具零成本放行） */
export const isDocWriteTool = (name) => WRITE_TOOL_NAMES.has(String(name ?? ''))

/** 写面工具的「新增内容」文本拼接（edit 只取 new_string；apply_patch 只取 + 行；write 取全文） */
export function addedTextOf(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  const n = String(name ?? '')
  if (n === 'edit') return typeof a.new_string === 'string' ? a.new_string : ''
  if (n === 'write') return typeof a.content === 'string' ? a.content : ''
  if (n === 'apply_patch' || n === 'applyPatch') {
    const p = typeof a.patch === 'string' ? a.patch : typeof a.input === 'string' ? a.input : ''
    return p.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n')
  }
  if (n === 'NotebookEdit') return typeof a.new_source === 'string' ? a.new_source : ''
  return ''
}

export function targetPathOf(name, args) {
  const a = args && typeof args === 'object' ? args : {}
  for (const k of ['file_path', 'path', 'filePath', 'notebook_path', 'notebookPath']) {
    if (typeof a[k] === 'string' && a[k]) return a[k]
  }
  return null
}

const PATCH_HEADER_RE = /^\*\*\* (Add File|Update File|Delete File|Move to):\s*(.+?)\s*$/
/** apply_patch 正文里的全部目标路径（Add/Update/Delete/Move to 四形态；Move 的源=Update File、目标=Move to 都算） */
export function patchTargetPaths(patch) {
  const out = []
  for (const raw of String(patch ?? '').split(/\r?\n/)) {
    // 解析器对操作头做整行 trim（dsh-fs-patch/src/parse.ts:147）：前导/尾随空格与 Tab 的头照执行——这里同样 trim 后再认
    const m = PATCH_HEADER_RE.exec(raw.trim())
    if (m && m[2]) out.push(m[2])
  }
  return out
}

/** 写面工具的全部写入目标（apply_patch 从正文解析；其余工具取路径参数） */
export function targetPathsOf(name, args) {
  const n = String(name ?? '')
  const a = args && typeof args === 'object' ? args : {}
  if (n === 'apply_patch' || n === 'applyPatch') {
    const p = typeof a.input === 'string' ? a.input : typeof a.patch === 'string' ? a.patch : ''
    return patchTargetPaths(p)
  }
  const one = targetPathOf(n, a)
  return one ? [one] : []
}

/** 词表编译：RegExp → 原样；字符串数组 → includes 任一；字符串 → 正则串。空/无效 → null（①关闭） */
export function makeWordDetector(source) {
  if (source instanceof RegExp) {
    const re = new RegExp(source.source, source.flags.includes('g') ? source.flags : source.flags + 'g')
    return (text) => { re.lastIndex = 0; const m = re.exec(text); return m ? m[0] : null }
  }
  if (Array.isArray(source)) {
    const words = source.filter((w) => typeof w === 'string' && w !== '')
    if (words.length === 0) return null
    return (text) => words.find((w) => text.includes(w)) ?? null
  }
  if (typeof source === 'string' && source !== '') {
    let compiled
    try { compiled = new RegExp(source, 'g') } catch { return null }
    return (text) => { compiled.lastIndex = 0; const m = compiled.exec(text); return m ? m[0] : null }
  }
  return null
}

/** git 根（上限 64 级）；无 .git 时返回起点本身 */
export function locateGitRootDir(start) {
  let cur = path.resolve(start)
  for (let i = 0; i < 64; i++) {
    if (exists(path.join(cur, '.git'))) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return cur
    cur = parent
  }
  return cur
}

/** 仓库口径（只认声明文件）：{ root, role:'product'|'dev'|'unknown' } */
export function repoRoleOf(cwd) {
  if (typeof cwd !== 'string' || !cwd) return { root: '', role: 'unknown' }
  const root = locateGitRootDir(cwd)
  for (const rel of ['xx-style.repo.json', path.join('.agent_config', 'repo.json')]) {
    const v = readJson(path.join(root, rel))
    if (v && (v.role === 'product' || v.role === 'dev')) return { root, role: v.role }
  }
  return { root, role: 'unknown' }
}

// —— 永久文档清单（与 doc-check-fast.mjs permanentDocList 同口径）——
// 兜底清单：与 doc-check-fast.mjs 的兜底同属「通用项目路标」子集——该脚本兜底里属于其所在仓库的专有路径
// 不进本包（产品仓不写仓库外档案名）。清单解析主路径（doc-tree.json / 文档书 §四）才是等价面。
export const PERMANENT_DOCS_FALLBACK = [
  'AGENTS.md', 'MAINLINE.md', 'WISHLIST.md', 'WORKFLOW.md', 'README.md', 'RESEARCH.md', 'ISSUES.md', 'GOAL_TREE.md',
  'docs/INDEX.md',
]

export function parseCanonCell(cell) {
  const out = []
  let depth = 0, i = 0, last = null, gap = '', open = -1, attached = false
  while (i < cell.length) {
    const ch = cell[i]
    if (ch === '（' || ch === '(') {
      if (depth === 0) { open = i; attached = last !== null && /^[\s+、，,；;]*$/.test(gap) }
      depth++; i++; continue
    }
    if (ch === '）' || ch === ')') {
      if (depth > 0) { depth--; if (depth === 0 && attached && last) last.note += cell.slice(open + 1, i) }
      i++; gap = ''; continue
    }
    if (depth > 0) { i++; continue }
    if (depth === 0 && ch === '`') {
      const j = cell.indexOf('`', i + 1)
      if (j < 0) break
      const p = cell.slice(i + 1, j).trim()
      if (/[A-Za-z0-9_.\/\\-]+\.md$/.test(p)) { last = { path: posix(p), note: '' }; out.push(last) }
      i = j + 1; gap = ''; continue
    }
    if (depth === 0 && ch === '[') {
      const m = /^\[([^\]]*)\]\(([^)\s]+)\)/.exec(cell.slice(i))
      if (m) { last = { path: posix(m[2].replace(/^<|>$/g, '').split('#')[0]), note: '' }; out.push(last); i += m[0].length; gap = ''; continue }
    }
    gap += ch; i++
  }
  return out
}

const resolveDoc = (root, p) => {
  if (exists(path.resolve(root, p))) return posix(p)
  const rel = posix(path.relative(root, path.resolve(root, 'docs', p)))
  if (!rel.startsWith('../') && exists(path.resolve(root, 'docs', p))) return rel
  return null
}

/** 永久文档清单（只路径）：.claude/doc-tree.json permanent > 文档书文件 §四表「正典路径」列 > 兜底
 *  可选集成约定：文档书固定取仓库根 docs/DOC_BOOK.md（文档库的文档书约定位置）；文件存在才解析其 §四表，不存在自动回落兜底清单。 */
export function permanentDocList(root) {
  const cfg = readJson(path.join(root, '.claude/doc-tree.json'))
  if (Array.isArray(cfg?.permanent) && cfg.permanent.length) {
    return cfg.permanent.map((x) => posix(typeof x === 'string' ? x : x.path))
  }
  const book = readText(path.join(root, 'docs/DOC_BOOK.md'))
  if (book !== null) {
    const lines = book.split('\n')
    const hRe = /^(#{1,6})\s*(.*)$/
    const start = lines.findIndex((l) => { const m = hRe.exec(l); return m && /(^|[^0-9A-Za-z])四(?![0-9A-Za-z])/.test(m[2]) })
    if (start >= 0) {
      const level = hRe.exec(lines[start])[1].length
      const docs = []
      let col = -1
      for (let i = start + 1; i < lines.length; i++) {
        const m = hRe.exec(lines[i]); if (m && m[1].length <= level) break
        if (!/^\s*\|/.test(lines[i]) || /^\s*\|\s*-+/.test(lines[i])) continue
        const cells = lines[i].split('|').slice(1, -1).map((s) => s.trim())
        if (col < 0) { col = cells.findIndex((s) => /正典路径/.test(s)); continue }
        if (col >= cells.length) continue
        for (const e of parseCanonCell(cells[col])) {
          const r = resolveDoc(root, e.path)
          if (r && !docs.includes(r)) docs.push(r)
        }
      }
      if (docs.length >= 3) return docs
    }
  }
  return [...PERMANENT_DOCS_FALLBACK]
}

/** 异常写法（设备命名空间无盘符 / 只剩盘符或空 / 盘符后无斜杠的 drive-relative）：无法可靠归一到清单路径 → 一律按命中拒 */
export const FORCED_DENY_TARGET = '（设备命名空间/备用数据流等异常路径写法）'

/**
 * 路径规范化（比对前）：
 *  - 剥首尾引号；
 *  - 命名空间前缀（`\\?\` 与 `\\.\` 同法）：剥 Windows 扩展/设备前缀——`\\?\UNC\`、`\\.\UNC\` → `\\`；`\\?\C:\…`、`\\.\C:\…` → `C:\…`；
 *    其余设备命名空间（`\\.\PhysicalDrive0`、`\\.\pipe\…`、`\\?\Volume{…}` 等）与截断后为空/只剩盘符的 → FORCED_DENY_TARGET；
 *  - NTFS 备用数据流后缀——盘符自身的 `:` 之后出现的第一个 `:` 及其后一律截掉（`C:\x\WORKFLOW.md::$DATA` → `C:\x\WORKFLOW.md`；
 *    相对 `WORKFLOW.md::$DATA` / `WORKFLOW.md:s1` → `WORKFLOW.md`），截断即指向同一文件；
 *  - 盘符后无斜杠的 `C:foo` 无法可靠归一 → FORCED_DENY_TARGET。
 *  - 正斜杠先统一成反斜杠（`//./C:/…` → `\\.\C:\…`、`//?/UNC/…` → `\\?\UNC\…`、`//localhost/C$/…` → `\\localhost\C$\…`），
 *    使正斜杠写法的命名空间/UNC 与前缀判断、UNC 强制拒分支同口径。
 * 剩余 / 与 . .. 由后续 path.resolve 归一。说明：仍以 `\\` 开头的 UNC 结果由 isPermanentDocTarget 直接按命中处理。
 */
export function normalizeTargetPath(p) {
  let s = String(p ?? '').trim()
  if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) || (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) s = s.slice(1, -1)
  if (!s) return ''
  s = s.replace(/\//g, '\\') // 正斜杠统一成反斜杠：正斜杠命名空间 //./ //?/ 与正斜杠 UNC //host/share 走同一套判断
  // —— 命名空间前缀（\\?\ 与 \\.\ 同法）——
  if (/^\\\\[.?]\\UNC\\/i.test(s)) s = '\\\\' + s.slice(8)
  else if (/^\\\\[.?]\\/.test(s)) {
    const rest = s.slice(4)
    if (/^[A-Za-z]:[\\/]/.test(rest)) s = rest // \\.\C:\… / \\?\C:\… → C:\…
    else return FORCED_DENY_TARGET // 非盘符设备命名空间（PhysicalDrive0 / pipe / Volume{…}）
  }
  // —— NTFS 备用数据流后缀（避开盘符自身的冒号）——
  const driveColon = /^[A-Za-z]:/.test(s)
  const ci = s.indexOf(':', driveColon ? 2 : 0)
  if (ci >= 0) s = s.slice(0, ci)
  if (!s || /^[A-Za-z]:$/.test(s)) return FORCED_DENY_TARGET
  if (/^[A-Za-z]:(?![\\/])/.test(s)) return FORCED_DENY_TARGET
  return s
}

/** 写入目标是否落在永久文档上（相对仓库根归一比较，小写、/ 归一）；返回命中的清单路径、FORCED_DENY_TARGET（强制拒）或 null */
export function isPermanentDocTarget(root, target, docs) {
  if (!root || !target) return null
  target = normalizeTargetPath(target)
  if (target === FORCED_DENY_TARGET) return FORCED_DENY_TARGET
  if (!target) return null
  if (target.startsWith('\\\\')) return FORCED_DENY_TARGET // UNC（\\server\share\…）无法可靠比对是否即本仓文件 → 宁误拒
  const abs = path.isAbsolute(target) ? target : path.resolve(root, target)
  const rel = posix(path.relative(root, abs)).toLowerCase()
  if (rel.startsWith('../')) return null
  // 尾随点/空格（WORKFLOW.md. / WORKFLOW.md.. / WORKFLOW.md ）：Windows 文件名段尾随点空格被剥，按剥后段名比对清单
  const relNorm = rel.split('/').map((x) => x.replace(/[ .]+$/g, '') || x).join('/')
  return docs.find((d) => d.toLowerCase() === relNorm) ?? null
}

/** user/message 的 content 转文本：字符串原样；ContentBlock[] 取全部 {type:'text'} 的 text 拼接 */
export function contentTextOf(content) {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) return content.filter((b) => b && typeof b === 'object' && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
  return ''
}

/**
 * 授权消息的发送方是否可信：来源为人（source 缺席或 kind==='user'）不校验；
 * 来源为代理转发（kind==='agent-message'）时须 senderSessionId（dsh-subagent continuation-messages.ts:19,53
 * = 发送方会话 id）等于本会话 header.parentSession——兄弟子会话代授不认。
 */
export function isTrustedGrantSender(session, data) {
  const kind = data?.source?.kind
  if (kind === undefined || kind === null || kind === 'user') return true
  if (kind === 'agent-message') {
    const sender = data.source.senderSessionId ?? data.source.sender ?? null
    const parent = session?.header?.parentSession ?? session?.parentSession ?? null
    return !!sender && !!parent && String(sender) === String(parent)
  }
  return false
}

/** user/message 文本里的显式授权：`doc-write-grant: <路径>`（相对仓库根，/ 与 \ 都认） */
export function extractDocWriteGrants(text) {
  const out = []
  const re = /doc-write-grant\s*[:：]\s*["'`]?([^\s"'`|）)]+)["'`]?/gi
  for (const m of String(text ?? '').matchAll(re)) out.push(posix(m[1]).replace(/^\.\//, '').toLowerCase())
  return out
}

export function createDocGuard() {
  /** sessionId → Set(最近一条 user/message 里的授权路径小写) */
  const grants = new Map()
  return {
    /**
     * 最近一条 user/message 里出现的授权才有效：每条消息整组替换（上一条的授权作废）。
     * 发送方不可信（代理转发且 sender ≠ 本会话 parent）→ 该条按「无授权」替换。
     * @returns {{ trusted: boolean, grants: string[] }}
     */
    noteUserMessage(sessionId, content, { session = null, data = null } = {}) {
      const trusted = isTrustedGrantSender(session, data)
      const g = trusted ? extractDocWriteGrants(contentTextOf(content)) : []
      if (!grants.has(sessionId)) grants.set(sessionId, new Set())
      grants.set(sessionId, new Set(g))
      return { trusted, grants: g }
    },
    clear(sessionId) { grants.delete(sessionId) },
    granted(sessionId, relLower) { return !!relLower && (grants.get(sessionId)?.has(relLower) ?? false) },
    snapshot: () => ({ grants: [...grants.entries()].map(([k, v]) => [k, [...v]]) }),
  }
}

/**
 * 子席判据：header.origin === 'subagent'（或 session.origin）才是子席（dsh-session types.ts:133,154：
 * 取值 'subagent'|'side'|'rewind' 或缺席；子席按契约一定带 origin=subagent，child-agent.ts:132,140）。
 * origin 缺席 → 一律视为主会话不判（不再用 parentSession 兜底：缺席+parentSession 保留是用户自己的历史会话），
 * 带 parentSession 时 warn 一句。
 * @returns {{ child: boolean, by: 'origin'|'absent-origin'|null }}
 */
export function childKindOf(session, warn = null) {
  const origin = session?.header?.origin ?? session?.origin ?? null
  if (typeof origin === 'string' && origin !== '') return { child: origin === 'subagent', by: 'origin' }
  const parent = session?.header?.parentSession ?? session?.parentSession ?? null
  if (parent) {
    try { warn?.('xx-style-permissions: 文档写盘闸——会话 header.origin 缺席（带 parentSession），按主会话放行（不判永久文档写权）') } catch { /* warn 失败不阻塞 */ }
    return { child: false, by: 'absent-origin' }
  }
  return { child: false, by: null }
}

export const DEFAULT_DOC_GUARD = Object.freeze({ enabled: true, productRepo: true, permanentWrite: true, words: null })

/**
 * 单次判定（纯函数形态；抛错由调用方兜成放行）。返回 PreToolDecision 形态的 deny 或 null。
 * docGuard: { enabled?, productRepo?, permanentWrite?, words? }
 */
export function judgeDocGuard({ name, args, cwd, session, docGuard, grants, warn = null }) {
  const cfg = { ...DEFAULT_DOC_GUARD, ...(docGuard ?? {}) }
  if (cfg.enabled === false) return null
  if (!WRITE_TOOL_NAMES.has(String(name ?? ''))) return null
  const { root, role } = repoRoleOf(cwd)
  const sid = session?.id ?? session?.sessionId ?? null
  // ② 永久文档写权（与仓库口径无关；清单按会话所在仓取，不按文件所在仓；子席=header.origin==='subagent'）
  if (cfg.permanentWrite !== false && root && childKindOf(session, warn).child) {
    const docs = permanentDocList(root)
    let hit = null
    for (const p of targetPathsOf(name, args)) {
      hit = isPermanentDocTarget(root, p, docs)
      if (hit) break
    }
    if (hit) {
      if (hit === FORCED_DENY_TARGET) {
        return {
          kind: 'deny',
          reason: `永久文档写权=用户与主会话；子会话只读。拒绝子会话写永久文档：目标用了${FORCED_DENY_TARGET}，无法可靠归一比对，按命中拒绝。一步可达出路：改用仓库相对路径（如 docs/INDEX.md）重发；要改永久文档须由用户或主会话写 \`doc-write-grant: <路径>\`。`,
          docGuard: 'permanent-write',
        }
      }
      const rel = posix(hit).toLowerCase()
      if (!grants?.granted(sid, rel)) {
        return {
          kind: 'deny',
          reason: `永久文档写权=用户与主会话；子会话只读。拒绝子会话写永久文档：${posix(hit)}。一步可达出路：把要改的内容回报主会话，由用户或主会话写 \`doc-write-grant: ${posix(hit)}\` 后再写。授权行须纯文本：\`doc-write-grant: <路径>\`（不加 Markdown 标记）。`,
          docGuard: 'permanent-write',
        }
      }
    }
  }
  // ① 产品仓洁净守卫（没配词表=关闭）
  if (cfg.productRepo !== false && role === 'product' && cfg.words) {
    const detect = makeWordDetector(cfg.words)
    const hitWord = detect ? detect(addedTextOf(name, args)) : null
    if (hitWord) {
      return {
        kind: 'deny',
        reason: `产品仓不写开发叙述：命中「${hitWord}」。一步可达出路：这段叙述去开发仓 reports/ 记，或改成产品口径（只写产品做了什么、怎么用）后重发本调用。`,
        docGuard: 'product-repo-narrative',
        hit: hitWord,
      }
    }
  }
  return null
}
