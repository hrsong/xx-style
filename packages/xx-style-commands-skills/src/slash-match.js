// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * slash-match.js — 斜杠命令输入解析、参数替换与分发决策的纯函数。
 *
 * 决策三类：pass（放行原消息）、enter（替换消息文本进入模型）、reject（本地执行型命令收下并回注结果）。
 */

/** 解析 `/name args` 形式；非斜杠输入、裸 `/` 或非字符串 → null */
export function parseSlashInput(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (!trimmed.startsWith('/')) return null
  const rest = trimmed.slice(1)
  if (!rest) return null
  const m = rest.match(/^(\S+)(?:\s+([\s\S]*))?$/)
  if (!m) return null
  return { name: m[1], args: (m[2] ?? '').trim() }
}

/**
 * 参数串切成词：成对双引号里的内容算一个词（引号去掉，可为空词）；
 * 双引号总数为奇数（有不闭合的）→ 不做引号处理，直接按空白切；
 * 引号不在词边界上的词（如 a"b）按非空白整词取。非字符串/全空白 → []。
 */
export function tokenizeQuotedArgs(str) {
  if (typeof str !== 'string') return []
  const source = str.trim()
  if (source === '') return []
  // 先数双引号：奇数个说明有不闭合的，放弃引号处理
  let tally = 0
  for (let i = 0; i < source.length; i++) if (source.charCodeAt(i) === 34) tally++
  if (tally % 2 === 1) return source.split(/\s+/).filter(Boolean)
  // 扫描：空白跳过；词首若是 " 则到下一个 " 为止取内文成一词（引号里可含空白）；
  // 否则把这段连续非空白字符整个成词（引号不在词首就只是普通字符）
  const words = []
  let at = 0
  while (at < source.length) {
    if (/\s/.test(source[at])) {
      at++
      continue
    }
    const shut = source[at] === '"' ? source.indexOf('"', at + 1) : -1
    if (shut !== -1) {
      words.push(source.slice(at + 1, shut))
      at = shut + 1
      continue
    }
    let end = at
    while (end < source.length && !/\s/.test(source[end])) end++
    words.push(source.slice(at, end))
    at = end
  }
  return words
}

const WHOLE_ARGS_MARK = '$ARGUMENTS'

/** 从左到右扫描 `$`；resolve 看这个位置该不该换，返回 {text, eaten} 或 null（不换） */
function rewriteDollars(text, resolve) {
  let out = ''
  let used = false
  for (let i = 0; i < text.length; i++) {
    if (text[i] !== '$') {
      out += text[i]
      continue
    }
    const spot = resolve(text.slice(i))
    if (spot === null) {
      out += '$'
      continue
    }
    used = true
    out += spot.text
    i += spot.eaten - 1
  }
  return { text: out, used }
}

// 与正则 \b 同义：标记末字符与后一字符「是否单词字符」不同才算词边界
const endsAtWordBoundary = (mark, tail) => /[\w]/.test(mark[mark.length - 1]) !== /[\w]/.test(tail[mark.length] ?? '')

/**
 * 把命令正文里的占位符替换成实参（按既有口径分四趟，后一趟看得见前一趟换进去的文本）：
 *   $ARGUMENTS 全串、$ARGUMENTS[n] 第 n 项、$0/$1 零基、$name 命名参数按位置映射。
 * 正文无占位符且实参非空时，按 appendIfNoPlaceholder 追加 `ARGUMENTS:` 段。
 */
