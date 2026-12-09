'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const readline = require('node:readline')
const zlib = require('node:zlib')
const { normalizeRecord, validateRecord } = require('./format')

async function exists (file) {
  try {
    await fsp.access(file)
    return true
  } catch {
    return false
  }
}

async function isGzip (file, cache = null) {
  if (file.endsWith('.gz')) return true
  if (cache && cache.has(file)) return cache.get(file)

  let result = false
  try {
    const fh = await fsp.open(file, 'r')
    try {
      const head = Buffer.alloc(2)
      const { bytesRead } = await fh.read(head, 0, 2, 0)
      result = bytesRead === 2 && head[0] === 0x1f && head[1] === 0x8b
    } finally {
      await fh.close()
    }
  } catch {}

  if (cache) cache.set(file, result)
  return result
}

async function expandPaths (input) {
  const out = []

  async function add (item) {
    if (Array.isArray(item)) {
      for (const child of item) await add(child)
      return
    }
    if (typeof item !== 'string') throw new TypeError('journal path must be a string, array, or directory')

    const stat = await fsp.stat(item).catch(err => {
      if (err.code === 'ENOENT') throw new Error(`Journal path not found: ${item}`)
      throw err
    })

    if (stat.isDirectory()) {
      const entries = await fsp.readdir(item, { withFileTypes: true })
      const files = entries
        .filter(entry => entry.isFile() && /\.ndjson(\.gz)?$/.test(entry.name))
        .map(entry => path.join(item, entry.name))
        .sort()
      out.push(...files)
      return
    }

    out.push(item)
  }

  await add(input)
  return [...new Set(out)]
}

async function* readLines (file, gzip, cache = null) {
  const compressed = gzip ?? await isGzip(file, cache)
  const input = fs.createReadStream(file)
  const source = compressed ? input.pipe(zlib.createGunzip()) : input
  const rl = readline.createInterface({ input: source, crlfDelay: Infinity })

  try {
    for await (const line of rl) yield line
  } finally {
    rl.close()
    if (compressed && input.destroy) input.destroy()
  }
}

async function readFirstRecord (file, cache = null) {
  for await (const line of readLines(file, await isGzip(file, cache), cache)) {
    if (!line.trim()) continue
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }
  return null
}

async function discoverSessions (input, options = {}) {
  const files = await expandPaths(input)
  const cache = options.gzipCache || new Map()
  const sessions = new Map()

  for (const file of files) {
    const first = await readFirstRecord(file, cache)
    if (!first) continue

    if (first.type !== 'header') {
      if (options.strict) throw new Error(`Journal segment has no header: ${file}`)
      continue
    }

    const sid = first.sessionId || first.sid
    if (!sid) continue

    if (!sessions.has(sid)) {
      sessions.set(sid, {
        sid,
        header: first,
        files: []
      })
    }

    sessions.get(sid).files.push({
      file,
      segment: Number.isInteger(first.segment) ? first.segment : sessions.get(sid).files.length,
      header: first
    })
  }

  const list = [...sessions.values()]
  for (const session of list) {
    session.files.sort((a, b) => a.segment - b.segment || a.file.localeCompare(b.file))
    session.header = session.files[0]?.header || session.header
  }

  list.sort((a, b) => {
    const at = Date.parse(a.header.createdAt || 0) || 0
    const bt = Date.parse(b.header.createdAt || 0) || 0
    return bt - at
  })

  if (options.sessionId) {
    const wanted = String(options.sessionId)
    const match = list.find(session => session.sid === wanted || session.sid.startsWith(wanted))
    return match ? [match] : []
  }

  return list
}

function matchName (name, expected) {
  if (expected === undefined || expected === null) return true
  if (Array.isArray(expected)) return expected.some(value => matchName(name, value))
  if (expected instanceof RegExp) return expected.test(name || '')
  return name === expected
}

function matchDirection (direction, expected) {
  if (expected === undefined || expected === null) return true
  if (Array.isArray(expected)) return expected.includes(direction)
  return direction === expected
}

function matchState (state, expected) {
  if (expected === undefined || expected === null) return true
  if (Array.isArray(expected)) return expected.includes(state)
  return state === expected
}

