'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  SESSION_CONTRACT,
  PACKET_CONTRACT,
  MARKER_CONTRACT,
  FOOTER_CONTRACT,
  fromJournalTags,
  headerToSession,
  recordToSuite,
  toSuite
} = require('../src/contract')

const header = {
  type: 'header',
  v: 1,
  sid: '01TEST',
  sessionId: '01TEST',
  segment: 1,
  createdAt: '2026-12-13T12:00:00.000Z',
  startedWallMs: 1797000000000,
  recorder: { name: 'packet-journal', version: '0.1.0' },
  client: {
    protocolVersion: 769,
    minecraftVersion: '1.21.4',
    username: 'AuditBot',
    server: { host: '127.0.0.1', port: 25565 }
  },
  options: {
    filter: { direction: null, states: null, names: null, nameRegex: null, sampleRate: 1 },
    redaction: 'default'
  }
}

test('header maps to a canonical session header', () => {
  const session = headerToSession(header)
  assert.equal(session.v, SESSION_CONTRACT)
  assert.equal(session.sessionId, '01TEST')
  assert.equal(session.startedAt, new Date(1797000000000).toISOString())
  assert.equal(session.timeUnit, 'ms')
  assert.equal(session.minecraftVersion, '1.21.4')
  assert.equal(session.protocolVersion, 769)
  assert.deepEqual(session.generator, { name: 'packet-journal', version: '0.1.0' })
  assert.equal(session.connection.remote, '127.0.0.1:25565')
  assert.equal(session.connection.username, 'AuditBot')
  assert.equal(session.recording, 'all')
  assert.deepEqual(session.redaction, { level: 'default', fields: [] })
})

test('filtered headers report custom recording', () => {
  const session = headerToSession({
    ...header,
    options: { ...header.options, filter: { ...header.options.filter, names: ['window_items'] } }
  })
  assert.equal(session.recording, 'custom')
})

test('packet records convert time, direction, state, and tags', () => {
  const record = recordToSuite({
    type: 'packet',
    seq: 7,
    t: 1500500,
    wall: 1797000001500,
    dir: 'in',
    state: 'handshaking',
    id: 50,
    name: 'open_window',
    payload: {
      windowId: 2,
      token: { $type: 'buffer', encoding: 'base64', data: 'AQID' },
      big: { $type: 'bigint', value: '9007199254740993' },
      when: { $type: 'date', value: '2026-12-13T12:00:01.500Z' },
      missing: { $type: 'undefined' },
      list: [1, { $type: 'undefined' }]
    },
    bytes: 84,
    replayable: false
  })

  assert.equal(record.v, PACKET_CONTRACT)
  assert.equal(record.t, 1500.5)
  assert.equal(record.dir, 's2c')
  assert.equal(record.state, 'handshake')
  assert.equal(record.origin, 'server')
  assert.equal(record.wall, new Date(1797000001500).toISOString())
  assert.equal(record.id, 50)
  assert.equal(record.replayable, false)
  assert.deepEqual(record.payload.token, { $b64: 'AQID' })
  assert.deepEqual(record.payload.big, { $bigint: '9007199254740993' })
  assert.deepEqual(record.payload.when, { $date: '2026-12-13T12:00:01.500Z' })
  assert.equal(record.payload.missing, null)
  assert.deepEqual(record.payload.list, [1, null])
})

test('outbound packets are c2s and client-origin', () => {
  const record = recordToSuite({
    type: 'packet',
    seq: 9,
    t: 2000,
    wall: 1797000002000,
    dir: 'out',
    state: 'play',
    name: 'window_click',
    payload: { slot: 0 },
    bytes: 10
  })
  assert.equal(record.dir, 'c2s')
  assert.equal(record.origin, 'client')
  assert.equal(record.t, 2)
})

