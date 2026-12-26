// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-settings/src/home.mjs — 配置档（compat profile）解析与家目录解析
 * （每包自带一份、不跨包 import：各包零依赖；档的「选择」只由 M1 解析并经 xx-style.settings 服务给族，
 *  M1 缺场的兜底分支才本地解析——同一份代码，天然一致）。
 *
 * 配置目录的命名权交给用户——选一个 harness 的配置档，**只认这一个**；
 * 目的是退出保证：产出落在所选 harness 的原生格式与目录里，回到原生产栈无缝衔接。
 *
 * 档的选择来源（优先级高→低）：
 *   调用方显式 compatDir 入参 > 环境变量 XX_STYLE_COMPAT_DIR > 本族设置文件
 *   （`$DSH_HOME/.agent_config/settings.json` 的 compatDir；设置页「XX_STYLE」节下拉写入此文件）
 *   > M1 config.compatDir（Loader 下是 Volatile 引用或纯字符串，两种都收）
 *   > 探测缺省（detectCompatPreselect：兼容配置根目录有配置→兼容配置档；~/.zcode 有配置→.zcode；否则 .agent_config）。
 * 所以永远有生效档——用户不动也能用。
 *
 * 只支持三个预设档（取消自定义目录名）：每档绑定一整套文件名
 *   （记忆文件 AGENTS.md / 项目记忆文件），无法从目录名推断；全局 state 三档统一为 <软件根>/state.json；
 *   猜错就是读到空或写到人家不认的位置，比不支持更糟。新增档的门槛见 README（三项实据，不猜不编）。
 * 读写：所选档的文件可读可写。
 * 插件清单目录与档无关、多认且只读（读那个 harness 已装的清单，不往里装 DSH 专有插件；
 *   DSH 专有插件装 DSH 位：$DSH_HOME/installed/<name>-<hex>、$DSH_HOME/pkgs/（本机目录实物；拼接代码行未定位））。
 *
 * 不随档走的两个面（不变量）：`~` 展开与「project 链上行止于 home」是操作系统用户 home，一律 resolveUserHome()。
 * 本族状态（急停标志、台账）：DSH_HOME → ~/.dsh，择一（状态不是配置）。
 */
import * as fs from 'node:fs'
import * as os from 'node:os'
import path from 'node:path'

export const COMPAT_DIR_ENV = 'XX_STYLE_COMPAT_DIR'
export const COMPAT_DIR_CONFIG_KEY = 'compatDir'

/** 插件 manifest 目录名（与配置档无关；自家第一，其后三个外部插件目录名） */
export const PLUGIN_MANIFEST_DIRNAMES = Object.freeze(['.agent-plugin', '.claude-plugin', '.zcode-plugin', '.codex-plugin'])

/** 三档预设（下拉选项；均有据）。字段：
 *   dirName      项目目录名 <project>/<dirName>
 *   memoryFile   记忆文件名（全局 <globalRoot>/<memoryFile>；项目 <project>/<dirName>/<memoryFile>）
 *   memoryLocalFile  本地私有记忆文件名（仅兼容配置有）
 *   rulesDir      规则目录名（<root>/<rulesDir>/*.md；null = 该档无此概念，不扫）
 *   projectMemoryInConfigDir  项目层是否认 <project>/<dirName>/<memoryFile>（.zcode：源码只见项目根 AGENTS.md 走链，
 *                    项目 .zcode/ 下的记忆文件未核到 → false，标「待核」；其余档 true）
 *   projectBareMemoryFiles / projectBareLocalFiles  项目根裸文件（兼容惯例；走链每级都认）
 *   globalRootEnv  全局根的显式覆盖环境变量（无则 null）
 *   stateRel / stateFormat  全局 state 文件（相对 globalRoot 的段；null → <globalRoot>/state.json）
 *   managed      是否认平台 managed 层（厂商托管目录等，企业策略面）
 */
export const COMPAT_PROFILES = Object.freeze({
  '.agent_config': Object.freeze({
    dirName: '.agent_config',
    memoryFile: 'AGENTS.md',
    memoryLocalFile: null,
    rulesDir: 'rules',
    projectMemoryInConfigDir: true,
    projectBareMemoryFiles: Object.freeze([]),
    projectBareLocalFiles: Object.freeze([]),
    globalRootEnv: 'AGENT_CONFIG_DIR',
    stateRel: Object.freeze(['state.json']), // 三档统一平铺（不把他人 harness 的目录形状带进自有根）
    stateFormat: 'json',
    managed: false,
    evidence: '自有（点前缀=隐藏目录）',
  }),
  '.claude': Object.freeze({
    dirName: '.claude',
    memoryFile: 'CLAUDE.md',
    memoryLocalFile: 'CLAUDE.local.md',
    rulesDir: 'rules',
    projectMemoryInConfigDir: true,
    projectBareMemoryFiles: Object.freeze(['CLAUDE.md']),
    projectBareLocalFiles: Object.freeze(['CLAUDE.local.md']),
    globalRootEnv: 'CLAUDE_CONFIG_DIR',
    stateRel: null,
    stateFormat: 'json',
    managed: true,
    evidence: '依据：兼容配置根目录、全局配置文件、项目兼容配置目录/',
  }),
  '.zcode': Object.freeze({
    dirName: '.zcode',
    memoryFile: 'AGENTS.md',
    memoryLocalFile: null,
    rulesDir: null,
    projectMemoryInConfigDir: false,
    projectBareMemoryFiles: Object.freeze(['AGENTS.md']),
    projectBareLocalFiles: Object.freeze([]),
    globalRootEnv: null,
    stateRel: Object.freeze(['state.json']), // 原 ['cli','config.json'] 是另一套工具根里的形状，自有根内无语义
    stateFormat: 'json',
    managed: false,
    evidence: '依据：~/.zcode/cli、config.json；~/.zcode/AGENTS.md；项目根 AGENTS.md 走链；.zcode 目录；项目 .zcode/ 下记忆文件=待核（不扫）',
  }),
})

