// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows · src/compileGate.mjs — WORKFLOW_DEF 编译闸（纯函数，不碰宿主、不碰 fs）
//
// 职责：判断外包 judge-and-derive 产出的 WORKFLOW_DEF 在「登记 / 调度席批准」之前
// 过十道结构闸（CG1–CG10）；每条 error 带 code / step? / message / fix（fix 必须一步可达）。
// 另导出路由：先匹配已登记模板（matchKeywords）→ 命中直跑；未命中起 judge-and-derive（depth+1）；depth≥3 回调度席。
// 入参：{ def, roster, schemas, templates, baseDepth, remainingBudget }
//   roster          ：名册（['xx/scout', …] 或 [{id, write?}, …]）；write:true 表示该席带写工具
//   schemas         ：loadSchemas() 的 map（含 WORKFLOW_DEF），或 schema 名数组
//   templates       ：已登记模板 map（templates/ + pipelines/ + 派生注册表）
//   remainingBudget ：调度席给的剩余预算（maxAgents / maxParallel / durationMs / rateTokensPerSecond；可缺键）
import { validateSchema } from './runner.mjs'

export const JUDGE_TEMPLATE_NAME = 'judge-and-derive'
export const MAX_DEPTH = 3
export const MAX_STEPS = 12
export const BUDGET_KEYS = Object.freeze(['maxAgents', 'maxParallel', 'durationMs', 'rateTokensPerSecond'])
export const WORKFLOW_DEF_REQUIRED = Object.freeze(['schemaVersion', 'name', 'whenToUse', 'matchKeywords', 'steps', 'qc', 'budgetRequest', 'provenance'])
/** 写路径不许落进的受保护目录（归一为小写段名 → 给人看的名称）。 */
export const PROTECTED_WRITE_DIRS = Object.freeze([
  ['templates', 'templates/'],
  ['schemas', 'schemas/'],
  ['registry', 'registry/'],
  ['statedir', 'stateDir/'],
  ['pipelines', 'pipelines/'],
])

const FALLBACK_DEF_SCHEMA = {
  type: 'object',
  properties: {
    schemaVersion: { type: 'string' },
    name: { type: 'string' },
    whenToUse: { type: 'string' },
    matchKeywords: { type: 'array' },
    steps: { type: 'array' },
    qc: { type: 'object' },
    budgetRequest: { type: 'object' },
    provenance: { type: 'object' },
  },
  required: [...WORKFLOW_DEF_REQUIRED],
}

function rosterEntries(roster) {
  const out = []
  if (!roster) return out
  if (Array.isArray(roster)) {
    for (const r of roster) {
      if (typeof r === 'string') out.push({ id: r })
      else if (r && typeof r === 'object' && typeof r.id === 'string') out.push(r)
    }
  } else if (roster instanceof Set) {
    for (const r of roster) if (typeof r === 'string') out.push({ id: r })
  } else if (typeof roster === 'object') {
    for (const [id, v] of Object.entries(roster)) out.push(v && typeof v === 'object' ? { id, ...v } : { id })
  }
  return out
}

function templateMap(templates) {
  const out = {}
  if (!templates) return out
  if (Array.isArray(templates)) {
    for (const t of templates) if (t && typeof t.name === 'string') out[t.name] = t
  } else if (typeof templates === 'object') {
    for (const [k, t] of Object.entries(templates)) if (t && typeof t === 'object') out[t.name ?? k] = t
  }
  return out
}

function schemaNameSet(schemas) {
  if (!schemas) return new Set()
  if (Array.isArray(schemas)) return new Set(schemas)
  if (schemas instanceof Set) return new Set(schemas)
  return new Set(Object.keys(schemas))
}

/** 名册项是否带写工具（write:true / hasWrite:true / writeTools:true / tools 含 write|edit|apply_patch）。 */
function seatHasWrite(entry) {
  if (!entry || typeof entry !== 'object') return false
  if (entry.write === true || entry.hasWrite === true || entry.writeTools === true) return true
  if (Array.isArray(entry.tools) && entry.tools.some((t) => ['write', 'edit', 'apply_patch'].includes(String(t)))) return true
  return false
}

