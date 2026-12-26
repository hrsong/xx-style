// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-commands-skills/src/skills-reg.js — DSH 技能注册适配（双通道并存的技能面）
 *
 * DSH 技能契约（@deepseek-ai/dsh-skill lib/types/index.d.ts，宿主 d.ts 权威）：
 *   - ctx.skills.register(skill: SkillRegistration)：{ name(kebab-case), description, content,
 *     whenToUse?, path?, metadata?, invocation?{modelInvocable,userInvocable}, provider? }
 *   - isSkillName 词法（dsh-skill lib/index.js SKILL_NAME）：小写字母数字连字符，
 *     'init'/'clear'/'review'/'foo-bar'/'compact1'/'a'=true；'foo:bar'/'foo bar'/'Foo'/'my_cmd'/
 *     'cmd.d'/中文=false。
 *   - 同名 same-layer first-wins（register 拿 no-op disposer + warn，不抛，index.js:197-199）
 *   - 注册经 ctx.get('skills') 免注入查询（inject 纪律〔S4〕B1）；服务缺席=技能面整体降级不抛。
 *
 * 命令名 → DSH 技能名转换 toSkillName：冒号命名空间/下划线/点/
 * 空格/大写 → kebab-case。转换后与 isSkillName 词法不符的条目跳过并记录（不静默丢）。
 */
import * as fs from 'node:fs'
import path from 'node:path'
import { splitMarkdownHeader } from './commands-parse.js'
import { consumePendingMigrateSync, resolveCompatProfile } from './home.mjs'

/**
 * 命令名 → DSH kebab-case 技能名。
 * 'deploy:web' → 'deploy-web'；'my_cmd' → 'my-cmd'；'Foo' → 'foo'；'cmd.d' → 'cmd-d'。
 */
export function toSkillName(raw) {
  if (typeof raw !== 'string') return ''
  return raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
}

/** 本地 isSkillName 同词法实现（词法见模块头注；宿主注册时仍以其自身校验为准） */
export function isDshSkillName(name) {
  return /^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)
}

/**
 * 扫描 skills 目录（目录格式 <dir>/skills/<name>/SKILL.md；commands 目录的 SKILL.md 兼容面不承载）。
 * @returns {{ entries: Array<{name, skillName, description, whenToUse, content, sourcePath, source}>, errors: string[] }}
 *
 * 配置档（src/home.mjs）：选中后只认这一个——user 层 <档.globalRoot>/skills，
 * 项目层 <workdir>/<档.dirName>/skills；roots 序 user → project。
 * @param {object} [compatProfile] 配置档（M1 getCompatProfile 产物；缺省本地 resolveCompatProfile()）
 * @param {string} [compatDir] 显式选档（测试注入；给了 compatProfile 则忽略）
 * @param {string} [compatConfigDir] 覆盖用户级根（测试注入；给了即只收它）
 */
export function scanSkillsDirs({ compatConfigDir, compatDir, compatProfile, workdir, migrate } = {}) {
  const entries = []
  const errors = []
  const roots = []
  const profile = compatProfile ?? resolveCompatProfile({ compatDir })
  // 懒迁移：切档时勾了「迁移」→ 扫描前把旧档 skills 搬到新档（冲突不覆盖，登记给模型问用户）。
  // compatConfigDir 单根注入（测试/显式重定位）时不搬。
  if (compatConfigDir === undefined && migrate !== false) {
    consumePendingMigrateSync('skills', { profiles: [profile], workdir })
  }
  const userRoot = compatConfigDir ?? profile.globalRoot
  if (userRoot) roots.push({ dir: path.join(userRoot, 'skills'), source: 'user' })
  if (workdir) {
    roots.push({ dir: path.join(workdir, profile.dirName, 'skills'), source: 'project' })
  }
  for (const { dir, source } of roots) {
    let children
    try {
      children = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const child of children) {
      if (!child.isDirectory()) continue
      const skillFilePath = path.join(dir, child.name, 'SKILL.md')
      try {
        // 剥 UTF-8 BOM（同 commands-parse.js loadMarkdownCommandFile）
        const raw = fs.readFileSync(skillFilePath, 'utf8').replace(/^\uFEFF/, '')
        const { frontmatter, content } = splitMarkdownHeader(raw)
        const description = frontmatter.description || ''
        entries.push({
          name: child.name,
          skillName: toSkillName(child.name),
          description,
          whenToUse: frontmatter.when_to_use || '',
          userInvocable: frontmatter['user-invocable'] !== 'false',
          content,
          sourcePath: skillFilePath,
          source,
        })
      } catch (e) {
        if (e?.code !== 'ENOENT') {
          errors.push(`skill ${skillFilePath}: ${e?.message ?? e}`)
        }
        // 无 SKILL.md 的目录跳过
      }
    }
  }
  return { entries, errors }
}

