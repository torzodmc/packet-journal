'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { EventEmitter } = require('node:events')
const fs = require('node:fs')
const path = require('node:path')
const {
  Recorder,
  DEFAULTS,
  normalizeOptions,
  createRecorder,
  attach
} = require('../src')
const {
  PacketJournalError,
  ConfigError,
  AlreadyAttachedError,
  ProtocolUnknownError
} = require('../src/errors')
const { openJournal } = require('../src/reader')
const { tmpDir, waitFor } = require('./helpers')

class FakeClient extends EventEmitter {
  constructor (options = {}) {
    super()
    this.state = options.state ?? 'play'
    this.version = 'version' in options ? options.version : '1.21.4'
    this.username = options.username ?? 'FakeUser'
    this.serializer = { writable: true }
    this.framer = { writable: true }
    this.compressor = null
    this.socket = options.socket ?? null
    this.options = options.clientOptions ?? {}
    this.writes = []
    this.rawWrites = []
    this.write = (name, params) => {
      this.writes.push({ name, params })
      return true
    }
    this.writeRaw = buffer => {
      this.rawWrites.push(buffer)
      return true
    }
  }
}

async function withRecorder (options, fn) {
  const dir = options.outDir || tmpDir('packet-journal-recorder-')
  const recorder = new Recorder({
    outDir: dir,
    filePrefix: 'test',
    flush: { intervalMs: 20, fsyncIntervalMs: 10 },
    rotation: { gzip: false },
    ...options
  })
  const client = options.client || new FakeClient()
  try {
    recorder.attach(client)
    await fn({ recorder, client, dir })
  } finally {
    await recorder.close('test-done').catch(() => {})
  }
  return { recorder, client, dir }
}

test('normalizeOptions validates configuration', () => {
  assert.equal(normalizeOptions({}).outDir, DEFAULTS.outDir)
  assert.equal(normalizeOptions({ ringSize: 0 }).ringSize, 0)
  assert.equal(normalizeOptions({ truncatePreviewBytes: 1000, maxPayloadBytes: 100 }).truncatePreviewBytes, 100)

  assert.throws(() => normalizeOptions({ outDir: '' }), ConfigError)
  assert.throws(() => normalizeOptions({ filePrefix: '' }), ConfigError)
  assert.throws(() => normalizeOptions({ maxPayloadBytes: 0 }), ConfigError)
  assert.throws(() => normalizeOptions({ maxPayloadBytes: -1 }), ConfigError)
  assert.throws(() => normalizeOptions({ ringSize: -1 }), ConfigError)
  assert.throws(() => normalizeOptions({ maxQueueBytes: 0 }), ConfigError)
  assert.throws(() => normalizeOptions({ flush: { intervalMs: 0 } }), ConfigError)
  assert.throws(() => normalizeOptions({ flush: { fsyncIntervalMs: -1 } }), ConfigError)
  assert.throws(() => normalizeOptions({ rotation: { maxFileBytes: -1 } }), ConfigError)
  assert.throws(() => normalizeOptions({ rotation: { maxRecords: -1 } }), ConfigError)
  assert.throws(() => normalizeOptions({ rotation: { maxDurationMs: -1 } }), ConfigError)
  assert.throws(() => normalizeOptions({ rotation: { gzipLevel: 10 } }), ConfigError)
})

