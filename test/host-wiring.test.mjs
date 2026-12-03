import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { buildState, normalizeConfig } from '../host.js'
import { costOf, goPriceTable, officialPrice } from '../lib/prices.js'

const MODELS = [{
  id: 'deepseek-v4.1-flash',
  go: { monthly_usage: { go: 100, 'go-plus': 200, 'go-teams': 105 } },
  cost: {
    text: { input: { price: 0.15, cache: { read: 0.003 } }, output: { price: 0.6 } },
    multipliers: [{
      when: {
        utc_days: { in: ['mon', 'tue', 'wed', 'thu', 'fri'] },
        any: [
          { all: [{ utc_hours: { gte: '01:00' } }, { utc_hours: { lt: '04:00' } }] },
          { all: [{ utc_hours: { gte: '06:00' } }, { utc_hours: { lt: '10:00' } }] },
        ],
      },
      factor: 2,
    }],
  },
}]

function nowIso(ms) { return new Date(ms).toISOString() }

test('buildState 把会话用量接到 Go 今日与 DeepSeek 花费', async () => {
  const home = mkdtempSync(join(tmpdir(), 'qp-host-'))
  process.env.DSH_HOME = home
  const now = Date.now()
  const dir = join(home, 'sessions', 'project', 'session')
  mkdirSync(dir, { recursive: true })
  const record = (time, provider, model, usage) => JSON.stringify({
    type: 'assistant/message',
    time,
    data: { usage, message: { source: { kind: 'model', provider, model } } },
  })
  writeFileSync(join(dir, 'session.v4.jsonl'), [
    record(now - 60_000, 'opencode-go', 'deepseek-v4.1-flash', { inputTokens: 1_000_000, outputTokens: 0, cacheReadTokens: 0 }),
    record(now - 30_000, 'deepseek-official', 'deepseek-flash', { inputTokens: 0, outputTokens: 1_000_000, cacheReadTokens: 0 }),
  ].join('\n') + '\n')

  const realFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    const target = String(url)
    const body = target.includes('/zen/go/v1/usage')
      ? { usage: {
          rolling: { percent: 10, resetsAt: nowIso(now + 2 * 3600_000), status: 'ok' },
          weekly: { percent: 20, resetsAt: nowIso(now + 3 * 86400_000), status: 'ok' },
          monthly: { percent: 30, resetsAt: nowIso(now + 20 * 86400_000), status: 'ok' },
        } }
      : target.includes('/zen/go/v1/models')
        ? { data: MODELS }
        : target.includes('api.deepseek.com/user/balance')
          ? { is_available: true, balance_infos: [{ currency: 'CNY', total_balance: '12.5', granted_balance: '0', topped_up_balance: '12.5' }] }
          : null
    if (!body) throw new Error(`unexpected fetch ${target}`)
    return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } })
  }
  try {
    const config = normalizeConfig({
      sources: {
        opencodeGo: { enabled: true, autoProbe: false, tier: 'go-plus', primaryModel: 'deepseek-v4.1-flash' },
        deepseekOfficial: { enabled: true, showLocalSpend: true },
      },
    })
    const ctx = { get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'sk-test-1234567890' }) } : null) }
    const state = await buildState(ctx, config, { force: true })
    const go = state.sources.find((item) => item.id === 'opencode-go')
    const ds = state.sources.find((item) => item.id === 'deepseek-official')
    assert.equal(go.status, 'ok')
    assert.equal(go.today.calls, 1)
    assert.equal(go.today.listCost, costOf({ input: 1_000_000 }, goPriceTable(MODELS).get('deepseek-v4.1-flash'), new Date(now - 60_000)))
    assert.equal(ds.status, 'ok')
    assert.equal(ds.localSpend.scan.complete, true)
    assert.equal(ds.localSpend.todayCost, costOf({ output: 1_000_000 }, officialPrice('deepseek-flash'), new Date(now - 30_000)))
    assert.equal(go.today.allowanceCost, Number((go.today.listCost * go.allowanceFactor).toFixed(10)))
  } finally {
    globalThis.fetch = realFetch
    delete process.env.DSH_HOME
  }
})
