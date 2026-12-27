// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows · src/runner.mjs — 模板 runner（纯函数：不碰宿主、不碰 fs）
//
// 两层产品级契约：
//   ① 调度席 ↔ 工作流：调度只说「跑模板 X，参数 Y」一次（workflow_run），收回一个信封 ENVELOPE
//      （path + 三行摘要 + verdict + 异常表）。确定段全部在 runner 里直传，不经调度席。
//   ② 工作流 ↔ 席位：每一步 = 席位（agentPreset）+ 工单模板句（填槽）+ schema（结构化回报）。
//      写席那一步另带写域（write: [...]}，写域由 index.mjs 的程序闸强制。
//
// 模板（templates/<name>.json）：
//   { name, description, whenToUse, args:{...缺省}, required?:[参数名…（每项须在 args 里有键；起跑前逐项查非空字符串）], steps:[ ... ], qc?:{seat, maxIterations, criteria[]} }
//   step:
//     { id, seat:"<agentPreset>", schema:"<SCHEMA 名>", prompt:"…{arg}…{input:stepId}…", role? }
//          可带 fallback:"<agentPreset>"——原席不在名册时改派它；写席步连 fallback 也没有（或也缺席）→ 程序内建整理兜底
//     { …, fanout:{ from:<stepId>, by:<数组字段>, item:{ name:"<字段>", vars:{…字段…} }, collect?:"<字段>" } }  → 对上一步产出的每个元素并行派一次
//          · 不带 collect：按 FINDINGS 形态合并去重（findings/units/failed/filesRead）
//          · 带 collect：每席按 step.schema 校验，汇成 { [collect]: [每席产出…], units, failed }
  //     { …, write:["<含 {arg} 的路径>"], input:[stepId…] }                                      → 写席步；写域=渲染后的路径（须点名且原本不存在）
  //     { …, edit:["<含 {arg} 的路径>"] }                                                          → 改码步（写域=可改路径集合，可为目录；文件已存在不算撞）
  //     { id, builtin:"settle" }                                                                  → 程序内建收口：不派席，信封由 runner 从各步产出拼（changedFiles/verdict/summary3）
  //   模板级可选：handoffTemplate（衔接模板名，信封据此给 handoffTemplate/handoffArgs）、requireExisting（起跑前须存在的文件参数）、
  //     argAliases（参数别名 {别名: 正名}）
//   模板带 qc：steps 跑完自动追加一个 QC 单元（独立只读席 + QC_VERDICT 三裁 PASS/REWORK/STOP）；
//     REWORK → 按 rework.fromStep 回环（qc.maxIterations 1..3 内；每次回环扣预算：已耗席数与 token 估算计入扣减，
//     剩余不够重跑 → budget-exhausted 不派）；STOP → exceptions 带 qc-stop；无 qc 的模板行为与旧版一致。
//   模板级可选 retry: { max, on, backTo }（链内回修闭环）：on 步产出 verdict==='FAIL' 且还能回（max 次内）→ 清掉 backTo..on 的产出，
//     从 backTo 重跑（backTo 步工单末尾追加「上一轮验收未通过」+ 理由 JSON）；信封 retries[] 记每次回修。调用方传 noRetry:true 关。
//   信封 verdict=FAIL 时必带 reasons:[{claimId, note, step}]（取裁决步 VERDICT.reasons；裁决步缺席时取 QC 末轮 reason）。
//   调用形态：runTemplate({ template, args, schemas, dispatch, scope, log })
//     dispatch(stepCtx, { promptText, schema }) → Promise<object|null>（null = 席位失败或未按 schema）
//     scope.openWrite(allowPaths) / scope.closeWrite()  → 写席步前后开/关写域（index.mjs 用它驱动程序闸）
//     resolveSeat?(seat) → Promise<boolean|null>（派前解析席位：false = 名册里没有；null = 判不了，照旧派）
//     writeReport?({ step, reportPath, markdown, summary3, unresolved }) → Promise<COLLATE 对象|null>（写席步无席可用时由程序落盘兜底）
//     onStep?.(stepId, 'start'|'end', entry) → 可选进度回调（不传＝零行为变化；entry.end 落时即信封 steps[] 里那一行）
// 边数口径：经调度 2 条（入口/出口）固定；每个 step 直传 2 条（派出/回传），fanout 按一组计；带 qc 的模板 QC 单元再计 2 条。
import fs from 'node:fs'
import path from 'node:path'

export const RUNNER_VERSION = '1.1.2'
export const RETRY_LIMIT = 1

/** 相对 reportPath → 挂到工作流状态目录 stateDir/reports/<文件名>（不进会话工作区）。
 *  单一实现，两个入口同调：index.mjs 的顶层模板缺省、本文件 runTemplate 的子工作流 step.args（嵌套）。
 *  绝对路径 / stateDir 没给 / 空值 → 原样返回。 */
export function mountReportPath(p, stateDir) {
  if (typeof p !== 'string' || !p.trim() || !stateDir || path.isAbsolute(p)) return p
  return path.join(stateDir, 'reports', p.split(/[\\/]/).pop())
}

/** 渲染工单：{key} ← vars；{input:stepId} ← 该步产出的 JSON；未命中的 {…} 原样保留并记 warning。 */
export function renderPrompt(text, vars, outputs, warnings = []) {
  return String(text ?? '').replace(/\{input:([A-Za-z0-9_-]+)\}/g, (m, id) => {
    if (!outputs || !(id in outputs)) { warnings.push(`prompt-input-missing:${id}`); return m }
    return JSON.stringify(outputs[id])
  }).replace(/\{([A-Za-z0-9_]+)\}/g, (m, k) => (vars && Object.prototype.hasOwnProperty.call(vars, k) ? String(vars[k]) : m))
}

/** 最小 JSON Schema 子集校验（与宿主 outputSchema 子集同口径：type/oneOf/properties/required/items/enum）。返回错误字串数组，空=通过。 */
export function validateSchema(value, schema, at = '$', errors = []) {
  if (!schema || typeof schema !== 'object') return errors
  if (Array.isArray(schema.oneOf)) {
    const anyOk = schema.oneOf.some((sub) => validateSchema(value, sub, at, []).length === 0)
    if (!anyOk) errors.push(`${at}: 不匹配 oneOf 任一分支`)
    return errors
  }
  const t = schema.type
  if (t) {
    const ok =
      t === 'object' ? value !== null && typeof value === 'object' && !Array.isArray(value) :
      t === 'array' ? Array.isArray(value) :
      t === 'string' ? typeof value === 'string' :
      t === 'number' ? typeof value === 'number' && Number.isFinite(value) :
      t === 'integer' ? Number.isInteger(value) :
      t === 'boolean' ? typeof value === 'boolean' :
      t === 'null' ? value === null : false
    if (!ok) { errors.push(`${at}: 期望 ${t}`); return errors }
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => JSON.stringify(e) === JSON.stringify(value))) errors.push(`${at}: 不在枚举 ${JSON.stringify(schema.enum)}`)
  if (t === 'object') {
    for (const requiredKey of schema.required ?? []) if (!(requiredKey in (value ?? {}))) errors.push(`${at}.${requiredKey}: 缺必填`)
    for (const [k, sub] of Object.entries(schema.properties ?? {})) if (k in (value ?? {})) validateSchema(value[k], sub, `${at}.${k}`, errors)
  }
  if (t === 'array' && schema.items) value.forEach((v, i) => validateSchema(v, schema.items, `${at}[${i}]`, errors))
  return errors
}

