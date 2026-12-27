// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows（@howardsong/xx-style-workflows）· src/index.mjs — 插件入口（cordis 插件：name / inject / apply）
//
// 五道边界：
//   ① 缺省关：会话所在仓库根没有 .xx-workflow.json（且 enabled:true）= 对所有会话零行为；
//   ② 按项目显式启用：只认仓库根声明（见 config.mjs），不自动给仓库装；
//   ③ 阶段一=记录模式：只写记录行，**零拦截**——tools/pre-execute 永远 return next()，从不返回 deny；
//   ④ 独立急停：xx-style-workflows.disabled 与 xx-style.disabled（任一存在即停）。apply 时在场 → 零注册（不注入、不监听）；
//      运行中写入 → 每个回调首行判、立即停；删除后下一回调即恢复（热停/热复，不撤销注册）；
//   ⑤ 只依赖宿主插件 API（systemPrompt.section / ctx.on('session/event' | 'agent/turn-stopping' | 'tools/pre-execute' | 'session/disposed') / ctx.provide）；
//      **不 import、不改 xx 任何文件**；不写被启用仓库——记录只落在 <本包根>/state/<repo>/<session>.jsonl（可 config.stateDir 覆盖）。
//
// 单会话范围：第一版不做跨子席工作流——子代理会话（header.parentSession 在场）不注入、不记录。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { PLUGIN_NAME, findRepoRoot, loadWorkflowConfig, normKey } from './config.mjs'
import { decideWrite } from './gate.mjs'
import { loadTemplate, runTemplate, RETRY_LIMIT, summary3Of, mountReportPath, isSeatMissingError } from './runner.mjs'
import { compileWorkflowDef, summarizeWorkflowDef, routeTaskForJudge, matchRegisteredTemplates, JUDGE_TEMPLATE_NAME } from './compileGate.mjs'
import {
  createFacts,
  applyEventToFacts,
  evaluateStep,
  evaluateAll,
  makeRecordRow,
  appendRecord,
  stateFileFor,
} from './record.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
/** 包根（只读；运行时不往包内写测试物；state 目录缺省在包根下 state/）。 */
export const PLUGIN_ROOT = path.resolve(HERE, '..')

export const name = PLUGIN_NAME
export const inject = ['systemPrompt', 'tools', 'subagents', 'agentPresets']   // workflow_run 要注册工具并派子席；agentPresets 供编译闸 CG2/CG9 取名册（cordis 规定未 inject 的服务 ctx.get 取不到）
export const WORKFLOW_RUN_INJECT = ['tools', 'subagents']
export const WORKFLOW_RUN_TOOL_NAME = 'workflow_run'
export const WORKFLOW_WAIT_TOOL_NAME = 'workflow_wait'
export const WORKFLOW_STATUS_TOOL_NAME = 'workflow_status'
export const WORKFLOW_APPROVE_TOOL_NAME = 'workflow_approve'
export const WORKFLOW_MODES = Object.freeze(['record', 'enforce'])
export const SCHEMAS_DIR = path.join(PLUGIN_ROOT, 'schemas')
export const TEMPLATES_DIR = path.join(PLUGIN_ROOT, 'templates')
export const PIPELINES_DIR = path.join(PLUGIN_ROOT, 'pipelines')
export const DERIVED_REGISTRY_REL = 'registry/derived'

/** 每张席工单末尾统一追加的收尾句：席位结构化回报走 structured_output，正文只留一行摘要。
 *  宿主给调度席的「子席跑完」通知正文取的是席位收尾正文——正文为空时通知只剩「It left no closing message」，调度席看不出结果只能再查状态。 */
export const CLOSING_LINE_SUFFIX = '\n\n收尾：正文只写一行——席名/步骤名加冒号加一句结论（例：`xx/scout/research：子问题 A 的根因在 src/a.js:12`）。结构化结果照旧走 structured_output，正文不要放 JSON、不要放全文。'

/** 信封衔接句（无衔接模板时）：拿报告后要改代码时派谁、工单带什么。 */
export function handoffLine(seat, reportPath) {
  return `要改代码的单元派 \`${seat}\`，工单带 reportPath=${reportPath}（先读报告再动手；只改报告点名的范围）`
}
/** 信封衔接句（模板声明 handoffTemplate 时）：拿报告后直接跑衔接模板，调度席不拼工单、不二次确认。 */
export function handoffRunLine(templateName, args) {
  return `拿到报告后直接 workflow_run(template='${templateName}', args=${JSON.stringify(args)}, async:true)，不要自己拼工单、不要二次确认（用户已对方案拍板即视为许可）；收尾 workflow_wait 取信封。`
}

/** 调查约束句的正则黑名单：handoffTask 由程序生成，任何一句命中即整句剔除（不让「no code changes」之类调查题面进实现链工单）；
 *  同一词表也是 autoChain 意图闸的判据（原始 task 命中 = 调查类任务，不自动起实现链）。investigation / design memo / memo only 各自独立收录。 */
export const INVESTIGATION_CONSTRAINT_RE = /no\s+code\s+changes?|without\s+(?:any\s+)?code\s+changes?|investigation|memo\s+only|report\s+only|design\s+memo|design\s+doc(?:ument)?\s+only|no\s+implementation|do\s+not\s+implement|don'?t\s+implement|read[- ]only|不(?:带|含|包括|涉及)?(?:任何)?代码改动|不(?:要|得|做|许)?(?:改|动|写|碰)(?:任何)?(?:代码|源码|生产代码)|只(?:交|出|给|要|做)?(?:调查|报告|备忘录|设计)(?:不改|不动|不写|不落)(?:代码|码)?|备忘|(?:备忘录|报告|调查|设计文档)\s*only|仅(?:出|交|要|做)?(?:调查|报告|备忘录|设计)|不(?:要求|要|做)?(?:改代码|实现|落码)|不落码|不(?:做|要求)?实现|只(?:做|进行|要|出)?(?:调查|研究|分析|设计)(?:[，。；;]|$)/i

/** 行内剔除：先去掉「包住约束的括号段」与「约束所在的逗号/顿号子句」，再按整句剔除兜底。中文不用句号分句、约束常以括号或逗号子句内嵌，整句剔除会把有用内容一起删掉。 */
export function stripInvestigationConstraints(text) {
  const src = String(text ?? '')
  // ① 括号段（中英文括号）整体含约束 → 去掉该括号段
  let s = src.replace(/[（(][^（）()]*[）)]/g, (m) => (INVESTIGATION_CONSTRAINT_RE.test(m) ? '' : m))
  // ② 按「，」「、」「,」「；」「;」「。」切子句，去掉命中约束的子句；余下子句若仍有实质内容（≥2 个非标点字符）就用它
  const clauses = s.split(/([，、,；;。])/)
  const keptClauses = []
  for (let i = 0; i < clauses.length; i += 2) {
    const c = clauses[i]
    if (c === undefined || c.trim() === '') continue
    if (INVESTIGATION_CONSTRAINT_RE.test(c)) continue
    // 保留子句与其后的**原样**分隔符（分隔符丢掉会把两句粘成一句读不通；也不把代码里的半角 , ; 换成全角——方案句常带 `divide(a, b)` 这类代码）
    keptClauses.push(c + (clauses[i + 1] ?? ''))
  }
  const joined = keptClauses.join('').replace(/\s+/g, ' ').replace(/([。；;])\s*[；;]/g, '$1').trim().replace(/[，、,。；;]\s*$/g, '')
  if (joined.replace(/[\s，、,。；;:.!?]/g, '').length >= 2 && !INVESTIGATION_CONSTRAINT_RE.test(joined)) return joined
  // ③ 兜底：按句切分整句剔除
  return splitSentences(src).filter((x) => !INVESTIGATION_CONSTRAINT_RE.test(x)).join('；')
}

/** 一行里「一句」的切分：按中文句号/分号/换行与英文句末（. ! ? 后跟空白或行尾）切；返回去空白后的非空句。 */
export function splitSentences(text) {
  return String(text ?? '')
    .split(/(?:[。；;\n]|\.\s+|\.(?=$)|[!?](?=\s|$))/)
    .map((s) => s.replace(/\s+/g, ' ').trim())
    .filter((s) => s.length > 0)
}

/** 信封衔接句（已自动衔接）：父信封 handoff 换成这一句，不再叫调度席「拿到报告后直接 workflow_run」。 */
export function chainedLine(runId, templateName) {
  return `已自动衔接 ${runId}（${templateName}）；收尾 workflow_wait(runId="${runId}", timeoutMs:600000) 取实现链信封，不要再手动发衔接链。`
}

/** Markdown 正文清洗：去标题井号、列表符、粗斜体标记、表格竖线；保留文字。 */
const mdPlain = (s) => String(s ?? '').replace(/^\s*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+|\|\s*)/, '').replace(/\*\*|__|`/g, '').replace(/\s*\|\s*/g, ' ').replace(/\s+/g, ' ').trim()

/** 标题编号前缀（可选）：中文序号「三、」/ 阿拉伯「3.」「3、」「3)」/ 圈码「③」/ 带括号「(3)」「（三）」「【三】」；标点全角半角都认，编号与标题文本之间空白可选。 */
export const HEADING_NUM_PREFIX = String.raw`(?:(?:[（(【]?\s*(?:[一二三四五六七八九十百]+\s*[)）】]?|[0-9０-９]{1,2}\s*[)）】]?|[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳])\s*[、.．:：]?\s*))?`
/** 节标题正则：`## <可选编号><标题关键词>`，关键词后不得紧跟字母/汉字（「取舍小结」「调查方案与取舍」不算）；keywords 为正则交替串。 */
export function headingRegexFor(keywords) {
  return new RegExp(String.raw`^\s*#{1,3}\s*` + HEADING_NUM_PREFIX + `(?:${keywords})(?![\w\u4e00-\u9fff])`, 'i')
}
const SCHEME_HEADING_RE = headingRegexFor('方案与取舍|方案|取舍|(?:preferred|recommended)\\s+(?:scheme|option|approach)|scheme|options?|trade-?offs?')
const CONCLUSION_HEADING_RE = headingRegexFor('结论|conclusions?|summary|findings')

/** 取 Markdown 某节正文（标题按 headingRe 认，如「## ③ 方案与取舍」「## 3. 方案与取舍」「## 三、方案与取舍」「## Scheme」）；
 *  节体到**下一个同级或更高级标题**为止——节内的 `###` 子标题属于本节（真整理席在「① 结论」下按子问题分 `### 子问题 1`）；找不到返回 ''。 */
