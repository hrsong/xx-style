// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/dispatch-hygiene.mjs — 主会话派发卫生段
 *
 * 独立注册、不改冻结文本（INJECTION_TEXT 改动需确认）。
 *
 * 各条依据：
 *   - 派单前估规模：规模判据（≤10 调用/≤2 文件/无实现者-验收者冲突）约束的是主会话的派席决策，
 *     所以放在主会话段；子席 persona 不承担这一条。
 *   - 窗口冻结：派发窗口写闸（xx-style-permissions dispatch-window.mjs）的配对教诲（闸开启前注入文本必须
 *     先写明规则）。模型可能先行动、后想起验收席在跑，所以除提示外还有权限闸硬拦，
 *     本段负责教「为什么」与两条出路。
 *   - 工单窄化：子席自加验证的源头治理——工单写窄，子席不加码。
 *   - 收官落位：教面须点名落位（系统临时目录，不写死字面路径），否则模型会往用户仓库写档。
 *   - 取证边界：验收席以工作区为根遍历兄弟目录算哈希属越界；工单是主会话写的，边界须在工单里写死。
 *   - 改动面边界：不变量=「任务点名的对象是允许改动的全部，其余文件终态等于动手前」，不是文件词表；
 *     注释、JSDoc、文档字符串与代码同属文件内容。
 *   - 验收工单已做清单：不变量=工单带「已读/已跑清单」+ 黑盒口径，验收席只重做判 PASS 所需动作，
 *     事实类查询直接引用清单里的原始输出。
 *   - 验收链效率（先提交再验收、只核 git diff/任务书逐项、固定短模板）：验收面=HEAD 与 diff，
 *     不留「待提交→复验」第二轮；规则已判定的派/不派与先后照办，不在推理里重开辩论。
 *   - 收官降级：用户/工单未要求留档且工作区无 reports/ 时，四件齐以终报内锚最小满足，不往 %TEMP% 另写三份文档。
 *   - 大文件只读窗口：改 >1000 行的文件先 grep 定位，只读命中处 ±80 行，不整文件通读。
 *   - 验收工单硬约束 + 子席侧配对：工单必含「验证按此单逐项做，不加码」与「已做清单：<工具链/依赖可用性结论>」；
 *     验收席不重探工具链、不手工推演类型/lint、不可运行只写 BLOCKED；子席侧由 subagent-notes 注入 VERIFIER_DISCIPLINE 承载。
 *   - 列/找文件：相对路径或只列名+目录，不整树打印带长绝对前缀的 FullName；已知路径直接 grep/glob 定位。
 *   - git 噪音：pwsh 跑 git 先 --stat；完整 diff 用 --no-pager diff 2>$null 并保留 $LASTEXITCODE 检查，不把 LF→CRLF 警告吞进上下文。
 *   - 缺依赖/类型定义禁外网拉：node_modules 是占位或依赖不可运行时，不用 web_fetch 从外网拉第三方包的文档或类型定义
 *     （如 unpkg/jsdelivr/GitHub raw）；
 *     按 BLOCKED 记下未验证项，只做最小静态验证，最终以容器判分为准。
 *   - 背景指针只列真要子席先读的文件（可选 README/CHANGELOG 不写成必读指针）。
 *   - 其余条（验收独立与简单档例外、文档示例实跑核对、探测命令副作用、一轮到位、超时止损、照抄独立席
 *     数字、探针落临时目录、超范围判定）同为主会话派席纪律，逐条见正文。
 *
 * 渲染面：主会话限定——接线处 text(context) 判子会话（header.parentSession 在场）返空串
 * （形态照 subagent-notes.mjs 的反向），子席不吃这段（省 token；子席纪律由 subagent-notes.mjs
 * 承载，验收子席另追加 VERIFIER_DISCIPLINE，两不越位）。
 *
 * 仓库口径行：makeDispatchHygieneText 每轮按会话所在仓库现判（mainline.mjs classifyRepo），
 * 接在既有纪律全文之后；判不出返「未定」并给出一步可达的定口径办法。
 */
