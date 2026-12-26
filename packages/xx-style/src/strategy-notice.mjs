// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * src/strategy-notice.mjs — per-session「压缩次数」事实段（只报事实，不含任何指令）
 *
 * 定位（只报环境事实，不植入指令）：
 *   本件只提供**环境事实**——「本会话已发生压缩 N 次」。它不自带任何「你该怎么做」的指令句，
 *   事实由宿主事件计数得到，不靠模型记忆。
 *
 * 真实宿主契约：
 *   - `session/event` 监听每个 append 事件；
 *   - 压缩边界唯一痕迹 = `user/message` 且 `source.kind === 'compact-checkpoint'`
 *     （dsh-compaction-basic/src/region.ts:506-509，dsh-compaction/src/checkpoint.ts:50）；
 *   - `compaction/start|summary|end` 是日志事件，不计入；
 *   - 真人任务消息 = `user/message` 且 `source.kind === 'user'`（用于「每条任务报一次」的投递口径，
 *     不是行为要求——投递频率是本件的输出策略，不是对模型的指令）。
 *
 * 状态机（按会话 id）：
 *   compactionCount            累计压缩次数（去重后）
 *   lastNoticeAtCompaction     上次报数时的压缩计数
 *   sawUserTaskSinceLastNotice 上次报数后是否出现过真人任务消息（任务在场）
 *   compactionWithinTask       是否发生过「任务在场期间的压缩」
 *
 * 投递条件（每条任务报一次，防每轮刷屏）：compactionWithinTask 且 compactionCount > lastNoticeAtCompaction
 *   → 输出一行事实、记 lastNoticeAtCompaction、within 与 saw 复位。
 * 「压缩在前、任务在后」不为旧压缩补报。
 * 其它约束：子代理会话（parentSession 在场）不计数也不渲染；急停 gate 命中返空串且不消费；
 * 重复事件按 compactionId（缺则 seq）去重。
 */

export const STRATEGY_NOTICE_SECTION = 'xx-style/compaction-facts'
export const STRATEGY_NOTICE_ORDER = -992.3

/** 只报事实：一句话，无指令、无建议。 */
export function formatCompactionFact(count) {
  const n = Number.isInteger(count) && count > 0 ? count : 1
  return `本会话已发生压缩 ${n} 次。`
}

/**
 * 判断一条 session/event 是否为真实的压缩检查点事件。
 * 只认 user/message 且 source.kind === 'compact-checkpoint'，忽略 compaction/start|summary|end 等日志事件。
 */
export function isCompactCheckpointEvent(event) {
  if (!event || typeof event !== 'object') return false
  if (event.type !== 'user/message') return false
  const src = event.data?.source ?? event.source
  return Boolean(src && typeof src === 'object' && src.kind === 'compact-checkpoint')
}

/**
 * 判断一条 session/event 是否为真人任务消息（投递口径用，不含任何行为要求）。
 * 只认 user/message 且 source.kind === 'user'；compact-checkpoint / agent-instructions /
 * runtime-context / skill-catalog / time-context 等注入形态一律不算。
 */
export function isUserTaskEvent(event) {
  if (!event || typeof event !== 'object') return false
  if (event.type !== 'user/message') return false
  const src = event.data?.source ?? event.source
  return Boolean(src && typeof src === 'object' && src.kind === 'user')
}

function isSubagentSession(session) {
  return Boolean(session?.header?.parentSession ?? session?.parentSession)
}

function sessionKey(session) {
  const id = session?.id ?? session?.header?.id
  return typeof id === 'string' && id.length > 0 ? id : null
}

function dedupKeyOf(event) {
  const src = event?.data?.source ?? event?.source
  const cid = src?.compactionId
  if (typeof cid === 'string' && cid.length > 0) return `cid:${cid}`
  const seq = event?.seq ?? event?.data?.seq
  if (typeof seq === 'number' || (typeof seq === 'string' && seq.length > 0)) return `seq:${seq}`
  return null
}

export function wireCompactionFacts(ctx, cfg = {}) {
  const gate = typeof cfg.gate === 'function' ? cfg.gate : () => true
  // sk -> { compactionCount, lastNoticeAtCompaction, sawUserTaskSinceLastNotice, compactionWithinTask, seen }
  const sessions = new Map()

  const stateOf = (sk) => {
    let st = sessions.get(sk)
    if (!st) {
      st = { compactionCount: 0, lastNoticeAtCompaction: 0, sawUserTaskSinceLastNotice: false, compactionWithinTask: false, seen: new Set() }
      sessions.set(sk, st)
    }
    return st
  }

  const onSessionEvent = (session, event) => {
    try {
      if (isSubagentSession(session)) return
      const sk = sessionKey(session)
      if (!sk) return
      const st = stateOf(sk)
      if (isCompactCheckpointEvent(event)) {
        const dk = dedupKeyOf(event)
        if (dk) {
          if (st.seen.has(dk)) return
          st.seen.add(dk)
        }
        st.compactionCount += 1
        if (st.sawUserTaskSinceLastNotice) st.compactionWithinTask = true
        return
      }
      if (isUserTaskEvent(event)) {
        st.sawUserTaskSinceLastNotice = true
      }
    } catch {
      /* 计数失败不阻塞 */
    }
  }

  let registered = false
  let sectionOff = null
  const register = () => {
    if (registered || !ctx?.systemPrompt?.section) return
    registered = true
    try {
      const off = ctx.systemPrompt.section({
        name: STRATEGY_NOTICE_SECTION,
        order: STRATEGY_NOTICE_ORDER,
        text: (context) => {
          try {
            if (!gate()) return '' // 每轮首行：急停命中返空串且不消费
            const session = context?.agent?.session
            if (isSubagentSession(session)) return '' // 子代理不注入
            const sk = sessionKey(session)
            if (!sk) return ''
            const st = sessions.get(sk)
            if (!st) return ''
            if (!st.compactionWithinTask) return ''
            if (st.compactionCount <= st.lastNoticeAtCompaction) return ''
            st.lastNoticeAtCompaction = st.compactionCount
            st.compactionWithinTask = false
            st.sawUserTaskSinceLastNotice = false
            return formatCompactionFact(st.compactionCount)
          } catch {
            return ''
          }
        },
      })
      if (typeof off === 'function') sectionOff = off
    } catch {
      /* 段注册失败不阻塞事件接线 */
    }
  }
  register()

  const disposers = []
  if (typeof ctx?.on === 'function') {
    try {
      disposers.push(ctx.on('session/event', onSessionEvent))
    } catch {
      /* ignore */
    }
  }
  return () => {
    try {
      sectionOff?.()
    } catch {
      /* ignore */
    }
    for (const d of disposers) {
      try {
        d?.()
      } catch {
        /* ignore */
      }
    }
  }
}

// 不导出 formatStrategyNotice（旧名带指令语义）。
export { wireCompactionFacts as wireStrategyNotice }
