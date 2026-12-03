/**
 * 会话日志读取（只读）。
 *
 * DSH 把每个追加批次写成独立的 zstd frame 拼进同一个文件，
 * 因此不能整文件解压：必须先切帧，再逐帧解。
 */
import { closeSync, fstatSync, openSync, readSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const ZSTD_MAGIC = 0xfd2fb528
const MAX_FRAME_BYTES = 64 * 1024 * 1024

function incomplete() { return { status: 'incomplete' } }
function invalid() { return { status: 'invalid' } }

/**
 * 从 start 处解析一个 zstd 帧的头与块结构，返回帧尾偏移。
 * 只做边界扫描，不解压。
 */
export function scanZstdFrame(buffer, start) {
  let offset = start
  if (buffer.length - offset < 4) return incomplete()
  if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) return invalid()
  offset += 4
  if (offset === buffer.length) return incomplete()

  const descriptor = buffer.readUInt8(offset)
  offset += 1
  if ((descriptor & 24) !== 0) return invalid()
  const contentSizeFlag = descriptor >>> 6
  const singleSegment = (descriptor & 32) !== 0
  const checksum = (descriptor & 4) !== 0
  const dictionaryFlag = descriptor & 3
  const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
  const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : 1 << contentSizeFlag
  const remainingHeaderBytes = (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
  if (buffer.length - offset < remainingHeaderBytes) return incomplete()
  offset += remainingHeaderBytes

  for (;;) {
    if (buffer.length - offset < 3) return incomplete()
    const blockHeader = buffer.readUIntLE(offset, 3)
    offset += 3
    const lastBlock = blockHeader & 1
    const blockType = (blockHeader >>> 1) & 3
    const blockSize = blockHeader >>> 3
    if (blockType === 3) return invalid()
    const payloadBytes = blockType === 1 ? 1 : blockSize
    if (buffer.length - offset < payloadBytes) return incomplete()
    offset += payloadBytes
    if (lastBlock) break
  }
  if (checksum) {
    if (buffer.length - offset < 4) return incomplete()
    offset += 4
  }
  return { status: 'complete', end: offset }
}

/** 会话日志文件名：session[.vN].jsonl[.zstd]。 */
export function sessionLogGeneration(name) {
  if (typeof name !== 'string') return null
  const match = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/.exec(name)
  if (!match) return null
  return { version: Number(match[1] ?? 0), compressed: Boolean(match[2]) }
}

function entries(path) {
  try {
    return readdirSync(path, { withFileTypes: true })
  } catch {
    return []
  }
}

/**
 * 每个会话只取最高版本的一份日志（v10 > v3），与 cost-meter 口径一致。
 * 返回 [{ path, size, mtimeMs }]。
 */
export function listSessionLogFiles(root) {
  const files = []
  for (const project of entries(root)) {
    if (!project.isDirectory()) continue
    for (const session of entries(join(root, project.name))) {
      if (!session.isDirectory()) continue
      const directory = join(root, project.name, session.name)
      const candidates = entries(directory)
        .filter((entry) => entry.isFile())
        .flatMap((entry) => {
          const generation = sessionLogGeneration(entry.name)
          return generation ? [{ name: entry.name, ...generation }] : []
        })
        .sort((a, b) => b.version - a.version || Number(b.compressed) - Number(a.compressed))
      const chosen = candidates[0]
      if (!chosen) continue
      const path = join(directory, chosen.name)
      try {
        const info = statSync(path)
        files.push({ path, size: info.size, mtimeMs: info.mtimeMs })
      } catch { /* 已被删除 */ }
    }
  }
  return files
}

function eventOf(record) {
  if (record?.type !== 'assistant/message') return null
  const usage = record.data?.usage
  const source = record.data?.message?.source
  if (!usage || source?.kind !== 'model') return null
  const provider = typeof source.provider === 'string' ? source.provider : ''
  const model = typeof source.model === 'string' ? source.model : ''
  if (!provider || !model) return null
  const time = Number(record.time)
  return {
    time: Number.isFinite(time) && time > 0 ? time : Date.now(),
    provider,
    model,
    input: Math.max(0, Number(usage.inputTokens) || 0),
    output: Math.max(0, Number(usage.outputTokens) || 0),
    cacheRead: Math.max(0, Number(usage.cacheReadTokens) || 0),
    cacheWrite: Math.max(0, Number(usage.cacheWriteTokens) || 0),
  }
}

/**
 * 从 offset 读到文件末尾，返回完整的 usage 事件与下一次的起点。
 * 末尾不完整的帧（写入中/崩溃截断）不消费，下次重读。
 */
export function readEvents(file, offset = 0) {
  let fd
  try {
    fd = openSync(file, 'r')
  } catch {
    return { events: [], nextOffset: offset, size: 0 }
  }
  try {
    const size = fstatSync(fd).size
    if (size <= offset) return { events: [], nextOffset: offset, size }
    const buffer = Buffer.allocUnsafe(size - offset)
    let read = 0
    while (read < buffer.length) {
      const n = readSync(fd, buffer, read, buffer.length - read, offset + read)
      if (n <= 0) break
      read += n
    }
    if (!file.endsWith('.zstd')) {
      // 未压缩日志按行读，末尾半行留给下次。
      const events = []
      let end = buffer.lastIndexOf(0x0a, read - 1)
      if (end < 0) return { events, nextOffset: offset, size }
      const text = buffer.subarray(0, end + 1).toString('utf8')
      for (const line of text.split('\n')) {
        if (!line) continue
        let record
        try { record = JSON.parse(line) } catch { continue }
        const event = eventOf(record)
        if (event) events.push(event)
      }
      return { events, nextOffset: offset + end + 1, size }
    }

    const events = []
    let position = 0
    let consumed = 0
    let pending = ''
    while (position < read) {
      const frame = scanZstdFrame(buffer.subarray(0, read), position)
      if (frame.status !== 'complete') break
      if (frame.end - position > MAX_FRAME_BYTES) break
      let plain
      try {
        plain = zstdDecompressSync(buffer.subarray(position, frame.end), { maxOutputLength: MAX_FRAME_BYTES * 4 })
      } catch {
        break
      }
      const text = pending + plain.toString('utf8')
      const lines = text.split('\n')
      pending = lines.pop() ?? ''
      for (const line of lines) {
        if (!line) continue
        let record
        try { record = JSON.parse(line) } catch { continue }
        const event = eventOf(record)
        if (event) events.push(event)
      }
      position = frame.end
      consumed = frame.end
    }
    return { events, nextOffset: offset + consumed, size }
  } finally {
    closeSync(fd)
  }
}
