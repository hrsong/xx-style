// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-permissions/tests/rules.test.mjs — 规则解析与匹配原语单测
 *
 * 样例来源：自构测试数据（覆盖各规则形态与边界）。
 * 运行：node --test --test-isolation=none tests/rules.test.mjs
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import {
  canonicalToolAlias,
  parsePermissionRuleText,
  splitMcpReference,
  ruleNamesCalledTool,
  prefixNamedByRule,
  containsLooseStar,
  starPatternMatches,
  parseShellPermissionRule,
  withoutHashCommentLines,
  unwrapHarmlessLeaders,
  dropLeadingAssignments,
  stripRedirections,
  splitShellCommands,
  shellRuleMatches,
  bashRulesForCommand,
  patternRootInfo,
  gitignoreMatcher,
  pathRuleForFile,
  relativePosix,
  autoEditTargetsProtectedPath,
  looksLikeWindowsPathTrick,
} from '../src/rules.mjs'

// ---------- 规则串解析 ----------

test('parse: Bash 无括号 → 工具级', () => {
  assert.deepEqual(parsePermissionRuleText('Bash'), { toolName: 'Bash' })
})

test('parse: Bash(demo-tool start) → 内容级', () => {
  assert.deepEqual(parsePermissionRuleText('Bash(demo-tool start)'), { toolName: 'Bash', ruleContent: 'demo-tool start' })
})

test('parse: 转义括号', () => {
  // 规则串内的转义括号还原为字面括号
  assert.deepEqual(
    parsePermissionRuleText('Bash(node -e "f\\(1\\)")'),
    { toolName: 'Bash', ruleContent: 'node -e "f(1)"' },
  )
})

test('parse: Bash() 与 Bash(*) → 工具级', () => {
  assert.deepEqual(parsePermissionRuleText('Bash()'), { toolName: 'Bash' })
  assert.deepEqual(parsePermissionRuleText('Bash(*)'), { toolName: 'Bash' })
})

test('parse: 畸形串按工具名兜底', () => {
  assert.deepEqual(parsePermissionRuleText('(foo)'), { toolName: '(foo)' })
  assert.deepEqual(parsePermissionRuleText('Bash(demo-tool'), { toolName: 'Bash(demo-tool' })
})

test('parse: legacy Task → Agent', () => {
  assert.equal(canonicalToolAlias('Task'), 'Agent')
  assert.deepEqual(parsePermissionRuleText('Task'), { toolName: 'Agent' })
})

// ---------- MCP 名 ----------

test('mcp: 三形态拆解', () => {
  assert.deepEqual(splitMcpReference('mcp__srv__tool'), { serverName: 'srv', toolName: 'tool' })
  assert.deepEqual(splitMcpReference('mcp__srv'), { serverName: 'srv', toolName: undefined })
  assert.equal(splitMcpReference('Bash'), null)
  assert.equal(splitMcpReference('mcp__'), null)
})

test('mcp: 服务器级规则匹配全部工具', () => {
  const serverRule = { toolName: 'mcp__srv' }
  const serverStar = { toolName: 'mcp__srv__*' }
  assert.equal(ruleNamesCalledTool(serverRule, 'mcp__srv__tool1'), true)
  assert.equal(ruleNamesCalledTool(serverStar, 'mcp__srv__tool2'), true)
  assert.equal(ruleNamesCalledTool(serverRule, 'mcp__other__t'), false)
  assert.equal(ruleNamesCalledTool({ toolName: 'mcp__srv__tool1' }, 'mcp__srv__tool1'), true)
  assert.equal(ruleNamesCalledTool({ toolName: 'mcp__srv__tool1' }, 'mcp__srv__tool2'), false)
})

// ---------- shell 规则三态 ----------

test('shell: `:*` 前缀提取与优先序', () => {
  assert.deepEqual(parseShellPermissionRule('make check:*'), { type: 'prefix', prefix: 'make check' })
  assert.deepEqual(parseShellPermissionRule('git *'), { type: 'wildcard', pattern: 'git *' })
  assert.deepEqual(parseShellPermissionRule('npm install'), { type: 'exact', command: 'npm install' })
  // 尾 :* 优先于通配判定（以 :* 结尾者按前缀而非通配）
  assert.equal(containsLooseStar('npm:*'), false)
  assert.equal(containsLooseStar('git *'), true)
  assert.equal(containsLooseStar('a\\*b'), false) // 转义星
})

