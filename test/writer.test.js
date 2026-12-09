'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const zlib = require('node:zlib')
const { JournalWriter } = require('../src/writer')
const { tmpDir } = require('./helpers')

function makeWriter (outDir, overrides = {}) {
  const drops = []
  const errors = []
  const writer = new JournalWriter({
    outDir,
    filePrefix: 'test',
    sessionId: '01TEST0000000000000000000',
    rotation: { gzip: false, ...(overrides.rotation || {}) },
    flush: { intervalMs: 20, fsyncIntervalMs: 10, ...(overrides.flush || {}) },
    maxQueueBytes: overrides.maxQueueBytes ?? 32 * 1024 * 1024,
    headerFactory: segment => ({
      type: 'header',
      v: 1,
      sid: '01TEST0000000000000000000',
      segment,
      createdAt: new Date().toISOString()
    }),
    footerFactory: info => ({
      type: 'footer',
      v: 1,
      sid: '01TEST0000000000000000000',
      segment: info.segment,
      reason: info.reason,
      records: info.records,
      segmentBytes: info.bytes
    }),
    onDrop: drop => drops.push(drop),
    onError: err => errors.push(err),
    silent: true
  })
  return { writer, drops, errors }
}

function line (seq, payload = 'x') {
  return JSON.stringify({ type: 'packet', seq, payload }) + '\n'
}

function parseFile (file) {
  return fs.readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(text => JSON.parse(text))
}

test('writer appends header, queued records, and a footer', async () => {
  const dir = tmpDir('packet-journal-writer-')
  const { writer, errors } = makeWriter(dir)
  assert.equal(writer.enqueue(line(0)), true)
  assert.equal(writer.enqueue(line(1)), true)
  assert.equal(writer.enqueue(line(2)), true)
  assert.equal(writer.queue.length, 3)
  await writer.flushNow()

  const openFile = writer.currentFile
  assert.ok(openFile && fs.existsSync(openFile))
  assert.equal(writer.queuedBytes, 0)

  const stats = await writer.close('done')
  assert.equal(writer.closed, true)
  assert.deepEqual(errors, [])
  assert.equal(stats.closed, true)
  assert.equal(stats.files.length, 1)

  const records = parseFile(stats.files[0])
  assert.equal(records[0].type, 'header')
  assert.deepEqual(records.slice(1, 4).map(record => record.seq), [0, 1, 2])
  assert.equal(records.at(-1).type, 'footer')
  assert.equal(records.at(-1).reason, 'done')
  assert.equal(records.at(-1).records, 3)
})

test('writer rotates by record count and stamps every segment', async () => {
  const dir = tmpDir('packet-journal-writer-rotate-')
  const { writer, errors } = makeWriter(dir, { rotation: { maxRecords: 2 } })

  for (let i = 0; i < 5; i++) assert.equal(writer.enqueue(line(i)), true)
  const stats = await writer.close('rotate-test')
  assert.deepEqual(errors, [])
  assert.equal(stats.files.length, 3)
  assert.deepEqual(stats.segments.map(segment => segment.index), [0, 1, 2])
  assert.deepEqual(stats.segments.map(segment => segment.records), [2, 2, 1])

  const parsed = stats.files.map(parseFile)
  for (let i = 0; i < parsed.length; i++) {
    const records = parsed[i]
    assert.equal(records[0].type, 'header')
    assert.equal(records[0].segment, i)
    assert.equal(records.at(-1).type, 'footer')
    assert.equal(records.at(-1).segment, i)
    assert.equal(records.at(-1).reason, i === parsed.length - 1 ? 'rotate-test' : 'rotate')
    assert.equal(records.filter(record => record.type === 'packet').length, [2, 2, 1][i])
  }

  const seqs = parsed.flatMap(records => records.filter(record => record.type === 'packet').map(record => record.seq))
  assert.deepEqual(seqs, [0, 1, 2, 3, 4])
})

test('writer gzips closed segments and reports final paths', async () => {
  const dir = tmpDir('packet-journal-writer-gzip-')
  const { writer, errors } = makeWriter(dir, { rotation: { maxRecords: 2, gzip: true, gzipLevel: 1 } })

  for (let i = 0; i < 5; i++) assert.equal(writer.enqueue(line(i)), true)
  const stats = await writer.close('gzip-test')
  assert.deepEqual(errors, [])
  assert.equal(stats.files.length, 3)
  assert.ok(stats.files.every(file => file.endsWith('.ndjson.gz')))
  assert.ok(stats.files.every(file => fs.existsSync(file)))
  assert.ok(stats.files.every(file => !fs.existsSync(file.replace(/\.gz$/, ''))))

  const first = stats.files[0]
  const header = fs.readFileSync(first).subarray(0, 2)
  assert.deepEqual([...header], [0x1f, 0x8b])

  const records = zlib.gunzipSync(fs.readFileSync(first)).toString('utf8')
    .split('\n')
    .filter(Boolean)
    .map(text => JSON.parse(text))
  assert.equal(records[0].type, 'header')
  assert.equal(records.at(-1).type, 'footer')
  assert.equal(records.filter(record => record.type === 'packet').length, 2)
})

test('writer drops records over the queue cap and emits a drop notice', async () => {
  const dir = tmpDir('packet-journal-writer-drop-')
  const { writer, drops } = makeWriter(dir, { maxQueueBytes: 100 })

  assert.equal(writer.enqueue(line(0, 'x'.repeat(300))), false)
  assert.equal(writer.dropped, 1)

  assert.equal(writer.enqueue(line(1, 'ok')), true)
  await writer.flushNow()
  await writer.close('drop-test')

  assert.ok(drops.length >= 1)
  assert.equal(drops[0].count, 1)
  assert.equal(drops[0].reason, 'backpressure')
})

test('writer stats expose current and final files', async () => {
  const dir = tmpDir('packet-journal-writer-stats-')
  const { writer } = makeWriter(dir)
  writer.enqueue(line(0))
  await writer.flushNow()

  const live = writer.stats
  assert.equal(live.sessionId, '01TEST0000000000000000000')
  assert.equal(live.outDir, dir)
  assert.equal(live.currentFile, writer.currentFile)
  assert.deepEqual(live.files, [])
  assert.equal(live.closed, false)

  const final = await writer.close('stats-test')
  assert.equal(final.currentFile, null)
  assert.equal(final.files.length, 1)
  assert.ok(path.isAbsolute(final.files[0]))
})