test('createRecorder and attach helpers create usable recorders', async () => {
  const dir = tmpDir('packet-journal-factory-')
  const recorder = createRecorder({ outDir: dir, rotation: { gzip: false } })
  assert.ok(recorder instanceof Recorder)
  assert.equal(recorder.attached, false)
  assert.equal(recorder.closed, false)

  const client = new FakeClient()
  const attached = attach(client, {
    outDir: dir,
    filePrefix: 'factory',
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  assert.equal(attached.attached, true)
  assert.equal(client.write.__packetJournalPatched, true)
  await attached.close('factory-done')
  await recorder.close('unattached-done')

  const journal = await openJournal(dir, { sessionId: attached.sessionId })
  assert.equal(journal.header.client.username, 'FakeUser')
})

test('attach requires a client, a protocol, and only attaches once', async () => {
  const dir = tmpDir('packet-journal-attach-')
  const recorder = new Recorder({ outDir: dir, rotation: { gzip: false } })
  assert.throws(() => recorder.attach(null), TypeError)
  assert.throws(() => recorder.attach({}), TypeError)

  const unknown = new FakeClient({ version: null })
  assert.throws(() => recorder.attach(unknown), ProtocolUnknownError)
  await recorder.close('never-attached')

  const allowDir = tmpDir('packet-journal-attach-unknown-')
  const permissive = new Recorder({
    outDir: allowDir,
    allowUnknownProtocol: true,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  permissive.attach(new FakeClient({ version: null }))
  assert.equal(permissive.metadata.protocolVersion, null)
  assert.throws(() => permissive.attach(new FakeClient()), AlreadyAttachedError)
  await permissive.close('unknown-done')

  const closed = new Recorder({ outDir: dir, rotation: { gzip: false } })
  await closed.close('closed')
  assert.throws(() => closed.attach(new FakeClient()), PacketJournalError)
})

test('metadata is resolved from options, client version, and socket', async () => {
  const dir = tmpDir('packet-journal-metadata-')
  const client = new FakeClient({
    state: 'login',
    username: 'SocketUser',
    socket: { remoteAddress: '127.0.0.1', remotePort: 25565 },
    clientOptions: { username: 'OptionUser', brand: 'fabric', host: 'example.com', port: 12345 }
  })
  const recorder = new Recorder({
    outDir: dir,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)
  const journal = await recorder.close('metadata-done')

  assert.equal(recorder.metadata.protocolVersion, 769)
  assert.equal(recorder.metadata.minecraftVersion, '1.21.4')
  assert.equal(recorder.metadata.username, 'OptionUser')
  assert.equal(recorder.metadata.clientBrand, 'fabric')
  assert.deepEqual(recorder.metadata.server, { host: 'example.com', port: 12345 })
  assert.equal(recorder.attachPoint, 'mid-session')
  assert.equal(journal.files.length, 1)

  const opened = await openJournal(dir)
  assert.equal(opened.header.client.protocolVersion, 769)
  assert.equal(opened.header.client.minecraftVersion, '1.21.4')
  assert.equal(opened.header.client.username, 'OptionUser')
  assert.equal(opened.header.client.clientBrand, 'fabric')
  assert.equal(opened.header.client.attachPoint, 'mid-session')
})

test('explicit metadata overrides client metadata', async () => {
  const dir = tmpDir('packet-journal-metadata-override-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    protocolVersion: 775,
    minecraftVersion: '26.1',
    username: 'Explicit',
    clientBrand: 'custom',
    server: { host: 'explicit.example', port: 25565 },
    rotation: { gzip: false }
  })
  recorder.attach(client)
  await recorder.close('override-done')
  assert.equal(recorder.metadata.protocolVersion, 775)
  assert.equal(recorder.metadata.minecraftVersion, '26.1')
  assert.equal(recorder.metadata.username, 'Explicit')
  assert.equal(recorder.metadata.clientBrand, 'custom')
  assert.deepEqual(recorder.metadata.server, { host: 'explicit.example', port: 25565 })
})

test('captures inbound and outbound packets, filters, markers, and the ring', async () => {
  const dir = tmpDir('packet-journal-capture-')
  const client = new FakeClient({ state: 'play' })
  const recorder = new Recorder({
    outDir: dir,
    filter: { names: ['keep', 'open_window', 'window_click'] },
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)

  client.emit('packet', { windowId: 1 }, { name: 'open_window', state: 'play', id: 50 })
  client.emit('packet', { ignored: true }, { name: 'other', state: 'play', id: 1 })
  client.write('window_click', { windowId: 1, slot: 2 })
  client.write('ignored_out', { x: 1 })

  assert.equal(recorder.counters.seen, 4)
  assert.equal(recorder.counters.filtered, 2)
  assert.equal(recorder.counters.captured, 2)
  assert.equal(recorder.counters.in, 1)
  assert.equal(recorder.counters.out, 1)

  const seq = recorder.mark('checkpoint', { step: 1 })
  assert.equal(seq, 2)
  assert.equal(recorder.counters.markers, 1)

  assert.deepEqual(recorder.recent().map(record => record.name || record.label), ['open_window', 'window_click', 'checkpoint'])
  assert.equal(recorder.recent({ direction: 'out' })[0].name, 'window_click')
  assert.equal(recorder.recent({ name: 'open_window' }).length, 1)
  assert.equal(recorder.recent({ nameRegex: '^window_' }).length, 1)
  assert.equal(recorder.find(record => record.type === 'marker').label, 'checkpoint')
  assert.equal(recorder.lastMarker().label, 'checkpoint')

  await recorder.close('capture-done')
  const opened = await openJournal(dir)
  const records = []
  for await (const record of opened.query({ markers: true })) records.push(record)
  assert.deepEqual(records.map(record => record.name || record.label), ['open_window', 'window_click', 'checkpoint'])
  assert.deepEqual(records.map(record => record.seq), [0, 1, 2])
})

test('redacts chat, truncates oversized payloads, and marks both unreplayable', async () => {
  const dir = tmpDir('packet-journal-redact-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    maxPayloadBytes: 80,
    truncatePreviewBytes: 20,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)

  client.emit('packet', { content: 'secret chat', isActionBar: false }, { name: 'system_chat', state: 'play', id: 1 })
  client.emit('packet', { text: 'x'.repeat(500) }, { name: 'big_packet', state: 'play', id: 2 })
  client.writeRaw(Buffer.from([1, 2, 3, 4]))

  const [chat, big, raw] = recorder.recent()
  assert.equal(chat.payload.content, '[redacted]')
  assert.deepEqual(chat.redacted, ['payload.content'])
  assert.equal(chat.replayable, false)

  assert.equal(big.truncated, true)
  assert.equal(big.replayable, false)
  assert.ok(big.truncationReasons.includes('payload'))
  assert.equal(big.payload.$truncated, true)

  assert.equal(raw.type, 'raw')
  assert.equal(raw.dir, 'out')
  assert.equal(raw.replayable, false)
  assert.equal(recorder.counters.redacted, 1)
  assert.equal(recorder.counters.truncated, 1)

  await recorder.close('redact-done')
})

test('bundle delimiters group inbound and outbound packets', async () => {
  const dir = tmpDir('packet-journal-bundles-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)

  client.emit('packet', {}, { name: 'bundle_delimiter', state: 'play', id: 0 })
  client.emit('packet', { value: 1 }, { name: 'inside_in', state: 'play', id: 1 })
  client.emit('packet', {}, { name: 'bundle_delimiter', state: 'play', id: 0 })

  client.write('bundle_delimiter', {})
  client.write('inside_out', { value: 2 })
  client.write('bundle_delimiter', {})

  const records = recorder.recent()
  assert.equal(records.length, 6)
  assert.equal(records[0].bundleBoundary, 'start')
  assert.equal(records[1].bundle, records[0].bundle)
  assert.equal(records[2].bundleBoundary, 'end')
  assert.equal(records[3].bundleBoundary, 'start')
  assert.notEqual(records[3].bundle, records[0].bundle)
  assert.equal(records[4].bundle, records[3].bundle)
  assert.equal(records[5].bundleBoundary, 'end')

  await recorder.close('bundles-done')
})

test('session_info updates metadata and merged headers', async () => {
  const dir = tmpDir('packet-journal-session-info-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)

  const record = recorder.emitSessionInfo({ clientBrand: 'vanilla', username: 'Renamed' })
  assert.equal(record.type, 'session_info')
  assert.deepEqual(record.set, { clientBrand: 'vanilla', username: 'Renamed' })
  assert.equal(recorder.emitSessionInfo({ clientBrand: 'vanilla' }), null)

  await recorder.close('info-done')
  const opened = await openJournal(dir)
  const merged = await opened.getMergedHeader()
  assert.equal(merged.client.clientBrand, 'vanilla')
  assert.equal(merged.client.username, 'Renamed')
})

test('brand custom payloads update the client brand', async () => {
  const dir = tmpDir('packet-journal-brand-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    clientBrand: null,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)

  const brand = Buffer.concat([Buffer.from([6]), Buffer.from('fabric')])
  client.write('custom_payload', { channel: 'minecraft:brand', data: brand })
  assert.equal(recorder.metadata.clientBrand, 'fabric')
  assert.ok(recorder.recent().some(record => record.type === 'session_info'))

  await recorder.close('brand-done')
})

test('mark cannot run before attach and detach restores client methods', async () => {
  const dir = tmpDir('packet-journal-errors-')
  const recorder = new Recorder({ outDir: dir, rotation: { gzip: false } })
  assert.throws(() => recorder.mark('nope'), PacketJournalError)

  const client = new FakeClient()
  const originalWrite = client.write
  const originalRaw = client.writeRaw
  recorder.attach(client)
  assert.notEqual(client.write, originalWrite)
  assert.notEqual(client.writeRaw, originalRaw)
  recorder.detach()
  assert.equal(client.write, originalWrite)
  assert.equal(client.writeRaw, originalRaw)
  assert.equal(recorder.attached, false)

  await recorder.close('errors-done')
  const again = await recorder.close('again')
  assert.equal(again.closed, true)
  assert.throws(() => recorder.mark('closed'), PacketJournalError)
})

test('closeOnClientEnd closes the journal', async () => {
  const dir = tmpDir('packet-journal-end-')
  const client = new FakeClient()
  const recorder = new Recorder({
    outDir: dir,
    rotation: { gzip: false },
    flush: { intervalMs: 20, fsyncIntervalMs: 10 }
  })
  recorder.attach(client)
  assert.equal(recorder.closed, false)
  const closed = waitFor(recorder, 'close', 15000)
  client.emit('end', 'server closed')
  const [reason] = await closed
  assert.equal(reason, 'client_end')
  assert.equal(recorder.closed, true)
  await recorder.close('already-closed')
})