export function sectionOf(markdown, headingRe) {
  const lines = String(markdown ?? '').split(/\r?\n/)
  const levelOf = (l) => { const m = /^\s*(#{1,6})(?=\s|[^#])/.exec(l); return m ? m[1].length : 0 }
  const start = lines.findIndex((l) => levelOf(l) > 0 && headingRe.test(l))
  if (start < 0) return ''
  const level = levelOf(lines[start])
  const rest = []
  for (let i = start + 1; i < lines.length; i++) {
    const lv = levelOf(lines[i])
    if (lv > 0 && lv <= level) break
    rest.push(lines[i])
  }
  return rest.join('\n')
}

/** 整理席写的报告开头的元信息行（列表项或引用块形态）：「- 性质：…」「- 输入：…」「> 范围：…」——不是结论也不是方案。 */
const META_LINE_RE = /^(?:性质|类型|范围|输入|整理范围|材料|来源|说明|证据简称|背景|依据|产出|交付物|任务)\s*[:：]/
/** 整理席套话：「本席只新建本报告文件」「本报告只归拢这些材料」「本报告由整理席…汇编」——描述报告自身，不是结论。 */
const BOILERPLATE_RE = /本席只|本报告只|本席未|本报告未|本文只|本报告由|本整理席不|不新增结论|不改写证据|不增加实测|不新增方案|不是已实施改动|本次没有改动/
/** 方案节占位：「（各研究步没有给出方案）」「研究席 options 均为空…本节没有方案或取舍可列」。 */
const SCHEME_PLACEHOLDER_RE = /没有方案|无方案|未提出[^。；;]{0,30}方案|未给出[^。；;]{0,30}方案|options?[^\n。；;]{0,10}(?:为空|\[\s*\])/i

/** 节内第一条实质内容句。跳过：标题行、表格行与表格分隔行、引用块（整理席拿它写范围/性质）、代码围栏、「（无）」类占位、
 *  元信息行与套话（列表项形态也跳——只看文字）；prefer:'scheme' 时再跳「没有方案」占位。
 *  节内有子标题（`###`）时取第一个子标题下的第一条（子标题之前的前言段只是说明），并把子标题文本作前缀「<子标题>：<内容>」给上下文。没有返回 ''。 */
export function firstItemOf(section, { prefer = 'conclusion' } = {}) {
  const cands = []
  let sub = '', seenSub = false, inCode = false
  for (const raw of String(section ?? '').split(/\r?\n/)) {
    const t = raw.trim()
    if (/^(?:```|~~~)/.test(t)) { inCode = !inCode; continue }
    if (inCode || !t) continue
    const h = /^(#{1,6})\s*(.*)$/.exec(t)
    if (h) { if (h[1].length >= 2) { sub = mdPlain(h[2]); seenSub = true } else { sub = ''; seenSub = false } continue }   // 子标题：不是内容，留作上下文；一级标题是报告标题（整篇回退时不把它当上下文）
    if (/^\|?\s*[-:| ]+\s*\|?$/.test(t) || /^\|/.test(t)) continue
    if (/^>/.test(t)) continue
    const p = mdPlain(t)
    if (!p || /^[（(].*[）)]$/.test(p)) continue
    if (META_LINE_RE.test(p) || BOILERPLATE_RE.test(p)) continue
    if (prefer === 'scheme' && SCHEME_PLACEHOLDER_RE.test(p)) continue
    cands.push({ text: p, sub, afterSub: seenSub })
  }
  if (!cands.length) return ''
  const pick = cands.find((c) => c.afterSub) ?? cands[0]
  return pick.sub ? `${pick.sub}：${pick.text}` : pick.text
}

/** 从调查报告正文生成 handoffTask（纯函数，不碰 fs）。
 *  优先：「按报告首选方案实现：<③ 方案与取舍 节首选一句>；验收看：<① 结论 节首条实质结论>」
 *  回退：报告缺方案节（或方案节只有占位）→「按报告结论实现：<结论首条实质结论>」且 missingScheme=true
 *  任一句被负向过滤后为空就改用另一节或原调查 task（来源标 task-verbatim）。 */
export function deriveHandoffTask({ markdown, task = '' } = {}) {
  const scheme = stripInvestigationConstraints(firstItemOf(sectionOf(markdown, SCHEME_HEADING_RE), { prefer: 'scheme' }))
  const conclusion = stripInvestigationConstraints(firstItemOf(sectionOf(markdown, CONCLUSION_HEADING_RE)))
    || stripInvestigationConstraints(firstItemOf(markdown))
  if (scheme && conclusion) return { task: `按报告首选方案实现：${scheme}；验收看：${conclusion}`, source: 'report-scheme', missingScheme: false }
  if (scheme) return { task: `按报告首选方案实现：${scheme}`, source: 'report-scheme', missingScheme: false }
  if (conclusion) return { task: `按报告结论实现：${conclusion}`, source: 'report-conclusion', missingScheme: true }
  const t = stripInvestigationConstraints(task)
  return { task: t || String(task ?? ''), source: 'task-verbatim', missingScheme: true }
}

/** autoChain.when 最小求值：`<信封字段>==<字面量>` / `!=`；字面量两侧引号可省；信封缺字段 → undefined（与任何字面量不等）。 */
export function evalWhen(when, env) {
  const m = /^\s*([A-Za-z_][A-Za-z0-9_.]*)\s*(==|!=)\s*(.*?)\s*$/.exec(String(when ?? ''))
  if (!m) return false
  const path = m[1].split('.')
  let v = env
  for (const k of path) v = v == null ? undefined : v[k]
  let lit = m[3]
  if (/^["'].*["']$/.test(lit)) lit = lit.slice(1, -1)
  else if (/^-?\d+$/.test(lit)) lit = Number(lit)
  else if (lit === 'true') lit = true
  else if (lit === 'false') lit = false
  else if (lit === 'null') lit = null
  return m[2] === '==' ? v === lit : v !== lit
}

/** autoChain 是否允许：插件级 config.autoChain===false（对应 --no-auto-chain）或模板级 autoChain.enabled===false 任一 → 关。纯函数，index 与测试同调。 */
export function autoChainAllowed(config, t) {
  return config?.autoChain !== false && !(t?.autoChain && t.autoChain.enabled === false)
}

/** autoChain 意图闸（调查任务不自动起实现链）：模板 autoChain.requireImplementIntent 缺省 true → task / 原始题面 命中调查约束词即不起；
 *  args 显式 implement:true 可越过；模板声明 requireImplementIntent:false 时不查。返回 null（放行）或跳过原因。纯函数。
 *  设计：模型改写的 args.task 可能丢阶段词——意图分类同时看会话首条真实用户消息 originalTaskText，二者合并判：
 *  任一含阶段性标记且模板 unlockOn:"approval" → staged 分支；无阶段性标记的调查约束才 blocked。 */
/** 阶段判据：题面调查约束带「阶段性」标记（yet / for now / 阶段 / 先不 …）= 这一阶段不实现，不是永久调查类——模板 autoChain.unlockOn:"approval" 时，
 *  本 run 期间（或 run 结束后、下一条）用户拍板类消息到达即放行；无拍板先不起。没有 unlockOn 的模板照旧当调查类拦。 */
export const STAGED_CONSTRAINT_RE = /\byet\b|\bfor\s+now\b|\bat\s+this\s+stage\b|\bfirst\s+stage\b|\bphase\s*[1１一]\b|\bbefore\s+(?:approval|you\s+(?:approve|confirm|decide|choose))\b|阶段|先不|暂不|暂时不|先别|本轮不|这一?[步轮]不|拍板前|确认前|定方案前/i
/** 拍板判定——只认明确选型或下达执行的拍板；「否掉某方案」（not do / don't / 不要 B）不算拍板。
 *  词表：go with / use … instead / just <执行动词> / do A（大小写敏感标签）/ let's go with / let's do / do it / 就用 / 按…做 / 选… / 拍板。
 *  「let's not do X, go with A instead」「don't do B, instead do A」算（否掉 X 的同时明确选了 A）；只否不选不算。 */
const ciTok = (w) => w.split('').map((ch) => (/[a-z]/i.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch === ' ' ? '\\s+' : `\\${ch}`)).join('')
const ciWords = (arr) => arr.map(ciTok).join('|')
const JUST_VERBS = ['do', 'have', 'use', 'go', 'run', 'implement', 'apply', 'ship', 'fix', 'make', 'pick', 'choose', 'take', 'proceed', 'start', 'change', 'merge', 'keep', 'add', 'remove', 'delete', 'try', 'select', 'queue', 'land', 'patch', 'update', 'write', 'edit', 'build', 'move', 'switch', 'adopt', 'follow', 'execute', 'complete', 'finish', 'handle']
const LETS_VERBS = ['do', 'use', 'pick', 'choose', 'take', 'run', 'implement', 'apply', 'ship', 'select', 'go with', 'proceed with', 'adopt', 'follow', 'switch to', 'go ahead']
const INSTEAD_VERBS = ['use', 'choose', 'pick', 'take', 'do', 'implement', 'apply', 'ship', 'select', 'adopt', 'try']
/** 选项标签式选型（大小写敏感）：do A / do option A / use X / use option 2 / pick B —— 避免 "do a review"、"do I need…" 之类普通问句误判；
 *  前面紧跟否定词（not / never / don't / cannot …）的「not do X」「don't do B」是「否掉某方案」，不算。 */
const NEG_BEFORE = String.raw`(?<!\bnot\s)(?<!\bNot\s)(?<!\bnever\s)(?<!\bNever\s)(?<!\bdon't\s)(?<!\bDon't\s)(?<!\bdont\s)(?<!\bDont\s)(?<!\bdoesn't\s)(?<!\bwon't\s)(?<!\bcannot\s)`
const APPROVAL_LABEL_RE = new RegExp(`${NEG_BEFORE}\\b(?:[Dd]o|[Uu]se|[Pp]ick|[Cc]hoose|[Tt]ake|[Ss]elect|[Ii]mplement|[Aa]pply|[Ss]hip|[Aa]dopt|[Tt]ry)\\s+(?:[Oo]ption\\s+)?(?![Ii]\\b)(?:[A-Z]\\b|[0-9]+\\b)`)
/** 中文选择/执行词前的否定后顾：不要/别/不/未/不再/先不/暂不 + 选/按/拍板 → 是约束或否决，不是拍板。 */
const NEG_ZH = `(?<!不要)(?<!别)(?<!不)(?<!未)(?<!待)(?<!等)(?<!候)(?<!不再)(?<!先不)(?<!暂不)`
export const APPROVAL_RE = new RegExp([
  `\\b${ciTok('go with')}\\b`,
  `${NEG_BEFORE}\\b(?:${ciWords(INSTEAD_VERBS)})\\b(?!\\s+not\\b)[^,.;!?\\n]{0,80}\\b${ciTok('instead')}\\b`,
  `\\b${ciTok('instead')}\\s+(?:${ciWords([...INSTEAD_VERBS, 'go with', 'proceed with'])})\\b`,
  `\\b${ciTok('just')}\\s+(?:${ciWords(JUST_VERBS)})\\b`,
  `\\b(?:[Ll][Ee][Tt]'?[Ss]|[Ll][Ee][Tt]\\s+[Uu][Ss]|[Pp][Ll][Ee][Aa][Ss][Ee])\\s+(?:${ciWords(LETS_VERBS)})\\b`,
  `\\b${ciTok('do')}\\s+(?:${ciWords(['it', 'that', 'this'])})\\b`,
  `\\b${ciTok('do')}\\s+${ciTok('the')}\\s+(?:${ciWords(['fix', 'change', 'implementation', 'work', 'task', 'refactor', 'patch', 'edit', 'update', 'migration', 'plan', 'proposal'])})\\b`,
  APPROVAL_LABEL_RE.source,
  `${NEG_ZH}拍板(?!前)`,
  `就用`,
  `${NEG_ZH}按[^，。；,;\\n]{1,30}(?:做|来|办|执行)`,
  `${NEG_ZH}选(?:择|用)?\\s*(?:方案|选项)?\\s*[A-Za-z0-9一二三四五六七八九十甲乙丙丁]`,
].join('|'))
/** 命令式否定开头（Do not / Don't / Never …）是约束指令不是拍板。 */
const NEGATIVE_DIRECTIVE_RE = /^\s*(?:please\s+)?(?:do\s+not|don'?t|dont|never)\b/i
/** 明确表决词（命令式否定开头时须同句带它才算：let's / go with / instead / choose / pick / decide / 拍板 / 就用）。 */
const EXPLICIT_DECISION_RE = /\blet'?s\b|\blet\s+us\b|\bgo\s+with\b|\binstead\b|\bchoose\b|\bpick\b|\bdecide\b|拍板|就用/i
export function isApprovalMessage(text) {
  const t = String(text ?? '').trim()
  if (!t) return false
  // 否掉某方案（not do / don't / never / 不要 B / 不要选 / 不要按… / 拍板前 / 待拍板 …）由词表自带的否定后顾排除：
  //   只否不选不算；否掉 X 的同时明确选 A（go with A / instead do A / do A）仍命中。中文祈使「不要/别+改/动/写/做/碰/实现」本就不在肯定词表内。
  if (!APPROVAL_RE.test(t)) return false
  // 命令式否定开头（Do not / Don't / Never …）且整句没有明确选型/执行令 → 约束指令，不算拍板
  if (NEGATIVE_DIRECTIVE_RE.test(t) && !EXPLICIT_DECISION_RE.test(t) && !APPROVAL_LABEL_RE.test(t)) return false
  return true
}
export const INTENT_INVESTIGATION = 'intent: investigation-only task'
export const INTENT_STAGED = 'intent: staged investigation-only task'
export function autoChainIntentGate({ task, args = {}, template = {}, approvalSeen = false, originalTaskText = '' } = {}) {
  const ac = template?.autoChain && typeof template.autoChain === 'object' ? template.autoChain : {}
  if (ac.requireImplementIntent === false) return null
  if (args?.implement === true) return null
  const taskText = typeof task === 'string' && task.trim() ? task : (typeof args?.task === 'string' ? args.task : '')
  const origText = typeof originalTaskText === 'string' ? originalTaskText : ''
  // 设计：模型会改写 args.task 丢阶段词——意图分类同时看会话首条真实用户消息（原始题面），合并判
  const text = [taskText, origText].map((x) => String(x ?? '').trim()).filter(Boolean).join('\n')
  if (text && INVESTIGATION_CONSTRAINT_RE.test(text)) {
    if (ac.unlockOn === 'approval' && STAGED_CONSTRAINT_RE.test(text)) return approvalSeen ? null : INTENT_STAGED
    return INTENT_INVESTIGATION
  }
  return null
}
export const INTENT_SKIP_NOTICE = "未自动衔接：任务是调查类（题面写了不实现/仅备忘）——要实现请显式 workflow_run(template='implement-from-report')"
export const INTENT_STAGED_NOTICE = "未自动衔接：题面的调查约束是阶段性的（写了「暂不实现 / 先不实现」），等用户拍板——用户拍板消息一到，程序自动起实现链并再发一条「已自动衔接」通知；用户拍板后不要自己手动发 implement-from-report，先 workflow_status(父 runId) 看 chainedTo"

/** 会话事件里的用户消息文本（user/message，source.kind==='user' 才算用户本人；子席回传与宿主提示不算）；不是用户消息返回 null。 */
export function userMessageText(event) {
  if (!event || typeof event !== 'object' || event.type !== 'user/message') return null
  if (event.data?.source?.kind !== 'user') return null
  const c = event.data?.content ?? event.data?.message?.content
  if (typeof c === 'string') return c
  if (Array.isArray(c)) return c.map((p) => (typeof p === 'string' ? p : String(p?.text ?? ''))).join('')
  return null
}

/** 起跑前（plan 阶段）的参数检查：别名归正 + requireExisting 的文件须存在（不存在即拒绝，并给一步可达出路）。返回 { args, error }。 */
export function planCheck(t, args = {}, { cwd = process.cwd(), stateDir = null, exists = fs.existsSync } = {}) {
  const a = { ...args }
  for (const [alias, key] of Object.entries(t.argAliases ?? {})) {
    if (typeof a[alias] === 'string' && a[alias].trim() && !(typeof a[key] === 'string' && a[key].trim())) a[key] = a[alias]
  }
  for (const key of t.requireExisting ?? []) {
    const p = a[key]
    if (typeof p !== 'string' || !p.trim()) continue
    const abs = path.isAbsolute(p) ? p : ([path.resolve(cwd, p), ...(stateDir ? [path.resolve(stateDir, p)] : [])].find((x) => exists(x)) ?? path.resolve(cwd, p))
    if (!exists(abs)) {
      return { args: a, error: `模板 ${t.name} 的 ${key} 指向的文件不存在：${abs}。正确做法（一步可达）：先用调查链拿报告——workflow_run(template='research-review', args={task:'<任务一句>'}, async:true)，收尾 workflow_wait 取信封后，把信封的 handoffTemplate / handoffArgs 原样发给 workflow_run（reportPath 用信封 handoff 里的实值；相对写法用 path.join(envelope.stateDir, envelope.reportPath) 拼）。` }
    }
    a[key] = abs
  }
  return { args: a }
}

/** 读 schemas/*.json → {名: schema}（文件名即 schema 名）。 */
export function loadSchemas(dir = SCHEMAS_DIR, io = fs) {
  const out = {}
  if (!io.existsSync(dir)) return out
  for (const f of io.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) { const s = JSON.parse(io.readFileSync(path.join(dir, f), 'utf8')); delete s.$id; out[f.replace(/\.json$/, '')] = s }   // 宿主 outputSchema 子集不收 $id（annotations 只认 description/title/default/examples）
  return out
}
/** 读模板：缺省同时读 templates/ 与 pipelines/（同 schema；promote 归档进 pipelines/ 的模板照常可跑）；传自定义 dir 时只读该目录。 */
export function loadTemplates(dir = TEMPLATES_DIR, io = fs) {
  const out = {}
  const dirs = dir === TEMPLATES_DIR ? [TEMPLATES_DIR, PIPELINES_DIR] : [dir]
  for (const d of dirs) {
    if (!io.existsSync(d)) continue
    for (const f of io.readdirSync(d).filter((x) => x.endsWith('.json')).sort()) { const t = loadTemplate(path.join(d, f), io); out[t.name] = t }
  }
  return out
}

/** 读派生登记表 <stateDir>/registry/derived/*.json → {模板名: {def, lineage, stats}}（坏档跳过，不抛错）。 */
export function loadDerivedRegistry(stateDir, io = fs) {
  const out = {}
  const dir = path.join(stateDir, DERIVED_REGISTRY_REL)
  if (!io.existsSync(dir)) return out
  for (const f of io.readdirSync(dir).filter((x) => x.endsWith('.json')).sort()) {
    try {
      const rec = JSON.parse(io.readFileSync(path.join(dir, f), 'utf8'))
      if (rec && rec.def && typeof rec.def.name === 'string' && rec.def.name) out[rec.def.name] = rec
    } catch { /* 坏登记跳过 */ }
  }
  return out
}

/** 定义 workflow_run 工具（纯对象，形态同 xx-style-tools-extras：name/description/parameters/output/execute）。 */
/** 可用模板清单句（调度席只看得到工具描述，看不到 templates/ 目录 → 模板名与适用场景必须写进描述，否则真模型无从「选模板」）。 */
/** judge 链信封 summary3：无 collate 步的模板，三行由程序从 synthesize 步产出（WORKFLOW_DEF）里摘；字段取法与 summarizeWorkflowDef 同源，不另派席、不改 schema。行上限 160/200/200 字，不足处仍「（无）」（summary3Of 语义不变）。 */
export function judgeSummary3(def, compile, compileRetries = 0) {
  const cut = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1) + '…' : t }
  const sum = summarizeWorkflowDef(def)
  if (!sum) return summary3Of([])
  const steps = Array.isArray(sum.steps) ? sum.steps : []
  const line1 = cut(`定义 ${sum.name ?? '（无）'}：${sum.whenToUse}`, 160)
  const line2 = cut(`步骤 ${steps.length}：${steps.map((s) => `${s.id}=${s.seat}`).join(' → ')}；qc=${def?.qc?.seat ?? '（无）'}`, 200)
  let line3
  if (compile?.ok === true) {
    line3 = `编译闸通过${compileRetries ? `（重试 ${compileRetries} 次）` : ''}；未登记，等 workflow_approve 批准后才能跑`
    const rn = Array.isArray(def?.riskNotes) && def.riskNotes.length ? String(def.riskNotes[0]) : ''
    if (rn) line3 += '；' + cut(rn, 80)
  } else {
    const codes = [...new Set((compile?.errors ?? []).map((e) => e?.code).filter(Boolean))]
    line3 = `编译闸未过：${codes.join('、') || '（无错误码）'}；信封 exceptions 有逐条 fix`
  }
  return summary3Of([line1, line2, line3])
}

export function templateListText(templates) {
  const rows = Object.values(templates ?? {}).map((t) => {
    const kws = Array.isArray(t.matchKeywords) && t.matchKeywords.length ? t.matchKeywords.join('、') : '无'
    // judge-and-derive 自身不参与程序命中（compileGate.matchRegisteredTemplates 跳过它）：清单里如实标「判断链」，不写「程序命中直跑」
    const tail = t.name === JUDGE_TEMPLATE_NAME ? '（判断链：其余模板都没命中时程序起它；这些词是给调度席认任务形态用的）' : '（程序命中直跑）'
    const chain = t.autoChain && typeof t.autoChain === 'object' && t.autoChain.template ? `；**收尾自动衔接 ${t.autoChain.template}（条件 ${t.autoChain.when ?? '（无）'}）——程序直接起，不需要你再手动发衔接链**，run-end 通知会写衔接 runId，收尾 workflow_wait(衔接 runId) 取实现链信封${t.autoChain.requireImplementIntent === false ? '' : '；调查类任务（题面写了不实现/仅备忘）不自动衔接，要实现须 args 带 implement:true 或按 handoff 手动发'}${t.autoChain.unlockOn === 'approval' ? '；题面的「不实现」是阶段性的（写了 yet / for now / 阶段 / 先不）时等用户拍板：用户拍板消息一到程序自动起实现链，不要自己手动发' : ''}` : ''
    return `- ${t.name}：${t.whenToUse ?? t.description ?? ''}（参数：${Object.keys(t.args ?? {}).join('、') || '无'}）\n  关键词：${kws}${tail}${chain}`
  })
  return rows.length ? '可用模板：\n' + rows.join('\n') : '（本包未装任何模板）'
}

export function defineWorkflowRunTool({ run, startAsync = null, templates = {}, route = null }) {
  return {
    name: WORKFLOW_RUN_TOOL_NAME,
    description:
      '【先匹配模板】任务类型匹配下面某个模板的 whenToUse 时（例如：对一个目录做只读安全审阅＝security-scan 模板），开工第一步就发一次 workflow_run({template, args, async:true})（security-scan 的 args：{root:".", reportPath:"security/report.md"}）。' +
      '调查一个代码库问题并要结论/方案（investigate / check whether / review / 找原因）＝ research-review，点模板跑；不属于任何模板的形态才给 task 不点模板——workflow_run({task:"<任务文本>", args:{…}, async:true})，程序判：命中已登记模板的 matchKeywords 就直跑该模板，未命中起判断链 judge-and-derive（产出是新工作流定义、需 workflow_approve；depth 当前+1；depth≥3 封顶回 derive-depth-cap 给调度席）。用不用链由任务形态决定，不是用户偏好。显式给了 template 时按你指定的模板跑。' +
      '跑一条工作流模板（确定流程不经调度席）：模板按步骤直传派席（席位按 agent_preset 选、回报按 schema 校验），整理席写盘受写域程序闸约束；只返回一个信封 {reportPath, stateDir, summary3[3], verdict, exceptions[]}。reportPath 相对 stateDir（如 reports/research-<runId>.md），读文件用 path.join(envelope.stateDir, envelope.reportPath) 拼；只有用户自己显式给的绝对路径才是绝对。' +
      '参数值里的 {runId} 会在起跑时替换成本次 runId（模板缺省值用它命名产物；你自己的 args 写它也会被替换）。' +
      '异步用法（推荐，不占调度席回合）：workflow_run({template, args, async:true}) 立即返回 {runId, state:"running"}，链在后台跑（一条链通常 3–8 分钟），调度席继续派别的单元；收尾用 workflow_wait({runId, timeoutMs:600000}) 一次取信封——手上没有别的单元时一次给 timeoutMs:600000，不要用短超时反复问（超时回文自带进度）；或等后台作业完成通知后取。同步用法：不带 async 时等信封再返回。' +
      '任务匹配某模板的 whenToUse，或没把握对得上哪个模板，都先调用一次；之后不要逐席派子席、不要读子席原文；异常表非空才按表处置。\n' + templateListText(templates),
    prompt: '调度席只对接工作流：选模板、给参数、读信封。',
    parameters: {
      type: 'object',
      properties: {
        template: { type: 'string', description: '模板名（templates/ 下的 name；调查题＝research-review，点它跑）；省略（或 "auto"）且给了 task 时走程序路由：命中已登记模板的 matchKeywords 就直跑该模板，未命中起 judge-and-derive' },
        task: { type: 'string', description: '任务文本：未显式给 template 时，程序用它匹配已登记模板的 matchKeywords——命中直跑该模板，未命中起 judge-and-derive（产出是新工作流定义，需 workflow_approve 批准后才能跑；judge 的 args.task 也用它）' },
        depth: { type: 'integer', description: '当前派生层深（缺省 0）：程序路由与判断用；每次派生 +1，depth≥3 封顶回 derive-depth-cap（不再起 judge-and-derive）' },
        args: { type: 'object', description: '模板参数（如 root、reportPath；给 judge-and-derive 时可带 pointers）。research-review 的调查类任务（题面写了不实现/仅备忘）收尾不自动衔接实现链；用户确实要实现时在 args 带 implement:true 即照常衔接' },
        async: { type: 'boolean', description: 'true=异步：立即返回 runId、链后台跑，调度席可继续派别的单元；收尾用 workflow_wait(runId) 取信封。缺省 false（同步等信封）。' },
        budget: {
          type: 'object',
          description: '调度席三件决策之二：给多少预算。五个键都可省：maxAgents（本次工作流含子层能派的席总数上限，缺省 64）、maxDepth（嵌套子工作流层数上限，缺省 3）、maxParallel（同时并行派席数上限，缺省 8）、durationMs（时长预算，毫秒，单席预算；单席派发超时最多重试一次后中止并记一条异常回给上层；只读步骤照跑，写席失败则其下游步骤跳过；重试会使实际耗时到约 2 倍；步级 step.durationMs 优先，缺省不限时）、rateTokensPerSecond（基速，token/秒/槽，通道属性，由通道探针取；用来算 token 预算 = durationMs ÷ 1000 × 并发度 × rateTokensPerSecond）。何时停 = 取消本次工具调用（signal 沿层级下发）',
          properties: {
            maxAgents: { type: 'integer', description: '派席总数上限（含子层），缺省 64' },
            maxDepth: { type: 'integer', description: '嵌套子工作流层数上限，缺省 3' },
            maxParallel: { type: 'integer', description: '同时并行派席数上限，缺省 8' },
            durationMs: { type: 'integer', description: '时长预算（毫秒，单席预算）：单席派发超时最多重试一次后中止并记一条异常回给上层；只读步骤照跑，写席失败则其下游步骤跳过；重试会使实际耗时到约 2 倍；步级 step.durationMs 优先；缺省不限时' },
            rateTokensPerSecond: { type: 'number', description: '基速（token/秒/槽），由通道探针取；用于算 token 预算 = durationMs ÷ 1000 × 并发度 × rateTokensPerSecond' },
          },
        },
      },
    },
    output: {
      schema: { type: 'object', properties: { envelope: { type: 'object' }, run: { type: 'object' }, error: { type: 'string' }, code: { type: 'string' }, route: { type: 'object' }, handoff: { type: 'string' } } },
      render(_args, value) {
        if (value?.run) {
          const r = value.run
          return [{ type: 'text', text: `已启动 workflow run（异步）：runId=${r.runId}，state=${r.state}，template=${r.template}。链在后台运行（一条链通常 3–8 分钟）——现在继续派别的单元；收尾用 workflow_wait(runId="${r.runId}", timeoutMs:600000) 一次取信封（手上没有别的单元时一次给足 600000，不要用短超时反复问；超时回文自带进度；或等后台作业完成通知后再取）。` }]
        }
        const e = value?.envelope
        if (!e) return [{ type: 'text', text: 'workflow_run 失败：' + (value?.error ?? '无信封') }]
        if (e.handoff) return [{ type: 'text', text: `${e.degraded ? '（本链有降级，见 exceptions）' : ''}${e.handoff}\n信封：\n` + JSON.stringify(e, null, 1) }]
        return [{ type: 'text', text: JSON.stringify(e, null, 1) }]
      },
    },
    async execute(args, exec) {
      try {
        if (exec?.agent?.session?.header?.parentSession) return { error: 'workflow_run 只许调度席（根会话）调用；子席要别的段请写进回报，由调度席决定。' }
        // 程序路由（匹配得到就直接跑）：未点名模板（或 template="auto"）且给了 task → routeTaskForJudge
        const resolved = typeof route === 'function'
          ? route({ template: args?.template, task: args?.task, args: args?.args ?? {}, depth: args?.depth })
          : { template: String(args?.template ?? ''), args: args?.args ?? {}, depth: args?.depth }
        if (resolved?.error) return { error: resolved.error, code: resolved.code ?? 'route-error', ...(resolved.route ? { route: resolved.route } : {}) }
        if (args?.async === true) {
          if (typeof startAsync !== 'function') return { error: '异步模式不可用（本实例未接 startAsync）；请不带 async 调同步形态。' }
          return { run: startAsync({ template: String(resolved.template ?? ''), args: resolved.args ?? {}, budget: args?.budget ?? {}, exec, depth: resolved.depth }) }
        }
        const envelope = await run({ template: String(resolved.template ?? ''), args: resolved.args ?? {}, budget: args?.budget ?? {}, exec, depth: resolved.depth })
        return { envelope, ...(resolved.route ? { route: resolved.route } : {}) }
      } catch (e) {
        return { error: String(e?.message ?? e) }
      }
    },
  }
}

export function defineWorkflowWaitTool({ wait }) {
  return {
    name: WORKFLOW_WAIT_TOOL_NAME,
    description: '取异步 workflow_run 的结果：等终态或超时（timeoutMs 缺省 30000，上限 600000）。一条链通常 3–8 分钟：手上没有别的单元时一次给 timeoutMs:600000，不要用短超时反复问；超时回文自带进度快照（到哪一步了），不必为看进度另查 workflow_status。终态返回信封（与 workflow_run 同步返回同结构；信封 reportPath 相对 stateDir，读文件用 path.join(envelope.stateDir, envelope.reportPath) 拼）；超时返回 {state:"running", timedOut:true, elapsedMs, steps:[{id,state}]}，run 继续跑——可以继续做别的单元，稍后再 workflow_wait，或等后台作业完成通知（通知只带一行摘要，完整信封用 workflow_status(runId) 取）。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'workflow_run(async:true) 返回的 runId' },
        timeoutMs: { type: 'integer', description: '最多等多少毫秒（缺省 30000，上限 600000）。一条链通常 3–8 分钟：手上没有别的单元时一次给 600000，不要用短超时反复问' },
      },
      required: ['runId'],
    },
    output: {
      schema: { type: 'object', properties: { runId: { type: 'string' }, state: { type: 'string' }, timedOut: { type: 'boolean' }, elapsedMs: { type: 'integer' }, steps: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, state: { type: 'string' } }, required: ['id', 'state'] } }, envelope: { type: 'object' }, error: { type: 'string' }, handoff: { type: 'string' } } },
      render(_args, value) {
        if (value?.error) return [{ type: 'text', text: 'workflow_wait 失败：' + value.error }]
        if (value?.timedOut) {
          const secs = Number.isFinite(value.elapsedMs) ? Math.round(value.elapsedMs / 1000) : '?'
          const label = { done: '完成', running: '在跑', failed: '失败', pending: '待起' }
          const parts = Array.isArray(value.steps) ? value.steps.map((s) => `${s.id} ${label[s.state] ?? s.state}`) : []
          const progress = parts.length ? '；' + parts.join('，') : ''
          const failedIds = (Array.isArray(value.steps) ? value.steps : []).filter((s) => s.state === 'failed').map((s) => s.id)
          const health = failedIds.length ? `已失败的步：${failedIds.join('、')}（异常明细见终态信封 exceptions）` : '链在正常推进'
          return [{ type: 'text', text: `run ${value.runId} 仍在运行，已 ${secs} 秒${progress}。${health}。手上没有别的单元就一次 workflow_wait(runId="${value.runId}", timeoutMs:600000)，不要用短超时反复问，也不必另查 workflow_status。` }]
        }
        const e = value?.envelope
        if (e) return [{ type: 'text', text: (e.handoff ? `${e.degraded ? '（本链有降级，见 exceptions）' : ''}${e.handoff}\n信封：\n` : '') + JSON.stringify(e, null, 1) }]
        return [{ type: 'text', text: 'workflow_wait：无信封（' + JSON.stringify(value ?? null) + '）' }]
      },
    },
    async execute(args, exec) {
      try {
        if (exec?.agent?.session?.header?.parentSession) return { error: 'workflow_wait 只许调度席（根会话）调用。' }
        return await wait({ runId: String(args?.runId ?? ''), timeoutMs: args?.timeoutMs, exec })
      } catch (e) { return { error: String(e?.message ?? e) } }
    },
  }
}

