# @howardsong/xx-style-agents

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 把 `兼容配置目录/agents/*.md` 编译成 DSH 的子代理预设：你的人设、你的工具白名单、你的模型选择。

## 它能帮你做什么

子代理定义是一个 markdown 文件：正文是它的人格与职责，frontmatter 里写名字、描述、可用工具、模型。一个 `reviewer.md`、一个 `explorer.md`，就把「谁用什么工具做什么事」定死了。

本包把这些定义编译成 DSH 的子代理预设，让你的人设、工具边界和模型选择继续生效：只读的探索代理拿不到写工具，能写代码的角色按你给的工具清单工作。

本包自带十一个预置角色（`agents/` 下的调度、侦察、架构、实现、排障、验收、评审、安全审计、文档、发版检查、客户经理），预设 id 形如 `xx/scout`；调度角色的正文里有一张「任务类型 → 身份」对照表。

除自带的预置角色外，本包扫描 `<档名>/agents/*.md`——软件根 `$DSH_HOME/.agent_config/agents/`、项目里 `<项目>/<档名>/agents/`——把每个定义编译成 DSH 的子代理预设：

- 人格段：正文成为子会话的人格提示，接管默认人设；
- 工具面：按 frontmatter 的 `tools` / `disallowedTools` 收紧，只减不增；声明了工具白名单（`tools` 非空）的角色在运行期还会被限制工具范围——只能看到白名单内的工具，执行前检查会直接拒绝白名单外的调用（宿主注册的结构化提交工具 `structured_output` 是交付必需的，自动并入除客户经理外的所有角色；客户经理另剔除 `wait_agent`）。在工具范围受限的角色上，frontmatter 写 `dispatchTargets: <角色名, …>` 即只允许向这些目标委派：它的 `subagent` 调用必须显式带 `agent_preset`，取值须在名单内，不写则不限制。同样在这类角色上，写 `readAllow: <路径模式, …>` 会给它的 `read` 加参数级收窄：只放行路径匹配清单的读取（支持通配与文件名形式），其余读取在执行前被拒，不写则不限；
- 模型：`model` 显式配置过的才映射，其余继承父会话；
- 只读子代理：白名单里没有任何写工具、或被禁止清单覆盖了全部写工具时，这个子代理结构性地拿不到写能力。

## 装完之后

装好并重启后：

- 你定义的每个 agent 变成可选预设，名字形如 `agent/<你的名字>`；
- 主模型按描述挑选子代理时，能用上你的人设与工具边界；
- 只读代理的写工具在结构上被移除（不是靠提示词劝住）；
- 工具白名单取父子交集：子代理永远拿不到父会话没有的工具。
- 可用角色只来自本包 `agents/` 与你自己的用户/项目 `agents/` 目录。

## 安装

唯一安装命令：

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

入口包内含全部 11 个子包，不需要逐个安装；本包随入口包一起装上，无需单独安装。把 `web` 换成你的 profile 名称，装完重启 DSH（`dsh --profile web`）生效。急停、卸载与整套安装细节见入口包 `@howardsong/xx-style-facade` 的 README。

## 配置

### 配置档（compatDir）——决定项目目录里用哪个隐藏目录名与记忆文件名

用户级配置目录（下文称「软件根」）与配置档是两件事：

- **软件根固定是 `$DSH_HOME/.agent_config`**（可用环境变量 `AGENT_CONFIG_DIR` 改到别处），三档共用同一个。本套插件在用户级的读写都在这里，不读写兼容配置根目录、`~/.zcode` 或全局配置文件。唯一例外：你明确勾选「迁移」时，才会从来源目录**复制**内容到软件根（来源文件不动）。
- **所选配置档只决定项目目录里的隐藏目录名与记忆文件名**（`.claude/CLAUDE.md`、`.zcode/AGENTS.md`、`.agent_config/AGENTS.md`），项目目录里的内容可以直接使用。

