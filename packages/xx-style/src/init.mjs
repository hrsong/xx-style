// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/init.mjs — 仓库分析引擎＋记忆文件生成器（纯函数面，零宿主依赖）
 *
 * /init 功能：
 * 扫描代码库→生成记忆文件（构建命令/架构/约定/陷阱），<200 行纪律。运行时不调用 runInit
 * （只有显式调用/CLI 会写盘）；注入路径只用到 resolveMemoryPath 与 MAX_LINES。
 *
 * 分析素材（全部只读，不执行任何命令）：
 *   package.json（scripts/依赖/包管理器推断）、README（前 80 行）、顶层目录结构、
 *   构建工具特征文件（Makefile/tsconfig/vitest/jest/ava/pnpm-workspace/docker-compose 等存在性）。
 */
import fs from 'node:fs'
import path from 'node:path'

/** 生成标记：写入记忆文件头部，回落规则据此识别「是否本插件生成」。 */
export const GENERATION_MARKER = '<!-- dsh-xx-init:project-memory v1 -->'
/** 旧生成标记（旧版 xx-style 插件写的）：识别端双认，兼容至迁移完成，之后不再支持。 */
export const LEGACY_GENERATION_MARKER = '<!-- dsh-cc-init:project-memory v1 -->'
/** 识别端认的全部生成标记（新在前）。 */
export const GENERATION_MARKERS = Object.freeze([GENERATION_MARKER, LEGACY_GENERATION_MARKER])
/** 截断标记：超 200 行时落尾（≤200 行纪律）。 */
export const TRUNCATION_MARKER = '<!-- dsh-xx-init: truncated at 200 lines; rerun with narrower scope -->'
/** 旧截断标记（旧版 xx-style 插件写的）：识别端双认，只用于「是否已截断」判定，兼容至迁移完成，之后不再支持。 */
export const LEGACY_TRUNCATION_MARKER = '<!-- dsh-cc-init: truncated at 200 lines; rerun with narrower scope -->'
export const TRUNCATION_MARKERS = Object.freeze([TRUNCATION_MARKER, LEGACY_TRUNCATION_MARKER])
/** 文本是否带截断标记（新旧都认）。 */
export function isTruncated(text) {
  return typeof text === 'string' && TRUNCATION_MARKERS.some((m) => text.includes(m))
}
/** 行数纪律上限（兼容配置的 memory 文档 <200 行口径）。 */
export const MAX_LINES = 200
/** 回落记忆文件名：新名写盘；旧名（旧版 xx-style 插件写的）只在读不到新名时回读，兼容至迁移完成。 */
export const FALLBACK_MEMORY_NAME = 'xx-init-memory.md'
export const LEGACY_FALLBACK_MEMORY_NAME = 'cc-init-memory.md'

/** 生成时忽略的目录（依赖产物/版本库/构建输出）。 */
const SKIP_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'build', 'out', 'coverage', '.vite', '.turbo', '.pytest_cache', '.tox', 'tmp', 'temp'])
/** 特征文件→「构建命令/约定」节素材的映射表。 */
const TOOL_SIGNATURES = [
  ['Makefile', 'make（存在 Makefile；目标清单以 `make help` 或读 Makefile 为准）'],
  ['tsconfig.json', 'TypeScript（tsconfig.json 在场；类型检查命令以 package.json scripts 为准）'],
  ['vitest.config.ts', 'vitest（配置 vitest.config.ts）'],
  ['vitest.config.js', 'vitest（配置 vitest.config.js）'],
  ['jest.config.js', 'jest（配置 jest.config.js）'],
  ['ava.config.js', 'ava（配置 ava.config.js）'],
  ['pnpm-workspace.yaml', 'pnpm workspace（pnpm-workspace.yaml 在场，monorepo）'],
  ['docker-compose.yml', 'docker compose（docker-compose.yml 在场）'],
  ['Dockerfile', 'docker 镜像构建（Dockerfile 在场）'],
]

/** 判断给定文本是否本插件生成（含任一生成标记，新旧都认）。 */
export function isGeneratedByUs(text) {
  return typeof text === 'string' && GENERATION_MARKERS.some((m) => text.includes(m))
}

/**
 * 把文件里的旧生成标记就地换成新标记（幂等：没有旧标记就不写盘）。
 * @returns {boolean} 是否真的改写过
 */
