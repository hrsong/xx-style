# @howardsong/xx-style-output-styles

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 输出样式在 DSH 里生效：deep、guide 以及你自己的样式文件，按 `outputStyle` 设置注入。`outputStyle` 的值按样式表里的 name 明文匹配，不做别名转换。

## 它能帮你做什么

输出样式不是主题色，而是对回答方式的整体约束：deep 会在写代码前后给你讲解，guide 会把设计决策交回给你、让你动手。本包让 `outputStyle` 在 DSH 里生效，把选中的样式做成系统提示里的一段：

- 扫描样式目录：企业托管的（仅兼容配置档）、用户级 `$DSH_HOME/.agent_config/output-styles/`（软件根）、项目里从当前目录向上到 git 根的 `<档名>/output-styles/`；
- 解析样式文件的 frontmatter（`name`、`description`）与正文；
- 读 `settings.json` 的 `outputStyle` 键，决定当前用哪一个；
- 把选中样式的正文作为一段提示注入，并放在靠前的位置。

内置 deep 与 guide 两套；缺省（`quick`）不注入任何样式段。

## 装完之后

装好并重启后：

- 设了 `"outputStyle": "deep"`，模型的回答会带讲解；
- 设成 `"guide"`，遇到设计决策时会停下来请你定，并给出待你补全的代码位置；
- 放一个自己的样式文件进去，设成它的名字就生效；
- 样式名称写错时不会崩：找不到这个样式就当作没有样式，不注入。

切换样式不用重启：下一次装配（下一轮）读设置，改了就生效。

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

本包怎么用它：本包读软件根 `<软件根>/output-styles` 与项目走链每一级的 `<目录>/<档名>/output-styles`；**不读 兼容配置根目录、`~/.zcode`**；企业托管样式层只有兼容配置档有。

活动样式来自配置文件：

```json
{ "outputStyle": "deep" }
```

自定义样式放在 `$DSH_HOME/.agent_config/output-styles/我的样式.md`（项目级则放 `<项目>/<档名>/output-styles/`，如 `项目兼容配置目录/output-styles/`），格式：

```markdown
---
name: 我的样式
description: 一句话说明这个样式让模型怎么回答
---

（这里是样式正文，会成为注入给模型的提示）
```

同名样式按 内置 → 用户（软件根）→ 项目 → 企业托管 的顺序合并，后者覆盖前者。

本包自己的可调项只有两个（高级用法）：`order`（段在系统提示里的位置，默认置顶）、`includeBuiltins`（是否带上内置的两套，默认带）。

## 迁移（把别处的样式带过来）

迁移必须有用户明确授权。两个入口：

- **首次进入的弹窗**：检测到 兼容配置根目录（或 `~/.zcode`）里有 `output-styles` 等内容、且勾了「把 X 里现有的内容搬过来」→ 本包在**扫描 output-styles 之前**把来源目录的 `output-styles/` **复制**到软件根 `$DSH_HOME/.agent_config/`。来源文件不动；不勾就不搬。
- **设置页换档**（如兼容配置档 → `.zcode`）时勾「迁移」→ 只搬**项目层**：把旧档 `<项目>/<旧档名>/output-styles/` 复制到新档 `<项目>/<新档名>/`。不碰软件根，也不碰他人根目录。

- **懒迁移**：勾选那一刻不搬文件，只在本套插件设置文件 `$DSH_HOME/.agent_config/settings.json` 记标识符；旧档文件保留（复制不是移动）。
- **不冲突直接搬**，搬过来的样式立即参与收集。**冲突不自动覆盖**：新档已有同名文件时不搬，登记进 `conflicts`，由本套插件命令/技能模块提醒模型，模型在对话中问用户后用 `xx-style_migrate` 工具处理（保留新档 / 用旧档覆盖 / 两者并存）。
- **settings 不迁移**：配置文件（含 `outputStyle` 这个活动样式设置）格式不兼容，本包不会创建或修改它们，需在新档手动重配。
- 搬运在每次扫描前触发（本包不按 `compatConfigDir` 注入态豁免；只有 `migrate:false` 显式关时不搬）。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-output-styles');
```

`state` 为 `active` 说明样式段注册上了。

行为检查：把 `"outputStyle"` 设成 `"deep"`，新开会话问一个技术问题。预期：回答里出现讲解性的说明块（样式规定的那几栏），而不是只有结论。再改回 `"quick"`，下一次回答应回到普通风格。

## 边界

- 只加一段提示，不改写宿主的身份描述，也不会摘掉宿主的编码指令段。兼容配置的样式会动这两处，DSH 插件层做不到——所以风格强度会弱一些。
- `keep-coding-instructions` 会被解析并存档，但不产生行为。
- 不做任何界面渲染：没有主题色、没有终端样式、没有面板。
- 插件携带的样式（插件清单里声明的样式目录）不支持，只扫用户级与项目级目录。
- frontmatter 只支持扁平的 `键: 值`，复杂 YAML 会被当成空。
- 条件样式（按路径生效）不存在这个面：一个 `outputStyle` 全局一个值。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
