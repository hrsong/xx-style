# @howardsong/xx-style

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 把「怎么做事」和「做到哪了」每轮带进系统提示：做事风格、项目记忆、主线与目标链、问题清单，再加上子代理派单时的同一套规矩。

## 它能帮你做什么

它把「怎么做事」和「做到哪了」常驻进系统提示，让助手在新会话里也按你的规矩办事。装上后，它每轮会往系统提示里带上这些内容：

- **做事风格**（人格层七条倾向：三思而后行、不知道就说不知道、一个结论一个出处、计划是契约、做完才算做、会变废才问、说人话）；
- **项目记忆**（工作区里的 `AGENTS.md` 或 `xx-init-memory.md`；兼容规则文件默认不聚合，见配置项 `includeCompatSources`）；
- **主线**（`MAINLINE.md`：你要做什么）、**愿望**（`WISHLIST.md`）、**问题清单**（`reports/ISSUES.md`）、**目标树**（`reports/GOAL_TREE.md`）；
- **子代理派单规矩**（绝对路径、不写报告文件、不再转派、被拒必须回传）；
- **闭环提醒**（一轮结束时没有写下证据文件或记录，就在下一轮提示里提醒）。

文件不存在时，对应段落不是静默消失，而是显式写「缺失：预期路径是 …」——让你一眼看到该补什么。

## 装完之后

系统提示里会出现下面这些段（段名与次序固定；数值越小越靠前）：

| 段名 | order | 作用 |
|---|---|---|
| `xx-style/constraint` | -998 | 做事风格七条（冻结文本） |
| `xx-style/killswitch-notice` | -997.5 | 仅在急停服务未登记时出现，告知急停通道 |
| `xx-style/project-memory` | -997 | 自身记忆文件聚合（≤200 行）；兼容规则文件聚合默认关，见 `includeCompatSources` |
| `xx-style/mainline` | -996 | 主线全文 |
| `xx-style/wishlist` | -995.5 | 项目愿望列表 |
| `xx-style/issues` | -995 | 问题清单（由维护者维护，插件只读） |
| `xx-style/goals` | -994 | 目标树（只注入 L3 本周目标 + L4 当下动作） |
| `xx-style/closure-notice` | -996.2 | 本轮没留下证据、或留了但还没得到确认时的一次性提醒 |
| `xx-style/askback` | -996.4 | 子代理遇拒绝时须回传原因（按会话注册） |
| `xx-style/subagent-notes` | 60 | 子代理的 Notes、验收子席专用纪律段（`VERIFIER_DISCIPLINE`，仅验收信号在场时追加）与环境信息块 |

这些 order 数值固定，段落相对次序不变；段名前缀为 `xx-style/`。

## 安装

唯一安装命令：

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

入口包内含全部 11 个子包，不需要逐个安装；本包随入口包一起装上，无需单独安装。把 `web` 换成你的 profile 名称，装完重启 DSH（`dsh --profile web`）生效。急停、卸载与整套安装细节见入口包 `@howardsong/xx-style-facade` 的 README。

## 配置

直接可用，不需要配置。可调项：

| 项 | 默认 | 作用 |
|---|---|---|
| `stateDir` | `$DSH_HOME` 或 `~/.dsh` | 本包状态目录（标志文件、运行记录都写在这里） |
| `flagFile` | `<stateDir>/xx-style.disabled` | 急停标志文件；存在即所有段不注册/返空串 |
| `styleOrder` / `memoryOrder` / `mainlineOrder` | -998 / -997 / -996 | 三段基准次序；其余段由 `mainlineOrder` 派生 +0.5/+1/+2 |
| `memoryRoot` | 会话工作区 | 项目记忆根（显式给出即优先） |
| `mainlinePath` / `issuesPath` / `goalsPath` / `wishlistPath` | 工作区下各自缺省路径 | 显式覆盖 |
| `includeCompatSources` | `false` | 项目记忆段是否额外聚合兼容规则文件。默认**不**聚合，也不直接读兼容配置根目录：记忆由同套插件的记忆模块（`@howardsong/xx-style-memory`）注入，用户授权迁移后才从软件根与项目目录读取。显式设为 `true` 才聚合（聚合时会读兼容配置档的用户级根目录；该根被环境变量覆盖时读覆盖后的位置）。 |
| `ledgerPath` | 不写 | 急停服务的故障记录文件路径；不设就不写，不会写到别处 |
| `reqReplyBuffer` | `true` | 客户经理角色回复只写台账事实的过程指标缓冲：回合收尾时按文本命中过程材料（改了哪些文件、测试数、覆盖率、token/耗时等），就以 steer 方式退回要求重写（同一回合至多 1 次）。生效判定双键：会话 preset 为 `xx/reqmanager`，或该会话首条工单带「客户经理」角色信号（默认主会话无 preset 头时的兜底形态）；显式设为 `false` 才关闭；命中记录写入 `<stateDir>/xx-style/evidence/reqmanager-reply-filter.jsonl` |
| `reqToolGate` | `true` | 客户经理/产品经理工具调用的强制检查（双键生效：preset 命中或首条工单角色信号）。客户经理席：每批新输入写 `REQ.jsonl` 至多放行 1 次（净化写闸），路由给产品经理的调用豁免工单模板。产品经理席（`xx/product-manager` 及兼容别名 `xx/dispatcher`）：派工必带一行 `acceptance: required` 或 `acceptance: waived(<static-self-review\|target-files-le-2\|no-runnable-entry>)`（验收派/不派按题面可观测信号定，不由模型自估），并按工单类型校验必带句，缺失就拒绝并给出完整补充内容。显式设为 `false` 才关闭；记录写入 `<stateDir>/xx-style/evidence/reqmanager-gate.jsonl` |