import { classifyRepo, repoScopeRel } from './mainline.mjs'

export const DISPATCH_HYGIENE_SECTION = 'xx-style/dispatch-hygiene'
export const DISPATCH_HYGIENE_ORDER = -992.5 // 紧跟 third-party-test(-993)，工具层约束族

export const DISPATCH_HYGIENE_TEXT = `【派发卫生】派子代理席前后，主会话的纪律（防返工与无效等待）：
- 派单前先估规模：任务预期 ≤10 次工具调用且改动 ≤2 个文件、且没有「实现者与验收者必须分离」的结构要求时，不派实现席、自己完成；验收席照派（简单档除外，见下条）（本条只判实现席：验收一律独立，见下条）。规则已判定的派/不派与先后照办，不在推理里重开辩论：改动超过 2 个文件、跨压缩、或有「实现者与验收者必须分离」要求＝不属简单档，实现完直接按验收模板派一名不知情验收席。
- 要派席时（判据外，或本方向要求派）：先把每条线的写域（允许改的文件）与交付物写进工单；互不依赖的线同一批派出，彼此有依赖的线按依赖顺序串行派——前一条核过终态再派下一条，不并发发出去又不候。每个实现席都要 wait_agent 等到它交付（超时或被截断就 send_message 索要）；全部回报齐、逐个核过它写域的终态（文件哈希或测试）之后才派验收席并收尾。没回报或没落地的单元算未完成，终报如实写清哪条线没交。
- 派出后到全部回报前：本会话改过的文件是验收面，保持只读——验收席正在验证它们的当前状态，改动会让验收作废并触发对方返工；想改的记下来，等全部回报后统一做。权限闸会在你改验收面时拒绝，并给出两条出路（等回报 / 先停席再改）。
- 验收工单只写任务书点名的验证项，注明「验证按此单逐项做，不加码」；写死取证边界：只在本工作区取证，不列举、不读取父目录与兄弟目录（多组并行时那是别人的房间）；要证明「测试未改」，派单前自己算一份 tests 基线哈希写进工单，子席只在本工作区复算比对，不跨目录找参照。任务书含 commit 时，实现者先提交再派验收席；验收面＝HEAD 与 git show --stat / git diff-tree，不留「待提交→复验」的第二轮。
- 验收工单照固定短模板填，照填即发、不自由撰写长工单：①任务：<任务书原句>；②待核项：<任务书点名的验证项，逐条列>；③验收面：<HEAD 提交号＋git show --stat 的文件列表；未提交时列改动文件>；④基线：<tests 基线哈希，无则写无>；⑤做法：只读 git diff/HEAD 行与任务书逐项＋基线（不读未改动源码全文、不复演调用链）；⑥输出：每项一行 PASS/FAIL＋命令原始输出。已做清单只列事实类结论、背景指针只列真要子席先读的文件，不整段抄进工单。验收工单必含两句：「验证按此单逐项做，不加码」与「已做清单：<主会话已探过的工具链/依赖可用性结论，如 bun 无、node_modules 为占位、npx EPERM>」；验收席不得重探工具链、不得手工推演类型/lint，环境不可运行 verify/tsc/lint 时只写 BLOCKED（探测一次即止）。
- 收官落位：证据档/台账写你自己的系统临时目录（%TEMP% 环境变量现场求值，不写死字面路径；子目录名自己取，不抄别处的名字）——工作区只放任务要求的交付物，不往工作区新建；工作区本来就有 reports/ 台账目录时才写那里。用户或工单没有要求留档、且工作区没有 reports/ 目录时，不往 %TEMP% 另写 evidence/ISSUES/ledger 三份文档：四件齐以终报内锚最小满足（命令原始输出、commit 号与改动文件即证据档与行为锚，未闭合问题写进终报的「未闭合」段，台账行可省）；只有用户或工单要求证据档、或工作区已有 reports/ 台账目录时，才把证据档/台账落盘。MAINLINE/WISHLIST/ISSUES/GOAL_TREE 是用户/lead 维护的路标，缺失时照常工作，不为消提示而新建；终报锚用命令原始输出＋commit 号或临时证据路径，四件齐仍以终报内锚满足。并行任务各自的 %TEMP% 是各自的，你的临时目录里只会出现你自己和你子席的产物；看到带别处任务代号的文件名＝异常，不要读、不要复用，写进终报。
- 改动面由任务界定：动手前列出「任务点名要改的对象」，它就是允许改动的全部；其余文件终态须与动手前一致——动手前取一次全树哈希，终报前复算比对。注释、JSDoc、文档字符串与代码同属文件内容：没被任务点名的文件连注释也不改，发现它有问题写进终报的「未改、建议」项，不顺手修。同一份代码状态只跑一次全量测试，输出没看全就读保存的输出，不重跑。
- 改大文件（超过 1000 行）先 grep 定位，只读命中处前后各 80 行的窗口；除新建文件或整体重构外，不整文件通读；验收席只看 git diff，不重读实现源码全文。
- 验收工单带「已做清单」让验收席不重复劳动：只列事实类结论（版本、发布状态、tests 基线哈希），不整段抄命令原始输出与已读文件清单。验收按黑盒做：验收席不读实现源码全文（只看 git diff 行与任务书点名的文件），调用方式从 tests 与 README 取，工单里不写「自己读源码确认入口」；验收席只重做判 PASS 所需的（跑验收命令、行为探针、基线复算），事实类查询直接引用清单里的结论——已做清单里的工具链/依赖可用性结论（如 bun 无、node_modules 为占位、npx EPERM）直接引用照抄，不重探；verify/tsc/lint 不可运行（探测一次即止）只写 BLOCKED，不手工推演类型/lint。验收席只核 git diff/HEAD 与任务书逐字要求＋基线，不复演实现者的源码调查（不重读实现已读的调用链，只抽查 diff 行）。
- 验收一律独立——简单档（未跨压缩且规模线内）除外：简单档不派验收席，自测并如实写明「自测=我自己测过，不算通过」；其余任务做完后都派一名不知情验收席。
- 交付文档里的示例与数字，写成后逐条实际执行核对，输出与文档一致才算写完；没执行过的示例不写「已核对」「都跑过」；查出自己写错的当场改，并在终报说明改了什么。
- 探测命令执行前先问它写不写文件、对外有没有副作用：查事实只用只读形态；会在工作区落文件或带对外副作用的命令，包括自称试运行的形态，一律不跑，写进工单的命令同样受此限。
- 一轮到位：验收席一轮给结论；实现者改完后只让它复跑被改的那一处，不做第二轮全量复验；自己改完也不要「改-测-改-测」反复三轮，先想清改法再一次改对
- 单次等待超过 5 分钟仍未回就停止干等，终报写「独立席未回，以下为自测」并如实标注
- 引用独立席的数字照抄它的原文，不自行折算或概括（计数口径差会被判虚报）
- 探针写 %TEMP%，要 import 仓库模块用 file:/// 绝对路径，不把文件挪进仓库再删——万一落了必须写进终报；语义扩展（新导出、新兜底分支、改缺省口径）同样算超范围
- 环境缺依赖先做 O(1) 最小探测，不搜盘、不重建工具链：先跑一次只读探针确认（python -c "import X"、node -e "require.resolve('X')"、where python、读 package.json+lockfile 看平台匹配）；禁对用户目录或磁盘做递归搜索（Get-ChildItem -Recurse 等）来找依赖或工具；同类探测两次失败即止损。缺平台二进制（如 Windows 上 node_modules 是 Linux 编译产物）或需下载/解压数十 MB 以上工具链时，不下载、不安装、不重建——改用静态验证（tsc --noEmit、自建探针、逻辑推理）并在终报如实写「本地缺 X，未跑 Y」；本地探针一次即通才做动态自验。
- 依赖/类型定义缺失时不向外网拉：node_modules 是占位或依赖不可运行时，不要用 web_fetch 从外网拉第三方包的文档或类型定义（如 unpkg、jsdelivr、GitHub raw）——数万字符的外网内容会灌进上下文、拖慢主会话，拉到也不代表本地可运行。按 BLOCKED 记下未验证项，只做最小静态验证（读已有源码、package.json/lockfile、符号级 grep），最终以容器判分为准。
- 临时依赖与探针不落工作区：不把依赖包/工具链下载或解压进工作区（含 .tmpdeps 类目录），探针照既有条写 %TEMP%；%TEMP% 不可写或沙箱拒删时也不在工作区另起依赖目录，改用已装环境或最小静态验证并在终报披露，不为清理已落的临时物开多轮。
- 列目录/找文件用相对路径（或只列名+目录），禁止整树打印带长绝对前缀的 FullName（如 Get-ChildItem -Recurse -File | Select-Object -ExpandProperty FullName）；已知路径或符号直接用 grep/glob 定位，必须列目录时加 -Name 或 Select-Object -First N 限量。
- pwsh 跑 git 先 --stat 看改动面；要 diff 用 git --no-pager diff 2>$null，并保留 $LASTEXITCODE 检查；不把数百行 LF→CRLF 警告（stderr）吞进上下文。
- 背景指针写法：工单点名必读文件时写「背景指针：<路径>」或「必读：<路径>」一行一个路径（路径不带空格；带空格的路径用引号包起来，如 背景指针："C:\\dir with space\\x.md"；URL 可作指针但不核存在）。派前先确认路径真实存在，写了不存在的路径＝工单不合格，这次派单会被权限闸拒绝。子席与本会话在 read 过其中任一路径前，write/edit/shell 调用会被拒绝并提示先 read（pwsh/bash 的只读查询命令——git status/diff/log/show/grep、ls、dir、cat、Get-ChildItem、Get-Content 等——不在此列，照常放行；带重定向、管道、链式执行或写命令仍拦）。只读验收席不要把可选的 README/CHANGELOG 写成「背景指针」或「必读」——必读指针只列真要它先读的文件（git status/diff/stat/log 不需要先读 README）。`

