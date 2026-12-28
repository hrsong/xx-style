# @howardsong/xx-style-facade

简体中文 | [English](./README.en.md)

xx-style 插件族的总入口：一条命令，把面向 DeepSeek Harness（DSH）的整套配置兼容与助手增强能力装好，并配一个随时可用的总开关。

## 它能帮你做什么

| 你想做的 | 它怎么帮你 |
|---|---|
| 沿用项目里已有的配置 | 选择 `.claude` 或 `.zcode` 配置档（本套可选的配置目录方案，共三档，见下文「第一个配置动作」）后，项目里的权限规则、hooks（在工具调用等事件前后自动运行的脚本）、项目记忆、斜杠命令与技能、输出样式、子代理定义和 MCP 服务器（Model Context Protocol 工具服务器）就能在 DSH 里继续使用。 |
| 省去逐包安装和排序 | 入口包内含全部 11 个子包。启动时它会检查模块依赖，按固定顺序把其中 10 个功能模块装载起来；不用自己逐个安装，也不用排列先后。 |
| 随时知道整套是否就位 | 只读状态端点（只读的 HTTP 接口）`POST /api/xx-style/status` 用一份结果回答：整套是否在运行、每个模块处于什么状态、有哪些告警。设置页的「XX_STYLE 配置档」一节用来查看当前配置档并随时切换。 |
| 出状况时一键停下 | 急停：在 DSH 的状态目录（未设置 `DSH_HOME` 时是 `~/.dsh`）创建一个名为 `xx-style.disabled` 的空文件，整套插件即刻停止起作用；删除该文件即恢复。不用改代码，也不用卸载。 |
| 把一件复杂需求从提出带到验收，分工清楚 | 自带「客户经理 → 产品经理 → 产品部门」三层角色：客户经理把你的原话整理成可核对的需求条目并转给产品经理；产品经理只做规划——拆解、排期、写工单、派给实现/测试/评审等执行角色、安排独立验收。每张工单都必须写明「要不要独立验收」，缺了会被工具拒绝。 |
| 在 Windows 上用默认权限档也能跑 WSL、npm 脚本和 HTTPS 请求 | 可选的「默认档自动许可」（默认关闭）：对白名单内的升级请求替你点「允许」，不用每条命令都弹审批卡。 |
| 任务没做完时，会话不会提前收工 | 两级「不提前宣布完成」：本轮用过待办清单而清单还有未完成项时，会在同一回合被拉回继续做；设了目标的会话里，清单全标完成只算「自报完成、待独立验证」，要有独立验收才算闭环。 |
| 大输出不拖慢对话、不多花 token | 主会话执行护栏：命令或读取的输出预计很大时，先限定行数或先写入文件再定位，不把整目录、整文件直接灌进上下文。 |

随包附带的子包与各自职责：