export function upgradeLegacyMarker(file) {
  if (!fs.existsSync(file)) return false
  const text = fs.readFileSync(file, 'utf8')
  if (!text.includes(LEGACY_GENERATION_MARKER)) return false
  fs.writeFileSync(file, text.split(LEGACY_GENERATION_MARKER).join(GENERATION_MARKER), 'utf8')
  return true
}

/**
 * 解析记忆文件目标路径：默认 <root>/AGENTS.md；已存在非本插件生成的 AGENTS.md 时回落
 * <root>/xx-init-memory.md（新名不在而旧名回落文件在时，读旧名文件）。force=true 时仍返回首选路径
 * 由调用方决定覆盖。
 * @returns {{primary: string, resolved: string, fallbackUsed: boolean}}
 */
export function resolveMemoryPath(root, primaryName = 'AGENTS.md', fallbackName = FALLBACK_MEMORY_NAME, force = false) {
  const primary = path.join(root, primaryName)
  let fallbackUsed = false
  let resolved = primary
  if (!force && fs.existsSync(primary)) {
    const existing = fs.readFileSync(primary, 'utf8')
    if (!isGeneratedByUs(existing)) {
      resolved = path.join(root, fallbackName)
      fallbackUsed = true
      if (!fs.existsSync(resolved)) {
        const legacy = path.join(root, LEGACY_FALLBACK_MEMORY_NAME)
        if (legacy !== resolved && fs.existsSync(legacy)) resolved = legacy
      }
    }
  }
  return { primary, resolved, fallbackUsed }
}

/** 读 package.json（缺席返回 null），抽取 scripts/依赖名集合/包管理器推断。 */
function readPackageJson(root) {
  const p = path.join(root, 'package.json')
  if (!fs.existsSync(p)) return null
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  } catch {
    return null
  }
}

function inferPackageManager(root) {
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml'))) return 'pnpm'
  if (fs.existsSync(path.join(root, 'yarn.lock'))) return 'yarn'
  if (fs.existsSync(path.join(root, 'bun.lockb'))) return 'bun'
  if (fs.existsSync(path.join(root, 'package-lock.json'))) return 'npm'
  return null
}

/** 顶层目录清单（跳 SKIP_DIRS，排序，最多 30 个）。 */
function listTopDirs(root) {
  try {
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory() && !SKIP_DIRS.has(d.name))
      .map((d) => d.name)
      .sort()
      .slice(0, 30)
  } catch {
    return []
  }
}

