// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

// xx-style-workflows · src/gate.mjs — 写域程序闸（纯函数，供 index.mjs 的 tools/pre-execute 调用）
//
// 规则（整理席写盘必须程序闸，写域只限工单点名的新文件）：
//   · 只对「工作流写席步」开着的写域（scope）生效：scope 没开 → 不表态（放行给下一个监听器）
//   · 工具必须是 write；apply_patch 等一律拒（新文件不该有 patch）
//   · 例外：edit 工单点名且本 run 已建出的文件 → 放行。依据：runner 开写域前已核点名路径不存在（runner.mjs write-target-exists），
//     所以写域开着期间「名单内且已存在」的文件只能是本 run 的整理席刚写的——首次 write 后想修一处，此前 edit 拒「只许新建」、再 write 同路径拒「已存在」，没有合法修正路径
//   · 目标（绝对路径，normKey 归一）必须恰在 allow 名单里，或在名单里某个目录项之下（改码步的可改路径集合按目录给）；名单外的任何路径拒
//   · 目标在名单里但文件已存在 → write 拒（整文件覆盖与「新建撞到已存在」不可区分，二道保险保留；要改用 edit）
// 每个拒绝都带一步可达的正确路径（疏优于堵）。
import { normKey } from './config.mjs'

export const GATE_WRITE_TOOL = 'write'
export const GATE_EDIT_TOOL = 'edit'

/**
 * @returns {{allow:boolean, reason?:string}}
 */
export function decideWrite({ tool, target, allow = null, active = false, exists = () => false, cwd = null, isDir = () => false }) {
  if (!active || !Array.isArray(allow) || allow.length === 0) return { allow: true, passthrough: true }
  if (tool !== GATE_WRITE_TOOL && tool !== GATE_EDIT_TOOL) {
    return { allow: false, reason: `写域闸：工作流写席只许用 write 新建工单点名的文件（${allow.join('、')}）、用 edit 修本步刚建的文件；本步不许用 ${tool}（新文件不需要 patch）。要改内容请用 edit 改工单点名的那一个文件，或把完整内容写进那一个新文件。` }
  }
  const abs = target ? pathResolve(target, cwd) : ''
  if (!abs) return { allow: false, reason: `写域闸：${tool} 缺 file_path。正确做法：file_path 写工单点名的路径之一（${allow.join('、')}）。` }
  const allowed = allow.map((p) => normKey(pathResolve(p, cwd)))
  const key = normKey(abs)
  // 目录项：名单里以 / 或 \ 结尾、以 /** 结尾、或盘上确实是目录的项，其下任意文件都在写域内
  const dirs = allow.map((p) => pathResolve(p, cwd)).filter((p) => /[\\/]$|\*\*$/.test(p) || isDir(p)).map((p) => normKey(p.replace(/\s*\*\*$/, '')) + '/')
  const inDomain = allowed.includes(key) || dirs.some((d) => key.startsWith(d))
  if (!inDomain) {
    return { allow: false, reason: `写域闸：${abs} 不在本步写域内。正确做法：只写工单点名的新文件（${allow.join('、')}）；要改别的文件请回报给调度席，由调度席另派。` }
  }
  if (tool === GATE_EDIT_TOOL) {
    if (!exists(abs)) return { allow: false, reason: `写域闸：edit 的目标 ${abs} 还不存在，本步还没建它。正确做法：先用 write 把完整内容新建到工单点名的路径（${allow.join('、')}），之后要修再用 edit。` }
    return { allow: true }
  }
  if (exists(abs)) {
    return { allow: false, reason: `写域闸：${abs} 已存在（本步刚建的）。正确做法：要修正内容用 edit 改这一个文件（只许改工单点名的路径：${allow.join('、')}）；换别的路径不在本步写域内。` }
  }
  return { allow: true }
}

function pathResolve(p, cwd) {
  if (!p) return ''
  // 纯函数形态：避免 import node:path 之外的副作用；绝对路径原样，相对路径挂 cwd
  const isAbs = /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\')
  if (isAbs || !cwd) return isAbs ? p : (cwd ? join(cwd, p) : p)
  return join(cwd, p)
}
function join(a, b) { return a.replace(/[\\/]+$/, '') + '/' + b.replace(/^[\\/]+/, '') }