/** 下拉选项固定序（兼容配置目录 → .zcode → .agent_config；只此三项） */
export const COMPAT_OPTION_ORDER = Object.freeze(['.claude', '.zcode', '.agent_config'])

/** 各档一句话说明（设置面板下拉的 description） */
export const COMPAT_OPTION_DESC = Object.freeze({
  '.agent_config': 'DSH 自有目录，与外部配置档隔离（点前缀隐藏）：读写 $DSH_HOME/.agent_config 与项目 .agent_config/',
  '.claude': '兼容配置档：读写该档的用户根与项目目录，你现有的 agent/命令/技能/项目记忆文件立即生效',
  '.zcode': '兼容 .zcode 配置档（~/.zcode）',
})

/** 环境变量取值：非空字符串才算设。 */
function envValue(env, key) {
  const v = env?.[key]
  return typeof v === 'string' && v.trim() !== '' ? v.trim() : null
}

/** 用户 home（操作系统语义；opts.home 供测试注入）。 */
export function resolveUserHome({ home = os.homedir() } = {}) {
  return path.resolve(home)
}

/** 本族状态目录（.dsh 语义）：DSH_HOME → ~/.dsh，择一。 */
export function resolveDshStateDir({ env = process.env, home = os.homedir() } = {}) {
  const dshHome = envValue(env, 'DSH_HOME')
  if (dshHome) return path.resolve(dshHome)
  return path.join(resolveUserHome({ home }), '.dsh')
}

/**
 * 本族设置文件（**固定路径，不随 compatDir 变**）：`$DSH_HOME/.agent_config/settings.json`。
 * 它是「本族自己的家」——选兼容配置档时也绝不写进 兼容配置根目录（否则污染对面 harness）。
 */
export function compatSettingsFile({ env = process.env, home = os.homedir() } = {}) {
  return path.join(resolveDshStateDir({ env, home }), '.agent_config', 'settings.json')
}

/* ───────── 懒迁移（切换隐藏目录时可勾选迁移；只落标识符，首次访问时才搬） ─────────
 *
 * 不变量：
 *   1. 标识符落 `$DSH_HOME/.agent_config/settings.json` 的 pendingMigrate = { from, to, at, done, conflicts, reminded }；
 *      「切换前的选择」落 prevCompatDir——两份都不进任何 harness 的目录。
 *   2. 切换那一刻**不动任何内容文件**；各包扫描前调 consumePendingMigrate(kind) 才搬（懒迁移）。
 *   3. 目标已存在同名文件 = 冲突：不搬、不覆盖，只登记 conflicts，交模型在对话里问用户。
 *   4. **settings/state 文件绝不碰**（格式不兼容，需手动重配）：他人根里的 settings.json / 全局配置文件 / cli/config.json。
 *      自有软件根内只有本族自己的 state.json（三档统一）与 settings.json，二者可写。
 *   5. 旧档文件只读不删（复制，不是移动）——回切旧档内容仍在。
 *   本文件里的写调用只许出现在本段之后（tests/home.test.mjs 守卫）。
 */

/** 读整份本族设置文件（不抛）：{ raw, compatDir, prevCompatDir, pendingMigrate }。文件缺席/非法 JSON → 空值。 */
export function readCompatSettings({ env = process.env, home = os.homedir() } = {}) {
  let raw = {}
  try {
    raw = JSON.parse(fs.readFileSync(compatSettingsFile({ env, home }), 'utf8'))
  } catch {
    raw = {}
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) raw = {}
  return {
    raw,
    compatDir: normalizeCompatDir(raw[COMPAT_DIR_CONFIG_KEY]),
    prevCompatDir: normalizeCompatDir(raw.prevCompatDir),
    pendingMigrate: normalizePendingMigrate(raw.pendingMigrate),
  }
}

