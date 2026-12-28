# @howardsong/xx-style-settings

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 把兼容配置读进 DeepSeek Harness：四层 settings、`.mcp.json`、插件清单，归一成一份结果供整套模块使用。

## 它能帮你做什么

本包把按兼容格式写在几处的配置读出来，按继承顺序合并成一份统一结果，供同套插件的其它模块使用。读取的位置包括：

- 用户级 `$DSH_HOME/.agent_config/settings.json`（软件根，三档同一；本包不读兼容配置根目录）
- 项目级 `<项目>/<档名>/settings.json`（选兼容配置档就是 `项目兼容配置目录/settings.json`）
- 本机私有 `<项目>/<档名>/settings.local.json`
- 企业下发的托管策略（仅兼容配置档；Windows 在系统盘的 `Program Files\ClaudeCode`，macOS 在 `/Library/Application Support/ClaudeCode`，Linux 在 `/etc/claude-code`）
- MCP 服务器表：项目里的 `.mcp.json`、settings 里的 `mcpServers`
- 插件清单：`$DSH_HOME/.agent_config/plugins` 与 `<项目>/<档名>/plugins` 下的 `plugin.json`

继承顺序从低到高是：用户 < 项目 < 本地 < 企业托管。数组按「合并去重」处理，对象做递归深合并。软件根可以用环境变量 `AGENT_CONFIG_DIR` 重定位（缺省 `$DSH_HOME/.agent_config`）；兼容配置根的环境变量不会改变读取位置。

## 装完之后

本包自己不加界面（首次进入的配置档选择框与设置页的「XX_STYLE 配置档」节由入口包提供），也不会多出新命令。你能看到的是同套插件的其它模块开始认得你的配置：

- 权限模块开始按你的 allow/deny/ask 规则判定；
- MCP 模块开始连接你 `.mcp.json` 里写的服务器；
- 命令模块开始列出自定义命令；
- 子代理模块开始列出自定义 agent。

本包自己不拦工具、不注册工具、不改系统提示——它是数据层，效果都体现在别的模块上。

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

- 配置档的来源，优先级从高到低：显式入参 → 环境变量 `XX_STYLE_COMPAT_DIR` → 设置页选定的档（存于 `$DSH_HOME/.agent_config/settings.json` 的 `compatDir` 键）→ 配置项 `compatDir` → 自动探测（兼容配置根目录里有内容就用兼容配置档；否则 `~/.zcode` 里有内容就用 `.zcode` 档；都没有就用 `.agent_config`）。**探测结果只作为首次弹窗的推荐项，不代表你已选**：首次进入会弹一次配置档选择框（本包提供探测，并判断来源目录里有什么可搬，只做存在性判断、不读来源目录内容），三选一、不选不消失；探测只判断那两个目录里有没有内容，不会凭探测结果去读写它们。
- 设置页入口：在 DSH 设置页的侧栏找到「XX_STYLE 配置档」一节，三选一（只读展示当前档与来源、写在哪个文件）。保存后**本套插件每次解析都重读该文件**（不缓存），所以记忆注入、输出样式、settings 读取在下一轮即按新档生效；子代理预设与命令表在插件装载时建立，需重载插件（或重启宿主）才换档——这一点界面上也会明说。设置文件路径固定是 `$DSH_HOME/.agent_config/settings.json`，**不随所选档变**（选兼容配置档时也绝不写进兼容配置根目录）。
- **不支持自定义目录名**：每一档对应固定的项目目录名与记忆文件名，无法从目录名推断；写错会读不到内容，或者写到其它工具不认的位置。
- 想换回其它工具：项目层内容始终留在所选档对应的目录与文件名里，随时可以继续使用；放在软件根 `$DSH_HOME/.agent_config/` 里的内容属于本套插件自有，如需回到其它工具请自行带走。
- 环境变量：`AGENT_CONFIG_DIR` 显式指定软件根；`DSH_HOME` 决定缺省软件根（`$DSH_HOME/.agent_config`）。兼容配置根的环境变量不会改变软件根的位置。
- 插件清单目录与档无关，且**只读**：本套插件认 `.agent-plugin`、兼容插件清单目录、`.zcode-plugin`、`.codex-plugin`。扫描位置是软件根 `<软件根>/plugins` 与项目 `<项目>/<档名>/plugins`，只读清单，不往里安装 DSH 专有插件——DSH 插件的原生存放位置是 `$DSH_HOME/installed/<name>-<hex>` 与 `$DSH_HOME/pkgs/`。
- 本套插件的状态（急停标志、运行记录）不随配置档变化，位置取 `DSH_HOME`（未设置时为 `~/.dsh`）。

