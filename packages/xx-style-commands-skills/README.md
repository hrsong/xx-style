# @howardsong/xx-style-commands-skills

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 斜杠命令直敲生效：`/init`、`/review`、你自己的 `兼容配置目录/commands/*.md` 命令与 `兼容配置目录/skills/` 技能，在 DSH 里都能用。

## 它能帮你做什么

`/` 开头就是命令：内置的 `/init`、`/review`，你自己写在 `兼容配置目录/commands/` 里的 markdown 命令，还有按目录组织的技能，在 DSH 里输入后都能得到响应。

本包接管这条输入链：

- 扫描用户级 `$DSH_HOME/.agent_config/commands/`（软件根）与项目级 `<项目>/<档名>/commands/`（选兼容配置档就是 `项目兼容配置目录/commands/`），文件名就是命令名，子目录用冒号做命名空间；
- 你敲 `/命令` 时，把命令展开成 prompt 送进模型（这是大多数命令的行为）；
- 少数需要在本地执行的命令，本包执行完再把结果回注给模型；
- 技能目录 `<项目>/<档名>/skills/<名字>/SKILL.md`（及软件根下的 `skills/`）注册成 DSH 技能，模型可以像调用工具一样调用。

没命中的输入（普通文本、不存在的 `/xxx`、子代理发来的消息）原样放行，不拦不改。

## 装完之后

装好并重启后：

- `/init` 会让模型走读仓库、在仓库根写出记忆文件；
- `/review` 会按你的要求审查改动（无参数时先列 PR，有参数时取详情与 diff）；
- 你自己的 `/命令` 直接敲，展开后的内容就是命令文件里写的 prompt；
- 技能出现在模型的技能面里（前提是宿主挂了技能服务，见「边界」）；
- `/clear`、`/compact` 这两个 DSH 里没有对应宿主能力的命令，不会假装执行——模型会收到一条说明，告诉你 DSH 里该怎么达到同样效果。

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

本包怎么用它：本包扫描软件根 `<软件根>/commands`、`<软件根>/skills` 与项目 `<项目>/<档名>/commands`、`<项目>/<档名>/skills`；**不读 兼容配置根目录、`~/.zcode`**。

默认全开，一般不用配。可调项：

| 项 | 默认 | 作用 |
|---|---|---|
| `enableSlash` | true | 是否接管斜杠直敲 |
| `enableSkills` | true | 是否注册技能目录 |
| `enableBuiltin` | true | 是否启用内置的 init / review / clear / compact |

命令文件格式跟兼容格式一致：文件名是命令名，可选 frontmatter 写 `description`、`argument-hint`，正文就是展开后送给模型的内容，支持 `$ARGUMENTS` 占位。

## 迁移（把别处的命令与技能带过来）

迁移必须有用户明确授权。两个入口：

- **首次进入的弹窗**：检测到 兼容配置根目录（或 `~/.zcode`）里有 `commands`、`skills` 等内容、且勾了「把 X 里现有的内容搬过来」→ 本包在**扫描 commands / skills 之前**把来源目录的 `commands/`、`skills/` **复制**到软件根 `$DSH_HOME/.agent_config/`。来源文件不动；不勾就不搬。
- **设置页换档**（如兼容配置档 → `.zcode`）时勾「迁移」→ 只搬**项目层**：把旧档 `<项目>/<旧档名>/commands`、`skills` 复制到新档 `<项目>/<新档名>/`。不碰软件根，也不碰他人根目录。

- **懒迁移**：勾选那一刻不搬文件，只在本套插件设置文件 `$DSH_HOME/.agent_config/settings.json` 记标识符；旧档文件保留（复制不是移动）。
- **不冲突直接搬**，搬过来的命令和技能立即进命令表/技能注册（需重载插件，见上）。
- **冲突由 AI 在对话中处理**：新档已有同名文件时不搬，登记进标识符的 `conflicts`。本包的 pre-step 监听器把冲突清单作为一条提醒消息送给模型（原消息不动，末尾追加；最多提醒 3 次，之后不再注），模型用 `ask_user_question` 向用户确认每个文件怎么处理，再用本包注册的 **`xx-style_migrate`** 工具执行：
  - `keep-new`：保留新档现有文件；
  - `overwrite`：用旧档覆盖（新档原文件先备份为 `<名>.before-migrate<扩展名>`）；
  - `keep-both`：两者并存（旧档另存为 `<名>.from-<旧档名><扩展名>`）。

  工具只接受清单里的文件标识，路径一律取登记记录（不信模型给的路径）。
- **settings 不迁移**：配置文件格式不兼容，本包不会创建或修改它们，需在新档手动重配。
- 搬运在每次扫描前触发（本包不按 `compatConfigDir` 注入态豁免；只有 `migrate:false` 显式关时不搬）。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-commands-skills');
```

`state` 为 `active` 说明处理器注册上了。

行为检查：在项目里建一个文件 `兼容配置目录/commands/hello.md`，正文写一行「请用一句话向我打招呼」，重启宿主，新开会话敲 `/hello`。预期：模型直接按这句话回答，而不是把 `/hello` 当普通文本。

## 边界

- 只内置 init / review / clear / compact 四个高频命令；兼容生态的上百个内置命令不做全量实现。
- 不执行 `!` 包裹的 shell 片段：命令正文里的这段会被保留但不运行。
- 不做命令市场、分发、安装与管理。
- 不改 DSH 的 Web 输入框（没有补全、没有高亮），只接管提交后的文本。
- 子代理发来的消息不按斜杠命令处理。
- 技能面依赖宿主提供技能服务：宿主没挂这项服务时技能不可用，斜杠命令不受影响。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
