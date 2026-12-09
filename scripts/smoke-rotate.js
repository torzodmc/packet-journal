'use strict'

const assert = require('node:assert')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const { Recorder, SCHEMA_VERSION } = require('../src')
const { openJournal, JournalFollower } = require('../src/reader')

const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'packet-journal-rotate-'))

class FakeClient extends EventEmitter {
  constructor () {
    super()
    this.state = 'play'
    this.version = '1.21.4'
    this.serializer = { writable: true }
    this.write = () => true
    this.writeRaw = () => true
  }
}

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

async function main () {
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: OUT_DIR,
    filePrefix: 'rotate',
    rotation: { maxRecords: 7, gzip: true, gzipLevel: 1 },
    flush: { intervalMs: 20, fsyncIntervalMs: 50 }
  })
  recorder.attach(client)

  const TOTAL = 40
  for (let i = 0; i < TOTAL; i++) {
    recorder.capturePacket(
      { direction: i % 3 === 0 ? 'out' : 'in', state: 'play', name: i % 2 === 0 ? 'alpha' : 'beta', id: i },
      { i, payload: 'x'.repeat(i * 10), big: BigInt(i), buf: Buffer.from([i & 0xff]) }
    )
    if (i === 20) recorder.mark('middle', { i })
  }

  await recorder.close('rotate-done')
  assert.ok(recorder.closed)

  const allFiles = fs.readdirSync(OUT_DIR)
  const gzFiles = allFiles.filter(file => file.endsWith('.ndjson.gz'))
  assert.ok(gzFiles.length >= 3, `expected multiple gzip segments, got ${gzFiles.length}`)
  assert.ok(allFiles.every(file => !file.endsWith('.ndjson')), 'all segments should be compressed')
  assert.ok(recorder.stats().files.every(file => file.endsWith('.gz')), 'stats should report final gz paths')
  assert.ok(recorder.stats().files.every(file => fs.existsSync(file)), 'stats files should exist')

  const journal = await openJournal(OUT_DIR)
  assert.strictEqual(journal.files.length, gzFiles.length)

  const validation = await journal.validate()
  assert.deepStrictEqual(validation.issues, [])
  assert.strictEqual(validation.ok, true)

  const stats = await journal.stats()
  assert.strictEqual(stats.packets, TOTAL)
  assert.strictEqual(stats.markers, 1)
  assert.strictEqual(stats.seq.min, 0)
  assert.strictEqual(stats.seq.max, TOTAL)

  const records = []
  for await (const record of journal.query({ includeControl: true })) records.push(record)
  assert.strictEqual(records.filter(record => record.type === 'packet').length, TOTAL)
  const headers = records.filter(record => record.type === 'header')
  const footers = records.filter(record => record.type === 'footer')
  assert.strictEqual(headers.length, gzFiles.length)
  assert.strictEqual(footers.length, gzFiles.length)
  assert.deepStrictEqual(headers.map(record => record.segment), [...Array(headers.length).keys()])
  for (const footer of footers) assert.match(footer.reason, /rotate|close/)

  const markers = []
  for await (const marker of journal.markers()) markers.push(marker)
  assert.strictEqual(markers.length, 1)
  assert.strictEqual(markers[0].label, 'middle')

  const limited = []
  for await (const record of journal.query({ limit: 5 })) limited.push(record)
  assert.strictEqual(limited.length, 5)
  assert.deepStrictEqual(limited.map(record => record.seq), [0, 1, 2, 3, 4])

  const byName = []
  for await (const record of journal.query({ name: 'beta', direction: 'out' })) byName.push(record)
  assert.ok(byName.length > 0)
  assert.ok(byName.every(record => record.name === 'beta' && record.dir === 'out'))

  const after = []
  for await (const record of journal.query({ afterMarker: 'middle' })) after.push(record)
  assert.ok(after.length > 0)
  assert.ok(after.every(record => record.seq > markers[0].seq))

  // Follower over finished gzip segments (from start).
  const follower = new JournalFollower(OUT_DIR, { fromCurrent: false, intervalMs: 20, markers: true })
  const followed = []
  for await (const record of follower.follow()) {
    followed.push(record)
    if (followed.length >= TOTAL + 1) break
  }
  follower.stop()
  assert.strictEqual(followed.length, TOTAL + 1)
  assert.ok(followed.some(record => record.type === 'marker'))
  const seqs = followed.filter(record => record.type === 'packet').map(record => record.seq)
  assert.deepStrictEqual(seqs, [...Array(TOTAL).keys()].map(i => i + (i >= 21 ? 1 : 0)))

  // Live follower starts at the end of an existing file.
  const liveDir = fs.mkdtempSync(path.join(os.tmpdir(), 'packet-journal-live-'))
  const liveClient = new FakeClient()
  const live = new Recorder({
    outDir: liveDir,
    filePrefix: 'live',
    rotation: { maxFileBytes: 0, gzip: false },
    flush: { intervalMs: 10, fsyncIntervalMs: 20 }
  })
  live.attach(liveClient)
  live.capturePacket({ direction: 'in', state: 'play', name: 'old' }, { i: 1 })
  await live.flushNow()

  const liveFollower = new JournalFollower(liveDir, { fromCurrent: true, intervalMs: 20 })
  const liveRecords = []
  const run = (async () => {
    for await (const record of liveFollower.follow()) liveRecords.push(record)
  })()
  await sleep(120)
  assert.strictEqual(liveRecords.length, 0, 'fromCurrent should skip existing records')

  live.capturePacket({ direction: 'in', state: 'play', name: 'new' }, { i: 2 })
  await live.flushNow()

  const deadline = Date.now() + 3000
  while (liveRecords.length === 0 && Date.now() < deadline) await sleep(20)
  liveFollower.stop()
  await run
  assert.strictEqual(liveRecords.length, 1)
  assert.strictEqual(liveRecords[0].name, 'new')
  await live.close('live-done')

  const cli = path.join(__dirname, '..', 'bin', 'packet-journal.js')
  const cliQuery = spawnSync(process.execPath, [cli, 'query', OUT_DIR, '--limit', '3'], { encoding: 'utf8' })
  assert.strictEqual(cliQuery.status, 0, cliQuery.stderr)
  const cliRecords = cliQuery.stdout.trim().split('\n').map(line => JSON.parse(line))
  assert.strictEqual(cliRecords.length, 3)
  assert.strictEqual(cliRecords[0].v, SCHEMA_VERSION)

  console.log(`ok smoke-rotate: ${gzFiles.length} gzip segments, ${TOTAL} packets, follower verified`)
  console.log(`   journal: ${OUT_DIR}`)
}

main().catch(err => {
  console.error('smoke-rotate failed:', err)
  process.exitCode = 1
})
