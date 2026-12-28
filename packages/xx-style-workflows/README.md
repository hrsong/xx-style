# @howardsong/xx-style-workflows — 项目级工作流骨架（记录模式 + 模板 runner）

> XX_STYLE 插件族的可选工作流组件。包名 `@howardsong/xx-style-workflows`；宿主工具名 `workflow_run`；服务名 `xx-style-workflows`；急停标志 `xx-style-workflows.disabled`。
> 状态：beta。默认关闭。1.2.0 版随入口包附带、不自动装载（见「安装」）。

## 一句话

两件事，都默认关：

1. **检查点记录**：按仓库根 `.xx-workflow.json` 的步骤清单，由程序按会话事实（文件 `read` 过没有、命令退出码是不是 0）判「这一步完了没」。记录模式只写记录、**零拦截**，记「若强制会拦谁」。
2. **模板工作流**（`workflow_run`）：调用方只说一次「跑模板 X，参数 Y」，执行器（runner）把每一步直传给一个角色（按 `agentPreset` 选出的独立子代理，下文称「步骤角色」），回报按 schema 校验，负责写报告的步骤受写域程序闸约束，最后只回一个结果信封（下文简称「信封」）`{reportPath, summary3[3], verdict, exceptions[]}`。

## 安装

1.2.0 版以入口包 README 的安装说明为准。唯一安装命令：

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

`@howardsong/xx-style-workflows` 是随入口包附带的可选工作流组件，随入口包一起分发，不需要单独安装，也没有单独的发布包。入口包启动时按序装载的 10 个功能模块不含本组件；只安装入口包时，本组件保持关闭，不注册任何功能，不影响其余模块使用。本版没有经过验证的单独启用方法：启用步骤见后续版本说明，或下文「怎么确认在工作」列出的前提条件。

即便本组件已作为独立的一层被加载，装上也不等于启用：对某个仓库要在该仓库根放 `.xx-workflow.json` 才起作用；`runner` 缺省 `false`，要用 `workflow_run` 还需在层的 `config` 里设 `runner: true`（见下节）。急停、卸载与整套安装细节见入口包 `@howardsong/xx-style-facade` 的 README。

## 启用（默认关）

没有声明文件 = 对任何会话零行为。在目标仓库**根目录**（最近含 `.git` 的目录）放 `.xx-workflow.json`：

```json
{
  "enabled": true,
  "workflow": [
    { "id": "read-readme", "title": "先读 README", "doneWhen": { "read": "README.md" } },
    { "id": "run-tests", "title": "测试退出码 0", "doneWhen": { "cmd": "node --test" } }
  ]
}
```

- `enabled` 必须 `true`；`workflow` 每条：`id`（必填、去重）、`title`（可选）、`doneWhen` 恰有 `read` 或 `cmd` 之一。
- `read`：相对仓库根路径；判据 = 本会话对该文件的非错 `read` 工具结果（shell 读不算）。`cmd`：命令子串；判据 = 一次 shell 结果含该子串、非 `isError`、退出码 0（`[exit code: N]`/超时/被杀/沙箱拒绝都不算）。
- 坏 JSON / `enabled` 非 true / 无有效步骤 = 关（告警，不炸宿主）。

插件 config（bundle yml 的 `config:`）：

| 键 | 缺省 | 含义 |
|---|---|---|
| `mode` | `record` | `record` 只记录；`enforce` 时写域程序闸对「由某次 `workflow_run` 派出的步骤角色」生效 |
| `runner` | `false` | 开了才注册 `workflow_run`（需 `tools` 与 `subagents` 两个宿主服务在场） |
| `provider` | `spawn` | 步骤角色的派发方式提供者 |
| `stateDir` | `<包根>/state` | 记录与信封的保存目录（不往被启用仓库写） |
| `flagDir` | `DSH_HOME` 或 `~/.dsh` | 急停标志所在目录 |
| `autoChain` | `true` | `false` = 关闭链收尾自动衔接（对应 `--no-auto-chain`）；模板级 `autoChain.enabled:false` 同效 |

## 急停

标志文件 `xx-style-workflows.disabled`（本组件）与 `xx-style.disabled`（xx-style 总急停）任一存在即停：启动时已在 = 不注册任何功能；运行中写入 = 每个回调第一行检查、立即停；删除后下一次回调恢复。读不到标志目录时按停用处理。

## 模板与信封

模板在 `templates/<name>.json`：`{ name, description, whenToUse, args, steps }`；每步 `{ id, seat, schema, prompt }`，可带 `fanout`（对上一步数组字段逐项并行）、`write`（写文件的步骤，写域 = 渲染后的路径）、`workflow`（嵌套子模板，深度受 `maxDepth`）。工具描述里自动列出全部模板与适用场景。

