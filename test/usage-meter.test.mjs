import test from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdCompressSync } from 'node:zlib'

import { costOf, goPriceTable, multiplierAt, officialPrice } from '../lib/prices.js'
import { listSessionLogFiles, readEvents } from '../lib/session-log.js'
import { refreshUsage } from '../lib/usage-meter.js'

// 2026-12-02 是周三：UTC 12:00 属 Off-Peak，UTC 02:00 属 Peak。
const OFF_PEAK = Date.parse('2026-12-02T12:00:00Z')
const PEAK = Date.parse('2026-12-02T02:00:00Z')

const MODELS = [{
  id: 'deepseek-v4.1-flash',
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

function home() {
  return mkdtempSync(join(tmpdir(), 'qp-usage-'))
}

function logPath(root, name = 'session.v4.jsonl') {
  const dir = join(root, 'sessions', 'project', 'session')
  mkdirSync(dir, { recursive: true })
  return join(dir, name)
}

function event(time, provider, model, input = 1_000_000, output = 0, cacheRead = 0) {
  return {
    type: 'assistant/message',
    time,
    data: {
      usage: { inputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, totalTokens: input + output },
      message: { source: { kind: 'model', provider, model } },
    },
  }
}

function writePlain(path, records) {
  writeFileSync(path, records.map((record) => JSON.stringify(record)).join('\n') + '\n')
}

test('go 价格表与峰谷倍率', () => {
  const table = goPriceTable(MODELS)
  const price = table.get('deepseek-v4.1-flash')
  assert.equal(price.cacheMiss, 0.15)
  assert.equal(price.cacheHit, 0.003)
  assert.equal(multiplierAt(price.multipliers, new Date(PEAK)), 2)
  assert.equal(multiplierAt(price.multipliers, new Date(OFF_PEAK)), 1)
})

test('costOf 按输入/输出/缓存与倍率结算', () => {
  assert.equal(costOf({ input: 1_000_000 }, officialPrice('deepseek-flash'), new Date(OFF_PEAK)), 0.15)
  assert.equal(costOf({ cacheRead: 1_000_000 }, officialPrice('deepseek-flash'), new Date(OFF_PEAK)), 0.003)
  assert.equal(costOf({ output: 1_000_000 }, officialPrice('deepseek-v4-pro'), new Date(OFF_PEAK)), 1.98)
  const tablePrice = goPriceTable(MODELS).get('deepseek-v4.1-flash')
  assert.equal(costOf({ input: 1_000_000 }, tablePrice, new Date(PEAK)), 0.3)
  assert.equal(costOf({ input: 1_000_000 }, tablePrice, new Date(OFF_PEAK)), 0.15)
})

test('自记账：按 provider 归集、重扫不重复、追加只增量', async () => {
  const root = home()
  const file = logPath(root)
  writePlain(file, [
    event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash'),
    event(OFF_PEAK, 'deepseek-official', 'deepseek-flash', 0, 1_000_000),
    { type: 'user/message', time: OFF_PEAK, data: {} },
  ])

  const first = await refreshUsage({ home: root, models: MODELS, now: OFF_PEAK })
  assert.equal(first.complete, true)
  assert.equal(first.go.todayCost, 0.15)
  assert.equal(first.go.todayCalls, 1)
  assert.equal(first.official.todayCost, 0.6)
  assert.equal(first.official.todayCalls, 1)
  assert.equal(first.total.todayCost, 0.75)

  const second = await refreshUsage({ home: root, models: MODELS, now: OFF_PEAK })
  assert.equal(second.go.todayCalls, 1, '重扫不应重复计数')

  appendFileSync(file, JSON.stringify(event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash')) + '\n')
  const third = await refreshUsage({ home: root, models: MODELS, now: OFF_PEAK })
  assert.equal(third.go.todayCalls, 2)
  assert.equal(third.go.todayCost, 0.3)
})

test('会话日志按最高版本取一份，v10 > v3', () => {
  const root = home()
  const dir = join(root, 'sessions', 'p', 's')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'session.v3.jsonl.zstd'), zstdCompressSync(Buffer.from('')))
  writeFileSync(join(dir, 'session.v10.jsonl'), '')
  const files = listSessionLogFiles(join(root, 'sessions'))
  assert.equal(files.length, 1)
  assert.ok(files[0].path.endsWith('session.v10.jsonl'))
})

test('多帧 zstd：追加中的尾帧不消费，补全后继续读', () => {
  const root = home()
  const file = logPath(root, 'session.v4.jsonl.zstd')
  const lineA = JSON.stringify(event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash')) + '\n'
  const lineB = JSON.stringify(event(OFF_PEAK, 'deepseek-official', 'deepseek-flash')) + '\n'
  const frameA = zstdCompressSync(Buffer.from(lineA))
  const frameB = zstdCompressSync(Buffer.from(lineB))
  writeFileSync(file, Buffer.concat([frameA, frameB.subarray(0, frameB.length - 3)]))

  const partial = readEvents(file, 0)
  assert.equal(partial.events.length, 1, '残缺尾帧不应被消费')
  assert.equal(partial.nextOffset, frameA.length)

  appendFileSync(file, frameB.subarray(frameB.length - 3))
  const full = readEvents(file, partial.nextOffset)
  assert.equal(full.events.length, 1)
  assert.equal(full.events[0].provider, 'deepseek-official')
  assert.equal(full.nextOffset, frameA.length + frameB.length)
})

test('日志被截短时扣回旧账', async () => {
  const root = home()
  const file = logPath(root)
  writePlain(file, [
    event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash'),
    event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash'),
  ])
  const first = await refreshUsage({ home: root, models: MODELS, now: OFF_PEAK })
  assert.equal(first.go.todayCalls, 2)

  writePlain(file, [event(OFF_PEAK, 'opencode-go', 'deepseek-v4.1-flash')])
  const second = await refreshUsage({ home: root, models: MODELS, now: OFF_PEAK })
  assert.equal(second.go.todayCalls, 1)
})
