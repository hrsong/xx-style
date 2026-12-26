// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-commands-skills/src/builtin.js — 内置命令高频子集与 DSH 可达性判定
 *
 * 内置命令适配：/compact、/clear、/init、/review 等逐个判 DSH 等价触发面是否可达，
 * 不可达的如实标『近似+skill 引导替代』，不假装做到。
 *
 * 行为面说明：
 *   - /init   = prompt 型：走读仓库后在工作目录根写出项目记忆文件；该命令忽略入参 args。
 *   - /review = prompt 型：经 gh 命令审查一个 PR（模板尾行是 $ARGUMENTS 占位，
 *               展开走 fillPlaceholders）。
 *   - /clear  = 宿主会话操作：清空对话历史。DSH 等价触发面判定=不可达：dsh-session 的 Session
 *               接口无插件可调用的 clear/清空 API；SessionStartSource 里的 'clear' 只是会话生命周期
 *               来源枚举，非插件可调操作。
 *   - /compact= 宿主压缩操作：compaction 由宿主内核发起（compaction/start、
 *               compaction/end 是会话日志 bracket 标记，非插件可订阅事件；插件层无压缩触发点）。
 *
 * 近似形态（如实，不假装执行）：clear/compact 直敲 → {kind:'enter'} 一条引导 prompt，让模型向用户
 * 说明该操作在 DSH 的替代路径（新会话 / 宿主压缩面）。该说明同时注册为技能（描述里写明不可达）。
 */

/**
 * /init 展开文本（自写流程与骨架，不沿用外部同产品文本）：
 *   1. 六步走读：摸清命令 → 读入口文档 → 顺调用链列模块 → 归纳约定 → 记可定位的坑 → 列文档入口；
 *   2. 产物五节（缺依据的节整节省略）：构建与检查 / 模块地图 / 项目约定 / 常见陷阱 / 文档索引；
 *   3. 目标文件：仓库根 AGENTS.md（仓库根已有项目记忆文件时在原文件上提修订，不另建第二份）；
 *   4. 写作约束：≤200 行、每条有出处、不列目录树、不写通用空话、同一件事只说一次。
 */
const INIT_PROMPT = `给当前仓库写一份项目记忆文件，放在仓库根，文件名 AGENTS.md。后续会话进入这个仓库时会先读它，所以每条内容都要让接手的人马上能用。

按下面的顺序做，每一步的依据都来自你本次真正打开过的文件：
1. 先摸清命令：从依赖清单的 scripts 里找出安装依赖、构建、静态检查、跑全量测试、单跑一条测试的写法，连同必需的参数与环境变量一起记下。
2. 再读入口：README、仓库里已有的说明或规则文件、持续集成配置，弄清维护者要求参与者遵守哪些约定。
3. 顺调用链列模块：从入口往里走几条主要路径，写明各个模块或顶层目录负责什么、彼此通过什么接口衔接、哪些状态可以放在哪里。
4. 归纳约定：只写从文档或代码能核实、新人不容易自己看出来的规则（版本要求、步骤顺序、命名与目录习惯）。
5. 记下陷阱：每条都要能指到具体文件、脚本或配置项，并说清踩到会发生什么。
6. 列文档入口：仓库已有主要文档的入口路径；没有就删掉这一节。

文件骨架（从上到下依次为这五节，某节在仓库里找不到依据就整节省略，不要留空标题）：
## 构建与检查
## 模块地图
## 项目约定
## 常见陷阱
## 文档索引

通用要求：
- 全文不超过 200 行。
- 每条都得有出处（本次打开过的文件）；仓库里查不到的内容不写。
- 不抄目录树，不写放之四海皆准的话，同一件事只讲一次。
- 如果仓库根已经有 AGENTS.md（或兼容配置档已有的 CLAUDE.md），不要整份推倒重写：对照代码现状，逐条给出要补、要改、要删的修订，其余保持原样。
- 新建文件时第一行写 # AGENTS.md，第二行用一句话说明这份文件记录了什么，空一行后接正文。`

/**
 * /review 展开模板（自写流程与输出格式，不沿用外部同产品文本）：
 *   1. 尾行无 PR 号 → gh pr list 列出打开的 PR 给用户看，结束；
 *   2. 有号 → gh pr view <n> 取标题/描述/相关信息、gh pr diff <n> 取完整补丁，并读每个改动块周边的源码；
 *   3. 检查顺序：行为正确性 → 测试覆盖 → 既有约定一致性 → 安全 → 性能；
 *   4. 产出四段：改动概述 / 逐条发现（阻塞·应改·建议 三级 + 文件:行号 + 问题 + 改法 + 理由）/ 测试缺口 / 结论；
 *   5. 尾行 $ARGUMENTS 占位（fillPlaceholders 替换，appendArgs=true）。
 */
