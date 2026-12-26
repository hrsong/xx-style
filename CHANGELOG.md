# Changelog

本文件记录面向用户的功能与发布信息变化。格式参照 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [1.1.0] - 2026-12-26

### Added

- 入口包 `@howardsong/xx-style-facade`：一条命令安装整套 xx-style 插件；统一装载顺序与依赖校验、只读状态端点 `POST /api/xx-style/status`，以及放置或删除一个标志文件即可生效的急停开关。
- 配置与权限：按三种配置档读取四层 `settings`、`.mcp.json` 与插件清单；把 allow / deny / ask 规则与权限模式落到工具执行前判定；提供文档写盘守卫（产品仓洁净与子代理会话写永久文档控制）。
- 协议适配：兼容格式的 shell 子进程 hooks 适配为 DSH 进程内监听器；stdio MCP 客户端可连接 MCP 服务器并把其工具注册进 DSH。
- 记忆、输出样式、命令与技能：多层项目记忆聚合进系统提示；兼容 commands / skills 目录注册为 DSH 技能与斜杠入口；按活动样式注入输出样式段。
- 子代理预设：把 markdown agent 定义编译为 DSH 子代理预设，自带 11 个预置子代理角色；工具面只收紧不放宽，支持 `dispatchTargets` 与 `readAllow` 做运行期收窄。
- 做事风格与主线：把做事风格、主线、愿望、问题清单、目标树、项目记忆与闭环提醒带进系统提示，并含子代理派单规范。
- 工具补齐：NotebookEdit、工作树进出、结构化输出、Config 等工具，以及与之配套的权限判定。
- 项目级工作流骨架（默认关闭）：按仓库启用的检查点记录、带模板 runner 的 `workflow_run` 工具与内置工作流模板。
- 发布信息：全部包补齐 `repository`、`homepage`、`bugs`、`author`、`keywords` 元数据；入口包随附 `COMPAT.md` 兼容名清单；各包版本号统一为 `1.1.0`。

### Known limitations

- DSH 兼容范围为 `>=0.2.2-rc.5 <0.4.0-0`，更早版本未经验证。
- `@howardsong/xx-style-workflows` 随入口包分发，默认关闭；1.1.0 版暂不支持单独启用（详见它的 README）。
