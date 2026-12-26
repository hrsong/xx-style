// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * config-tool.mjs — Config 工具：读取/修改用户设置（全局 JSON 与 settings.json 两个落点）。
 *
 * 写入前校验枚举/布尔；同值短路不重写；全局文件默认落在所选配置档的 state 文件（自有软件根），
 * 旧式 .config.json 仅当它位于自有软件根内才作为 legacy 回退采用。
 */
import * as fs from 'node:fs'
import * as path from 'node:path'
import { loadCompatConfig } from '@howardsong/xx-style-settings'
import { declareSideEffects } from './metadata.mjs'
import { safeParseJson, textBlocks } from './util.mjs'

export const CONFIG_TOOL_NAME = 'Config'

export const THEME_NAMES = ['dark', 'light', 'light-daltonized', 'dark-daltonized', 'light-ansi', 'dark-ansi']
export const EDITOR_MODES = ['normal', 'vim']
export const NOTIFICATION_CHANNELS = ['auto', 'iterm2', 'iterm2_with_bell', 'terminal_bell', 'kitty', 'ghostty', 'notifications_disabled']
export const TEAMMATE_MODES = ['auto', 'tmux', 'in-process']
export const MODEL_FALLBACK_OPTIONS = ['sonnet', 'opus', 'haiku', 'inherit', 'default']
const PERMISSION_MODES = ['acceptEdits', 'bypassPermissions', 'default', 'dontAsk', 'plan']

/** 支持的 16 个非门控设置（固定顺序）；source: global=全局 JSON，settings=settings.json */
export const SETTING_CATALOG = {
  theme: { type: 'enum', options: THEME_NAMES, source: 'global', description: '界面主题配色' },
  editorMode: { type: 'enum', options: EDITOR_MODES, source: 'global', description: '输入编辑器模式' },
  verbose: { type: 'boolean', source: 'global', description: '是否输出详细过程信息' },
  preferredNotifChannel: { type: 'enum', options: NOTIFICATION_CHANNELS, source: 'global', description: '通知渠道偏好' },
  autoCompactEnabled: { type: 'boolean', source: 'global', description: '是否自动压缩会话上下文' },
  autoMemoryEnabled: { type: 'boolean', source: 'global', description: '是否自动维护记忆' },
  autoDreamEnabled: { type: 'boolean', source: 'global', description: '是否启用后台自动整理' },
  fileCheckpointingEnabled: { type: 'boolean', source: 'global', description: '是否启用文件改动检查点' },
  showTurnDuration: { type: 'boolean', source: 'global', description: '是否显示每轮耗时' },
  terminalProgressBarEnabled: { type: 'boolean', source: 'global', description: '是否在终端显示进度条' },
  todoFeatureEnabled: { type: 'boolean', source: 'global', description: '是否启用待办清单功能' },
  model: { type: 'enum', options: MODEL_FALLBACK_OPTIONS, source: 'settings', description: '默认模型（fallback word list）' },
  alwaysThinkingEnabled: { type: 'boolean', source: 'global', description: '是否始终启用扩展思考' },
  'permissions.defaultMode': { type: 'enum', options: PERMISSION_MODES, source: 'settings', description: '默认权限模式' },
  language: { type: 'string', source: 'settings', description: '界面与回复语言' },
  teammateMode: { type: 'enum', options: TEAMMATE_MODES, source: 'settings', description: '协作代理的终端模式' },
}

export function isSupported(key) {
  return typeof key === 'string' && Object.hasOwn(SETTING_CATALOG, key)
}

export function settingSpec(key) {
  return isSupported(key) ? SETTING_CATALOG[key] : null
}

export function keySegments(key) {
  return String(key).split('.')
}

export const parameters = {
  type: 'object',
  properties: {
    setting: { type: 'string', description: '要读取或修改的设置键名（见工具说明中的键表）' },
    value: {
      description: '要写入的新值；省略 value 表示读取当前值。布尔键接受 true/false 或字符串 "true"/"false"',
    },
  },
  required: ['setting'],
}

export const outputSchema = {
  type: 'object',
  properties: {
    success: { type: 'boolean' },
    operation: { type: 'string' },
    setting: { type: 'string' },
    value: {},
    newValue: {},
    error: { type: 'string' },
  },
}

/** 单个设置键在说明文本里的一行：`- 键: 取值形态；说明` */
function describeSetting(name, spec) {
  let shape
  if (spec.type === 'enum') shape = spec.options.map((value) => `"${value}"`).join(', ')
  else if (spec.type === 'boolean') shape = 'true 或 false（布尔键）'
  else shape = '字符串'
  return ['-', name + ':', shape + '；' + spec.description].join(' ')
}

