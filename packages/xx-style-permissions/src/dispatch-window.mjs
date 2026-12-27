// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/src/dispatch-window.mjs — 派发窗口冻结状态机（纯数据，无 IO）
 *
 * 作用：主会话派出子代理后到子代理全部结束前，本会话写过的文件保持只读。
 *   只冻结「wait 阻塞期间」不够——窗口是「派出 → 子席终结」整段：
 *   违规 edit 发生在「派出后、wait 前」的间隙，不在 wait_agent 阻塞期内。
 *   验收对象是活仓库，验收结论只能锚哈希版本；中途改动会让验收作废并触发返工。
 *
 * 设计（闸在请求端拦截：tools/pre-execute 返回 deny，不靠模型记得）：
 *   - 窗口 = 父会话名下活跃子席计数 > 0。子席注册走 agent/created
 *     （parentSession 判定：header.parentSession ?? session.parentSession）；
 *     注销走 agent/disposed + subagent/end 双订阅；session/disposed 兜底清理。
 *   - 验收面 = **当前活跃子席**读过的文件集合（按子席分桶记：tool/call read/grep/glob 的路径参数，客观量）。
 *     冻结 = 活跃子席 > 0 ∧ 目标 ∈ 当前活跃子席的读集。判据只看读事件：子席没读过的文件不冻（冻住子席不读的文件
 *     只会挡住主会话的合法并行）；写历史仍由 noteWrite 记入，只作 touched 观测面与快照，不进冻结判据。
 *   - A4：读面按子席记（parent -> Map<childId, Set<path>>）。turn/end 只摘活跃（续聊同子席重开仍冻）；
 *     agent/disposed、subagent/end、session/disposed 任一到达即剔除该子席的读记录。换派新子席 B 后，
 *     旧子席 A 的读不进冻结判据（B 没读 X → 写 X 不冻）。
 *   - B1：grep/glob 的 path 常是目录。读面不展开文件系统（纯数据无 IO），改为对写入路径做目录前缀匹配：
 *     目标精确命中某条读记录，或目标落在某条读过的路径（目录）之下（前缀 + '/'）即冻。零 IO、成本有界。
 *   - 冻结动作 = 接线层在 tools/pre-execute 对「写面工具 ∧ 窗口冻结 ∧ 目标 ∈ 验收面」
 *     返回 deny + 一步可达引导（疏优于堵：给「等回报后改」与「interrupt_agent 停席后改」两条路）。
 *
 * 已知边界（如实，README/报告同文）：
 *   - shell 写面（bash/pwsh）不做硬拦：命令文本写文件无静态可靠判定；上述违规形态是
 *     edit（结构化写），已覆盖本案；shell 面由主会话提示段（dispatch-hygiene）教。
 *   - 只冻结直接父会话：孙席场景（子席再派席）时祖父不冻结。
 *   - 验收面在 pre-execute 放行时点记录：M2/宿主在 M3 放行后仍拒绝的调用会留在集合里
 *     （多拦方向，保守可接受）；ask 被用户批准执行的写不进集合（少拦方向，danger-full-access
 *     下不触发，如实标注）。
 *   - 死锁面：注销事件全丢时窗口泄漏——模型可 interrupt_agent 主动杀席触发 disposed 解冻
 *     （引导文本含此路）；session/disposed 兜底整键清理。
 *   - 豁免面（双键）：xx/reqmanager 会话（header.agentPreset 命中，或会话首条工单/用户消息带「客户经理」角色信号）写
 *     「会话工作目录根下的 REQ.jsonl」（规范化后 dirname === 会话 cwd 根、basename 大小写不敏感）不冻结——
 *     台账是客户经理唯一审计面，子席在跑时也必须能入账（见 isReqmanagerLedgerExempt）。
 *     只认规范根路径：子目录/其它目录的 REQ.jsonl、含 `..` 的写法、UNC 路径一律不豁免。
 */

import { slashPath } from './rules.mjs'
import path from 'node:path'