/** 写路径是否落进受保护目录（大小写不敏感、跨分隔符、忽略 {} 参数外衣）。返回该目录的显示名或 null。 */
export function protectedDirHit(p) {
  const norm = String(p ?? '').replace(/\\/g, '/').replace(/^\.\//, '').toLowerCase()
  const segs = norm.split('/').filter(Boolean).map((s) => s.replace(/[{}]/g, ''))
  for (const [seg, label] of PROTECTED_WRITE_DIRS) if (segs.includes(seg)) return label
  return null
}

/** 可用席：①seat 自带前缀且名册有同前缀席 → 同前缀席；②否则 → 名册里 xx/ 开头且非 xx/dispatcher 的席（全列不截）；③名册无 xx 席 → 回落全部名册前 8。 */
export const DISPATCHER_SEAT_ID = 'xx/dispatcher'
export function xxSeatsOf(entries) {
  return entries.map((e) => e.id).filter((id) => id.startsWith('xx/') && id !== DISPATCHER_SEAT_ID)
}
function familyOf(seat, entries) {
  const s = String(seat ?? '')
  const cut = s.lastIndexOf('/')
  const prefix = cut >= 0 ? s.slice(0, cut + 1) : ''
  const same = prefix ? entries.filter((e) => e.id.startsWith(prefix)).map((e) => e.id) : []
  if (same.length) return same
  const xx = xxSeatsOf(entries)
  return (xx.length ? xx : entries.map((e) => e.id)).slice(0, xx.length ? undefined : 8)
}

/** 一个已登记模板内部嵌套 workflow 的层数（防环：seen 去重）。 */
function templateDepthOf(name, tmap, seen = new Set()) {
  if (seen.has(name)) return 0
  seen.add(name)
  const t = tmap[name]
  let best = 0
  if (t && Array.isArray(t.steps)) {
    for (const s of t.steps) if (s && typeof s.workflow === 'string') best = Math.max(best, 1 + templateDepthOf(s.workflow, tmap, seen))
  }
  seen.delete(name)
  return best
}

/**
 * 编译闸（纯函数）。返回 { ok, errors:[{code, step?, message, fix}] }。
 * CG1 def-shape · CG2 seat-not-in-roster · CG3 schema-missing · CG4 write-undeclared/write-forbidden · CG5 depth-cap ·
 * CG6 budget-over · CG7 no-match-keywords/derive-depth-cap/self-judge · CG8 bad-dag · CG9 qc-required/qc-not-independent · CG10 too-large
 */
export function compileWorkflowDef({ def, roster, schemas, templates, baseDepth = 0, remainingBudget = {} } = {}) {
  const errors = []
  const push = (e) => errors.push(e)
  const entries = rosterEntries(roster)
  const rosterById = new Map(entries.map((e) => [e.id, e]))
  const tmap = templateMap(templates)
  const schemaNames = schemaNameSet(schemas)
  const wfSchema = schemas && !Array.isArray(schemas) && !(schemas instanceof Set) ? schemas.WORKFLOW_DEF : null
  const base = Number.isInteger(baseDepth) ? baseDepth : 0

  if (!def || typeof def !== 'object' || Array.isArray(def)) {
    push({ code: 'def-shape', message: 'WORKFLOW_DEF 必须是对象', fix: '按 schemas/WORKFLOW_DEF.json 回一份对象（含 schemaVersion/name/whenToUse/matchKeywords/steps/qc/budgetRequest/provenance）' })
    return { ok: false, errors }
  }

  // ── CG1 def-shape ──
  const shapeErrs = validateSchema(def, wfSchema ?? FALLBACK_DEF_SCHEMA)
  if (shapeErrs.length) {
    push({ code: 'def-shape', message: `定义不合 WORKFLOW_DEF schema：${shapeErrs.slice(0, 4).join('；')}`, fix: `按 schemas/WORKFLOW_DEF.json 补齐/改正字段（先修：${shapeErrs[0]}）` })
  }

  const steps = Array.isArray(def.steps) ? def.steps.filter((s) => s && typeof s === 'object' && !Array.isArray(s)) : []
  const workingSeats = new Set(steps.map((s) => s.seat).filter((x) => typeof x === 'string' && x))

  // ── CG10 too-large ──
  if (steps.length > MAX_STEPS) {
    push({ code: 'too-large', message: `steps=${steps.length} 超过上限 ${MAX_STEPS}`, fix: `把步骤合并/删减到 ≤${MAX_STEPS} 步（或把一段拆成带自己 qc 的子工作流）` })
  }

  // ── CG5 depth-cap（baseDepth+1 ≤ maxDepth；派生模板内的 workflow 子步按层深累加） ──
  const maxDepth = Number.isInteger(remainingBudget?.maxDepth) ? Math.min(MAX_DEPTH, remainingBudget.maxDepth) : MAX_DEPTH
  if (base + 1 > maxDepth) {
    push({ code: 'depth-cap', message: `层深超限：baseDepth=${base} → 派生层深 ${base + 1} > 上限 ${maxDepth}`, fix: `回调度席：这一层不再派生，按现有模板直跑或由调度席直派（层深封顶 ${MAX_DEPTH}）` })
  } else {
    for (const step of steps) {
      if (typeof step.workflow !== 'string') continue
      const sub = templateDepthOf(step.workflow, tmap)
      if (base + 1 + sub > maxDepth) {
        push({ code: 'depth-cap', step: step.id ?? null, message: `步骤 ${step.id} 的 workflow ${step.workflow} 再嵌套 ${sub} 层后层深 ${base + 1 + sub} > 上限 ${maxDepth}`, fix: `把步骤 ${step.id} 换成扁平步骤（seat+schema）或减少嵌套层数（≤${maxDepth}）` })
        break
      }
    }
  }
  // CG7 的 depth≥3 封顶：到顶不再起 judge（回调度席）
  if (base >= MAX_DEPTH) {
    push({ code: 'derive-depth-cap', message: `depth=${base} 已到封顶 ${MAX_DEPTH}：不能再派生（回调度席，不再起 ${JUDGE_TEMPLATE_NAME}）`, fix: `把任务交回调度席：按现有模板直跑或由调度席直派/直答（派生层深封顶 ${MAX_DEPTH}）` })
  }

  // ── CG7 matchKeywords 非空 / self-judge ──
  const kws = def.matchKeywords
  if (!Array.isArray(kws) || kws.length === 0 || kws.some((k) => typeof k !== 'string' || !k.trim())) {
    push({ code: 'no-match-keywords', message: 'matchKeywords 必须是非空字符串数组（终止性程序判据：下次命不命中靠它直跑）', fix: '给 matchKeywords 加至少一个任务关键词（如 ["只读代码走查"]），并去重' })
  }
  if (def.name === JUDGE_TEMPLATE_NAME) {
    push({ code: 'self-judge', message: `派生定义不得叫 ${JUDGE_TEMPLATE_NAME}（禁自递归判断）`, fix: `把 name 改成新的派生名，不要覆盖 ${JUDGE_TEMPLATE_NAME}` })
  }
  for (const step of steps) {
    if (step.workflow === JUDGE_TEMPLATE_NAME) {
      push({ code: 'self-judge', step: step.id ?? null, message: `步骤 ${step.id} 把 ${JUDGE_TEMPLATE_NAME} 写成自己的 workflow 子步（禁止自递归判断）`, fix: `删掉步骤 ${step.id} 的 workflow:"${JUDGE_TEMPLATE_NAME}"；要判断新任务请回调度席另起 ${JUDGE_TEMPLATE_NAME}` })
    }
  }

  // ── CG6 budget-over ──
  const br = def.budgetRequest
  if (br && typeof br === 'object' && !Array.isArray(br)) {
    for (const key of BUDGET_KEYS) {
      const v = br[key]
      const rem = remainingBudget && typeof remainingBudget === 'object' ? remainingBudget[key] : undefined
      if (!Number.isFinite(v) || v <= 0) {
        push({ code: 'budget-over', message: `budgetRequest.${key}=${v === undefined ? '缺失' : v} 不是正数`, fix: `把 budgetRequest.${key} 写成 > 0 的数值（≤ 剩余预算${Number.isFinite(rem) ? ' ' + rem : ''}）` })
      } else if (Number.isFinite(rem) && v > rem) {
        push({ code: 'budget-over', message: `budgetRequest.${key}=${v} 超过剩余预算 ${rem}`, fix: `把 budgetRequest.${key} 降到 ≤ ${rem}（或由调度席下调/申请追加预算）` })
      }
    }
  }

  // ── 逐步：CG2 / CG3 / CG4 / CG8 ──
  const stepIds = []
  const seenIds = new Set()
  const firstIndex = new Map()
  steps.forEach((s, i) => { if (typeof s?.id === 'string' && s.id && !firstIndex.has(s.id)) firstIndex.set(s.id, i) })
  steps.forEach((step, idx) => {
    const sid = typeof step.id === 'string' && step.id ? step.id : `#${idx}`
    const priorIds = [...stepIds]
    const isWorkflowStep = typeof step.workflow === 'string'

    // CG8 id 唯一
    if (typeof step.id === 'string' && step.id) {
      if (seenIds.has(step.id)) push({ code: 'bad-dag', step: sid, message: `步骤 id 重复：${step.id}`, fix: `把重复的步骤 id 改成唯一值（已见：${priorIds.join('、')}）` })
      seenIds.add(step.id)
    }

    // CG2 seat-not-in-roster
    if (!isWorkflowStep) {
      if (typeof step.seat !== 'string' || !step.seat) {
        const fam = familyOf('', entries)
        push({ code: 'seat-not-in-roster', step: sid, message: `步骤 ${sid} 缺 seat；可用席：${fam.join('、') || '（名册为空）'}`, fix: `给步骤 ${sid} 写 seat：只读席 xx/scout、写席 xx/implementer……从可用席里选（见 message）：${fam.join('、') || '（名册为空）'}` })
      } else if (!rosterById.has(step.seat)) {
        const fam = familyOf(step.seat, entries)
        push({ code: 'seat-not-in-roster', step: sid, message: `步骤 ${sid} 的 seat「${step.seat}」不在名册（${entries.length} 席）；可用的同类席：${fam.join('、')}`, fix: `把步骤 ${sid} 的 seat 改成名册里的同类席之一：${fam.join('、')}` })
      }
    }

    // CG3 schema-missing
    if (!isWorkflowStep || step.schema !== undefined) {
      if (typeof step.schema !== 'string' || !schemaNames.has(step.schema)) {
        const avail = [...schemaNames].sort().join('、')
        push({ code: 'schema-missing', step: sid, message: `步骤 ${sid} 的 schema「${step.schema ?? ''}」不在 schemas/；现有：${avail}`, fix: `把步骤 ${sid} 的 schema 改成现有 schema 之一：${avail}` })
      }
    }

    // CG4 写域声明
    const hasWriteField = Object.prototype.hasOwnProperty.call(step, 'write') && step.write !== undefined
    if (hasWriteField) {
      const w = step.write
      if (!Array.isArray(w) || w.length === 0 || w.some((p) => typeof p !== 'string' || !p.trim())) {
        push({ code: 'write-undeclared', step: sid, message: `步骤 ${sid} 的 write 必须是非空路径字符串数组`, fix: `把步骤 ${sid} 的 write 改成非空路径数组，例如 ["reports/<name>.md"]` })
      } else {
        for (const p of w) {
          const hit = protectedDirHit(p)
          if (hit) push({ code: 'write-forbidden', step: sid, message: `步骤 ${sid} 的写路径「${p}」落在受保护目录 ${hit}（工作流不得改写模板/schema/登记/状态库）`, fix: `把步骤 ${sid} 的写路径改到工作区内的新文件路径（如 reports/<name>.md），不要写 ${hit}` })
        }
      }
    } else if (seatHasWrite(rosterById.get(step.seat))) {
      push({ code: 'write-undeclared', step: sid, message: `步骤 ${sid} 的席位 ${step.seat} 带写工具，但该步没有声明 write 写域`, fix: `给步骤 ${sid} 加 write:["<工作区内新文件路径>"]（只许新建），或把 seat 换成只读席（如 xx/scout、xx/reviewer）` })
    }

    // CG8 input 只指前序步
    if (step.input !== undefined) {
      if (!Array.isArray(step.input) || step.input.some((r) => typeof r !== 'string')) {
        push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 input 必须是步骤 id 字符串数组`, fix: `把 input 改成前序步骤 id 的数组（前序：${priorIds.join('、') || '无'}）` })
      } else {
        for (const ref of step.input) {
          const j = firstIndex.get(ref)
          if (j === undefined) push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 input 引用了不存在的步骤「${ref}」`, fix: `把 input 改成前序步骤 id 之一：${priorIds.join('、') || '（前面没有步骤 → 删掉 input）'}` })
          else if (j >= idx) push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 input 引用后向/自身步骤「${ref}」（只许指前序步）`, fix: `删掉对「${ref}」的 input，或把步骤「${ref}」移到 ${sid} 之前` })
        }
      }
    }

    // CG8 fanout.from 只指前序步
    if (step.fanout !== undefined) {
      const f = step.fanout
      if (!f || typeof f !== 'object' || typeof f.from !== 'string' || typeof f.by !== 'string') {
        push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 fanout 须有 from/by`, fix: `把 fanout 写成 {from:"<前序步骤 id>", by:"<该步产出里的数组字段>"}` })
      } else {
        const j = firstIndex.get(f.from)
        if (j === undefined) push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 fanout.from「${f.from}」不存在`, fix: `把 fanout.from 改成前序步骤 id 之一：${priorIds.join('、') || '（前面没有步骤 → 删掉 fanout）'}` })
        else if (j >= idx) push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 fanout.from 指向后向/自身步骤「${f.from}」（只许指前序步）`, fix: `把 fanout.from 改成更早的步骤 id（前序：${priorIds.join('、') || '无'}）` })
      }
    }

    // CG8 workflow 引用在册
    if (isWorkflowStep && !tmap[step.workflow]) {
      const avail = Object.keys(tmap).sort().join('、')
      push({ code: 'bad-dag', step: sid, message: `步骤 ${sid} 的 workflow 引用「${step.workflow}」不在册`, fix: `把 workflow 改成在册模板之一：${avail || '（无）'}` })
    }

    stepIds.push(sid)
  })

  // ── CG8 无环（input / fanout.from 边做 DFS 三色；前向引用已被上面拦下，这里防重复 id 等绕出的环） ──
  const adj = new Map()
  for (const step of steps) {
    if (!step || typeof step.id !== 'string') continue
    const outs = []
    if (Array.isArray(step.input)) for (const r of step.input) if (typeof r === 'string') outs.push(r)
    const from = step.fanout && typeof step.fanout === 'object' ? step.fanout.from : undefined
    if (typeof from === 'string') outs.push(from)
    if (!adj.has(step.id)) adj.set(step.id, outs)
  }
  const color = new Map()
  const stack = []
  let cycle = null
  const visit = (node) => {
    if (cycle) return
    color.set(node, 1)
    stack.push(node)
    for (const nxt of adj.get(node) ?? []) {
      if (!adj.has(nxt)) continue
      if (color.get(nxt) === 1) { cycle = [...stack.slice(stack.indexOf(nxt)), nxt]; return }
      if (!color.get(nxt)) visit(nxt)
      if (cycle) return
    }
    stack.pop()
    color.set(node, 2)
  }
  for (const node of adj.keys()) if (!color.get(node)) visit(node)
  if (cycle) push({ code: 'bad-dag', message: `依赖图有环：${cycle.join(' → ')}`, fix: `打破环：删掉成环的 input/fanout.from，或把引用改成更早的前序步` })

  // ── CG9 qc-required / qc-not-independent ──
  const qc = def.qc
  if (!qc || typeof qc !== 'object' || Array.isArray(qc)) {
    push({ code: 'qc-required', message: '缺 qc（每个工作流末位必须有独立质控席，引擎自动追加 QC 单元）', fix: '加 qc:{seat:"xx/reviewer", maxIterations:1..3, criteria:["…"]}（qc.seat 不得与任何工作席同名）' })
  } else {
    if (typeof qc.seat !== 'string' || !qc.seat) {
      push({ code: 'qc-required', message: 'qc 缺 seat', fix: '给 qc.seat 写一个名册里的独立只读席（如 xx/reviewer、xx/auditor）' })
    } else {
      const qcFam = familyOf(qc.seat, entries)
      if (!rosterById.has(qc.seat)) push({ code: 'qc-not-independent', message: `qc.seat「${qc.seat}」不在名册（${entries.length} 席）；可用同类席：${qcFam.join('、')}`, fix: `把 qc.seat 改成名册里的独立只读席（可用：${qcFam.join('、')}）` })
      if (workingSeats.has(qc.seat)) {
        const cands = xxSeatsOf(entries).filter((id) => !workingSeats.has(id))
        const cand = cands.length ? cands.join('、') : '名册里的独立只读席'
        push({ code: 'qc-not-independent', message: `qc.seat「${qc.seat}」与本模板工作席同名（自己评自己不允许）；工作席：${[...workingSeats].join('、')}`, fix: `把 qc.seat 换成不在工作席集合 {${[...workingSeats].join('、')}} 里的独立席（可用：${cand}）` })
      }
    }
    if (!Number.isInteger(qc.maxIterations) || qc.maxIterations < 1 || qc.maxIterations > 3) {
      push({ code: 'qc-required', message: `qc.maxIterations=${qc.maxIterations === undefined ? '缺失' : qc.maxIterations} 须为 1..3 的整数`, fix: '把 qc.maxIterations 改成 1..3 的整数（judge-and-derive 建议 2）' })
    }
    if (!Array.isArray(qc.criteria) || qc.criteria.length === 0 || qc.criteria.some((c) => typeof c !== 'string' || !c.trim())) {
      push({ code: 'qc-required', message: 'qc.criteria 须是非空字符串数组', fix: '给 qc.criteria 写至少一条验收判据（如 "产出符合 schema"）' })
    }
  }
  // CG3 的 QC 单元：引擎会自动追加 QC_VERDICT 单元 → 该 schema 必须在册
  if (qc && typeof qc === 'object' && !schemaNames.has('QC_VERDICT')) {
    push({ code: 'schema-missing', message: 'qc 单元需要 schema QC_VERDICT，但 schemas/ 里没有', fix: '在 schemas/ 放回 QC_VERDICT.json（loadSchemas 按文件名取 schema 名）' })
  }

  return { ok: errors.length === 0, errors }
}