/** 读模板文件并做结构校验（不碰宿主）。 */
export function loadTemplate(file, io = fs) {
  const raw = JSON.parse(String(io.readFileSync(file, 'utf8')).replace(/^\uFEFF/, ''))
  if (typeof raw.name !== 'string' || !raw.name) throw new Error(`模板缺 name：${file}`)
  if (!Array.isArray(raw.steps) || raw.steps.length === 0) throw new Error(`模板缺 steps：${file}`)
  const seen = new Set()
  for (const s of raw.steps) {
    if (!s || typeof s.id !== 'string' || !s.id) throw new Error(`步骤缺 id：${file}`)
    if (seen.has(s.id)) throw new Error(`步骤 id 重复：${s.id}`)
    seen.add(s.id)
    if (typeof s.workflow !== 'string' && typeof s.builtin !== 'string' && (typeof s.seat !== 'string' || typeof s.schema !== 'string' || typeof s.prompt !== 'string')) throw new Error(`步骤 ${s.id} 须有 seat/schema/prompt，或以 workflow 引用子工作流，或 builtin 引用程序内建单元`)
    if (s.builtin !== undefined && !['settle'].includes(s.builtin)) throw new Error(`步骤 ${s.id} 的 builtin 不认识：${s.builtin}（可用：settle）`)
    if (s.edit !== undefined && (!Array.isArray(s.edit) || !s.edit.length || s.edit.some((p) => typeof p !== 'string' || !p))) throw new Error(`步骤 ${s.id} edit 须是非空路径字符串数组`)
    if (s.fanout && (typeof s.fanout.from !== 'string' || typeof s.fanout.by !== 'string')) throw new Error(`步骤 ${s.id} fanout 须有 from/by`)
    if (s.fallback !== undefined && typeof s.fallback !== 'string') throw new Error(`步骤 ${s.id} fallback 须是席位名字符串`)
  }
  if (raw.handoff !== undefined && typeof raw.handoff !== 'string') throw new Error(`模板 ${raw.name} handoff 须是席位名字符串`)
  if (raw.handoffTemplate !== undefined && typeof raw.handoffTemplate !== 'string') throw new Error(`模板 ${raw.name} handoffTemplate 须是模板名字符串`)
  if (raw.autoChain !== undefined) {
    if (!raw.autoChain || typeof raw.autoChain !== 'object' || Array.isArray(raw.autoChain)) throw new Error(`模板 ${raw.name} autoChain 须是对象 {template, argsFrom, when, enabled?}`)
    if (typeof raw.autoChain.template !== 'string' || !raw.autoChain.template) throw new Error(`模板 ${raw.name} autoChain.template 须是模板名字符串`)
    if (raw.autoChain.when !== undefined && typeof raw.autoChain.when !== 'string') throw new Error(`模板 ${raw.name} autoChain.when 须是字符串（如 "verdict==PASS"）`)
    if (raw.autoChain.argsFrom !== undefined && (!raw.autoChain.argsFrom || typeof raw.autoChain.argsFrom !== 'object' || Array.isArray(raw.autoChain.argsFrom))) throw new Error(`模板 ${raw.name} autoChain.argsFrom 须是 {参数名: 来源} 对象`)
    if (raw.autoChain.enabled !== undefined && typeof raw.autoChain.enabled !== 'boolean') throw new Error(`模板 ${raw.name} autoChain.enabled 须是布尔`)
    if (raw.autoChain.requireImplementIntent !== undefined && typeof raw.autoChain.requireImplementIntent !== 'boolean') throw new Error(`模板 ${raw.name} autoChain.requireImplementIntent 须是布尔`)
    if (raw.autoChain.unlockOn !== undefined && raw.autoChain.unlockOn !== 'approval') throw new Error(`模板 ${raw.name} autoChain.unlockOn 只认 "approval"`)
  }
  if (raw.retry !== undefined) {
    const r = raw.retry
    if (!r || typeof r !== 'object' || Array.isArray(r)) throw new Error(`模板 ${raw.name} retry 须是对象 {max, on, backTo}`)
    if (!Number.isInteger(r.max) || r.max < 0 || r.max > 3) throw new Error(`模板 ${raw.name} retry.max 须是 0..3 的整数`)
    for (const k of ['on', 'backTo']) {
      if (typeof r[k] !== 'string' || !raw.steps.some((s) => s?.id === r[k])) throw new Error(`模板 ${raw.name} retry.${k} 须是本模板的步骤 id`)
    }
  }
  if (raw.requireExisting !== undefined && (!Array.isArray(raw.requireExisting) || raw.requireExisting.some((k) => typeof k !== 'string' || !k))) throw new Error(`模板 ${raw.name} requireExisting 须是参数名字符串数组`)
  if (raw.argAliases !== undefined && (!raw.argAliases || typeof raw.argAliases !== 'object' || Array.isArray(raw.argAliases) || Object.values(raw.argAliases).some((v) => typeof v !== 'string' || !v))) throw new Error(`模板 ${raw.name} argAliases 须是 {别名: 正名} 对象`)
  // 模板级必填参数：required 须是非空字符串数组，且每项都在 args 里有键（缺了模板就加载不了）
  if (raw.required !== undefined) {
    if (!Array.isArray(raw.required) || raw.required.length === 0 || raw.required.some((k) => typeof k !== 'string' || !k)) throw new Error(`模板 required 须为非空字符串数组：${raw.name}`)
    const argKeys = raw.args && typeof raw.args === 'object' && !Array.isArray(raw.args) ? raw.args : {}
    for (const k of raw.required) if (!Object.prototype.hasOwnProperty.call(argKeys, k)) throw new Error(`模板 ${raw.name} required 的 ${k} 不在 args 里`)
  }
  return raw
}

