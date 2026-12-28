# @howardsong/xx-style-permissions

> **非官方声明**：本项目为独立开源项目，与所适配的任何外部工具及其权利方均无关联，也未获其认可或授权；文中出现的产品名称与配置格式仅用于说明兼容与互操作对象。

> 把兼容配置的权限规则接到 DSH：deny / allow 照旧生效，plan 模式照样只读。审批交宿主原生机制；本包只按规则在工具执行前判定放行、拒绝或交给宿主，不自弹审批卡。另有一项**默认关闭**的可选功能「默认档自动许可」（见下文），开启后它会替用户点下宿主审批卡的「允许」。

## 它能帮你做什么

本包把 `settings.json` 里的规则（allow / deny / ask）和五种权限模式编译成工具执行前的判定：每次工具调用先过一遍你的规则，命中 deny 就拒绝，其余没有规则命中的调用原样交给宿主（宿主策略 `ask` 就出官方审批卡，`never` 就由宿主处理）。规则来自你的配置文件，不额外写一份。你可以用它给工具划界限，例如让 `rm` 一律拒绝、某些目录只读。

判定顺序照兼容格式的语义，有两处容易误解：内容级 deny 先于工具级 allow（所以 `allow: ["Bash"]` 加 `deny: ["Bash(rm:*)"]` 时 `rm` 仍然被拒）；工具级 ask 会短路内容级 allow。另外 `dontAsk` 模式下没有预先允许规则的调用一律拒绝。

## 装完之后

装好并重启后，你原有的权限配置开始有约束力：

- deny 规则命中时，工具直接不执行，模型拿到拒绝原因；
- ask 规则命中时，不被后面的 allow 规则放过，交给宿主审批；
- `acceptEdits` 模式下，工作目录内的编辑自动放行；
- plan 模式下，写工具与 shell 命令被拦住，只读操作照常。

规则改动在每次工具调用时重新读取，收紧或放开都是下一次调用就生效；只有 `defaultMode` 的会话内改动不热生效（模式状态机在会话里存着）。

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

本包怎么用它：本包不直读配置目录，全部由 `@howardsong/xx-style-settings` 合并后的配置驱动。`~/` 路径规则的根与 `~` 展开永远是操作系统用户 home（不随档走）；自动编辑的危险目录保护把 `.agent_config` 与兼容配置档 同等对待。

规则写在 settings 配置里（软件根 `$DSH_HOME/.agent_config/settings.json` 或项目 `<项目>/<档名>/settings.json`，格式与兼容格式一致），本包不另设配置文件：

```json
{
  "permissions": {
    "defaultMode": "default",
    "deny": ["Bash(rm:*)", "Read(./secrets/**)"],
    "ask": ["Bash(git push:*)"],
    "allow": ["Bash(npm run test:*)", "Edit(./src/**)"]
  }
}
```

- 规则形态：`Tool`、`Tool(说明)`，MCP 工具用 `mcp__服务器__工具`。
- 模式五值：`default`、`acceptEdits`、`bypassPermissions`、`dontAsk`、`plan`；初值取 `permissions.defaultMode`。
- 权限规则的语法校验由配置读取模块统一做：写错的规则会被丢弃。被丢弃的 deny 规则等于不生效，改完用下面「怎么确认它在工作」的行为检查验一遍最稳。

### 文档写盘闸（docGuard）

两条检查，都只作用于写文件的工具（`write` / `edit` / `apply_patch` / `NotebookEdit`）；判定过程出错时一律放行并记一条警告（不会因此阻塞写入）；xx-style 总急停标志 `xx-style.disabled` 存在时整体跳过：

