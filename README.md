# xx-style

xx-style 是一套面向 DeepSeek Harness（DSH）的开源插件族：让你的 DSH 读懂并沿用已有的兼容配置（权限规则、hooks、项目记忆、斜杠命令与技能、输出样式、子代理、MCP 服务器），再为助手加上做事风格、角色分工与工作流能力。

本仓库是一个 pnpm monorepo，共 **12 个包**：1 个入口包 `@howardsong/xx-style-facade` 和 11 个子包。

## 怎么装

前提：DSH `>=0.2.2-rc.5 <0.4.0-0`、Node.js `>=20`、`pnpm` 在 `PATH` 中（`dsh plugin` 会把包操作交给 pnpm）。然后执行一条命令：

```powershell
dsh plugin --profile web add @howardsong/xx-style-facade
```

把 `web` 换成你要安装的 profile 名称（例如网页界面使用的 profile）。入口包内含全部 11 个子包，装这一个包就带齐整套，不需要逐个安装。装完重启 DSH（`dsh --profile web`）。

启动时，入口包会按依赖顺序装载其中 10 个功能模块；第 11 个 `@howardsong/xx-style-workflows` 随包附带但默认关闭（1.2.0 版暂不支持单独启用；见它的 README）。装好后第一次进入 DSH 网页界面，会弹出「选择配置档」对话框，在 `.claude`、`.zcode`、`.agent_config` 中选一项并确认即可开始使用。完整的上手步骤、状态确认、急停方法与数据路径见 [入口包 README](packages/xx-style-facade/README.md)（[English](packages/xx-style-facade/README.en.md)）。

## 怎么用：12 个包一览

| 包 | 它为你做什么 | 文档 |
|---|---|---|
| `@howardsong/xx-style-facade` | 入口包：一条命令带齐全部子包，按序装载 10 个功能模块，提供只读状态端点、急停开关和设置页的「XX_STYLE 配置档」入口。 | [README](packages/xx-style-facade/README.md) · [English](packages/xx-style-facade/README.en.md) |
| `@howardsong/xx-style-settings` | 读取所选配置档的分层设置（用户、项目、本地、企业策略）、`.mcp.json` 与插件清单，整理成统一配置。 | [README](packages/xx-style-settings/README.md) |
| `@howardsong/xx-style-permissions` | 让 `allow` / `deny` / `ask` 权限规则与各种权限模式在 DSH 生效，例如拦截被拒绝的工具调用、让 `plan` 模式保持只读。 | [README](packages/xx-style-permissions/README.md) |
| `@howardsong/xx-style-commands-skills` | 发现你的自定义命令与技能，注册进 DSH，在对话里输入 `/命令` 即可调用。 | [README](packages/xx-style-commands-skills/README.md) |
| `@howardsong/xx-style-hooks-compat` | 把配置里的 shell 命令型 hooks 接到 DSH 的事件上，让脚本在对应时机运行。 | [README](packages/xx-style-hooks-compat/README.md) |
| `@howardsong/xx-style-memory` | 把用户级、项目级的多层记忆文件汇总并带进上下文，支持 `@include` 且防止循环引入。 | [README](packages/xx-style-memory/README.md) |
| `@howardsong/xx-style-output-styles` | 按设置选用你定义的输出样式，并把它带进系统提示。 | [README](packages/xx-style-output-styles/README.md) |
| `@howardsong/xx-style-agents` | 把 `agents/*.md` 里的定义编译成 DSH 子代理预设（提示词、工具范围、模型），自带 11 个预制角色，如实现、评审、测试与发版检查。 | [README](packages/xx-style-agents/README.md) |
| `@howardsong/xx-style-tools-extras` | 补齐 DSH 没有、兼容工作流常用的工具，例如 `NotebookEdit`、工作树工具、`SendUserMessage`、`Config` 与 `StructuredOutput`。 | [README](packages/xx-style-tools-extras/README.md) |
| `@howardsong/xx-style-mcp` | 读取配置里的 MCP 服务器，通过本地 stdio 连接并把它们的工具注册进 DSH。 | [README](packages/xx-style-mcp/README.md) |
| `@howardsong/xx-style` | 核心模块：把做事风格、主线、愿望、问题清单、目标树与收尾提醒带进对话，并负责子代理协作的辅助记录。 | [README](packages/xx-style/README.md) |
| `@howardsong/xx-style-workflows` | 可选的工作流工具：按模板把调查、评审、实现、验收分派给不同角色的子代理并汇成一个结果信封，也可记录项目检查点。默认关闭；1.2.0 版暂不支持单独启用。 | [README](packages/xx-style-workflows/README.md) |

## 仓库结构

```
xx-style/
├─ packages/             12 个包：入口包与 11 个子包（见上表）
├─ COMPAT.md             为兼容而保留的名称清单与第三方声明
├─ LICENSE               MIT + 非商用限制（MIT-NC） 许可正文
├─ package.json          pnpm workspace 根清单
└─ pnpm-workspace.yaml   workspace 包路径（packages/*）
```

## 开发

公开仓库是一份 pnpm workspace 源码树。需要 Node.js 20 或更高版本，以及 pnpm；克隆后在仓库根目录安装依赖：

```powershell
pnpm install
```

测试套件与仓库级维护脚本不随公开仓库分发，因此这里不列出测试命令；仓库内只包含各包的源码与随包文档。

## 许可

本项目以 MIT + 非商用限制（MIT-NC） 授权，许可正文见 [LICENSE](./LICENSE)。各包目录下的 `NOTICE` 列明该包的来源、版权与致谢；[COMPAT.md](./COMPAT.md) 列出为兼容而保留的名称与第三方商标归属。

**非官方声明**：xx-style 是独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。
