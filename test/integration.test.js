'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const { Recorder, revive } = require('../src')
const { openJournal } = require('../src/reader')
const { tmpDir, sleep, waitFor, item, emptySlot, startServer, loginPacket } = require('./helpers')

const VERSION = '1.21.4'
const PROTOCOL = 769

function makeCallback () {
  let resolve
  let reject
  const promise = new Promise((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

test('records and replays a real minecraft-protocol session', async () => {
  const dir = tmpDir('packet-journal-integration-')
  const mcData = require('minecraft-data')(VERSION)
  const click = makeCallback()

  const server = await startServer({
    version: VERSION,
    onJoin: connection => {
      loginPacket(mcData, connection)
      connection.write('system_chat', {
        content: nbt.comp({ text: nbt.string('secret integration chat') }),
        isActionBar: false
      })
      connection.write('open_window', {
        windowId: 1,
        inventoryType: 0,
        windowTitle: nbt.comp({ text: nbt.string('Integration Chest') })
      })
      connection.write('window_items', {
        windowId: 1,
        stateId: 42,
        items: [item(1), item(2, 16), emptySlot()],
        carriedItem: emptySlot()
      })
      connection.write('set_slot', {
        windowId: 1,
        stateId: 42,
        slot: 9,
        item: item(3)
      })
      connection.on('window_click', data => click.resolve(data))
    }
  })

  let client = null
  let recorder = null

  try {
    client = mc.createClient({
      host: '127.0.0.1',
      port: server.port,
      username: 'IntegrationUser',
      version: VERSION,
      auth: 'offline'
    })
    client.on('error', () => {})

    recorder = new Recorder({
      outDir: dir,
      filePrefix: 'integration',
      server: { host: '127.0.0.1', port: server.port },
      // protocolVersion is intentionally left out: it must come from the
      // client's version through minecraft-data.
      rotation: { maxRecords: 20, gzip: false },
      flush: { intervalMs: 20, fsyncIntervalMs: 50 },
      ringSize: 200
    })
    recorder.attach(client)
    assert.equal(recorder.metadata.protocolVersion, PROTOCOL)
    assert.equal(recorder.metadata.minecraftVersion, VERSION)

    client.once('login', () => {
      client.write('custom_payload', {
        channel: 'minecraft:brand',
        data: Buffer.concat([Buffer.from([7]), Buffer.from('vanilla')])
      })
    })

    await waitFor(client, 'window_items')
    client.write('window_click', {
      windowId: 1,
      stateId: 42,
      slot: 1,
      mouseButton: 0,
      mode: 0,
      changedSlots: [],
      cursorItem: emptySlot()
    })
    recorder.mark('after-window-items', { stateId: 42 })

    const clickData = await Promise.race([
      click.promise,
      sleep(3000).then(() => {
        throw new Error('server did not receive window_click')
      })
    ])
    assert.equal(clickData.stateId, 42)
    assert.equal(clickData.slot, 1)

    await sleep(100)
    await recorder.close('integration-done')

    const files = require('node:fs').readdirSync(dir)
    assert.ok(files.length >= 1)
    assert.ok(files.every(file => file.endsWith('.ndjson')))

    const journal = await openJournal(dir)
    assert.equal(journal.sid, recorder.sessionId)
    const header = journal.header
    assert.equal(header.client.protocolVersion, PROTOCOL)
    assert.equal(header.client.minecraftVersion, VERSION)
    assert.equal(header.client.username, 'IntegrationUser')
    const merged = await journal.getMergedHeader()
    assert.equal(merged.client.clientBrand, 'vanilla')

    const validation = await journal.validate()
    assert.deepEqual(validation.issues, [])
    assert.equal(validation.ok, true)

    const stats = await journal.stats()
    assert.ok(stats.packets >= 8, `expected at least 8 packets, got ${stats.packets}`)
    assert.ok(stats.inbound > 0)
    assert.ok(stats.outbound > 0)
    assert.equal(stats.markers, 1)
    assert.ok(stats.redacted >= 1)

    const inbound = []
    for await (const record of journal.query({ direction: 'in' })) inbound.push(record)
    const names = new Set(inbound.map(record => record.name))
    assert.ok(names.has('login'))
    assert.ok(names.has('position'))
    assert.ok(names.has('open_window'))
    assert.ok(names.has('window_items'))
    assert.ok(names.has('set_slot'))

    const outbound = []
    for await (const record of journal.query({ direction: 'out' })) outbound.push(record)
    assert.ok(outbound.some(record => record.name === 'login_start'))
    assert.ok(outbound.some(record => record.name === 'window_click'))
    assert.ok(outbound.some(record => record.name === 'custom_payload'))

    const chat = inbound.find(record => record.name === 'system_chat')
    assert.ok(chat)
    assert.equal(chat.payload.content, '[redacted]')
    assert.deepEqual(chat.redacted, ['payload.content'])
    assert.equal(chat.replayable, false)

    const markers = []
    for await (const marker of journal.markers()) markers.push(marker)
    assert.equal(markers.length, 1)
    assert.equal(markers[0].label, 'after-window-items')
    assert.deepEqual(markers[0].data, { stateId: 42 })

    let replayed = 0
    const skipped = []
    for await (const record of journal.query()) {
      if (record.type !== 'packet') continue
      if (record.truncated || record.redacted) {
        skipped.push(record.name)
        continue
      }

      const serializer = mc.createSerializer({
        state: record.state,
        isServer: record.dir === 'in',
        version: VERSION
      })
      const buffer = serializer.createPacketBuffer({
        name: record.name,
        params: revive(record.payload)
      })
      const deserializer = mc.createDeserializer({
        state: record.state,
        isServer: record.dir !== 'in',
        version: VERSION,
        noErrorLogging: true
      })
      const parsed = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`decode timeout for ${record.name}`)), 5000)
        deserializer.once('data', packet => {
          clearTimeout(timer)
          resolve(packet)
        })
        deserializer.once('error', err => {
          clearTimeout(timer)
          reject(err)
        })
        deserializer.write(buffer)
      })
      assert.equal(parsed.data.name, record.name)
      const reencoded = serializer.createPacketBuffer({
        name: parsed.data.name,
        params: parsed.data.params
      })
      assert.deepEqual(reencoded, buffer, `replay mismatch for ${record.name}`)
      replayed++
    }

    assert.ok(replayed >= 6, `expected several replayable packets, got ${replayed}`)
    assert.ok(skipped.includes('system_chat'), 'redacted chat must be skipped by replay')
  } finally {
    if (recorder) await recorder.close('integration-finally').catch(() => {})
    if (client && !client.ended) client.end('integration done')
    await server.close()
  }
})
