'use strict'

/**
 * Adapter: packet-journal NDJSON -> suite/1 canonical records.
 *
 * This is the recorder's canonical boundary. It converts shapes and units; it
 * does not interpret window state, predict clicks, or mutate anything. The
 * source format is documented in docs/FORMAT.md and the target in
 * plugin-specs.md (suite/1).
 */

const SESSION_CONTRACT = 'suite.session/1'
const PACKET_CONTRACT = 'suite.packet/1'
const MARKER_CONTRACT = 'suite.marker/1'
const FOOTER_CONTRACT = 'suite.footer/1'

const STATE_NAMES = {
  handshaking: 'handshake',
  status: 'status',
  login: 'login',
  configuration: 'configuration',
  play: 'play'
}

const DIRECTIONS = { in: 's2c', out: 'c2s' }

function contractError (message) {
  const error = new Error(message)
  error.code = 'ERR_SUITE_CONTRACT'
  return error
}

/**
 * Convert packet-journal's tagged serializer values into canonical JSON tags.
 * Buffers, bigints, dates, and undefined are the only values JSON cannot hold;
 * truncation markers are evidence and are preserved verbatim.
 */
function fromJournalTags (value) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(entry => (entry === undefined ? null : fromJournalTags(entry)))
  }
  if (typeof value.$type === 'string') {
    switch (value.$type) {
      case 'buffer':
        return { $b64: String(value.data ?? '') }
      case 'bigint':
        return { $bigint: String(value.value ?? '0') }
      case 'date':
        return { $date: String(value.value ?? '') }
      case 'undefined':
        return null
      default:
        return value
    }
  }
  const output = {}
  for (const [key, entry] of Object.entries(value)) {
    if (entry === undefined) continue
    output[key] = fromJournalTags(entry)
  }
  return output
}

function isoTime (epochMs, field) {
  if (typeof epochMs !== 'number' || !Number.isFinite(epochMs)) {
    throw contractError(`record is missing a numeric ${field}`)
  }
  return new Date(epochMs).toISOString()
}

function directionOf (dir) {
  const mapped = DIRECTIONS[dir]
  if (!mapped) throw contractError(`unknown packet direction: ${String(dir)}`)
  return mapped
}

function stateOf (state) {
  const mapped = STATE_NAMES[state]
  if (!mapped) throw contractError(`unknown protocol state: ${String(state)}`)
  return mapped
}

function recordingMode (options = {}) {
  const filter = options.filter || {}
  if (
    (Array.isArray(filter.direction) && filter.direction.length > 0) ||
    (Array.isArray(filter.states) && filter.states.length > 0) ||
    (Array.isArray(filter.names) && filter.names.length > 0) ||
    filter.nameRegex ||
    (typeof filter.sampleRate === 'number' && filter.sampleRate < 1)
  ) {
    return 'custom'
  }
  return 'all'
}

/** Convert one packet-journal header into a canonical session header. */
function headerToSession (header) {
  if (!header || header.type !== 'header') {
    throw contractError('headerToSession() requires a header record')
  }
  const client = header.client || {}
  const recorder = header.recorder || {}
  const server = client.server || {}
  const redaction = header.options && header.options.redaction

  const connection = {}
  if (server.host) {
    connection.remote = server.port ? `${server.host}:${server.port}` : String(server.host)
  }
  if (client.username) connection.username = String(client.username)

  return {
    v: SESSION_CONTRACT,
    sessionId: String(header.sessionId || header.sid),
    startedAt: isoTime(header.startedWallMs ?? Date.parse(header.createdAt), 'startedWallMs'),
    timeUnit: 'ms',
    minecraftVersion: String(client.minecraftVersion ?? 'unknown'),
    protocolVersion: typeof client.protocolVersion === 'number' ? client.protocolVersion : null,
    generator: {
      name: String(recorder.name ?? 'packet-journal'),
      version: String(recorder.version ?? '0.0.0')
    },
    direction: 'both',
    recording: recordingMode(header.options),
    ...(Object.keys(connection).length > 0 ? { connection } : {}),
    ...(typeof redaction === 'string'
      ? { redaction: { level: redaction === 'custom' ? 'default' : redaction, fields: [] } }
      : {}),
    rotation: { sequence: Number.isInteger(header.segment) ? header.segment : 0 },
    notes: 'converted from packet-journal schema v1'
  }
}