test('wildcard: 尾星单通配匹配裸命令', () => {
  // 尾星单通配：匹配带参命令与裸命令本身
  assert.equal(starPatternMatches('tool *', 'tool run'), true)
  assert.equal(starPatternMatches('tool *', 'tool'), true)
  assert.equal(starPatternMatches('tool *', 'toolbox'), false)
  // 多通配不做「尾星可选」：'* run *' 不匹配缺少中间段的短串
  assert.equal(starPatternMatches('* exec *', 'tool exec'), false)
  assert.equal(starPatternMatches('* exec *', 'tool exec check'), true)
})

test('wildcard: \\* 转义与 dotAll', () => {
  assert.equal(starPatternMatches('a\\*b', 'a*b'), true)
  assert.equal(starPatternMatches('a\\*b', 'axb'), false)
  assert.equal(starPatternMatches('echo *', 'echo hi\nthere'), true) // dotAll 跨行（heredoc 形态）
})

// ---------- bash 规则匹配 ----------

const mk = (rule) => parseShellPermissionRule(rule)

test('bash: prefix 规则 exact 模式=全串等于前缀本身', () => {
  assert.equal(shellRuleMatches(mk('demo-tool:*'), 'demo-tool', 'exact'), true)
  assert.equal(shellRuleMatches(mk('demo-tool:*'), 'demo-tool foo', 'exact'), false)
})

test('bash: prefix 词边界（防前缀误中）', () => {
  assert.equal(shellRuleMatches(mk('ls:*'), 'ls -la', 'prefix'), true)
  assert.equal(shellRuleMatches(mk('ls:*'), 'lsof', 'prefix'), false)
  assert.equal(shellRuleMatches(mk('ls:*'), 'lsattr', 'prefix'), false)
  assert.equal(shellRuleMatches(mk('ls:*'), 'ls', 'prefix'), true)
})

test('bash: xargs 形态', () => {
  assert.equal(shellRuleMatches(mk('sed:*'), 'xargs sed pattern', 'prefix'), true)
  assert.equal(shellRuleMatches(mk('sed:*'), 'xargs sed', 'prefix'), true)
  // 自然词边界：带 flag 的 xargs 不命中
  assert.equal(shellRuleMatches(mk('sed:*'), 'xargs -n1 sed p', 'prefix'), false)
})

test('bash: wildcard exact 模式禁匹配（SECURITY）', () => {
  assert.equal(shellRuleMatches(mk('foo *'), 'foo arg', 'exact'), false)
  assert.equal(shellRuleMatches(mk('foo *'), 'foo arg', 'prefix'), true)
})

test('bash: compound 阻断仅 allow 面生效（SECURITY）', () => {
  const rule = mk('git *')
  assert.equal(shellRuleMatches(rule, 'git commit', 'prefix', { compoundCheck: true }), true)
  // compound 子命令串不再匹配（allow 防御：cd * 不得匹配 "cd /path && python3 script.py"）
  assert.equal(shellRuleMatches(mk('cd *'), 'cd /path && python3 script.py', 'prefix', { compoundCheck: true }), false)
  // deny/ask（compoundCheck:false）必须 match compound 防包裹绕过
  assert.equal(shellRuleMatches(mk('rm:*'), 'cd x && rm y', 'prefix', { compoundCheck: false }), false) // 词边界：子命令串含空格复合体——整体串 'cd x && rm y' 以 rm 不开头
  // 拆分后子命令 'rm y' 才命中——由 bashRulesForCommand 组合测试覆盖
})

// ---------- 剥层 ----------

test('strip: 整行注释', () => {
  assert.equal(withoutHashCommentLines('# list tmp files\nls /var/tmp'), 'ls /var/tmp')
  assert.equal(withoutHashCommentLines('ls -la # inline comment kept'), 'ls -la # inline comment kept')
})

test('strip: env 前缀', () => {
  assert.equal(dropLeadingAssignments('MODE=fast demo_cmd'), 'demo_cmd')
  assert.equal(dropLeadingAssignments('A=1 B=2 cmd'), 'cmd')
  // 值含危险字符不剥（$() 注入形态，SECURITY）
  assert.equal(dropLeadingAssignments('FOO=$(id) cmd'), 'FOO=$(id) cmd')
})