/** 生成 Config 工具说明文本（两节：全局 JSON 与 settings.json） */
export function buildConfigGuide() {
  // 按键声明的落点分桶（保持 SETTING_CATALOG 的书写顺序）
  const buckets = new Map([
    ['global', []],
    ['settings', []],
  ])
  for (const [name, spec] of Object.entries(SETTING_CATALOG)) {
    buckets.get(spec.source)?.push(describeSetting(name, spec))
  }
  const modelChoices = MODEL_FALLBACK_OPTIONS.map((value) => `"${value}"`).join(', ')
  const preamble = [
    '# Config 工具',
    '读取或修改用户设置。入参为 {"setting": "...", "value": ...}：omit "value" 表示读取当前值；带 "value" 表示写入新值。',
    '- booleans take true/false：布尔键既可传 true/false，也接受字符串 "true"/"false"。',
    `- model 键的有效值另有 fallback word list ${modelChoices}；列表外的值会被拒绝。`,
    '- 枚举键只接受下列列出的有效值；写入非法值时返回 Invalid value 错误并说明允许的选项。',
    '- 读取示例：{"setting":"theme"}    写入示例：{"setting":"verbose","value":true}',
    '### Stored user-wide (~/.claude.json)',
  ]
  const closing = ['### Stored per project (settings.json)', ...buckets.get('settings'), '- permissions.defaultMode 即默认权限模式（可选值见上）。']
  return [...preamble, ...buckets.get('global'), ...closing].join('\n')
}

function getByPath(obj, parts) {
  let cur = obj
  for (const p of parts) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = cur[p]
  }
  return cur
}

function setByPath(obj, parts, value) {
  let cur = obj
  for (let i = 0; i < parts.length - 1; i++) {
    const p = parts[i]
    if (!cur[p] || typeof cur[p] !== 'object' || Array.isArray(cur[p])) cur[p] = {}
    cur = cur[p]
  }
  cur[parts[parts.length - 1]] = value
}

/** 解析配置落点：M1 契约面（compatConfigDir/userSettings）+ 全局文件（自有软件根 legacy/state） */
export function resolvePaths(cwd, overrides = {}) {
  const ov = overrides && typeof overrides === 'object' ? overrides : {}
  const cfg = loadCompatConfig(cwd ?? process.cwd(), {
    ...(ov.compatProfile ? { compatProfile: ov.compatProfile } : {}),
    ...(ov.compatDir ? { compatDir: ov.compatDir } : {}),
    ...(ov.compatConfigDir ? { compatConfigDir: ov.compatConfigDir } : {}),
    ...(ov.managedRoot ? { managedRoot: ov.managedRoot } : {}),
  })
  const profile = cfg.compatProfile
  const compatConfigDir = ov.compatConfigDir ?? cfg.compatConfigDir
  const userSettings = ov.userSettingsPath ?? cfg.paths.userSettings
  let globalFile = ov.globalConfigFile
  if (!globalFile) {
    const ownRoot = profile?.globalRoot ?? path.dirname(userSettings)
    const legacy = path.join(ownRoot, '.config.json')
    if (fs.existsSync(legacy)) globalFile = legacy
    else globalFile = profile?.stateFile ?? path.join(ownRoot, 'state.json')
  }
  return {
    compatConfigDir,
    compatDir: profile?.compatDir,
    userSettings,
    userSettingsPath: userSettings,
    globalFile,
    globalConfigFile: globalFile,
  }
}

function readJsonObject(file) {
  try {
    if (!fs.existsSync(file)) return {}
    const v = JSON.parse(fs.readFileSync(file, 'utf8'))
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
  } catch {
    return {}
  }
}

function writeJsonObject(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', 'utf8')
}

function invalidValueError(setting, value, desc) {
  const allowed = desc.type === 'enum' ? desc.options : desc.type === 'boolean' ? ['true', 'false'] : []
  return `Invalid value "${String(value)}" for ${setting}：不在允许的选项内（not allowed / invalid option；allowed valid options: ${allowed.join(', ')}）`
}