/** 边数口径：经调度固定 2；直传 = 2 × (步数 + 带 qc 时的 QC 末位单元)。 */
export function edgeCount(template) {
  const steps = Array.isArray(template?.steps) ? template.steps.filter((s) => typeof s?.builtin !== 'string') : []
  const qcUnits = template?.qc && typeof template.qc === 'object' && !Array.isArray(template.qc) ? 1 : 0
  const direct = (steps.length + qcUnits) * 2
  return { viaDispatcher: 2, direct: direct, total: 2 + direct }
}

/** 三行摘要：取每条产出的第一行、最多 3 行；不足处写「（无）」。 */
export function summary3Of(lines) {
  const out = []
  for (const line of lines) { const s = String(line ?? '').split(/\r?\n/)[0].trim(); if (s) out.push(s) }
  while (out.length < 3) out.push('（无）')
  return out.slice(0, 3)
}

/** FAIL 信封的 reasons：取裁决步（review / verify）的 VERDICT.reasons，逐条补 step；裁决席没给理由 → 一条「未给出理由」。纯函数。 */
export function failReasonsOf(verdict, stepId) {
  const rs = Array.isArray(verdict?.reasons) ? verdict.reasons.filter((r) => r && typeof r === 'object') : []
  if (!rs.length) return [{ step: stepId ?? null, claimId: null, note: '裁决席未给出理由（reasons 为空）', verdict: 'FAIL' }]
  return rs.map((r) => ({ step: stepId ?? null, claimId: r.claimId ?? null, note: String(r.note ?? ''), ...(r.verdict !== undefined ? { verdict: r.verdict } : {}) }))
}

/** 宿主「席位不在名册」的错误（派席前解析与派席抛错两条路同一判据）。 */
export function isSeatMissingError(e) {
  return /Unknown agent preset|agent-preset\/not-found/.test(String(e?.message ?? e))
}