/** 写整份本族设置文件（合并写，保留调用方没提到的键）。失败不抛，返回 { ok, file, error }。 */
export function writeCompatSettings(patch, { env = process.env, home = os.homedir() } = {}) {
  const file = compatSettingsFile({ env, home })
  try {
    const cur = readCompatSettings({ env, home }).raw
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ ...cur, ...patch }, null, 2) + '\n', 'utf8')
    return { ok: true, file, error: null }
  } catch (e) {
    return { ok: false, file, error: e?.message ?? String(e) }
  }
}

/** 可迁移的内容类型（'output-styles' 为 'styles' 的别名） */
export const MIGRATE_KINDS = Object.freeze(['memory', 'agents', 'commands', 'skills', 'styles'])

/** 各类内容在档目录下的子目录（memory 是单文件、名字随档，单独处理） */
const MIGRATE_SUBDIR = Object.freeze({
  agents: 'agents',
  commands: 'commands',
  skills: 'skills',
  styles: 'output-styles',
})

/** 类型名归一：别名 'output-styles' → 'styles'；非法 → null */
export function normalizeMigrateKind(kind) {
  if (kind === 'output-styles') kind = 'styles'
  return typeof kind === 'string' && MIGRATE_KINDS.includes(kind) ? kind : null
}

/** 提醒上限：冲突清单最多注入模型 3 次（之后不再注，避免每轮刷屏） */
export const MIGRATE_REMIND_MAX = 3

/** pendingMigrate 结构校验（非法 → null） */
function normalizePendingMigrate(pm) {
  if (!pm || typeof pm !== 'object' || Array.isArray(pm)) return null
  const from = normalizeCompatDir(pm.from)
  const to = normalizeCompatDir(pm.to)
  // 同档只在 authorized 时合法（首次弹窗：他人根 → 自有软件根，档名相同不等于没东西可搬）
  if (!from || !to || (from === to && pm.authorized !== true)) return null
  return {
    from,
    to,
    at: Number.isFinite(pm.at) ? pm.at : null,
    done: Array.isArray(pm.done) ? pm.done.filter((k) => typeof k === 'string') : [],
    conflicts: Array.isArray(pm.conflicts)
      ? pm.conflicts
          .filter((c) => c && typeof c === 'object' && typeof c.file === 'string' && typeof c.from === 'string' && typeof c.to === 'string')
          .map((c) => (typeof c.reason === 'string' ? { ...c, reason: c.reason } : { ...c, reason: undefined }))
      : [],
    reminded: Number.isFinite(pm.reminded) ? pm.reminded : 0,
    // authorized：首次弹窗勾选=对「他人软件根 → 自有软件根」搬运的明确授权。
    // 必须透传：读回再写回时保留授权标记，否则软件根层的搬运不生效。
    ...(pm.authorized === true ? { authorized: true } : {}),
  }
}

/** 读懒迁移标识符（无 → null） */
export function readPendingMigrate(opts = {}) {
  return readCompatSettings(opts).pendingMigrate
}

/** 写懒迁移标识符（传 null 即清） */
export function writePendingMigrate(pending, opts = {}) {
  return writeCompatSettings({ pendingMigrate: pending }, opts)
}

/** 清懒迁移标识符 */
export function clearPendingMigrate(opts = {}) {
  return writePendingMigrate(null, opts)
}

/** 构造一份新的标识符（compat-api set 用）。
 *  authorized: true 表示「用户在首次弹窗里勾了迁移」= 对**他人软件根 → 自有软件根**这一层搬运的
 *  明确授权（要懒迁移别的软件根目录里的东西，必须有明确授权）。
 *  没有 authorized 的标识符（切档懒迁移）只在项目层搬，软件根不跨他人目录。 */
export function makePendingMigrate(from, to, at = Date.now(), { authorized = false } = {}) {
  const f = normalizeCompatDir(from)
  const t = normalizeCompatDir(to)
  // 同档（from === to）只在 authorized 时允许：首次弹窗里探测到兼容配置根目录、用户也选了兼容配置档并勾了迁移——
  // 要搬的是「他人根 → 自有软件根」这一层（兼容配置根目录/项目记忆文件 → $DSH_HOME/.agent_config/项目记忆文件），
  // 档名相同不等于没东西可搬。无 authorized 的同档（切档选回原档）没意义 → null。
  if (!f || !t || (f === t && !authorized)) return null
  return { from: f, to: t, at, done: [], conflicts: [], reminded: 0, ...(authorized ? { authorized: true } : {}) }
}

/** 递归列出目录下全部文件（相对路径，posix 分隔符；目录缺席 → []） */
function listFilesRecursive(dir, io) {
  const out = []
  let entries
  try {
    entries = io.readdirSync(dir, { withFileTypes: true })
  } catch {
    return out
  }
  for (const e of entries) {
    const full = path.join(dir, e.name)
    if (e.isDirectory()) out.push(...listFilesRecursive(full, io).map((r) => `${e.name}/${r}`))
    else if (e.isFile()) out.push(e.name)
  }
  return out
}

function countLines(io, file) {
  try {
    const t = io.readFileSync(file, 'utf8')
    return t === '' ? 0 : t.replace(/\r?\n$/, '').split(/\r?\n/).length
  } catch {
    return null
  }
}