export function defineWorkflowStatusTool({ status }) {
  return {
    name: WORKFLOW_STATUS_TOOL_NAME,
    description: '查一个 workflow run 的当前状态（running/completed/failed/aborted）；终态带信封（reportPath 相对 stateDir，读文件用 path.join(envelope.stateDir, envelope.reportPath) 拼）。',
    parameters: { type: 'object', properties: { runId: { type: 'string', description: 'workflow_run(async:true) 返回的 runId' } }, required: ['runId'] },
    output: {
      schema: { type: 'object', properties: { runId: { type: 'string' }, state: { type: 'string' }, template: { type: 'string' }, startedAt: { type: 'string' }, endedAt: { type: 'string' }, jobId: { type: 'string' }, envelope: { type: 'object' }, error: { type: 'string' } } },
      render(_args, value) { return [{ type: 'text', text: JSON.stringify(value ?? null, null, 1) }] },
    },
    async execute(args, exec) {
      try {
        if (exec?.agent?.session?.header?.parentSession) return { error: 'workflow_status 只许调度席（根会话）调用。' }
        return status({ runId: String(args?.runId ?? ''), exec })
      } catch (e) { return { error: String(e?.message ?? e) } }
    },
  }
}
export const PLUGIN_VERSION = '1.2.0'