/** 「客户经理」角色信号（角色信号兜底形态：默认主会话无 preset header；与 xx-style/subagent-system 同一套正则口径的独立副本） */
const REQMANAGER_ROLE_RE = /reqmanager|客户经理/i
const REQMANAGER_PROMPT_RE =
  /(?:^|\n)\s*(?:#+\s*)?(?:角色|role)\s*[:：]\s*(?:xx\/)?(?:reqmanager|客户经理)|(?:你是|作为|担任|you are|act as)\s*(?:本次(?:任务|工单)?的?|这个(?:任务|工单)的?|一名|一位|a|an|the)?\s*(?:客户经理|reqmanager)/i
const PROMPT_HEAD_CHARS = 600

function contentText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('\n')
}

/** 从会话对象收集角色信号（读 log/snapshotEvents 失败一律按无信号处理，不炸冻结判定） */
function collectSessionSignals(session) {
  const labels = []
  const prompts = []
  try {
    const header = session?.header ?? {}
    for (const key of ['label', 'name', 'description', 'agentName']) {
      if (typeof header[key] === 'string' && header[key]) labels.push(header[key])
    }
    const log = Array.isArray(session?.log) ? session.log : typeof session?.snapshotEvents === 'function' ? session.snapshotEvents() : []
    for (const ev of log) {
      if (!ev || typeof ev !== 'object') continue
      if (ev.type === 'subagent/descriptor') {
        const label = ev.data?.label ?? ev.data?.name
        if (typeof label === 'string' && label) labels.push(label)
      } else if (ev.type === 'agent/inbox/spliced') {
        const inserted = Array.isArray(ev.data?.inserted) ? ev.data.inserted : []
        for (const m of inserted) prompts.push(contentText(m?.content))
      } else if (ev.type === 'user/message') {
        prompts.push(contentText(ev.data?.message?.content ?? ev.data?.content))
      }
    }
  } catch {
    /* 读取失败按无信号处理 */
  }
  return { labels, prompts }
}

/** 会话首条工单/用户消息是否带「客户经理」角色信号（失败按无信号处理） */
function sessionHasReqmanagerSignal(session) {
  try {
    const { labels, prompts } = collectSessionSignals(session)
    if (labels.some((l) => typeof l === 'string' && REQMANAGER_ROLE_RE.test(l))) return true
    return prompts.some((p) => typeof p === 'string' && p && REQMANAGER_PROMPT_RE.test(p.slice(0, PROMPT_HEAD_CHARS)))
  } catch {
    return false
  }
}

/** 路径归一（跨 sep/大小写；与 engine.mjs isInsideWorkdir 同口径） */
function normFile(p) {
  return slashPath(String(p ?? '')).toLowerCase()
}

/**
 * 客户经理台账豁免（双键）：会话角色为客户经理（agentPreset === 'xx/reqmanager'，或首条工单/用户消息带
 * 「客户经理」角色信号——角色信号兜底形态下默认主会话无 preset header）且写入目标规范化后恰为 `<会话 cwd>/REQ.jsonl`。
 *   - filePath 含 `..` 路径段、或为 UNC 路径（`\\server\share`、`//server/share`）→ 不豁免；
 *   - path.resolve(会话 cwd, filePath) 后要求 dirname === 会话 cwd 根（大小写不敏感）且 basename === REQ.jsonl（大小写不敏感）；
 *   - 缺会话 cwd（null/空串）→ 不豁免（fail-closed）；
 *   - 只豁免这一个台账文件；子目录/其它目录的同名文件、以及子席读过的源码/报告照旧按派发窗口冻结。
 * @param {string} filePath 写入目标（相对或绝对，/ 与 \ 均可）
 * @param {string} agentPreset 会话身份（header.agentPreset 原值；可为 null）
 * @param {string} sessionCwd 会话工作目录（宿主 session.header.cwd 或 session.cwd）
 * @param {object} [session] 会话对象（可选；带角色信号时用于双键判定，缺省只按 agentPreset 判）
 */