function payloadMatches (payload, expected) {
  if (expected === undefined || expected === null) return true
  if (payload === undefined) return false
  const text = JSON.stringify(payload)
  if (typeof text !== 'string') return false
  if (expected instanceof RegExp) return expected.test(text)
  return text.includes(String(expected))
}

class Journal {
  constructor (session, options = {}) {
    this.sid = session.sid
    this.header = session.header
    this.files = session.files.map(file => file.file)
    this.segments = session.files.map(file => ({ file: file.file, segment: file.segment }))
    this.strict = options.strict ?? false
    this.gzipCache = options.gzipCache || new Map()
    this.warnings = []
    this.closed = false
  }

  async *records () {
    for (const file of this.files) {
      const gzip = await isGzip(file, this.gzipCache)
      for await (const line of readLines(file, gzip, this.gzipCache)) {
        if (this.closed) return
        if (!line.trim()) continue
        let record
        try {
          record = JSON.parse(line)
        } catch (err) {
          if (this.strict) {
            throw new Error(`Malformed journal line in ${file}: ${err.message}`)
          }
          this.warnings.push({ file, error: err.message })
          continue
        }
        yield normalizeRecord(record)
      }
    }
  }

  async *query (options = {}) {
    const markers = options.markers === true
    const types = options.types
      ? new Set(options.types)
      : new Set(options.includeControl ? ['packet', 'raw', 'marker', 'drop', 'error', 'session_info'] : ['packet'])
    if (options.includeRaw) types.add('raw')
    if (options.includeControl) {
      for (const type of ['header', 'footer', 'session_info', 'drop', 'error']) types.add(type)
    }

    let started = !options.afterMarker
    let stopped = false
    let limit = options.limit ?? Infinity
    let count = 0

    for await (const record of this.records()) {
      if (stopped || count >= limit) break

      if (record.type === 'marker') {
        if (options.afterMarker && record.label === options.afterMarker) {
          started = true
          continue
        }
        if (options.beforeMarker && started && record.label === options.beforeMarker) {
          stopped = true
          break
        }
        if (!started) continue
        if (!markers) continue
      } else if (!started) {
        continue
      }

      if (record.type === 'header' || record.type === 'footer' || record.type === 'session_info') {
        if (!options.includeControl) continue
      } else if (record.type === 'marker') {
        // handled above
      } else if (!types.has(record.type)) {
        continue
      }

      if (!matchDirection(record.dir, options.direction)) continue
      if (!matchState(record.state, options.state)) continue
      if (!matchName(record.name, options.name)) continue
      if (options.nameRegex && !(options.nameRegex instanceof RegExp ? options.nameRegex : new RegExp(options.nameRegex)).test(record.name || '')) continue
      if (options.sinceSeq !== undefined && record.seq < options.sinceSeq) continue
      if (options.untilSeq !== undefined && record.seq > options.untilSeq) continue
      if (!payloadMatches(record.payload, options.payloadGrep)) continue

      yield record
      count++
    }
  }

  async *markers () {
    yield * this.query({ types: ['marker'], markers: true })
  }