| 子包 | 它替你做什么 |
|---|---|
| `@howardsong/xx-style-settings` | 读取所选配置档下的分层设置（用户、项目、本地、企业策略）、`.mcp.json` 与插件清单，整理成一份统一配置供其余模块使用。 |
| `@howardsong/xx-style-permissions` | 让你的 `allow` / `deny` / `ask` 权限规则在 DSH 生效：命中 `deny` 的工具调用被拒绝，`plan` 模式下只读；需要你确认的调用仍交给 DSH 的原生审批卡。 |
| `@howardsong/xx-style-commands-skills` | 发现自定义命令与技能，注册为 DSH 技能；在对话里直接输入 `/命令` 即可调用。 |
| `@howardsong/xx-style-hooks-compat` | 把配置里的 shell 命令型 hooks 接到 DSH 的事件上，让你的脚本在对应时机照常运行。 |
| `@howardsong/xx-style-memory` | 按层级汇总项目里的记忆文件（如 `CLAUDE.md`、`AGENTS.md`、`CLAUDE.local.md`）并带进上下文，支持 `@include`，同一文件不会被循环引入。 |
| `@howardsong/xx-style-output-styles` | 按设置里的 `outputStyle` 选用你定义的输出样式，并把它带进系统提示。 |
| `@howardsong/xx-style-agents` | 把 `agents/*.md` 里的子代理定义（子代理是主对话可以委派任务、独立运行的助手实例）编译成 DSH 的子代理预设（提示词 + 工具范围 + 模型），并自带 11 个预制角色和 1 个兼容别名（`xx/dispatcher`），如客户经理、产品经理、实现、排障、评审、测试、架构、安全审计、文档、发版检查与调研侦察。 |
| `@howardsong/xx-style-tools-extras` | 补齐 DSH 没有、但兼容配置的工作流常用的工具，例如 `NotebookEdit`、工作树工具、`SendUserMessage`、`Config` 与 `StructuredOutput`。 |
| `@howardsong/xx-style-mcp` | 读取配置中的 MCP 服务器，通过标准输入输出连接它们，并把服务器提供的工具注册到 DSH（仅支持本地 stdio 传输）。 |
| `@howardsong/xx-style` | 核心模块：把做事风格、主线、愿望、问题清单、目标树和收尾提醒带进对话，按主会话的角色（客户经理、产品经理、执行、验收）注入相应的纪律，在任务清单还有未完成项时把会话拉回继续做，并负责子代理协作的辅助记录。 |
| `@howardsong/xx-style-workflows` | 可选的工作流工具：按模板把调查、评审、实现、验收分派给不同角色的子代理，并汇成一个结果信封；也可以记录项目检查点。它随包附带，但不自动装载、默认关闭（1.2.0 版暂不支持单独启用；见它的 README）。 |

前 10 个子包由入口包按序装载；最后一个 `@howardsong/xx-style-workflows` 随包提供、默认关闭（1.2.0 版暂不支持单独启用）。

## 怎么用

### 安装

先准备：已安装 DSH，版本在下方「兼容性」范围内；Node.js 20 或更高；`pnpm` 在 `PATH` 中（`dsh plugin` 会把包操作交给 pnpm）。然后执行：

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

把 `web` 换成你要安装的 profile 名称（profile 是 DSH 按场景组合插件的一套配置，网页界面通常用 `web`，存放在 `$DSH_HOME/profiles/<名称>`）。一条命令即可，分发包里已经带齐 11 个子包，无需逐个安装。

请使用 `dsh plugin` 安装，不要直接把解压后的包放进 `node_modules`：只有通过 `dsh plugin` 安装，DSH 才会把它登记为插件层并在启动时加载；直接放进依赖目录不会激活插件。安装成功时不应出现 `declares no dsh.bundle` 警告；若出现，说明所用的包缺少插件层声明，请换用发布的安装包，并把这段安装输出一并反馈。

### 启动/重启

```powershell
dsh --profile web
```

启动成功时终端会打印一个带 token 的访问地址（默认端口 3080，以终端实际输出为准），用浏览器打开即可。若安装前 DSH 已在运行，请先退出再重新启动，新的插件层才会加载。

### 第一个配置动作

第一次打开 DSH 网页界面时，会出现「选择配置档」对话框。请选择一项并点「确认」：

| 选项 | 适合的情况 | 项目里对应的配置目录与记忆文件 |
|---|---|---|
| `.claude` | 项目里已有 Claude 风格的兼容配置 | `<项目>/.claude/`、`CLAUDE.md`（以及 `CLAUDE.local.md`） |
| `.zcode` | 项目里已有 `.zcode` 配置 | `<项目>/.zcode/`、`AGENTS.md` |
| `.agent_config` | 只使用 DSH 自己的目录，与其它工具分开 | `<项目>/.agent_config/`、`AGENTS.md` |

对话框会把探测到的配置档标为「推荐」并预选，但需要你点「确认」才生效。你的选择保存在 `$DSH_HOME/.agent_config/settings.json` 的 `compatDir` 键中（`$DSH_HOME` 未设置时是 `~/.dsh`），对话框底部也会显示这个文件的完整路径。

