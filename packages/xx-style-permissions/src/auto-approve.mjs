// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/auto-approve.mjs — 默认档（工作区内修改 = workspace-write + ask）下的「白名单自动许可」
 *
 * 背景：
 *   宿主在默认档用 Windows ACL 受限令牌跑 pwsh，WSL、命名管道（npm/pnpm 的 ps1 wrapper、原生 exe 输出接
 *   PowerShell 管道）、schannel HTTPS 客户端在受限令牌下会直接失败；模型只能显式带
 *   sandbox_permissions:"danger-full-access" + justification 申请升级，而 ask 策略在 headless 无应答者时
 *   直接 unavailable（Web UI 则会弹审批卡）。本模块给 xx-style-permissions 提供「审批应答者」的判定面：
 *   只对静态可判定的白名单命令返回 allowed-once，其余一律 next() 交宿主原生应答者（用户点确认）。
 *
 * 放行范围（保守白名单，全部 fail-closed——判不了就不放）：
 *   1. pipe  ：包管理器脚本（npm/pnpm/yarn 的 run/test/start），且脚本名在工作区 package.json 的 scripts 里定义。
 *              这类调用需要命名管道，受限令牌下必坏；升级=整条命令以完整用户权限运行。
 *   2. https ：只读 HTTPS 请求（Invoke-WebRequest / iwr / Invoke-RestMethod / irm 的 GET/HEAD 形态；curl.exe 的
 *              只读 GET/HEAD 形态）。只许明文列出的参数，不许写文件/发 body/改方法。
 *   3. wsl   ：`wsl [-d <distro>] [-e] bash|sh -lc '<命令>'` 的极简形态；内层 bash 必须是「只读命令」或
 *              「写目标经 /mnt/<盘>/... 映射后全部落在当前工作区内」的白名单命令（touch/mkdir -p/tee/输出重定向）。
 *              任何变量展开($)、反引号、子 shell、glob、未知命令、相对/绝对越界写一律拒绝。
 *
 * 硬边界（不在白名单，永不自动许可）：
 *   · 只读档（sandboxPolicy.resolve().mode === 'read-only'）→ 不自动许可；只有 workspace-write 档生效。
 *   · 写工作区外（含经 WSL 写到工作区外）、删除/移动/改权限（rm/mv/rmdir/chmod…）、docker 等未知命令、
 *     任意裸脚本/解释器（eval/bash -c/python…）→ 拒绝自动许可，交宿主原生审批（Web 弹窗 / headless 拒）。
 *   · 审批策略 never（完全权限档）下宿主不会分发审批，本模块无机会介入。
 *   · PowerShell 引号/转义形态不在白名单文法内的，一律判不中（不放行）。
 *
 * 安全边界（用户应知情）：allowed-once 让**这一次**调用以 danger-full-access 执行，不是只放开某一项系统资源。
 *   代价：
 *   · npm/pnpm/yarn 脚本是工作区里的代码，运行时拥有完整用户权限（可写工作区外、联网）；信任=信任该仓库脚本。
 *   · WSL 内层是 Linux 进程，Windows ACL 管不到它；我们靠静态解析 bash 命令 + /mnt/<盘> 路径映射把写到工作区内，
 *     但工作区内若存在指向外部的符号链接，写入会跟随链接（未做 realpath 解析）；`>` 重定向与 tee 已按路径核。
 *   · 只读 HTTPS 仍会发起真实网络请求（网络本就不在宿主默认档沙箱词汇内，node fetch 默认档也通）。
 *   缺省关闭：须在 settings 顶层或插件配置里显式 autoApprove:true 才开启；可按类别单独关（wsl/pipe/https:false）。
 *   关闭后白名单升级请求一律交宿主原生审批（Web 弹窗 / headless 拒），也不发两步法提示。
 *   急停（hooksKillswitch）命中时同样不自动许可。
 *
 * 已知限制（开启前须知）：
 *   · 包管理器脚本的判定只核「脚本名在工作区 package.json 里定义」，不审脚本内容——模型能改写 package.json，
 *     所以不要在不受信任的仓库里开启。
 *   · WSL 写路径按字面路径判定，工作区内指向外部的符号链接/目录联接会被跟随。
 *
 * 审计：每笔自动许可 append 一行 JSON 到 <DSH 状态目录>/xx-style/evidence/auto-approve.jsonl
 *   （DSH_HOME → ~/.dsh；不写用户工作区）。写审计失败 → 不自动许可（fail-closed），交宿主原生审批。
 */

