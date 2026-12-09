'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const {
  openJournal,
  openJournals,
  discoverSessions,
  expandPaths,
  JournalFollower
} = require('../src/reader')
const { writeFixture, SID_A, SID_B, header, packet, writeRecords } = require('./support/journal-fixture')
const { tmpDir } = require('./helpers')

async function collect (iterable) {
  const out = []
  for await (const value of iterable) out.push(value)
  return out
}

test('discoverSessions finds sessions and groups rotated segments', async () => {
  const fixture = writeFixture()
  const sessions = await discoverSessions(fixture.dir)
  assert.equal(sessions.length, 2)
  assert.deepEqual(sessions.map(session => session.sid), [SID_B, SID_A])

  const a = sessions.find(session => session.sid === SID_A)
  assert.equal(a.files.length, 2)
  assert.deepEqual(a.files.map(file => file.segment), [0, 1])
  assert.equal(a.header.client.username, 'Alice')

  const selected = await discoverSessions(fixture.dir, { sessionId: SID_A.slice(0, 12) })
  assert.equal(selected.length, 1)
  assert.equal(selected[0].sid, SID_A)

  assert.deepEqual(await discoverSessions(fixture.dir, { sessionId: 'nope' }), [])
})

test('openJournal and openJournals select sessions and merge header metadata', async () => {
  const fixture = writeFixture()

  const latest = await openJournal(fixture.dir)
  assert.equal(latest.sid, SID_B)
  assert.equal(latest.header.client.username, 'Bob')

  const a = await openJournal(fixture.dir, { sessionId: SID_A })
  assert.equal(a.sid, SID_A)
  assert.equal(a.files.length, 2)
  assert.deepEqual(a.segments.map(segment => segment.segment), [0, 1])

  const merged = await a.getMergedHeader()
  assert.equal(merged.client.clientBrand, 'vanilla')
  assert.equal(merged.client.username, 'Alice')

  const all = await openJournals(fixture.dir)
  assert.deepEqual(all.map(journal => journal.sid).sort(), [SID_A, SID_B].sort())
})

test('query filters by direction, state, name, regex, payload, sequence, and marker bounds', async () => {
  const fixture = writeFixture()
  const journal = await openJournal(fixture.dir, { sessionId: SID_A })

  const allPackets = await collect(journal.query())
  assert.deepEqual(allPackets.map(record => record.seq), [0, 1, 2, 5, 8])

  assert.deepEqual((await collect(journal.query({ direction: 'out' }))).map(record => record.seq), [1])
  assert.deepEqual((await collect(journal.query({ state: 'configuration' }))).map(record => record.seq), [5])
  assert.deepEqual((await collect(journal.query({ name: ['open_window', 'close_window'] }))).map(record => record.seq), [0, 8])
  assert.deepEqual((await collect(journal.query({ nameRegex: '^window_' }))).map(record => record.seq), [1])
  assert.deepEqual((await collect(journal.query({ nameRegex: '^open_' }))).map(record => record.seq), [0])
  assert.deepEqual((await collect(journal.query({ payloadGrep: 'stateId' }))).map(record => record.seq), [1])
  assert.deepEqual((await collect(journal.query({ sinceSeq: 2 }))).map(record => record.seq), [2, 5, 8])
  assert.deepEqual((await collect(journal.query({ untilSeq: 1 }))).map(record => record.seq), [0, 1])
  assert.deepEqual((await collect(journal.query({ limit: 2 }))).map(record => record.seq), [0, 1])
  assert.deepEqual((await collect(journal.query({ direction: ['in', 'out'], limit: 3 }))).map(record => record.seq), [0, 1, 2])
})

test('query includes markers and control records on request', async () => {
  const fixture = writeFixture()
  const journal = await openJournal(fixture.dir, { sessionId: SID_A })

  const withMarkers = await collect(journal.query({ markers: true }))
  assert.deepEqual(withMarkers.map(record => record.type), ['packet', 'packet', 'packet', 'marker', 'packet', 'packet'])
  assert.equal(withMarkers.find(record => record.type === 'marker').label, 'mid')

  const after = await collect(journal.query({ afterMarker: 'mid' }))
  assert.deepEqual(after.map(record => record.seq), [5, 8])

  const before = await collect(journal.query({ beforeMarker: 'mid' }))
  assert.deepEqual(before.map(record => record.seq), [0, 1, 2])

  const control = await collect(journal.query({ includeControl: true }))
  assert.equal(control.length, 13)
  assert.equal(control.filter(record => record.type === 'header').length, 2)
  assert.equal(control.filter(record => record.type === 'footer').length, 2)
  assert.equal(control.filter(record => record.type === 'session_info').length, 1)
  assert.equal(control.filter(record => record.type === 'drop').length, 1)
  assert.equal(control.filter(record => record.type === 'error').length, 1)

  const withRaw = await collect(journal.query({ includeRaw: true }))
  assert.deepEqual(withRaw.map(record => record.seq), [0, 1, 2, 5, 8, 9])
  assert.equal(withRaw.at(-1).type, 'raw')
})

test('markers yields only marker records', async () => {
  const fixture = writeFixture()
  const journal = await openJournal(fixture.dir, { sessionId: SID_A })
  const markers = await collect(journal.markers())
  assert.equal(markers.length, 1)
  assert.equal(markers[0].label, 'mid')
  assert.deepEqual(markers[0].data, { note: 'middle' })
})