如果检测到你已有的兼容配置目录里有可以搬过来的内容，对话框还会出现「把 X 里现有的内容搬过来」复选框，**默认不勾选**。只有勾选后，才会把其中的记忆文件、`agents`、`commands`、`skills`、`output-styles` 复制到 `$DSH_HOME/.agent_config/`；这是复制而不是移动，来源文件保持原样。设置与状态文件不在搬运范围内，需要在新的配置档里重新设置。

之后你可以在设置页的「XX_STYLE 配置档」一节随时切换。切换后，记忆注入、输出样式和设置的读取从下一轮起按新档生效；子代理预设与命令表是在插件装载时建立的，需要重载插件或重启 DSH 后才会换档。

### 角色分工：客户经理与产品经理

插件给主会话和子代理预设了一套分工，让你一个人维护复杂项目时，每件事都有人接、有人做、有人验：

| 角色 | 它负责什么 | 对应的预设 |
|---|---|---|
| 客户经理 | 面向你：把你的原话整理成带「原话锚」和可核对判据的需求条目，写进项目里的 `REQ.jsonl`；判断该交给哪个方向，转给产品经理；最后只凭需求条目和独立验收的判决向你逐条回报「已达几条、未达几条」。它不拆任务、不写工单、不派执行角色。 | `xx/reqmanager` |
| 产品经理 | 接客户经理转来的需求条目，只做规划：拆解与解耦、方案与可写范围、排期、写工单、把工单派给下表的执行角色、安排独立验收。它不写代码、不测试、不直接向你提问。 | `xx/product-manager` |
| 产品部门（执行角色） | 按工单执行：研发 `xx/implementer`（实现）与 `xx/debugger`（排障，只查不修）；质量 `xx/tester`（独立验收）与 `xx/reviewer`（只读评审）；架构 `xx/architect`；安全审计 `xx/auditor`；发版检查 `xx/preflight`；文档 `xx/techwriter`；调研侦察 `xx/scout`。 | 各角色同名预设 |

怎么用：

- **直接对话即可。** 安装后默认的主会话按「客户经理入口」行事：你提出需求，它整理条目并转给产品经理规划，再把结果逐条回报给你。
- **想自己点名时，派子代理写预设名。** 派子代理（`subagent` 工具）时在 `agent_preset` 参数写 `xx/reqmanager` 或 `xx/product-manager`；通用通道没有该参数时，在提示词首行写「角色：客户经理」或「角色：产品经理」同样生效。
- **每张工单自带验收安排。** 产品经理派工时会写一行 `acceptance: required`（要独立验收）或 `acceptance: waived(<理由码>)`（豁免，理由码三选一：`static-self-review` 工单/任务写明静态自审、`target-files-le-2` 改动文件不超过 2 个、`no-runnable-entry` 没有可运行的入口）。缺这一行或理由码不对，派工会被拒绝，并附一句可直接照抄的补充内容。
- **验收人不是做事的人。** 标了 `required` 的工单由独立验收角色（通常是 `xx/tester`）判决，执行角色自己说「做完了」不算通过。

`xx/dispatcher` 是产品经理的兼容别名，现有用法仍可工作；新用法请写 `xx/product-manager`。评测类任务目前没有对应的内置预设，需要时在项目的 `agents/` 目录自行定义。

### 可选设置

默认值适合大多数情况。若要调整入口包本身的行为，可在 profile 的 `cordis.patch.yml` 里为 `xx-style-facade` 条目的 `config:` 设置：

| 配置键 | 默认 | 什么时候改 |
|---|---|---|
| `flagFile` | `<DSH_HOME>/xx-style.disabled`（未设置 `DSH_HOME` 时为 `~/.dsh/xx-style.disabled`） | 想把急停标志放到别处时，填文件的绝对路径。 |
| `forceOwnGate` | `false` | 宿主里另有急停服务，而你希望本套只响应自己的 `xx-style.disabled`、不受其它开关影响时设为 `true`。 |
| `mount` | `auto` | 装载方式：`auto` 自动判断是否由入口包装载各模块；`mount` 总是自行装载；`observe` 只观察和报告、不装载（模块由 profile 逐条装载时使用）。 |