const cell = (v) => String(v ?? '').replace(/\|/g, '\\|').replace(/\s*\r?\n\s*/g, ' ').trim()
const oneLine = (v, n = 160) => { const t = String(v ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }

/** 各席产出归一成「一份子问题结论」列表：RESEARCH_RESULT 单份 / collect 汇成的 results / FINDINGS 形态都认；都不像 → []。 */
function resultsOf(value) {
  const list = Array.isArray(value?.results) ? value.results : (value && typeof value === 'object' && 'conclusion' in value) ? [value] : []
  const out = list.filter((r) => r && typeof r === 'object').map((r) => ({
    question: r.question ?? r.title ?? '', conclusion: r.conclusion ?? r.evidence ?? '', confidence: r.confidence ?? '',
    evidence: Array.isArray(r.evidence) ? r.evidence.filter((e) => e && typeof e === 'object') : [],
    options: Array.isArray(r.options) ? r.options.filter((o) => o && typeof o === 'object') : [],
    openQuestions: Array.isArray(r.openQuestions) ? r.openQuestions.map(String) : [],
  }))
  if (out.length) return out
  const findings = Array.isArray(value?.findings) ? value.findings.filter((f) => f && typeof f === 'object') : []
  return findings.map((f) => ({ question: f.title ?? f.id ?? '', conclusion: f.evidence ?? '', confidence: f.confidence ?? '', evidence: [{ id: f.id ?? '', file: f.file ?? '', line: f.line ?? '', quote: f.evidence ?? '' }], options: [], openQuestions: [] }))
}

/** 程序内建整理（纯函数）：把各步已校验产出按调查报告四节拼成 Markdown——①结论 ②证据表 ③方案与取舍 ④未决。
 *  只排版不新增结论；归一不认识的产出整段原样列出（JSON），没产出的步在「未决」点名。 */
export function programCollateReport({ task, template = '', steps = [] }) {
  const rows = (Array.isArray(steps) ? steps : []).filter((s) => s && typeof s.id === 'string').map((s) => ({ id: s.id, value: s.value ?? null }))
  const results = rows.flatMap((r) => resultsOf(r.value).map((x) => ({ ...x, from: r.id })))
  const verdict = rows.map((r) => r.value).find((v) => v && typeof v === 'object' && typeof v.verdict === 'string' && Array.isArray(v.reasons)) ?? null
  const verdictOf = (claimId) => verdict?.reasons?.find((x) => x && String(x.claimId) === String(claimId)) ?? null
  const nullSteps = rows.filter((r) => r.value === null).map((r) => r.id)
  const unresolved = [
    ...results.flatMap((r) => r.openQuestions.map((q) => `${r.from}：${q}`)),
    ...(verdict?.reasons ?? []).filter((x) => x?.verdict === 'FAIL').map((x) => `评审未通过 ${x.claimId ?? ''}：${x.note ?? ''}`.trim()),
    ...nullSteps.map((id) => `步骤 ${id} 无产出`),
  ]
  const L = []
  L.push(`# ${task || template || '调查报告'}`, '')
  L.push('> 本报告由工作流程序按各席已校验回报拼成（整理席缺席时的内建整理）。', '')
  L.push('## 一、结论', '')
  if (results.length) for (const r of results) L.push(`- **${oneLine(r.question) || '（未写问题）'}**（${r.from}${r.confidence ? '，置信度 ' + r.confidence : ''}）：${oneLine(r.conclusion, 400) || '（未写结论）'}`)
  else L.push('（各研究步没有可摘的结论）')
  L.push('')
  L.push('## 二、证据表', '', '| 子问题 | 证据 | 位置 | 摘录 | 评审 |', '|---|---|---|---|---|')
  let anyEv = false
  for (const r of results) {
    if (!r.evidence.length) continue
    for (const e of r.evidence) { anyEv = true; const v = verdictOf(e.id); L.push(`| ${cell(r.question)} | ${cell(e.id)} | ${cell(e.file)}${e.line ? ':' + cell(e.line) : ''} | ${cell(oneLine(e.quote, 200))} | ${v ? cell(v.verdict) + (v.note ? '：' + cell(oneLine(v.note, 80)) : '') : '未评'} |`) }
  }
  if (!anyEv) L.push('| （无） | | | | |')
  L.push('')
  L.push('## 三、方案与取舍', '')
  let anyOpt = false
  for (const r of results) for (const o of r.options) { anyOpt = true; L.push(`- ${oneLine(o.title) || '（未命名方案）'}：利 ${oneLine(o.pros) || '—'}；代价 ${oneLine(o.cons) || '—'}`) }
  if (!anyOpt) L.push('（各研究步没有给出方案）')
  L.push('')
  L.push('## 四、未决', '')
  if (unresolved.length) for (const u of unresolved) L.push(`- ${oneLine(u, 300)}`); else L.push('（无）')
  L.push('')
  if (!results.length) {
    L.push('## 附：各步原始产出', '')
    for (const r of rows) L.push(`### ${r.id}`, '', r.value === null ? '（无产出）' : '```json\n' + JSON.stringify(r.value, null, 1) + '\n```', '')
  }
  const firstWithOpt = results.find((r) => r.options.length)
  const summary3 = summary3Of([
    results.length ? `${results.length} 个子问题有结论：${oneLine(results[0].question)}——${oneLine(results[0].conclusion, 80)}` : '',
    firstWithOpt ? `首选方案：${oneLine(firstWithOpt.options[0].title)}（代价：${oneLine(firstWithOpt.options[0].cons, 60)}）` : '',
    unresolved.length ? `未决 ${unresolved.length} 项：${oneLine(unresolved[0], 80)}` : '无未决',
  ])
  return { markdown: L.join('\n'), summary3, unresolved }
}

/**
 * 跑一条模板。返回信封对象（ENVELOPE schema）。
 * 任何席位失败/校验失败 → 记异常（exceptions[]），该步产出置 null，后续步照跑但输入带 null；写席失败则后续不再派（报告不存在）。
 * 模板带 qc：steps 之后自动追加 QC 单元（独立只读席 + QC_VERDICT），三裁驱动循环（PASS 收口 / REWORK 回环 / STOP 异常）。
 */
export async function runTemplate({ template, args = {}, schemas, dispatch, scope = null, log = () => {}, exists = () => false, templates = {}, depth = 1, budget = {}, signal = null, onStep = null, stateDir = null, resolveSeat = null, writeReport = null, noRetry = false }) {
  const outputs = {}, warnings = [], exceptions = [], steps = []
  // 可选进度回调（纯回调，不改执行流；不传时行为与之前相同）：每步起/落各调一次；回调自身异常不进执行流
  const emitStep = (id, phase, entry) => { if (typeof onStep !== 'function') return; try { onStep(id, phase, entry) } catch { /* 回调异常不影响 run */ } }
  const pushStep = (row) => { steps.push(row); emitStep(row.id, 'end', row) }
  const vars = { ...(template.args ?? {}), ...args }
  const maxDepth = Number.isInteger(budget.maxDepth) ? budget.maxDepth : 3
  const maxAgents = Number.isInteger(budget.maxAgents) ? budget.maxAgents : 64
  let agentsUsed = 0
  // 兼容：旧键 budget.r（基速）已改名 rateTokensPerSecond；只给旧键时仍读，并记一条 warning
  const hasRateTokensPerSecond = Number.isFinite(budget.rateTokensPerSecond) && budget.rateTokensPerSecond > 0
  const hasLegacyRate = !hasRateTokensPerSecond && Number.isFinite(budget.r) && budget.r > 0
  if (hasLegacyRate) warnings.push('budget.r 已改名为 rateTokensPerSecond（本次仍按旧键读取；请改用新键）')
  const schemaOf = (name) => { const s = schemas?.[name]; if (!s) throw new Error(`schema 未定义：${name}`); return s }
  let writeFailed = false, nestedEdges = { viaDispatcher: 0, direct: 0, total: 0 }, maxSubDepth = depth, recycled = 0

  const stepList = Array.isArray(template.steps) ? template.steps : []
  const settleStep = stepList.find((s) => s?.builtin === 'settle') ?? null
  /** 写域路径渲染：整项恰是 {arg} 且该参数是数组 → 展开成多条（路径集合用数组给） */
  const renderPathList = (list) => list.flatMap((p) => { const m = /^\{([A-Za-z0-9_]+)\}$/.exec(String(p).trim()); const v = m ? vars[m[1]] : undefined; return Array.isArray(v) ? v.map(String) : [renderPrompt(p, vars, outputs, warnings)] })
  // ── QC 配置（模板带 qc 才启用；缺省无 QC，行为与旧版一致） ──
  const qcConfig = template.qc && typeof template.qc === 'object' && !Array.isArray(template.qc) ? template.qc : null
  // ── 链内回修（模板带 retry 才启用）：on 步判 FAIL → 回 backTo 重做，max 次内；noRetry=true 关 ──
  const retryCfg = template.retry && typeof template.retry === 'object' && Number.isInteger(template.retry.max) && template.retry.max > 0 ? template.retry : null
  let retryRound = 0
  let lastRetryReasons = []
  const retries = []
  const maxIterations = qcConfig ? Math.max(1, Math.min(3, Number.isInteger(qcConfig.maxIterations) ? qcConfig.maxIterations : 3)) : 1
  const qcWorkingSeats = new Set(stepList.map((s) => s?.seat).filter((x) => typeof x === 'string' && x))
  const qcHistory = []
  const qcBudgetCharged = { agents: 0, tokens: 0 }
  let iteration = 0
  let startIndex = 0
  let qcFinalVerdict = null
  let reworkCount = 0

  const baseRate = hasRateTokensPerSecond ? budget.rateTokensPerSecond : hasLegacyRate ? budget.r : null
  const baseDurationMs = Number.isFinite(budget.durationMs) && budget.durationMs > 0 ? budget.durationMs : null
  // 回环 token 估算（同 index.mjs 的 T×c×r 口径）：fromStep 起各步 + 再跑一次 QC
  const estimateRerunTokens = (fromIdx) => {
    if (baseDurationMs === null || baseRate === null) return 0
    let sum = 0
    for (let k = fromIdx; k < stepList.length; k++) {
      const s = stepList[k]
      const d = Number.isFinite(s.durationMs) && s.durationMs > 0 ? s.durationMs : baseDurationMs
      const c = Math.max(1, Number(s.slots ?? s.concurrency ?? 1) || 1)
      sum += Math.ceil((d / 1000) * c * baseRate)
    }
    sum += Math.ceil((baseDurationMs / 1000) * baseRate)
    return sum
  }
  // QC 输入包（引擎现算，含原始目标/轮次/验收标准/各步已校验产出/上一轮裁决）
  const qcPromptTextOf = () => {
    const criteria = Array.isArray(qcConfig?.criteria) ? qcConfig.criteria : []
    const prev = qcHistory.length ? JSON.stringify(qcHistory[qcHistory.length - 1]) : '（首轮）'
    const outputLines = stepList.map((s) => `- ${s.id}：${JSON.stringify(outputs[s.id] ?? null)}`).join('\n')
    return [
      '你是质控席（独立、只读、不看上游推理；默认怀疑）。',
      `原始目标：${vars.task ?? template.whenToUse ?? template.description ?? template.name}`,
      `本轮迭代：第 ${iteration} 轮（上限 ${maxIterations}）`,
      `验收标准：${criteria.length ? criteria.join('；') : '（无）'}`,
      `各单元产出（已校验 JSON）：\n${outputLines}`,
      `上一轮 QC 裁决：${prev}`,
      "按 schema 回 QC_VERDICT：{verdict:'PASS'|'REWORK'|'STOP', reason:'一句话', rework:{fromStep:'<上列某个步骤 id>'}(仅 REWORK 时填), fixes:[]}。",
    ].join('\n')
  }

  /** 一个 unit 的派席（重试 RETRY_LIMIT 次；schema 校验失败/抛错按失败算）。返回 {value, attempts, error}。 */
  const runUnit = async ({ step, schema, u = { i: 0, vars: {} }, allow = null, concurrency = 1, duration = null, promptText = null, suffix = null }) => {
    const text = (promptText ?? renderPrompt(step.prompt, { ...vars, ...(u.vars ?? {}) }, outputs, warnings)) + (suffix ?? '')
    let attempts = 0, value = null, lastErr = null, missingSeat = false
    while (attempts <= RETRY_LIMIT && value === null) {
      attempts += 1
      if (agentsUsed >= maxAgents) { lastErr = `预算：本层及子层派席已达上限 ${maxAgents}`; recycled += 1; break }
      agentsUsed += 1
      let raw = null
      // 时长到 → 回异常给上层（不是撞上限死）：本单元的 AbortController 先于派席创建，超时即 abort 并结束本单元
      const unitAbortController = new AbortController()
      const unitSignal = signal ? AbortSignal.any([signal, unitAbortController.signal]) : unitAbortController.signal
      let timer = null
      const timeoutP = duration !== null ? new Promise((res) => { timer = setTimeout(() => { unitAbortController.abort(); res('duration-exceeded') }, duration) }) : null
      try {
        raw = await Promise.race([dispatch({ step, promptText: text, schema, allow, signal: unitSignal }), ...(timeoutP ? [timeoutP] : [])])
        if (raw === 'duration-exceeded') { lastErr = `时长 durationMs=${duration}（并发 ${concurrency}）：回异常给上层`; raw = null; continue }
      } catch (e) { lastErr = String(e?.message ?? e); if (isSeatMissingError(e)) missingSeat = true } finally { if (timer) clearTimeout(timer) }
      if (missingSeat) break   // 席位不在名册：重试同样失败，不重试；由步骤层的降级序接手
      if (raw === null || raw === undefined) { lastErr = lastErr ?? '席位失败或未产出结构化结果'; continue }
      const errs = validateSchema(raw, schema)
      if (errs.length) { lastErr = 'schema: ' + errs.slice(0, 3).join('; '); raw = null; continue }
      value = raw; lastErr = null
    }
    return { value, attempts, error: lastErr, ...(missingSeat ? { seatMissing: true } : {}) }
  }

  // ── 席位解析与降级（写席步缺席不再让整条链没有报告）──
  //   缺席判据：派前 resolveSeat(seat) === false，或派席抛「Unknown agent preset」（之后不重试、记进 missingSeats）
  //   降级序：模板声明的 fallback 席 → 程序内建整理（仅写席步、且接入层给了 writeReport）；都没有 → 与旧版一样记 step-failed
  const missingSeats = new Set()
  const seatUsable = async (seat) => {
    if (!seat || missingSeats.has(seat)) return false
    if (typeof resolveSeat !== 'function') return true
    try { return (await resolveSeat(seat)) !== false } catch { return true }
  }
  /** 原席可用 → { step, from:null }；原席缺席但 fallback 可用 → 换席；都不可用 → null。 */
  const seatStepFor = async (step) => {
    if (await seatUsable(step.seat)) return { step, from: null }
    const fb = typeof step.fallback === 'string' && step.fallback && step.fallback !== step.seat ? step.fallback : null
    if (fb && (await seatUsable(fb))) return { step: { ...step, seat: fb }, from: step.seat }
    return null
  }
  /** 程序内建整理：按步的 input（没写 input = 此前所有步）拼报告并落盘，产出须过本步 schema。 */
  const collateByProgram = async (step, schema, allow, prior) => {
    const reportPath = allow[0]
    try {
      const ids = Array.isArray(step.input) && step.input.length ? step.input : Object.keys(outputs).filter((k) => k !== step.id)
      const built = programCollateReport({ task: vars.task, template: template.name, steps: ids.map((id) => ({ id, value: outputs[id] ?? null })) })
      const rep = await writeReport({ step, reportPath, ...built })
      const errs = rep ? validateSchema(rep, schema) : ['未产出 COLLATE 对象']
      if (errs.length) return { value: null, attempts: prior.attempts, error: `collate-by-program：${errs.slice(0, 3).join('; ')}` }
      exceptions.push({ step: step.id, kind: 'collate-by-program', seat: step.seat, reason: prior.error, reportPath })
      log(`${step.id}：无席可用，程序内建整理落盘 ${reportPath}`)
      return { value: rep, attempts: prior.attempts, error: null }
    } catch (e) {
      return { value: null, attempts: prior.attempts, error: `collate-by-program 写盘失败：${e?.message ?? e}` }
    }
  }

  while (true) {
    iteration += 1
    const iterationStartAgents = agentsUsed
    for (let stepIndex = startIndex; stepIndex < stepList.length; stepIndex++) {
      const step = stepList[stepIndex]
      const iterField = qcConfig ? { iteration } : {}
      // 程序内建单元（settle）：不派席；信封在收尾处从各步产出拼
      if (typeof step.builtin === 'string') { pushStep({ id: step.id, builtin: step.builtin, ok: true, attempts: 0, ...iterField }); continue }
      if (signal?.aborted) { exceptions.push({ step: step.id, kind: 'aborted' }); pushStep({ id: step.id, ok: false, attempts: 0, ...iterField }); continue }
      // 子工作流（工作流 = 席，同构）：同一路入口递归；信封当该步产出；预算/急停沿层级下发；层深超限即异常（fail-closed）
      if (typeof step.workflow === 'string') {
        const sub = templates[step.workflow]
        if (!sub) { exceptions.push({ step: step.id, kind: 'sub-workflow-missing', name: step.workflow }); outputs[step.id] = null; pushStep({ id: step.id, workflow: step.workflow, ok: false, attempts: 0, ...iterField }); continue }
        if (depth >= maxDepth) { exceptions.push({ step: step.id, kind: 'depth-cap', depth, maxDepth }); outputs[step.id] = null; pushStep({ id: step.id, workflow: step.workflow, ok: false, attempts: 0, ...iterField }); continue }
        const subArgs = Object.fromEntries(Object.entries(step.args ?? {}).map(([k, v]) => { const s = renderPrompt(String(v), vars, outputs, warnings); try { return [k, JSON.parse(s)] } catch { return [k, s] } }))
        // 子工作流传入的相对 reportPath（如 quick-audit 的 reports/quick-audit-research-{runId}.md）与顶层模板缺省同样挂 stateDir：
        //   不挂则内层整理席工单写域是相对值，按会话 cwd 解 → 报告落回会话工作区。绝对的不动（用户显式给的照旧）。
        if (Object.prototype.hasOwnProperty.call(subArgs, 'reportPath')) subArgs.reportPath = mountReportPath(subArgs.reportPath, stateDir)
        log(`${step.id}：进入子工作流 ${step.workflow}（第 ${depth + 1} 层）`)
        emitStep(step.id, 'start', { id: step.id, workflow: step.workflow })
        // stateDir 沿层级下发：子层的写域挂载与信封 stateDir 字段都靠它（不传 = 子层按会话 cwd 解相对路径）
        const env = await runTemplate({ template: sub, args: subArgs, schemas, dispatch, scope, log, exists, templates, depth: depth + 1, budget: { ...budget, maxAgents: maxAgents - agentsUsed }, signal, stateDir })
        agentsUsed += env.steps.reduce((a, s) => a + (s.attempts ?? 0), 0)
        nestedEdges.direct += env.edges.direct   // 子层入口由工作流层自己发，不经顶层调度 → 不加经调度边
        nestedEdges.total += env.edges.direct
        maxSubDepth = Math.max(maxSubDepth, env.depth ?? depth + 1)
        outputs[step.id] = env
        if (!env.ok) exceptions.push({ step: step.id, kind: 'sub-workflow-not-ok', name: step.workflow, exceptions: env.exceptions })
        pushStep({ id: step.id, workflow: step.workflow, ok: env.ok, attempts: env.steps.reduce((a, s) => a + (s.attempts ?? 0), 0), verdict: env.verdict, ...iterField })
        continue
      }
      if (writeFailed) { exceptions.push({ step: step.id, kind: 'skipped-after-write-failure' }); pushStep({ id: step.id, seat: step.seat, ok: false, attempts: 0, ...iterField }); continue }
      // 席位解析：原席缺席 → 模板声明的 fallback 席；都缺席 → 非写席步与扇出步记 seat-missing 后跳过，写席步继续走到程序内建整理
      const picked = await seatStepFor(step)
      const seatGone = picked === null
      const s = seatGone ? step : picked.step
      if (picked?.from) exceptions.push({ step: step.id, kind: 'seat-fallback', seat: picked.from, fallback: s.seat })
      const writePaths = Array.isArray(step.write) && step.write.length ? step.write : (Array.isArray(step.edit) && step.edit.length ? step.edit : null)
      if (seatGone && (step.fanout || !writePaths)) {
        exceptions.push({ step: step.id, kind: 'seat-missing', seat: step.seat })
        outputs[step.id] = null; pushStep({ id: step.id, seat: step.seat, ok: false, attempts: 0, ...iterField }); continue
      }
      const schema = schemaOf(step.schema)
      // 写席步：写域必须「点名且原本不存在」，否则不开写域、记异常（安全底线，fail-closed）
      let allow = null
      if (writePaths) {
        allow = renderPathList(writePaths)
        // write（新建点名文件）须原本不存在；edit（可改路径集合，可为目录）不受此限
        const clash = writePaths === step.write ? allow.filter((p) => exists(p)) : []
        if (clash.length) {
          exceptions.push({ step: step.id, kind: 'write-target-exists', targets: clash })
          writeFailed = true; pushStep({ id: step.id, seat: step.seat, ok: false, attempts: 0, ...iterField }); continue
        }
      }
      const items = step.fanout ? ((outputs[step.fanout.from] ?? {})[step.fanout.by] ?? null) : null
      if (step.fanout && !Array.isArray(items)) {
        exceptions.push({ step: step.id, kind: 'fanout-source-missing', from: step.fanout.from, by: step.fanout.by })
        outputs[step.id] = null; pushStep({ id: step.id, seat: step.seat, ok: false, attempts: 0, ...iterField }); continue
      }
      const units = step.fanout ? items.map((it, i) => ({ i, vars: { ...Object.fromEntries(Object.entries(step.fanout.item?.vars ?? {}).map(([k, v]) => [k, typeof it === 'object' && it ? it[v] : it])), index: String(i) } })) : [{ i: 0, vars: {} }]
      log(step.fanout ? `${step.id}：并行派 ${units.length} 个 ${s.seat}` : `${step.id}：派 ${s.seat}`)
      emitStep(step.id, 'start', { id: step.id, seat: s.seat, units: units.length, fanout: Boolean(step.fanout) })

      // 资源单元（按资源本质计，不按席数）：一个 step = 一个资源单元 {slots, budget, envelope=schema}
      //   串行链每步 1 槽；fanout 段 slots = min(单元数, step.slots ?? 单元数, 本层并行上限)；并发按槽位池发，不一次全放
      const slotCap = Number.isInteger(budget.maxParallel) ? budget.maxParallel : 8
      const concurrency = step.fanout ? Math.max(1, Math.min(units.length, Number.isInteger(step.concurrency ?? step.slots) ? Number(step.concurrency ?? step.slots) : units.length, slotCap)) : Number(step.concurrency ?? 1) || 1
      const slots = concurrency
      // token 预算公式：tokenBudget = duration（时长 ms）× concurrency（并发=槽数）× rateTokensPerSecond（基速 token/秒/槽，通道属性，从探针取）
      //   时长：步级 step.durationMs 优先，缺省取 budget.durationMs
      const stepDurationMs = Number.isFinite(step.durationMs) && step.durationMs > 0 ? step.durationMs : null
      const duration = stepDurationMs ?? baseDurationMs
      const rateTokensPerSecond = baseRate
      const tokenBudget = duration !== null && rateTokensPerSecond !== null ? Math.ceil((duration / 1000) * concurrency * rateTokensPerSecond) : null
      const stepStarted = Date.now()

      let value, attempts, error, peak = 0
      if (step.fanout) {
        const rs = new Array(units.length)
        let next = 0
        let live = 0
        const worker = async () => { while (next < units.length) { const i = next++; live += 1; peak = Math.max(peak, live); try { rs[i] = await runUnit({ step: s, schema, u: units[i], allow, concurrency, duration }) } finally { live -= 1 } } }
        await Promise.all(Array.from({ length: slots }, worker))
        attempts = rs.reduce((sum, result) => sum + result.attempts, 0)
        const okOnes = rs.filter((result) => result.value !== null).map((result) => result.value)
        const bad = rs.filter((result) => result.value === null)
        for (const b of bad) exceptions.push({ step: step.id, kind: 'unit-failed', error: b.error })
        if (typeof step.fanout.collect === 'string' && step.fanout.collect) {
          // 集合型扇出（并行多发多收）：每席已按 step.schema 校验，结果汇成 { [collect]: [...], units, failed }
          value = { [step.fanout.collect]: okOnes, units: rs.length, failed: bad.length }
        } else {
          // 合并去重（程序计票）：按 id 去重，取先到者（FINDINGS 形态）
          const seen = new Set(), merged = []
          for (const v of okOnes) for (const f of (v.findings ?? [])) { const k = String(f.id ?? JSON.stringify(f)); if (!seen.has(k)) { seen.add(k); merged.push(f) } }
          value = { findings: merged, units: rs.length, failed: bad.length, filesRead: [...new Set(okOnes.flatMap((v) => (Array.isArray(v.filesRead) ? v.filesRead : [])))] }
          const errs = validateSchema(value, schema); if (errs.length) { exceptions.push({ step: step.id, kind: 'merged-schema', errors: errs.slice(0, 3) }); value = null }
        }
        error = bad.length ? `${bad.length}/${rs.length} 单元失败` : null
      } else {
        // 回修轮：backTo 步工单末尾追加上一轮验收理由（工单带 reasons）
        const retrySuffix = retryCfg && step.id === retryCfg.backTo && lastRetryReasons.length
          ? `\n\n【上一轮验收未通过 · 第 ${retryRound} 次回修】验收席逐条理由如下（JSON；逐条修掉，修完如实写 selfTest；写域不变）：${JSON.stringify(lastRetryReasons)}`
          : null
        if (allow) scope?.openWrite?.(allow)
        try {
          let r = seatGone
            ? { value: null, attempts: 0, error: `席位 ${step.seat} 不在名册`, seatMissing: true }
            : await runUnit({ step: s, schema, u: units[0], allow, concurrency, duration, suffix: retrySuffix })
          if (r.seatMissing) exceptions.push({ step: step.id, kind: 'seat-missing', seat: step.seat, error: r.error })
          if (r.seatMissing && allow && writePaths === step.write && typeof writeReport === 'function') {
            // 写席步无席可用：先试模板声明的 fallback 席，再由程序内建整理落盘（链不因整理席缺席而没有报告）
            missingSeats.add(step.seat)
            const retry = await seatStepFor(step)
            if (retry) {
              exceptions.push({ step: step.id, kind: 'seat-fallback', seat: step.seat, fallback: retry.step.seat })
              r = await runUnit({ step: retry.step, schema, u: units[0], allow, concurrency, duration, suffix: retrySuffix })
              if (r.seatMissing) { missingSeats.add(retry.step.seat); exceptions.push({ step: step.id, kind: 'seat-missing', seat: retry.step.seat, error: r.error }) }
            }
            if (r.seatMissing) r = await collateByProgram(step, schema, allow, r)
          }
          ({ value, attempts, error } = r)
        } finally { if (allow) scope?.closeWrite?.() }
        if (value === null && allow) writeFailed = true
        if (value === null) exceptions.push({ step: step.id, kind: 'step-failed', error })
      }
      outputs[step.id] = value
      pushStep({ id: step.id, seat: s.seat, ok: value !== null, attempts, slots, peak, wallMs: Date.now() - stepStarted, slotMs: peak * (Date.now() - stepStarted), ...iterField, ...(retryCfg ? { round: retryRound + 1 } : {}), ...(duration !== null ? { durationMs: duration } : {}), ...(tokenBudget !== null ? { tokenBudget } : {}), ...(error ? { error } : {}) })
      log(`${step.id}：${value === null ? '失败（' + error + '）' : 'ok'}`)
      // 链内回修闭环：on 步判 FAIL 且还能回 → 清掉 backTo..on 的产出，下一步从 backTo 重跑（工单带理由）
      if (retryCfg && step.id === retryCfg.on && value && value.verdict === 'FAIL' && !noRetry && retryRound < retryCfg.max && !signal?.aborted) {
        retryRound += 1
        lastRetryReasons = Array.isArray(value.reasons) ? value.reasons.filter((r) => r && typeof r === 'object') : []
        const backIdx = stepList.findIndex((x) => x?.id === retryCfg.backTo)
        for (let k = backIdx; k <= stepIndex; k++) if (stepList[k]?.id !== undefined) delete outputs[stepList[k].id]
        writeFailed = false
        retries.push({ step: step.id, backTo: retryCfg.backTo, attempt: retryRound, reasons: lastRetryReasons })
        log(`${step.id}：判 FAIL → 第 ${retryRound} 次回修，回到 ${retryCfg.backTo}`)
        stepIndex = backIdx - 1
        continue
      }
    }

    if (!qcConfig) break
    // ── QC 单元：steps 跑完自动追加（独立只读席 + QC_VERDICT）；三裁 → PASS 收口 / REWORK 回环 / STOP 异常 ──
    if (signal?.aborted) { exceptions.push({ step: 'qc', kind: 'aborted' }); pushStep({ id: 'qc', seat: qcConfig.seat, ok: false, attempts: 0, iteration }); break }
    if (typeof qcConfig.seat === 'string' && qcWorkingSeats.has(qcConfig.seat)) {
      exceptions.push({ step: 'qc', kind: 'qc-not-independent', seat: qcConfig.seat })
      pushStep({ id: 'qc', seat: qcConfig.seat, ok: false, attempts: 0, iteration }); break
    }
    const qcSchema = schemaOf('QC_VERDICT')
    const qcStep = { id: 'qc', seat: qcConfig.seat, schema: 'QC_VERDICT' }
    log(`qc：派 ${qcConfig.seat}（第 ${iteration} 轮）`)
    const qcStarted = Date.now()
    const qcRes = await runUnit({ step: qcStep, schema: qcSchema, u: { i: 0, vars: {} }, allow: null, concurrency: 1, duration: baseDurationMs, promptText: qcPromptTextOf() })
    pushStep({ id: 'qc', seat: qcConfig.seat, ok: qcRes.value !== null, attempts: qcRes.attempts, slots: 1, peak: 1, wallMs: Date.now() - qcStarted, iteration, ...(qcRes.error ? { error: qcRes.error } : {}) })
    if (qcRes.value === null) { exceptions.push({ step: 'qc', kind: 'qc-failed', error: qcRes.error }); qcFinalVerdict = null; break }
    const verdict = qcRes.value.verdict
    qcHistory.push({ iteration, verdict, reason: qcRes.value.reason ?? '', ...(verdict === 'REWORK' ? { fromStep: qcRes.value?.rework?.fromStep ?? null } : {}) })
    log(`qc：${verdict}${qcRes.value.reason ? '（' + qcRes.value.reason + '）' : ''}`)
    if (verdict === 'PASS') { qcFinalVerdict = 'PASS'; break }
    if (verdict === 'STOP') { exceptions.push({ step: 'qc', kind: 'qc-stop', reason: qcRes.value.reason ?? '' }); qcFinalVerdict = 'STOP'; break }
    // REWORK：按 rework.fromStep 回环（qc.maxIterations 内），从 fromStep 起重跑（之前的步复用），旧输出清掉
    const fromStep = qcRes.value?.rework?.fromStep
    const fromIdx = stepList.findIndex((s) => s?.id === fromStep)
    if (!fromStep || fromIdx < 0) { exceptions.push({ step: 'qc', kind: 'qc-invalid-rework', fromStep: fromStep ?? null }); qcFinalVerdict = 'REWORK'; break }
    if (iteration >= maxIterations) { exceptions.push({ step: 'qc', kind: 'iteration-cap', iterations: iteration, maxIterations }); qcFinalVerdict = 'REWORK'; break }
    // 回环扣预算：本轮已耗席数与 token 估算计入扣减；剩余预算不够从 fromStep 重跑到 QC → budget-exhausted（不派）
    const minAgentsNeeded = (stepList.length - fromIdx) + 1
    qcBudgetCharged.agents += agentsUsed - iterationStartAgents
    qcBudgetCharged.tokens += estimateRerunTokens(fromIdx)
    if (agentsUsed + minAgentsNeeded > maxAgents) {
      exceptions.push({ step: 'qc', kind: 'budget-exhausted', needed: minAgentsNeeded, remaining: Math.max(0, maxAgents - agentsUsed) })
      qcFinalVerdict = 'REWORK'; break
    }
    reworkCount += 1
    startIndex = fromIdx
    for (let k = fromIdx; k < stepList.length; k++) if (stepList[k]?.id !== undefined) delete outputs[stepList[k].id]
    writeFailed = false
  }

  const lastStep = stepList[stepList.length - 1] ?? null
  const report = outputs.collate ?? null
  const verdict = outputs.review ?? outputs.verify ?? null
  const verdictStepId = outputs.review ? 'review' : outputs.verify ? 'verify' : null
  const finalVerdict = verdict?.verdict ?? (qcConfig && qcFinalVerdict === 'PASS' ? 'PASS' : 'FAIL')
  const finalReasons = finalVerdict !== 'FAIL' ? null
    : verdict?.verdict === 'FAIL' ? failReasonsOf(verdict, verdictStepId)
      : [{ step: qcConfig ? 'qc' : null, claimId: null, note: qcConfig ? (qcHistory.length ? String(qcHistory[qcHistory.length - 1].reason ?? '') : '质控未通过且未给原因') : '裁决步无产出（上游写席或席位失败，见 exceptions）', verdict: 'FAIL' }]
  // settle（程序内建收口）：changedFiles = 各步产出里带 changedFiles 数组的并集；实现摘要 = 该步 summary
  const implOut = settleStep ? Object.values(outputs).find((v) => v && typeof v === 'object' && Array.isArray(v.changedFiles)) ?? null : null
  const changedFiles = implOut ? [...new Set(implOut.changedFiles.map(String))] : []
  const envelope = {
    template: template.name,
    ok: exceptions.length === 0,
    reportPath: report?.reportPath ?? (vars.reportPath ?? null),
    stateDir: stateDir ?? null,   // 工作流状态目录（绝对）；宿主接入层在信封出口把 stateDir 下的 reportPath 转成相对写法并回填真值；直接调 runner 不给时为 null
    summary3: settleStep
      ? summary3Of([implOut?.summary ?? (implOut ? '实现席已回报' : '实现步无产出'), verdict ? `验收席裁决 ${verdict.verdict}${verdict.reasons?.length ? `（${verdict.reasons.length} 项检查）` : ''}` : '验收步无产出', exceptions.length ? `异常 ${exceptions.length} 项：${exceptions[0].kind}` : '无异常'])
      : (report?.summary3 ?? summary3Of([])),
    verdict: finalVerdict,
    // verdict=FAIL 必带 reasons（调度席不必再翻席位原文找原因）
    ...(finalReasons ? { reasons: finalReasons } : {}),
    ...(retryCfg ? { retries } : {}),
    unresolved: report?.unresolved ?? [],
    ...(settleStep ? { changedFiles, implementSummary: implOut?.summary ?? null } : {}),
    exceptions,
    steps,
    // 降级标记：本链有步改派了 fallback 席或由程序内建整理兜底（细节在 exceptions）
    degraded: exceptions.some((e) => e.kind === 'collate-by-program' || e.kind === 'seat-fallback'),
    // 衔接席：模板声明 handoff 时，接入层在信封出口据此拼「拿报告后派谁」的一句（reportPath 实值）
    ...(typeof template.handoff === 'string' && template.handoff ? { handoffSeat: template.handoff } : {}),
    ...(typeof template.handoffTemplate === 'string' && template.handoffTemplate ? { handoffTemplate: template.handoffTemplate } : {}),
    ...(typeof template.autoChain === 'object' && template.autoChain && !Array.isArray(template.autoChain) ? { autoChain: { template: template.autoChain.template, when: template.autoChain.when ?? null } } : {}),
    edges: { ...edgeCount(template), nested: nestedEdges.total },
    depth: maxSubDepth,
    agentsUsed,
    // 资源读数：槽位利用率 = 实际同时在跑的峰值 / 占用槽数；槽·小时 = Σ(peak × 本步墙钟)；预算超支回收次数 = 因 maxAgents/时长 durationMs 被回收的单元数
    resource: {
      slots: steps.reduce((a, s) => a + (s.slots ?? 1), 0),
      utilization: steps.filter((s) => s.slots > 1).map((s) => ({ step: s.id, slots: s.slots, peak: s.peak, ratio: s.peak / s.slots })),
      slotMs: steps.reduce((a, s) => a + (s.slotMs ?? 0), 0),
      slotHours: steps.reduce((a, s) => a + (s.slotMs ?? 0), 0) / 3600e3,
      tokenBudget: steps.reduce((a, s) => a + (s.tokenBudget ?? 0), 0) || null,
      budgetRecycled: recycled,
      durationExceeded: exceptions.filter((e) => /时长 durationMs=/.test(e.error ?? '')).length,
    },
    warnings,
    ...(qcConfig
      ? {
          qc: {
            verdict: qcFinalVerdict ?? 'FAIL',
            iterations: iteration,
            maxIterations,
            reworkCount,
            budgetCharged: { agents: qcBudgetCharged.agents, tokens: qcBudgetCharged.tokens },
            history: qcHistory,
          },
          finalOutput: lastStep ? (outputs[lastStep.id] ?? null) : null,
        }
      : {}),
  }
  return envelope
}