test('stats summarizes packets, directions, markers, drops, and types', async () => {
  const fixture = writeFixture()
  const journal = await openJournal(fixture.dir, { sessionId: SID_A })
  const stats = await journal.stats()

  assert.equal(stats.sessionId, SID_A)
  assert.equal(stats.packets, 6) // five packets + one raw
  assert.equal(stats.inbound, 4)
  assert.equal(stats.outbound, 2)
  assert.equal(stats.markers, 1)
  assert.equal(stats.drops, 3)
  assert.equal(stats.errors, 1)
  assert.equal(stats.redacted, 1)
  assert.equal(stats.truncated, 0)
  assert.equal(stats.footers, 2)
  assert.deepEqual(stats.seq, { min: 0, max: 9 })
  assert.equal(stats.durationUs, 900)
  assert.equal(stats.startedAt, new Date(stats.header.startedWallMs).toISOString())
  assert.equal(stats.types.header, 2)
  assert.equal(stats.types.packet, 5)
  assert.equal(stats.types.raw, 1)
  assert.equal(stats.types.marker, 1)
  assert.equal(stats.types.drop, 1)
  assert.equal(stats.types.error, 1)
  assert.equal(stats.states.play, 5)
  assert.equal(stats.states.configuration, 1)
  assert.ok(stats.topPackets.some(entry => entry.name === 'open_window'))
  assert.deepEqual(stats.warnings, [])
})

test('validate accepts the fixture and reports duplicate sequence numbers', async () => {
  const fixture = writeFixture()
  const journal = await openJournal(fixture.dir, { sessionId: SID_A })
  const report = await journal.validate()
  assert.deepEqual(report.issues, [])
  assert.equal(report.ok, true)
  assert.equal(report.records, 14)

  const badDir = tmpDir('packet-journal-badseq-')
  const file = path.join(badDir, 'bad.ndjson')
  writeRecords(file, [
    header(SID_A, 0, '2026-01-01T00:00:00.000Z', 'Alice'),
    packet(0, 'in', 'a', {}),
    packet(0, 'in', 'b', {})
  ])
  const bad = await openJournal(file)
  const badReport = await bad.validate()
  assert.equal(badReport.ok, false)
  assert.ok(badReport.issues.some(issue => issue.issue === 'seq is not strictly increasing'))
})

test('malformed lines are warnings by default and errors in strict mode', async () => {
  const dir = tmpDir('packet-journal-malformed-')
  const file = path.join(dir, 'bad.ndjson')
  fs.writeFileSync(file, [
    JSON.stringify(header(SID_A, 0, '2026-01-01T00:00:00.000Z', 'Alice')),
    '{"type":"packet",',
    JSON.stringify(packet(0, 'in', 'open_window', {}))
  ].join('\n') + '\n')

  const lenient = await openJournal(file)
  const records = await collect(lenient.query())
  assert.deepEqual(records.map(record => record.seq), [0])
  assert.equal(lenient.warnings.length, 1)

  const report = await lenient.validate()
  assert.equal(report.ok, false)
  assert.ok(report.issues.some(issue => issue.issue.startsWith('invalid JSON')))

  const strict = await openJournal(file, { strict: true })
  await assert.rejects(async () => collect(strict.query()), /Malformed journal line/)
})

test('gzip segments are detected and read', async () => {
  const fixture = writeFixture()
  const plain = path.join(fixture.dir, 'a-part-0000.ndjson')
  const gz = plain + '.gz'
  fs.writeFileSync(gz, zlib.gzipSync(fs.readFileSync(plain)))
  fs.unlinkSync(plain)

  const journal = await openJournal(fixture.dir, { sessionId: SID_A })
  assert.equal(journal.files.length, 2)
  assert.ok(journal.files.some(file => file.endsWith('.gz')))
  const report = await journal.validate()
  assert.deepEqual(report.issues, [])
  const packets = await collect(journal.query())
  assert.deepEqual(packets.map(record => record.seq), [0, 1, 2, 5, 8])
})

test('expandPaths accepts files, arrays, and directories without duplicates', async () => {
  const fixture = writeFixture()
  const fromDir = await expandPaths(fixture.dir)
  assert.equal(fromDir.length, 3)
  assert.ok(fromDir.every(file => file.endsWith('.ndjson')))

  const single = await expandPaths(fixture.files.a0)
  assert.deepEqual(single, [fixture.files.a0])

  const combined = await expandPaths([fixture.files.a0, fixture.dir, fixture.files.a0])
  assert.equal(combined.length, 3)

  await assert.rejects(expandPaths(path.join(fixture.dir, 'missing.ndjson')), /not found/)
})

test('a file without a header is skipped unless strict', async () => {
  const dir = tmpDir('packet-journal-noheader-')
  const file = path.join(dir, 'single.ndjson')
  writeRecords(file, [packet(0, 'in', 'open_window', {})])

  assert.deepEqual(await discoverSessions(dir), [])
  await assert.rejects(discoverSessions(dir, { strict: true }), /no header/)
})

test('JournalFollower replays finished segments in sequence order', async () => {
  const fixture = writeFixture()
  const follower = new JournalFollower(fixture.dir, {
    sessionId: SID_A,
    fromCurrent: false,
    intervalMs: 10,
    markers: true
  })

  const records = []
  try {
    for await (const record of follower.follow()) {
      records.push(record)
      if (record.seq === 9) break
    }
  } finally {
    follower.stop()
  }

  assert.deepEqual(records.map(record => record.type), [
    'packet', 'packet', 'packet', 'marker', 'packet', 'packet', 'raw'
  ])
  assert.deepEqual(records.map(record => record.seq), [0, 1, 2, 3, 5, 8, 9])
  assert.equal(follower.sessionId, SID_A)
})