/**
 * 把命令表条目 + skills 目录条目注册进 DSH SkillRegistry。
 * @param {object} ctx   cordis 上下文（apply 第一参）
 * @param {Array} commandEntries  entriesForSkills(table) 的输出
 * @param {Array} skillDirEntries scanSkillsDirs().entries 的输出
 * @returns {{ disposers: Function[], registered: string[], skipped: Array<{name, reason}>, errors: string[] }}
 */
export function registerSkillsToHost(ctx, commandEntries, skillDirEntries) {
  const disposers = []
  const registered = []
  const skipped = []
  const errors = []

  const registry = ctx.get?.('skills')
  if (!registry || typeof registry.register !== 'function') {
    errors.push(
      'ctx.get("skills") 缺席或无 register——技能面整体降级（宿主未启用 skill 服务）；命令直敲面不受影响',
    )
    return { disposers, registered, skipped, errors }
  }

  const seen = new Set()
  const registerOne = (name, def) => {
    if (!name) {
      skipped.push({ name, reason: '空技能名' })
      return
    }
    if (!isDshSkillName(name)) {
      skipped.push({ name, reason: '不符合 DSH kebab-case 词法（isSkillName）' })
      return
    }
    if (seen.has(name)) {
      skipped.push({ name, reason: '同名重复（同层 first-wins，后续跳过）' })
      return
    }
    seen.add(name)
    try {
      const undo = registry.register(def)
      if (typeof undo === 'function') disposers.push(undo)
      registered.push(name)
    } catch (e) {
      errors.push(`register ${name}: ${e?.message ?? e}`)
    }
  }

  // M5 注册的技能一律 invocation.userInvocable=false：宿主自有 user-explicit skill invocation 通道
  // （dsh-skill lib/types/index.d.ts:114-127）会消费 '/' 词元并注入技能体，与 M5 pre-step 直敲抢同一输入；
  // 用户直敲由 M5 pre-step 独占，技能面由模型经 skill 工具调用（modelInvocable:true）。
  const MODEL_ONLY_INVOCATION = { modelInvocable: true, userInvocable: false }

  // 双通道①：命令 → 技能（模型经 skill 工具调用同一批能力）
  for (const entry of commandEntries) {
    const skillName = toSkillName(entry.commandName ?? entry.name)
    const description =
      entry.description ||
      (entry.type === 'host-op'
        ? `宿主操作命令 /${entry.name}（DSH 不可达，说明型技能）`
        : `命令 /${entry.name}`)
    registerOne(skillName, {
      name: skillName,
      description,
      whenToUse: entry.dshReachability || undefined,
      invocation: MODEL_ONLY_INVOCATION,
      content:
        entry.type === 'host-op'
          ? `命令 /${entry.name}：${entry.sourceEffect ?? entry.description}。\nDSH 可达性：${entry.dshReachability}\n替代路径：${entry.alternative ?? '无'}`
          : entry.content ?? '',
      source: 'runtime',
      metadata: {
        sourceCommand: entry.commandName ?? entry.name,
        compatSource: entry.source,
        compatSourcePath: entry.sourcePath ?? null,
        argumentHint: entry.argumentHint ?? '',
        m5Module: 'xx-style-commands-skills',
      },
      path: typeof entry.sourcePath === 'string' && !entry.sourcePath.startsWith('builtin:')
        ? entry.sourcePath
        : undefined,
    })
  }

  // 双通道②：兼容配置目录/skills/<name>/SKILL.md → 技能
  // 注：skills/ 目录缺省 user-invocable:true（可敲 /skill-name）——该用户通道在 DSH
  // 由宿主 user-explicit invocation 承载（SKILL.md 原生同构面），宿主不抢词元；此处保持
  // 协议语义：user-invocable 未显式 false 时允许宿主通道（s.userInvocable !== false）。
  for (const s of skillDirEntries) {
    registerOne(s.skillName, {
      name: s.skillName,
      description: s.description || `兼容 skill ${s.name}`,
      whenToUse: s.whenToUse || undefined,
      invocation: { modelInvocable: true, userInvocable: s.userInvocable !== false },
      content: s.content,
      source: 'runtime',
      metadata: {
        sourceSkill: s.name,
        compatSource: s.source,
        compatSourcePath: s.sourcePath,
        m5Module: 'xx-style-commands-skills',
      },
      path: s.sourcePath,
    })
  }

  return { disposers, registered, skipped, errors }
}
