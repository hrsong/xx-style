// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/home.mjs — 本族状态目录解析（DSH_HOME → ~/.dsh 择一）
 *
 * 与十包同源实现：提供 envValue / resolveUserHome / resolveDshStateDir 三函数；
 * 不含配置档（compatDir）与懒迁移逻辑——
 * 本包不读写 compatDir、不做内容迁移，只需要「本族状态目录」这一个事实（急停标志、证据台账落这里）。
 *
 * 语义（与十包一致）：设了非空 DSH_HOME 就用它；否则 <用户 home>/.dsh。
 */
import os from 'node:os'
import path from 'node:path'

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

/** 族级急停标志文件名（<状态目录>/xx-style.disabled）。 */
export const DEFAULT_FLAG_BASENAME = 'xx-style.disabled'

/** 族级急停标志文件完整路径。 */
export function resolveFlagPath({ env = process.env, home = os.homedir() } = {}) {
  return path.join(resolveDshStateDir({ env, home }), DEFAULT_FLAG_BASENAME)
}