### 默认档自动许可（可选，默认关闭）

**它帮你做什么。** DSH 的默认权限档「工作区内修改」在 Windows 上用受限令牌跑命令，WSL 命令、需要命名管道的包管理器脚本（如 `npm run …`）、使用系统证书库的 HTTPS 请求（`Invoke-WebRequest` / `curl.exe`）会直接失败，只能由模型申请升级、再由审批卡问你。开启自动许可后，对**白名单内**的升级请求，权限模块替你点「允许」——这一次调用不再弹卡。

**注意它给的是什么权限。** 被许可的那一次调用以完全权限（`danger-full-access`）执行，不是只放开某一项系统资源。因此它是可选项，默认关闭。

**怎么开。** 在设置文件的顶层加 `autoApprove` 键（设置文件即 `$DSH_HOME/.agent_config/settings.json`，或所选配置档对应的项目级 `<项目>/<档名>/settings.json`；保留文件里已有的其它键）：

```json
{ "autoApprove": true }
```

或按类别控制：`{ "autoApprove": { "enabled": true, "wsl": true, "pipe": true, "https": true } }`。三个类别分别是 `wsl`（WSL 命令）、`pipe`（包管理器脚本）、`https`（只读 HTTPS 请求）；把某一类设为 `false` 即只关这一类。也可写在权限模块 `xx-style-permissions` 的插件配置 `autoApprove` 里，设置文件优先。关闭：省略该键、写 `false` 或 `{ "enabled": false }`。急停标志文件在场时同样不自动许可。

**白名单放什么。** WSL 内层只含只读命令、或写目标全部落在会话工作区内；`npm` / `pnpm` / `yarn` 的 `run` / `test` / `start`，且脚本名在工作区 `package.json` 里定义；`Invoke-WebRequest` / `curl.exe` 的只读 GET/HEAD 极简形态。判不了的一律不放：只读档、写工作区外、删除/移动/改权限、未知命令、原生文件工具的升级请求、远程主机的请求，都照旧交 DSH 原生审批卡。判定「工作区」只认会话工作区。

**已知限制，开启前请知道：**

1. 白名单只核脚本名在 `package.json` 里定义、不审脚本内容，而模型可以改写 `package.json` 后再以 `npm run <脚本>` 被自动许可。不建议在不受信任的仓库里开启；若开启，建议至少关掉 `pipe` 类：`{ "autoApprove": { "enabled": true, "pipe": false } }`。
2. 工作区内指向外部的符号链接/目录联接（junction）会被跟随：经链接写到工作区外的文件不会被拦。
3. 只读 HTTPS 仍会发起真实网络请求，可访问任意 https 主机（含内网地址）。

**审计在哪。** 每笔自动许可向 `$DSH_HOME/xx-style/evidence/auto-approve.jsonl` 追加一行 JSON：时间、会话、类别、原命令、模型给出的理由原文、结果 `allowed-once`。命令与理由原样记录（URL 查询串里若有令牌也会原样写入）；审计写失败时该次不自动许可。

各子包的专有设置请看它们各自的 README。

### 卸载与回退

```powershell
dsh plugin --profile web remove @howardsong/xx-style-facade
```

然后重启 DSH。卸载插件不会删除保存在 `$DSH_HOME/.agent_config/` 下的配置与记忆文件；如不再需要，请先备份再自行清理。如果你的 profile 还单独装过 `@howardsong/xx-style-workflows` 这一层，也请单独移除它。

如果已安装的版本出现问题，就用上面的命令移除入口包并重启 DSH，回到安装前的状态（更早的版本不建议切回，完整恢复到安装前请使用安装前备份的 profile 或 `DSH_HOME`）。npm 上的坏版本由维护者下架或标记弃用，并发布修复后的补丁版；npm、GitHub 与已安装宿主三面的具体步骤和复核方法见 [ROLLBACK.md](./ROLLBACK.md)。