1. **产品仓库用语检查**：会话所在仓库根有 `xx-style.repo.json`（或 `.agent_config/repo.json`）声明 `"role": "product"` 时，写入的**新增内容**（`edit` 只看 `new_string`、`write` 看全文、`apply_patch` 只看 `+` 行）命中词表 → 拒绝，并给出两条出路（到开发仓库的 `reports/` 里记录，或改成适合产品仓库的措辞后重发）。已有文本不算改写理由。`role: "dev"` 或未声明时不检查。
2. **永久文档写权保护**：子代理会话（会话头 `origin === 'subagent'`；侧栏对话、rewind 与普通 fork 不算子代理会话，不受限；`origin` 缺席时一律按主会话放行并记一条警告）写「永久文档」→ 拒绝（永久文档只允许用户与主会话写，子代理会话只读）；主会话不受限。放行的唯一方式：本会话**最近一条**用户消息里出现一行纯文本 `doc-write-grant: <相对仓库根的路径>`（不加 Markdown 标记；内容块数组取其中文本块）——下一条消息不含该行即失效。来源为用户本人不校验发送方；来源为代理转发（agent-message）时，发送方会话必须是本会话的 parentSession（父会话），兄弟子代理会话代授无效。`apply_patch` 操作头前的空格/Tab、路径的 Windows 扩展前缀（`\\?\`）与首尾引号都在比对前剥掉。`apply_patch` 的目标从补丁正文的 Add/Update/Delete/Move to 四种头解析，任一命中即拒绝。永久文档清单的取法：`.claude/doc-tree.json` 的 `permanent` > `docs/DOC_BOOK.md` §四表「正典路径」列 > 通用路标兜底；清单按**会话所在仓**取，不按文件所在仓。

配置（settings 顶层 `docGuard` 键，优先级高于插件配置里的同名键）：

```json
{
  "docGuard": {
    "enabled": true,
    "productRepo": true,
    "permanentWrite": true,
    "words": ["某个开发仓库特有的代号", "内部批次名-"]
  }
}
```

- `words` 形态三选一：字符串数组（子串匹配）、正则字符串、正则对象。**本包不预置任何词条**——产品仓库里本来就要写的词不该被拦；不配 `words` 则第 1 条检查关闭（第 2 条照常）。
- 三个开关都可单独关；`enabled: false` 整体关闭。
- 可观察接口：服务 `xx-style.permissions` 的 `docGuardSnapshot()`（各会话已授权路径）与 `docGuardJudge(call, { workdir, session })`（单次判定直调）。

### 默认档自动许可（autoApprove，默认关闭）

DSH 的默认档「工作区内修改」= 文件沙箱 `workspace-write` + 审批 `ask`。在 Windows 上，宿主用受限令牌跑命令：WSL、需要命名管道的包管理器脚本（`npm run …` 的 ps1 包装）、用系统证书库的 HTTPS 客户端（`Invoke-WebRequest` / `curl.exe`）在受限令牌下会直接失败；模型只能显式带 `sandbox_permissions: "danger-full-access"` + `justification` 申请升级，再由审批卡问用户。**本功能默认关闭**；显式开启后，本包在默认档下做两件事：

1. **白名单自动许可**：模型发出上述升级请求时，本包作为宿主审批 waterfall `approval/request` 的应答者（prepend，先于官方审批卡）核白名单——命中即替用户点「允许」（返回 `allowed-once`）；**这一次调用会以完全权限（`danger-full-access`）执行**，不是只放开某一项系统资源。不命中一律交回宿主原生审批（Web 弹窗问用户；headless 无应答者时照旧拒绝）。
2. **两步法重试提示**：白名单命令以普通方式调用却被沙箱挡住时，本包在工具结果后追加一条提示，告诉模型把同一条命令原样重试一次并带上 `sandbox_permissions: "danger-full-access"` + `justification`——那一次升级请求会被第 1 条当场自动许可。

**如何开启**（settings 顶层或插件配置 `autoApprove`，settings 优先）：

```json
{ "autoApprove": true }
```

或按类别：`{ "autoApprove": { "enabled": true, "wsl": true, "pipe": true, "https": true } }`。关闭：省略（即默认）、`"autoApprove": false` 或 `{ "enabled": false }`；也可只关某一类（`wsl` / `pipe` / `https` 置 `false`）。急停标志命中时同样不自动许可。

白名单（**保守、可静态判定、判不了一律不放**；判定根只认**会话工作区**——`workdir` 参数解析后落在会话工作区外的调用不提示、不认领）：

- **WSL 只读**：`wsl [-d <发行版>] [-e] bash -lc '<命令>'`，内层只由只读命令（`echo/ls/cat/head/tail/grep/wc/pwd/stat/…`、`command -v <名>`）组成；以及 `wsl --status` / `wsl -l -v` 等状态查询。
- **WSL 只写工作区内**：内层 `touch` / `mkdir -p` / `tee` / `>` `>>` 重定向的写目标经 `/mnt/<盘>/…` 映射（或相对路径解析）后**全部**落在当前工作区内；任何 `$` 展开、反引号、子 shell、通配符、未知命令（如 `docker`、`rm`、`mv`、`chmod`、`bash -c`、`python`、`eval`、`find`）都不放。
- **包管理器脚本（命名管道类）**：`npm` / `pnpm` / `yarn` 的 `run <脚本>`、`test`、`start`，且脚本名须在工作区 `package.json` 的 `scripts` 里定义；不得带 shell 连接符/重定向/额外参数。
- **只读 HTTPS**：`Invoke-WebRequest` / `iwr` / `Invoke-RestMethod` / `irm` 的 GET/HEAD 极简形态（仅 `-Uri https://…`、`-UseBasicParsing`、`-TimeoutSec`、`-MaximumRedirection`、`-Method Get|Head`，可包在只回显错误消息的 `try/catch` 里）；`curl.exe` 的只读 GET/HEAD 形态（仅 `-s/-S/-L/-I/-m`、`-o NUL` 等无害开关；`-w` 的格式串只许 `%{http_code}` `%{content_type}` `%{size_download}` `%{time_total}` `%{url_effective}` 与字母/数字/空格/`= , ; - _ . ( ) [ ]`）。`-OutFile`、`-o <文件>`、`--output-dir`、`-O`、`-D`、`-c`、`-T`、`-F`、`-d`、`-K`、`-X POST`、`-w "%output{…}"` 等任何写盘/上传/指定请求体形态一律不放。

