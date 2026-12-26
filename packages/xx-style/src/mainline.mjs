// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/mainline.mjs — 主线/愿望/问题清单/目标树持续提醒件
 *
 * 段名 xx-style/mainline；缺省路径与读取器语义不变，order 数值不变。
 *
 * 机制（M1）：systemPrompt.section({ name:'xx-style/mainline', text: (context) => ... })
 *   —— 函数文本形态：宿主每步 assemble 都调用 text(context)，文件内容变更后下一步注入即更新；
 *   不在插件侧做内容缓存（读文件本身即 freshness 保证）。
 *
 * 路径锚：段路径锚定「当前会话 workspace」而非进程启动 cwd。
 *   cwd 取 agent.session.cwd；优先级链：显式 config > 会话 workspace > process.cwd() 兜底。
 *   路径在 text 函数内按 context 逐次解析，不存模块级可变量（无跨会话串台）。
 *
 * 写入者 A·硬边界：本模块无任何写 MAINLINE.md / ISSUES.md / GOAL_TREE.md / WISHLIST.md 的路径——
 *   缺省不创建、不修改、不留例外通道。MAINLINE/WISHLIST 由用户写；ISSUES 由 lead 维护；插件只读。
 *
 * M3 缺失警示：文件不存在/空白/读失败 → 注入段文本为显式警示（带解析出的预期路径），不静默跳过。
 *
 * M7 compact 存活依据：system prompt 段不在 compact 摘面内，system prompt 每步重新 assemble，
 *   故压缩后每步仍注入文件全文。
 *
 * 边界（写死，改动须过审核）：
 *   1. 只读：本文件不出现任何写这四个文件的调用。
 *   2. 缺省不创建：文件不存在不 touch。
 *   3. killswitch 同闸：apply 入口与每轮 text 首行（核心包 形态）均已闸。
 *   4. 路径优先级链不改：显式 config > 会话 workspace > process.cwd()。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

// ───────── 段名与警示常量 ─────────
export const MAINLINE_SECTION = 'xx-style/mainline'
/** 缺失警示文本（M3；显式不静默） */
export const MAINLINE_MISSING_TEXT = '主线缺失：本会话无用户主线文件，任何进行中的工作无目的级依据'
/** 主线文件默认名（工作区根） */
export const DEFAULT_MAINLINE_NAME = 'MAINLINE.md'

export const ISSUES_SECTION = 'xx-style/issues'
export const ISSUES_MISSING_TEXT = '问题清单缺失：本会话无 lead 维护的 ISSUES.md，未闭合问题无登记处，已知风险可能失忆'
/** 问题清单默认相对路径（工作区根下） */
export const DEFAULT_ISSUES_RELPATH = ['reports', 'ISSUES.md']

// ───────── 会话 workspace 解析 ─────────
/**
 * 从 AssembleContext 取当前会话 workspace（cwd）。
 * 取不到（无 agent / 无 cwd）返回 null，由调用方决定兜底——不在此处隐式回落。
 */
export function workspaceOf(context) {
  try {
    const agent = context?.agent
    const cwd = agent?.session?.cwd ?? agent?.session?.header?.cwd ?? agent?.cwd
    return typeof cwd === 'string' && cwd.length > 0 ? path.resolve(cwd) : null
  } catch {
    return null
  }
}

/**
 * 解析锚点路径（W1/W2/W5 优先级链）：
 *   1. 显式 config（非空字符串）→ 绝对化后使用；
 *   2. 会话 workspace（context.agent.session.cwd）→ join(相对缺省)；
 *   3. 兜底 process.cwd() → join(相对缺省)。
 */
export function resolveAnchoredPath(explicit, context, relParts) {
  if (typeof explicit === 'string' && explicit.length > 0) return path.resolve(expandHome(explicit))
  const ws = workspaceOf(context)
  return path.join(ws ?? process.cwd(), ...relParts)
}

function expandHome(p) {
  if (typeof p !== 'string') return p
  const home = os.homedir()
  if (p === '~') return home
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(home, p.slice(2))
  return p
}