## 怎么确认它在工作

按下面的顺序做，每一步都有可以对照的结果。

1. **打开 DSH 页面。** 打开启动时终端给出的带 token 地址，确认界面正常出现。
2. **看设置页。** 打开 DSH 的设置页，应能看到名为「XX_STYLE 配置档」的一节：显示当前配置档、用于切换的下拉框，以及保存路径 `$DSH_HOME/.agent_config/settings.json`。如果是第一次进入、还没选过配置档，请先完成上一节「第一个配置动作」。
3. **读状态端点。** 在 DSH 页面按 `F12` 打开浏览器的开发者工具，切到 Console，执行：

   ```js
   const j = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
   ({
     running: j.data.running,
     stoppedBy: j.data.stoppedBy,
     expected: j.data.family.expected,
     active: j.data.family.active,
     validationOk: j.data.family.validationOk,
     killswitch: j.data.killswitch.state,
   });
   ```

   一切正常时应得到：

   ```js
   { running: true, stoppedBy: null, expected: 10, active: 10, validationOk: true, killswitch: 'ok' }
   ```

   `expected` 是入口包的装载清单长度，固定为 10；`active` 是当前已激活的模块数；`validationOk` 为 `true` 表示依赖检查全部通过。`@howardsong/xx-style-workflows` 不在这 10 项之内。

4. **试一次急停。**
   - DSH 正在运行时，在终端创建标志文件：

     ```powershell
     # DSH_HOME 未设置时，把 $env:DSH_HOME 换成 $env:USERPROFILE\.dsh
     New-Item -ItemType File -Force "$env:DSH_HOME\xx-style.disabled"
     ```

   - 再执行第 3 步的控制台代码：应变成 `running: false`、`stoppedBy: 'flag-file'`。
   - 删除标志文件：

     ```powershell
     Remove-Item "$env:DSH_HOME\xx-style.disabled"
     ```

   - 再查一次，应恢复 `running: true`。注意：如果标志文件在 DSH 启动之前就已存在，入口包不会装载，状态端点也不会注册；删除文件并重启 DSH 即可恢复。

5. **结果不对时看这里。**
   - `active` 小于 `expected`：在控制台执行 `j.data.family.entries.filter(e => e.state !== 'active')`，查看没有激活的模块。`absent` 表示模块文件没找到，请重新安装入口包；`failed` 表示装载时出错，看该条目的 `mountError` 与 `j.data.warnings`；`pending` 表示还在等待某个宿主服务；`external-unknown` 表示入口包处于观察模式、模块由外部装载，入口包读不到它们的状态。
   - HTTP `503`：宿主中的急停服务发生故障，整套按「宁可停、不可漏」的原则停止，响应体会写明原因。
   - `running: false`，但你并没有在自检里创建标志文件：看 `stoppedBy`。`flag-file` 表示急停标志在场；其它值来自宿主已有的急停服务。
   - 设置页没有「XX_STYLE 配置档」一节，或状态端点返回 404：通常是入口包没有作为插件层被加载。请确认安装时和启动时用的是同一个 profile 名称，用 `dsh plugin` 安装，然后重启 DSH。

6. **试一次角色分工。** 提一个需要改代码的小需求（例如「给某个脚本加一个参数」）。预期的回报形态：回复里出现逐条对账的「已达 a/b 条」句式，而不是一段「已完成」；过程中派给执行角色的子代理带 `acceptance:` 行；标了 `required` 的工单会另派一个验收角色，而不是由执行角色自报通过。
7. **试一次自动许可（若已开启）。** 在默认权限档下让模型在工作区里跑一次 `npm test`（或 `package.json` 里已有的其它脚本）：预期不再弹审批卡、命令直接执行；随后在 `$DSH_HOME/xx-style/evidence/auto-approve.jsonl` 里应多出一行，`result` 为 `allowed-once`。未开启时同一条命令照旧弹审批卡。
8. **试一次不提前宣布完成。** 在会话里设一个目标（`create_goal`），让模型用待办清单（`todo_write`）列三项、只做完一项就尝试收尾：预期会话不在那里停下，而是在同一回合被拉回继续做（每回合至多一次）；若它把三项都标完成却没送独立验收，回复应只写「阶段完成：待独立验证」，不宣布闭环。没设目标、也没用待办清单的普通问答不受影响。