**永不自动许可**：只读档（`read-only`）下任何操作；写工作区外（含经 WSL 写工作区外、以及把 `workdir` 指到会话工作区外再写相对路径）；删除/移动/改权限；未知命令与裸解释器；非 `pwsh` 工具；原生文件工具（`write`/`edit`/`apply_patch`）的升级请求；来自远程主机的升级请求；与发起调用的会话不一致的审批请求。完全权限档下宿主不分发审批，本包不介入。

- **审计**：每笔自动许可向 `$DSH_HOME/xx-style/evidence/auto-approve.jsonl`（未设 `DSH_HOME` 时 `~/.dsh/xx-style/evidence/auto-approve.jsonl`，不写用户工作区）追加一行 JSON：时间、会话 id、callId、类别、原命令、justification、档位（`standingMode: workspace-write` → `escalatedTo: danger-full-access`）、结果 `allowed-once`。**命令与 justification 原文入档**（URL 查询串里若有令牌会原样落盘）。审计写失败时不自动许可（fail-closed）。`autoApprove.auditFile` 可改审计路径（测试/自定义用）。
- **已知限制（开启前请知情，因此默认关闭）**：
  1. **模型可以自己写 `package.json` 脚本再以 `npm run <脚本>` 被自动许可**——白名单只核脚本名在 `package.json` 里定义，不审脚本内容，而默认档本就允许模型改写工作区文件。因此**不建议在不受信任的仓库里开启**；若开启，建议至少把 `pipe` 类关掉（`{ "enabled": true, "pipe": false }`）。
  2. **工作区内指向外部的符号链接 / 目录联接（junction）会被跟随**：WSL 写路径按字面路径判定，未做 realpath 解析，经链接写到工作区外的文件不会被拦。
  3. WSL 内层是 Linux 进程，Windows ACL 管不到它；只读 HTTPS 仍会发起真实网络请求，且可访问任意 https 主机（含内网地址）——网络本就不在宿主默认档沙箱范围内。
- 可观察接口：服务 `xx-style.permissions` 的 `autoApprovePolicy(workdir)`（当前生效策略）。

## 迁移（切换配置档时把内容带过去）