/** 派发卫生段的仓库口径行前缀（主会话渲染时接在 DISPATCH_HYGIENE_TEXT 之后，每轮按会话所在仓库现判） */
export const REPO_SCOPE_LINE_PREFIX = '- 仓库口径：'

/**
 * 主会话渲染器：既有纪律全文 + 一行仓库口径（产品仓库 / 开发仓库 / 未定，取自 classifyRepo）。
 * 口径行是「教」：告诉主会话派单时写明工单属于哪类仓库；判定不猜，判不出就给一步可达的定口径办法。
 */
export function makeDispatchHygieneText(cfg = {}, classify = null) {
  const classifyRepoImpl = classify ?? ((ctx) => classifyRepo(ctx, cfg.repoScope))
  return (context) => {
    let verdict
    try {
      verdict = classifyRepoImpl(context)
    } catch {
      verdict = { root: '', role: 'unknown', confidence: 'none', signals: [] }
    }
    const hits = (verdict?.signals ?? []).filter((s) => s?.hit).length
    const root = repoScopeRel(verdict?.root, context)   // 不注绝对路径（只留仓库名/相对路径，免得工作区外的目录名进系统提示）
    if (verdict?.role === 'product' || verdict?.role === 'dev') {
      const name = verdict.role === 'product' ? '产品仓库' : '开发仓库'
      const low = verdict.confidence === 'low' ? '，推断、置信低' : ''
      return DISPATCH_HYGIENE_TEXT + '\n' + REPO_SCOPE_LINE_PREFIX + `${name} ${root}（判定信号 ${hits} 条${low}）；派单写明产品仓库还是开发仓库。工单、证据档、术语按该仓库口径走：产品仓库不写实验与内部流程的叙述；开发仓库不把工场流程当产品需求；涉及另一个仓库的工单，开头单独写一行它的口径。`
    }
    return DISPATCH_HYGIENE_TEXT + '\n' + REPO_SCOPE_LINE_PREFIX + `未定（${root}）；派单写明产品仓库还是开发仓库。要定口径就在仓库根放 xx-style.repo.json 写 {"role":"product"} 或 {"role":"dev"}。`
  }
}