import fs from 'node:fs'
import path from 'node:path'
import { resolveDshStateDir } from './home.mjs'

/** 缺省策略：关闭（须显式开启）。 */
export const DEFAULT_AUTO_APPROVE = Object.freeze({
  enabled: false,
  wsl: true,
  pipe: true,
  https: true,
})

/** 策略归一：config.autoApprove 打底，settings.autoApprove 覆盖（settings > config > 缺省）。boolean 为 enabled 简写。 */
export function autoApprovePolicyOf(configValue, settingsValue) {
  const o = { ...DEFAULT_AUTO_APPROVE }
  const apply = (v) => {
    if (v === undefined || v === null) return
    if (typeof v === 'boolean') { o.enabled = v; return }
    if (typeof v !== 'object') return
    if (typeof v.enabled === 'boolean') o.enabled = v.enabled
    for (const k of ['wsl', 'pipe', 'https']) if (typeof v[k] === 'boolean') o[k] = v[k]
    if (typeof v.auditFile === 'string' && v.auditFile.trim() !== '') o.auditFile = v.auditFile
  }
  apply(configValue)
  apply(settingsValue)
  return o
}

/** 审计档缺省路径：<DSH 状态目录>/xx-style/evidence/auto-approve.jsonl（与 xx-style 其它台账同目录）。 */
export function defaultAutoApproveAuditFile({ env = process.env, home } = {}) {
  return path.join(resolveDshStateDir({ env, ...(home !== undefined ? { home } : {}) }), 'xx-style', 'evidence', 'auto-approve.jsonl')
}

/** 追加一行审计；失败向上抛（调用方 fail-closed：无审计不自动许可）。 */
export function appendAutoApproveAudit(file, row) {
  const f = typeof file === 'string' && file.trim() !== '' ? file : defaultAutoApproveAuditFile()
  fs.mkdirSync(path.dirname(f), { recursive: true })
  fs.appendFileSync(f, `${JSON.stringify(row)}\n`, 'utf8')
  return f
}

/* ────────────────────────── 路径：Windows ↔ WSL ────────────────────────── */