export function defineWorkflowApproveTool({ approve }) {
  return {
    name: WORKFLOW_APPROVE_TOOL_NAME,
    description:
      '调度席三权之一：批准（或驳回）judge-and-derive 产出的派生工作流定义（WORKFLOW_DEF）。先读 judge 信封里的 derived 摘要（name/whenToUse/steps 的 seat+schema+write/budgetRequest/riskNotes/compile 结果），确认没问题才调 workflow_approve({runId: judgeRunId})；批准后写 stateDir/registry/derived/<name>.json（lineage.parentRunId=judgeRunId、approvedBy=你的会话）并立即可跑。带 run:true 时批准后立刻跑一次派生模板并返回其信封（args/budget 可带）。未批准的定义不登记。',
    parameters: {
      type: 'object',
      properties: {
        runId: { type: 'string', description: 'judge-and-derive 那次 workflow_run 的 runId（judge 信封里的 runId）' },
        decision: { type: 'string', enum: ['approve', 'reject'], description: 'approve（缺省）=批准并登记；reject=驳回不登记' },
        run: { type: 'boolean', description: 'true=批准后立刻跑一次派生模板并返回其信封' },
        args: { type: 'object', description: '派生模板实跑时的参数（run:true 时用）' },
        budget: { type: 'object', description: '派生 run 的预算（可下调 budgetRequest）' },
      },
      required: ['runId'],
    },
    output: {
      schema: { type: 'object', properties: { ok: { type: 'boolean' }, registered: { type: 'boolean' }, name: { type: 'string' }, lineage: { type: 'object' }, compile: { type: 'object' }, envelope: { type: 'object' }, error: { type: 'string' } } },
      render(_args, value) {
        if (value?.error) return [{ type: 'text', text: 'workflow_approve 失败：' + value.error }]
        const head = value?.registered
          ? `已批准并登记派生工作流「${value.name}」（lineage.parentRunId=${value.lineage?.parentRunId ?? ''}，approvedBy=${value.lineage?.approvedBy ?? ''}，revision=${value.lineage?.revision ?? ''}）。`
          : `已驳回：不登记（name=${value?.name ?? ''}）。`
        if (value?.envelope) return [{ type: 'text', text: head + '\n派生 run 信封：\n' + JSON.stringify(value.envelope, null, 1) }]
        return [{ type: 'text', text: head }]
      },
    },
    async execute(args, exec) {
      try {
        if (exec?.agent?.session?.header?.parentSession) return { error: 'workflow_approve 只许调度席（根会话）调用。' }
        return await approve({ runId: String(args?.runId ?? ''), decision: args?.decision === 'reject' ? 'reject' : 'approve', run: args?.run === true, args: args?.args ?? {}, budget: args?.budget ?? {}, exec })
      } catch (e) { return { error: String(e?.message ?? e) } }
    },
  }
}

/** 注入段：一行状态。order 排在 xx-style 族（-998..-993）之后。 */
export const SECTION_NAME = 'xx-style-workflows/state'
export const SECTION_ORDER = -992
/** 急停标志文件名（放在 DSH 状态目录：DSH_HOME 或 ~/.dsh）。 */
export const FLAG_BASENAME = 'xx-style-workflows.disabled'
export const XX_FLAG_BASENAME = 'xx-style.disabled'
/** 写类工具（强制模式的第一处检查点会拦的对象；记录模式只记不拦）。 */
export const WRITE_TOOLS = Object.freeze(['write', 'edit', 'apply_patch'])

/** DSH 状态目录：DSH_HOME（非空）→ 否则 ~/.dsh（与 xx 的 home.mjs 同语义，但独立实现、不 import xx）。 */
function resolveDshStateDir(env = process.env, home = os.homedir()) {
  const v = env?.DSH_HOME
  if (typeof v === 'string' && v.trim() !== '') return path.resolve(v.trim())
  return path.join(path.resolve(home), '.dsh')
}

/** 会话 cwd：宿主 Session 的 cwd 在 header 上（兼容测试桩 session.cwd）。 */
function sessionCwdOf(session) {
  const h = session?.header?.cwd
  if (typeof h === 'string' && h !== '') return h
  const d = session?.cwd
  return typeof d === 'string' && d !== '' ? d : null
}

function sessionIdOf(session) {
  const id = session?.id ?? session?.header?.id ?? session?.sessionId
  return typeof id === 'string' && id !== '' ? id : null
}

/** 子代理会话（parentSession 在场）→ 第一版不注入、不记录。 */
function isSubagentSession(session) {
  return Boolean(session?.header?.parentSession ?? session?.parentSession)
}

function describeMissing(step, ev) {
  const doneWhen = step?.doneWhen ?? {}
  if (typeof doneWhen.read === 'string') return `尚未 read ${doneWhen.read}（只认 read 工具的非错结果）`
  if (typeof doneWhen.cmd === 'string') {
    if (ev?.fact?.lastIsError === true) return `「${doneWhen.cmd}」最近一次调用失败（isError）`
    if (ev?.fact?.lastExitCode !== null && ev?.fact?.lastExitCode !== undefined) return `「${doneWhen.cmd}」最近退出码 ${ev.fact.lastExitCode}（需 0）`
    return `尚未观察到退出码 0 的「${doneWhen.cmd}」命令结果`
  }
  return '判据未满足'
}