// 兼容旧签名：resolveMainlinePath(cfg) / resolveIssuesPath(cfg) 在无 context 时=兜底
export function resolveMainlinePath(cfg = {}, context = undefined) {
  return resolveAnchoredPath(cfg?.mainlinePath, context, [DEFAULT_MAINLINE_NAME])
}
export function resolveIssuesPath(cfg = {}, context = undefined) {
  return resolveAnchoredPath(cfg?.issuesPath, context, DEFAULT_ISSUES_RELPATH)
}
/** 目标树（目标层：愿望→L1→L2→L3→L4；每轮读回使下一层可见，任务不停的结构条件）。 */
export const GOALS_SECTION = 'xx-style/goals'
export const GOALS_MISSING_TEXT = '目标树缺失：本会话无目标链文档，做完一步即到头（无下一层可见）'
export const DEFAULT_GOALS_RELPATH = ['reports', 'GOAL_TREE.md']
export function resolveGoalsPath(cfg = {}, context = undefined) {
  return resolveAnchoredPath(cfg?.goalsPath, context, DEFAULT_GOALS_RELPATH)
}
/** 项目层愿望列表（WISHLIST：多愿望，对话绑定层；人格层愿望在 MAINLINE 不随项目变）。 */
export const WISHLIST_SECTION = 'xx-style/wishlist'
export const WISHLIST_MISSING_TEXT = '项目愿望缺失：本项目无愿望列表（WISHLIST.md），工作无项目级目的'
export const DEFAULT_WISHLIST_RELPATH = ['WISHLIST.md']
export function resolveWishlistPath(cfg = {}, context = undefined) {
  return resolveAnchoredPath(cfg?.wishlistPath, context, DEFAULT_WISHLIST_RELPATH)
}
/** project-memory 根（与 project-memory 同锚）：显式 cfg.memoryRoot > 会话 workspace > process.cwd() 兜底。 */
export function resolveMemoryRoot(cfg = {}, context = undefined) {
  return resolveAnchoredPath(cfg?.memoryRoot, context, [])
}

// ───────── 读取器（text 函数形态，按 context 逐次解析路径）─────────
function readOrMissing(filePath, missingText) {
  let text = null
  try {
    text = fs.readFileSync(filePath, 'utf8')
  } catch {
    text = null
  }
  if (typeof text !== 'string' || text.replace(/^\uFEFF/, '').trim().length === 0) {
    // 缺失警示带「预期路径」时，主会话会把「路径给出来了」读成「该建了」，据此在用户仓库建档。
    // 补一句显式否许可：警示照旧（M3 不静默），但不构成创建授权。
    return missingText + `（预期路径：${filePath}；缺失不构成创建许可——该档由用户/lead 维护，不要为了消除本条提示而在工作区新建，照常工作即可）`
  }
  return text
}

/** 主线读取器：返回 (context) => string。路径每次按 context 解析——两会话不同 cwd 各读各的。 */
export function makeMainlineReader(cfg = {}) {
  return (context) => readOrMissing(resolveMainlinePath(cfg, context), MAINLINE_MISSING_TEXT)
}

/** 问题清单读取器（同机制）。 */
export function makeIssuesReader(cfg = {}) {
  return (context) => {
    const filePath = resolveIssuesPath(cfg, context)
    const full = readOrMissing(filePath, ISSUES_MISSING_TEXT)
    if (full.startsWith(ISSUES_MISSING_TEXT)) return full
    return selectOpenIssues(full, filePath).text
  }
}
/** 问题清单「每轮注入瘦身」（纯函数）：整份清单每轮进 system 体量过大，会顶到模型上下文上限。
 *  本函数只挑未闭合项进注入——按行分类，不假设表只有一张：
 *    · 首个状态行之前的抬头（标题/原则/表头/分隔行）原样；
 *    · 任何位置的状态行（`| ID | … | **状态** | …`）：状态列以 **closed 开头的丢弃，其余原样保留；
 *    · 「### 」详情节：该节自带 `- 状态：` 行且非 closed 的保留，但只留 状态/为什么没解决/回头条件 三行字段；
 *      状态 closed 的丢；没有状态行的分组登记节与 `## ` 维护规则段不注入；
 *    · 末尾一行指针指向全文文件（closed 条数与全文路径）。
 *  返回 { text, slim, kept, dropped }。认不出格式（无任何状态行）→ slim=false、text=全文原样（宁可不瘦身，不得丢项）。 */