/**
 * 在一对目录之间搬某一类内容（纯函数面；不查 done、不落盘标识符）。
 * 目标已存在同名 = 冲突，不搬、登记。旧档只读（复制）。
 * 项目根裸记忆文件（档表 projectBareMemoryFiles / projectBareLocalFiles，如项目根项目记忆文件 → 项目根 AGENTS.md）
 *   **一律不自动搬**（搬但先问）：它会在项目根新增可见文件，归「冲突交给 AI」——
 *   登记 reason:'project-root'，由模型问用户后用 xx-style_migrate 执行。只在 layer==='project' 且给了 bareDir（项目根）时处理。
 * @returns {{ copied:string[], conflicts:Array<{file,from,to,fromLines,toLines,reason?}> }}
 */
export function migrateLayerKind({ kind, fromDir, toDir, profileFrom, profileTo, io = fs, layer = 'user', bareDir }) {
  const copied = []
  const conflicts = []
  const k = normalizeMigrateKind(kind)
  if (!k || !fromDir || !toDir || path.resolve(fromDir) === path.resolve(toDir)) return { copied, conflicts }
  const copyOne = (src, dst, label) => {
    if (io.existsSync(dst)) {
      conflicts.push({ file: label, from: src, to: dst, fromLines: countLines(io, src), toLines: countLines(io, dst) })
      return
    }
    io.mkdirSync(path.dirname(dst), { recursive: true })
    io.copyFileSync(src, dst)
    copied.push(label)
  }
  if (k === 'memory') {
    // 记忆文件改名按档表：项目记忆文件↔AGENTS.md、本地记忆文件↔AGENTS.local.md（目标档没有的名字不搬）。
    // 项目层只在目标档认 <project>/<dirName>/<memoryFile> 时搬（.zcode 不认 → 不搬，避免写到人家不读的位置）。
    if (layer !== 'project' || profileTo?.projectMemoryInConfigDir) {
      const names = [
        [profileFrom?.memoryFile, profileTo?.memoryFile],
        [profileFrom?.memoryLocalFile, profileTo?.memoryLocalFile],
      ]
      for (const [fromName, toName] of names) {
        if (!fromName || !toName) continue
        const src = path.join(fromDir, fromName)
        const dst = path.join(toDir, toName)
        if (!io.existsSync(src)) continue
        copyOne(src, dst, `memory/${fromName}→${toName}`)
      }
    }
    // 项目根裸文件：不搬，只登记（两档按序配对：兼容档的项目记忆文件 / 本地记忆文件 ↔ zcode 档的 AGENTS.md）
    if (layer === 'project' && bareDir) {
      const pairs = [
        ...(profileFrom?.projectBareMemoryFiles ?? []).map((n, i) => [n, profileTo?.projectBareMemoryFiles?.[i]]),
        ...(profileFrom?.projectBareLocalFiles ?? []).map((n, i) => [n, profileTo?.projectBareLocalFiles?.[i]]),
      ]
      for (const [fromName, toName] of pairs) {
        if (!fromName || !toName) continue
        const src = path.join(bareDir, fromName)
        if (!io.existsSync(src)) continue
        const dst = path.join(bareDir, toName)
        conflicts.push({
          file: `memory/project-root/${fromName}→${toName}`,
          from: src,
          to: dst,
          fromLines: countLines(io, src),
          toLines: io.existsSync(dst) ? countLines(io, dst) : null,
          reason: 'project-root',
        })
      }
    }
  } else {
    const sub = MIGRATE_SUBDIR[k]
    const srcRoot = path.join(fromDir, sub)
    const dstRoot = path.join(toDir, sub)
    for (const rel of listFilesRecursive(srcRoot, io)) {
      copyOne(path.join(srcRoot, rel), path.join(dstRoot, rel), `${sub}/${rel}`)
    }
  }
  return { copied, conflicts }
}

/** 该类内容是否已对某目标目录搬过（done 键 = `<kind>@<toDir>`） */
export function isMigrateLayerDone(pending, kind, toDir) {
  return !!pending?.done?.includes(`${normalizeMigrateKind(kind)}@${path.resolve(toDir)}`)
}

/**
 * 一对档之间、某个工作目录下该搬的目录对（用户层 + 项目层）。
 * 项目层记忆：目标档认 <project>/<dirName>/<memoryFile> 则搬；目标档认项目根裸文件则把它们登记为待问（不搬）；
 *   两者都不认 → 不进项目层。
 * @returns {Array<{layer:'project', fromDir:string, toDir:string, bareDir?:string}>}（user 层已取消：软件根不寄生）
 */
