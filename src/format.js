'use strict'

const { redactHeader } = require('./redactor')

const SCHEMA_VERSION = 1
const RECORDER_NAME = 'packet-journal'
const RECORD_TYPES = new Set([
  'header',
  'packet',
  'raw',
  'marker',
  'session_info',
  'drop',
  'error',
  'footer'
])

function version () {
  try {
    return require('../package.json').version
  } catch {
    return '0.0.0'
  }
}

function arrayFrom (value) {
  if (value === undefined || value === null) return null
  return Array.isArray(value) ? value.slice() : [value]
}

function sanitizeFilter (filter = {}) {
  const direction = arrayFrom(filter.direction ?? filter.directions)
  const states = arrayFrom(filter.states ?? filter.state)
  const names = arrayFrom(filter.names ?? filter.name)
  const regex = filter.nameRegex ?? filter.regex
  return {
    direction,
    states,
    names,
    nameRegex: regex instanceof RegExp
      ? { source: regex.source, flags: regex.flags }
      : (typeof regex === 'string' ? { source: regex, flags: '' } : null),
    sampleRate: filter.sampleRate ?? 1,
    sampleSeed: filter.sampleSeed ?? 1
  }
}

function sanitizeOptions (options = {}) {
  const redaction = options.redaction ?? 'default'
  let redactionMode = 'default'
  if (redaction === 'none' || redaction === 'default' || redaction === 'strict') {
    redactionMode = redaction
  } else if (Array.isArray(redaction)) {
    redactionMode = 'custom'
  } else if (redaction && typeof redaction === 'object') {
    redactionMode = redaction.mode ?? 'custom'
  }

  return {
    filter: sanitizeFilter(options.filter || {}),
    redaction: redactionMode,
    maxPayloadBytes: options.maxPayloadBytes ?? 256 * 1024,
    truncatePreviewBytes: options.truncatePreviewBytes ?? 8192,
    maxDepth: options.maxDepth ?? 32,
    maxArrayLength: options.maxArrayLength ?? 10000,
    maxStringLength: options.maxStringLength ?? 1024 * 1024,
    maxBufferBytes: options.maxBufferBytes ?? 256 * 1024,
    ringSize: options.ringSize ?? 200,
    ringMaxBytes: options.ringMaxBytes ?? 8 * 1024 * 1024,
    flush: {
      intervalMs: options.flush?.intervalMs ?? 250,
      fsyncIntervalMs: options.flush?.fsyncIntervalMs ?? 2000
    },
    maxQueueBytes: options.maxQueueBytes ?? 32 * 1024 * 1024,
    rotation: {
      maxFileBytes: options.rotation?.maxFileBytes ?? 64 * 1024 * 1024,
      maxRecords: options.rotation?.maxRecords ?? null,
      maxDurationMs: options.rotation?.maxDurationMs ?? null,
      gzip: options.rotation?.gzip ?? true,
      gzipLevel: options.rotation?.gzipLevel ?? 6
    },
    captureRawWrites: options.captureRawWrites ?? true,
    closeOnClientEnd: options.closeOnClientEnd ?? true
  }
}

function makeHeader ({
  sessionId,
  segment = 0,
  startedWall,
  metadata,
  options,
  attachPoint = 'pre-login'
}) {
  const header = {
    type: 'header',
    v: SCHEMA_VERSION,
    sid: sessionId,
    sessionId,
    segment,
    createdAt: new Date().toISOString(),
    startedWallMs: startedWall,
    segmentOpenedAt: Date.now(),
    recorder: {
      name: RECORDER_NAME,
      version: version()
    },
    runtime: {
      node: process.version,
      platform: process.platform
    },
    client: {
      protocolVersion: metadata.protocolVersion ?? null,
      minecraftVersion: metadata.minecraftVersion ?? null,
      username: metadata.username ?? null,
      clientBrand: metadata.clientBrand ?? null,
      server: {
        host: metadata.server?.host ?? null,
        port: metadata.server?.port ?? null
      },
      attachPoint
    },
    options: sanitizeOptions(options)
  }

  return redactHeader(header, options?.redaction)
}

function normalizeRecord (record) {
  if (!record || typeof record !== 'object') return record
  if (record.type === 'header') {
    return {
      ...record,
      sessionId: record.sessionId ?? record.sid,
      protocolVersion: record.client?.protocolVersion ?? record.protocolVersion ?? null
    }
  }
  return {
    ...record,
    sessionId: record.sessionId ?? record.sid,
    protocolVersion: record.protocolVersion ?? record.pv
  }
}

function validateRecord (record) {
  const issues = []

  if (!record || typeof record !== 'object' || Array.isArray(record)) {
    return ['record is not an object']
  }
  if (!RECORD_TYPES.has(record.type)) {
    issues.push(`unknown record type: ${String(record.type)}`)
    return issues
  }
  if (record.v !== SCHEMA_VERSION) {
    issues.push(`unexpected schema version: ${String(record.v)}`)
  }
  if (typeof record.sid !== 'string' || record.sid.length === 0) {
    issues.push('missing sid')
  }

  if (record.type === 'header') {
    if (typeof record.sessionId !== 'string') issues.push('header missing sessionId')
    if (record.client && record.client.protocolVersion !== null && typeof record.client.protocolVersion !== 'number') {
      issues.push('header client.protocolVersion must be a number or null')
    }
    return issues
  }

  if (record.type !== 'header' && record.type !== 'footer') {
    if (!Number.isInteger(record.seq) || record.seq < 0) issues.push('seq must be a non-negative integer')
  }
  if (typeof record.t !== 'number' || record.t < 0) issues.push('t must be a non-negative number')
  if (typeof record.wall !== 'number') issues.push('wall must be a number')

  if (record.type === 'packet') {
    if (record.dir !== 'in' && record.dir !== 'out') issues.push('packet dir must be "in" or "out"')
    if (typeof record.name !== 'string' || record.name.length === 0) issues.push('packet name missing')
    if (!Object.prototype.hasOwnProperty.call(record, 'payload')) issues.push('packet payload missing')
  }

  if (record.type === 'raw' && record.dir !== 'out') {
    issues.push('raw records are outbound only')
  }

  if (record.type === 'marker' && typeof record.label !== 'string') {
    issues.push('marker label missing')
  }

  return issues
}

module.exports = {
  SCHEMA_VERSION,
  RECORDER_NAME,
  RECORD_TYPES,
  version,
  sanitizeFilter,
  sanitizeOptions,
  makeHeader,
  normalizeRecord,
  validateRecord
}
