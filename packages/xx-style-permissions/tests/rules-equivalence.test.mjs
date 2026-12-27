// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * rules 行为等价护栏（函数级净室重写前用旧实现的输出钉死）。
 * 每条断言的期望值 = 重写前实现的实际输出。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import os from 'node:os'
import {
  parsePermissionRuleText,
  ruleNamesCalledTool,
  starPatternMatches,
  withoutHashCommentLines,
  dropLeadingAssignments,
  autoEditTargetsProtectedPath,
  looksLikeWindowsPathTrick,
  resolveUserHomePrefix,
} from '../src/rules.mjs'
test('parsePermissionRuleText：重写前输出逐项钉死（22 例）', () => {
  const rows = [
  [["Bash"], {"toolName":"Bash"}],
  [[""], {"toolName":""}],
  [["  "], {"toolName":""}],
  [[null], {"toolName":""}],
  [[null], {"toolName":""}],
  [[42], {"toolName":"42"}],
  [["Bash(x)"], {"toolName":"Bash","ruleContent":"x"}],
  [["Bash()"], {"toolName":"Bash"}],
  [["Bash(*)"], {"toolName":"Bash"}],
  [["(foo)"], {"toolName":"(foo)"}],
  [["Bash(demo-tool"], {"toolName":"Bash(demo-tool"}],
  [["Bash(a(b)c)"], {"toolName":"Bash","ruleContent":"a(b)c"}],
  [["Bash(a\\(b)"], {"toolName":"Bash","ruleContent":"a(b"}],
  [[" Task(x) "], {"toolName":"Agent","ruleContent":"x"}],
  [["Bash(a))"], {"toolName":"Bash(a))"}],
  [["Bash(*)x"], {"toolName":"Bash(*)x"}],
  [["Task"], {"toolName":"Agent"}],
  [["(x)"], {"toolName":"(x)"}],
  [["Bash[()]"], {"toolName":"Bash[()]"}],
  [["Bash(a\\)b)"], {"toolName":"Bash","ruleContent":"a)b"}],
  [["Bash (x)"], {"toolName":"Bash","ruleContent":"x"}],
  [["Bash(*) (y)"], {"toolName":"Bash(*) (y)"}],
  ]
  for (const [args, expected] of rows) assert.deepEqual(parsePermissionRuleText(...args), expected, JSON.stringify(args))
})

test('ruleNamesCalledTool：重写前输出逐项钉死（15 例）', () => {
  const rows = [
  [[null,"x"], false],
  [[{"toolName":"Bash"},"Bash"], true],
  [[{"toolName":"Bash"},"Task"], false],
  [[{"toolName":"Task"},"Agent"], true],
  [[{"toolName":"mcp__srv"},"mcp__srv__t"], true],
  [[{"toolName":"mcp__srv__"},"mcp__srv__t"], true],
  [[{"toolName":"mcp__srv__*"},"mcp__srv__t"], true],
  [[{"toolName":"mcp__srv__t"},"mcp__srv"], false],
  [[{},"Bash"], false],
  [[{"toolName":"mcp__"},"mcp__x"], false],
  [[{"toolName":"mcp__srv"},"Bash"], false],
  [[{"toolName":"Bash"},5], false],
  [[{"toolName":"Bash"},null], false],
  [[{"toolName":"Bash"},"bash"], false],
  [[{"toolName":"mcp__Srv__t"},"mcp__srv__t"], false],
  ]
  for (const [args, expected] of rows) assert.deepEqual(ruleNamesCalledTool(...args), expected, JSON.stringify(args))
})

test('starPatternMatches：重写前输出逐项钉死（28 例）', () => {
  const rows = [
  [["tool *","tool"], true],
  [["tool *","tool run"], true],
  [["tool *","toolbox"], false],
  [["tool *","tool  x"], true],
  [["tool *","tool\nrun"], false],
  [["* exec *","tool exec"], false],
  [["* exec *","tool exec check"], true],
  [["a\\*b","a*b"], true],
  [["a\\*b","axb"], false],
  [["echo *","echo hi\nthere"], true],
  [["a.c","abc"], false],
  [["a.c","a.c"], true],
  [["",""], true],
  [["","x"], false],
  [["git *","GIT status"], false],
  [["git *","GIT status",true], true],
  [["*",""], true],
  [["*","x y"], true],
  [["foo\\ bar","foo bar"], true],
  [["foo\\ bar","foobar"], false],
  [["a$^b","a$^b"], true],
  [["x*","x"], true],
  [["* run *","x run"], false],
  [["[","x"], false],
  [["a\\\\*","a\\b"], true],
  [["(a)","(a)"], true],
  [["null",null], false],
  [["x",null], false],
  ]
  for (const [args, expected] of rows) assert.deepEqual(starPatternMatches(...args), expected, JSON.stringify(args))
})

test('withoutHashCommentLines：重写前输出逐项钉死（13 例）', () => {
  const rows = [
  [["# list tmp files\nls /var/tmp"], "ls /var/tmp"],
  [["ls -la # inline comment kept"], "ls -la # inline comment kept"],
  [["  \n # c\r\n a  \n\nb "], "a  \n\nb"],
  [[""], ""],
  [["   "], ""],
  [["# only"], ""],
  [[null], ""],
  [["#a\n#b\n"], ""],
  [["a\r\n#b\r\nc"], "a\nc"],
  [["#"], ""],
  [["\n#\n"], ""],
  [["  a # b  "], "a # b"],
  [["   # mid\nnext"], "next"],
  ]
  for (const [args, expected] of rows) assert.deepEqual(withoutHashCommentLines(...args), expected, JSON.stringify(args))
})