  async stats () {
    const names = new Map()
    const states = new Map()
    const types = new Map()
    let packets = 0
    let inbound = 0
    let outbound = 0
    let markers = 0
    let drops = 0
    let errors = 0
    let redacted = 0
    let truncated = 0
    let bytes = 0
    let inboundBytes = 0
    let outboundBytes = 0
    let firstT = null
    let lastT = null
    let firstWall = null
    let lastWall = null
    let minSeq = null
    let maxSeq = null
    let footers = 0

    for await (const record of this.records()) {
      types.set(record.type, (types.get(record.type) || 0) + 1)
      if (record.type === 'footer') footers++
      if (record.type === 'marker') markers++
      if (record.type === 'drop') drops += record.count || 1
      if (record.type === 'error') errors++
      if (record.redacted) redacted++
      if (record.truncated) truncated++
      if (record.type !== 'packet' && record.type !== 'raw') continue

      packets++
      const size = record.bytes || 0
      bytes += size
      if (record.dir === 'in') {
        inbound++
        inboundBytes += size
      } else {
        outbound++
        outboundBytes += size
      }
      if (record.name) names.set(record.name, (names.get(record.name) || 0) + 1)
      if (record.state) states.set(record.state, (states.get(record.state) || 0) + 1)
      if (firstT === null || record.t < firstT) firstT = record.t
      if (lastT === null || record.t > lastT) lastT = record.t
      if (firstWall === null || record.wall < firstWall) firstWall = record.wall
      if (lastWall === null || record.wall > lastWall) lastWall = record.wall
      if (minSeq === null || record.seq < minSeq) minSeq = record.seq
      if (maxSeq === null || record.seq > maxSeq) maxSeq = record.seq
    }

    const top = [...names.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 20)
      .map(([name, count]) => ({ name, count }))

    return {
      sessionId: this.sid,
      header: this.header,
      files: this.files,
      packets,
      inbound,
      outbound,
      markers,
      drops,
      errors,
      redacted,
      truncated,
      bytes,
      inboundBytes,
      outboundBytes,
      durationUs: firstT === null ? 0 : lastT - firstT,
      startedAt: firstWall === null ? null : new Date(firstWall).toISOString(),
      endedAt: lastWall === null ? null : new Date(lastWall).toISOString(),
      seq: { min: minSeq, max: maxSeq },
      topPackets: top,
      states: Object.fromEntries(states),
      types: Object.fromEntries(types),
      footers,
      warnings: this.warnings.slice()
    }
  }

  async validate (options = {}) {
    const issues = []
    const seenFiles = new Set()
    let records = 0
    let lastSeq = -1
    let headerSeen = false

    for (const file of this.files) {
      seenFiles.add(file)
      const gzip = await isGzip(file, this.gzipCache)
      for await (const line of readLines(file, gzip, this.gzipCache)) {
        if (!line.trim()) continue
        let record
        try {
          record = JSON.parse(line)
        } catch (err) {
          issues.push({ file, line: records + 1, issue: `invalid JSON: ${err.message}` })
          continue
        }
        records++

        if (record.type === 'header') {
          headerSeen = true
          if (record.sessionId !== this.sid && record.sid !== this.sid) {
            issues.push({ file, issue: 'header session id mismatch' })
          }
          continue
        }

        const recordIssues = validateRecord(record)
        for (const issue of recordIssues) issues.push({ file, seq: record.seq, issue })
        if (record.sid !== this.sid) issues.push({ file, seq: record.seq, issue: 'sid mismatch' })
        if (typeof record.seq === 'number') {
          if (record.seq <= lastSeq) issues.push({ file, seq: record.seq, issue: 'seq is not strictly increasing' })
          lastSeq = record.seq
        }
      }
    }

    if (!headerSeen) issues.push({ issue: 'no header found' })
    if (this.strict && this.warnings.length > 0) {
      for (const warning of this.warnings) issues.push({ file: warning.file, issue: warning.error })
    }

    return {
      ok: issues.length === 0,
      sessionId: this.sid,
      files: [...seenFiles],
      records,
      issues,
      warnings: this.warnings.slice()
    }
  }

  async getMergedHeader () {
    const header = JSON.parse(JSON.stringify(this.header))
    for await (const record of this.records()) {
      if (record.type !== 'session_info' || !record.set) continue
      for (const [key, value] of Object.entries(record.set)) {
        if (key === 'protocolVersion') header.client.protocolVersion = value
        else if (key === 'minecraftVersion') header.client.minecraftVersion = value
        else if (key === 'username') header.client.username = value
        else if (key === 'clientBrand') header.client.clientBrand = value
      }
    }
    return header
  }

  close () {
    this.closed = true
  }
}

async function openJournals (input, options = {}) {
  const sessions = await discoverSessions(input, options)
  return sessions.map(session => new Journal(session, options))
}