export function migrateLayerDirs({ pending, kind, profileTo, workdir, env = process.env, home = os.homedir() } = {}) {
  if (!pending) return []
  // profileTo 显式为 null（调用方的档里没有目标档）→ 不搬；undefined → 本地解析当前生效档
  const to = profileTo === undefined ? resolveCompatProfile({ env, home }) : profileTo
  if (!to || to.compatDir !== pending.to) return [] // 当前生效档不是迁移目标（如被 env 覆盖）→ 不搬
  const from = resolveCompatProfile({ compatDir: pending.from, env, home })
  const k = normalizeMigrateKind(kind)
  // 软件绝不寄生在别人的根目录里；项目目录里都是缓存，是信息，不是任何软件的资产，所以可以拿来用。
  // 要懒迁移别的软件根目录里的东西，必须有明确授权：
  //   · **项目层**（<wd>/<旧档名>/ → <wd>/<新档名>/）：切档懒迁移照常搬——那是项目里的缓存信息。
  //   · **软件根层**（他人根兼容配置根目录|~/.zcode → 自有根 $DSH_HOME/.agent_config）：**只在
  //     pending.authorized 时搬**（用户在首次弹窗勾了迁移=明确授权）。没授权绝不碰他人根。
  //     来源目录按档名直接拼（resolveCompatProfile 的 globalRoot 现在恒为自有根，不能当来源用）。
  const out = []
  if (pending.authorized === true) {
    const userHome = resolveUserHome({ home })
    const ownerRoot = pending.from === '.claude' ? path.join(userHome, '.claude') : path.join(userHome, '.zcode')
    out.push({ layer: 'user', fromDir: ownerRoot, toDir: to.globalRoot, authorized: true })
  }
  // 项目层只在档名不同时搬（项目兼容配置目录 → <wd>/.agent_config）；同档时 fromDir === toDir，搬等于自己复制自己
  if (workdir && pending.from !== pending.to) {
    const wd = path.resolve(workdir)
    const toDir = to.projectDir(wd)
    const bareRecognized = (to.projectBareMemoryFiles?.length ?? 0) > 0 || (to.projectBareLocalFiles?.length ?? 0) > 0
    if (k !== 'memory' || to.projectMemoryInConfigDir || bareRecognized) {
      out.push({ layer: 'project', fromDir: from.projectDir(wd), toDir, bareDir: wd })
    }
  }
  return out
}

/** 把结果记回标识符：done 追加层键；conflicts 按 kind+file+to 去重合并。失败不抛。 */
export function recordMigrateResult(kind, layerResults, { env = process.env, home = os.homedir() } = {}) {
  const k = normalizeMigrateKind(kind)
  if (!k) return { ok: false, error: 'unknown-kind' }
  const cur = readCompatSettings({ env, home }).pendingMigrate
  if (!cur) return { ok: false, error: 'no-pending' }
  const done = new Set(cur.done)
  const conflicts = [...cur.conflicts]
  const seen = new Set(conflicts.map((c) => `${c.kind}|${c.file}|${c.to}`))
  for (const r of layerResults) {
    if (!r?.ran || !r.toDir) continue
    // 只有真搬过东西才记 done（ran 即记会导致「工作区无 兼容配置目录/」时
    // done 里留下 memory@<ws>/.agent_config 这类空跑登记，
    // 工作区磁盘上并没有多出任何文件，属噪音）。
    // migrateLayerKind 返回 { copied, conflicts }，copied 是**数组**（实际搬成的文件列表），
    // 不是计数；copied 空且无冲突 = 该层无事可做，不记。
    const copiedLen = Array.isArray(r.copied) ? r.copied.length : Number.isFinite(r.copied) ? r.copied : null
    if (copiedLen === 0 && (r.conflicts?.length ?? 0) === 0) continue
    done.add(`${k}@${path.resolve(r.toDir)}`)
    for (const c of r.conflicts) {
      const key = `${k}|${c.file}|${c.to}`
      if (seen.has(key)) continue
      seen.add(key)
      conflicts.push({ kind: k, ...c })
    }
  }
  return writePendingMigrate({ ...cur, done: [...done], conflicts }, { env, home })
}

/**
 * 各包扫描前的总入口（懒迁移；同步版——各包扫描函数均为同步）：有标识符且该类对该层未搬过 → 搬 → 记结果。
 * @param {'memory'|'agents'|'commands'|'skills'|'styles'} kind（'output-styles' 为别名）
 * @param {object} [o]
 *   profiles?: object[]   调用方本次扫描用的档对象（M1 getCompatProfile 产物；取 compatDir===pending.to 的那个为目标档）
 *   profileTo?: object    目标档（给了 profiles 则忽略）
 *   workdir?: string      项目工作目录（给了才搬项目层）
 *   fs?: object           测试注入
 * @returns {{pending:boolean, kind:string|null, from?:string, to?:string, copied:string[], conflicts:Array}}
 */