export function selectOpenIssues(full, filePath = '') {
  const raw = String(full ?? '')
  const lines = raw.split(/\r?\n/)
  const statusRe = /^\*\*(open|closed|in_progress|parked|blocked)\b/i
  const closedRe = /^\*\*closed\b/i
  const cellsOf = (l) => l.replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim())
  const statusOfRow = (l) => { if (!/^\|/.test(l)) return null; return cellsOf(l).find((c) => statusRe.test(c)) || null }
  const firstStatus = lines.findIndex((l) => statusOfRow(l) !== null)
  if (firstStatus < 0) return { text: raw, slim: false, kept: 0, dropped: 0 }
  const keepField = /^- (状态|为什么没解决|回头条件)\s*[：:]/
  const stateField = /^- 状态\s*[：:]\s*(.*)$/
  const out = []
  let kept = 0
  let dropped = 0
  let droppedRows = 0
  let droppedClosed = 0
  let droppedGroups = 0
  // 1) 抬头到首个状态行之前
  out.push(lines.slice(0, firstStatus).join('\n').replace(/\n+$/, ''))
  let cur = null
  // 状态值可能带粗体/斜体/行内代码外壳（如 `- 状态：**closed**（…`），判前剥掉前导修饰符
  const bareState = (s) => String(s ?? '').replace(/^[\s*_`]+/, '').trim()
  const flushDetail = () => {
    if (!cur) return
    const st = cur.state === null ? null : bareState(cur.state)
    if (st === null) { dropped++; droppedGroups++; cur = null; return }
    if (/^closed\b/i.test(st)) { dropped++; droppedClosed++; cur = null; return }
    kept++
    out.push('', cur.head, ...cur.fields)
    cur = null
  }
  for (let i = firstStatus; i < lines.length; i++) {
    const l = lines[i]
    if (/^###\s+/.test(l)) { flushDetail(); cur = { head: l, fields: [], state: null }; continue }
    if (/^##\s+/.test(l)) { flushDetail(); cur = null; continue }
    const stRow = statusOfRow(l)
    if (stRow !== null) {
      // 散落在详情之间的追加清单行（本档主表后还有两段追加表）：先收掉当前详情，再按状态行规则取舍
      flushDetail()
      if (closedRe.test(stRow)) { droppedRows++; continue }
      out.push(l)
      continue
    }
    if (cur) {
      if (keepField.test(l)) cur.fields.push(l)
      const m = l.match(stateField)
      if (m) cur.state = m[1]
      continue
    }
    // 非状态行：只保留表头/分隔行（在主表抬头已含；散落表头中段出现时保留）
    if (/^\|\s*ID\s*\|/.test(l) || /^\|[-| :]+\|$/.test(l)) out.push(l)
  }
  flushDetail()
  const pointer = `〔注入精简：本段只含未闭合项——未闭合清单行原样 + 每条未闭合项只留 状态/为什么没解决/回头条件 三行字段；不进每轮注入的有：${droppedRows} 条 closed 清单行、${droppedClosed} 条 closed 详情节、${droppedGroups} 个分组登记节，以及维护规则段；需要时读全文：${filePath}〕`
  const text = out.join('\n').replace(/\n{3,}/g, '\n\n').trimEnd() + '\n' + pointer + '\n'
  // 只有「确实丢了 closed 项」才启用瘦身；一条都没丢（无 closed 项）→ 全文原样（不含多出的指针行）
  if (droppedRows === 0) return { text: raw, slim: false, kept, dropped }
  return { text, slim: true, kept, dropped }
}
/** 目标树读取器：读全文后只注入「L3 本周目标 + L4 当下动作」段（维护规则/说明不注入）。 */
export function makeGoalsReader(cfg = {}) {
  return (context) => {
    const full = readOrMissing(resolveGoalsPath(cfg, context), GOALS_MISSING_TEXT)
    if (full.startsWith(GOALS_MISSING_TEXT)) return full
    // 提取从「## L3」到「## 维护规则」之间的内容（L3+L4+回溯链），缺标记则退回全文前 1200 字符
    const s = full.indexOf('## L3')
    const e = full.indexOf('## 维护规则')
    if (s >= 0) {
      const head = full.slice(0, full.indexOf('\n', full.indexOf('# GOAL_TREE')) > 0 ? full.indexOf('\n') : 0)
      const body = e > s ? full.slice(s, e) : full.slice(s)
      return head + '\n（以下为目标链 L3 本周→L4 当下动作；完整树见 GOAL_TREE.md）\n\n' + body.trim() + '\n'
    }
    return full.slice(0, 1200)
  }
}
/** 项目愿望列表读取器（WISHLIST 全文，短；当前链标「当前」）。 */
export function makeWishlistReader(cfg = {}) {
  return (context) => readOrMissing(resolveWishlistPath(cfg, context), WISHLIST_MISSING_TEXT)
}

/** 自检断言（纯函数直调，独立于 apply）。无 context 调用=兜底路径。 */
export function selfcheckMainline(cfg = {}, readFileImpl = null, context = undefined) {
  const read =
    readFileImpl ??
    ((p) => {
      try {
        return fs.readFileSync(p, 'utf8')
      } catch {
        return null
      }
    })
  const mainlinePath = resolveMainlinePath(cfg, context)
  const results = []
  results.push({ check: 'section-name', pass: MAINLINE_SECTION === 'xx-style/mainline' })
  const reader = makeMainlineReader(cfg)
  results.push({ check: 'text-is-function', pass: typeof reader === 'function' })
  const rendered = reader(context)
  let expected
  try {
    expected = read(mainlinePath)
  } catch {
    expected = null
  }
  const filePresent = typeof expected === 'string' && expected.replace(/^\uFEFF/, '').trim().length > 0
  if (filePresent) {
    results.push({ check: 'content-equals-file', pass: rendered === expected, note: `路径 ${mainlinePath}` })
  } else {
    results.push({ check: 'missing-warning', pass: rendered.startsWith(MAINLINE_MISSING_TEXT), note: `缺失警示生效（预期路径 ${mainlinePath}）` })
  }
  results.push({ check: 'missing-text-constant', pass: MAINLINE_MISSING_TEXT.length > 0 && MAINLINE_MISSING_TEXT.includes('主线缺失') })
  return { mainlinePath, results }
}

/** 只读边界源码扫：传入本模块源码文本，断言代码区无写调用（检测器自身字符串除外）。 */
export function checkWriteBoundary(sourceText) {
  const src = String(sourceText ?? '')
  const forbidden = ['writeFileSync', 'appendFileSync', 'rmSync', 'unlinkSync', 'createWriteStream']
  const hits = forbidden.filter((w) => src.includes(w))
  return { pass: hits.length === 0, hits }
}

// ───────── 仓库口径判定（产品仓库 / 开发仓库）─────────
/** 向上父目录链上限（与各包配置目录上行链同值） */
const REPO_PARENT_LIMIT = 64
const REPO_ROLE_NAMES = Object.freeze({ product: '产品仓库', dev: '开发仓库' })

function hasGitDir(dir, io) {
  try {
    return io.existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

/** 从 start 向上（含 start）找第一个含 .git 的目录；找不到返回 null */
function findGitRoot(start, io) {
  let cur = start
  for (let i = 0; i < REPO_PARENT_LIMIT; i++) {
    if (hasGitDir(cur, io)) return cur
    const parent = path.dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
  return null
}

function readJson(file, io) {
  try {
    const v = JSON.parse(io.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null
  } catch {
    return null
  }
}

/**
 * 判定会话所在仓库的口径。只看目录结构与两个 JSON，不读文件内容、不用词表。
 *
 * 信号（前者优先）：
 *   declared  仓库根有 xx-style.repo.json（或 .agent_config/repo.json）写 {"role":"product"|"dev"} —— 决定性
 *   nested    root 之上还有另一个 .git 目录（一个仓库嵌在另一个仓库里）→ 内层多为独立发布单元 → product +2
 *   publish   root/package.json 的发布字段：version / files / publishConfig / 作用域名各 +1，private −1
 *   workshop  root 下有 .tmp-* 目录 +1；reports/ 里 GATE_*.md ≥5 个 +1 → 开发工场特征
 * 计分：≥2 → product；≤−2 → dev；非 0 的小分 → 对应角色、置信低；0 → unknown（不猜）。
 *
 * @param context  宿主 assemble context（取会话 cwd）
 * @param cfg      { cwd?: string 覆盖起点（测试用）, fs?: {existsSync,readFileSync,readdirSync} }
 * @returns {{ root: string, role: 'product'|'dev'|'unknown', confidence: 'declared'|'high'|'low'|'none', signals: Array<{id:string,weight:number,hit:boolean,detail:string}> }}
 */
export function classifyRepo(context, cfg = {}) {
  const io = cfg?.fs ?? fs
  const start = typeof cfg?.cwd === 'string' && cfg.cwd ? path.resolve(cfg.cwd) : workspaceOf(context)
  const signals = []
  const sig = (id, weight, hit, detail) => signals.push({ id, weight, hit: hit === true, detail })

  if (!start) {
    return { root: '', role: 'unknown', confidence: 'none', signals }
  }
  const root = findGitRoot(start, io) ?? start

  // declared
  let declared = null
  let declaredFile = ''
  for (const rel of ['xx-style.repo.json', path.join('.agent_config', 'repo.json')]) {
    const file = path.join(root, rel)
    const v = readJson(file, io)
    if (v && (v.role === 'product' || v.role === 'dev')) { declared = v.role; declaredFile = rel; break }
  }
  sig('declared', 0, declared !== null, declared ? `${declaredFile} 声明 role=${declared}` : '仓库根无口径声明文件')
  if (declared) return { root, role: declared, confidence: 'declared', signals }

  // nested
  const outer = path.dirname(root) === root ? null : findGitRoot(path.dirname(root), io)
  const nested = outer !== null
  sig('nested', nested ? 2 : 0, nested, nested ? `root 之上另有仓库 ${outer}` : 'root 之上无其他仓库')

  // publish
  const pkg = readJson(path.join(root, 'package.json'), io)
  let publish = 0
  const why = []
  if (pkg) {
    if (typeof pkg.version === 'string' && pkg.version) { publish += 1; why.push('version') }
    if (Array.isArray(pkg.files) && pkg.files.length > 0) { publish += 1; why.push('files') }
    if (pkg.publishConfig && typeof pkg.publishConfig === 'object') { publish += 1; why.push('publishConfig') }
    if (typeof pkg.name === 'string' && pkg.name.startsWith('@') && pkg.name.includes('/')) { publish += 1; why.push('scoped name') }
    if (pkg.private === true) { publish -= 1; why.push('private') }
  }
  sig('publish', publish, publish !== 0, pkg ? `package.json ${why.length ? why.join('+') : '无发布字段'}` : '无 package.json')

  // workshop
  let workshop = 0
  const wwhy = []
  let names = []
  try {
    names = io.readdirSync(root)
  } catch {
    names = []
  }
  if (names.some((n) => typeof n === 'string' && n.startsWith('.tmp-'))) { workshop += 1; wwhy.push('.tmp-* 目录') }
  try {
    const gate = io.readdirSync(path.join(root, 'reports')).filter((n) => typeof n === 'string' && /^GATE_.*\.md$/i.test(n))
    if (gate.length >= 5) { workshop += 1; wwhy.push(`reports/GATE_*.md ${gate.length} 个`) }
  } catch {
    /* 无 reports/ */
  }
  sig('workshop', workshop, workshop > 0, wwhy.length ? wwhy.join('、') : '无工场目录特征')

  const score = (nested ? 2 : 0) + publish - workshop
  if (score >= 2) return { root, role: 'product', confidence: 'high', signals }
  if (score <= -2) return { root, role: 'dev', confidence: 'high', signals }
  if (score > 0) return { root, role: 'product', confidence: 'low', signals }
  if (score < 0) return { root, role: 'dev', confidence: 'low', signals }
  return { root, role: 'unknown', confidence: 'none', signals }
}

/** 仓库根相对会话工作区的写法（派发卫生段与收官提醒共用）：根＝工作区 → `.`；在工作区内 → 相对路径；在工作区外 → 只留仓库名（`…/<name>`）。
 *  取不到工作区或 root 本身不是绝对路径 → 原样返回（既有单测与无 cwd 场景不变）。保留「这是哪个仓库、是不是工作区、往上几层」，只丢盘符与用户目录。 */
export function repoScopeRel(root, context) {
  const r = String(root ?? '')
  if (!r || !path.isAbsolute(r)) return r
  const ws = workspaceOf(context)
  if (!ws) return r
  const rel = path.relative(ws, r)
  if (!rel) return '.'
  if (!rel.startsWith('..') && !path.isAbsolute(rel)) return rel.split(path.sep).join('/')
  return '…/' + path.basename(r)
}

/** 仓库口径行（给派发卫生段与收官提醒共用）：「<角色> <root 相对工作区>（判定信号 N 条）」；给 context 时 root 按会话工作区相对化（E.2） */
export function repoScopeLabel(verdict, context = null) {
  if (!REPO_ROLE_NAMES[verdict?.role]) return `仓库口径未定（${verdict?.root ?? ''}）`
  const n = (verdict.signals ?? []).filter((s) => s.hit).length
  return `${verdict.role === 'product' ? '产品仓库' : '开发仓库'} ${repoScopeRel(verdict.root, context)}（判定信号 ${n} 条）`
}