test('strip: 安全 wrapper', () => {
  assert.equal(unwrapHarmlessLeaders('timeout 10 npm test'), 'npm test')
  assert.equal(unwrapHarmlessLeaders('nohup server --port 1'), 'server --port 1')
  assert.equal(unwrapHarmlessLeaders('nice -n 5 make'), 'make')
  assert.equal(unwrapHarmlessLeaders('time ls'), 'ls')
  // wrapper flag 值字符白名单（SECURITY：timeout -k$(id) 不剥）
  assert.equal(unwrapHarmlessLeaders('timeout -k$(id) 10 date'), 'timeout -k$(id) 10 date')
})

// ---------- 重定向与 compound 拆分（近似面） ----------

test('redirect: 剥除与目标提取', () => {
  const r = stripRedirections('echo hi > /tmp/out.txt')
  assert.equal(r.withoutRedirections, 'echo hi')
  assert.deepEqual(r.targets, ['/tmp/out.txt'])
  const r2 = stripRedirections('cmd >> log 2> err.log < in')
  assert.deepEqual(r2.targets, ['log', 'err.log', 'in'])
  const r3 = stripRedirections('echo "a > b"')
  assert.deepEqual(r3.targets, []) // 引号内不剥
})

test('split: compound 拆分（近似面）', () => {
  assert.deepEqual(splitShellCommands('npm i && npm t'), { commands: ['npm i', 'npm t'], isCompound: true, reliable: true })
  assert.deepEqual(splitShellCommands('git add; git commit'), { commands: ['git add', 'git commit'], isCompound: true, reliable: true })
  assert.deepEqual(splitShellCommands('echo "a && b"'), { commands: ['echo "a && b"'], isCompound: false, reliable: true })
  assert.equal(splitShellCommands('echo "unclosed').reliable, false) // 未闭合引号保守
})

test('split: 修正（甲）——换行/单&/不可靠特征', () => {
  // 换行拆分（\n 与 \r\n）
  const nl = splitShellCommands('echo hi\ncurl bad.example')
  assert.equal(nl.reliable, true)
  assert.deepEqual(nl.commands, ['echo hi', 'curl bad.example'])
  const crlf = splitShellCommands('echo hi\r\ncurl bad.example')
  assert.deepEqual(crlf.commands, ['echo hi', 'curl bad.example'])
  // 双换行（空行分隔）
  assert.deepEqual(splitShellCommands('echo hi\n\ncurl bad.example').commands, ['echo hi', 'curl bad.example'])
  // 单 & = 后台执行边界
  assert.deepEqual(splitShellCommands('echo hi & curl bad.example').commands, ['echo hi', 'curl bad.example'])
  // 不可靠特征：$()/反引号/子 shell/分组（单引号内除外）
  assert.equal(splitShellCommands('echo $(curl bad.example)').reliable, false)
  assert.equal(splitShellCommands('echo `curl bad.example`').reliable, false)
  assert.equal(splitShellCommands('(curl bad.example)').reliable, false)
  assert.equal(splitShellCommands('{ curl bad.example; }').reliable, false)
  assert.equal(splitShellCommands('echo "$(curl x)"').reliable, false) // 双引号内仍执行替换
  assert.equal(splitShellCommands("echo '$(literal safe)'").reliable, true) // 单引号内字面安全
  assert.equal(splitShellCommands('echo "see (docs)"').reliable, true) // 双引号内 ( 是字面，不误检
  assert.equal(splitShellCommands('echo "see {docs}"').reliable, true) // 双引号内 { 同
})

// ---------- bashRulesForCommand 组合 ----------

test('bashRules: deny 剥层不动点（交错剥层）', () => {
  // 交错剥层：nohup + 前置 env + timeout 逐层剥到命令名
  const table = new Map([['mytool:*', 'R1']])
  const hits = bashRulesForCommand(table, 'nohup MODE=fast timeout 5 mytool', 'prefix', { stripAllEnvVars: true })
  assert.equal(hits.length, 1)
  assert.equal(hits[0].payload, 'R1')
})