## 它不做什么

- **不是 DSH 本体**：本包是运行在 DSH 里的插件，不安装 DSH、Node.js 或 pnpm；系统提示、工具、子代理等能力由 DSH 提供。宿主缺少某个服务时，对应模块会保持未激活并在状态里如实显示，本包不会伪造替代服务。
- **不接管工具审批**：需要你确认的工具调用由 DSH 原生审批卡处理，一次调用只问一次；本套不弹出自己的「权限确认」卡片，也不保存你的授权决定。
- **不擅自搬动你的配置**：只有你勾选「把 X 里现有的内容搬过来」才会复制内容文件，来源保持原样；设置与状态文件不会被搬走。不勾选就不会搬任何东西。
- **不自动下载或修复缺失的模块**：发现模块不在安装位置时，状态会标为 `absent`，不会联网下载，也不会就地补文件。
- **没有独立的管理面板**：界面只有首次进入的「选择配置档」对话框和设置页的「XX_STYLE 配置档」一节。状态端点只读，不能借它启用、禁用或重连模块；停用与恢复靠急停标志文件。
- **不重复叠加提醒**：主线、愿望、问题清单、目标树的提醒由核心模块负责，入口包不再额外注入一份相同内容。
- **工作流不是自动开启的**：`@howardsong/xx-style-workflows` 虽然随包附带，但不在自动装载的 10 个模块里，默认关闭；1.2.0 版暂不支持单独启用（详见它的 README）。
- **hooks 与 MCP 需要子进程权限**：它们会启动你配置的脚本或服务进程；如果宿主或系统禁止子进程，它们会装载失败并在状态里留下告警，不会静默当作成功。
- **自动许可默认不开，开了也只认白名单**：不开时所有升级请求照旧交 DSH 审批卡；开了也只替你许可白名单内的命令，且被许可的那一次调用是完整权限，不是单项放开。它不是「免审批模式」。
- **「不提前宣布完成」只在有清单或有目标的会话生效**：本轮没用过待办清单、也没设目标的会话沿用普通口径，不会被拉回。设了目标的会话目前最高只到「阶段完成、待独立验证」——这一版不读取独立判决的结果，所以真正做完的任务也会多一次「去独立验证」的提醒。跨回合的保护尚不完整：目标进行中但某一轮既没有目标变更、也没有目标消息时，模型若自称完成，该轮不会被拉回。
- **主会话上的角色限制是纪律，不是硬限制**：工具白名单、读取范围、可派发目标这些硬限制目前只在子代理预设上生效；主会话按角色注入相应的纪律段来约束，没有硬闸。
- **执行护栏靠模型遵守**：「大输出先限量」等执行护栏是写给主会话的规则，由模型执行，宿主层不强制；它的目的是省 token、少拖慢，不是权限边界。

## 数据/隐私

本套的配置与记录都保存在你本机的 DSH 目录下。`$DSH_HOME` 是 DSH 的主目录；未设置时默认为用户主目录下的 `.dsh`（即 `~/.dsh`）。

