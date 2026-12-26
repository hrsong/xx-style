// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/artifacts.mjs — manifest-of-artifacts 构建
 *
 * 扫描目录：`src/*.{mjs,js} + lib/*.js + bin/*.mjs`（本包源码在 src/，否则清单恒空）。算法：
 * 排序后按相对路径登记原始字节 sha256（不递归 node_modules/state/）。
 *
 * 聚合算法：排序后 "rel=sha\n" 串再 sha256；「清单范围」有意收窄。
 * 本文件是「被测对象」——校验器不走本文件任何导出（防篡改自证）。
 */
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'

const sha256Buf = (b) => crypto.createHash('sha256').update(b).digest('hex')

export function buildArtifactManifest(dir) {
  const base = path.resolve(dir)
  const include = []
  const collect = (sub, exts) => {
    const d = path.join(base, sub)
    if (!fs.existsSync(d)) return
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isFile() && exts.some((x) => e.name.endsWith(x))) include.push(path.join(sub, e.name))
    }
  }
  collect('src', ['.mjs', '.js'])
  collect('lib', ['.js'])
  collect('bin', ['.mjs'])
  const mf = path.join(base, 'manifest.json')
  if (fs.existsSync(mf)) include.push('manifest.json')
  const artifacts = {}
  for (const rel of include.sort()) {
    artifacts[rel.split(path.sep).join('/')] = { sha256: sha256Buf(fs.readFileSync(path.join(base, rel))) }
  }
  return {
    version: 'xx-style-artifacts/1',
    generatedAt: new Date().toISOString(),
    root: base,
    artifacts,
  }
}