export function consumePendingMigrateSync(kind, { profiles, profileTo, workdir, env = process.env, home = os.homedir(), fs: io = fs } = {}) {
  const k = normalizeMigrateKind(kind)
  const empty = { pending: false, kind: k, copied: [], conflicts: [] }
  const pending = readPendingMigrate({ env, home })
  if (!k || !pending) return empty
  let to = profileTo
  if (to === undefined && Array.isArray(profiles)) to = profiles.find((p) => p?.compatDir === pending.to) ?? null
  if (to === undefined) to = resolveCompatProfile({ env, home }) // 供文件名映射（memory 用 profileTo.memoryFile）
  const layers = migrateLayerDirs({ pending, profileTo: to, workdir, env, home, kind: k })
  const layerResults = []
  const copied = []
  for (const L of layers) {
    if (isMigrateLayerDone(pending, k, L.toDir)) continue
    const from = resolveCompatProfile({ compatDir: pending.from, env, home })
    const r = migrateLayerKind({ kind: k, fromDir: L.fromDir, toDir: L.toDir, profileFrom: from, profileTo: to, io, layer: L.layer, bareDir: L.bareDir })
    layerResults.push({ ...L, ...r, ran: true })
    copied.push(...r.copied)
  }
  if (layerResults.length) {
    recordMigrateResult(k, layerResults, { env, home })
    try {
      console.warn(`[xx-style 迁移] ${k}: ${pending.from} → ${pending.to}，搬运 ${copied.length} 个，冲突 ${layerResults.reduce((n, r) => n + r.conflicts.length, 0)} 个`)
    } catch { /* 静默 */ }
  }
  const after = readPendingMigrate({ env, home })
  return { pending: true, kind: k, from: pending.from, to: pending.to, copied, conflicts: after?.conflicts ?? [] }
}

/** consumePendingMigrateSync 的异步包装（工单签名的 async 形态；行为完全相同） */
export async function consumePendingMigrate(kind, opts = {}) {
  return consumePendingMigrateSync(kind, opts)
}

/** 提醒计数 +1（返回新计数；无 pending → 0） */
export function bumpMigrateReminded({ env = process.env, home = os.homedir() } = {}) {
  const cur = readPendingMigrate({ env, home })
  if (!cur) return 0
  const n = (cur.reminded ?? 0) + 1
  writePendingMigrate({ ...cur, reminded: n }, { env, home })
  return n
}

/** 去掉一条已处理的冲突登记 */
export function resolveMigrateConflict(kind, file, opts = {}) {
  const k = normalizeMigrateKind(kind)
  const cur = readPendingMigrate(opts)
  if (!k || !cur) return { ok: false, error: 'no-pending' }
  const conflicts = cur.conflicts.filter((c) => !(c.kind === k && c.file === file))
  return writePendingMigrate({ ...cur, conflicts }, opts)
}

/**
 * 执行用户对一条冲突的决定（模型经 xx-style_migrate 工具调；路径只取登记里的，不信模型给的路径）。
 *   keep-new   保留新档（只去登记，不动文件）
 *   overwrite  用旧档覆盖新档（先备份新档为 <名>.before-migrate<扩展名>）
 *   keep-both  两者并存（旧档另存为 <名>.from-<旧档名><扩展名>）
 */
export function applyMigrateDecision(kind, file, action, { env = process.env, home = os.homedir(), fs: io = fs } = {}) {
  const k = normalizeMigrateKind(kind)
  const cur = readPendingMigrate({ env, home })
  const c = cur?.conflicts.find((x) => x.kind === k && x.file === file)
  if (!c) return { ok: false, error: 'no-such-conflict' }
  try {
    if (action === 'overwrite') {
      // 新档原文件存在才备份（项目根裸文件这类「目标尚不存在」的待问项没有可备份的）
      if (io.existsSync(c.to)) io.copyFileSync(c.to, `${c.to}.before-migrate${path.extname(c.to)}`)
      io.mkdirSync(path.dirname(c.to), { recursive: true })
      io.copyFileSync(c.from, c.to)
    } else if (action === 'keep-both') {
      const ext = path.extname(c.to)
      const base = path.basename(c.to, ext)
      const dst = path.join(path.dirname(c.to), `${base}.from-${cur.from.replace(/^\./, '')}${ext}`)
      if (io.existsSync(dst)) return { ok: false, error: `并存目标已存在：${dst}` }
      io.mkdirSync(path.dirname(c.to), { recursive: true })
      io.copyFileSync(c.from, dst)
    } else if (action !== 'keep-new') {
      return { ok: false, error: `action 只支持 'keep-new' | 'overwrite' | 'keep-both'` }
    }
  } catch (e) {
    return { ok: false, error: e?.message ?? String(e) }
  }
  const r = resolveMigrateConflict(k, file, { env, home })
  return { ok: r.ok, action, file, error: r.error }
}

/** 给模型看的冲突清单文本（无冲突 → ''）。本次注入后请调 bumpMigrateReminded()。
 *  reason==='project-root'（项目根裸记忆文件，目标尚不存在）单列一段：它不是「新档已有同名」，而是「搬了会在项目根新增可见文件」。 */
