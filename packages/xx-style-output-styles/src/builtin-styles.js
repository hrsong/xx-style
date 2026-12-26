// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors

/**
 * builtin-styles.js — 本包内置的输出样式表。
 *
 * 键序固定为 ['quick', 'deep', 'guide']：quick 表示不注入任何样式段（null），
 * 另外两项各含 name 与 prompt，由 styles.js / index.mjs 的 collectStyles 合并进可用样式表。
 * 设置里的 outputStyle 只按样式表中的 name 明文匹配，不做别名或哈希映射。
 */

export const BUILTIN_STYLES = {
  quick: null,
  deep: {
    name: 'deep',
    description: '写完改动后附带简短说明：为什么这样写、取舍在哪、对整体有什么影响',
    prompt:
      '在完成实现或修改代码的同时，穿插简短的教学式说明：解释这段代码为何这样写、关键决策的取舍，以及它对整体架构的影响。说明保持精炼，围绕当前改动，不要复述整份文件。',
  },
  guide: {
    name: 'guide',
    description: '边做边学：关键处由助手出题或留练习，用户作答后给出讲评，引导理解思路而不是直接给完整答案',
    prompt:
      '在关键步骤停下来，先让用户尝试补全代码或回答问题，再根据其作答给出反馈与提示，帮助理解设计取舍。',
  },
}