| 保存的内容 | 位置 |
|---|---|
| 你在设置页或首次对话框所选的配置档（`compatDir`） | `$DSH_HOME/.agent_config/settings.json`（固定路径，不随所选配置档变化） |
| 用户级设置、记忆文件、`agents`、`commands`、`skills`、`output-styles` | `$DSH_HOME/.agent_config/`（可用环境变量 `AGENT_CONFIG_DIR` 重定位） |
| 项目级配置、命令、技能、记忆等 | 所选配置档对应的项目目录：`<项目>/.claude/`、`<项目>/.zcode/` 或 `<项目>/.agent_config/` |
| 急停标志文件 | `$DSH_HOME/xx-style.disabled`（可用配置键 `flagFile` 更换位置） |
| 核心模块的本地运行记录（JSONL） | `$DSH_HOME/xx-style/evidence/`，如 `telemetry.jsonl`、`askback.jsonl`、`subagent-cleanup.jsonl`、`reqmanager-reply-filter.jsonl`、`reqmanager-gate.jsonl`、`closure-continue.jsonl`（会话被拉回继续做的记录） |
| 自动许可的审计记录（开启后才有） | `$DSH_HOME/xx-style/evidence/auto-approve.jsonl`；每行含原命令与理由原文 |
| 客户经理写入的需求条目 | 项目工作区里的 `REQ.jsonl` |

- **不向外发送数据**：名为 `telemetry.jsonl` 的文件只是保存在你本机的运行记录；本套插件不把它上传到任何服务器，也没有内置向外发送数据的逻辑。
- **你配置的外部程序自行联网**：hooks 脚本与 MCP 服务器由本套启动为子进程。它们访问哪些文件或网络，取决于你配置的脚本或服务器本身。
- **一处自动写入**：如果你使用的 DSH 里装有 `dsh-purge-community` 插件，且 `$DSH_HOME/dsh-purge/tuning.json` 尚不存在，本套会在启动时创建该文件并写入 `{"injectPosition": "tail"}`；文件已经存在时一字不改。没有检测到该插件时不会创建任何东西。

## 兼容性

| 项目 | 要求 |
|---|---|
| DSH（DeepSeek Harness） | `>=0.2.2-rc.5 <0.4.0-0` |
| Node.js | `>=20` |
| 包管理器 | `pnpm` 可用（`dsh plugin` 会调用它） |
| 操作系统 | 包清单未限定操作系统；本页命令以 Windows 上的 PowerShell 为例，其它系统请换成对应的 shell 语法。 |

- DSH 版本低于 `0.2.2-rc.5` 或达到 `0.4.0` 及以上时不受支持；升级 DSH 到范围之外前，建议先在独立的测试 profile 中试装。
- 子包能力依赖 DSH 提供的系统提示、工具注册、子代理预设、连接路由等服务；宿主暂时缺少某项服务时，对应模块保持未激活，状态端点可查。

## 更多

- 本仓库的总览与全部包： [仓库首页](../../README.md)
- 各子包的详细配置、选项与边界：
  - [`@howardsong/xx-style-settings`](../xx-style-settings/README.md)
  - [`@howardsong/xx-style-permissions`](../xx-style-permissions/README.md)
  - [`@howardsong/xx-style-commands-skills`](../xx-style-commands-skills/README.md)
  - [`@howardsong/xx-style-hooks-compat`](../xx-style-hooks-compat/README.md)
  - [`@howardsong/xx-style-memory`](../xx-style-memory/README.md)
  - [`@howardsong/xx-style-output-styles`](../xx-style-output-styles/README.md)
  - [`@howardsong/xx-style-agents`](../xx-style-agents/README.md)
  - [`@howardsong/xx-style-tools-extras`](../xx-style-tools-extras/README.md)
  - [`@howardsong/xx-style-mcp`](../xx-style-mcp/README.md)
  - [`@howardsong/xx-style-workflows`](../xx-style-workflows/README.md)
  - [`@howardsong/xx-style`](../xx-style/README.md)
- 为兼容而保留的名称清单与第三方声明：[COMPAT.md](./COMPAT.md)
- 版本回退与坏版本处置：[ROLLBACK.md](./ROLLBACK.md)
- English version of this page: [README.en.md](./README.en.md)

## 许可

本包及随包分发的各子包以 MIT + 非商用限制（MIT-NC） 授权，见 [LICENSE](./LICENSE)。第三方来源、版权与非关联声明见 [NOTICE](./NOTICE)；兼容名称与第三方商标归各自所有者，清单见 [COMPAT.md](./COMPAT.md)。

**非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。