/** Config 执行核心：get / set，入参 paths 为解析好的落点对象 */
export async function configExecute(args, paths) {
  const a = args && typeof args === 'object' ? args : {}
  const setting = a.setting
  if (!isSupported(setting)) {
    return {
      success: false,
      operation: a.value === undefined ? 'get' : 'set',
      setting,
      error: `未知设置 "${String(setting)}"（unknown / not supported setting）：不在 Config 支持表内`,
    }
  }
  const desc = SETTING_CATALOG[setting]
  const parts = keySegments(setting)
  const p = paths && typeof paths === 'object' ? paths : {}
  const file = desc.source === 'global' ? p.globalConfigFile ?? p.globalFile : p.userSettingsPath ?? p.userSettings

  if (a.value === undefined) {
    const obj = readJsonObject(file)
    const value = getByPath(obj, parts)
    return { success: true, operation: 'get', setting, value }
  }

  let coerced = a.value
  if (desc.type === 'boolean') {
    if (coerced === true || coerced === 'true') coerced = true
    else if (coerced === false || coerced === 'false') coerced = false
    else {
      return {
        success: false,
        operation: 'set',
        setting,
        error: `Invalid boolean value for ${setting}："${String(a.value)}" 无效——布尔键必须为 true 或 false（booleans must be true or false）`,
      }
    }
  } else if (desc.type === 'enum') {
    const candidate = String(coerced)
    if (!desc.options.includes(candidate)) {
      return {
        success: false,
        operation: 'set',
        setting,
        error: `${invalidValueError(setting, coerced, desc)}`,
      }
    }
    coerced = candidate
  } else {
    coerced = String(coerced)
  }

  const obj = readJsonObject(file)
  const oldValue = getByPath(obj, parts)
  if (oldValue === coerced) {
    return { success: true, operation: 'set', setting, oldValue, newValue: coerced, changed: false }
  }
  try {
    setByPath(obj, parts, coerced)
    writeJsonObject(file, obj)
  } catch (e) {
    return { success: false, operation: 'set', setting, error: `写入配置失败（write failed）：${e?.message ?? e}` }
  }
  return { success: true, operation: 'set', setting, oldValue, newValue: coerced, changed: true }
}

/** 渲染 Config 执行结果 */
export function renderResult(value) {
  const v = value && typeof value === 'object' ? value : {}
  if (!v.success) return `Config 操作失败（failed）：${v.error ?? 'unknown error'}`
  if (v.operation === 'get') {
    const shown = v.value === undefined ? '(unset / 未设置)' : JSON.stringify(v.value)
    return `Config 读取（get）：${v.setting} = ${shown}`
  }
  const changed = v.changed === false ? '（同值，无需改写 unchanged）' : '（已写入 updated / set）'
  return `Config 已更新 ${v.setting} = ${JSON.stringify(v.newValue)}${changed}`
}

/** 构造 Config 工具定义；pathOverrides 可钉死 compatConfigDir/userSettingsPath/globalConfigFile */
export function defineConfigTool(pathOverrides = {}) {
  const ov = pathOverrides && typeof pathOverrides === 'object' ? pathOverrides : {}
  const pathsFor = (exec) => {
    if (ov.globalConfigFile && ov.userSettingsPath) {
      return {
        compatConfigDir: ov.compatConfigDir,
        userSettingsPath: ov.userSettingsPath,
        globalConfigFile: ov.globalConfigFile,
      }
    }
    const cwd = exec?.agent?.session?.cwd ?? process.cwd()
    const r = resolvePaths(cwd, ov)
    return {
      compatConfigDir: r.compatConfigDir,
      userSettingsPath: ov.userSettingsPath ?? r.userSettingsPath,
      globalConfigFile: ov.globalConfigFile ?? r.globalConfigFile,
    }
  }
  return {
    name: CONFIG_TOOL_NAME,
    description: '读取或修改用户设置（主题、编辑器模式、通知渠道、默认权限模式等），省略 value 为读取。',
    prompt: buildConfigGuide(),
    parameters,
    output: {
      schema: outputSchema,
      render(_args, value) {
        return textBlocks(renderResult(value))
      },
    },
    async execute(args, exec) {
      return configExecute(args, pathsFor(exec))
    },
  }
}

export function configMetadata() {
  return {
    [CONFIG_TOOL_NAME]: declareSideEffects({
      sideEffectScope: 'workspace',
      readOnly: false,
      destructive: false,
      concurrentSafe: true,
      refineReadOnly: (args) => args == null || args.value === undefined,
      compatAnchor: 'tool-spec:Config',
      note: '省略 value 的 get 只读；带 value 的 set 写配置文件（workspace 范围设置文件）',
    }),
  }
}

export { safeParseJson }