const REVIEW_PROMPT = `你是这次改动的评审人。消息最后一行给出要审查的 PR 编号（也可能为空）。

取材料：
- 最后一行为空：运行 gh pr list，把当前打开的 PR 列成清单展示给用户，然后结束。
- 最后一行有编号：运行 gh pr view <编号> 看标题、描述与相关信息，再运行 gh pr diff <编号> 取完整补丁；打开每个改动块前后的源码，先弄懂上下文再下判断。

检查顺序（从重到轻）：
1. 行为正确性：能证明的逻辑错误、未处理的输入、会弄坏现有行为的改动。
2. 测试覆盖：新增与修改过的路径有没有测试；没有测试覆盖的路径单独点出来。
3. 与仓库既有约定是否一致：接口命名、目录归属、错误处理风格是否与周边代码相同。
4. 安全：权限边界、输入校验、敏感信息。
5. 性能：重复计算、无界增长、阻塞调用。

报告格式（中文，依次给出这几段）：
- 改动概述：用两三句话说明改了什么、为了什么。
- 逐条发现：每条标一个等级（阻塞 / 应改 / 建议），再写 文件:行号、问题是什么、建议怎么改、为什么。可读性、命名、重复问题放在「应改」或「建议」等级里。
- 测试缺口：列出没有覆盖的路径；没有就写「无」。
- 结论：通过 / 修改后通过 / 需要修改，并补一句理由。

不要复述 diff，不要写客套话或恭维。

PR 编号：$ARGUMENTS`

/** /clear、/compact 直敲时的引导 prompt（近似替代，如实声明非执行） */
function hostOpGuidance(entry, args) {
  const argNote = args ? `\n\n(用户附带的参数：${args})` : ''
  return `[system] 用户敲了斜杠命令 /${entry.name}。该命令是宿主会话操作（${entry.sourceEffect}），在本 DSH 宿主中插件层没有等价触发面（${entry.unreachableReason}），因此本次调用并未执行清空或压缩。请向用户如实说明，并给出替代路径：${entry.alternative}。不要假装已执行。${argNote}`
}

/**
 * 内置命令表（builtin 高频子集）。
 * prompt 型两条带 dshReachability（可达性结论+依据）；host-op 型另带 compatAnchor。类型：
 *   - 'prompt'   ：直敲 {kind:'enter'} 展开进模型（可达）
 *   - 'host-op'  ：宿主操作；reachable:false 时直敲走引导近似（reachable:true 走 reject+执行+steer，
 *                  当前内置清单无可达实例，机制由 pre-step 分支与单测桩覆盖）
 */
export const BUILTIN_COMMANDS = [
  {
    name: 'init',
    type: 'prompt',
    description: '走读仓库，在仓库根写项目记忆文件 AGENTS.md',
    argumentHint: '',
    argumentNames: [],
    userInvocable: true,
    disableModelInvocation: false,
    appendArgs: false, // 该命令忽略入参 args
    content: INIT_PROMPT,
    source: 'builtin',
    // builtin: 前缀=非真实文件（command-table 跳过 inode、skills-reg 不作 path）
    sourcePath: 'builtin:init',
    dshReachability: '可达——prompt 型，{kind:\'enter\'} 展开进模型',
  },
  {
    name: 'review',
    type: 'prompt',
    description: '审查一个 PR 的改动并给出分级意见',
    argumentHint: '[PR number]',
    argumentNames: [],
    userInvocable: true,
    disableModelInvocation: false,
    appendArgs: true, // 模板含 $ARGUMENTS 占位；无占位符兜底不触发
    content: REVIEW_PROMPT,
    source: 'builtin',
    sourcePath: 'builtin:review',
    dshReachability: '可达——prompt 型；gh 命令依赖模型工具面，与兼容配置同为模型侧执行',
  },
  {
    name: 'clear',
    type: 'host-op',
    reachable: false,
    description: 'Clear the conversation history (宿主操作)',
    argumentHint: '',
    userInvocable: true,
    source: 'builtin',
    sourcePath: 'builtin:clear',
    compatAnchor: 'host-op:clear',
    dshReachability:
      '不可达——DSH Session 接口 21 方法无清空 API（dsh-session lib/types/index.d.ts）；近似=引导替代',
    sourceEffect: '清空对话历史、重置上下文',
    unreachableReason:
      '宿主 Session 接口无插件可调的清空 API；compaction 与会话历史由宿主内核持有',
    alternative: '使用 DSH 宿主的新会话功能开启全新上下文（当前会话历史无法由插件清除）',
    guidancePrompt: hostOpGuidance,
  },
  {
    name: 'compact',
    type: 'host-op',
    reachable: false,
    description: 'Compact the conversation context (宿主操作)',
    argumentHint: '[instructions]',
    userInvocable: true,
    source: 'builtin',
    sourcePath: 'builtin:compact',
    compatAnchor: 'host-op:compact',
    dshReachability:
      '不可达——compaction 由宿主内核发起，compaction/start|end 是会话日志 bracket 标记非插件可订阅事件（dsh-session types.d.ts:431；该事件面一期未承载）；近似=引导替代',
    sourceEffect: '压缩对话历史为摘要以释放上下文窗口',
    unreachableReason:
      '压缩由宿主内核按阈值自动发起，插件层无手动触发点；compaction 事件面未暴露给插件',
    alternative: '等待宿主自动压缩（上下文增长时宿主自行 compaction）；长会话建议开新会话',
    guidancePrompt: hostOpGuidance,
  },
]
