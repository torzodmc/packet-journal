'use strict'

const fs = require('node:fs')
const path = require('node:path')

const SID_A = '01AAAAAAAAAAAAAAAAAAAAAAAA'
const SID_B = '01BBBBBBBBBBBBBBBBBBBBBBBB'
const BASE_WALL = 1767225600000 // 2026-01-01T00:00:00.000Z

function header (sid, segment, createdAt, username, extra = {}) {
  return {
    type: 'header',
    v: 1,
    sid,
    sessionId: sid,
    segment,
    createdAt,
    startedWallMs: BASE_WALL,
    client: {
      protocolVersion: 769,
      minecraftVersion: '1.21.4',
      username,
      clientBrand: null,
      server: { host: 'localhost', port: 25565 },
      attachPoint: 'pre-login'
    },
    ...extra
  }
}

function stream (seq, fields) {
  return {
    v: 1,
    sid: SID_A,
    pv: 769,
    seq,
    t: seq * 100,
    wall: BASE_WALL + seq * 10,
    ...fields
  }
}

function packet (seq, dir, name, payload, extra = {}) {
  return stream(seq, {
    type: 'packet',
    dir,
    state: 'play',
    name,
    payload,
    bytes: JSON.stringify(payload).length,
    ...extra
  })
}

function linesToText (records) {
  return records.map(record => JSON.stringify(record) + '\n').join('')
}

function writeRecords (file, records) {
  fs.writeFileSync(file, linesToText(records), 'utf8')
  return file
}

/**
 * Writes two sessions into dir:
 *
 *   A, two segments: packets, marker, session_info, drop, error, raw.
 *   B, one segment: a single packet.
 *
 * Returns the file paths grouped by session.
 */
function writeFixture (dir = null) {
  if (!dir) dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'packet-journal-fixture-'))
  fs.mkdirSync(dir, { recursive: true })

  const a0 = path.join(dir, 'a-part-0000.ndjson')
  const a1 = path.join(dir, 'a-part-0001.ndjson')
  const b0 = path.join(dir, 'b-part-0000.ndjson')

  writeRecords(a0, [
    header(SID_A, 0, '2026-01-01T00:00:00.000Z', 'Alice'),
    packet(0, 'in', 'open_window', { windowId: 1, inventoryType: 0 }),
    packet(1, 'out', 'window_click', { windowId: 1, stateId: 7, slot: 5 }),
    packet(2, 'in', 'system_chat', { content: '[redacted]' }, {
      redacted: ['payload.content'],
      replayable: false
    }),
    stream(3, { type: 'marker', label: 'mid', data: { note: 'middle' }, bytes: 22 }),
    stream(4, { type: 'session_info', set: { clientBrand: 'vanilla' } }),
    { type: 'footer', v: 1, sid: SID_A, segment: 0, reason: 'rotate', records: 5, t: 350, wall: BASE_WALL + 3500 }
  ])

  writeRecords(a1, [
    header(SID_A, 1, '2026-01-01T00:00:01.000Z', 'Alice'),
    packet(5, 'in', 'custom_payload', { channel: 'minecraft:brand', data: 'AQ' }, { state: 'configuration' }),
    stream(6, { type: 'drop', count: 3, reason: 'backpressure', windowMs: 250 }),
    stream(7, { type: 'error', message: 'serializer warning' }),
    packet(8, 'in', 'close_window', { windowId: 1 }),
    stream(9, {
      type: 'raw',
      dir: 'out',
      state: 'play',
      payload: { $type: 'buffer', encoding: 'base64', data: 'AQID' },
      bytes: 8,
      replayable: false
    }),
    { type: 'footer', v: 1, sid: SID_A, segment: 1, reason: 'close', records: 5, t: 950, wall: BASE_WALL + 9500 }
  ])

  writeRecords(b0, [
    header(SID_B, 0, '2026-01-02T00:00:00.000Z', 'Bob'),
    {
      ...packet(0, 'in', 'chat', { message: '[redacted]' }, { redacted: ['payload.message'], replayable: false }),
      sid: SID_B
    },
    { type: 'footer', v: 1, sid: SID_B, segment: 0, reason: 'close', records: 1, t: 0, wall: BASE_WALL }
  ])

  return { dir, sidA: SID_A, sidB: SID_B, files: { a0, a1, b0 } }
}

module.exports = {
  SID_A,
  SID_B,
  BASE_WALL,
  header,
  stream,
  packet,
  writeRecords,
  writeFixture
}
