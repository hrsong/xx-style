# @howardsong/xx-style-hooks-compat

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 让兼容风格的 hooks 在 DSH 里照常触发：还是你的脚本、还是 stdin 收 JSON、还是退出码决定放行还是拦。

## 它能帮你做什么

你给 `settings.json` 配过 hooks：工具执行前先过一道检查、会话开始时注入一段上下文、回合结束时决定要不要继续。本包让这些 hooks 在 DSH 里照常触发：事件发生时启动你的脚本，把事件数据以 JSON 从标准输入送进去，再用脚本的退出码和输出决定后面怎么走。你的脚本一行都不用改。

九类事件都有对应：工具执行前、工具执行后、工具执行失败、权限请求、回合结束、子代理开始、子代理结束、会话开始、会话结束。

## 装完之后

装好并重启后，你原来配的 hooks 会重新动起来：

- 工具执行前的 hook 返回 `exit 2`，那次工具调用会被拦下，模型看到的是你脚本写到 stderr 的文字；
- 工具执行后的 hook 可以改写结果或追加反馈；
- 会话开始时 hook 的输出会出现在会话首帧里；
- 回合结束时的 hook 可以让模型再跑一轮。

同一个事件上你可以继续配多个 hook，它们并行执行，结果按「拒绝 > 询问 > 允许」的顺序聚合。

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

本包怎么用它：本包消费 `@howardsong/xx-style-settings` 合并后的 `settings.hooks`，不自己读配置目录。

本包没有自己的配置文件——配置就是 `hooks` 键，写在软件根 `$DSH_HOME/.agent_config/settings.json` 或项目 `<项目>/<档名>/settings.json` 里，格式与兼容格式一致，原样保留：

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "Bash",
        "hooks": [
          { "type": "command", "command": "node ./hooks/check.js", "timeout": 30, "onError": "deny" }
        ]
      }
    ]
  }
}
```

字段支持情况：

| 字段 | 行为 |
|---|---|
| `command` | 支持，按 shell 执行 |
| `timeout` | 支持，单位秒，缺省 600 |
| `shell` | 支持，`powershell`/`pwsh` 走对应解释器，其余按系统默认 shell |
| `onError` | 本包扩展字段：`allow`（默认）或 `deny`，决定脚本崩溃/超时时是否升级为阻断 |
| `if` | **不执行**：带 `if` 的 hook 会被跳过并告警（权限规则请写到权限配置里） |
| `statusMessage` / `once` / `async` | 本期不承载，按同步执行处理 |

非命令型（prompt / agent / http / function）的 hook 会被跳过并告警。

## 迁移（切换配置档时把内容带过去）

本套插件支持在设置页切换配置档（如兼容配置档 → `.zcode`）时勾选「迁移」，以及在首次进入的弹窗里勾「把 X 里现有的内容搬过来」（默认不勾；勾了才把兼容配置根目录或 `~/.zcode` 的内容复制到软件根 `$DSH_HOME/.agent_config/`，来源文件不动）：只搬内容文件（agents / commands / skills / output-styles / 记忆文件），采用懒迁移（切换时只记标识符，各模块第一次扫描时才搬），不冲突直接搬，冲突不自动覆盖、由 AI 在对话中问用户后用 `xx-style_migrate` 工具处理。**settings 不迁移**——所以本包依赖的 `settings.json` 里的 `hooks` 段**不会**被带过去，需在新档手动重配。本包自身不触发搬运。详见 `@howardsong/xx-style-settings` 的 README。

## 怎么确认它在工作

打开 DSH 页面，按 F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-hooks-compat');
```

`state` 为 `active` 说明监听器注册上了。

行为检查：拿一个你原来就在用的 `PreToolUse` hook 来试。如果你手头没有，写一个最简单的脚本：读完标准输入，把一句固定文字打到 stderr，然后 `exit 2`。把它的路径配进上面的 `hooks` 块，重启宿主，新开会话让模型执行一次同类的工具调用。预期：调用被拦，模型看到的拒绝理由里有你那句固定文字。

## 边界

- 只承载命令型 hook，只接上文那九类事件。其余事件（如压缩前后、通知、用户提交提示等）本期不接。
- hook 想改工具参数（`updatedInput`）的，本版不支持：会以拒绝处理并给出修正建议，模型用正确参数重试。
- Stop 事件的「强制让模型继续」在 DSH 里是软引导，不是硬续跑——意图能到，强制力弱一些。
- Windows 上执行 `.sh` 需要 Git Bash。找不到 Git Bash 时不会杀宿主进程，而是告警并把这次 hook 按 `onError` 处理（默认只告警不阻断）。
- 几个字段是近似：转录路径为空、子代理事件的类型用 provider 名代替、会话结束的原因统一为 `other`。
- `hooks` 配置每次触发都重新读取，改完立即生效（不用重启）；Git Bash 的探测结果有缓存，`PATH` 或相关环境变量变化时自动重探。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