export function isReqmanagerLedgerExempt(filePath, agentPreset, sessionCwd, session = null) {
  const presetHit = String(agentPreset ?? '') === 'xx/reqmanager'
  const roleHit = session !== null && sessionHasReqmanagerSignal(session)
  if (!presetHit && !roleHit) return false
  if (typeof filePath !== 'string' || filePath === '') return false
  if (typeof sessionCwd !== 'string' || sessionCwd.trim() === '') return false
  // 含 `..` 路径段（/ 或 \ 分隔，含开头/结尾）一律不豁免：不做「先绕出去再回来」的规范化放行。
  if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(filePath)) return false
  // UNC / 设备路径不豁免。
  if (/^[\\/]{2}/.test(filePath) || /^[\\/]{2}/.test(sessionCwd)) return false
  const root = path.resolve(sessionCwd)
  if (/^[\\/]{2}/.test(root)) return false
  const resolved = path.resolve(root, filePath)
  if (path.dirname(resolved).toLowerCase() !== root.toLowerCase()) return false
  return path.basename(resolved).toLowerCase() === 'req.jsonl'
}

/** 写面工具 → 参数里的目标路径（write/edit 的 file_path|path；无路径形态返回 null） */
export function writeTargetOf(args) {
  const a = args ?? {}
  const t = a.file_path ?? a.path ?? a.notebook_path
  return typeof t === 'string' && t !== '' ? t : null
}

/** DSH 写面工具名（硬拦面；shell 不在内——见头注边界） */
export const DISPATCH_WRITE_TOOLS = ['write', 'edit']

export function isWriteToolName(name) {
  return DISPATCH_WRITE_TOOLS.includes(String(name ?? ''))
}

/**
 * 创建派发窗口状态机。
 * @returns {{
 *   onAgentCreated(payload|agent): void,
 *   onAgentDisposed(payload): void,
 *   onSubagentEnd(payload): void,
 *   onSessionDisposed(session): void,
 *   noteWrite(sessionId, filePath): void,
 *   checkWrite(sessionId, filePath): { frozen: boolean, touched: boolean, activeCount: number, children: string[] },
 *   snapshot(): object,
 *   reset(): void,
 * }}
 */