test('bashRules: allow 面 wrapper 剥层含白名单 env', () => {
  // allow 面同样剥安全 wrapper 与白名单 env（值在安全字符集内）
  const table = new Map([['npm test', 'A1']])
  assert.equal(bashRulesForCommand(table, 'FOO=bar npm test', 'prefix', { stripAllEnvVars: false }).length, 1)
  // 值含危险字符（$() 注入形态）不剥 → 不命中（SECURITY）
  assert.equal(bashRulesForCommand(table, 'FOO=$(id) npm test', 'prefix', { stripAllEnvVars: false }).length, 0)
  assert.equal(bashRulesForCommand(table, 'npm test', 'prefix', { stripAllEnvVars: false }).length, 1)
})

test('bashRules: compound 语义在 rules 层与 engine 层分工', () => {
  // rules 层：exact 全串判定对 compound 串天然不命中 prefix/wildcard
  const allowTable = new Map([['cd *', 'A']])
  assert.equal(bashRulesForCommand(allowTable, 'cd /x && evil', 'exact').length, 0) // wildcard 禁 exact
  // rules 层单候选 compound 阻断（shellRuleMatches compoundCheck）
  assert.equal(bashRulesForCommand(allowTable, 'cd /x && evil', 'prefix', { compoundCheck: true }).length, 0)
  // deny 面不受 compound 阻断（拆分后子命令由 engine 层 matchSubcommands 负责，engine 测覆盖）
  const denyTable = new Map([['rm:*', 'D']])
  assert.equal(
    bashRulesForCommand(denyTable, 'rm -rf y', 'prefix', { stripAllEnvVars: true }).length,
    1,
  )
})

// ---------- 路径规则 ----------

test('patternRoot: 四形态归一', () => {
  const roots = { home: 'C:/home/t', sourceRoot: 'C:/work/proj' }
  // //c/... 驱动器形态：剥盘符段后取相对部分
  assert.deepEqual(patternRootInfo('//c/work/x', roots), { relativePattern: 'work/x', root: 'C:\\' })
  assert.deepEqual(patternRootInfo('~/.ssh/id', roots), { relativePattern: '/.ssh/id', root: 'C:/home/t' })
  assert.deepEqual(patternRootInfo('/src/**', roots), { relativePattern: '/src/**', root: 'C:/work/proj' })
  assert.deepEqual(patternRootInfo('./.env', roots), { relativePattern: '.env', root: null })
})

test('gitignore: 核心语义', () => {
  const ig = gitignoreMatcher(['src', '!src/keep.js', '*.log', 'a/**/b', '**/deep'])
  assert.deepEqual(ig.test('src/a.js'), { matched: true, pattern: 'src' })
  assert.deepEqual(ig.test('src/keep.js'), { matched: false, pattern: '!src/keep.js' })
  assert.deepEqual(ig.test('src'), { matched: true, pattern: 'src' }) // 目录自身
  assert.equal(ig.test('x.log').matched, true)
  assert.equal(ig.test('dir/x.log').matched, true) // 无斜杠 pattern=basename 级任意层
  assert.equal(ig.test('a/1/2/b').matched, true) // 中段双星：零或多段
  assert.equal(ig.test('a/b').matched, true)
  assert.equal(ig.test('deep').matched, true) // 前导双星斜杠：任意前缀（含零段）
  assert.equal(ig.test('x/deep').matched, true)
  assert.equal(ig.test('x/deep/y').matched, true) // 目录前缀语义：段命中→其下全忽略
})

test('relativePosix: 盘符根与普通根', () => {
  assert.equal(relativePosix('C:/work/proj', 'C:/work/proj/src/a.js'), 'src/a.js')
  assert.equal(relativePosix('C:/', 'C:/home/x'), 'home/x')
  assert.equal(relativePosix('/etc', '/etc/passwd'), 'passwd')
  assert.equal(relativePosix('/etc', '/var/log'), null) // 之外
  assert.equal(relativePosix('C:/work', 'D:/work'), null)
})

test('pathRule: root 分组与 /** 尾剥回查', () => {
  const rules = [
    { pattern: './src/**', payload: { id: 'allow-src' }, sourceRoot: 'C:/work/proj' },
    { pattern: '~/.ssh/**', payload: { id: 'deny-ssh' }, sourceRoot: 'C:/work/proj' },
  ]
  const roots = { home: 'C:/home/t', cwd: 'C:/work/proj' }
  // ./src/** → root=null（cwd 相对）→ 剥 /** 后 'src' 匹配 src 自身+内部
  assert.equal(pathRuleForFile('C:/work/proj/src/a.js', rules, roots)?.payload.id, 'allow-src')
  assert.equal(pathRuleForFile('C:/work/proj/src', rules, roots)?.payload.id, 'allow-src')
  assert.equal(pathRuleForFile('C:/work/proj/lib/a.js', rules, roots), null)
  // ~/.ssh/** → root=home
  assert.equal(pathRuleForFile('C:/home/t/.ssh/config', rules, roots)?.payload.id, 'deny-ssh')
  assert.equal(pathRuleForFile('C:/home/t/.ssh', rules, roots)?.payload.id, 'deny-ssh')
})