function packetToRecord (record) {
  const output = {
    v: PACKET_CONTRACT,
    seq: record.seq,
    t: record.t / 1000,
    wall: isoTime(record.wall, 'wall'),
    dir: directionOf(record.dir),
    state: stateOf(record.state),
    name: record.name,
    payload: fromJournalTags(record.payload),
    stream: 'observed',
    origin: record.dir === 'in' ? 'server' : 'client',
    replayable: false
  }
  if (Number.isFinite(record.bytes)) output.bytes = record.bytes
  if (Number.isInteger(record.id)) output.id = record.id
  if (record.truncated === true) output.truncated = true
  if (Array.isArray(record.redacted) && record.redacted.length > 0) {
    output.redacted = record.redacted.slice()
  }
  if (record.bundle !== undefined || record.bundleBoundary !== undefined) {
    output.annotations = {
      ...(record.bundle !== undefined ? { bundle: record.bundle } : {}),
      ...(record.bundleBoundary !== undefined ? { bundleBoundary: record.bundleBoundary } : {})
    }
  }
  return output
}

function rawToRecord (record) {
  const payload = fromJournalTags(record.payload)
  const base64 = payload && typeof payload.$b64 === 'string' ? payload.$b64 : null
  const output = {
    v: PACKET_CONTRACT,
    seq: record.seq,
    t: record.t / 1000,
    wall: isoTime(record.wall, 'wall'),
    dir: 'c2s',
    state: stateOf(record.state),
    // `raw` is a reserved sentinel: the bytes were written with writeRaw(), so
    // no decoded packet name exists. Decoded payloads remain the portable form.
    name: 'raw',
    payload: null,
    stream: 'observed',
    origin: 'client',
    replayable: false
  }
  if (base64 !== null) {
    output.raw = base64
    output.rawComplete = record.truncated !== true
  }
  if (Number.isFinite(record.bytes)) output.bytes = record.bytes
  if (record.truncated === true) output.truncated = true
  return output
}

function controlToMarker (record, kind, label, data) {
  return {
    v: MARKER_CONTRACT,
    seq: Number.isInteger(record.seq) ? record.seq : 0,
    t: Number.isFinite(record.t) ? record.t / 1000 : 0,
    ...(Number.isFinite(record.wall) ? { wall: isoTime(record.wall, 'wall') } : {}),
    kind,
    label,
    data: fromJournalTags(data ?? {})
  }
}

/** Convert one non-header packet-journal record. Footers are handled by toSuite(). */
function recordToSuite (record) {
  if (!record || typeof record !== 'object') {
    throw contractError('recordToSuite() requires an object record')
  }
  switch (record.type) {
    case 'packet':
      return packetToRecord(record)
    case 'raw':
      return rawToRecord(record)
    case 'marker':
      return controlToMarker(record, 'marker', String(record.label), record.data)
    case 'session_info':
      return controlToMarker(record, 'session', 'session_info', record.set)
    case 'drop':
      return controlToMarker(record, 'drop', 'drop', {
        count: record.count,
        reason: record.reason,
        windowMs: record.windowMs
      })
    case 'error':
      return controlToMarker(record, 'error', String(record.code || record.message || 'error'), {
        code: record.code,
        message: record.message,
        stack: record.stack
      })
    case 'footer':
      return footerToRecord(record)
    case 'header':
      return null
    default:
      throw contractError(`unknown packet-journal record type: ${String(record.type)}`)
  }
}

function footerToRecord (record) {
  const counts = {}
  for (const [key, value] of Object.entries(record.counts || {})) {
    if (Number.isInteger(value) && value >= 0) counts[key] = value
  }
  return {
    v: FOOTER_CONTRACT,
    endedAt: isoTime(record.endedAt, 'endedAt'),
    reason: String(record.reason || 'close'),
    counts
  }
}

/**
 * Stream a packet-journal session as suite/1 records. The first value is the
 * session header; packet/marker/drop/error records follow in order; the last
 * footer (if any) closes the stream.
 */
async function * toSuite (journal) {
  const header = headerToSession(journal.header)
  yield header

  let lastFooter = null
  for await (const record of journal.records()) {
    if (record.type === 'header') continue
    if (record.type === 'footer') {
      lastFooter = record
      continue
    }
    yield recordToSuite(record)
  }

  if (lastFooter) yield footerToRecord(lastFooter)
}

module.exports = {
  SESSION_CONTRACT,
  PACKET_CONTRACT,
  MARKER_CONTRACT,
  FOOTER_CONTRACT,
  fromJournalTags,
  headerToSession,
  recordToSuite,
  footerToRecord,
  toSuite
}
