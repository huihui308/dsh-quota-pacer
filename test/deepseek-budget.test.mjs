import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { readLocalSpend } from '../lib/deepseek.js'
import { normalizeConfig } from '../host.js'

function dayKey(date = new Date()) {
  const pad = (value) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

test('DeepSeek rolling 5h and calendar-week spend use session timestamps', async () => {
  const home = await mkdtemp(join(tmpdir(), 'quota-pacer-ds-'))
  const now = Date.now()
  const today = dayKey()
  const weekStart = new Date(now)
  weekStart.setHours(0, 0, 0, 0)
  weekStart.setDate(weekStart.getDate() - ((weekStart.getDay() + 6) % 7))
  const sessions = [
    { id: 'now-1h', at: now - 60 * 60 * 1000, byProviderModel: { 'deepseek-official:deepseek-chat': { cost: 0.5 } } },
    { id: 'now-4h', at: now - 4 * 60 * 60 * 1000, byProviderModel: { 'deepseek-official:deepseek-chat': { cost: 0.25 } } },
    { id: 'week-old', at: Math.max(weekStart.getTime() + 60 * 1000, now - 6 * 60 * 60 * 1000), byProviderModel: { 'deepseek-official:deepseek-chat': { cost: 1.25 } } },
    { id: 'outside-week', at: now - 10 * 24 * 60 * 60 * 1000, byProviderModel: { 'deepseek-official:deepseek-chat': { cost: 9 } } },
    { id: 'other-provider', at: now - 60 * 60 * 1000, byProviderModel: { 'opencode-go:deepseek-v4.1-flash': { cost: 9 } } },
  ]
  const ledger = {
    version: 1,
    days: {
      [today]: {
        date: today,
        byProviderModel: { 'deepseek-official:deepseek-chat': { cost: 2, calls: 2 } },
        sessions,
      },
    },
  }
  try {
    await mkdir(join(home, 'storages', 'cost-meter'), { recursive: true })
    await writeFile(join(home, 'storages', 'cost-meter', 'ledger.json'), JSON.stringify(ledger))
    const spend = await readLocalSpend({ DSH_HOME: home })
    assert.ok(spend)
    const weekOld = Math.max(weekStart.getTime() + 60 * 1000, now - 6 * 60 * 60 * 1000)
    assert.equal(spend.fiveHourCost, 0.75 + (weekOld >= now - 5 * 60 * 60 * 1000 ? 1.25 : 0))
    assert.equal(spend.weekCost, 2)
    assert.equal(spend.monthCost, 2)
  } finally {
    await rm(home, { recursive: true, force: true })
  }
})


test('DeepSeek budget config normalizes currency and amounts', () => {
  const config = normalizeConfig({
    sources: {
      deepseekOfficial: {
        budgetCurrency: 'CNY',
        budgets: { fiveHour: 10, weekly: 50, monthly: 200 },
      },
    },
  })
  assert.equal(config.sources.deepseekOfficial.budgetCurrency, 'CNY')
  assert.deepEqual(config.sources.deepseekOfficial.budgets, { fiveHour: 10, weekly: 50, monthly: 200 })
  const fallback = normalizeConfig({ sources: { deepseekOfficial: { budgets: { monthly: -2 } } } })
  assert.equal(fallback.sources.deepseekOfficial.budgetCurrency, 'USD')
  assert.equal(fallback.sources.deepseekOfficial.budgets.monthly, 0)
})