test('redacted and truncated packets are never replayable', () => {
  const record = recordToSuite({
    type: 'packet',
    seq: 10,
    t: 1,
    wall: 1797000000001,
    dir: 'in',
    state: 'play',
    name: 'chat',
    payload: { message: { $type: 'redacted' } },
    bytes: 5,
    redacted: ['message'],
    truncated: true
  })
  assert.equal(record.replayable, false)
  assert.deepEqual(record.redacted, ['message'])
  assert.equal(record.truncated, true)
})

test('raw writes keep bytes under a reserved name', () => {
  const record = recordToSuite({
    type: 'raw',
    seq: 11,
    t: 3000,
    wall: 1797000003000,
    dir: 'out',
    state: 'play',
    payload: { $type: 'buffer', encoding: 'base64', data: 'AQIDBA==' },
    bytes: 4,
    replayable: false
  })
  assert.equal(record.name, 'raw')
  assert.equal(record.dir, 'c2s')
  assert.equal(record.raw, 'AQIDBA==')
  assert.equal(record.rawComplete, true)
  assert.equal(record.replayable, false)
  assert.equal(record.payload, null)
})

test('control records become markers with canonical time', () => {
  const marker = recordToSuite({
    type: 'marker',
    seq: 12,
    t: 4000000,
    wall: 1797000004000,
    label: 'after-window-items',
    data: { stateId: 42 }
  })
  assert.equal(marker.v, MARKER_CONTRACT)
  assert.equal(marker.kind, 'marker')
  assert.equal(marker.label, 'after-window-items')
  assert.equal(marker.t, 4000)
  assert.deepEqual(marker.data, { stateId: 42 })

  const dropped = recordToSuite({
    type: 'drop',
    seq: 13,
    t: 5000000,
    wall: 1797000005000,
    reason: 'queue-full',
    count: 3
  })
  assert.equal(dropped.kind, 'drop')
  assert.equal(dropped.label, 'drop')

  const error = recordToSuite({
    type: 'error',
    seq: 14,
    t: 6000000,
    wall: 1797000006000,
    code: 'ERR_TEST',
    message: 'boom'
  })
  assert.equal(error.kind, 'error')
  assert.equal(error.label, 'ERR_TEST')
})

test('unknown protocol states are rejected instead of guessed', () => {
  assert.throws(
    () =>
      recordToSuite({
        type: 'packet',
        seq: 1,
        t: 0,
        wall: 1797000000000,
        dir: 'in',
        state: 'unknown',
        name: 'x',
        payload: {}
      }),
    /unknown protocol state/
  )
})

test('toSuite streams one header, ordered records, and one footer', async () => {
  const journal = {
    header,
    async *records () {
      yield header
      yield {
        type: 'packet',
        seq: 1,
        t: 1000,
        wall: 1797000000001,
        dir: 'in',
        state: 'play',
        name: 'window_items',
        payload: { windowId: 2, items: [] },
        bytes: 12
      }
      yield { ...header, segment: 2 }
      yield {
        type: 'footer',
        segment: 1,
        endedAt: 1797000009000,
        reason: 'close',
        counts: { captured: 1, written: 1, errors: 0, dropped: 0 }
      }
    }
  }

  const records = []
  for await (const record of toSuite(journal)) records.push(record)

  assert.deepEqual(
    records.map(record => record.v),
    [SESSION_CONTRACT, PACKET_CONTRACT, FOOTER_CONTRACT]
  )
  assert.equal(records[1].seq, 1)
  assert.equal(records[2].reason, 'close')
  assert.equal(records[2].endedAt, new Date(1797000009000).toISOString())
  assert.deepEqual(records[2].counts, { captured: 1, written: 1, errors: 0, dropped: 0 })
})

test('fromJournalTags passes truncation evidence through unchanged', () => {
  const value = fromJournalTags({
    $type: 'truncated-buffer',
    bytes: 999,
    head: 'AQID'
  })
  assert.deepEqual(value, { $type: 'truncated-buffer', bytes: 999, head: 'AQID' })
})