export function fillPlaceholders(text, options) {
  const given = options ?? {}
  const inputs = given.inputs
  if (inputs === null || inputs === undefined) return text
  const append = given.append !== false
  const names = Array.isArray(given.names) ? given.names : []
  const whole = String(inputs).trim()
  const words = tokenizeQuotedArgs(whole)
  const wordAt = (at) => (words[at] !== undefined ? words[at] : '')
  const byNumber = (tail) => {
    const hit = /^\$(\d+)\b/.exec(tail)
    return hit ? { text: wordAt(Number(hit[1])), eaten: hit[0].length } : null
  }
  // 第一趟：$ARGUMENTS[n]
  let pass = rewriteDollars(String(text ?? ''), (tail) => {
    const hit = /^\$ARGUMENTS\[(\d+)\]/.exec(tail)
    return hit ? { text: wordAt(Number(hit[1])), eaten: hit[0].length } : null
  })
  // 第二趟：$ARGUMENTS 整串（后面不能紧跟字母数字下划线）
  const second = rewriteDollars(pass.text, (tail) =>
    tail.startsWith(WHOLE_ARGS_MARK) && endsAtWordBoundary(WHOLE_ARGS_MARK, tail)
      ? { text: whole, eaten: WHOLE_ARGS_MARK.length }
      : null,
  )
  pass.used = pass.used || second.used
  let out = second.text
  // 第三趟：命名参数，名字长的先换
  const slots = names.filter((n) => typeof n === 'string' && n.length > 0)
  for (const slot of [...slots].sort((a, b) => b.length - a.length)) {
    const mark = '$' + slot
    const third = rewriteDollars(out, (tail) =>
      tail.startsWith(mark) && endsAtWordBoundary(mark, tail) ? { text: wordAt(slots.indexOf(slot)), eaten: mark.length } : null,
    )
    pass.used = pass.used || third.used
    out = third.text
  }
  // 第四趟：$0 / $1 …
  const fourth = rewriteDollars(out, byNumber)
  out = fourth.text
  if (!(pass.used || fourth.used) && append && whole) {
    return `${out}\n\nARGUMENTS: ${whole}`
  }
  return out
}

/** 展开一个命令表条目：prompt 型做参数替换；host-op 型取引导文案 */
export function expandCommand(entry, args) {
  if (!entry || typeof entry !== 'object') return null
  if (entry.type === 'prompt') {
    const append = entry.appendArgs !== false
    const text = fillPlaceholders(entry.content ?? '', { inputs: args ?? '', append, names: entry.argumentNames ?? [] })
    return { kind: 'prompt-expand', text }
  }
  if (entry.type === 'host-op') {
    const guide = entry.guidancePrompt
    if (typeof guide === 'function') return { kind: 'host-op-guidance', text: guide() }
    if (typeof guide === 'string' && guide) return { kind: 'host-op-guidance', text: guide }
    const nm = entry.name || entry.commandName || 'unknown'
    return {
      kind: 'host-op-guidance',
      text: `/${nm} 是宿主操作命令，当前会话无法在本地直接执行，请改用宿主界面完成该操作。`,
    }
  }
  return null
}

/** 斜杠文本 → 决策对象 */
export function resolveSlashDecision(text, table, opts = {}) {
  if (opts && opts.isSubagent) return { kind: 'pass' }
  const parsed = parseSlashInput(text)
  if (!parsed) return { kind: 'pass' }
  let entry
  if (table instanceof Map) entry = table.get(parsed.name)
  else if (table && typeof table === 'object') entry = table[parsed.name]
  if (!entry || typeof entry !== 'object') return { kind: 'pass' }
  if (entry.userInvocable === false) return { kind: 'pass' }
  if (entry.type === 'prompt') {
    const expanded = expandCommand(entry, parsed.args)
    return { kind: 'enter', text: expanded?.text ?? '', decisionKind: 'prompt-expand' }
  }
  if (entry.type === 'host-op') {
    if (entry.reachable === true && typeof entry.execute === 'function') {
      return { kind: 'reject', execute: entry.execute, args: parsed.args, entry }
    }
    const expanded = expandCommand(entry, parsed.args)
    return { kind: 'enter', text: expanded?.text ?? '', decisionKind: 'host-op-guidance', entry }
  }
  return { kind: 'pass' }
}

/** 取消息 content 数组里全部 text 块拼成一段；没有 text 块 → null */
export function firstTextOf(message) {
  if (!message || typeof message !== 'object') return null
  const content = message.content
  if (!Array.isArray(content)) return null
  const parts = []
  for (const block of content) {
    if (block && typeof block === 'object' && block.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    }
  }
  return parts.length ? parts.join('\n') : null
}