/** C:\a\b → /mnt/c/a/b（盘符小写）；非盘符路径返回 null。 */
export function winPathToWsl(p) {
  const m = /^([A-Za-z]):[\\/](.*)$/.exec(String(p ?? ''))
  if (!m) return null
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`
}

/**
 * WSL 内层 bash 的一个路径参数/重定向目标是否落在工作区内（大小写不敏感前缀比较）。
 * 绝对路径按 posix.normalize 规整（.. 逃出去即 false）；相对路径按 WSL 继承的 cwd=工作区解析；
 * 以 ~ 开头、含反斜杠/NUL/换行的拒绝。
 */
export function isWslPathInsideWorkspace(target, workspaceRoot) {
  if (typeof target !== 'string' || target === '') return false
  if (/[\\\u0000\r\n]/.test(target)) return false
  if (target.startsWith('~')) return false
  const ws = winPathToWsl(workspaceRoot)
  if (!ws) return false
  const wsNorm = path.posix.normalize(ws).toLowerCase()
  const p = target.startsWith('/')
    ? path.posix.normalize(target)
    : path.posix.normalize(path.posix.join(path.posix.normalize(ws), target))
  const low = p.toLowerCase()
  return low === wsNorm || low.startsWith(`${wsNorm}/`)
}

/* ────────────────────────── WSL 内层 bash（极简白名单文法） ────────────────────────── */

const BASH_READONLY_VERBS = new Set([
  'echo', 'printf', 'ls', 'cat', 'head', 'tail', 'wc', 'pwd', 'whoami', 'id', 'uname',
  'stat', 'file', 'which', 'true', 'grep', 'egrep', 'fgrep', 'basename', 'dirname',
  'realpath', 'readlink', 'du', 'df', 'printenv',
])

/** 把内层 bash 切成 word/op 记号；遇到任何展开/替换/子壳/通配/反斜杠/注释字符即判 null（不放）。 */
function tokenizeBash(inner) {
  const tokens = []
  let i = 0
  let cur = null
  const push = () => { if (cur !== null) { tokens.push({ t: 'word', v: cur }); cur = null } }
  while (i < inner.length) {
    const c = inner[i]
    if (c === ' ' || c === '\t') { push(); i++; continue }
    if (c === "'" || c === '"') {
      const q = c
      let j = i + 1
      let buf = ''
      while (j < inner.length && inner[j] !== q) {
        const ch = inner[j]
        if (q === '"' && (ch === '\\' || ch === '`' || ch === '$')) return null
        if (ch === '\n' || ch === '\r') return null
        buf += ch
        j++
      }
      if (j >= inner.length) return null
      cur = (cur ?? '') + buf
      i = j + 1
      continue
    }
    if (c === '&' && inner[i + 1] === '&') { push(); tokens.push({ t: 'op', v: '&&' }); i += 2; continue }
    if (c === '|' && inner[i + 1] === '|') { push(); tokens.push({ t: 'op', v: '||' }); i += 2; continue }
    if (c === '|') { push(); tokens.push({ t: 'op', v: '|' }); i++; continue }
    if (c === ';') { push(); tokens.push({ t: 'op', v: ';' }); i++; continue }
    if (c === '>') {
      if (inner[i + 1] === '&') {
        if (!/^>&[12]/.test(inner.slice(i))) return null
        if (cur !== null && cur !== '2' && cur !== '1') return null
        cur = null
        tokens.push({ t: 'op', v: 'dup' })
        i += 3
        continue
      }
      if (cur === '2' || cur === '1') cur = null
      else push()
      const app = inner[i + 1] === '>'
      tokens.push({ t: 'op', v: app ? '>>' : '>' })
      i += app ? 2 : 1
      continue
    }
    if ('<>`$(){}[]*?!\\#~\n\r&'.includes(c)) return null
    cur = (cur ?? '') + c
    i++
  }
  push()
  return tokens
}

/**
 * 内层 bash 判定：{ ok:true, write:boolean } | { ok:false, reason }。
 * 允许：只读白名单命令的串联/管道；touch/mkdir -p/tee 与 > >> 重定向且目标全在工作区内。
 */
