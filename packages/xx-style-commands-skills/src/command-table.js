// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-commands-skills/src/command-table.js — 命令表构建
 *
 * 收集面：
 *   user   <档.globalRoot>/commands —— 配置档（src/home.mjs）：选中后只认这一个
 *          （兼容配置档 = 根目录的环境变量覆盖 → 未覆盖时该档的缺省根目录）
 *   project <workdir>/<档.dirName>/commands（兼容配置档即 兼容配置目录/；上游工具还会沿父目录链上溯到 home
 *          + managed 层；M5 只取 workdir 单层 + user 层，父目录链与 managed 层未承载）
 *   plugin  M1 plugins 字段（loadCompatConfig → plugins[name].manifest.commands，目录或文件相对 pluginRoot）
 *   builtin 内置高频子集（src/builtin.js）
 *
 * 同名冲突决策：上游工具对同名不同文件的命令不去重、并存交由消费面
 * 处理歧义（仅做 inode 去重；同名并存形态未在 M5 消费面对齐——
 * pre-step 拦截面无法承载「二选一」交互）。命令表是 Map，必须二选一：
 *   合并序 = builtin(最低) → user → project → plugin(最高)，同名后者覆盖前者（近端/族内覆盖直觉）。
 *   若上游实际行为相反，调整 mergeOrder 数组序即可（单点改动）。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { loadMarkdownCommandFile } from './commands-parse.js'
import { BUILTIN_COMMANDS } from './builtin.js'
import { consumePendingMigrateSync, resolveCompatProfile } from './home.mjs'

/**
 * 递归收集目录下全部 .md 文件路径：
 * 目录递归、每项 try/catch 容错跳过；符号链接 statSync 跟随后按 isDirectory/isFile 分派。
 * 目录不存在/不可读 → 返回 [] 不抛。
 */
export function scanMarkdownDir(dir) {
  const files = []
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return files
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name)
    try {
      if (entry.isSymbolicLink()) {
        const st = fs.statSync(full) // 跟随符号链接
        if (st.isDirectory()) files.push(...scanMarkdownDir(full))
        else if (st.isFile() && entry.name.endsWith('.md')) files.push(full)
      } else if (entry.isDirectory()) {
        files.push(...scanMarkdownDir(full))
      } else if (entry.isFile() && entry.name.endsWith('.md')) {
        files.push(full)
      }
    } catch {
      // 单项不可访问跳过
    }
  }
  return files
}

/** 文件身份键（inode 去重，零依赖近似：dev:ino） */
function fileIdentity(filePath) {
  try {
    const st = fs.statSync(filePath)
    return `${st.dev}:${st.ino}`
  } catch {
    return null
  }
}

/**
 * 构建命令表。
 * @param {object} opts
 *   compatProfile?: object     配置档（M1 getCompatProfile 产物；缺省本地 resolveCompatProfile()）
 *   compatDir?: string          显式选档（测试注入；给了 compatProfile 则忽略）
 *   compatConfigDir?: string    覆盖用户级根（测试注入；给了即只收它）
 *   workdir?: string           项目工作目录
 *   plugins?: Record<string,{pluginRoot, manifest}>   M1 loadCompatConfig().plugins 字段
 *   enableBuiltin?: boolean    内置高频子集（默认 true）
 * @returns {{ table: Map<string, entry>, entries: entry[], errors: string[] }}
 *   entry 见 README/模块注：{ name, commandName, type:'prompt'|'host-op', description,
 *   argumentHint, argumentNames, userInvocable, disableModelInvocation, content,
 *   sourcePath, source, reachable?(host-op), guidancePrompt?(host-op 不可达), appendArgs? }
 */
