// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 xx-style contributors
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createEnabledGate, classifyKillswitch, recordKillswitchFault, makeFlagGate } from '../src/killswitch.mjs'
import { ledgerRows, tmpDir } from './_helpers.mjs'

const NAME = 'xx-style'

test('killswitch 三态①：服务未登记 → fail-open，仅首次告警', () => {
  const warnings = []
  const enabled = createEnabledGate({}, NAME, (m) => warnings.push(m))
  assert.equal(enabled(), true)
  assert.equal(enabled(), true)
  assert.equal(warnings.length, 1, '缺席告警只发一次（不刷屏）')
  assert.match(warnings[0], /服务缺席/)
})

test('killswitch 三态②：命中 → 停用', () => {
  const ctx = { get: () => ({ isDisabled: () => true }) }
  assert.equal(createEnabledGate(ctx, NAME)(), false)
})

test('killswitch 三态③：正常 → 放行', () => {
  const ctx = { get: () => ({ isDisabled: () => false }) }
  assert.equal(createEnabledGate(ctx, NAME)(), true)
})

test('killswitch 故障：get 抛错 → fail-closed + 告警', () => {
  const warnings = []
  const ctx = {
    get() {
      throw new Error('boom')
    },
  }
  assert.equal(createEnabledGate(ctx, NAME, (m) => warnings.push(m))(), false)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /fail-closed/)
})

test('killswitch 故障：isDisabled 非函数 / 抛错 / 返非 boolean 均 fail-closed', () => {
  assert.equal(createEnabledGate({ get: () => ({}) }, NAME)(), false)
  assert.equal(
    createEnabledGate(
      {
        get: () => ({
          isDisabled() {
            throw new Error('x')
          },
        }),
      },
      NAME,
    )(),
    false,
  )
  assert.equal(createEnabledGate({ get: () => ({ isDisabled: () => 'yes' }) }, NAME)(), false)
})

test('classifyKillswitch：四格判定', () => {
  assert.deepEqual(classifyKillswitch({}, NAME), { state: 'absent' })
  assert.equal(classifyKillswitch({ get: () => undefined }, NAME).state, 'absent')
  assert.equal(classifyKillswitch({ get: () => ({ isDisabled: () => true }) }, NAME).state, 'hit')
  assert.equal(classifyKillswitch({ get: () => ({ isDisabled: () => false }) }, NAME).state, 'ok')
  const fault = classifyKillswitch(
    {
      get() {
        throw new Error('x')
      },
    },
    NAME,
  )
  assert.equal(fault.state, 'fault')
  assert.equal(fault.fault, 'get-threw')
})

test('recordKillswitchFault：无显式路径不写；有路径落一行 type=killswitch-fault', () => {
  assert.equal(recordKillswitchFault(NAME, 'get-threw', null), false)
  assert.equal(recordKillswitchFault(NAME, 'get-threw', ''), false)
  const file = tmpDir() + '/revisions.jsonl'
  assert.equal(recordKillswitchFault(NAME, 'isDisabled-threw', file), true)
  const rows = ledgerRows(file)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].type, 'killswitch-fault')
  assert.equal(rows[0].plugin, NAME)
  assert.equal(rows[0].fault, 'isDisabled-threw')
})

test('makeFlagGate：文件在场即停（返回 false）；读取异常按停处理', () => {
  const dir = tmpDir()
  const fs = { existsSync: () => false }
  assert.equal(makeFlagGate(dir + '/none', fs)(), true)
  assert.equal(makeFlagGate(dir + '/none', { existsSync: () => true })(), false)
  assert.equal(
    makeFlagGate(dir + '/none', {
      existsSync() {
        throw new Error('io')
      },
    })(),
    false,
  )
})
