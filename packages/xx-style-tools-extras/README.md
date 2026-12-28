# @howardsong/xx-style-tools-extras

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 补齐 DSH 缺、兼容风格工作流常用的工具：笔记本编辑、worktree 进出、发送消息、改配置。

## 它能帮你做什么

兼容配置的工作流常用一批 DSH 没有的工具。本包把它们注册进 DSH，让你在 DSH 里也能：定点改 Jupyter 笔记本（`.ipynb` 是 JSON，手改容易弄坏格式）、开一个隔离的 worktree（并行任务互不踩文件）、让模型把一条消息单独呈现给你、让它读写兼容配置。工具的 schema 与执行语义按兼容配置的对应工具对齐：

| 工具 | 能做什么 |
|---|---|
| NotebookEdit | 按单元格替换 / 插入 / 删除 `.ipynb` 内容，会清掉过期的输出与执行计数 |
| EnterWorktree | 建一个隔离工作树，返回它的路径（git 仓库内） |
| ExitWorktree | 保留或删除工作树，删除前先做安全检查 |
| SendUserMessage | 让模型单独给你发一条消息，支持附件路径解析 |
| Config | 读写兼容配置（16 个常用设置项） |

另外三个默认不注册、需要显式打开：计划模式的两个入口/出口工具（等权限模块的 plan 能力接入）与结构化输出工具。

## 装完之后

装好并重启后，模型的工具面里多出上面这几个。实际体验：

- 让你改笔记本里的某个单元格，模型能定点改，不会把整个文件写坏；
- 让你在一个独立的 worktree 里改代码，模型会建好并返回路径（见「边界」：会话目录不会自动切）；
- 让模型「把结果单独告诉我」，消息会作为工具结果呈现给你；
- 让模型读某项兼容配置设置，它能直接读到并回答。

工具都带副作用声明（是否只读、是否有破坏性、能否并发），权限模块据此决定放行还是询问。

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

本包怎么用它：Config 工具的全局 state 文件 = `<软件根>/state.json`（三档同一软件根；兼容配置档会回退读取 `<软件根>/.config.json`）；settings 的读写位是软件根 `$DSH_HOME/.agent_config/settings.json` 与 `<项目>/<档名>/settings*.json`，**不读写兼容配置根目录、全局配置文件**。

默认注册五个非门控工具（NotebookEdit、EnterWorktree、ExitWorktree、SendUserMessage、Config）。可调项：

| 项 | 默认 | 作用 |
|---|---|---|
| `tools` | 上面五个 | 只注册列表里的工具 |
| `planToolsEnabled` | false | 注册 EnterPlanMode / ExitPlanMode（需权限模块的 plan 能力） |
| `structuredOutput` | false | 注册结构化输出工具（透传版） |

单个工具注册失败只跳过它并告警，不影响其它工具。

NotebookEdit 按会话身份决定是否出现：某个会话如果连宿主的 `write`、`edit` 都看不到（只读席，例如评审席、侦察席），那它也看不到 NotebookEdit——NotebookEdit 同样是真写盘的工具（改写 `.ipynb`）。能看到 `write` 或 `edit` 的会话不受影响。判断不出来时按能看到处理（不让请求卡住）。

## 迁移（切换配置档时把内容带过去）

本套插件支持在设置页切换配置档（如兼容配置档 → `.zcode`）时勾选「迁移」，以及在首次进入的弹窗里勾「把 X 里现有的内容搬过来」（默认不勾；勾了才把兼容配置根目录或 `~/.zcode` 的内容复制到软件根 `$DSH_HOME/.agent_config/`，来源文件不动）：只搬内容文件（agents / commands / skills / output-styles / 记忆文件），采用懒迁移（切换时只记标识符，各模块第一次扫描时才搬），不冲突直接搬，冲突不自动覆盖、由 AI 在对话中问用户后用 `xx-style_migrate` 工具处理（该工具由同套插件的命令/技能模块 `@howardsong/xx-style-commands-skills` 注册，不在本包）。**settings 不迁移**，需在新档手动重配。本包自身不触发搬运。详见 `@howardsong/xx-style-settings` 的 README。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-tools-extras');
```

`state` 为 `active` 说明注册面上去了。

行为检查：准备一个含两个单元格的 `.ipynb`，让模型「把第一个单元格的内容改成 X」。预期：文件结构完好，只有那个单元格变了，其余单元格与格式不动。或者更简单：让模型调用 Config 读一个你能核对的设置项，看返回的值对不对。

## 边界

- worktree 只在 git 仓库里可用；不是 git 仓库会直接报错。DSH 插件改不了宿主会话的工作目录，所以创建后只返回路径并明确告知「你需要自己切过去」。
- ExitWorktree 删除前做两道检查：查不清状态或有未提交改动时拒绝删除（宁可拒也不误删）。保留模式只清会话态，工作树留在盘上。
- plan 模式的两个工具目前是占位：调用会返回明确错误，不假装成功。要等权限模块的 plan 能力接入。
- 结构化输出默认不注册：DSH 没有按请求注入 schema 的通道，开启后只做最小必填校验。
- 附件上传不做（本地路径解析照做）。
- Config 写文件后下次会话生效；能即时改变界面状态的通道不可达。
- 只补 DSH 缺的工具；宿主已有的工具（读、写、编辑、Bash、搜索、Web 等）一律不重写。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