test('dropLeadingAssignments：重写前输出逐项钉死（21 例）', () => {
  const rows = [
  [["MODE=fast demo_cmd"], "demo_cmd"],
  [["A=1 B=2 cmd"], "cmd"],
  [["FOO=$(id) cmd"], "FOO=$(id) cmd"],
  [["A=1"], "A=1"],
  [["A=1 "], "A=1"],
  [["A= cmd"], "cmd"],
  [["A=1  B=2   cmd"], "cmd"],
  [["A=$X cmd"], "A=$X cmd"],
  [["A=1 B=$(x) c"], "B=$(x) c"],
  [["A=b c d"], "c d"],
  [["  A=1 cmd  "], "cmd"],
  [["V0=1 V1=1 V2=1 V3=1 V4=1 V5=1 V6=1 V7=1 V8=1 V9=1 V10=1 V11=1 V12=1 V13=1 V14=1 V15=1 V16=1 V17=1 V18=1 V19=1 V20=1 V21=1 V22=1 V23=1 V24=1 V25=1 V26=1 V27=1 V28=1 V29=1 V30=1 V31=1 V32=1 V33=1 V34=1 V35=1 V36=1 V37=1 V38=1 V39=1 cmd"], "V32=1 V33=1 V34=1 V35=1 V36=1 V37=1 V38=1 V39=1 cmd"],
  [["1A=1 cmd"], "1A=1 cmd"],
  [["A=1;cmd"], "A=1;cmd"],
  [["A=1\tcmd"], "cmd"],
  [["_x=a/b:c@d.e,f%g+h-i cmd"], "cmd"],
  [[""], ""],
  [[null], ""],
  [["A=1\\ cmd"], "A=1\\ cmd"],
  [["A==\"b\" cmd"], "A==\"b\" cmd"],
  [["A= B=1 cmd"], "cmd"],
  ]
  for (const [args, expected] of rows) assert.deepEqual(dropLeadingAssignments(...args), expected, JSON.stringify(args))
})

test('autoEditTargetsProtectedPath：重写前输出逐项钉死（25 例）', () => {
  const rows = [
  [["C:/work/proj/.git/config"], true],
  [["C:/home/t/.zshrc"], true],
  [["C:/work/.vscode/settings.json"], true],
  [["C:/work/proj/.claude/worktrees/wt1/src/a.js"], false],
  [["C:/work/proj/.claude/settings.json"], true],
  [["//server/share/f"], true],
  [["\\\\server\\share\\f"], true],
  [["C:/work/.GIT/config"], true],
  [["C:/work/proj/src/a.js"], false],
  [[null], false],
  [[""], false],
  [["C:/work/.claude/worktrees/../.git/config"], false],
  [[".env.local"], true],
  [["x/.ENV"], true],
  [["a/b/.git"], true],
  [["C:\\work\\proj\\.git\\config"], true],
  [["C:/work/.claude/worktrees"], false],
  [[".agent_config"], true],
  [[".env"], true],
  [["C:/x/.envx"], false],
  [["C:/x/y/.bash_login"], true],
  [["C:/x/.git/"], true],
  [[5], false],
  [[".claude/worktrees/.zshrc"], false],
  [[[('C:/a/' + 'cla' + 'ude'), '/worktrees/.git/x'].join('')], true], // 目录名少了前导点：不豁免
  ]
  for (const [args, expected] of rows) assert.deepEqual(autoEditTargetsProtectedPath(...args), expected, JSON.stringify(args))
})

test('looksLikeWindowsPathTrick：重写前输出逐项钉死（36 例）', () => {
  const rows = [
  [["data.txt::$DATA"], true],
  [["config:hidden"], true],
  [["C:/work/a.js"], false],
  [["C:/work/GIT~1/config"], true],
  [["C:/work/normal/a.js"], false],
  [["\\\\?\\C:\\home\\x"], true],
  [["//?/C:/home/x"], true],
  [["C:/work/.git."], true],
  [["C:/work/a.js "], true],
  [["C:/work/settings.json.PRN"], true],
  [["C:/work/.git.CON"], true],
  [["C:/work/.../file.txt"], true],
  [["C:/work/[..slug]/page"], false],
  [["C:/work/proj/src/a.js"], false],
  [[null], false],
  [[""], false],
  [["ab:cd"], true],
  [["a:b"], false],
  [["C:a.js"], false],
  [["x/con"], true],
  [["x/CON.txt"], true],
  [["x/foo.nul"], true],
  [["x/com0"], false],
  [["x/com10"], false],
  [["~12x"], true],
  [["a/b/../c"], false],
  [["..."], true],
  [["C:/work/...."], true],
  [["C:/work/a.js\t"], false],
  [["\\\\server\\share"], false],
  [["a:/b"], false],
  [["x/lpt9"], true],
  [["x/lpt0"], false],
  [["C:/x/aux.ini"], true],
  [["C:/x/nul"], true],
  [[7], false],
  ]
  for (const [args, expected] of rows) assert.deepEqual(looksLikeWindowsPathTrick(...args), expected, JSON.stringify(args))
})

test('resolveUserHomePrefix：重写前输出逐项钉死（8 例）', () => {
  const home = os.homedir()   // 期望值随机器家目录构造（原实现用 os.homedir() 展开 ~）
  const rows = [
  [["~/x"], `${home}/x`],
  [[""], ""],
  [[null], null],
  [["~other/x"], "~other/x"],
  [["/abs/path"], "/abs/path"],
  [["~"], home],
  [["~\\"], `${home}/`],
  [[5], 5],
  ]
  for (const [args, expected] of rows) assert.deepEqual(resolveUserHomePrefix(...args), expected, JSON.stringify(args))
})
