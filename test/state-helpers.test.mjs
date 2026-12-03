import test from 'node:test'
import assert from 'node:assert/strict'

import { localSpendFrom, todayFromUsage } from '../host.js'

const usage = {
  available: true,
  updatedAt: 1796280000000,
  complete: true,
  pendingFiles: 2,
  totalFiles: 10,
  unpricedCalls: 3,
  fiveHourStart: 1796262000000,
  weekStart: 1795852800000,
  go: {
    todayCost: 0.64, todayCalls: 223, todayInput: 1575388, todayOutput: 166957, todayCacheRead: 20254208,
    monthCost: 3.04, monthCalls: 1012, weekCost: 10.5, weekCalls: 3124, fiveHourCost: 0.48, fiveHourCalls: 181,
  },
  official: {
    todayCost: 1.5, todayCalls: 823, todayInput: 2520726, todayOutput: 1491035, todayCacheRead: 75246592,
    monthCost: 3.22, monthCalls: 2276, weekCost: 3.22, weekCalls: 2276, fiveHourCost: 0.39, fiveHourCalls: 103,
    dailyAverage: 1.07,
  },
}

test('todayFromUsage 无用量时返回 null', () => {
  assert.equal(todayFromUsage(null), null)
  assert.equal(todayFromUsage({ go: { todayCalls: 0, todayCost: 0 } }), null)
})

test('todayFromUsage 映射 Go 当日字段', () => {
  const today = todayFromUsage(usage)
  assert.deepEqual(today, {
    listCost: 0.64, calls: 223, input: 1575388, output: 166957, cacheRead: 20254208,
  })
})

test('localSpendFrom 映射官方花费与扫描状态', () => {
  const spend = localSpendFrom(usage)
  assert.equal(spend.ledgerAt, usage.updatedAt)
  assert.equal(spend.todayCost, 1.5)
  assert.equal(spend.monthCost, 3.22)
  assert.equal(spend.fiveHourCost, 0.39)
  assert.equal(spend.dailyAverage, 1.07)
  assert.deepEqual(spend.scan, { complete: true, pendingFiles: 2, totalFiles: 10, unpricedCalls: 3 })
  assert.equal(localSpendFrom(null), null)
})