// ---------- 危险路径 ----------

test('dangerous: 词表与豁免', () => {
  assert.equal(autoEditTargetsProtectedPath('C:/work/proj/.git/config'), true)
  assert.equal(autoEditTargetsProtectedPath('C:/home/t/.zshrc'), true)
  assert.equal(autoEditTargetsProtectedPath('C:/work/.vscode/settings.json'), true)
  // 兼容配置目录/worktrees 结构路径豁免
  assert.equal(autoEditTargetsProtectedPath('C:/work/proj/.claude/worktrees/wt1/src/a.js'), false)
  assert.equal(autoEditTargetsProtectedPath('C:/work/proj/.claude/settings.json'), true) // 非 worktrees 仍拦
  // UNC
  assert.equal(autoEditTargetsProtectedPath('//server/share/f'), true)
  assert.equal(autoEditTargetsProtectedPath('\\\\server\\share\\f'), true)
  // 大小写不敏感比较
  assert.equal(autoEditTargetsProtectedPath('C:/work/.GIT/config'), true)
  // 普通路径
  assert.equal(autoEditTargetsProtectedPath('C:/work/proj/src/a.js'), false)
})

test('suspicious: Windows 可疑形态六子检', () => {
  // ① ADS 冒号（位置 2 之后；盘符 C:\ 不误检）
  assert.equal(looksLikeWindowsPathTrick('data.txt::$DATA'), true)
  assert.equal(looksLikeWindowsPathTrick('config:hidden'), true)
  assert.equal(looksLikeWindowsPathTrick('C:/work/a.js'), false)
  // ② 8.3 短名
  assert.equal(looksLikeWindowsPathTrick('C:/work/GIT~1/config'), true)
  assert.equal(looksLikeWindowsPathTrick('C:/work/normal/a.js'), false)
  // ③ 长路径前缀
  assert.equal(looksLikeWindowsPathTrick('\\\\?\\C:\\home\\x'), true)
  assert.equal(looksLikeWindowsPathTrick('//?/C:/home/x'), true)
  // ④ 尾点/尾空白（.git. 绕过 .git 拦截）
  assert.equal(looksLikeWindowsPathTrick('C:/work/.git.'), true)
  assert.equal(looksLikeWindowsPathTrick('C:/work/a.js '), true)
  // ⑤ DOS 设备名后缀
  assert.equal(looksLikeWindowsPathTrick('C:/work/settings.json.PRN'), true)
  assert.equal(looksLikeWindowsPathTrick('C:/work/.git.CON'), true)
  // ⑥ 三连点路径段（段界感知；Next.js catch-all [..slug] 不误检）
  assert.equal(looksLikeWindowsPathTrick('C:/work/.../file.txt'), true)
  assert.equal(looksLikeWindowsPathTrick('C:/work/[..slug]/page'), false)
  // 正常路径
  assert.equal(looksLikeWindowsPathTrick('C:/work/proj/src/a.js'), false)
})



test('containsLooseStar：边界钉死（行为等价护栏）', () => {
  assert.equal(containsLooseStar(''), false)
  assert.equal(containsLooseStar(null), false)
  assert.equal(containsLooseStar(5), false)
  assert.equal(containsLooseStar('npm:*'), false)
  assert.equal(containsLooseStar('npm:*:*'), false) // 以 :* 结尾即不算通配
  assert.equal(containsLooseStar('*npm:*'), false) // 同上
  assert.equal(containsLooseStar('a\\\\*b'), true) // 反斜杠转义了反斜杠，星未被转义
  assert.equal(containsLooseStar('a\\*b'), false)
  assert.equal(containsLooseStar('a\\\\'), false)
  assert.equal(containsLooseStar('*'), true)
  assert.equal(containsLooseStar('a?b'), false)
})
