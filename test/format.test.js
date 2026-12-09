'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  SCHEMA_VERSION,
  RECORDER_NAME,
  RECORD_TYPES,
  version,
  sanitizeFilter,
  sanitizeOptions,
  makeHeader,
  normalizeRecord,
  validateRecord
} = require('../src/format')

const pkg = require('../package.json')

test('schema constants match the package', () => {
  assert.equal(SCHEMA_VERSION, 1)
  assert.equal(RECORDER_NAME, 'packet-journal')
  assert.equal(version(), pkg.version)
  assert.ok(RECORD_TYPES.has('header'))
  assert.ok(RECORD_TYPES.has('packet'))
  assert.ok(RECORD_TYPES.has('marker'))
  assert.ok(RECORD_TYPES.has('footer'))
  assert.ok(!RECORD_TYPES.has('unknown'))
})

test('sanitizeFilter flattens aliases and serializes regexes', () => {
  assert.deepEqual(sanitizeFilter({}), {
    direction: null,
    states: null,
    names: null,
    nameRegex: null,
    sampleRate: 1,
    sampleSeed: 1
  })

  assert.deepEqual(
    sanitizeFilter({
      directions: ['in', 'out'],
      state: 'play',
      name: 'chat',
      nameRegex: /^window_/gi,
      sampleRate: 0.5,
      sampleSeed: 12
    }),
    {
      direction: ['in', 'out'],
      states: ['play'],
      names: ['chat'],
      nameRegex: { source: '^window_', flags: 'gi' },
      sampleRate: 0.5,
      sampleSeed: 12
    }
  )

  assert.deepEqual(sanitizeFilter({ regex: '^x$' }).nameRegex, { source: '^x$', flags: '' })
})

test('sanitizeOptions applies documented defaults and maps custom redaction', () => {
  const defaults = sanitizeOptions()
  assert.equal(defaults.redaction, 'default')
  assert.equal(defaults.maxPayloadBytes, 256 * 1024)
  assert.equal(defaults.truncatePreviewBytes, 8192)
  assert.equal(defaults.ringSize, 200)
  assert.equal(defaults.ringMaxBytes, 8 * 1024 * 1024)
  assert.equal(defaults.maxQueueBytes, 32 * 1024 * 1024)
  assert.deepEqual(defaults.flush, { intervalMs: 250, fsyncIntervalMs: 2000 })
  assert.deepEqual(defaults.rotation, {
    maxFileBytes: 64 * 1024 * 1024,
    maxRecords: null,
    maxDurationMs: null,
    gzip: true,
    gzipLevel: 6
  })

  assert.equal(sanitizeOptions({ redaction: 'strict' }).redaction, 'strict')
  assert.equal(sanitizeOptions({ redaction: 'none' }).redaction, 'none')
  assert.equal(sanitizeOptions({ redaction: [{ names: ['x'], fields: ['y'] }] }).redaction, 'custom')
  assert.equal(sanitizeOptions({ redaction: { mode: 'strict', rules: [] } }).redaction, 'strict')

  const custom = sanitizeOptions({ flush: { intervalMs: 10 }, rotation: { maxRecords: 3 } })
  assert.equal(custom.flush.intervalMs, 10)
  assert.equal(custom.flush.fsyncIntervalMs, 2000)
  assert.equal(custom.rotation.maxRecords, 3)
  assert.equal(custom.rotation.maxFileBytes, 64 * 1024 * 1024)
})

test('makeHeader records metadata and sanitizes options', () => {
  const header = makeHeader({
    sessionId: '01TEST',
    segment: 2,
    startedWall: 1234,
    metadata: {
      protocolVersion: 769,
      minecraftVersion: '1.21.4',
      username: 'Player',
      clientBrand: 'vanilla',
      server: { host: 'localhost', port: 25565 }
    },
    options: { redaction: 'default', rotation: { gzip: false } },
    attachPoint: 'mid-session'
  })

  assert.equal(header.type, 'header')
  assert.equal(header.v, SCHEMA_VERSION)
  assert.equal(header.sid, '01TEST')
  assert.equal(header.sessionId, '01TEST')
  assert.equal(header.segment, 2)
  assert.equal(header.startedWallMs, 1234)
  assert.equal(header.recorder.name, 'packet-journal')
  assert.equal(header.recorder.version, pkg.version)
  assert.equal(header.client.protocolVersion, 769)
  assert.equal(header.client.minecraftVersion, '1.21.4')
  assert.equal(header.client.username, 'Player')
  assert.equal(header.client.clientBrand, 'vanilla')
  assert.deepEqual(header.client.server, { host: 'localhost', port: 25565 })
  assert.equal(header.client.attachPoint, 'mid-session')
  assert.equal(header.options.redaction, 'default')
  assert.equal(header.options.rotation.gzip, false)
})