**角色缺席不整链死**：派发前先向宿主名册解析 `seat`；解析不到（或派发时宿主回「Unknown agent preset」，不重试）时按序降级——①步里声明了 `fallback`（另一个角色名）就改派它；②负责写报告的步骤没有 `fallback` 时由**程序内建汇总**把各步已校验产出按四节（结论／证据表／方案与取舍／未决）拼成 Markdown 写到 `{reportPath}`；③其余情况记 `step-failed`。每次降级都进信封 `exceptions[]`（`seat-missing` / `seat-fallback` / `collate-by-program`，带哪步、原角色、原因），信封 `degraded: true`；`ok` 仍按「异常表为空」口径，所以降级链 `ok=false` 但报告已出、`reportPath` 非空。

**衔接句 → 衔接模板（程序兑现）**：模板声明 `"handoff": "<角色名>"`（三个内置模板都是 `xx/implementer`）且本链有报告时，信封带 `handoff`。只声明 `handoff`：「要改代码的单元派 `<角色>`，任务说明里带 reportPath=<可直接打开的路径>」。再声明 `"handoffTemplate"`（`research-review` 是 `implement-from-report`）时信封另带 `handoffTemplate` 与 `handoffArgs:{task, reportPath:<绝对实值>}`，`handoff` 改成「拿到报告后直接 `workflow_run(template=handoffTemplate, args=handoffArgs)`，不要自己拼任务说明、不要二次确认」——调用方原样发第二次 `workflow_run` 即进实现链，不必自己给负责实现的角色拼任务说明。

**`handoffArgs.task` 由程序从报告生成（不复制调查原句）**：调查的 task 常带「no code changes / investigation only / 不带代码改动」一类约束，原样塞给实现链会把负责实现的角色也带偏。信封出口读报告正文生成实现口径：优先「按报告首选方案实现：<③ 方案与取舍 节首选一句>；验收看：<① 结论 节首条实质结论>」（`handoffTaskSource:"report-scheme"`）；报告缺方案节（或方案节只有「没有方案」占位）→「按报告结论实现：<结论首条实质结论>」且 `exceptions` 加 `handoff-task-derived:missing-scheme`（`"report-conclusion"`）；报告正文也取不到 → 才退回调查 task，且仍过负向过滤（`"task-verbatim"`）。**节定位**：标题编号认中文序号「三、」、阿拉伯「3.」「3、」、圈码「③」、带括号「(3)」「（三）」，标点全角半角都认，编号后空白可有可无；节体到下一个同级或更高级标题为止，节内的 `###` 子标题算本节。**取句**：跳过标题行、表格行、引用块、代码围栏、「（无）」类占位，以及报告开头的元信息行（「- 性质：」「- 输入：」「> 范围：」）与程序会识别为套话的固定句式（如以「本席只新建本报告文件」「本报告只归拢这些材料」起头的句子）；节内有 `###` 子标题时取第一个子标题下的第一条，并把子标题文本作前缀（「3.1 divide 的修复选项：方案 A…」）。**负向过滤**：按句/子句切分，任何一句命中调查约束（中英文词表 `INVESTIGATION_CONSTRAINT_RE`）即剔除该句；过滤后仍命中 → `exceptions` 加 `handoff-task-derived:constraint-leak`。

**autoChain：链收尾程序直接起下一链**：模板声明 `"autoChain": { "template": "<下一模板>", "argsFrom": { "参数": "来源" }, "when": "<信封字段>==<字面量>" }`（`research-review` 声明 `implement-from-report` / `{task:"handoffTask", reportPath:"handoffReportPath"}` / `verdict==PASS`）。异步 run 结束、信封产出后，条件满足且未被关 → 程序直接起下一链（同 depth、剩余预算 `maxAgents` 扣减），run 记录 `parentRunId`、父信封 `chainedTo:<子 runId>`，子链终态回填父信封 `chainedState / chainedVerdict / chainedExceptions / chainedChangedFiles`，并回填一次已写入的 `envelopes/<会话>.jsonl` 父行（**子链失败不回退父链**，异常透传；子链 `verdict=FAIL` 时父信封 `chainedExceptions` 首条固定是 `{step:'autoChain', kind:'chained-verdict-FAIL'}`）。已衔接时父信封 `handoff`、`workflow_wait` 结果首行与宿主 run-end 通知写「已自动衔接 <子 runId>（implement-from-report），不需要再手动发衔接链」。条件不满足或被关 → 父信封 `autoChainSkipped` 写明原因（见下），通知写「未自动衔接」，此时才按 `handoff` 手动发。