export function migrateNoticeText(pending) {
  if (!pending || !pending.conflicts?.length) return ''
  const rootItems = pending.conflicts.filter((c) => c.reason === 'project-root')
  const items = pending.conflicts.filter((c) => c.reason !== 'project-root')
  const lines = items.map((c) => `- ${c.file}（旧 ${c.from} / 新 ${c.to}）`)
  let text = ''
  if (items.length) {
    text += `[xx-style 迁移] 从 ${pending.from} 切换到 ${pending.to}，以下文件在新档已存在，未自动覆盖：\n${lines.join('\n')}\n`
  }
  if (rootItems.length) {
    text += `[xx-style 迁移] 以下是项目根的记忆文件，新档用另一个名字读它。没有自动搬，因为搬了会在项目根新增可见文件：\n`
      + rootItems.map((c) => `- ${c.file}（${path.basename(c.from)} → ${path.basename(c.to)}，位置 ${path.dirname(c.to)}）`).join('\n') + '\n'
  }
  return text + '用户可决定：保留新档 / 用旧档覆盖 / 两者并存（项目根文件则是：搬过去 / 不搬）。需要时用 ask_user_question 向用户确认。\n'
}

/** 兼容别名 */
export const formatMigrateConflictsNotice = migrateNoticeText

/** 读本族设置文件里的 compatDir（缺席/非法/读失败 → null，不抛）。 */
export function readCompatDirFile(opts = {}) {
  return readCompatSettings(opts).compatDir
}

/** 档名归一：只接受三个预设档，其余（含自定义目录名）→ null。 */
export function normalizeCompatDir(v) {
  const s = typeof v === 'string' ? v.trim() : ''
  return Object.hasOwn(COMPAT_PROFILES, s) ? s : null
}

/**
 * config.compatDir 取值：Loader 下 Volatile 引用（有 .get()）或纯字符串/缺省，两种都收。
 * 返回 { value:string|null, error:string|null }：非法值给 error（调用方记日志、落探测缺省）。
 */
export function readCompatDirConfig(raw) {
  let v = raw
  if (raw && typeof raw === 'object' && typeof raw.get === 'function') {
    try { v = raw.get() } catch (e) { return { value: null, error: `compatDir.get() threw: ${e?.message ?? e}` } }
  }
  if (v === undefined || v === null || (typeof v === 'string' && v.trim() === '')) return { value: null, error: null }
  const key = normalizeCompatDir(v)
  return key
    ? { value: key, error: null }
    : { value: null, error: `invalid compatDir ${JSON.stringify(v)}：只接受 ${Object.keys(COMPAT_PROFILES).join(' | ')}` }
}

/* ───────── 插件配置键改名过渡（旧键保留一个大版本） ───────── */

/** 已改名的插件配置键：旧键 → 新键。过渡期结束后删本表与 migrateLegacyConfigKeys。 */
export const LEGACY_CONFIG_KEYS = Object.freeze({
  claudeConfigDir: 'compatConfigDir',
  includeCcSources: 'includeCompatSources',
})

/**
 * 插件 config 的旧键迁移（各包 apply 入口 / normalizeConfig 首行调用；不改传入对象，返回浅拷贝）：
 *   · 只写旧键 → 值搬到新键并打一行弃用日志（旧配置照常生效；includeCcSources 不会静默变关）；
 *   · 新旧都写 → 新键优先并告警；
 *   · 只写新键或都没写 → 原样返回、不打日志。
 */
export function migrateLegacyConfigKeys(config, tag = 'xx-style') {
  if (!config || typeof config !== 'object') return config
  const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k)
  let out = null
  for (const [oldKey, newKey] of Object.entries(LEGACY_CONFIG_KEYS)) {
    if (!has(config, oldKey)) continue
    out = out ?? { ...config }
    if (has(config, newKey)) {
      legacyConfigWarn(`[${tag}] 配置键 ${oldKey} 与 ${newKey} 同时出现：已按新键 ${newKey} 生效；请删除旧键 ${oldKey}（下个大版本起不再识别）`)
    } else {
      out[newKey] = config[oldKey]
      legacyConfigWarn(`[${tag}] 配置键 ${oldKey} 已改名为 ${newKey}（弃用，下个大版本起不再识别）：本次已按新键生效，请更新配置`)
    }
  }
  return out ?? config
}

function legacyConfigWarn(msg) {
  try { console.warn(msg) } catch { /* 进程收尾期静默 */ }
}

/* ───────── 探测缺省（只决定「用户没选时用哪档」） ───────── */

/** 「有配置」判定的文件/目录名（空目录不算）。 */
const COMPAT_HOME_MARKERS = ['settings.json', 'CLAUDE.md', 'agents', 'commands', 'skills']
const ZCODE_HOME_MARKERS = ['AGENTS.md', path.join('cli', 'config.json'), 'commands', 'skills']

/**
 * 探测缺省档：兼容配置根目录有配置 → 兼容配置档（目录名 = COMPAT_OPTION_ORDER 首项，与下方返回值一致）；否则 ~/.zcode 有配置 → '.zcode'；都没有 → '.agent_config'。
 * @returns {{ preselect:string, reason:string }}
 */