test('makeHeader redacts strict identity fields', () => {
  const header = makeHeader({
    sessionId: '01TEST',
    startedWall: 1,
    metadata: {
      protocolVersion: 769,
      minecraftVersion: '1.21.4',
      username: 'Player',
      clientBrand: 'vanilla',
      server: { host: 'example.com', port: 25565 }
    },
    options: { redaction: 'strict' },
    attachPoint: 'pre-login'
  })

  assert.equal(header.client.username, '[redacted]')
  assert.equal(header.client.server.host, '[redacted]')
  assert.equal(header.client.server.port, 25565)
  assert.ok(header.redacted.includes('client.username'))
  assert.ok(header.redacted.includes('client.server.host'))
})

test('makeHeader accepts null protocol metadata', () => {
  const header = makeHeader({
    sessionId: '01TEST',
    startedWall: 1,
    metadata: { protocolVersion: null, minecraftVersion: null, server: { host: null, port: null } },
    options: {}
  })
  assert.equal(header.client.protocolVersion, null)
  assert.equal(header.client.minecraftVersion, null)
  assert.equal(header.client.attachPoint, 'pre-login')
  assert.equal(validateRecord(header).length, 0)
})

test('normalizeRecord adds long compatibility aliases', () => {
  const header = normalizeRecord({ type: 'header', sid: 'S', v: 1 })
  assert.equal(header.sessionId, 'S')
  assert.equal(header.protocolVersion, null)

  const packet = normalizeRecord({ type: 'packet', sid: 'S', pv: 769, seq: 1 })
  assert.equal(packet.sessionId, 'S')
  assert.equal(packet.protocolVersion, 769)
  assert.equal(packet.pv, 769)
})

test('validateRecord accepts valid records', () => {
  const base = { v: 1, sid: 'S' }
  assert.deepEqual(validateRecord({ ...base, type: 'header', sessionId: 'S' }), [])
  assert.deepEqual(validateRecord({ ...base, type: 'footer', t: 1, wall: 1 }), [])
  assert.deepEqual(validateRecord({
    ...base,
    type: 'packet',
    pv: 769,
    seq: 0,
    t: 1,
    wall: 1,
    dir: 'in',
    state: 'play',
    name: 'open_window',
    payload: {}
  }), [])
  assert.deepEqual(validateRecord({
    ...base,
    type: 'marker',
    seq: 1,
    t: 2,
    wall: 2,
    label: 'x',
    data: null
  }), [])
})

test('validateRecord rejects malformed or bogus records', () => {
  assert.ok(validateRecord(null).length > 0)
  assert.ok(validateRecord([]).length > 0)
  assert.deepEqual(validateRecord({ type: 'nope' }), ['unknown record type: nope'])

  const missing = validateRecord({ type: 'packet', v: 2, sid: '', t: -1, wall: 'x', seq: -1 })
  assert.ok(missing.includes('unexpected schema version: 2'))
  assert.ok(missing.includes('missing sid'))
  assert.ok(missing.includes('seq must be a non-negative integer'))
  assert.ok(missing.includes('t must be a non-negative number'))
  assert.ok(missing.includes('wall must be a number'))
  assert.ok(missing.includes('packet dir must be "in" or "out"'))
  assert.ok(missing.includes('packet name missing'))
  assert.ok(missing.includes('packet payload missing'))

  assert.ok(validateRecord({ type: 'raw', v: 1, sid: 'S', seq: 0, t: 0, wall: 0, dir: 'in', payload: {} })
    .includes('raw records are outbound only'))
  assert.ok(validateRecord({ type: 'marker', v: 1, sid: 'S', seq: 0, t: 0, wall: 0 })
    .includes('marker label missing'))
  assert.ok(validateRecord({ type: 'header', v: 1, sid: 'S', sessionId: 'S', client: { protocolVersion: 'x' } })
    .includes('header client.protocolVersion must be a number or null'))
})