| compatDir | 项目目录 | 项目记忆文件 | 软件根（三档同一） | 全局 state |
|---|---|---|---|---|
| `.agent_config`（自有） | `<项目>/.agent_config/` | `AGENTS.md` | `$DSH_HOME/.agent_config` | `<软件根>/state.json` |
| `.claude`（兼容配置） | `<项目>/.claude/` | `CLAUDE.md`（+ `CLAUDE.local.md`） | `$DSH_HOME/.agent_config` | `<软件根>/state.json` |
| `.zcode`（兼容 ZCode） | `<项目>/.zcode/` | `AGENTS.md` | `$DSH_HOME/.agent_config` | `<软件根>/state.json` |

- 配置档的来源，优先级从高到低：显式入参 → 环境变量 `XX_STYLE_COMPAT_DIR` → 设置页选定的档（存于 `$DSH_HOME/.agent_config/settings.json` 的 `compatDir` 键）→ 配置项 `compatDir` → 自动探测（兼容配置根目录里有内容就用兼容配置档；否则 `~/.zcode` 里有内容就用 `.zcode` 档；都没有就用 `.agent_config`）。**探测结果只作为首次弹窗的推荐项，不代表你已选**：首次进入会弹一次配置档选择框，三选一、不选不消失；探测只判断那两个目录里有没有内容（只看存在性），不会凭探测结果去读写它们。
- **不支持自定义目录名**：每一档对应固定的项目目录名与记忆文件名，无法从目录名推断；写错会读不到内容，或者写到其它工具不认的位置。
- 想换回其它工具：项目层内容始终留在所选档对应的目录与文件名里，随时可以继续使用；放在软件根 `$DSH_HOME/.agent_config/` 里的内容属于本套插件自有，如需回到其它工具请自行带走。
- 环境变量：`AGENT_CONFIG_DIR` 显式指定软件根；`DSH_HOME` 决定缺省软件根（`$DSH_HOME/.agent_config`）。兼容配置根的环境变量不会改变软件根的位置。
- 插件清单目录与档无关，且**只读**：本套插件认 `.agent-plugin`、兼容插件清单目录、`.zcode-plugin`、`.codex-plugin`。扫描位置是软件根 `<软件根>/plugins` 与项目 `<项目>/<档名>/plugins`，只读清单，不往里安装 DSH 专有插件——DSH 插件的原生存放位置是 `$DSH_HOME/installed/<name>-<hex>` 与 `$DSH_HOME/pkgs/`。
- 本套插件的状态（急停标志、运行记录）不随配置档变化，位置取 `DSH_HOME`（未设置时为 `~/.dsh`）。

本包怎么用它：本包扫描软件根 `<软件根>/agents/*.md` 与项目走链每一级的 `<目录>/<档名>/agents/*.md`；**不读 兼容配置根目录、`~/.zcode`**。

agent 文件格式与兼容格式一致：

```markdown
---
name: reviewer
description: 审查改动，只指出问题不动手改
tools: Read, Grep, Glob
---

（这里是它的人格与职责说明）
```

- `name`、`description` 必填；缺 name 的文件被跳过，有 name 缺 description 的记为失败并告警。
- `tools` 不写 = 全部工具；写空 = 无工具；写 `*` = 全部；用逗号分隔。
- `disallowedTools` 单独解析，从可用面里剔除。
- `model` 写 `inherit` 或不写 = 继承父会话；其它值需要在 `modelMap` 里显式映射到 DSH 的路由，未配置就记一条告警并继承父会话（不猜）。

本包可调项（都有缺省，一般不用动）：`modelMap`（兼容配置的模型名到 DSH 路由的映射）、`strictShell`（只读子代理是否连 shell 工具一起排掉，默认不排）、`workdir`、`compatConfigDir`。

## 迁移（把别处的 agent 定义带过来）

迁移必须有用户明确授权。两个入口：