export function classifyWslBashInner(inner, workspaceRoot) {
  if (typeof inner !== 'string' || inner.trim() === '') return { ok: false, reason: 'wsl-empty-command' }
  const tokens = tokenizeBash(inner)
  if (!tokens) return { ok: false, reason: 'wsl-bash-unsupported-syntax' }
  // 切成简单命令（redirs 归属其所在简单命令）
  const cmds = []
  let cur = null
  let pendingRedir = null
  for (const tk of tokens) {
    if (tk.t === 'op') {
      if (tk.v === '>' || tk.v === '>>') {
        if (!cur) return { ok: false, reason: 'wsl-bash-redirect-without-command' }
        pendingRedir = tk.v
        continue
      }
      if (tk.v === 'dup') {
        if (!cur) return { ok: false, reason: 'wsl-bash-dup-without-command' }
        continue
      }
      // 控制符：结束当前简单命令
      if (!cur || cur.words.length === 0) return { ok: false, reason: 'wsl-bash-empty-command' }
      cmds.push(cur); cur = null
      continue
    }
    if (pendingRedir) {
      if (!cur) return { ok: false, reason: 'wsl-bash-redirect-without-command' }
      cur.redirs.push({ op: pendingRedir, target: tk.v })
      pendingRedir = null
      continue
    }
    if (!cur) cur = { words: [], redirs: [] }
    cur.words.push(tk.v)
  }
  if (pendingRedir) return { ok: false, reason: 'wsl-bash-redirect-missing-target' }
  if (!cur || cur.words.length === 0) return { ok: false, reason: 'wsl-bash-empty-command' }
  cmds.push(cur)

  let write = false
  for (const c of cmds) {
    for (const r of c.redirs) {
      if (r.target === '/dev/null') continue
      if (!isWslPathInsideWorkspace(r.target, workspaceRoot)) return { ok: false, reason: 'wsl-write-outside-workspace' }
      write = true
    }
    const verb = c.words[0]
    const args = c.words.slice(1)
    if (BASH_READONLY_VERBS.has(verb)) continue
    if (verb === 'command') {
      if (args.length === 2 && args[0] === '-v') continue
      return { ok: false, reason: 'wsl-bash-verb-not-allowed' }
    }
    if (verb === 'touch') {
      const paths = args.filter((a) => !a.startsWith('-'))
      if (paths.length === 0) return { ok: false, reason: 'wsl-bash-touch-no-target' }
      for (const p of paths) if (!isWslPathInsideWorkspace(p, workspaceRoot)) return { ok: false, reason: 'wsl-write-outside-workspace' }
      write = true
      continue
    }
    if (verb === 'mkdir') {
      const flags = args.filter((a) => a.startsWith('-'))
      const paths = args.filter((a) => !a.startsWith('-'))
      if (!flags.some((f) => f === '-p' || f === '--parents' || (f.startsWith('-') && !f.startsWith('--') && f.includes('p')))) {
        return { ok: false, reason: 'wsl-bash-mkdir-needs-p' }
      }
      if (paths.length === 0) return { ok: false, reason: 'wsl-bash-mkdir-no-target' }
      for (const p of paths) if (!isWslPathInsideWorkspace(p, workspaceRoot)) return { ok: false, reason: 'wsl-write-outside-workspace' }
      write = true
      continue
    }
    if (verb === 'tee') {
      const flags = args.filter((a) => a.startsWith('-'))
      const paths = args.filter((a) => !a.startsWith('-'))
      if (flags.some((f) => f !== '-a')) return { ok: false, reason: 'wsl-bash-tee-flag-not-allowed' }
      if (paths.length === 0) return { ok: false, reason: 'wsl-bash-tee-no-target' }
      for (const p of paths) if (!isWslPathInsideWorkspace(p, workspaceRoot)) return { ok: false, reason: 'wsl-write-outside-workspace' }
      write = true
      continue
    }
    return { ok: false, reason: 'wsl-bash-verb-not-allowed' }
  }
  return { ok: true, write }
}

