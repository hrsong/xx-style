# 兼容名清单（COMPAT）

> **声明**：本仓库是独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权。下列名称、路径、环境变量与事件名仅用于说明格式兼容与互操作对象；本项目不包含任何外部产品的源码或提示词文本，命名与实现均为本项目自行编写。

本文档逐项列出本仓库为**格式兼容**而保留的名称，并给出对应代码位置。兼容名称按约定字面保留，不做别名、哈希或改名映射；插件自身的名字（`xx-style` 前缀、`AGENT_CONFIG_DIR`、`XX_STYLE_COMPAT_DIR` 等）不在本表内。

## 一、配置档目录与记忆文件

| 兼容名 | 用途 | 代码位置 |
|---|---|---|
| `.claude` | 配置档目录名（项目层 `<项目>/.claude/`；用户层根由 `CLAUDE_CONFIG_DIR` 覆盖） | `packages/xx-style-settings/src/home.mjs:66-79`（同源副本另见九个子包 `src/home.mjs` 同段）；`packages/xx-style/src/index.mjs:82` |
| `CLAUDE.md` | 兼容配置档的用户级/项目级/项目根记忆文件名 | `packages/xx-style-settings/src/home.mjs:68,72`；`packages/xx-style/src/index.mjs:70,75,80` |
| `CLAUDE.local.md` | 兼容配置档的项目私有记忆文件名 | `packages/xx-style-settings/src/home.mjs:69,73`；`packages/xx-style/src/index.mjs:81` |
| `.claude/rules/` | 兼容规则目录（目录下 `.md` 按字母序读取） | `packages/xx-style/src/index.mjs:82,96-107`；`packages/xx-style-settings/src/home.mjs:70` |
| `.claude/agents/`、`.claude/commands/`、`.claude/skills/`、`.claude/output-styles/` | 兼容配置档下的子目录扫描位（子目录名与档名拼接） | `packages/xx-style-settings/src/home.mjs:67`；`packages/xx-style-agents/src/load.js:231`；`packages/xx-style-output-styles/src/styles.js:129,135`；`packages/xx-style-memory/src/index.mjs:88` |
| `.claude/plugins/`、`.claude-plugin/plugin.json`、`.claude-plugin/marketplace.json` | 兼容插件清单目录与清单文件名（只读扫描） | `packages/xx-style-settings/src/load.js:304-317,330,358,453-454`；`packages/xx-style-settings/src/home.mjs:37` |
| `.claude/worktrees/` | 兼容工作树目录名（新建工作树时的落点） | `packages/xx-style-tools-extras/src/worktree.mjs:131` |
| `~/.claude.json` | Config 工具说明文本中的分节标题（实际读写落点是所选配置档的 state 文件，见 `config-tool.mjs:136-141`） | `packages/xx-style-tools-extras/src/config-tool.mjs:97` |
| `C:\Program Files\ClaudeCode\managed-settings.json`（Windows）、`/Library/Application Support/ClaudeCode/managed-settings.json`（macOS）、`/etc/claude-code/managed-settings.json`（Linux） | 兼容配置档的企业托管策略文件位置 | `packages/xx-style-settings/src/load.js:186-190` |
| `.zcode`、`~/.zcode`、`AGENTS.md`（该档记忆文件名） | 另一兼容配置档的目录名与记忆文件名 | `packages/xx-style-settings/src/home.mjs:80-93` |
| `.codex-plugin`、`.agent-plugin`、`.zcode-plugin` | 其它插件清单目录名（只读扫描） | `packages/xx-style-settings/src/home.mjs:37` |

## 二、环境变量

| 兼容名 | 用途 | 代码位置 |
|---|---|---|
| `CLAUDE_CONFIG_DIR` | 兼容配置档的用户级根覆盖 | `packages/xx-style-settings/src/home.mjs:74`；`packages/xx-style/src/index.mjs:74` |
| `CLAUDE_CODE_DISABLE_CLAUDE_MDS` | 值为真时关闭兼容记忆聚合（硬关闸） | `packages/xx-style-memory/src/index.mjs:139` |
| `CLAUDE_CODE_GIT_BASH_PATH` | Git Bash 可执行文件路径（Windows 下 shell 型钩子运行用） | `packages/xx-style-hooks-compat/src/winbash.mjs:7,64,68,73,101`；`packages/xx-style-hooks-compat/src/runner.js:100` |
| `CLAUDE_PROJECT_DIR` | 传给钩子子进程的项目目录变量 | `packages/xx-style-hooks-compat/src/runner.js:112` |

插件自有（非兼容）环境变量：`AGENT_CONFIG_DIR`（自有软件根覆盖，`packages/xx-style-settings/src/home.mjs:60`）、`XX_STYLE_COMPAT_DIR`（配置档覆盖，`packages/xx-style-settings/src/home.mjs:33`）、`DSH_HOME`（本族状态目录）。

## 三、配置键旧名与记忆文件旧标记