- **首次进入的弹窗**：检测到 兼容配置根目录（或 `~/.zcode`）里有 `agents` 等内容、且勾了「把 X 里现有的内容搬过来」→ 本包在**第一次扫描 agents 之前**把来源目录的 `agents/` **复制**到软件根 `$DSH_HOME/.agent_config/agents`。来源文件不动；不勾就不搬。
- **设置页换档**（如兼容配置档 → `.zcode`）时勾「迁移」→ 只搬**项目层**：把旧档 `<项目>/<旧档名>/agents` 复制到新档 `<项目>/<新档名>/agents`。不碰软件根，也不碰他人根目录。

- **懒迁移**：勾选那一刻不搬文件，只在本套插件设置文件 `$DSH_HOME/.agent_config/settings.json` 记标识符；旧档文件保留（复制不是移动）。
- **不冲突直接搬**，搬过来的 agent 定义即可装载。
- **冲突不自动覆盖**：新档已有同名文件时不搬，登记进标识符的 `conflicts`，由本套插件命令/技能模块把清单提醒给模型，模型在对话中问用户后用 `xx-style_migrate` 工具处理（保留新档 / 用旧档覆盖 / 两者并存）。
- **settings 不迁移**：`settings.json` 等配置文件格式不兼容，本包不会创建或修改它们，需在新档手动重配。
- 搬运在每次扫描前触发（本包不按 `compatConfigDir` 注入态豁免；只有 `migrate:false` 显式关时不搬）。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-agents');
```

`state` 为 `active` 说明模块上来了。

行为检查：在项目里建 `兼容配置目录/agents/reviewer.md`，frontmatter 写 `name: reviewer` 与一句 description，`tools` 只给 `Read, Grep, Glob`，正文写「你只审查，不动手修改」。重启宿主，新开会话让主模型「用 reviewer 子代理看一遍这个文件」。预期：子代理按这份人设工作，且拿不到写工具。

## 边界

- 只读 agent 定义里本包认识的部分：`hooks`、`skills`、`mcpServers`、`memory` 这些键不消费（由对应模块负责或本版不提供）。
- 不做自动记忆：不根据历史调用给子代理攒记忆。
- 模型不做猜测映射：兼容配置的模型名没在 `modelMap` 里配置时，一律继承父会话，只记告警。
- 工具收紧不作用于「注册在子作用域里的工具」这一宿主边界；白名单是交集语义，永不放大。
- 只读子代理默认不排 shell：与兼容配置的探索代理做法一致（本包的侦察、评审两个角色都带 shell，只跑只读命令靠纪律）。要连 shell 一起排，设 `strictShell: true`。
- **可用角色只来自本包 `agents/` 目录与用户/项目自定义**；配置里引用名册外身份会得到「名册无此身份」。用户自定义 agent 的名字做小写与连字符归一。
- **有写权限的角色可见 `NotebookEdit` 与 `xx-style_migrate`：这是有意的。** 这两个工具的放行判据是「该角色看得到 `write` 或 `edit`」，预置角色里八个可写角色（调度、架构、实现、排障、验收、审计、文档、发版检查）都会看到它们；两个只读角色（侦察、评审）看不到。`NotebookEdit` 只改 `.ipynb`，`xx-style_migrate` 只在配置目录迁移有冲突时才有事可做。
- **可写范围只有提示层约束**：架构、排障、审计、发版检查四个角色没有 `edit`（改不了已有代码，这是工具层能保证的），但它们有 `write`，写到哪里靠任务开头写明的产物路径与角色职责说明来约束。要强制限制路径，用权限模块的路径规则。
- **只读角色的产物是回报正文**：侦察、评审两个角色不写文件，调度角色如需留档，请自己把回报原样保存为证据文件。
- 不支持兼容配置命令行的 `--settings` 层。
- 急停语义：已登记的子代理预设不会在运行中自动消失；要彻底恢复需重载插件或重启宿主，恢复后的预设对新建会话生效。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 Apache License 2.0 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