**autoChain 意图闸（调查任务不自动起实现链）**：`when` 之外再查原始 task——命中调查约束词（`INVESTIGATION_CONSTRAINT_RE`，含 no code changes / investigation / design memo / memo only / 只调查 / 不实现 / 不改代码 / 仅设计 / 备忘）即不起实现链，父信封 `autoChainSkipped:"intent: investigation-only task"`，通知写「未自动衔接：任务是调查类（题面写了不实现/仅备忘）——要实现请显式 workflow_run(template='implement-from-report')」。越过方式：`workflow_run` 的 args 显式带 `implement:true`；或模板级声明 `"autoChain": {"requireImplementIntent": false}`（缺省 `true`，`false` = 不查意图、条件满足就衔接）。关闭：插件 config `autoChain:false`（对应 `--no-auto-chain`）或模板级 `autoChain.enabled:false`。同步形态（不带 `async`）不起 autoChain。

**意图闸阶段判据 + 用户确认解锁**：意图分类同时看 `args.task`（模型改写）与会话首条真实用户消息 `originalTaskText`（`user/message` 且 `source.kind==='user'`，`onSessionEvent` 记下，run 起跑时快照）——模型把带 `yet` 的题面改写成不含阶段词的调查句（改写后丢失阶段词）时，只要任一文本命中调查约束 `INVESTIGATION_CONSTRAINT_RE` 且任一含**阶段性**标记（`STAGED_CONSTRAINT_RE`：`yet` / `for now` / `at this stage` / `phase 1` / `阶段` / `先不` / `暂不` / `先别` / `拍板前` …）→ 算阶段性题；模板声明 `"autoChain": {"unlockOn": "approval"}`（`research-review` 已声明）时先记 `autoChainSkipped:"intent: staged investigation-only task"`、`intentGate:"staged-waiting-approval"`、通知写「等用户确认，确认后程序自动起链；不要自己手动发 implement-from-report」。永久调查约束（两处文本都没有阶段性标记，如 `investigation and design memo only with no code changes`）→ 即使有确认也仍拦：`autoChainSkipped:"intent: investigation-only task"`、`intentGate:"blocked-investigation"`。模板没声明 `unlockOn` 时阶段性标记不生效（照旧当调查类）。

**确认判定**：`isApprovalMessage` 只认明确选型或下达执行的确认（`APPROVAL_RE`：`go with` / `use … instead` / `just <执行动词>` / `do A` / `let's go with` / `let's do` / `do it` / `就用` / `按…做` / `选…` / `拍板`；`do A` 等选项标签大小写敏感以免普通问句误判）；**否掉某方案不算确认**——`not do` / `don't` / `不要 B` 等否定式已从词表剔除，英文否定子句（`not/never/don't + 选型动词`）与中文祈使约束「不要/别+改/动/写/做/碰/实现/选/用/按」先剔除再判；带明确选型或执行令的句子算（如先否定某方案、随后给出明确选型词或执行令的复合句）；只否定某方案、未给出选型或执行令的句子不算。**命令式否定开头**（`Do not` / `Don't` / `Never`）且整句没有明确选型/执行令不算；**题面原文回显**（与 `args.task` 或 `originalTaskText` 前 200 字前缀相同且 ≥12 字）不算。本 run 期间（`startedMs` 之后）或 run 结束后、该会话出现确认消息 → 程序自动起衔接链：子链 `run-created` 带 `parentRunId`、父信封 `intentGate:"unlocked-by-approval"` + `intentGateApproval:{at,text}`、`autoChainSkipped` 删去、`handoff` 换「已自动衔接 <子 runId>」、`runs.jsonl` 记 `autoChain-linked`、`envelopes/<会话>.jsonl` 父行回填；run 结束后才确认的另补发一条「已自动衔接」作业通知（`jobs.start`）。

**FAIL 信封必带 `reasons`**：`verdict==='FAIL'` 时信封带 `reasons:[{step, claimId, note, verdict?}]`（`step` 为 `review` / `verify`；取该步 `VERDICT.reasons` 原条；裁决步没给理由或没产出 → 一条说明；质控未过 → 取 QC 末轮 `reason`；起跑即错 → `step:"run"`）。run-end 通知 `result` 加 `failNote:"FAIL：<首条 note>"` 与 `reasons`，作业 `detail` 同文。PASS 不带 `reasons`。父信封 `chainedExceptions[0]`（`chained-verdict-FAIL`）带子链 `reasons`。

