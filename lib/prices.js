/**
 * 定价表与峰谷倍率。
 *
 * 单位：USD / 100 万 token。
 *  - opencode-go：直接取 /zen/go/v1/models 返回的 cost（含 multipliers）。
 *  - deepseek-official：内置标准价；不套用夜间折扣，区间上保守。
 *
 * 倍率只作用在「选档」这一步：基础价保持原值，结算时乘 factor。
 */

export const GO_PROVIDER = 'opencode-go'
export const OFFICIAL_PROVIDER = 'deepseek-official'

const FLASH = { cacheHit: 0.003, cacheMiss: 0.15, output: 0.6 }
const PRO = { cacheHit: 0.022, cacheMiss: 0.66, output: 1.98 }

/** DeepSeek 官方标准价（USD/1M）。夜间折扣不在此表内。 */
export const OFFICIAL_PRICES = {
  'deepseek-flash': FLASH,
  'deepseek-v4-flash': FLASH,
  'deepseek-v4.1-flash': FLASH,
  'deepseek-chat': FLASH,
  'deepseek-v4-pro': PRO,
  'deepseek-reasoner': PRO,
}

const UTC_DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat']

function minutesOf(value, fallback) {
  if (typeof value !== 'string') return fallback
  const match = /^(\d{1,2}):(\d{2})$/.exec(value)
  if (!match) return fallback
  const hours = Number(match[1])
  const minutes = Number(match[2])
  if (hours > 24 || minutes > 59) return fallback
  return hours * 60 + minutes
}

function inUtcHours(spec, date) {
  if (!spec || typeof spec !== 'object') return true
  const current = date.getUTCHours() * 60 + date.getUTCMinutes()
  const start = minutesOf(spec.gte, 0)
  const end = minutesOf(spec.lt, 24 * 60)
  if (start === end) return true
  return start < end ? current >= start && current < end : current >= start || current < end
}

function whenMatches(when, date) {
  if (!when || typeof when !== 'object') return false
  const days = when.utc_days?.in
  if (Array.isArray(days) && !days.includes(UTC_DAYS[date.getUTCDay()])) return false
  if (when.utc_hours && !inUtcHours(when.utc_hours, date)) return false
  if (when.any && !when.any.some((item) => whenMatches(item, date))) return false
  if (when.all && !when.all.every((item) => whenMatches(item, date))) return false
  return true
}

/** 返回某个时刻适用的倍率；未命中任何规则时为 1。 */
export function multiplierAt(multipliers, date) {
  if (!Array.isArray(multipliers)) return 1
  for (const rule of multipliers) {
    const factor = Number(rule?.factor)
    if (Number.isFinite(factor) && factor > 0 && whenMatches(rule?.when, date)) return factor
  }
  return 1
}

/** 把 /models 返回的价格对象整理成查表用的 Map。 */
export function goPriceTable(models) {
  const table = new Map()
  for (const item of Array.isArray(models) ? models : []) {
    const id = typeof item?.id === 'string' ? item.id : null
    if (!id) continue
    const text = item?.cost?.text
    const input = Number(text?.input?.price)
    const output = Number(text?.output?.price)
    const cacheRead = Number(text?.input?.cache?.read)
    if (!Number.isFinite(input) || !Number.isFinite(output) || input < 0 || output < 0) continue
    table.set(id, {
      cacheMiss: input,
      output,
      cacheHit: Number.isFinite(cacheRead) && cacheRead >= 0 ? cacheRead : input,
      cacheWrite: Number(text?.input?.cache?.write) >= 0 ? Number(text.input.cache.write) : undefined,
      multipliers: Array.isArray(item?.cost?.multipliers) ? item.cost.multipliers : [],
    })
  }
  return table
}

/** 官方渠道按模型名取价；未知模型返回 null（只计 token，不计金额）。 */
export function officialPrice(model) {
  if (typeof model !== 'string') return null
  const id = model.trim().toLowerCase()
  if (OFFICIAL_PRICES[id]) return OFFICIAL_PRICES[id]
  if (id.endsWith('-pro') || id.includes('reasoner')) return PRO
  if (id.includes('flash') || id.includes('chat')) return FLASH
  return null
}

/**
 * 一条用量记录的金额（USD）。
 * @param {{input?:number,output?:number,cacheRead?:number,cacheWrite?:number}} tokens
 * @param {{cacheHit:number,cacheMiss:number,output:number,cacheWrite?:number,multipliers?:Array}} price
 * @param {Date} at
 */
export function costOf(tokens, price, at) {
  const input = Math.max(0, Number(tokens?.input) || 0)
  const output = Math.max(0, Number(tokens?.output) || 0)
  const cacheRead = Math.max(0, Number(tokens?.cacheRead) || 0)
  const cacheWrite = Math.max(0, Number(tokens?.cacheWrite) || 0)
  const factor = multiplierAt(price?.multipliers, at)
  const raw = input * price.cacheMiss
    + output * price.output
    + cacheRead * price.cacheHit
    + cacheWrite * (price.cacheWrite ?? price.cacheHit)
  return (raw / 1e6) * factor
}