/** 提取 `wsl … bash|sh -lc '<inner>'` 的 shell 与内层命令文本；形态不在白名单返回 null。 */
function extractWslShellInner(rest) {
  let r = rest.trim()
  // 可选发行版：-d NAME / --distribution NAME（名字字符集收紧）
  r = r.replace(/^(?:-d|--distribution)\s+[A-Za-z0-9._-]+\s+/, '')
  // 可选 exec 前缀
  r = r.replace(/^(?:-e|--exec|--)\s+/, '')
  const m = /^(?:\/bin\/)?(bash|sh)\s+-(l?c)\s+([\s\S]+)$/.exec(r)
  if (!m) return null
  if (m[1] !== 'bash') return null // 只认 bash：sh 的语法方言更杂，不在白名单
  const quoted = m[3]
  const q = quoted[0]
  if (q !== "'" && q !== '"') return null
  if (quoted.length < 2 || quoted[quoted.length - 1] !== q) return null
  const inner = quoted.slice(1, -1)
  if (inner.includes(q)) return null
  if (q === '"' && /[`$\\]/.test(inner)) return null
  return { shell: m[1], inner }
}

function classifyWsl(raw, workdir) {
  const m = /^wsl(?:\.exe)?\s+(?<rest>.+)$/i.exec(raw)
  if (!m) return null
  const rest = m.groups.rest.trim()
  if (/[\r\n]/.test(rest)) return null
  // 纯状态查询（不执行任何 Linux 命令）
  if (/^(?:(?:-d|--distribution)\s+[A-Za-z0-9._-]+\s+)?(?:--status|--version|-l\s+-v|--list(?:\s+--verbose)?|-l|--list|-v)$/.test(rest)) {
    return { allow: true, category: 'wsl-readonly', reason: 'wsl-status-query' }
  }
  const ext = extractWslShellInner(rest)
  if (!ext) return { allow: false, reason: 'wsl-form-not-whitelisted' }
  if (/[\r\n]/.test(ext.inner)) return { allow: false, reason: 'wsl-bash-multiline' }
  const r = classifyWslBashInner(ext.inner, workdir)
  if (!r.ok) return { allow: false, reason: r.reason }
  return { allow: true, category: r.write ? 'wsl-workspace-write' : 'wsl-readonly', reason: r.write ? 'wsl-bash-writes-workspace-only' : 'wsl-bash-readonly' }
}

/* ────────────────────────── package manager（命名管道类） ────────────────────────── */

const PM_SCRIPT_RE = /^(npm|npm\.cmd|pnpm|pnpm\.cmd|yarn|yarn\.cmd)\s+(.+)$/

function workspaceScripts(workdir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(workdir, 'package.json'), 'utf8'))
    return pkg && typeof pkg.scripts === 'object' && pkg.scripts !== null ? pkg.scripts : {}
  } catch {
    return null
  }
}

function classifyPipe(raw, workdir) {
  const m = PM_SCRIPT_RE.exec(raw)
  if (!m) return null
  // 整条命令只允许这一个包管理器调用；出现 shell 连接/重定向/管道/子表达式一律不放
  if (/[;|&><`$(){}\r\n]/.test(m[2])) return { allow: false, reason: 'pipe-shell-meta' }
  const pm = m[1].replace(/\.cmd$/i, '')
  const tokens = m[2].trim().split(/\s+/)
  let script = null
  if ((pm === 'npm' || pm === 'pnpm') && tokens[0] === 'run') script = tokens[1]
  else if ((pm === 'npm' || pm === 'pnpm') && (tokens[0] === 'run-script')) script = tokens[1]
  else if ((pm === 'npm' || pm === 'pnpm') && (tokens[0] === 'test' || tokens[0] === 'start')) script = tokens[0]
  else if (pm === 'yarn' && tokens[0] === 'run') script = tokens[1]
  else if (pm === 'yarn' && (tokens[0] === 'test' || tokens[0] === 'start')) script = tokens[0]
  else if (pm === 'yarn' && tokens.length === 1) script = tokens[0]
  if (!script || !/^[A-Za-z0-9:_.-]+$/.test(script)) return { allow: false, reason: 'pipe-pm-form-not-whitelisted' }
  if (tokens.length > (tokens[0] === 'run' || tokens[0] === 'run-script' ? 2 : 1)) return { allow: false, reason: 'pipe-pm-extra-args' }
  const scripts = workspaceScripts(workdir)
  if (!scripts || typeof scripts[script] !== 'string') return { allow: false, reason: 'pipe-script-not-in-workspace-package-json' }
  return { allow: true, category: 'pipe-pm-script', reason: `workspace-script:${script}` }
}

/* ────────────────────────── 只读 HTTPS ────────────────────────── */

