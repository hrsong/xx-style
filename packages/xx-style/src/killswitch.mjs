// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/killswitch.mjs — 本包急停闸（族形态，与九包同源同向）
 *
 * 三段来源：
 *   · createEnabledGate —— 族级急停闸形态（九包共用）。
 *     服务在场：isDisabled('<包名>')===true 停；===false 放行；服务缺席：fail-open + 首次 warn；
 *     服务故障（get 抛错 / isDisabled 非函数 / 调用抛错 / 返非 boolean）：fail-closed + 首次 warn。
 *   · classifyKillswitch —— 三态四格判定（纯函数；用于 apply 期
 *     区分「服务未登记」（注册提示段）与「服务故障」（零段 + 台账行））。
 *   · recordKillswitchFault —— 台账写入：
 *     只认显式 cfg.ledgerPath（不回落全局环境变量，不隐式写默认台账）。
 *
 * 判定时机：apply 时判一次，且每轮 text(context) 首行再判
 * （createEnabledGate + makeFlagGate），命中返空串——宿主对空段不注入，热急停下一轮生效（九包注入面同形态）。
 */
import nodeFs from 'node:fs'
import nodePath from 'node:path'

/**
 * 族形态急停闸。
 * @param {object} ctx cordis 上下文（只用到 get）
 * @param {string} pluginName 本包名
 * @param {(msg: string) => void} [warn] 告警出口
 * @returns {() => boolean} enabled() → true=照常运行，false=被急停/服务故障（fail-closed）
 */
export function createEnabledGate(ctx, pluginName, warn) {
  const id = typeof pluginName === 'string' && pluginName !== '' ? pluginName : 'unknown'
  let absentWarned = false
  let faultWarned = false
  const emit = (msg) => {
    try {
      if (typeof warn === 'function') warn(msg)
    } catch {
      /* 告警出口故障不阻塞判定 */
    }
  }
  const warnFault = (err) => {
    if (faultWarned) return
    faultWarned = true
    emit(`[${id}] killswitch 服务异常，按停用处理（fail-closed，与族级 fault 语义同向）：${err?.message ?? err}`)
  }
  return function enabled() {
    let ks
    try {
      ks = ctx?.get?.('hooksKillswitch')
    } catch (err) {
      warnFault(err)
      return false
    }
    if (ks === undefined || ks === null) {
      if (!absentWarned) {
        absentWarned = true
        emit(
          `[${id}] killswitch 服务缺席（ctx.get('hooksKillswitch') 未登记）——按 fail-open 照常注入；` +
            '急停靠族标志文件（xx-style.disabled，本包每轮自检）或重启宿主',
        )
      }
      return true
    }
    try {
      if (typeof ks.isDisabled !== 'function') throw new Error('isDisabled 非函数')
      const r = ks.isDisabled(id)
      if (typeof r !== 'boolean') throw new Error(`isDisabled 返回非 boolean（${typeof r}）`)
      return r !== true
    } catch (err) {
      warnFault(err)
      return false
    }
  }
}

/**
 * 三态四格判定（纯函数，导出供 selfcheck/单测直调）。
 * @returns {{state:'absent'|'fault'|'hit'|'ok', fault?:string}}
 */
export function classifyKillswitch(ctx, pluginName) {
  let svc
  try {
    if (typeof ctx?.get !== 'function') return { state: 'absent' }
    svc = ctx.get('hooksKillswitch')
  } catch (e) {
    return { state: 'fault', fault: 'get-threw' }
  }
  if (svc === undefined || svc === null) return { state: 'absent' }
  if (typeof svc.isDisabled !== 'function') return { state: 'fault', fault: 'isDisabled-not-function' }
  let r
  try {
    r = svc.isDisabled(pluginName)
  } catch (e) {
    return { state: 'fault', fault: 'isDisabled-threw' }
  }
  if (typeof r !== 'boolean') return { state: 'fault', fault: 'isDisabled-non-boolean:' + typeof r }
  return { state: r === true ? 'hit' : 'ok' }
}

/** 态②台账：写 revisions 一行（type=killswitch-fault）。无显式路径则不写（stderr 一行），不隐式写默认台账。 */
export function recordKillswitchFault(pluginName, fault, ledgerPath) {
  const p = ledgerPath
  if (typeof p !== 'string' || !p) {
    try {
      console.error(`[xx-style] killswitch-fault 未配台账路径（cfg.ledgerPath），不写：plugin=${pluginName} fault=${fault}`)
    } catch {
      /* ignore */
    }
    return false
  }
  const row = {
    rev: 'xx-style-killswitch-fault-' + Date.now(),
    type: 'killswitch-fault',
    plugin: pluginName,
    fault,
    ts: new Date().toISOString(),
  }
  try {
    nodeFs.mkdirSync(nodePath.dirname(p), { recursive: true })
    nodeFs.appendFileSync(p, JSON.stringify(row) + '\n', 'utf8')
    return true
  } catch (e) {
    try {
      console.error(`[xx-style] killswitch-fault 台账写入失败（已 fail-closed）: ${e?.message ?? e}`)
    } catch {
      /* ignore */
    }
    return false
  }
}

/**
 * 标志文件闸（第二道，「存在即停」）：每轮调用，可在不重载插件的情况下热停。
 * 读取异常按「不可确认=停」处理（fail-closed，与族级 fault 同向）。
 * @param {string} flagFile
 * @param {object} [io] fs 实现（测试注入）
 * @returns {() => boolean} true=未设标志（放行）
 */
export function makeFlagGate(flagFile, io = nodeFs) {
  return function flagClear() {
    try {
      return !io.existsSync(flagFile)
    } catch {
      return false
    }
  }
}
