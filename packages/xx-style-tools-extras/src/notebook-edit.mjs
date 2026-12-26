// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * notebook-edit.mjs — NotebookEdit 工具：读写 .ipynb 单元格（replace / insert / delete）。
 *
 * 行为要点：cell_id 支持真实 id 或零基位置 cell-<n>；replace 时清空 outputs/execution_count；
 * insert 新单元格带随机 id；cell-<n> 落在末尾（index==cells.length）的 replace 自动转末尾 insert。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { randomBytes } from 'node:crypto'
import { declareSideEffects } from './metadata.mjs'
import { textBlocks } from './util.mjs'

export const NOTEBOOK_EDIT_TOOL_NAME = 'NotebookEdit'

/** 'cell-<n>' 形态的 id → 数字索引；其它任何形态 → undefined */
export function cellIndexOf(id) {
  if (typeof id !== 'string' || !id.startsWith('cell-')) return undefined
  const serial = id.slice('cell-'.length)
  if (serial.length === 0) return undefined
  for (const symbol of serial) {
    if (symbol < '0' || symbol > '9') return undefined
  }
  return Number(serial)
}

export const parameters = {
  type: 'object',
  properties: {
    notebook_path: {
      type: 'string',
      description: '目标 notebook 文件的绝对路径（Absolute path to the .ipynb file）. Relative paths are not accepted.',
    },
    cell_id: {
      type: 'string',
      description: '目标单元格的 id，或按零基位置写作 cell-<n>（例如 cell-2）；insert 时可省略',
    },
    cell_type: {
      type: 'string',
      enum: ['code', 'markdown'],
      description: '单元格类型：insert 时必填；replace 时可选（用于转换类型）',
    },
    new_source: {
      type: 'string',
      description: '单元格的新源码内容',
    },
    edit_mode: {
      type: 'string',
      enum: ['replace', 'insert', 'delete'],
      description: '编辑模式：replace（默认）、insert 或 delete',
    },
  },
  required: ['notebook_path'],
}

export const outputSchema = {
  type: 'object',
  properties: {
    error: { type: 'string' },
    edit_mode: { type: 'string' },
    cell_id: { type: 'string' },
    cell_type: { type: 'string' },
    cell_index: { type: 'number' },
    new_source: { type: 'string' },
  },
}

function fail(message) {
  return { ok: false, message }
}

function findCellIndex(cells, cellId) {
  const num = cellIndexOf(cellId)
  if (num !== undefined) return { index: num, numeric: true }
  const idx = cells.findIndex((c) => c && c.id === cellId)
  return { index: idx, numeric: false }
}

/** 校验入参并加载 notebook（返回 {ok:true, notebook, cells} 或 {ok:false, message}） */
export function validateInput(args) {
  const a = args && typeof args === 'object' ? args : {}
  const nbPath = a.notebook_path
  if (typeof nbPath !== 'string' || !nbPath) return fail('必须提供 notebook_path（需要 .ipynb notebook 文件路径）')
  if (!/\.ipynb$/i.test(nbPath)) return fail(`提供的文件不是 Jupyter notebook（.ipynb）：${nbPath}`)
  if (!fs.existsSync(nbPath)) return fail(`notebook 文件不存在（does not exist / not found）：${nbPath}`)
  let raw
  try {
    raw = fs.readFileSync(nbPath, 'utf8')
  } catch (e) {
    return fail(`notebook 文件读取失败（cannot read）：${e?.message ?? e}`)
  }
  let nb
  try {
    nb = JSON.parse(raw)
  } catch (e) {
    return fail(`notebook JSON 解析失败（invalid JSON）：${e?.message ?? e}`)
  }
  if (!nb || typeof nb !== 'object' || !Array.isArray(nb.cells)) {
    return fail('notebook JSON 缺少 cells 数组（invalid notebook JSON structure）')
  }
  const cells = nb.cells
  const editMode = a.edit_mode ?? 'replace'
  if (!['replace', 'insert', 'delete'].includes(editMode)) {
    return fail(`不支持的 edit_mode "${editMode}"（必须为 replace/insert/delete）`)
  }

  if (editMode === 'insert') {
    if (a.cell_type !== 'code' && a.cell_type !== 'markdown') {
      return fail('edit_mode=insert 时必须指定 cell_type（cell_type is required for insert：code 或 markdown）')
    }
    if (a.cell_id !== undefined && a.cell_id !== null && a.cell_id !== '') {
      const { index, numeric } = findCellIndex(cells, a.cell_id)
      if (numeric) {
        if (!Number.isInteger(index) || index < 0 || index > cells.length) {
          return fail(`cell 位置 ${index}（cell-${index}）超出范围（out of range / not found）；当前共 ${cells.length} 个单元格`)
        }
      } else if (index < 0) {
        return fail(`找不到 cell id "${a.cell_id}"（not found / no such cell）`)
      }
    }
    return { ok: true, notebook: nb, cells }
  }

  // replace / delete 必须有 cell_id
  if (a.cell_id === undefined || a.cell_id === null || a.cell_id === '') {
    return fail(`edit_mode=${editMode} 必须指定 cell_id（cell_id is required；只有 insert 可以省略）`)
  }
  const { index, numeric } = findCellIndex(cells, a.cell_id)
  if (numeric) {
    const max = editMode === 'delete' ? cells.length - 1 : cells.length
    if (!Number.isInteger(index) || index < 0 || index > max) {
      return fail(`cell 位置 ${index}（cell-${index}）超出范围（out of range / not found）；当前共 ${cells.length} 个单元格`)
    }
  } else if (index < 0) {
    return fail(`找不到 cell id "${a.cell_id}"（not found / no such cell）`)
  }
  return { ok: true, notebook: nb, cells }
}