记忆文件的生成标记是 `<!-- dsh-xx-init:project-memory v1 -->`，回落文件名是 `xx-init-memory.md`。

### 急停怎么用

两条通道，任一命中即停：

1. 族急停服务（`hooksKillswitch`）：服务未登记时照常运行（首次告警一行）；服务故障时按停用处理；命中本包即停。
2. 标志文件：`<stateDir>/xx-style.disabled` 存在即停，删掉即恢复。

急停是**每轮判定**的：不重启、不重载插件，下一轮系统提示就不再注入本包各段（已注册的段返回空串，宿主不注入空段）。`askback`/`subagent-notes` 是事件驱动件，急停后在重载插件前仍可能对新建会话生效——见「边界」。

## 怎么确认它在工作

打开 DSH 页面，F12 控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style');
```

`state` 为 `active` 说明本包装上了。行为检查：在工作区放一个 `MAINLINE.md` 写一句独特的话（例如「本项目发布代号是远山三号」），重启宿主新开会话，问模型「我的主线是什么」——新开会话是为了避开旧对话内容干扰判断。

## 边界

- 本包只做做事风格、主线/愿望/问题清单/目标树与收尾提醒；配置兼容（settings、hooks、权限、子代理预设、命令、输出样式、MCP 等）由同套插件的其余模块提供。
- 注入位是系统提示里的段，不是首条用户消息；靠位置精确比对模型行为的场景会有差异。
- 记忆段按行截断在 200 行（尾附截断标记），不按语义分割。
- 记忆段与兼容规则文件聚合只在**段落装配时**读文件；文件内容变更下一轮即生效，但不会主动推送通知。
- `askback`/`subagent-notes`/`telemetry` 挂在宿主事件上：急停（标志文件或服务命中）对本包「段」是下一轮生效，对已建立的事件监听器要重载插件才彻底撤掉；新建会话不受影响（`askback` 的约束段仍会注册）。
- `closure-notice`（收尾提醒）的判断看结构，不看语义：本轮有写文件、改文件的工具调用，且参数路径命中 `reports/`、`revisions.jsonl` 或 `.md` 文件，就算「有证据」；本轮里出现对方确认的信号（向你提问并收到回答、子代理回报、你发来了非首条消息、`wait_agent` 等到了新输入），就算「已确认」。**有证据且已确认才不提醒**：有证据没确认时提醒「只许写我做到 X 你还差 Y」；没有证据时提醒该写证据的位置；以等待你裁决的口吻收尾且没有确认时，换用专门的提醒文案。不做语义判断。
- 本包不写任何工作区文件（MAINLINE/ISSUES/GOAL_TREE/WISHLIST 全只读；缺省不创建）。
- **可选的跨仓库用语提醒**：由插件配置项 `crossRepoNarrative` 控制（取值为正则、正则字符串或字符串数组；不配置则这条提醒关闭），本包不预置任何词条。启用后，如果你在产品仓库里写出命中词表的用语，下一轮开头会提醒一句，只提醒不拦截。

## 许可与来源

MIT + 非商用限制（MIT-NC），见同目录 [LICENSE](./LICENSE)；来源与第三方文本披露见 [NOTICE](./NOTICE)。