本套插件支持在设置页切换配置档（如兼容配置档 → `.zcode`）时勾选「迁移」，以及在首次进入的弹窗里勾「把 X 里现有的内容搬过来」（默认不勾；勾了才把兼容配置根目录或 `~/.zcode` 的内容复制到软件根 `$DSH_HOME/.agent_config/`，来源文件不动）：只搬内容文件（agents / commands / skills / output-styles / 记忆文件），采用懒迁移（切换时只记标识符，各模块第一次扫描时才搬），不冲突直接搬，冲突不自动覆盖、由 AI 在对话中问用户后用 `xx-style_migrate` 工具处理。**settings 不迁移**——所以本包编译的 `permissions` 规则（各层 `settings.json`）**不会**被带过去，需在新档手动重配。本包自身不触发搬运。详见 `@howardsong/xx-style-settings` 的 README。

## 怎么确认它在工作

打开 DSH 页面，F12 打开控制台：

```js
const s = await fetch('/api/xx-style/status', { method: 'POST' }).then(r => r.json());
s.data.family.entries.find(e => e.pkg === '@howardsong/xx-style-permissions');
```

`state` 为 `active` 说明判定监听器注册上了。

行为检查：在项目 `兼容配置目录/settings.json` 的 `permissions.deny` 里加一条 `Bash(rm:*)`，重启宿主，新开会话让模型删一个无害文件。预期：命令被拒。再把这条挪到 `permissions.ask` 再试，预期：宿主原生审批卡出现（不是 xx 自己的卡）；宿主策略为 `never` 的会话里则由宿主直接处理、本包不拦。

## 审批

审批交宿主原生机制；本包只按规则判定，不自弹审批卡。具体：

- 本包**不产 `ask` 决策**、不自弹审批卡、不提供「允许一次 / 始终允许（本对话） / 始终允许（本工作区） / 拒绝」四键、不记「记住规则」、不写 `settings.local.json`、不认领宿主的 `approval/request`。
- 显式 ask 规则命中、安全前置询问、模式默认无规则时一律**交宿主**：返回 `decision=null`（表示由宿主决定），宿主策略为 `ask` 时出官方审批卡、为 `never` 时由宿主自行处理。
- 显式 `ask` 规则仍然有效——命中即短路后面的 `allow` 规则（你要求「这条必须问」，allow 不得越过），只是询问的人换成宿主。
- `bypassPermissions` 模式下，`env curl` / `sudo curl` 这类带包装命令的调用，只要内层是 deny 规则里显式写过的命令名，一律拒绝：bypass 下宿主不审批，没有可问的对象。
- 以下保护同样保留：主会话有活跃子代理运行期间，改动本会话已经写过的文件会被拒绝；`plan` 模式下只读限制；急停双通道；与宿主策略对齐。

## 边界

- 只判 DSH 能看见的工具调用；插件绕开工具直接做的事，本包管不到。
- Bash 命令按文本解析（引号、反引号感知的拆分），不做语法树分析。含命令替换、子 shell、heredoc 的复杂命令会被判为「不可靠」：`bypassPermissions` 模式直接拒，其余模式交宿主审批。
- `bash -c "…"`、`python -c` 这类字符串内层的命令不会逐条比对规则——这与兼容格式的前缀匹配限制一致，不是本包额外放宽的。
- 包装词（`env`、`sudo`、`xargs` 等）不会绕过 deny 名单，但内置的兜底检查只认你规则里显式写过的命令名，不猜全表。
- WebFetch 的域名规则是精确比对，子域不继承；端口与路径不参与比较。
- 不读系统注册表 / plist 里的企业策略；不做符号链接的双路径检查。
- plan 模式下 shell 面全部拦住（不做只读命令分类）。
- 子代理的工具白名单只收紧不放宽，交给子代理模块执行。

## 文档

- 整套安装、急停与卸载：`@howardsong/xx-style-facade` 的 README。
- 本包源码随 npm 包分发，位于包内 `src/` 目录。

## 许可

本包以 MIT + 非商用限制（MIT-NC） 授权，见同目录 [LICENSE](./LICENSE)；第三方来源与致谢见 [NOTICE](./NOTICE)。