export async function apply(ctx, rawConfig = {}) {
  if (ctx == null || typeof ctx !== 'object') return () => {}
  const config = rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig) ? rawConfig : {}
  const warnings = []
  const warn = (msg) => {
    warnings.push(msg)
    try {
      if (typeof ctx?.logger?.warn === 'function') {
        ctx.logger.warn(`[${name}] ${msg}`)
        return
      }
    } catch {
      /* logger 面异常落 console */
    }
    try {
      console.warn(`[${name}] ${msg}`)
    } catch {
      /* 无 console 的极端宿主 */
    }
  }
  const warnedKeys = new Set()
  const warnOnce = (key, msg) => {
    if (warnedKeys.has(key)) return
    warnedKeys.add(key)
    warn(msg)
  }

  const flagDir = typeof config.flagDir === 'string' && config.flagDir !== '' ? path.resolve(config.flagDir) : resolveDshStateDir()
  const stateDir = typeof config.stateDir === 'string' && config.stateDir !== '' ? path.resolve(config.stateDir) : path.join(PLUGIN_ROOT, 'state')
  const mode = WORKFLOW_MODES.includes(config.mode) ? config.mode : 'record'   // 写域闸：强制写域闸是另一个开关，缺省仍 record（零拦截承诺不变）
  if (config.mode !== undefined && !WORKFLOW_MODES.includes(config.mode)) warnOnce('mode', `mode 取值非法（${config.mode}），按 record 处理`)
  /** 写域登记：workflow_run 调用者会话 id → { allow:[abs], active:boolean, cwd }（只有工作流写席步开着时 active）。 */
  const runChildren = new Map()   // 子席会话 id → 本 run 写域 reg（只认本 run 派出的子席；主会话并行派的其它直派子席不在表里 → 不拦）
  const gateLog = []
  let runnerActive = false   // runner 开了才对宿主 workflow 旁路表态（缺省关时零行为）
  const runs = new Map()      // 异步 run 登记：runId → { runId, template, args, owner, state, startedAt, endedAt, envelope, jobId, promise, ac }
  let runSeq = 0

  /** 两个急停标志：任一存在即停；读不到（stat 抛错）= 不可确认 = 停（fail-closed）。 */
  const flags = () => {
    try {
      const workflowsFlag = fs.existsSync(path.join(flagDir, FLAG_BASENAME))
      const xxFlag = fs.existsSync(path.join(flagDir, XX_FLAG_BASENAME))
      return { disabled: workflowsFlag || xxFlag, workflowsFlag, xxFlag }
    } catch {
      return { disabled: true, workflowsFlag: false, xxFlag: false, error: true }
    }
  }

  const early = flags()
  if (early.disabled) {
    warn(
      `急停标志在场（xx-style-workflows.disabled=${early.workflowsFlag} / xx-style.disabled=${early.xxFlag}）→ 不注册任何面（不注入、不记录）；删除标志后重载插件即恢复`,
    )
    return () => {}
  }

  /** sessionId → { repoRoot, file, facts } */
  const trackers = new Map()
  let appendWarned = false
  /** 用户拍板类消息记录：sessionId → [{ at, text }]（autoChain 阶段判据用：run 期间有拍板即放行；run 结束后拍板 → 解锁持有中的 run）。 */
  const approvals = new Map()
  /** 会话首条真实用户消息原文（user/message 且 source.kind==='user'）：意图闸阶段分类用——模型改写的 args.task 可能丢 yet/阶段 词。 */
  const originalTasks = new Map()
  let unlockHeldRuns = null   // runner 块里赋值（起链函数在那儿才有）；记录面单独在场时为 null

  /** 会话 workspace → { repoRoot, cwd, config }；未启用/无 cwd 返回 null。 */
  const getRepoAndConfig = (session) => {
    const cwd = sessionCwdOf(session)
    if (!cwd) return null
    const repoRoot = findRepoRoot(cwd)
    if (!repoRoot) return null
    const workflowConfig = loadWorkflowConfig(repoRoot)
    for (const w of workflowConfig.warnings) warnOnce(`config:${workflowConfig.file}:${w}`, `.xx-workflow.json（${workflowConfig.file}）：${w}`)
    if (!workflowConfig.enabled) return null
    return { repoRoot, cwd, config: workflowConfig }
  }

  const ensureTracker = (session, rc) => {
    const sid = sessionIdOf(session)
    let tracker = trackers.get(sid)
    if (!tracker || tracker.repoRoot !== rc.repoRoot) {
      tracker = { repoRoot: rc.repoRoot, file: stateFileFor(stateDir, rc.repoRoot, sid), facts: createFacts(rc.repoRoot) }
      trackers.set(sid, tracker)
    }
    return tracker
  }

  const writeRow = (tracker, row) => {
    if (!appendRecord(tracker.file, row) && !appendWarned) {
      appendWarned = true
      warn(`记录行写入失败（stateDir=${stateDir}）；后续不再重复告警（记录失败不阻塞宿主）`)
    }
  }

  // ── 1) 注入段：一行状态（每轮现算；只有启用仓库的主会话看得到） ──
  let sectionOff = null
  try {
    if (ctx?.systemPrompt?.section) {
      const off = ctx.systemPrompt.section({
        name: SECTION_NAME,
        order: SECTION_ORDER,
        text: (context) => {
          try {
            if (flags().disabled) return ''
            const session = context?.agent?.session ?? null
            if (!session || isSubagentSession(session)) return ''
            const rc = getRepoAndConfig(session)
            if (!rc) return ''
            const sid = sessionIdOf(session)
            const tracker = sid ? trackers.get(sid) : null
            const facts = tracker ? tracker.facts : createFacts(rc.repoRoot)
            const evals = evaluateAll(rc.config.workflow, facts)
            const done = evals.filter((e) => e.satisfied).length
            return `本仓库已启用 xx-style-workflows（记录模式）：步骤 ${evals.length} 条，当前会话已完成 ${done} 条；零拦截，只记录「若强制拦截会拦谁」。`
          } catch {
            return ''
          }
        },
      })
      if (typeof off === 'function') sectionOff = off
    }
  } catch (e) {
    warnOnce('section-error', `systemPrompt.section 注册失败：${e?.message ?? e}`)
  }

  // ── 2) 事件：累计事实（session/event）、收尾记录（agent/turn-stopping）、写前记录（tools/pre-execute，永远 next()） ──
  const onSessionEvent = (session, event) => {
    try {
      if (flags().disabled) return
      if (!session || isSubagentSession(session)) return
      const sidForApproval = sessionIdOf(session)
      const userText = sidForApproval ? userMessageText(event) : null
      // 记下会话首条真实用户消息（原始题面）——意图闸同时读它，不只读模型改写的 args.task
      if (sidForApproval && typeof userText === 'string' && userText.trim() && !originalTasks.has(sidForApproval)) originalTasks.set(sidForApproval, userText)
      let approval = null
      if (typeof userText === 'string' && isApprovalMessage(userText)) {
        approval = { at: Date.now(), text: userText.slice(0, 200) }
        const list = approvals.get(sidForApproval) ?? []
        list.push(approval); approvals.set(sidForApproval, list)
        try { unlockHeldRuns?.(sidForApproval, approval) } catch (e) { warnOnce('unlock-held-error', `拍板解锁起链失败：${e?.message ?? e}`) }
      }
      const rc = getRepoAndConfig(session)
      if (!rc) return
      const sid = sessionIdOf(session)
      if (!sid) return
      const tracker = ensureTracker(session, rc)
      applyEventToFacts(tracker.facts, event, { cwd: rc.cwd })
    } catch (e) {
      warnOnce('session-event-error', `session/event 处理失败：${e?.message ?? e}`)
    }
  }

  const onTurnStopping = (payload) => {
    try {
      if (flags().disabled) return
      const session = payload?.agent?.session ?? payload?.session ?? null
      if (!session || isSubagentSession(session)) return
      const rc = getRepoAndConfig(session)
      if (!rc) return
      const sid = sessionIdOf(session)
      if (!sid) return
      const tracker = ensureTracker(session, rc)
      const turn = payload?.turn ?? null
      for (const step of rc.config.workflow) {
        const ev = evaluateStep(step, tracker.facts)
        const wouldBlock = ev.satisfied
          ? null
          : {
              hook: 'agent/turn-stopping',
              target: `session:${sid}`,
              reason: `步骤 ${step.id}「${ev.title}」未满足：${describeMissing(step, ev)}`,
            }
        writeRow(
          tracker,
          makeRecordRow({
            repoRoot: rc.repoRoot,
            sessionId: sid,
            checkpoint: 'turn-stopping',
            evaluation: ev,
            wouldBlock,
            extra: turn !== null ? { turn } : null,
          }),
        )
      }
    } catch (e) {
      warnOnce('turn-stopping-error', `agent/turn-stopping 处理失败：${e?.message ?? e}`)
    }
  }

  // 记录模式零拦截：本监听器**从不返回 deny**——try 之后一律 return next()。
  // enforce 模式（写域闸）：仅当本次 write 的会话是「某次 workflow_run 调用者的子席」且写域正在开着时，才按写域闸裁决；其余情形照旧 next()。
  const onPreExecute = async (exec, next) => {
    try {
      // 旁路挡：流水线引擎在场时，根会话调宿主内置 workflow 工具（JS 脚本编排）一律拒——走它派出的子席会整批继承调用席身份，绕过席位分工与写域。
      if (!flags().disabled && runnerActive && exec && String(exec?.name ?? '') === 'workflow') {
        const s = exec?.agent?.session ?? null
        const isChild = Boolean(s?.header?.parentSession ?? s?.parentSession)
        if (s && !isChild) {
          const row = { at: new Date().toISOString(), tool: 'workflow', event: 'deny-host-workflow', allow: false, reason: '宿主内置 workflow 工具已停用：工作流统一走 workflow_run（模板名与参数见其描述）' }
          try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(path.join(stateDir, 'gate-log.jsonl'), JSON.stringify(row) + '\n', 'utf8') } catch { /* ignore */ }
          return { kind: 'deny', reason: '宿主内置 workflow 工具已停用：工作流统一走 workflow_run（模板名与参数见 workflow_run 工具描述）。' }
        }
      }
      if (!flags().disabled && exec && WRITE_TOOLS.includes(String(exec?.name ?? ''))) {
        const session = exec?.agent?.session ?? null
        const sid = sessionIdOf(session)
        if (session && !isSubagentSession(session)) {
          const rc = getRepoAndConfig(session)
          if (rc && sid) {
            const tracker = ensureTracker(session, rc)
            const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
            const target = String(args.file_path ?? args.path ?? args.filePath ?? '')
            for (const step of rc.config.workflow) {
              if (typeof step.doneWhen?.read !== 'string') continue
              const ev = evaluateStep(step, tracker.facts)
              if (ev.satisfied) continue
              const wouldBlock = {
                hook: 'tools/pre-execute',
                target: `tool:${exec.name}${target ? ' ' + target : ''}`,
                reason: `步骤 ${step.id}「${ev.title}」未满足：${describeMissing(step, ev)}；若强制模式会拒绝本次 ${exec.name}`,
              }
              writeRow(
                tracker,
                makeRecordRow({
                  repoRoot: rc.repoRoot,
                  sessionId: sid,
                  checkpoint: 'pre-tool',
                  evaluation: ev,
                  wouldBlock,
                  extra: { tool: String(exec.name), target },
                }),
              )
            }
          }
        } else if (session && isSubagentSession(session) && mode === 'enforce') {
          const parentId = String(session?.header?.parentSession ?? session?.parentSession ?? '')
          // 写域只认「本 run 派出的子席」（dispatch 时按 started.childId 登记）；不是本 run 的子席不套写域闸
          const reg = sid ? runChildren.get(sid) : null
          if (reg && reg.active) {
            const args = exec?.arguments && typeof exec.arguments === 'object' ? exec.arguments : {}
            const target = String(args.file_path ?? args.path ?? args.filePath ?? '')
          const d = decideWrite({ tool: String(exec?.name ?? ''), target, allow: reg.allow, active: true, exists: fs.existsSync, isDir: (p) => { try { return fs.statSync(p).isDirectory() } catch { return false } }, cwd: sessionCwdOf(session) ?? reg.cwd })
            const gRow = { at: new Date().toISOString(), parent: parentId, child: sid, preset: session?.header?.agentPreset ?? null, tool: String(exec?.name), target, allow: d.allow, reason: d.reason ?? null }
            gateLog.push(gRow)
            try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(path.join(stateDir, 'gate-log.jsonl'), JSON.stringify(gRow) + '\n', 'utf8') } catch { /* ignore */ }
            if (!d.allow) return { kind: 'deny', reason: d.reason }
          }
        }
      }
    } catch (e) {
      warnOnce('pre-execute-error', `tools/pre-execute 记录失败：${e?.message ?? e}`)
    }
    return typeof next === 'function' ? next() : undefined
  }

  const onSessionDisposed = (session) => {
    try {
      const sid = sessionIdOf(session)
      if (sid) trackers.delete(sid)
    } catch {
      /* 幂等 */
    }
  }

  const disposers = []
  const tryOn = (evName, fn) => {
    if (typeof ctx.on !== 'function') {
      warnOnce('no-on', 'ctx.on 不可用，事件监听未注册')
      return
    }
    try {
      const off = ctx.on(evName, fn)
      if (typeof off === 'function') disposers.push(off)
    } catch (e) {
      warnOnce(`on-${evName}`, `注册事件 ${evName} 失败：${e?.message ?? e}`)
    }
  }
  tryOn('session/event', onSessionEvent)
  tryOn('agent/turn-stopping', onTurnStopping)
  tryOn('tools/pre-execute', onPreExecute)
  tryOn('session/disposed', onSessionDisposed)

  // ── 2b) workflow_run 工具（调度席 ↔ 工作流唯一入口；工具注册）。缺 tools / subagents 服务 → 不注册，记录面照常。 ──
  const subagentsSvc = typeof ctx?.get === 'function' ? (() => { try { return ctx.get('subagents') } catch { return undefined } })() : ctx?.subagents
  const toolsSvc = typeof ctx?.get === 'function' ? (() => { try { return ctx.get('tools') } catch { return undefined } })() : ctx?.tools
  let toolOff = null
  const toolOffs = []
  const runnerOn = config.runner === true   // 缺省关：仓库/配置未显式开 runner 时零行为（与 ① 缺省关同一纪律）
  if (runnerOn && toolsSvc && typeof toolsSvc.register === 'function' && subagentsSvc && typeof subagentsSvc.startActivation === 'function') {
    runnerActive = true
    // [xx-style-workflows] 向 xx 席位包声明「流水线引擎在场」：它据此把调度席的 subagent 直派枚举收成 xx/* 通用席（agent/* 只经流水线）。
    // 两路都走：全局标记（xx 侧任何一次 sync 都看得到）+ 立刻请 xx 重同步一次（xx 先于本插件 apply，首轮 sync 时本插件还不在场）。
    globalThis[Symbol.for('xx-style-workflows.runner')] = true
    try { const p = ctx?.get?.('xx-style.agents'); if (p?.syncAllowlist) await p.syncAllowlist({ pipelineFirst: true }); else warnOnce('pipeline-flip', 'xx-style.agents 服务缺席或无 syncAllowlist → 调度席直派枚举未收（流水线优先曝光未生效）') } catch (e) { warnOnce('pipeline-flip', '请 xx 重同步枚举失败：' + (e?.message ?? e)) }
    // 旁路挡：宿主内置 workflow 工具（JS 脚本编排）对新根会话从可见面收掉：agent/created 时对该 agent 的 tools 作用域 restrict({deny:['workflow']})；
    // 收不掉（宿主无该工具/无 restrict 口）不报错——pre-execute 仍会拒。子席不收。
    try {
      ctx.on('agent/created', (payload) => {
        try {
          const ag = payload?.agent ?? payload
          const sess = ag?.session ?? null
          if (sess && (sess.header?.parentSession ?? sess.parentSession)) return
          let restricted = false
          try { if (typeof ag?.ctx?.tools?.restrict === 'function') { ag.ctx.tools.restrict({ deny: ['workflow'] }); restricted = true } } catch (e) { warnOnce('workflow-restrict', '宿主 workflow 工具收权失败（pre-execute 兜底仍生效）：' + (e?.message ?? e)) }
          try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(path.join(stateDir, 'host-workflow-guard.jsonl'), JSON.stringify({ at: new Date().toISOString(), event: 'agent/created', agent: ag?.id ?? null, restricted }) + '\n', 'utf8') } catch { /* ignore */ }
        } catch { /* ignore */ }
      }, { global: true })
    } catch (e) { warnOnce('agent-created-listener', 'agent/created 监听注册失败：' + (e?.message ?? e)) }
    const provider = typeof config.provider === 'string' && config.provider ? config.provider : 'spawn'   // 派席 provider 缺省 spawn（与宿主内置子席工具同值）
    const schemas = loadSchemas()
    const baseTemplates = loadTemplates()
    const templates = { ...baseTemplates }
    const derivedRegistry = loadDerivedRegistry(stateDir)   // 已批准的派生模板（stateDir/registry/derived/*.json）→ 可跑
    for (const [derivedName, rec] of Object.entries(derivedRegistry)) if (!templates[derivedName]) templates[derivedName] = rec.def
    const agentPresetsSvc = (() => { try { return typeof ctx?.get === 'function' ? ctx.get('agentPresets') : ctx?.agentPresets } catch { return undefined } })()
    const rosterOf = async () => {
      try {
        const list = await agentPresetsSvc?.list?.()
        if (!Array.isArray(list)) return []
        return list.filter((x) => x && typeof x.id === 'string' && x.id && !x.broken).map((x) => ({ id: x.id }))
      } catch { return [] }
    }
    const remainingBudgetFor = (budget = {}, env = {}) => {
      const used = Number(env?.agentsUsed ?? 0)
      const out = {
        maxAgents: Number.isInteger(budget.maxAgents) ? Math.max(0, budget.maxAgents - used) : Math.max(0, 64 - used),
        maxParallel: Number.isInteger(budget.maxParallel) ? budget.maxParallel : 8,
      }
      if (Number.isFinite(budget.durationMs)) out.durationMs = budget.durationMs
      if (Number.isFinite(budget.rateTokensPerSecond)) out.rateTokensPerSecond = budget.rateTokensPerSecond
      return out
    }
    const pendingDerives = new Map()   // judgeRunId → { def, compile }（未批不登记：批准前只活在内存 + judge 信封的 derived 摘要里）
    const appendCompileLog = (row) => { try { fs.mkdirSync(stateDir, { recursive: true }); fs.appendFileSync(path.join(stateDir, 'compile-gate.jsonl'), JSON.stringify(row) + '\n', 'utf8') } catch { /* ignore */ } }
    /** 模板级必填参数校验：required 每项须是非空字符串；缺失时返回带正确做法的错误且不发起执行。 */
    const missingRequired = (t, args) => (Array.isArray(t?.required) ? t.required : []).filter((k) => typeof args?.[k] !== 'string' || args[k].trim() === '')
    const requiredError = (t, missing) => new Error(`模板 ${t.name} 必填参数 ${missing.join('、')} 缺失：把任务一句话放进 workflow_run 的 task（或 args.task）再发。`)
    const templateAutoChain = (templateName) => {
      const ac = templates[templateName]?.autoChain
      return ac && typeof ac === 'object' && typeof ac.template === 'string' && ac.template ? ac : null
    }
    /** 信封对外形态：状态目录的绝对路径不进主会话上下文——reportPath 在 stateDir 下时写成相对 stateDir（正斜杠，如 reports/research-<runId>.md、pending/<runId>.json），
     *  其余（用户显式给的）一律绝对（相对的按会话 cwd 解）。信封同时带 stateDir（绝对），主会话读文件 = path.join(envelope.stateDir, envelope.reportPath)（相对时）。
     *  整理席写域/写域闸仍用绝对（工单不动），只在信封出口转一次。 */
    const envelopeOut = (env, cwd, task = undefined, args = undefined, originalTaskText = '') => {
      if (!env || typeof env !== 'object') return env
      const p = env.reportPath
      if (typeof p === 'string' && p) {
        const abs = path.isAbsolute(p) ? p : path.resolve(cwd ?? process.cwd(), p)
        const rel = path.relative(stateDir, abs)
        env.reportPath = rel && !rel.startsWith('..') && !path.isAbsolute(rel) ? rel.split(path.sep).join('/') : abs
        // 衔接：模板声明了 handoff 席且本链有报告 → 信封带衔接句，reportPath 用能直接打开的实值；没有报告就不带（免得派空手席）。
        //   模板还声明了 handoffTemplate（程序兑现）：信封带 handoffTemplate / handoffArgs（绝对实值），衔接句改成「直接 workflow_run(template=handoffTemplate, args=handoffArgs)」
        //   handoffArgs.task 不再复制调查 task（设计：调查原句带「no code changes」会把实现链也带偏）——由程序从报告正文生成实现口径（deriveHandoffTask），
        //   负向过滤掉任何调查约束句；来源标进信封 handoffTaskSource；缺方案节 → exceptions 加 handoff-task-derived:missing-scheme
        let derived = null
        if (env.handoffTemplate) {
          let md = ''
          try { md = fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '' } catch { md = '' }
          derived = deriveHandoffTask({ markdown: md, task: typeof task === 'string' && task ? task : String(env.task ?? '') })
          env.handoffTaskSource = derived.source
          env.exceptions = Array.isArray(env.exceptions) ? env.exceptions : []
          if (derived.missingScheme && !env.exceptions.some((e) => e?.kind === 'handoff-task-derived:missing-scheme')) env.exceptions.push({ step: 'handoff', kind: 'handoff-task-derived:missing-scheme', note: '报告缺「方案与取舍」节，handoffArgs.task 按结论节生成' })
          if (derived.source !== 'task-verbatim' && INVESTIGATION_CONSTRAINT_RE.test(derived.task)) env.exceptions.push({ step: 'handoff', kind: 'handoff-task-derived:constraint-leak' })
        }
        const handoffArgs = { task: derived ? derived.task : (typeof task === 'string' && task ? task : String(env.task ?? '')), reportPath: abs }
        env.handoffTemplate = typeof env.handoffTemplate === 'string' && env.handoffTemplate ? env.handoffTemplate : null
        env.handoff = env.handoffTemplate ? handoffRunLine(env.handoffTemplate, handoffArgs)
          : typeof env.handoffSeat === 'string' && env.handoffSeat ? handoffLine(env.handoffSeat, abs) : null
        env.handoffArgs = env.handoff && env.handoffTemplate ? handoffArgs : null
        // autoChain：条件不满足/被关时信封明说（调度席据此决定要不要手动发衔接链）；满足时由 startAsync 的收尾程序直接起，不等调度席
        const ac = env.handoffTemplate ? templateAutoChain(env.template) : null
        if (ac && !autoChainAllowed(config, templates[env.template])) env.autoChainSkipped = 'disabled（--no-auto-chain / config.autoChain=false / 模板 autoChain.enabled:false）'
        else if (ac && !evalWhen(ac.when, env)) env.autoChainSkipped = `when 不满足：${ac.when}`
        else if (ac) {
          const intent = autoChainIntentGate({ task: typeof task === 'string' && task ? task : (typeof args?.task === 'string' ? args.task : ''), args, template: templates[env.template], originalTaskText })
          if (intent) { env.autoChainSkipped = intent; env.intentGate = intent === INTENT_STAGED ? 'staged-waiting-approval' : 'blocked-investigation' }
        }
      } else { env.handoff = null; env.handoffTemplate = null; env.handoffArgs = null; env.handoffTaskSource = null }
      if (env.chainedTo === undefined) env.chainedTo = null   // 没自动衔接（同步形态 / when 不满足 / 被关）一律 null，不留 undefined
      if (env.parentRunId === undefined) env.parentRunId = null
      env.stateDir = stateDir
      return env
    }
    const run = async ({ template: name, args, budget = {}, exec, signal = null, runId = null, depth = null, onStep = null, originalTaskText = undefined }) => {
      const t = templates[name]
      if (!t) throw new Error(`模板不存在：${name}（可用：${Object.keys(templates).join('、')}）`)
      const miss = missingRequired(t, args)
      if (miss.length) throw requiredError(t, miss)
      const rid = typeof runId === 'string' && runId ? runId : `wfr-${Date.now().toString(36)}-${++runSeq}`
      const caller = sessionIdOf(exec?.agent?.session)
      // 原始题面快照（异步 run 在 startAsync 起跑时取；同步 run 在此刻取）——run 期间才到的用户消息不得混入意图分类
      const origTaskText = typeof originalTaskText === 'string' ? originalTaskText : (originalTasks.get(caller) ?? '')
      const cwd = sessionCwdOf(exec?.agent?.session) ?? process.cwd()
      // plan 阶段：别名归正；模板点名的文件参数（requireExisting）不存在 → 不派任何席就拒绝，错误里带一步可达出路
      const plan = planCheck(t, args, { cwd, stateDir, exists: (p) => fs.existsSync(p) })
      if (plan.error) throw new Error(plan.error)
      const runArgs = plan.args
      const reg = { allow: [], active: false, cwd }
      const log = (m) => { try { ctx?.logger?.info?.(`[${name}] ${m}`) } catch {} }
      // {runId} 隐式变量：模板 args 缺省里的 reports/research-{runId}.md 由此得值（runner 的 renderPrompt 只替换工单文本里的 {key}，
      // 不递归渲染参数值本身，所以缺省值里的 {runId} 在这里展开；用户显式给的 args 不动，除非它自己写了 {runId}）
      const argsWithRun = { ...t.args, ...runArgs, runId: rid }
      // reportPath 落点规则：调用方未显式给 reportPath 时，缺省挂到工作流状态目录 stateDir/reports/<文件名>，不写入会话工作区；
      //   调用方显式给了（含相对路径）则原样尊重
      //   挂载规则是 runner.mountReportPath（单一实现）：子工作流 step.args 的相对 reportPath 在 runner 里走同一条规则
      if (!Object.prototype.hasOwnProperty.call(runArgs, 'reportPath') && typeof t.args?.reportPath === 'string') argsWithRun.reportPath = mountReportPath(t.args.reportPath, stateDir)
      for (const [k, v] of Object.entries(argsWithRun)) if (typeof v === 'string' && v.includes('{runId}')) argsWithRun[k] = v.split('{runId}').join(rid)
      // judge 模板起跑时由程序把 schemas/WORKFLOW_DEF.json 原文注入 args.defSchema，作为唯一来源，模板内不再另存副本
      if (t.name === JUDGE_TEMPLATE_NAME && !String(argsWithRun.defSchema ?? '').trim()) argsWithRun.defSchema = JSON.stringify(schemas.WORKFLOW_DEF ?? {})
      const dispatchOne = async ({ step, promptText, schema, signal: unitSignal }) => {
        unitSignal?.throwIfAborted?.()
        const started = await subagentsSvc.startActivation({
          provider,
          label: `${t.name}/${step.id}`,
          delivery: 'caller',
          signal: unitSignal ?? new AbortController().signal,
          parent: exec.agent,
          prompt: [{ type: 'text', text: promptText + CLOSING_LINE_SUFFIX }],
          agentPreset: step.seat,
          outputSchema: schema,
        })
        // 登记「本 run 派出的子席会话 id」：写域闸只认这些子席
        const childId = started?.childId ? String(started.childId) : null
        if (childId) runChildren.set(childId, reg)
        let result
        try { result = await started.result } finally { try { await started.dispose() } catch {}; if (childId) runChildren.delete(childId) }
        if (!result || result.stopReason !== 'completed') return null
        return result.structured ?? null
      }
      const stepPrompts = new Map()   // step.id → { step, promptText, schema }（编译闸驳回时回喂 synthesize 用）
      const dispatch = async (ctx) => {
        if (ctx?.step?.id !== undefined) stepPrompts.set(ctx.step.id, { step: ctx.step, promptText: ctx.promptText, schema: ctx.schema })
        return dispatchOne(ctx)
      }
      // 派前解析席位（宿主名册）：服务在场才判；不在场/判不了 = null（照旧派，派席抛「Unknown agent preset」时由 runner 的缺席判据接手）
      const resolveSeat = async (seat) => {
        try {
          if (typeof agentPresetsSvc?.resolve !== 'function') return null
          await agentPresetsSvc.resolve(seat)
          return true
        } catch (e) { return isSeatMissingError(e) ? false : null }
      }
      // 程序内建整理的落盘（写域 = 工单点名的那一个路径；这是插件进程自己写，不经子席工具，所以不走写域闸）
      const writeReport = async ({ reportPath, markdown, summary3, unresolved }) => {
        const abs = path.isAbsolute(reportPath) ? reportPath : path.resolve(cwd, reportPath)
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, markdown, 'utf8')
        return { reportPath, bytes: Buffer.byteLength(markdown, 'utf8'), summary3, unresolved }
      }
      let env
      try {
        env = await runTemplate({
          template: t, args: argsWithRun, schemas, templates, log, budget, signal: signal ?? exec?.signal ?? null, onStep,
          ...(Number.isInteger(depth) ? { depth } : {}),
          exists: (p) => fs.existsSync(path.isAbsolute(p) ? p : path.resolve(cwd, p)),
          scope: { openWrite: (allow) => { reg.allow = allow.map((p) => (path.isAbsolute(p) ? p : path.resolve(cwd, p))); reg.active = true }, closeWrite: () => { reg.active = false } },
          dispatch,
          stateDir,
          resolveSeat,
          writeReport,
          noRetry: config.retry === false,
        })
      } finally {
        reg.active = false
        for (const [k, v] of runChildren) if (v === reg) runChildren.delete(k)
      }
      env.runId = rid
      // 判断外包：judge-and-derive 的产出（WORKFLOW_DEF）→ 盖 provenance → 过编译闸 → 驳回回喂 synthesize 重试 → 摘要进信封；未批不登记
      if (t.name === JUDGE_TEMPLATE_NAME && env?.qc?.verdict === 'PASS' && env.finalOutput && typeof env.finalOutput === 'object') {
        const roster = await rosterOf()
        const baseDepth = Number.isInteger(env.depth) ? env.depth : 1
        const remainingBudget = remainingBudgetFor(budget, env)
        const prepareDef = (raw) => {
          const d = JSON.parse(JSON.stringify(raw))   // 宿主 structured 输出可能是只读对象 → 克隆后再盖 provenance
          const prov = d.provenance && typeof d.provenance === 'object' ? d.provenance : {}
          d.provenance = {
            ...prov,
            judgeRunId: rid,
            judgeTemplate: JUDGE_TEMPLATE_NAME,
            depth: Number.isInteger(prov.depth) ? prov.depth : (Number.isInteger(env.depth) ? env.depth + 1 : 1),
            derivedAt: typeof prov.derivedAt === 'string' && prov.derivedAt ? prov.derivedAt : new Date().toISOString(),
            bySeat: typeof prov.bySeat === 'string' && prov.bySeat ? prov.bySeat : 'xx/implementer',
          }
          return d
        }
        const compileOf = (d) => compileWorkflowDef({ def: d, roster, schemas, templates, baseDepth, remainingBudget })
        const logCompile = (d, c, attemptNo) => appendCompileLog({ at: new Date().toISOString(), judgeRunId: rid, name: d?.name ?? null, ok: c.ok === true, errors: c.errors, attempt: attemptNo })
        let def = prepareDef(env.finalOutput)
        let compile = compileOf(def)
        let compileRetries = 0
        logCompile(def, compile, 1)
        // 编译闸驳回 → errors[].fix 回喂 synthesize 重试（RETRY_LIMIT 次，同 runner 语义）；仍败 → 异常回调度席（不递归判断）
        while (compile.ok !== true && compileRetries < RETRY_LIMIT) {
          const synth = stepPrompts.get('synthesize')
          if (!synth) break
          compileRetries += 1
          const fixes = compile.errors.map((e) => `- [${e.code}${e.step ? ' step=' + e.step : ''}] ${e.message}；fix：${e.fix}`).join('\n')
          const retryPrompt = `${synth.promptText}\n\n【编译闸驳回 · 第 ${compileRetries} 次重试】上一次返回的 WORKFLOW_DEF：\n${JSON.stringify(def)}\n没有通过编译闸。按下列 errors[].fix 逐条修正后，重新返回完整的 WORKFLOW_DEF（按 schema 回，不要解释）：\n${fixes}`
          let redone = null
          try {
            redone = await dispatchOne({ step: synth.step, promptText: retryPrompt, schema: synth.schema ?? schemas.WORKFLOW_DEF, signal: signal ?? exec?.signal ?? null })
          } catch { redone = null }
          if (redone && typeof redone === 'object') {
            def = prepareDef(redone)
            compile = compileOf(def)
          }
          logCompile(def, compile, compileRetries + 1)
        }
        env.finalOutput = def
        env.derived = { ...summarizeWorkflowDef(def), compile, ...(compileRetries ? { compileRetries } : {}) }
        pendingDerives.set(rid, { def, compile })
        // 未批定义落盘 stateDir/pending/<rid>.json（批准前磁盘上没有可指的路径 → reportPath 无处可填）；写失败只记 warning、不影响信封
        const pendingPath = path.join(stateDir, 'pending', `${rid}.json`)
        try { fs.mkdirSync(path.dirname(pendingPath), { recursive: true }); fs.writeFileSync(pendingPath, JSON.stringify({ judgeRunId: rid, def, compile }, null, 2) + '\n', 'utf8') } catch (e) { log(`pending 定义落盘失败（不影响信封）：${e?.message ?? e}`) }
        env.reportPath = pendingPath
        env.summary3 = judgeSummary3(def, compile, compileRetries)
        if (compile.ok !== true) {
          env.exceptions = Array.isArray(env.exceptions) ? env.exceptions : []
          env.exceptions.push({ step: 'synthesize', kind: 'compile-failed', message: `编译闸未过（重试 ${compileRetries} 次后仍败）：${compile.errors.map((e) => e.code).join('、')}`, errors: compile.errors })
          env.ok = false
        }
      }
      return envelopeOut(env, cwd, argsWithRun.task, argsWithRun, origTaskText)
    }
    // 信封落盘（stateDir/envelopes/<调用者会话>.jsonl，每次 workflow_run 一行）：供调用方与工具读取结构化结果
    const appendEvidence = (rel, row) => {
      try {
        const d = path.join(stateDir, rel); fs.mkdirSync(path.dirname(d), { recursive: true })
        fs.appendFileSync(d, JSON.stringify(row) + '\n', 'utf8')
      } catch { /* 证据写失败不阻塞工具 */ }
    }
    const runLogged = async (a) => {
      const startedAt = new Date().toISOString()
      const v = await run(a)
      try { appendEvidence(path.join('envelopes', `${sessionIdOf(a?.exec?.agent?.session) ?? 'unknown'}.jsonl`), { startedAt, endedAt: new Date().toISOString(), template: a?.template, args: a?.args, budget: a?.budget ?? {}, envelope: v }) } catch { /* ignore */ }
      return v
    }
    /** envelopes.jsonl 回填：把 patch 并进该文件里 runId 相符的那一行（整文件重写；同步读写之间无 await，不会盖掉并发追加）。 */
    const backfillEnvelopeRow = (file, runId, patch) => {
      try {
        if (!fs.existsSync(file)) return false
        let hit = false
        const out = fs.readFileSync(file, 'utf8').split('\n').map((l) => {
          if (!l.trim()) return l
          try { const row = JSON.parse(l); if (row?.runId !== runId) return l; hit = true; return JSON.stringify({ ...row, ...patch }) } catch { return l }
        })
        if (!hit) return false
        fs.writeFileSync(file, out.join('\n'), 'utf8')
        return true
      } catch { return false }
    }
    // 异步 run：startAsync 立即回 {runId,state:'running'}；链在后台跑；jobs.start 以 owner 会话登记后台作业（终态由 dsh-tool-jobs 发完成通知唤醒 owner）
    const jobsSvc = (() => { try { return typeof ctx?.get === 'function' ? ctx.get('jobs') : ctx?.jobs } catch { return undefined } })() ?? ctx?.jobs ?? null
    const appendRunRow = (row) => appendEvidence('runs.jsonl', row)
    const envelopeFromError = (nm, a, err, exec) => envelopeOut({ template: nm, ok: false, reportPath: a?.reportPath ?? null, summary3: ['（无）', '（无）', '（无）'], verdict: 'FAIL', reasons: [{ step: 'run', claimId: null, note: String(err), verdict: 'FAIL' }], unresolved: [], exceptions: [{ step: 'run', kind: 'run-error', error: String(err) }], steps: [], edges: { viaDispatcher: 2, direct: 0, total: 2, nested: 0 }, depth: 1, agentsUsed: 0, resource: {} }, sessionCwdOf(exec?.agent?.session) ?? process.cwd())
    /** 消息是不是本 run 题面原文的回显（题面本身含拍板词时不得把题面当拍板）：比较 args.task 与会话首条真实用户消息（originalTaskText）的前 200 字前缀。 */
    const isTaskEcho = (rec, text) => {
      const s = String(text ?? '').trim()
      if (!s) return false
      for (const raw of [rec?.args?.task, rec?.originalTaskText]) {
        const t = String(raw ?? '').trim()
        if (t.length < 12) continue
        if (t.startsWith(s.slice(0, 200)) || s.startsWith(t.slice(0, 200))) return true
      }
      return false
    }
    /** 本 run 起跑之后该会话的第一条用户拍板类消息（题面回显不算；没有 → null）。 */
    const approvalSince = (rec) => (approvals.get(rec.owner) ?? []).find((x) => x.at >= rec.startedMs && !isTaskEcho(rec, x.text)) ?? null
    const noticeFailNote = (env) => (env?.verdict === 'FAIL' && Array.isArray(env?.reasons) && env.reasons.length ? `FAIL：${env.reasons[0].note}` : null)
    /** 衔接通知正文（父 run-end 结果与拍板解锁后的补发通知同源）。 */
    const chainedNoticeText = (childRunId, templateName) => `已自动衔接 ${childRunId}（${templateName}），不需要再手动发衔接链；收尾 workflow_wait(runId="${childRunId}", timeoutMs:600000) 取实现链信封`
    /** 拍板解锁后补发一条通知（宿主 jobs 通知是调度席唯一可靠的叫醒源；run-end 那条已发过「等拍板」）。 */
    const notifyUnlocked = (caller, parentRunId, childRunId, templateName, approval) => {
      if (!jobsSvc || typeof jobsSvc.start !== 'function') return
      try {
        jobsSvc.start({ kind: 'workflow', label: `workflow autoChain ${parentRunId} → ${childRunId}`, owner: caller, run: () => ({ cancel: () => {}, done: Promise.resolve({ status: 'completed', detail: 'ok', result: JSON.stringify({ runId: parentRunId, chained: chainedNoticeText(childRunId, templateName) + '（用户拍板消息到达后程序起的链）', intentGate: 'unlocked-by-approval', intentGateApproval: approval ?? null, note: '完整信封用 workflow_status(runId) 取' }) }) }) })
      } catch (e) { warnOnce('jobs-unlocked', '拍板解锁补发通知失败（子链仍在跑，其 run-end 通知照发）：' + (e?.message ?? e)) }
    }
    /** 起衔接链（autoChain 条件满足 与 拍板解锁 共用）：按模板 autoChain.argsFrom 取参 → startAsync 子链 → 父信封 chained 系列 / handoff → 子链结束后回填。返回子 runId 或 null。 */
    const chainFrom = (rec, env, budget, exec, depth) => {
      const acDef = templateAutoChain(rec.template)
      if (!acDef || !env || rec.state !== 'completed' || !autoChainAllowed(config, templates[rec.template]) || !evalWhen(acDef.when, env) || env.autoChainSkipped) return null
      const runId = rec.runId, caller = rec.owner
      const argsFrom = acDef.argsFrom && typeof acDef.argsFrom === 'object' ? acDef.argsFrom : { task: 'handoffTask', reportPath: 'handoffReportPath' }
      const nextArgs = {}
      for (const [k, src] of Object.entries(argsFrom)) {
        if (src === 'handoffTask') nextArgs[k] = env.handoffArgs?.task ?? null
        else if (src === 'handoffReportPath') nextArgs[k] = env.handoffArgs?.reportPath ?? null
        else if (src === 'handoffArgs') Object.assign(nextArgs, env.handoffArgs ?? {})
        else if (typeof src === 'string' && src.startsWith('env.')) nextArgs[k] = src.slice(4).split('.').reduce((o, kk) => (o == null ? undefined : o[kk]), env)
        else nextArgs[k] = env[src]
      }
      const missing = missingRequired(templates[acDef.template] ?? {}, nextArgs)
      if (!templates[acDef.template]) { env.chainedExceptions = [{ step: 'autoChain', kind: 'autoChain-template-missing', template: acDef.template }]; env.chainedTo = null }
      else if (missing.length) { env.chainedExceptions = [{ step: 'autoChain', kind: 'autoChain-args-missing', missing }]; env.chainedTo = null }
      else {
        try {
          const child = startAsync({ template: acDef.template, args: nextArgs, budget: remainingBudgetFor(budget, env), exec, depth, parentRunId: runId })
          rec.chainedRunId = child.runId
          env.chainedTo = child.runId
          env.chainedArgs = nextArgs
          // 已衔接：handoff 不再叫调度席「拿到报告后直接 workflow_run」，换成「已自动衔接 <runId>」（wait 结果首行与 run-end 通知同源）
          env.handoff = chainedLine(child.runId, acDef.template)
          appendRunRow({ event: 'autoChain-linked', runId, chainedTo: child.runId, template: acDef.template, intentGate: env.intentGate ?? null, at: new Date().toISOString() })
          // 子链终态透传到本信封（失败不回滚本链）；本链信封已交出去的（同步）不适用——autoChain 只走异步
          const childRec = runs.get(child.runId)
          if (childRec?.promise) childRec.promise.then((cEnv) => {
            env.chainedState = childRec.state
            env.chainedVerdict = cEnv?.verdict ?? null
            const childEx = Array.isArray(cEnv?.exceptions) ? cEnv.exceptions.filter((e) => e?.kind !== 'chained-verdict-FAIL') : []
            // 子链 verdict=FAIL：父信封异常表至少带一条 chained-verdict-FAIL（带子链 reasons；子链自己的异常照旧透传，排在后面）
            env.chainedExceptions = cEnv?.verdict === 'FAIL' ? [{ step: 'autoChain', kind: 'chained-verdict-FAIL', chainedRunId: child.runId, chainedState: childRec.state, reasons: cEnv?.reasons ?? [] }, ...childEx] : childEx
            env.chainedReportPath = cEnv?.reportPath ?? null
            env.chainedChangedFiles = cEnv?.changedFiles ?? null
            // 落盘的父行补写 chained*（子链结束后回填一次）
            backfillEnvelopeRow(path.join(stateDir, 'envelopes', `${caller}.jsonl`), runId, { chainedState: env.chainedState, chainedVerdict: env.chainedVerdict, chainedExceptions: env.chainedExceptions, chainedReportPath: env.chainedReportPath, chainedChangedFiles: env.chainedChangedFiles, envelope: env })
          }).catch(() => {})
        } catch (e) {
          env.chainedExceptions = [{ step: 'autoChain', kind: 'autoChain-start-failed', error: String(e?.message ?? e) }]
          env.chainedTo = null
          return null
        }
      }
      return rec.chainedRunId ?? null
    }
    /** 拍板解锁：本会话有「阶段性调查、等拍板」的已完成 run 且还没起衔接链 → 起链并补发通知；起不来（模板缺/参数缺）→ 回到等拍板态。 */
    unlockHeldRuns = (sid, approval) => {
      if (approval && String(approval.text ?? '').trim() === '') return
      for (const rec of runs.values()) {
        if (rec.owner !== sid || !rec.holdForApproval || rec.state !== 'completed' || rec.chainedRunId) continue
        if (isTaskEcho(rec, approval?.text)) continue   // 题面回显不算拍板
        const env = rec.envelope
        rec.holdForApproval = false
        delete env.autoChainSkipped
        env.intentGate = 'unlocked-by-approval'; env.intentGateApproval = approval
        const childRunId = chainFrom(rec, env, rec.budget, rec.exec, rec.depth)
        if (childRunId) notifyUnlocked(sid, rec.runId, childRunId, templateAutoChain(rec.template)?.template ?? '', approval)
        else { env.autoChainSkipped = INTENT_STAGED; env.intentGate = 'staged-waiting-approval'; rec.holdForApproval = true }
        backfillEnvelopeRow(path.join(stateDir, 'envelopes', `${sid}.jsonl`), rec.runId, { chainedTo: rec.chainedRunId, intentGate: env.intentGate, envelope: env })
      }
    }
    const startAsync = ({ template: name, args, budget = {}, exec, depth = null, parentRunId = null }) => {
      const t = templates[name]
      if (!t) throw new Error(`模板不存在：${name}（可用：${Object.keys(templates).join('、')}）`)
      const miss = missingRequired(t, args)
      if (miss.length) throw requiredError(t, miss)
      const caller = sessionIdOf(exec?.agent?.session) ?? 'unknown'
      const startedAt = new Date().toISOString()
      const runId = `wfr-${Date.now().toString(36)}-${++runSeq}`
      const ac = new AbortController()
      const rec = { runId, template: name, args, owner: caller, state: 'running', startedAt, startedMs: Date.now(), endedAt: null, envelope: null, jobId: null, ac, promise: null, progress: [], parentRunId: typeof parentRunId === 'string' && parentRunId ? parentRunId : null, chainedTo: null, chainedRunId: null, holdForApproval: false, budget, exec, depth, originalTaskText: originalTasks.get(caller) ?? '' }
      const onStep = (stepId, phase, entry) => { rec.progress.push({ id: stepId, phase, units: entry?.units ?? null, ok: entry?.ok ?? null, at: Date.now() }) }
      runs.set(runId, rec)
      appendRunRow({ event: 'run-created', runId, template: name, owner: caller, args, startedAt, ...(rec.parentRunId ? { parentRunId: rec.parentRunId } : {}) })
      const p = (async () => {
        await new Promise((r) => setTimeout(r, 0))   // 让 workflow_run 先立即返回 runId（返回时 dispatch 调用数 = 0）
        try {
          const env = await run({ template: name, args, budget, exec, signal: ac.signal, runId, depth, onStep, originalTaskText: rec.originalTaskText })
          rec.envelope = env
          rec.state = ac.signal.aborted ? 'aborted' : (env && env.ok ? 'completed' : 'failed')
          if (rec.parentRunId) env.parentRunId = rec.parentRunId
          // ── 意图闸阶段判据：题面调查约束是阶段性的、模板 unlockOn:approval → 本 run 期间用户有拍板类消息即放行；没有 → 持有等下一条拍板 ──
          const acDef = templateAutoChain(name)
          if (acDef && rec.state === 'completed' && env.autoChainSkipped === INTENT_STAGED && acDef.unlockOn === 'approval') {
            const ap = approvalSince(rec)
            if (ap) { delete env.autoChainSkipped; env.intentGate = 'unlocked-by-approval'; env.intentGateApproval = ap }
            else rec.holdForApproval = true
          }
          // ── autoChain：本链出信封后，模板声明 autoChain 且条件满足、未被关、意图闸放行 → 程序直接起下一链（同 depth、剩余预算），不等调度席 ──
          chainFrom(rec, env, budget, exec, depth)
          if (acDef && !rec.chainedRunId) env.chainedTo = null
          return env
        } catch (e) {
          rec.envelope = envelopeFromError(name, args, e, exec)
          rec.state = ac.signal.aborted ? 'aborted' : 'failed'
          if (rec.parentRunId) rec.envelope.parentRunId = rec.parentRunId
          return rec.envelope
        } finally {
          rec.endedAt = new Date().toISOString()
          try { appendEvidence(path.join('envelopes', `${caller}.jsonl`), { startedAt, endedAt: rec.endedAt, runId, template: name, args, budget, parentRunId: rec.parentRunId, chainedTo: rec.chainedRunId, envelope: rec.envelope }) } catch { /* ignore */ }
          appendRunRow({ event: 'run-end', runId, template: name, owner: caller, state: rec.state, ok: rec.envelope?.ok ?? null, verdict: rec.envelope?.verdict ?? null, exceptions: (rec.envelope?.exceptions ?? []).length, endedAt: rec.endedAt, ...(rec.parentRunId ? { parentRunId: rec.parentRunId } : {}), ...(rec.chainedRunId ? { chainedTo: rec.chainedRunId } : {}) })
        }
      })()
      rec.promise = p
      if (jobsSvc && typeof jobsSvc.start === 'function') {
        try {
          const jobId = jobsSvc.start({
            kind: 'workflow',
            label: `workflow ${name} ${runId}`,
            owner: caller,
            run: () => ({
              cancel: (reason) => { try { ac.abort(String(reason ?? 'killed')) } catch { /* ignore */ } },
              done: p.then((env) => {
                const failNote = noticeFailNote(env)
                return { status: rec.state === 'completed' ? 'completed' : rec.state === 'aborted' ? 'killed' : 'failed', detail: failNote ?? (rec.state === 'completed' ? 'ok' : `${env?.degraded ? 'ok-degraded:' : ''}exceptions:${(env?.exceptions ?? []).length}`), result: JSON.stringify({ runId, verdict: env?.verdict ?? null, ...(failNote ? { failNote, reasons: env.reasons } : {}), reportPath: env?.reportPath ?? null, summary3: env?.summary3 ?? null, ...(env?.degraded ? { degraded: true } : {}), ...(env?.handoff ? { handoff: env.handoff } : {}), ...(env?.handoffTemplate ? { handoffTemplate: env.handoffTemplate, handoffArgs: env.handoffArgs, handoffTaskSource: env.handoffTaskSource } : {}), ...(rec.chainedRunId ? { chained: chainedNoticeText(rec.chainedRunId, templateAutoChain(name)?.template) } : env?.autoChainSkipped === INTENT_STAGED ? { chained: INTENT_STAGED_NOTICE } : env?.autoChainSkipped === INTENT_INVESTIGATION ? { chained: INTENT_SKIP_NOTICE } : env?.autoChainSkipped ? { chained: `未自动衔接：${env.autoChainSkipped}；要实现就按 handoff 手动发` } : {}), note: '完整信封用 workflow_status(runId) 取' }) }
              }),
            }),
          })
          rec.jobId = jobId ?? null
          appendRunRow({ event: 'job-linked', runId, jobId: rec.jobId, at: new Date().toISOString() })
        } catch (e) { warnOnce('jobs-start', '宿主 jobs.start 失败（异步 run 仍跑，只是无完成唤醒）：' + (e?.message ?? e)) }
      }
      return { runId, state: 'running', template: name, startedAt, jobId: rec.jobId ?? '' }
    }
    const waitRun = async ({ runId, timeoutMs, exec }) => {
      const caller = sessionIdOf(exec?.agent?.session)
      const rec = runs.get(runId)
      if (!rec) return { error: `run 不存在：${runId}。runId 只能用 workflow_run(async:true) 返回的那个（可用 workflow_status 查）。` }
      if (caller && rec.owner !== caller) return { error: `run ${runId} 属于会话 ${rec.owner}，只许 owner 等待；调度席可查自己会话发起的 run。` }
      if (rec.state !== 'running') return { runId, state: rec.state, timedOut: false, envelope: rec.envelope }
      const limit = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Math.min(Number(timeoutMs), 600000) : 30000
      let timer = null
      const timeoutP = new Promise((resolve) => { timer = setTimeout(() => resolve('timeout'), limit) })
      const r = await Promise.race([rec.promise.then(() => 'done'), timeoutP])
      if (timer) clearTimeout(timer)
      if (r === 'timeout') {
        // 进度快照：按模板步序给每步 done/running/failed/pending（来源＝runner 的 onStep 回调；没传回调的 run 为空数组）
        const order = Array.isArray(templates[rec.template]?.steps) ? templates[rec.template].steps.map((s) => s.id) : []
        const stateOf = Object.fromEntries(order.map((id) => [id, 'pending']))
        for (const e of rec.progress ?? []) {
          if (!(e.id in stateOf)) continue
          if (e.phase === 'start') stateOf[e.id] = 'running'
          else if (e.phase === 'end') stateOf[e.id] = e.ok === false ? 'failed' : 'done'
        }
        return { runId, state: rec.state, timedOut: true, timedOutMs: limit, elapsedMs: Math.max(0, Date.now() - Date.parse(rec.startedAt)), steps: order.map((id) => ({ id, state: stateOf[id] })) }
      }
      return { runId, state: rec.state, timedOut: false, envelope: rec.envelope }
    }
    const statusRun = ({ runId, exec }) => {
      const caller = sessionIdOf(exec?.agent?.session)
      const rec = runs.get(runId)
      if (!rec) return { error: `run 不存在：${runId}。` }
      if (caller && rec.owner !== caller) return { error: `run ${runId} 属于会话 ${rec.owner}，只许 owner 查询。` }
      const out = { runId: rec.runId, state: rec.state, template: rec.template, startedAt: rec.startedAt, endedAt: rec.endedAt ?? '', jobId: rec.jobId ?? '', ...(rec.parentRunId ? { parentRunId: rec.parentRunId } : {}), ...(rec.chainedRunId ? { chainedTo: rec.chainedRunId } : {}) }
      if (rec.state !== 'running' && rec.envelope) out.envelope = rec.envelope
      return out
    }
    // 调度席批准权：批准 judge run 产出的 WORKFLOW_DEF → 写 stateDir/registry/derived/<name>.json（lineage + stats）→ 立即可跑
    const approveDerive = async ({ runId, decision = 'approve', run: runAfter = false, args = {}, budget = {}, exec }) => {
      const pending = pendingDerives.get(runId)
      if (!pending) return { ok: false, registered: false, error: `没有待批的派生定义（runId=${runId}）。先 workflow_run(judge-and-derive) 拿到带 derived 摘要的信封，再用信封里的 runId 调 workflow_approve。` }
      const { def, compile } = pending
      const approvedBy = sessionIdOf(exec?.agent?.session) ?? 'unknown'
      const name = String(def.name ?? '')
      if (decision === 'reject') {
        appendEvidence(path.join('registry', 'approvals.jsonl'), { at: new Date().toISOString(), judgeRunId: runId, name, decision: 'reject', approvedBy })
        return { ok: true, registered: false, name, compile }
      }
      if (!compile || compile.ok !== true) {
        return { ok: false, registered: false, name, compile: compile ?? { ok: false, errors: [] }, error: `编译闸未过，不能登记：${(compile?.errors ?? []).map((e) => e.code).join('、') || '未知'}（按 errors[].fix 改定义后再判断）` }
      }
      if (!name) return { ok: false, registered: false, error: '派生定义缺 name，不能登记。' }
      if (baseTemplates[name]) return { ok: false, registered: false, name, error: `name 与已登记模板「${name}」重名：改 def.name（如 ${name}-2）再重新判断/批准。` }
      const priorDerived = derivedRegistry[name] ?? null
      if (priorDerived && priorDerived.lineage?.parentRunId !== runId) {
        return { ok: false, registered: false, name, error: `name「${name}」已被另一条 lineage（${priorDerived.lineage?.parentRunId ?? '?'}）占用：改 def.name，或从同一 judge run 修订（revision+1）。` }
      }
      const revision = priorDerived ? Number(priorDerived.lineage?.revision ?? 1) + 1 : 1
      const lineage = {
        parentRunId: runId,
        judgeTemplate: def.provenance?.judgeTemplate ?? JUDGE_TEMPLATE_NAME,
        depth: Number.isInteger(def.provenance?.depth) ? def.provenance.depth : 1,
        derivedAt: def.provenance?.derivedAt ?? new Date().toISOString(),
        approvedBy,
        revision,
      }
      const priorStats = priorDerived?.stats && typeof priorDerived.stats === 'object'
        ? { ...priorDerived.stats }
        : { runs: 0, okRuns: 0, lastRunAt: null }
      const record = { def, lineage, stats: priorStats }
      const recordFile = path.join(stateDir, DERIVED_REGISTRY_REL, `${name}.json`)
      try {
        fs.mkdirSync(path.dirname(recordFile), { recursive: true })
        fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + '\n', 'utf8')
      } catch (e) { return { ok: false, registered: false, name, error: `写登记失败（${e?.message ?? e}）：检查 stateDir=${stateDir} 是否可写。` } }
      derivedRegistry[name] = record
      templates[name] = def
      // 同一 judge run 的修订（revision+1）可达：批准后保留 pendingDerives，同 runId 再次批准 → 同一 lineage revision 递增落库
      appendEvidence(path.join('registry', 'approvals.jsonl'), { at: new Date().toISOString(), judgeRunId: runId, name, decision: 'approve', approvedBy, revision })
      let envelope
      if (runAfter) {
        envelope = await runLogged({ template: name, args, budget, exec })
        record.stats.runs = (record.stats.runs ?? 0) + 1
        if (envelope?.ok) record.stats.okRuns = (record.stats.okRuns ?? 0) + 1
        record.stats.lastRunAt = new Date().toISOString()
        try { fs.writeFileSync(recordFile, JSON.stringify(record, null, 2) + '\n', 'utf8') } catch { /* 统计写失败不阻塞工具 */ }
      }
      return { ok: true, registered: true, name, lineage, compile, ...(envelope ? { envelope } : {}) }
    }
    // 程序路由（匹配得到就直接跑）：未显式给 template（或 template='auto'）且给了 task 时
    //   matchKeywords 命中已登记模板 → 直跑该模板；未命中 → 起 judge-and-derive（depth 当前+1）；depth≥3 → derive-depth-cap 回调度席
    // pointers 取值兼容顶层数组、换行字符串与 args.args.pointers 位置
    const pointersText = (args) => {
      const raw = (Array.isArray(args?.pointers) || typeof args?.pointers === 'string') && args.pointers.length ? args.pointers : args?.args?.pointers
      if (Array.isArray(raw)) {
        const items = raw.map((p) => (typeof p === 'string' ? p.trim() : JSON.stringify(p))).filter(Boolean)
        return items.length ? items.map((p) => `- ${p}`).join('\n') : '（无背景指针）'
      }
      return typeof raw === 'string' && raw.trim() ? raw : '（无背景指针）'
    }
    const routeRequest = ({ template, task, args = {}, depth } = {}) => {
      const tmpl = typeof template === 'string' ? template.trim() : ''
      const taskText = typeof task === 'string' && task.trim() ? task : (typeof args?.task === 'string' ? args.task : '')
      const wantsJudge = tmpl === JUDGE_TEMPLATE_NAME   // 显式点名 judge：program 命中就直跑，未命中才真起 judge
      const wantsAuto = tmpl === '' || tmpl === 'auto'  // 未点名模板：全靠程序路由
      // 显式点名模板：args 原样；顶层给了 task 而 args.task 未给时并入 args，两者都有以 args.task 为准
      //   judge 模板显式点名时 pointers 按同一规则规整（数组 / args.args 位置 → 换行列表）
      if (!wantsJudge && !wantsAuto) return { template: tmpl, args: { ...args, ...(taskText && !args?.task ? { task: taskText } : {}) }, depth }
      if (!taskText) return { template: tmpl, args: wantsJudge ? { ...args, pointers: pointersText(args) } : args, depth }
      const d = Number.isInteger(depth) ? depth : 0
      const routed = routeTaskForJudge({ task: taskText, templates, depth: d, args: { ...args, ...(taskText && !args?.task ? { task: taskText } : {}) } })
      if (routed.action === 'run') return { template: routed.template, args, depth: routed.depth + 1, route: routed }
      if (routed.action === 'derive') {
        return { template: routed.judgeTemplate, args: { ...args, task: taskText, pointers: pointersText(args) }, depth: routed.depth, route: routed }
      }
      return { error: `derive-depth-cap：${routed.reason}。${routed.fix ?? ''}`.trim(), code: routed.code ?? 'derive-depth-cap', route: routed }
    }
    const def = defineWorkflowRunTool({ run: runLogged, startAsync, templates, route: routeRequest })   // 描述里带模板清单（真模型靠它选模板）
    const defWait = defineWorkflowWaitTool({ wait: waitRun })
    const defStatus = defineWorkflowStatusTool({ status: statusRun })
    const defApprove = defineWorkflowApproveTool({ approve: approveDerive })
    try {
      // 步级可见性（宿主注册选项 when，与 xx migrate-tool 同法）：只有根会话（调度席）看得到 workflow_run/wait/status/approve；子席看不到
      const rootWhen = { when: (context) => { try { return !context?.agent?.session?.header?.parentSession } catch { return false } } }
      toolOff = toolsSvc.register(def, rootWhen) ?? null
      toolOffs.push(toolOff)
      toolOffs.push(toolsSvc.register(defWait, rootWhen) ?? null)
      toolOffs.push(toolsSvc.register(defStatus, rootWhen) ?? null)
      toolOffs.push(toolsSvc.register(defApprove, rootWhen) ?? null)
    } catch (e) { warnOnce('workflow-run-register', `workflow 工具注册失败：${e?.message ?? e}`) }
  } else warnOnce('workflow-run-unavailable', 'tools 或 subagents 服务缺席 → 未注册 workflow_run（记录面照常）')

  // ── 3) 服务面（观察/诊断；测试可直调） ──
  const service = {
    version: PLUGIN_VERSION,
    mode,
    flags,
    templates: () => (subagentsSvc && toolsSvc ? Object.keys(loadTemplates()) : []),
    derived: () => Object.keys(loadDerivedRegistry(stateDir)),
    gateLog,
    loadConfig: (repoRoot) => loadWorkflowConfig(repoRoot),
    snapshot: () => ({
      stateDir,
      flagDir,
      sessions: [...trackers.entries()].map(([sid, tracker]) => ({
        session: sid,
        repoRoot: tracker.repoRoot,
        file: tracker.file,
        readKeys: [...tracker.facts.readKeys],
        cmdRuns: tracker.facts.cmdRuns.map((r) => ({ command: r.command, exitCode: r.exitCode, isError: r.isError })),
      })),
    }),
  }
  try {
    ctx.provide?.('xx-style-workflows', service)
  } catch (e) {
    warnOnce('provide-error', `provide('xx-style-workflows') 失败：${e?.message ?? e}`)
  }

  return () => {
    try {
      sectionOff?.()
    } catch {
      /* ignore */
    }
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
    try {
      ctx.unprovide?.('xx-style-workflows')
    } catch {
      /* ignore */
    }
    for (const off of toolOffs) { try { off?.() } catch { /* ignore */ } }
  }
}

export { findRepoRoot, loadWorkflowConfig } from './config.mjs'
export {
  createFacts,
  applyEventToFacts,
  evaluateStep,
  evaluateAll,
  makeRecordRow,
  appendRecord,
  stateFileFor,
  repoKeyOf,
  exitCodeOfShellResult,
  sanitizeKey,
} from './record.mjs'