function newCellId() {
  return 'nb-' + randomBytes(6).toString('hex')
}

/** 执行 notebook 编辑（纯数据 + 可注入 readFile/writeFile） */
export function editNotebook(args, readFile, writeFile) {
  const a = args && typeof args === 'object' ? args : {}
  const rd = typeof readFile === 'function' ? readFile : (p) => fs.readFileSync(p, 'utf8')
  const wr = typeof writeFile === 'function' ? writeFile : (p, c) => fs.writeFileSync(p, c, 'utf8')
  const v = validateInput(a)
  if (!v.ok) return { error: v.message }

  const nb = JSON.parse(rd(a.notebook_path))
  const cells = nb.cells
  const editMode = a.edit_mode ?? 'replace'
  const newSource = typeof a.new_source === 'string' ? a.new_source : ''

  if (editMode === 'insert') {
    let insertAt = 0
    if (a.cell_id !== undefined && a.cell_id !== null && a.cell_id !== '') {
      const { index, numeric } = findCellIndex(cells, a.cell_id)
      insertAt = numeric ? index : index + 1
    }
    const cellType = a.cell_type
    const cell = {
      cell_type: cellType,
      id: newCellId(),
      metadata: {},
      source: newSource,
    }
    if (cellType === 'code') {
      cell.execution_count = null
      cell.outputs = []
    }
    cells.splice(insertAt, 0, cell)
    nb.cells = cells
    wr(a.notebook_path, JSON.stringify(nb, null, 1))
    return {
      error: '',
      edit_mode: 'insert',
      cell_id: a.cell_id,
      cell_type: cellType,
      cell_index: insertAt,
      new_source: newSource,
    }
  }

  if (editMode === 'delete') {
    const { index } = findCellIndex(cells, a.cell_id)
    cells.splice(index, 1)
    nb.cells = cells
    wr(a.notebook_path, JSON.stringify(nb, null, 1))
    return {
      error: '',
      edit_mode: 'delete',
      cell_id: a.cell_id,
      cell_index: index,
      new_source: newSource,
    }
  }

  // replace：cell-<n> 落在 length 处 → 自动转末尾 insert
  const { index, numeric } = findCellIndex(cells, a.cell_id)
  if (numeric && index === cells.length) {
    const cellType = a.cell_type === 'markdown' ? 'markdown' : 'code'
    const cell = {
      cell_type: cellType,
      id: newCellId(),
      metadata: {},
      source: newSource,
    }
    if (cellType === 'code') {
      cell.execution_count = null
      cell.outputs = []
    }
    cells.splice(index, 0, cell)
    nb.cells = cells
    wr(a.notebook_path, JSON.stringify(nb, null, 1))
    return {
      error: '',
      edit_mode: 'insert',
      cell_id: a.cell_id,
      cell_type: cellType,
      cell_index: index,
      new_source: newSource,
    }
  }

  const cell = cells[index]
  cell.source = newSource
  if (a.cell_type === 'code' || a.cell_type === 'markdown') cell.cell_type = a.cell_type
  cell.execution_count = null
  cell.outputs = []
  nb.cells = cells
  wr(a.notebook_path, JSON.stringify(nb, null, 1))
  return {
    error: '',
    edit_mode: 'replace',
    cell_id: a.cell_id,
    cell_type: cell.cell_type,
    cell_index: index,
    new_source: newSource,
  }
}

/** 把 editNotebook 结果渲染成可读文本 */
export function renderResult(value) {
  const v = value && typeof value === 'object' ? value : {}
  if (typeof v.error === 'string' && v.error) return `notebook 编辑失败：${v.error}`
  if (v.edit_mode === 'insert') {
    return `Notebook 已插入（inserted）新单元格（${v.cell_type ?? 'code'}，位置 ${v.cell_index ?? '?'}）：\n${v.new_source ?? ''}`
  }
  if (v.edit_mode === 'delete') {
    return `Notebook 单元格 ${v.cell_id ?? ''} 已删除（deleted / removed）。`
  }
  return `Notebook 单元格 ${v.cell_id ?? ''} 已更新（updated / replaced）：\n${v.new_source ?? ''}`
}

const PROMPT = `编辑一个 Jupyter notebook（.ipynb）的单元格。
- notebook_path 必须是绝对路径，never a relative one（不接受相对路径）。
- 用 cell_id 指出目标单元格：可填单元格真实 id，也可按零基位置写 cell-<n>（例如 cell-0）。
- edit_mode 三选一：默认 replace（替换源码并清空执行输出）；edit_mode=insert（在指定位置或开头插入新单元格，需给 cell_type）；edit_mode=delete（删除指定单元格）。
- replace 时若 cell-<n> 恰为末尾位置，会自动转为在该位置插入新单元格。`

export function notebookEditMetadata() {
  return {
    [NOTEBOOK_EDIT_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'workspace',
      readOnly: false,
      destructive: false,
      concurrentSafe: false,
      compatAnchor: 'tool-spec:NotebookEdit',
      note: '直接改写工作区内的 .ipynb 文件（replace/insert/delete）',
    }),
  }
}

export function defineNotebookEdit(_config = {}) {
  return {
    name: NOTEBOOK_EDIT_TOOL_NAME,
    description:
      'Overwrite one cell in a Jupyter notebook (.ipynb). Supports replace, insert and delete by cell id or zero-based position.',
    prompt: PROMPT,
    parameters,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return textBlocks(renderResult(value))
      },
    },
    async execute(args) {
      return editNotebook(args)
    },
  }
}