| 兼容名 | 形态 | 代码位置 |
|---|---|---|
| `claudeConfigDir` | 插件配置旧键名 → 现值搬到 `compatConfigDir`，过渡期仍识别并打弃用日志 | `packages/xx-style-settings/src/home.mjs:561-564`；`packages/xx-style-settings/src/index.mjs:40` |
| `includeCcSources` | 插件配置旧键名 → 现值搬到 `includeCompatSources`，过渡期仍识别并打弃用日志 | `packages/xx-style-settings/src/home.mjs:561-564`；`packages/xx-style/src/defaults.mjs:112-121` |
| `<!-- dsh-cc-init:project-memory v1 -->` | 记忆文件旧生成标记（识别后重跑 init 就地换为新标记） | `packages/xx-style/src/init.mjs:21,63-69` |
| `<!-- dsh-cc-init: truncated at 200 lines; rerun with narrower scope -->` | 记忆文件旧截断标记（只用于是否已截断判定） | `packages/xx-style/src/init.mjs:27,30-32` |
| `cc-init-memory.md` | 记忆文件旧回落文件名（仅在新回落文件不存在时回读） | `packages/xx-style/src/init.mjs:37,86-89` |
| `.npmcache-ccinject` | 扫描仓库时跳过的缓存目录名 | `packages/xx-style/src/init.mjs:40` |

## 四、钩子事件名与字段名

钩子协议事件名按兼容格式保留，共 27 个名称（9 个已承载 + 18 个未覆盖名单）：

- 已承载 9 个：`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`PermissionRequest`、`Stop`、`SubagentStop`、`SubagentStart`、`SessionStart`、`SessionEnd` — `packages/xx-style-hooks-compat/src/meta.mjs:10-20,36-46`
- 未覆盖 18 个（`Notification`、`UserPromptSubmit`、`PreCompact`、`TeammateIdle`、`TaskCompleted`、`InstructionsLoaded`、`ConfigChange`、`WorktreeCreate`、`WorktreeRemove`、`Elicitation`、`ElicitationResult`、`PermissionDenied`、`PostCompact`、`PromptSubmit`、`ToolError`、`SessionResume`、`AgentStart`、`AgentStop`）— `packages/xx-style-hooks-compat/src/meta.mjs:52-75`
- 输入/输出字段名（如 `hook_event_name`、`tool_name`、`tool_input`、`tool_use_id`、`permissionDecision`、`additionalContext`、`last_assistant_message` 等）— `packages/xx-style-hooks-compat/src/input.mjs`、`meta.mjs:78-88`

## 五、内置命令名

`/init`、`/review`、`/clear`、`/compact` 四个内置命令保留通用命令名；其展开文本全部为本项目自行编写（`packages/xx-style-commands-skills/src/builtin.js`）。

## 六、格式兼容说明

以下为通用或兼容格式，不绑定特定权利方：`.mcp.json`（MCP 服务器配置，`packages/xx-style-settings/src/load.js:277-285,450,483`）、插件清单字段白名单（`name`/`version`/`description`/`author`/`license`/`keywords`/`commands`/`agents`/`skills`/`hooks`/`mcpServers`，`packages/xx-style-settings/src/load.js:304-317,319`）。

## 七、兼容枚举值

Config 工具与权限引擎对外接受/展示的取值集合，按兼容配置档的既有取值字面保留（名字与值集相同）。用户在设置里选的值能被原工具链原样读懂。

| 兼容枚举 | 取值 | 用途 | 代码位置 |
|---|---|---|---|
| 主题名 | `dark`、`light`、`light-daltonized`、`dark-daltonized`、`light-ansi`、`dark-ansi` | Config 工具 `theme` 设置项的合法取值 | `packages/xx-style-tools-extras/src/config-tool.mjs:18` |
| 编辑器模式 | `normal`、`vim` | Config 工具 `editorMode` 设置项的合法取值 | `packages/xx-style-tools-extras/src/config-tool.mjs:19` |
| 通知渠道 | `auto`、`iterm2`、`iterm2_with_bell`、`terminal_bell`、`kitty`、`ghostty`、`notifications_disabled` | Config 工具 `preferredNotifChannel` 设置项的合法取值；其中 `iterm2`、`kitty`、`ghostty` 是第三方终端模拟器的名字，仅作渠道标识 | `packages/xx-style-tools-extras/src/config-tool.mjs:20` |
| 协作代理模式 | `auto`、`tmux`、`in-process` | Config 工具 `teammateMode` 设置项的合法取值 | `packages/xx-style-tools-extras/src/config-tool.mjs:21` |
| 模型档位 | `sonnet`、`opus`、`haiku`、`inherit`、`default` | Config 工具模型回落选项的合法取值；前三个是第三方模型系列名，仅作档位标识，不指向也不包含任何模型 | `packages/xx-style-tools-extras/src/config-tool.mjs:22` |
| 权限模式名 | `acceptEdits`、`bypassPermissions`、`default`、`dontAsk`、`plan` | Config 工具 `permissions.defaultMode` 的合法取值，与权限引擎对外呈现的模式名同集 | `packages/xx-style-tools-extras/src/config-tool.mjs:23`；`packages/xx-style-permissions/src/modes.mjs:12` |
| 配置档取值 | `.agent_config`、`.claude`、`.zcode` | 配置项 `compatDir` 与环境变量 `XX_STYLE_COMPAT_DIR` 的三个合法档名 | `packages/xx-style-facade/README.md:160-166`；`packages/xx-style-settings/src/home.mjs:33` |

## 八、声明

上述兼容名与兼容枚举值仅作互操作与格式读取使用；这些名称的商标与权利归各自所有者。