async function openJournal (input, options = {}) {
  const sessions = await discoverSessions(input, options)
  if (sessions.length === 0) {
    throw new Error(`No packet journal sessions found at ${String(input)}`)
  }
  return new Journal(sessions[0], options)
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

class JournalFollower {
  constructor (input, options = {}) {
    this.input = input
    this.intervalMs = options.intervalMs ?? 250
    this.startSeq = options.startSeq ?? -1
    this.lastSeq = this.startSeq
    this.fromCurrent = options.fromCurrent !== false
    this.sessionId = options.sessionId
    this.markers = options.markers !== false
    this.stopped = false
    this.initialized = false
    this.offsets = new Map()
    this.processedGzip = new Set()
    this.gzipCache = new Map()
    this.warnings = []
  }

  async init () {
    if (this.initialized) return
    this.initialized = true
    const journal = await openJournal(this.input, { sessionId: this.sessionId, gzipCache: this.gzipCache })
    this.sessionId = journal.sid
    for (const file of journal.files) {
      if (file.endsWith('.ndjson')) {
        const stat = await fsp.stat(file)
        this.offsets.set(file, this.fromCurrent ? stat.size : 0)
      } else if (this.fromCurrent) {
        // Existing compressed segments are history; only follow segments that
        // finish (and get compressed) after this follower started.
        this.processedGzip.add(file)
      }
    }
  }

  async currentFiles () {
    const sessions = await discoverSessions(this.input, {
      sessionId: this.sessionId,
      gzipCache: this.gzipCache
    })
    if (sessions.length === 0) return []
    this.sessionId = sessions[0].sid
    return sessions[0].files.map(file => file.file)
  }

  async readNewBytes (file) {
    const stat = await fsp.stat(file).catch(() => null)
    if (!stat) return []
    let offset = this.offsets.get(file)
    if (offset === undefined) offset = 0
    if (stat.size <= offset) return []

    const length = Math.min(stat.size - offset, 8 * 1024 * 1024)
    const buffer = Buffer.alloc(length)
    const fh = await fsp.open(file, 'r')
    try {
      await fh.read(buffer, 0, length, offset)
    } finally {
      await fh.close()
    }

    const lastNewline = buffer.lastIndexOf(0x0a)
    if (lastNewline < 0) {
      // Keep the offset where it is; the line is not complete yet.
      return []
    }

    const complete = buffer.subarray(0, lastNewline + 1).toString('utf8')
    this.offsets.set(file, offset + lastNewline + 1)

    const records = []
    for (const line of complete.split('\n')) {
      if (!line.trim()) continue
      try {
        records.push(normalizeRecord(JSON.parse(line)))
      } catch (err) {
        this.warnings.push({ file, error: err.message })
      }
    }
    return records
  }

  async readGzipOnce (file) {
    if (this.processedGzip.has(file)) return []
    this.processedGzip.add(file)
    const records = []
    for await (const line of readLines(file, true, this.gzipCache)) {
      if (!line.trim()) continue
      try {
        records.push(normalizeRecord(JSON.parse(line)))
      } catch (err) {
        this.warnings.push({ file, error: err.message })
      }
    }
    return records
  }

  async *follow () {
    await this.init()

    while (!this.stopped) {
      const files = await this.currentFiles()
      const records = []

      for (const file of files) {
        if (this.stopped) break
        if (file.endsWith('.ndjson.gz')) {
          records.push(...await this.readGzipOnce(file))
        } else {
          if (!this.offsets.has(file)) {
            const stat = await fsp.stat(file)
            this.offsets.set(file, this.fromCurrent ? stat.size : 0)
          }
          records.push(...await this.readNewBytes(file))
        }
      }

      records.sort((a, b) => a.seq - b.seq)

      for (const record of records) {
        if (this.stopped) return
        if (record.seq <= this.lastSeq) continue
        this.lastSeq = record.seq
        if (record.type === 'marker') {
          if (this.markers) yield record
          continue
        }
        if (record.type !== 'packet' && record.type !== 'raw') continue
        yield record
      }

      if (this.stopped) return
      await sleep(this.intervalMs)
    }
  }

  stop () {
    this.stopped = true
  }
}

module.exports = {
  Journal,
  JournalFollower,
  openJournal,
  openJournals,
  discoverSessions,
  expandPaths,
  readLines,
  isGzip,
  matchName,
  matchDirection,
  matchState,
  payloadMatches
}
