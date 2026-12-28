# @howardsong/xx-style-mcp

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 把 `.mcp.json` 里的 MCP 服务器接进 DSH：连上、拉工具、按 `mcp__服务器__工具` 注册、调用转发。

## 它能帮你做什么

本包是一个自带实现的 stdio MCP 客户端，不依赖第三方 SDK。它把你的 MCP 服务器配置接进 DSH——项目里的 `.mcp.json`、`settings.json` 的 `mcpServers`、`settings.local.json`、插件自带的服务器声明——连上之后把服务器提供的工具交给模型使用：

- 按兼容格式的规则收集服务器表（项目链近者优先，然后用户级、本地级，再到插件声明的）；
- 逐个启动子进程、完成握手、拉工具列表；
- 每个工具以 `mcp__<服务器>__<工具>` 的名字注册进 DSH；
- 模型调用时转发过去，把结果按 DSH 的工具结果形态返回。

## 装完之后

装好并重启后：

- 你 `.mcp.json` 里的服务器会被连上（除非在配置里禁掉）；
- 工具名以 `mcp__` 开头，模型能直接调用；
- 服务器改了工具列表（`tools/list_changed`）会自动重列重注册；
- 进程崩了不会无限重启，工具还留着，下次调用时惰性重连一次。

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

本包怎么用它：本包消费 `@howardsong/xx-style-settings` 合并后的 `mcpServers` 与项目 `.mcp.json`，不自己读配置目录。

服务器表来自你按兼容格式写的配置：项目里的 `.mcp.json`、项目 `<项目>/<档名>/settings*.json`，以及软件根 `$DSH_HOME/.agent_config/settings.json` 里的 `mcpServers`（本套插件不读 兼容配置根目录）。本包只加这几个管理项：

| 项 | 默认 | 作用 |
|---|---|---|
| `disabled` | 空 | 不连接的服务器名列表 |
| `autoConnect` | true | 启动时是否自动连接 |
| `workdir` | 宿主进程的当前目录 | 服务器表的扫描起点；宿主当前目录不等于你的项目目录时，建议显式设成项目目录 |

超时用环境变量调：`MCP_TIMEOUT`（连接，毫秒，默认 30000）、`MCP_TOOL_TIMEOUT`（单次工具调用）。

服务器声明里的 `${变量}` 与 `${变量:-缺省值}` 会按宿主环境展开，适用于 command、args 与 env。

## 迁移（切换配置档时把内容带过去）

本套插件支持在设置页切换配置档（如兼容配置档 → `.zcode`）时勾选「迁移」，以及在首次进入的弹窗里勾「把 X 里现有的内容搬过来」（默认不勾；勾了才把兼容配置根目录或 `~/.zcode` 的内容复制到软件根 `$DSH_HOME/.agent_config/`，来源文件不动）：只搬内容文件（agents / commands / skills / output-styles / 记忆文件），采用懒迁移（切换时只记标识符，各模块第一次扫描时才搬），不冲突直接搬，冲突不自动覆盖、由 AI 在对话中问用户后用 `xx-style_migrate` 工具处理。**settings 不迁移**——所以本包读取的 settings 里的 `mcp.servers`、`.mcp.json` 与插件 `mcpServers` **不会**被带过去，需在新档手动重配。本包自身不触发搬运。详见 `@howardsong/xx-style-settings` 的 README。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-mcp');
```

`state` 为 `active` 说明模块上来了。

行为检查：在项目 `.mcp.json` 里配一个最简单的 stdio 服务器（一个能跑 `tools/list` 的本地进程），重启宿主，新开会话让模型调用 `mcp__<服务器名>__<工具名>`。能调通就说明整条链（启动、握手、注册、转发）都成立了。

## 边界

- 只支持 stdio 传输。声明了 `url` 的服务器（SSE / Streamable HTTP / WebSocket）会在状态里列出来并标 `unsupported`，不会去连。
- 不做 OAuth 与授权头、不做 elicitation / sampling / roots、不接 resources 与 prompts。
- 插件自带的服务器只认对象形态；字符串路径、数组、`.mcpb` 文件形态不认，会记一条错误。
- 没有后台自动重启：进程退出后状态变成断开、工具仍在，下一次调用时重连一次；也可以由管理面显式触发重连。
- Windows 上 `.cmd` / `.bat` 形式的服务器会自动套 `cmd.exe` 启动（Node 新版不允许直接 spawn 这类文件）。
- 工具结果里的图片、音频、资源链接会降级成文字占位：DSH 的图片块要求先把附件写入本地文件，本版不提供这项能力。
- 状态面只提供程序接口（服务器列表、连接状态、工具数、协商版本）；HTTP 端点由入口包统一提供。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