export function detectCompatPreselect({ home = os.homedir(), exists = (p) => fs.existsSync(p) } = {}) {
  const userHome = resolveUserHome({ home })
  const compatDirPath = path.join(userHome, '.claude')
  if (COMPAT_HOME_MARKERS.some((m) => exists(path.join(compatDirPath, m)))) {
    return { preselect: '.claude', reason: '检测到兼容配置根目录有配置' }
  }
  const zcodeDir = path.join(userHome, '.zcode')
  if (ZCODE_HOME_MARKERS.some((m) => exists(path.join(zcodeDir, m)))) {
    return { preselect: '.zcode', reason: '检测到 ~/.zcode 有配置' }
  }
  return { preselect: '.agent_config', reason: '未检测到兼容配置根目录或 ~/.zcode 的配置' }
}

/**
 * 当前生效的档名：显式入参 > env XX_STYLE_COMPAT_DIR > config.compatDir > 探测缺省。永远有值。
 * @returns {{ compatDir:string, source:'explicit'|'env'|'file'|'config'|'detected', error:string|null }}
 */
export function resolveCompatDir({ compatDir, env = process.env, config, home = os.homedir() } = {}) {
  const errs = []
  const bad = (raw) => (typeof raw === 'string' && raw.trim() !== ''
    ? `invalid compatDir ${JSON.stringify(raw)}：只接受 ${Object.keys(COMPAT_PROFILES).join(' | ')}`
    : null)
  const e = normalizeCompatDir(compatDir)
  if (e) return { compatDir: e, source: 'explicit', error: null }
  const explicitErr = bad(compatDir)
  if (explicitErr) errs.push(explicitErr)
  const envRaw = envValue(env, COMPAT_DIR_ENV)
  const v = normalizeCompatDir(envRaw)
  if (v) return { compatDir: v, source: 'env', error: errs.length ? errs.join('；') : null }
  if (envRaw) errs.push(bad(envRaw))
  // 本族设置文件（设置页下拉写入的落点；固定 $DSH_HOME/.agent_config/settings.json）
  const f = readCompatDirFile({ env, home })
  if (f) return { compatDir: f, source: 'file', error: errs.length ? errs.join('；') : null }
  const c = readCompatDirConfig(config?.[COMPAT_DIR_CONFIG_KEY])
  if (c.value) return { compatDir: c.value, source: 'config', error: errs.length ? errs.join('；') : null }
  if (c.error) errs.push(c.error)
  const d = detectCompatPreselect({ home })
  return {
    compatDir: d.preselect,
    source: 'detected',
    error: errs.length ? `${errs.join('；')}；落探测缺省（${d.reason}）` : null,
  }
}

/**
 * 软件根（全局配置目录）——软件绝不寄生在别人的根目录里，这是底线也是原则；
 * 项目目录里都是缓存，是信息，不是任何软件的资产，所以可以拿来用：
 *
 *   · 软件根恒为本族自有目录 `$DSH_HOME/.agent_config`（或 AGENT_CONFIG_DIR 显式覆盖），
 *     **与所选档无关**。绝不指向兼容配置根目录、~/.zcode 或任何他人目录。
 *   · 所选档（compatDir）只决定**项目层**用哪个隐藏目录名（见 profile.projectDir）：
 *     `兼容配置目录/` / `.zcode/` / `.agent_config/`——那是项目里的信息，可以拿来用。
 *   · 别人的根目录里的东西（兼容配置根目录/项目记忆文件、agents/…）不读、不自动搬；若要搬，
 *     必须有用户明确授权（设置页勾「迁移」+ 切档 = 显式授权；首次选档不自动搬）。
 */
function globalRootOf(_key, { env = process.env, home = os.homedir() } = {}) {
  return envValue(env, 'AGENT_CONFIG_DIR') ?? path.join(resolveDshStateDir({ env, home }), '.agent_config')
}

/**
 * 解析出完整档对象（永远有值）。
 * 返回 = 表项字段 + { compatDir, source, error, globalRoot（绝对路径）, stateFile（绝对路径）,
 *   projectDir(workdir), pluginManifestDirnames }。
 */
export function resolveCompatProfile({ compatDir, env = process.env, home = os.homedir(), config } = {}) {
  const r = resolveCompatDir({ compatDir, env, config, home })
  const globalRoot = globalRootOf(r.compatDir, { env, home })
  const table = COMPAT_PROFILES[r.compatDir]
  // 全局 state 文件：恒在自有软件根下（不随所选配置档指向全局配置文件）
  const stateFile = table.stateRel === null
    ? path.join(globalRoot, 'state.json')
    : path.join(globalRoot, ...table.stateRel)
  return Object.freeze({
    ...table,
    compatDir: r.compatDir,
    source: r.source,
    error: r.error,
    globalRoot,
    stateFile,
    /** 项目目录： <workdir>/<dirName> */
    projectDir: (workdir) => path.join(path.resolve(workdir), table.dirName),
    pluginManifestDirnames: PLUGIN_MANIFEST_DIRNAMES,
  })
}

/** 旧名单根兼容出口：所选档的全局根。 */
export function resolveCompatConfigDir(opts = {}) {
  return resolveCompatProfile(opts).globalRoot
}
