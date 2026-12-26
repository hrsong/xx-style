// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * xx-style-agents/src/child/prompt.mjs — preset 行插件：子会话 system prompt 挂载
 *
 * 由 AgentPreset 组合行引用，在子代理 preset 的 scope 内激活。行名缺省为本文件的 file: URL
 * （compile.js 的 rowModuleName：bundle 布局下 profile 根解析不到裸包名）；显式给 rowModuleBase 时仍拼
 * '<base>/child-prompt'，package.json exports 的 './child-prompt' 供显式引用。
 *
 * DSH 契约锚（宿主 checkout d.ts）：
 *   - PromptSection.complete（dsh-system-prompt index.d.ts:47-70）：complete:true
 *     ⇒ 该节作为唯一 system prompt 段（assembly 恢复此节为唯一段）。
 *   - PERSONA_PREFIX_SECTION = 'deployment:persona-prefix'（index.d.ts:172-178）：
 *     「an agent preset shadows the deployment's persona with its own — and both
 *     sides naming the same section is what makes the replacement work」——
 *     preset 侧以同名 scoped section 遮蔽部署人格，这是 preset 换人格的官方挂点。
 *   - 注册 API：ctx.systemPrompt.section(section) → disposer（index.d.ts:249-256）。
 */
import { createEnabledGate } from '../killswitch.mjs'

export const name = 'xx-style-agents-child-prompt'
export const inject = ['systemPrompt']

export function apply(ctx, config = {}) {
  // 族级急停闸 killswitch 首行（每次子会话 preset 行激活时执行）：命中即不注册人格段（急停）
  const gate = createEnabledGate(ctx, 'xx-style-agents', (msg) => {
    try { console.warn(`[${name}] ${msg}`) } catch { /* 进程收尾期静默 */ }
  })
  if (!gate()) {
    try { console.warn(`[${name}] killswitch 命中——不注册 deployment:persona-prefix 段（子会话人格不注入，急停）`) } catch { /* 静默 */ }
    return () => { /* 未注册任何资源 */ }
  }
  const text = config.text
  if (typeof text !== 'string' || text.length === 0) {
    // 疏优于堵：拒绝时给出一步可达的正确路径
    throw new Error('xx-style-agents/child-prompt: config.text 必须为非空字符串（编译产物 child-prompt 行 config.text）')
  }
  const order = typeof ctx.systemPrompt?.getSectionOrder === 'function'
    ? ctx.systemPrompt.getSectionOrder('DEPLOYMENT_PERSONA_PREFIX')
    : 0
  // complete 标志读 config：缺省 true 保包外身份子代理现行为（唯一 system prompt 段，
  // index.d.ts:64-69）；xx/ 自建身份（主会话调度席）由 compile.js 显式传 complete:false——非 complete
  // 段只以同名 deployment:persona-prefix 遮蔽部署人格，全局层 xx 注入段照常进段表
  // （宿主 dsh-system-prompt lib/index.js:410：有 complete 段时 sections 折叠为 [completeSection]）。
  const complete = config.complete !== false
  const dispose = ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order,
    text,
    ...(complete ? { complete: true } : {}),
  })
  return () => {
    try { dispose?.() } catch { /* 幂等 */ }
  }
}