/** 程序匹配：任务文本命中哪些已登记模板的 matchKeywords（judge-and-derive 自身不参与；返回 [{template, hits}]）。 */
export function matchRegisteredTemplates(taskText, templates) {
  const text = String(taskText ?? '').toLowerCase()
  const tmap = templateMap(templates)
  const matches = []
  for (const [name, t] of Object.entries(tmap)) {
    if (name === JUDGE_TEMPLATE_NAME) continue
    const kws = Array.isArray(t?.matchKeywords) ? t.matchKeywords : []
    const hits = kws.filter((k) => typeof k === 'string' && k.trim() && text.includes(k.trim().toLowerCase()))
    if (hits.length) matches.push({ template: name, hits })
  }
  return matches
}

/**
 * 路由（终止性程序判据）：先匹配已登记模板 → 命中直跑；未命中且 depth < maxDepth → 起 judge-and-derive（depth+1）；depth≥maxDepth → 回调度席。
 * 返回 {action:'run'|'derive'|'stop', ...}。
 */
export function routeTaskForJudge({ task, templates, depth = 0, maxDepth = MAX_DEPTH, args = undefined } = {}) {
  const d = Number.isInteger(depth) ? depth : 0
  const cap = Number.isInteger(maxDepth) ? maxDepth : MAX_DEPTH
  // 命中模板的必填参数这次没给齐（如 implement-from-report 要 reportPath）→ 不选它；都不齐就当没命中（顺延到下一命中或判断链）
  const usable = (m) => !args || (Array.isArray(templates?.[m.template]?.required) ? templates[m.template].required : []).every((k) => typeof args?.[k] === 'string' && args[k].trim() !== '')
  const matches = matchRegisteredTemplates(task, templates).filter(usable)
  if (matches.length) {
    return { action: 'run', template: matches[0].template, matches, depth: d, reason: `程序命中已登记模板 ${matches[0].template}（关键词：${matches[0].hits.join('、')}）→ 直跑，不起 judge` }
  }
  if (d >= cap) {
    return { action: 'stop', code: 'derive-depth-cap', depth: d, maxDepth: cap, reason: `无模板命中且 depth=${d} 已到封顶 ${cap} → 回调度席，不再起 judge`, fix: '把任务交回调度席：按现有模板直跑或由调度席直派/直答' }
  }
  return { action: 'derive', judgeTemplate: JUDGE_TEMPLATE_NAME, depth: d + 1, matches: [], reason: `无已登记模板命中 → 起 ${JUDGE_TEMPLATE_NAME}（派生层深 ${d + 1}）` }
}

/** WORKFLOW_DEF → 调度席看的定义摘要（看定义不看过程；不含各步原文与子席推理）。 */
export function summarizeWorkflowDef(def) {
  if (!def || typeof def !== 'object') return null
  const steps = Array.isArray(def.steps) ? def.steps : []
  return {
    name: def.name ?? null,
    schemaVersion: def.schemaVersion ?? null,
    whenToUse: def.whenToUse ?? '',
    matchKeywords: Array.isArray(def.matchKeywords) ? def.matchKeywords : [],
    description: def.description ?? '',
    steps: steps.map((s) => ({
      id: s?.id ?? null,
      seat: s?.seat ?? null,
      schema: s?.schema ?? null,
      ...(typeof s?.workflow === 'string' ? { workflow: s.workflow } : {}),
      ...(Array.isArray(s?.write) ? { write: s.write } : {}),
    })),
    qc: def.qc ?? null,
    budgetRequest: def.budgetRequest ?? null,
    backgroundPointers: Array.isArray(def.backgroundPointers) ? def.backgroundPointers : [],
    riskNotes: Array.isArray(def.riskNotes) ? def.riskNotes : [],
    provenance: def.provenance ?? null,
  }
}