/** README 摘要：首个标题行＋首个非空描述段（最多 12 行）。 */
function readReadmeBlurb(root) {
  for (const name of ['README.md', 'readme.md', 'README.MD', 'README']) {
    const p = path.join(root, name)
    if (!fs.existsSync(p)) continue
    const lines = fs.readFileSync(p, 'utf8').split(/\r?\n/)
    const title = lines.find((l) => l.startsWith('#')) || ''
    const body = []
    for (const l of lines) {
      if (l.trim() && !l.startsWith('#') && !l.startsWith('[') && !l.startsWith('>')) body.push(l)
      if (body.length >= 3) break
    }
    return { title: title.replace(/^#+\s*/, ''), blurb: body.join(' ') }
  }
  return null
}

/**
 * 扫描仓库并生成记忆文件文本（不落盘）。
 * @returns {{content: string, facts: object}} content＝完整记忆文本（≤MAX_LINES 行）
 */
export function analyzeRepo(root) {
  const pkg = readPackageJson(root)
  const pm = inferPackageManager(root)
  const dirs = listTopDirs(root)
  const readme = readReadmeBlurb(root)
  const signatures = TOOL_SIGNATURES.filter(([f]) => fs.existsSync(path.join(root, f))).map(([, note]) => note)

  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? Object.entries(pkg.scripts) : []
  const deps = pkg ? [...Object.keys(pkg.dependencies || {}), ...Object.keys(pkg.devDependencies || {})] : []

  // —— 构建命令节 ——
  const buildLines = []
  if (pm) buildLines.push(`- 包管理器：${pm}（锁文件推断）；安装：\`${pm} install\`）`)
  if (scripts.length) {
    buildLines.push('- package.json scripts：')
    for (const [k, v] of scripts.slice(0, 15)) buildLines.push(`  - \`${k}\` → \`${v}\``)
  } else if (pkg) {
    buildLines.push('- package.json 无 scripts 字段')
  } else {
    buildLines.push('- 无 package.json（非 Node 项目或空仓）；以特征文件与 README 为准')
  }
  for (const s of signatures) buildLines.push(`- ${s}`)

  // —— 架构节 ——
  const archLines = []
  if (pkg && pkg.name) archLines.push(`- 包名：${pkg.name}${pkg.version ? `@${pkg.version}` : ''}`)
  if (readme) archLines.push(`- README 自述：${readme.title || '(无标题)'}${readme.blurb ? ' — ' + readme.blurb.slice(0, 200) : ''}`)
  if (dirs.length) archLines.push(`- 顶层目录：${dirs.join('、')}`)
  if (deps.length) archLines.push(`- 主要依赖：${deps.slice(0, 20).join('、')}${deps.length > 20 ? ' 等' + deps.length + ' 个' : ''}`)

  // —— 约定节（从素材可静态推断的部分） ——
  const convLines = []
  if (deps.includes('typescript') || signatures.some((s) => s.includes('TypeScript'))) convLines.push('- TypeScript 项目：改动后跑类型检查（见构建命令节）')
  if (signatures.some((s) => s.startsWith('vitest') || s.startsWith('jest') || s.startsWith('ava'))) convLines.push('- 有单测框架：改动后跑对应测试命令（见构建命令节）')
  if (pkg && pkg.type === 'module') convLines.push('- ESM（package.json "type": "module"）：import 须带扩展名或走 exports 映射')
  convLines.push('- 本文件由 dsh-xx-init 生成；人工增改请保持 ≤200 行并在重跑 init 前备份（重跑会整体重写）')

  // —— 陷阱节（只有可静态指认的才写；无则声明） ——
  const trapLines = ['- 本节由静态扫描生成，仅记录可指认事实；未知陷阱须人工补充。']
  if (pkg && pkg.private !== true && pkg.name) trapLines.push('- package.json 未标 "private": true：发布/安装语义须人工确认')
  if (fs.existsSync(path.join(root, 'pnpm-lock.yaml')) && fs.existsSync(path.join(root, 'package-lock.json'))) trapLines.push('- 同时存在 pnpm-lock.yaml 与 package-lock.json：包管理器混用风险')
  if (fs.existsSync(path.join(root, 'AGENTS.md')) && !isGeneratedByUs(fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8')))
    trapLines.push('- 根下已有人工 AGENTS.md：记忆回落 xx-init-memory.md（注入的是本插件生成的副本）')

  // —— 组装 ——
  const parts = [
    `${GENERATION_MARKER}`,
    `# 项目记忆（dsh-xx-init 生成，${new Date().toISOString().slice(0, 10)}）`,
    '',
    '> 由静态扫描生成：构建命令、架构、约定、可指认陷阱。≤200 行纪律（兼容 init 口径）。',
    '',
    '## 构建命令',
    ...buildLines,
    '',
    '## 架构',
    ...(archLines.length ? archLines : ['-（静态扫描未取得架构素材）']),
    '',
    '## 约定',
    ...convLines,
    '',
    '## 陷阱',
    ...trapLines,
    '',
  ]
  let content = parts.join('\n')
  let lines = content.split('\n')
  if (lines.length > MAX_LINES) {
    lines = lines.slice(0, MAX_LINES - 1)
    lines.push(TRUNCATION_MARKER)
    content = lines.join('\n')
  }
  return { content, facts: { pkg: !!pkg, pm, dirs, scripts: scripts.length, deps: deps.length } }
}

/**
 * 生成并写入记忆文件（init 的完整动作；运行时不调用）。
 * @param {string} root 仓库根
 * @param {object} [opts] {primaryName, fallbackName, force, out}
 * @returns {{writtenPath: string, primary: string, fallbackUsed: boolean, lines: number, truncated: boolean}}
 */
export function runInit(root, opts = {}) {
  // 重跑 init 遇旧标记就地换新（幂等；无旧标记不写盘）
  const migrated = opts.out ? false : upgradeLegacyMarker(path.join(root, opts.primaryName ?? 'AGENTS.md'))
  const { primary, resolved, fallbackUsed } = resolveMemoryPath(root, opts.primaryName, opts.fallbackName, opts.force)
  const target = opts.out ? path.resolve(opts.out) : resolved
  const { content } = analyzeRepo(root)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, content, 'utf8')
  const lines = content.split('\n').length
  return { writtenPath: target, primary, fallbackUsed: fallbackUsed && !opts.out, lines, truncated: isTruncated(content), migrated }
}