const URL_RE = /^https:\/\/[A-Za-z0-9._~:/?#[\]@!+,;=%-]+$/

/** 校验一个 Invoke-WebRequest/Invoke-RestMethod 调用文本（不含外层赋值/输出语句）。 */
function validateIwrCall(call) {
  const m = /^(Invoke-WebRequest|iwr|Invoke-RestMethod|irm)\s+(.+)$/i.exec(call.trim())
  if (!m) return null
  const rest = m[2].trim()
  if (/[`$;|&><(){}]/.test(rest)) return null
  const toks = rest.split(/\s+/)
  let uri = null
  let method = 'get'
  for (let i = 0; i < toks.length; i++) {
    const t = toks[i]
    const low = t.toLowerCase()
    if (low === '-usebasicparsing') continue
    if (low === '-uri' || low === '-url') {
      uri = toks[++i]
      if (!uri || !URL_RE.test(uri)) return null
      continue
    }
    if (low === '-timeoutsec' || low === '-connectiontimeoutseconds') {
      const v = toks[++i]
      if (!v || !/^\d{1,3}$/.test(v) || Number(v) < 1 || Number(v) > 300) return null
      continue
    }
    if (low === '-maximumredirection') {
      const v = toks[++i]
      if (!v || !/^\d{1,2}$/.test(v)) return null
      continue
    }
    if (low === '-method') {
      const v = toks[++i]
      if (!v || !/^(get|head)$/i.test(v)) return null
      method = v.toLowerCase()
      continue
    }
    return null // 白名单外参数（-OutFile/-Body/-InFile/-Headers/-Credential…）一律不放
  }
  if (!uri) return null
  return { uri, method }
}

/** 校验一个只调用 IWR 的 PowerShell 语句序列；成功返回 {uri, method}。 */
function validateIwrPwsh(cmd) {
  let body = cmd.trim()
  const tryWrap = /^try\s*\{\s*([\s\S]+?)\s*\}\s*catch\s*\{\s*([\s\S]+?)\s*\}$/i.exec(body)
  if (tryWrap) {
    body = tryWrap[1].trim()
    const catchBody = tryWrap[2].trim()
    // catch 里只允许回显错误消息（"ERR: $($_.Exception.Message)" / "$_" / 单引号版），不得有别的语句
    if (!/^(?:"[^"{}$;|&<>`]*\$\(\$_\.Exception\.Message\)[^"{}$;|&<>`]*"|'[^'}]*'|\$_)$/.test(catchBody)) return null
  } else if (/catch\s*\{/i.test(body)) return null
  // 括号取属性形态：(Invoke-WebRequest ...).StatusCode
  const paren = /^\(\s*([\s\S]+?)\s*\)\.(StatusCode|StatusDescription)$/i.exec(body)
  if (paren) return validateIwrCall(paren[1])
  const parts = body.split(';').map((s) => s.trim()).filter(Boolean)
  if (parts.length === 0 || parts.length > 2) return null
  let info = null
  let varName = null
  let rest = parts
  const assign = /^\$([A-Za-z_][A-Za-z0-9_]*)\s*=\s*([\s\S]+)$/.exec(parts[0])
  if (assign) {
    varName = assign[1]
    info = validateIwrCall(assign[2])
    rest = parts.slice(1)
  } else {
    info = validateIwrCall(parts[0])
    rest = parts.slice(1)
  }
  if (!info) return null
  if (rest.length === 1) {
    const out = rest[0]
    const okOut = [
      /^"\s*status=\$\(\$([A-Za-z_][A-Za-z0-9_]*)\.StatusCode\)\s*"$/,
      /^"\$\(\$([A-Za-z_][A-Za-z0-9_]*)\.StatusCode\)"$/,
      /^\$([A-Za-z_][A-Za-z0-9_]*)\.StatusCode$/,
    ]
    let ok = false
    for (const re of okOut) {
      const mm = re.exec(out)
      if (mm && varName && mm[1] === varName) ok = true
    }
    if (!ok) return null
  } else if (rest.length > 1) return null
  return info
}

/** 校验只读 curl.exe：只许 GET/HEAD、只许列出的开关、只许一个 http(s) URL；返回 {uri, method} | null。 */
function validateCurlPwsh(cmd) {
  if (/[`;|&><$(){}]/.test(cmd.replace(/"[^"]*"/g, '""'))) return null
  // 切 token（只处理双引号包裹的 -w 格式串）
  const toks = []
  const re = /"([^"]*)"|(\S+)/g
  let mm
  while ((mm = re.exec(cmd)) !== null) toks.push(mm[1] !== undefined ? { q: true, v: mm[1] } : { q: false, v: mm[2] })
  if (toks.length === 0) return null
  if (!/^curl(?:\.exe)?$/i.test(toks[0].v)) return null
  let uri = null
  let method = 'get'
  const harmless = new Set(['-s', '-S', '-sS', '-ss', '-sS', '-L', '--location', '-I', '--head', '-i', '-f', '--fail', '-v', '-g'])
  for (let i = 1; i < toks.length; i++) {
    const t = toks[i]
    if (t.q) return null
    const v = t.v
    if (harmless.has(v)) { if (v === '-I' || v === '--head') method = 'head'; continue }
    if (v === '-o' || v === '--output') {
      const next = toks[++i]
      if (!next || next.q || !/^(NUL|\/dev\/null)$/i.test(next.v)) return null
      continue
    }
    if (v === '-w' || v === '--write-out') {
      const next = toks[++i]
      // 封闭白名单：curl ≥8.3 的 -w 支持 `%output{文件}` 把内容写盘，格式串里任何 { } : / \ 都不放。
      if (!next || !isSafeCurlWriteOut(next.v)) return null
      continue
    }
    if (v === '-m' || v === '--max-time' || v === '--connect-timeout') {
      const next = toks[++i]
      if (!next || !/^\d{1,3}$/.test(next.v)) return null
      continue
    }
    if (v === '-X' || v === '--request') {
      const next = toks[++i]
      if (!next || !/^(GET|HEAD)$/i.test(next.v)) return null
      method = next.v.toLowerCase()
      continue
    }
    if (URL_RE.test(v)) {
      if (uri) return null
      uri = v
      continue
    }
    return null // 其余开关（-d/-F/-T/-O/-c/-b/-u/-K…）一律不放
  }
  if (!uri) return null
  return { uri, method }
}

/** `-w` 允许的 %{var}（无 I/O 副作用）。 */
const CURL_WRITE_OUT_VARS = ['http_code', 'content_type', 'size_download', 'time_total', 'url_effective']
const CURL_WRITE_OUT_RE = /^(?:%\{(?:http_code|content_type|size_download|time_total|url_effective)\}|[A-Za-z0-9 =,;\-_.()\[\]])+$/

/**
 * `-w` 格式串封闭白名单：先剥掉列出的 %{var}，剩余不得含 % { } : / \ < > | & $ ` 引号或控制字符；
 * 整串只许「列出的占位 + 字母/数字/空格/= , ; - _ . ( ) [ ]」。
 */
export function isSafeCurlWriteOut(fmt) {
  if (typeof fmt !== 'string' || fmt === '') return false
  const rest = fmt.replace(/%\{(?:http_code|content_type|size_download|time_total|url_effective)\}/g, '')
  if (/[%{}<>|&$`"'\\/:]/.test(rest) || /[\x00-\x1f]/.test(rest)) return false
  return CURL_WRITE_OUT_RE.test(fmt)
}

function classifyHttps(raw) {
  if (/[\r\n]/.test(raw)) return null
  const firstWord = /^[A-Za-z_.][\w.-]*/.exec(raw.replace(/^try\s*\{\s*/i, '').replace(/^\$\w+\s*=\s*/, '').replace(/^\(/, ''))
  if (!firstWord) return null
  const w = firstWord[0].toLowerCase()
  if (['invoke-webrequest', 'iwr', 'invoke-restmethod', 'irm'].includes(w)) {
    const info = validateIwrPwsh(raw)
    return info
      ? { allow: true, category: 'https-readonly', reason: `iwr:${info.method}:${info.uri}` }
      : { allow: false, reason: 'https-form-not-whitelisted' }
  }
  if (w === 'curl.exe' || w === 'curl') {
    const info = validateCurlPwsh(raw)
    return info
      ? { allow: true, category: 'https-readonly', reason: `curl:${info.method}:${info.uri}` }
      : { allow: false, reason: 'https-form-not-whitelisted' }
  }
  return null
}

/* ────────────────────────── 总入口 ────────────────────────── */

/**
 * 判定一条 pwsh 命令是否属于自动许可白名单。
 * @returns {{allow:true,category:string,reason:string}|{allow:false,reason:string}}
 */
export function classifyPwshForAutoApprove({ command, workdir, policy } = {}) {
  const pol = policy && typeof policy === 'object' ? { ...DEFAULT_AUTO_APPROVE, ...policy } : { ...DEFAULT_AUTO_APPROVE }
  if (!pol.enabled) return { allow: false, reason: 'auto-approve-disabled' }
  if (typeof command !== 'string' || command.trim() === '') return { allow: false, reason: 'no-command' }
  const raw = command.trim()
  if (typeof workdir !== 'string' || workdir.trim() === '') return { allow: false, reason: 'no-workdir' }
  const order = []
  if (pol.wsl) order.push(['wsl', classifyWsl])
  if (pol.pipe) order.push(['pipe', classifyPipe])
  if (pol.https) order.push(['https', classifyHttps])
  let firstReason = null
  for (const [cat, fn] of order) {
    let r = null
    try { r = fn(raw, workdir) } catch { r = null }
    if (r && r.allow) {
      if (!r.category.startsWith(cat)) return { allow: false, reason: 'classifier-category-mismatch' }
      return r
    }
    if (r && firstReason === null) firstReason = r.reason
  }
  return { allow: false, reason: firstReason ?? 'not-whitelisted' }
}

/** 宿主 tool_result 的文本拼接（只取 text block）。 */
export function resultTextOf(result) {
  try {
    const blocks = Array.isArray(result?.content) ? result.content : Array.isArray(result?.value?.content) ? result.value.content : []
    return blocks.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n')
  } catch {
    return ''
  }
}

/**
 * 重试提示判定（两步法第一步）：默认档下、命令命中白名单、结果文本确实带对应沙箱失败特征 → 返回提示对象。
 * 只在明确特征时命中；已被模型自己带升级参数调用过的（有 sandbox_permissions）不走提示。
 */
export function detectAutoApproveHint(input) {
  const { command, workdir, policy, standingMode, text } = input ?? {}
  if (standingMode !== 'workspace-write') return null
  const c = classifyPwshForAutoApprove({ command, workdir, policy })
  if (!c.allow) return null
  const s = typeof text === 'string' ? text : ''
  if (c.category.startsWith('wsl')) {
    const compact = s.replace(/[^A-Za-z0-9_/]/g, '')
    if (!(compact.includes('Wsl/E_ACCESSDENIED') || compact.includes('WslE_ACCESSDENIED') || /Wsl\/E_ACCESSDENIED/.test(s))) return null
    return { blocker: 'wsl', category: c.category, text: retryHintText(c) }
  }
  if (c.category === 'pipe-pm-script') {
    if (!(/pipe\\LOCAL/i.test(s) && /denied|EPERM|拒绝/i.test(s) || /ResourceUnavailable/i.test(s) || /\[sandbox: file access denied/i.test(s))) return null
    return { blocker: 'pipe', category: c.category, text: retryHintText(c) }
  }
  if (c.category === 'https-readonly') {
    if (!(/schannel|SEC_E_NO_CREDENTIALS|The SSL connection could not be established/i.test(s))) return null
    return { blocker: 'https', category: c.category, text: retryHintText(c) }
  }
  return null
}

/** 给模型看的两步法提示（中文；点名工具参数原样）。 */
export function retryHintText(classification) {
  const cat = classification?.category ?? ''
  const what = cat.startsWith('wsl') ? 'WSL 在默认档的受限令牌下无法启动（Wsl/E_ACCESSDENIED）'
    : cat === 'pipe-pm-script' ? '包管理器脚本需要的命名管道被默认档的受限令牌拒绝'
      : '使用系统证书库的 HTTPS 客户端在默认档的受限令牌下拿不到凭据（schannel）'
  return `【xx-style 自动许可提示】这条命令被宿主沙箱挡住了，原因：${what}。它属于 xx-style 默认档自动许可白名单（类别 ${cat}）。下一步：把同一条命令原样再调用一次 pwsh 工具，参数里额外带上 sandbox_permissions: "danger-full-access" 与 justification（一句话说明用途）；xx-style 会当场自动许可这一次调用，不会向用户弹窗。工作区外的写入、删除/移动、改权限、未知命令不在白名单内，不要对它们这样做。`
}