export function createDispatchWindow() {
  // parentSessionId -> Set<childAgentId>
  const active = new Map()
  // parentSessionId -> Map<normPath, { raw, at }>
  const touched = new Map()
  // childAgentId -> parentSessionId（反向索引：disposed 只带 child id 时反查）
  const childParent = new Map()
  // parentSessionId -> Map<childId, Set<normPath>>（按子席记读：read/grep/glob 的路径参数；dispose 时只剔该子席的桶）
  const childReads = new Map()
  // noteChildRead 直调形态（不带 childId）的匿名桶：仅在有活跃子席时参与判据（兼容旧签名/测试直调）
  const ANON_CHILD = '*'

  /** 子席读面工具（记「读过」的事件源；与 read-before-write RBW_READ_TOOL 同族，扩 grep/glob） */
  const READ_TOOL_NAMES = ['read', 'grep', 'glob']

  const parentOf = (agent) =>
    agent?.session?.header?.parentSession ?? agent?.session?.parentSession ?? null

  /** 读面路径归一：小写 + 反斜杠转正斜杠 + 去尾斜杠（目录前缀匹配用；盘根 c:/ → c: 前缀 c:/ 仍命中盘内） */
  function normReadTarget(p) {
    return normFile(p).replace(/\/+$/, '')
  }

  /** 记某子席读过/扫过的路径，挂到父会话的该子席桶下 */
  function recordChildRead(parent, childId, target) {
    const key = normReadTarget(target)
    if (!key) return
    let byChild = childReads.get(parent)
    if (!byChild) { byChild = new Map(); childReads.set(parent, byChild) }
    let set = byChild.get(childId)
    if (!set) { set = new Set(); byChild.set(childId, set) }
    set.add(key)
  }

  /** 剔除某子席在父会话读集里的全部贡献；桶空则连父键一起删 */
  function forgetChildReads(parent, childId) {
    const byChild = childReads.get(parent)
    if (!byChild) return
    byChild.delete(childId)
    if (byChild.size === 0) childReads.delete(parent)
  }

  /** 读面命中：精确命中，或写目标落在某条读过路径（目录）之下（B1 前缀匹配） */
  function readSetHit(set, key) {
    if (!set || !key) return false
    if (set.has(key)) return true
    for (const r of set) {
      if (r !== '' && key.startsWith(r + '/')) return true
    }
    return false
  }

  function onAgentCreated(payload) {
    const agent = payload?.agent ?? payload
    if (!agent || typeof agent !== 'object') return
    const childId = agent?.id ?? agent?.session?.id
    if (childId == null) return
    const parent = parentOf(agent)
    if (parent == null || parent === '') return // 非子代理（主会话）不注册
    let set = active.get(parent)
    if (!set) { set = new Set(); active.set(parent, set) }
    set.add(childId)
    childParent.set(childId, parent)
  }

  // 注销：payload 形态同 subagent-system.mjs 的三形态取 id，反向索引清计数
  function releaseChild(childId) {
    if (childId == null) return
    const parent = childParent.get(childId)
    if (parent !== undefined) {
      const set = active.get(parent)
      if (set) {
        set.delete(childId)
        if (set.size === 0) active.delete(parent)
      }
      childParent.delete(childId)
      forgetChildReads(parent, childId)
      return
    }
    // 反向索引缺失（end 事件形态无映射）：从三形态 id 兜底扫一遍
    const idStr = String(childId)
    for (const [parent, set] of [...active]) {
      if (set.has(idStr) || set.has(childId)) {
        set.delete(idStr); set.delete(childId)
        if (set.size === 0) active.delete(parent)
      }
    }
    // 反向索引缺失时读桶也可能还在：按原始 id 与字符串 id 两形态剔
    for (const parent of [...childReads.keys()]) {
      forgetChildReads(parent, childId)
      forgetChildReads(parent, idStr)
    }
  }

  function onAgentDisposed(payload) {
    const id = payload?.agent?.session?.id ?? payload?.agent?.id ?? payload?.sessionId ?? payload?.id
    releaseChild(id)
  }

  function onSubagentEnd(payload) {
    releaseChild(payload?.id ?? payload?.sessionId ?? payload?.agent?.id)
  }

  // —— 回合边界释放/重开（中断泄漏修复）——
  // 根因：主会话 interrupt_agent 中止子席 → 宿主只 abort 该子席当前回合（dsh-subagent manager.interrupt：
  // controller.abort + agent.cancel({keepInBox:true})），子席 agent 仍留在注册表可续聊 → agent/disposed 不发；
  // 其 run 未终结 → subagent/end 不发。两条释放通道都不到达，计数永不回落，本会话写过的文件此后永远被 deny。
  // 不变量：子席回合结束（会话日志 turn/end，无论 completed/aborted/error）＝它此刻不在执行工具＝验收面不在被读。
  // 续聊（父会话 send_message）会让同一子会话再发 turn/start → 重新计入活跃。childParent 保留供重开时反查父链。
  function onSessionEvent(session, event) {
    const id = session?.id ?? session?.sessionId
    if (id == null || id === '') return
    const type = event?.type
    if (type === 'turn/end') {
      const parent = childParent.get(id)
      if (parent === undefined) return // 不是已注册子席
      const set = active.get(parent)
      if (set) { set.delete(id); if (set.size === 0) active.delete(parent) }
      // 不清该子席的读桶：续聊（同子席 turn/start 重开）读面仍在；换派别的子席时只查活跃子席的桶，旧桶不命中
      return
    }
    if (type === 'turn/start') {
      const parent = childParent.get(id)
      if (parent === undefined) return // 陌生会话不凭空开窗（子席须先经 agent/created 注册）
      let set = active.get(parent)
      if (!set) { set = new Set(); active.set(parent, set) }
      set.add(id)
      return
    }
    // 已注册子席的读面调用（read/grep/glob）→ 记入该子席自己的读桶；这是冻结判据的唯一来源。
    if (type === 'tool/call') {
      const parent = childParent.get(id)
      if (parent === undefined) return
      const name = String(event?.data?.name ?? event?.data?.toolName ?? '')
      if (!READ_TOOL_NAMES.includes(name)) return
      const rawArgs = event?.data?.args ?? event?.data?.arguments ?? event?.data?.input ?? {}
      let args = rawArgs
      if (typeof rawArgs === 'string') { try { args = JSON.parse(rawArgs) } catch { args = {} } }
      const target = args?.file_path ?? args?.path ?? args?.filePath
      if (typeof target !== 'string' || target === '') return
      recordChildRead(parent, id, target)
    }
  }

  function onSessionDisposed(session) {
    const id = session?.id ?? session?.sessionId
    if (id == null) return
    if (childParent.has(id)) releaseChild(id) // 子席会话被销毁：摘活跃并剔它的读桶（A4）
    active.delete(id)
    touched.delete(id)
    childReads.delete(id) // 父会话被销毁：整键清（含其名下所有子席读桶）
    for (const [childId, parent] of [...childParent]) {
      if (parent === id) childParent.delete(childId)
    }
  }

  function noteWrite(sessionId, filePath) {
    if (sessionId == null || typeof filePath !== 'string' || filePath === '') return
    let m = touched.get(sessionId)
    if (!m) { m = new Map(); touched.set(sessionId, m) }
    const key = normFile(filePath)
    m.set(key, { raw: filePath, at: Date.now() })
  }

  /** 子席读过记入（接线层可直接调；onSessionEvent 已自动从子席 tool/call 取）。childId 省略＝匿名桶（直调形态）。 */
  function noteChildRead(parentSessionId, filePath, childId = ANON_CHILD) {
    if (parentSessionId == null || typeof filePath !== 'string' || filePath === '') return
    recordChildRead(parentSessionId, childId, filePath)
  }

  /**
   * 冻结判定（接线层 tools/pre-execute 写面调用前查）。
   * frozen = 该会话有活跃子席 ∧ 目标 ∈ 当前活跃子席的读面（N3 + A4 + B1：客观量=子席读事件；只查活跃子席的桶；
   * 目录读面按前缀命中；主会话写历史只作 touched 观测面）。
   */
  function checkWrite(sessionId, filePath) {
    if (sessionId == null) return { frozen: false, touched: false, activeCount: 0, children: [] }
    const set = active.get(sessionId)
    const children = set ? [...set] : []
    const t = touched.get(sessionId)
    const hit = t && filePath ? t.has(normFile(filePath)) : false
    const key = filePath ? normReadTarget(filePath) : ''
    const byChild = childReads.get(sessionId)
    let readHit = false
    if (byChild && key && children.length > 0) {
      const anon = byChild.get(ANON_CHILD)
      if (anon && readSetHit(anon, key)) readHit = true
      else {
        for (const c of children) {
          if (readSetHit(byChild.get(c), key)) { readHit = true; break }
        }
      }
    }
    return {
      frozen: children.length > 0 && readHit,
      touched: hit,
      childRead: readHit,
      activeCount: children.length,
      children,
    }
  }

  function snapshot() {
    const out = { activeParents: {}, touchedFiles: {}, childReads: {} }
    for (const [p, set] of active) out.activeParents[p] = [...set]
    for (const [s, m] of touched) out.touchedFiles[s] = [...m.keys()]
    for (const [p, byChild] of childReads) {
      const all = new Set()
      for (const s of byChild.values()) for (const f of s) all.add(f)
      if (all.size > 0) out.childReads[p] = [...all]
    }
    return out
  }

  function reset() {
    active.clear(); touched.clear(); childParent.clear(); childReads.clear()
  }

  return {
    onAgentCreated, onAgentDisposed, onSubagentEnd, onSessionEvent, onSessionDisposed,
    noteWrite, noteChildRead, checkWrite, snapshot, reset,
  }
}

/** deny 文案（一步可达，疏优于堵：两条出路——等回报 / 停席） */
export function dispatchFreezeDenyReason(filePath, activeCount) {
  return (
    `写被拦：你有 ${activeCount} 个子代理席正在跑，${filePath} 是其中某个子席读过的文件——` +
    '它正在验证/使用它的当前状态，现在改动会让结论作废并触发对方返工。' +
    '两条路：①把改动记进 reports/TASK_GRAPH.md 待落段，照看板节点行格式写一行：- [ID] <对象> ── 待派 ── <改期条件>（改期条件例：全部子席回报后），等全部子席回报后再改；②确需立即改，先 interrupt_agent 停掉验收席并说明原因再改。'
  )
}
