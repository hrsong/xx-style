# 回退预案（`@howardsong/xx-style-facade`）

本文件写给两类读者：已经安装了 `@howardsong/xx-style-facade`、想退回安装前状态的用户，以及需要下架或替换坏版本的维护者。

先说清发布范围：xx-style 1.1.0 是首次公开发布，只发布到 npm 与 GitHub（仓库 `hrsong/xx-style`、标签 `v1.1.0`）；**这次发布不部署到任何正在运行的环境**，也不改动你机器上已有的 DSH 安装。

下文 `<ver>` 指出问题的版本号（首发为 `1.1.0`）；`<name>` 指你安装时使用的 profile 名称（示例里写 `web`），请按实际替换。

## 一、已安装的用户：卸载并回到安装前

在安装它的同一个 profile 上移除入口包：

```powershell
dsh plugin --profile <name> remove @howardsong/xx-style-facade
```

然后重启 DSH（`dsh --profile <name>`），新的插件层才会撤销。如果你的 profile 还单独装过 `@howardsong/xx-style-workflows` 这一层，也请单独移除它。

移除插件不会删除 `$DSH_HOME/.agent_config/` 下已有的配置与记忆文件。要完整回到安装前的状态，请用**安装前备份的 profile 或整个 `DSH_HOME`** 恢复：首次发布没有更早的公开版本可以切回，安装前备份就是唯一的回退基线。

- 建议在安装任何插件之前先备份：至少复制一份 `$DSH_HOME/profiles/<name>/`，更稳妥的是整个 `$DSH_HOME`。
- 恢复时先退出 DSH，把当前目录另存一份，再用备份覆盖回原位置，最后重新启动 DSH。恢复会把安装之后在该目录里做的其它改动一并盖回备份时刻，所以先另存当前状态。
- 只想撤销插件本身、保留之后改过的配置时，只做上面的 `remove` 并重启即可，不必动备份。

## 二、维护者：npm 上的坏版本

### 发布后 24 小时内：下架

npm 只允许在发布后 24 小时内下架某个版本：

```powershell
npm unpublish @howardsong/xx-style-facade@<ver>
```

整包下架（或包里只有这一个版本而下架它）之后，**24 小时内同一个包名不能重新发布**。下架需要该包的维护者权限；如果账号启用了双因素认证而命令行返回 403，由账号持有人在 npmjs.com 的包设置页面完成同样的删除。

### 超过 24 小时：标记弃用并尽快发补丁版

不能再下架时，把坏版本标记为弃用，让后来安装的人看到警告，并发布修复后的补丁版，让默认安装指向补丁版：

```powershell
npm deprecate @howardsong/xx-style-facade@<ver> "此版本存在问题，请改用修复后的补丁版"
```

### 复核：不能只看命令返回值

命令行返回成功（退出码 0）不可全信，必须直接向 registry 复核：

1. **元数据**：对首次发布的唯一版本，整包下架后 `GET https://registry.npmjs.org/@howardsong%2Fxx-style-facade` 应为 HTTP 404（响应体 `{"error":"Not found"}`）。如果还有其它版本，元数据可能仍返回 200，但 `versions` 里不能再出现 `<ver>`，`dist-tags.latest` 不得再指向它。
2. **tarball**：直接请求该版本的压缩包地址，`HEAD` 应为 HTTP 404：`https://registry.npmjs.org/@howardsong/xx-style-facade/-/xx-style-facade-<ver>.tgz`。

PowerShell 复核示例：

```powershell
# 元数据状态码（整包下架后应为 404）
curl.exe -sS -o NUL -w "%{http_code}`n" -H "cache-control: no-cache" "https://registry.npmjs.org/@howardsong%2Fxx-style-facade"
# tarball 的 HEAD 状态码（应为 404）
curl.exe -sSI -H "cache-control: no-cache" "https://registry.npmjs.org/@howardsong/xx-style-facade/-/xx-style-facade-<ver>.tgz" | Select-Object -First 1
# 默认标签（latest 不应指向坏版本）
curl.exe -sS -H "cache-control: no-cache" "https://registry.npmjs.org/-/package/@howardsong%2Fxx-style-facade/dist-tags"
```

registry 前面的公共镜像有同步延迟，复核通过后镜像里仍可能残留旧内容一段时间；已经下载到别人本机或缓存里的压缩包无法收回。

## 三、维护者：GitHub 源码、标签与 Release

只撤掉发布标记（代码树本身保留）：

- 删远端标签：`git push origin :refs/tags/v1.1.0`（把 `v1.1.0` 换成出问题的版本标签）。
- 删对应的 Release：在仓库的 Releases 页面删除，或调用 GitHub API `DELETE /repos/hrsong/xx-style/releases/<release-id>`（需管理员权限）。

如果公开仓里的内容本身不能保留：

- 把仓库改为私有，或删除仓库；
- 或者修好内容后重写历史、强制推送回 main，再按新提交重建标签：先 `git push origin main --force`，再推送新标签。

动手前先在本地留一份完整备份：

```powershell
git bundle create xx-style-backup.bundle --all
git bundle verify xx-style-backup.bundle
```

边界：删标签、删 Release、改私有随时可以做，但已经被人 clone、fork 或镜像的内容收不回来；强制推送会改写提交与标签的标识，协作者必须重新拉取。首次发布没有更早的公开版本，源码的回退基线就是「不公开」（改私有或删除）或修正后的干净提交。

## 四、处置顺序

1. 确认是坏版本后：先 `npm deprecate` 提醒后来者；仍在 24 小时窗口内且确实需要下架时，再执行 `npm unpublish`。随后发布修复后的补丁版，让 `latest` 指向补丁版。
2. 同步处理 GitHub：删对应标签与 Release；只有内容本身有问题时才改私有或重写历史。
3. 告知已安装的用户按第一节移除入口包并重启；要完整回到安装前状态的，用安装前备份恢复。
4. 每一步都按上面的复核方法留结果，不以命令返回码作为完成依据。