export function buildCommandTable(opts = {}) {
  const errors = []
  // 配置档：选中后只认这一个（user 层 <globalRoot>/commands，项目层 <workdir>/<dirName>/commands）
  const profile = opts.compatProfile ?? resolveCompatProfile({ compatDir: opts.compatDir })
  // 懒迁移：切档时勾了「迁移」→ 扫描前把旧档 commands 搬到新档（冲突不覆盖，登记给模型问用户）。
  // compatConfigDir 单根注入（测试/显式重定位）时不搬。
  if (opts.compatConfigDir === undefined && opts.migrate !== false) {
    consumePendingMigrateSync('commands', { profiles: [profile], workdir: opts.workdir })
  }
  const userRoot = opts.compatConfigDir ?? profile.globalRoot
  const {
    workdir,
    plugins,
    enableBuiltin = true,
  } = opts

  // 收集序 = 合并低→高：builtin → user → project → plugin（同名后者覆盖）
  const layers = []
  if (enableBuiltin) {
    for (const b of BUILTIN_COMMANDS) {
      layers.push({
        ...b,
        commandName: b.name,
        // 内置无 content 变换面以外的东西；host-op 的 execute 由 index.mjs 宿主面挂（本文件纯数据）
        execute: b.execute,
      })
    }
  }
  {
    const dir = path.join(userRoot, 'commands')
    for (const fp of scanMarkdownDir(dir)) {
      try {
        layers.push(loadMarkdownCommandFile(fp, dir, 'user'))
      } catch (e) {
        errors.push(`user command ${fp}: ${e?.message ?? e}`)
      }
    }
  }
  if (workdir) {
    const dir = path.join(workdir, profile.dirName, 'commands')
    for (const fp of scanMarkdownDir(dir)) {
      try {
        layers.push(loadMarkdownCommandFile(fp, dir, 'project'))
      } catch (e) {
        errors.push(`project command ${fp}: ${e?.message ?? e}`)
      }
    }
  }
  if (plugins && typeof plugins === 'object') {
    for (const [pluginName, p] of Object.entries(plugins)) {
      const manifest = p?.manifest
      const root = p?.pluginRoot
      if (!manifest || !root) continue
      const cmdsField = manifest.commands
      const cmdDirs = []
      if (typeof cmdsField === 'string') cmdDirs.push(path.resolve(root, cmdsField))
      else if (Array.isArray(cmdsField)) {
        for (const c of cmdsField) if (typeof c === 'string') cmdDirs.push(path.resolve(root, c))
      } else {
        // 插件缺省 commands 目录约定：<pluginRoot>/commands
        cmdDirs.push(path.join(root, 'commands'))
      }
      for (const dir of cmdDirs) {
        for (const fp of scanMarkdownDir(dir)) {
          try {
            const entry = loadMarkdownCommandFile(fp, dir, 'plugin')
            entry.plugin = pluginName
            layers.push(entry)
          } catch (e) {
            errors.push(`plugin ${pluginName} command ${fp}: ${e?.message ?? e}`)
          }
        }
      }
    }
  }

  // inode 去重（同一物理文件经多层发现时先见者留）；
  // builtin 条目 sourcePath 以 builtin: 开头、非真实文件，跳过 inode 查询。
  const seenInode = new Map()
  const deduped = []
  for (const entry of layers) {
    if (!entry.sourcePath || entry.sourcePath.startsWith('builtin:')) {
      deduped.push(entry)
      continue
    }
    const id = fileIdentity(entry.sourcePath)
    if (id) {
      if (seenInode.has(id)) continue
      seenInode.set(id, entry)
    }
    deduped.push(entry)
  }

  // 同名覆盖（后者赢：user→project→plugin 近端优先；见模块头注差异声明）
  const table = new Map()
  for (const entry of deduped) {
    table.set(entry.name, entry)
  }

  return { table, entries: deduped, errors }
}

/**
 * 从 DSH 技能注册视角整理命令表条目（skills-reg.js 消费）：
 * 返回可注册技能的 entries（userInvocable 与模型面均开放的 prompt 型 + host-op 说明型）。
 */
export function entriesForSkills(table) {
  const out = []
  for (const entry of table.values()) {
    if (!entry.userInvocable) continue
    if (entry.disableModelInvocation) continue
    out.push(entry)
  }
  return out
}
