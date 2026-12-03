/**
 * 本地用量计（替代 cost-meter 账本）。
 *
 * 直接读 DSH 会话日志，按 provider:model 定价，增量写入
 * $DSH_HOME/quota-pacer/usage.json：
 *   - files[路径] = 读取游标 + 该文件的按日聚合（文件被截断时用于扣减）
 *   - days[日期]  = 全局按日聚合
 *   - samples     = 最近 8 小时的逐条记录（算 5 小时滚动窗口）
 *
 * 首次扫描按时间预算分片：先扫今天的会话，未扫完的状态标 complete=false，
 * 后续刷新继续补，不阻塞页面。
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import { GO_PROVIDER, OFFICIAL_PROVIDER, costOf, goPriceTable, officialPrice } from './prices.js'
import { listSessionLogFiles, readEvents } from './session-log.js'

const VERSION = 1
const KEEP_DAYS = 45
const KEEP_SAMPLES_MS = 8 * 60 * 60 * 1000
const MAX_SAMPLES = 40000
const DEFAULT_BUDGET_MS = 700

function pad(value) { return String(value).padStart(2, '0') }

export function dayKeyOf(ms) {
  const date = new Date(ms)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function startOfLocalWeek(now) {
  const date = new Date(now)
  date.setHours(0, 0, 0, 0)
  date.setDate(date.getDate() - ((date.getDay() + 6) % 7))
  return date.getTime()
}

function emptyBucket() {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cost: 0, byProvider: {} }
}

function emptyState() {
  return {
    version: VERSION,
    files: {},
    days: {},
    samples: [],
    catalog: { go: null, goAt: 0 },
    status: { scannedAt: 0, complete: false, totalFiles: 0, pendingFiles: 0, unpricedCalls: 0 },
  }
}

function usagePath(home) {
  return join(home, 'quota-pacer', 'usage.json')
}

export function loadUsage(home) {
  try {
    const parsed = JSON.parse(readFileSync(usagePath(home), 'utf8'))
    if (!parsed || typeof parsed !== 'object' || parsed.version !== VERSION) return emptyState()
    return {
      ...emptyState(),
      ...parsed,
      files: parsed.files && typeof parsed.files === 'object' ? parsed.files : {},
      days: parsed.days && typeof parsed.days === 'object' ? parsed.days : {},
      samples: Array.isArray(parsed.samples) ? parsed.samples : [],
      catalog: parsed.catalog && typeof parsed.catalog === 'object' ? parsed.catalog : { go: null, goAt: 0 },
      status: { ...emptyState().status, ...(parsed.status ?? {}) },
    }
  } catch {
    return emptyState()
  }
}

export function saveUsage(home, state) {
  const file = usagePath(home)
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  const temp = `${file}.tmp`
  writeFileSync(temp, JSON.stringify(state), { mode: 0o600 })
  renameSync(temp, file)
}

function addToBucket(bucket, provider, event, cost) {
  for (const target of [bucket, bucket.byProvider[provider] ??= emptyBucket()]) {
    target.calls += 1
    target.input += event.input
    target.output += event.output
    target.cacheRead += event.cacheRead
    target.cacheWrite += event.cacheWrite
    target.cost += cost
  }
}

function addBucket(target, source) {
  target.calls += source.calls || 0
  target.input += source.input || 0
  target.output += source.output || 0
  target.cacheRead += source.cacheRead || 0
  target.cacheWrite += source.cacheWrite || 0
  target.cost += source.cost || 0
  for (const [provider, bucket] of Object.entries(source.byProvider ?? {})) {
    addBucket(target.byProvider[provider] ??= emptyBucket(), bucket)
  }
  // addBucket 递归会重复加总量，这里把子桶之外的字段与子桶解耦
}

function subtractBucket(target, source) {
  target.calls = Math.max(0, (target.calls || 0) - (source.calls || 0))
  target.input = Math.max(0, (target.input || 0) - (source.input || 0))
  target.output = Math.max(0, (target.output || 0) - (source.output || 0))
  target.cacheRead = Math.max(0, (target.cacheRead || 0) - (source.cacheRead || 0))
  target.cacheWrite = Math.max(0, (target.cacheWrite || 0) - (source.cacheWrite || 0))
  target.cost = Math.max(0, (target.cost || 0) - (source.cost || 0))
  for (const [provider, bucket] of Object.entries(source.byProvider ?? {})) {
    const current = target.byProvider?.[provider]
    if (!current) continue
    subtractBucket(current, bucket)
    if (current.calls === 0) delete target.byProvider[provider]
  }
}

function tableToJson(table) {
  const json = {}
  for (const [id, price] of table) {
    json[id] = {
      cacheHit: price.cacheHit,
      cacheMiss: price.cacheMiss,
      output: price.output,
      cacheWrite: price.cacheWrite,
      multipliers: price.multipliers,
    }
  }
  return json
}

function priceOf(goTable, provider, model) {
  if (provider === GO_PROVIDER) return goTable.get(model) ?? null
  if (provider === OFFICIAL_PROVIDER) return officialPrice(model)
  return null
}

function sumDays(days, keep) {
  const total = emptyBucket()
  for (const [day, bucket] of Object.entries(days)) {
    if (!keep(day)) continue
    addBucket(total, bucket)
  }
  return total
}

function providerView(bucket, provider) {
  const value = bucket.byProvider?.[provider] ?? emptyBucket()
  return {
    cost: value.cost,
    calls: value.calls,
    input: value.input,
    output: value.output,
    cacheRead: value.cacheRead,
    cacheWrite: value.cacheWrite,
  }
}

function sumSamples(samples, since) {
  const total = emptyBucket()
  for (const sample of samples) {
    const [time, provider, cost] = sample
    if (!(time >= since)) continue
    const amount = Number(cost) || 0
    total.calls += 1
    total.cost += amount
    const sub = total.byProvider[provider] ??= emptyBucket()
    sub.calls += 1
    sub.cost += amount
  }
  return total
}

function trim(state, now) {
  const cutoff = dayKeyOf(now - KEEP_DAYS * 24 * 60 * 60 * 1000)
  for (const day of Object.keys(state.days)) if (day < cutoff) delete state.days[day]
  for (const file of Object.values(state.files)) {
    for (const day of Object.keys(file.days ?? {})) if (day < cutoff) delete file.days[day]
  }
  const since = now - KEEP_SAMPLES_MS
  state.samples = state.samples.filter((sample) => Array.isArray(sample) && sample[0] >= since).slice(-MAX_SAMPLES)
}

export function summarize(state, now) {
  const today = dayKeyOf(now)
  const month = today.slice(0, 7)
  const weekStart = startOfLocalWeek(now)
  const weekStartDay = dayKeyOf(weekStart)
  const week = sumDays(state.days, (day) => day >= weekStartDay)
  const monthTotal = sumDays(state.days, (day) => day.startsWith(month))
  const todayTotal = state.days[today] ?? emptyBucket()
  const fiveHour = sumSamples(state.samples, now - 5 * 60 * 60 * 1000)
  const daysInMonth = Math.max(1, new Date(now).getDate())
  const view = (bucket, provider) => {
    const value = providerView(bucket, provider)
    const recent = providerView(fiveHour, provider)
    return {
      todayCost: value.cost,
      todayCalls: value.calls,
      todayInput: value.input,
      todayOutput: value.output,
      todayCacheRead: value.cacheRead,
      fiveHourCost: recent.cost,
      fiveHourCalls: recent.calls,
    }
  }
  return {
    available: (todayTotal.calls ?? 0) > 0 || monthTotal.calls > 0,
    updatedAt: state.status.scannedAt,
    complete: state.status.complete === true,
    pendingFiles: state.status.pendingFiles ?? 0,
    totalFiles: state.status.totalFiles ?? 0,
    unpricedCalls: state.status.unpricedCalls ?? 0,
    fiveHourStart: now - 5 * 60 * 60 * 1000,
    weekStart,
    go: {
      ...view(todayTotal, GO_PROVIDER),
      monthCost: providerView(monthTotal, GO_PROVIDER).cost,
      monthCalls: providerView(monthTotal, GO_PROVIDER).calls,
      weekCost: providerView(week, GO_PROVIDER).cost,
      weekCalls: providerView(week, GO_PROVIDER).calls,
    },
    official: {
      ...view(todayTotal, OFFICIAL_PROVIDER),
      monthCost: providerView(monthTotal, OFFICIAL_PROVIDER).cost,
      monthCalls: providerView(monthTotal, OFFICIAL_PROVIDER).calls,
      weekCost: providerView(week, OFFICIAL_PROVIDER).cost,
      weekCalls: providerView(week, OFFICIAL_PROVIDER).calls,
      dailyAverage: providerView(monthTotal, OFFICIAL_PROVIDER).cost / daysInMonth,
    },
    total: {
      todayCost: todayTotal.cost,
      monthCost: monthTotal.cost,
    },
  }
}

function upToDate(record, file) {
  return record && record.size === file.size && record.mtimeMs === file.mtimeMs
}

let inflight = null

export async function refreshUsage({ home, models = null, now = Date.now(), budgetMs = DEFAULT_BUDGET_MS } = {}) {
  if (inflight) return inflight
  inflight = runRefresh({ home, models, now, budgetMs }).finally(() => { inflight = null })
  return inflight
}

async function runRefresh({ home, models, now, budgetMs }) {
  const state = loadUsage(home)
  const goTable = new Map(Object.entries(state.catalog.go ?? {}))
  if (Array.isArray(models) && models.length > 0) {
    const table = goPriceTable(models)
    if (table.size > 0) {
      state.catalog = { go: tableToJson(table), goAt: now }
      for (const [id, price] of table) goTable.set(id, price)
    }
  }
  const root = join(home, 'sessions')
  const files = existsSync(root) ? listSessionLogFiles(root) : []
  files.sort((a, b) => b.mtimeMs - a.mtimeMs)
  const seen = new Set(files.map((file) => file.path))
  // 会话文件被删除时，把它的贡献扣回去；目录暂时读不到时不动账。
  if (files.length > 0) {
    for (const [path, record] of Object.entries(state.files)) {
      if (seen.has(path)) continue
      for (const [day, bucket] of Object.entries(record.days ?? {})) {
        const target = state.days[day]
        if (target) subtractBucket(target, bucket)
      }
      delete state.files[path]
    }
  }

  const deadline = Date.now() + Math.max(0, budgetMs)
  for (const file of files) {
    const record = state.files[file.path]
    if (upToDate(record, file)) continue
    const current = record ?? { size: 0, mtimeMs: 0, offset: 0, days: {} }
    if (!record) state.files[file.path] = current
    if (file.size < (current.offset ?? 0)) {
      for (const [day, bucket] of Object.entries(current.days ?? {})) {
        const target = state.days[day]
        if (target) subtractBucket(target, bucket)
      }
      current.days = {}
      current.offset = 0
    }
    const { events, nextOffset, size } = readEvents(file.path, current.offset ?? 0)
    for (const event of events) {
      const day = dayKeyOf(event.time)
      const price = priceOf(goTable, event.provider, event.model)
      const cost = price ? costOf(event, price, new Date(event.time)) : 0
      if (!price) state.status.unpricedCalls += 1
      addToBucket(state.days[day] ??= emptyBucket(), event.provider, event, cost)
      addToBucket(current.days[day] ??= emptyBucket(), event.provider, event, cost)
      state.samples.push([event.time, event.provider, cost])
    }
    current.size = size
    current.mtimeMs = file.mtimeMs
    current.offset = nextOffset
    if (Date.now() >= deadline) break
  }

  trim(state, now)
  const pendingFiles = files.filter((file) => !upToDate(state.files[file.path], file)).length
  state.status = {
    ...state.status,
    scannedAt: now,
    totalFiles: files.length,
    pendingFiles,
    complete: pendingFiles === 0,
  }
  try { saveUsage(home, state) } catch { /* 只读环境不阻塞页面 */ }
  return summarize(state, now)
}
