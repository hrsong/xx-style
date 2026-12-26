// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/killswitch.mjs — 入口件 hooksKillswitch 服务消费点（族级急停接入口）
 *
 * 急停语义：
 *   · 服务在场、isDisabled('<本包名>') === true → 停用；=== false → 放行。
 *   · 服务缺席（ctx.get('hooksKillswitch') 返 undefined/null，或 ctx 无 get）→ fail-open
 *     照常运行（README：「缺服务＝照常运行」），首次缺席 warn 一行（不静默）。
 *   · 服务在场但查询异常（get 抛错 / isDisabled 非函数 / 调用抛错 / 返非 boolean）→
 *     **按已停处理（fail-closed）**，首次 warn 一行——宁可停不可漏，与入口件一致。
 *
 * 调用纪律：每个拦截/注册点首行调用 enabled()；命中即直通原生路径。
 * 「撤销已注册」由各调用点自己的 revoke 闭包完成（disposer 表一次性清理）——
 * hooksKillswitch 是纯只读判定器（不注册定时器、不发事件，见 killswitch README :7），
 * 没有「标记出现」的推送通道；热急停点就是本包自己的每次触发时刻。
 *
 * 本文件同时被 index.js 与 child/prompt.js 行插件引用：查询名恒为包名 'xx-style-agents'
 * （单插件标记 hooks.disabled.xx-style-agents 对两处一致生效）。
 *
 * @param {object} ctx cordis 上下文（只用到 get，不声明 inject——README 接入约定）
 * @param {string} pluginName 本包名（用于单插件标记 hooks.disabled.<name>）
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
    emit(`[${id}] killswitch 服务异常，按停用处理（fail-closed，与入口件 fault 语义同向）：${err?.message ?? err}`)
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
          `[${id}] killswitch 服务缺席（ctx.get('hooksKillswitch') 未登记）——按 fail-open 照常注册；` +
            '急停仅靠 入口件标志文件（只停本族自有面）或重启宿主',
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