**链内回修闭环**：模板级 `"retry": {"max": 1, "on": "verify", "backTo": "implement"}`（`implement-from-report` 已声明）：`on` 步判 `FAIL` 且还能回 → 清掉 `backTo..on` 的产出，从 `backTo` 重跑，`backTo` 步任务说明末尾追加「【上一轮验收未通过 · 第 N 次回修】…理由 JSON」；仍 FAIL 且到 `max` 才 settle FAIL。信封 `retries:[{step, backTo, attempt, reasons}]`、`steps[].round`。关闭：插件 config `retry:false`（本包无命令行解析器；`--no-retry` 与既有的 `--no-auto-chain` 同形，需由启动配置落成 config 键才生效；包内另可 `runTemplate({noRetry:true})`）。

**实现链 `implement-from-report`**（args 必填 `task`、`reportPath`，别名 `reportFile`；`paths` 可省＝负责实现的角色可改路径集合，缺省 `src/`）：`implement`（`xx/implementer`，写域＝可改路径集合，可为目录；任务说明里「背景指针：」一行由程序填报告**绝对路径**）→ `verify`（`xx/tester`，只跑不改；背景指针＝报告＋改动文件清单）→ `settle`（程序内建，不派角色：信封给 `ok / changedFiles[] / verdict / exceptions[] / summary3`）。**plan 阶段校验**：模板 `requireExisting` 点名的文件参数（这里是 `reportPath`）不存在 → 一个角色都不派就拒绝，错误里带一步可达出路（先跑 `research-review`，再用信封的 `handoffTemplate / handoffArgs`）。模板 `whenToUse` 明写「用户已对方案确认即视为许可，不再问要不要开始；只有任何假设下工作会变废时才问」。路由：`实现/改码/implement/fix` 命中它但这次没给 `reportPath` → 当没命中，顺延到下一命中或判断链（必填不齐的模板不会被程序选中）。

**收尾一行**：每份任务说明末尾由程序统一追加一句「正文只写一行：步骤名加冒号加一句结论」。结构化结果照旧走 `structured_output`；正文那一行是宿主「子代理跑完」通知的正文，调用方从通知就能看出结果，不必再查状态。

工具 `workflow_run` 的 `budget` 参数（都可省）：`maxAgents`（可派出的角色总数上限，缺省 64）/ `maxDepth`（嵌套层数，缺省 3）/ `maxParallel`（并行派发上限，缺省 8）/ `durationMs`（单步角色的时长预算，毫秒：派发超时最多重试一次，之后中止并记一条异常回给上层；只读步骤照跑，写文件的步骤失败则其下游步骤跳过；重试会使实际耗时到约 2 倍；步级 `step.durationMs` 优先）/ `rateTokensPerSecond`（基速 token/秒/槽，token 预算 = `durationMs ÷ 1000 × 并发度 × rateTokensPerSecond`）。

信封（`schemas/ENVELOPE.json`）：`template, ok, reportPath, summary3, verdict(PASS|FAIL), unresolved, exceptions, steps[], edges{viaDispatcher, direct, total, nested}, depth, agentsUsed, resource`。`edges.viaDispatcher` = 经调用方所在会话转发的边数（入口/出口固定 2），`direct` = 执行器直传边数。信封另有 `stateDir`（绝对路径；`reportPath` 为相对写法时用它拼）、`degraded`（本链有降级）、`handoff`（衔接句，无报告时 null）、`warnings`。

内置模板：`security-scan`（只读安全审阅出报告）、`research-review`（研究+评审）、`quick-audit`（嵌套 research-review）、`implement-from-report`（按报告实现 → 验收 → 程序收口）。

模板可选字段：步骤 `edit:[路径]`（改码步：写域＝可改路径集合，目录项按前缀放行，文件已存在不算撞）、步骤 `builtin:"settle"`（程序内建收口，不派角色）、模板级 `handoffTemplate` / `requireExisting` / `argAliases`（见上「衔接句」「实现链」）。

内置模板各步的 `seat` 只是缺省占位（只读步 `xx/scout`、评审步 `xx/reviewer`、写报告步 `xx/techwriter`），都是本套插件自带的角色。角色由用户自选：复制模板、把 `seat` 换成名册里任一同类角色即可；`seat` 不在名册时编译闸（`seat-not-in-roster`）会列出可用角色。

## 记录行