## 迁移（把别处的内容带过来）

迁移必须有你的明确授权。两个入口：首次进入的弹窗（检测到来源目录有内容才出现「把 X 里现有的内容搬过来」勾选框，**默认不勾**）与设置页换档时勾「迁移」。规则：

- **范围：只搬内容文件**——`agents/`、`commands/`、`skills/`、`output-styles/` 和记忆文件（项目记忆文件 ↔ `AGENTS.md` 按档表改名）。**settings 与 state 不迁移**（各 harness 的 settings/state 文件格式互不兼容，需在新档手动重配）。
- **懒迁移**：勾选那一刻不搬任何文件，只在 `$DSH_HOME/.agent_config/settings.json` 里记一个标识符 `pendingMigrate: { from, to, at, done, conflicts, reminded }`，并记下切换前的选择 `prevCompatDir`。各模块**第一次扫描**对应目录时才把旧档文件复制过去（旧档文件保留，是复制不是移动）。
- **不冲突直接搬；冲突不自动覆盖**：新档已有同名文件时不搬，登记进 `conflicts`。本套插件的命令/技能模块会把冲突清单作为一条提醒消息送给模型（最多提醒 3 次），由模型在对话中向用户提出并询问处理方式；模型用 `xx-style_migrate` 工具执行用户的决定——保留新档 / 用旧档覆盖（新档原文件先备份为 `.before-migrate`）/ 两者并存（旧档另存为 `.from-<旧档名>`）。
- 迁移标识的读写与各模块共用的搬运函数由本套插件提供；本包自己读 settings 时**不**触发搬运。

本包怎么用它：本包按所选档读四层 settings（user/project/local/policy）、`.mcp.json` 与插件清单；用户层在软件根 `$DSH_HOME/.agent_config/`，项目层在 `<项目>/<档名>/`；兼容配置档带企业托管层（`C:\Program Files\ClaudeCode` 等），其余档没有这一层。写位同读位：用户层写软件根，项目层写 `<项目>/<档名>/`；**绝不**读写兼容配置根目录、`~/.zcode`、全局配置文件。

本包默认不需要任何配置。可调项只有两个：

| 项 | 默认 | 作用 |
|---|---|---|
| `workdir` | 由调用方在调用时传入当前工作目录 | 项目级配置、`.mcp.json`、插件清单的扫描起点 |
| 环境变量 `AGENT_CONFIG_DIR` | `$DSH_HOME/.agent_config` | 显式覆盖软件根；用户级 settings、插件清单与 MCP 的 user scope 都随之走 |

坏规则不会让启动失败：文件缺失按缺省值继续，解析不了的规则被丢弃并记入返回对象的错误清单，由消费方决定怎么提示。

## 怎么确认它在工作

打开 DSH 页面，按 F12 打开控制台，粘这一行：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-settings');
```

看返回里 `state` 是不是 `active`，`provides` 是不是包含 `xx-style.settings`。

再做一次行为检查：在项目的 `兼容配置目录/settings.json` 里写（按你所选的档，换成 `<项目>/<档名>/settings.json`）

```json
{ "permissions": { "deny": ["Bash(rm:*)"] } }
```

重启宿主，新开会话让模型删一个无害的临时文件。命令应该被拒绝——这条同时证明配置被读到了、权限模块也拿到了。如果没被拒，先回状态端点确认权限模块是否 `active`。

## 边界

- 读不到云端下发的托管策略（需要厂商账号通道）。
- 不读 macOS 的 plist 与 Windows 注册表里的系统级策略：本模块是同步纯函数，不启动子进程去查系统。
- 不处理命令行的 `--settings` 参数（DSH 插件拿不到原 CLI 参数）。
- 不执行脚本、不注册工具、不注入提示段、不改界面。
- 插件清单只做定位与元数据解析，不消费插件里的命令/技能/agent 内容——那些归各模块。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