`<stateDir>/<repo>/<session>.jsonl`，每行一个步骤在某检查点的一次判定：`{ ts, mode, checkpoint(pre-tool|turn-stopping), repo, session, step, title, criterion, satisfied, fact, [tool|target|turn], wouldBlock }`。`wouldBlock` = 满足时 `null`，否则 `{hook, target, reason}`。信封另写入 `<stateDir>/envelopes/<session>.jsonl`，写域裁决记录写入 `<stateDir>/gate-log.jsonl`。

## 注入段

`systemPrompt.section` 段名 `xx-style-workflows/state`，order `-992`（排在 xx-style 各段之后）；只有启用仓库的主会话（根会话）看得到，固定一行「本仓库已启用 xx-style-workflows（记录模式）：步骤 N 条，当前会话已完成 M 条…」。

## 已知边界

1. 记录模式零拦截；强制只体现在写域程序闸上（`enforce` + 由 `workflow_run` 派出的子代理步骤 + 写域开启，三个条件同时成立）。
2. 只支持 `read` / `cmd` 两种判据。
3. 子代理会话不注入、不记录（第一版单会话范围）。
4. 事实不跨进程恢复。
5. `workflow_run` 只许根会话调用（子代理会话看不到该工具）。

## 文件

```
xx-style-workflows\
  package.json                      @howardsong/xx-style-workflows 1.2.0
  xx-style-workflows.bundle.yml     入场层（插入本包一行）
  LICENSE / NOTICE / README.md
  src\index.mjs                     入口：段 + 事件记录 + 写域闸 + workflow_run 注册 + 服务 xx-style-workflows
  src\config.mjs                    仓库根查找 + .xx-workflow.json 解析
  src\record.mjs                    事实集、判据求值、记录行
  src\runner.mjs                    模板 runner（纯函数）
  src\gate.mjs                      写域程序闸（纯函数）
  schemas\*.json                    回报 schema（INVENTORY/FINDINGS/COLLATE/VERDICT/ENVELOPE）
  templates\*.json                  工作流模板
```

本包发布的 npm 包只含 `src/`、`schemas/`、`templates/`、`README.md`、`LICENSE`、`NOTICE` 与 `xx-style-workflows.bundle.yml`。记录目录 `state` 是运行期按配置项 `stateDir`（缺省 `<包根>/state`）生成的位置，不随包分发；单元测试与开发辅助脚本不在发布包内。

## 怎么确认在工作

以下检查的前提是本组件已作为独立的一层被 DSH 加载并被启用。1.2.0 版只安装入口包时，本组件保持关闭：下面的状态行、记录与工具都不会出现，这属于预期，不是故障。

1. **确认急停标志不在。** 本组件启动时先看两个标志文件：`xx-style-workflows.disabled`（本组件）和 `xx-style.disabled`（xx-style 总急停），位置是 `flagDir`（默认 `$DSH_HOME`；未设置时为 `~/.dsh`）。任一存在时，本组件不注册任何功能（不注入、不监听、不记录）；删除标志后需要重载插件或重启 DSH 才恢复。
2. **在仓库根放 `.xx-workflow.json`。** 文件里的 `enabled` 必须为 `true`，`workflow` 至少有一条有效步骤（写法见上节「启用」）。文件要放在工作区所在仓库的根目录（沿目录向上找到的最近一个含 `.git` 的目录）；坏 JSON、`enabled` 不为 `true` 或没有有效步骤都按关闭处理。本组件的注入与记录只对主会话生效，子代理会话不注入、不记录。
3. **看系统提示里的状态行。** 在该仓库里开一个主会话（根会话）。模型收到的系统提示中应出现一行：「本仓库已启用 xx-style-workflows（记录模式）：步骤 N 条，当前会话已完成 M 条；零拦截，只记录『若强制拦截会拦谁』。」其中 N 是你清单里的步骤数，M 会随会话进展变化。没有这一行，说明还没启用，请依次核对第 1、2 步。
4. **看记录文件。** 在该会话里读一个清单中 `read` 判据点名的文件，或运行一条 `cmd` 判据点名的命令。随后到 `<stateDir>/<repo>/<session>.jsonl` 应能看到新增的 JSON 记录行，字段包含 `step`、`satisfied`、`criterion` 等。默认 `stateDir` 是本包目录下的 `state/`，可用层的 `config.stateDir` 改到别处；本组件不会往被启用的仓库里写记录。
5. **用模板工作流（可选）。** `runner` 默认 `false`，此时不注册 `workflow_run`。要在层的 `config` 里设 `runner: true`，并确认宿主提供 `tools` 与 `subagents` 两个服务；重载插件或重启 DSH 后，根会话的工具列表里应能看到 `workflow_run`、`workflow_wait`、`workflow_status`、`workflow_approve`。子代理会话看不到这些工具。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
