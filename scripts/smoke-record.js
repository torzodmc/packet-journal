'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const { Recorder, revive } = require('../src')
const { openJournal } = require('../src/reader')

const VERSION = '1.21.4'
const PROTOCOL = 769
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'packet-journal-smoke-'))

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function waitFor (emitter, event, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, onEvent)
      reject(new Error(`Timed out waiting for ${event}`))
    }, timeoutMs)
    function onEvent (...args) {
      clearTimeout(timer)
      resolve(args)
    }
    emitter.once(event, onEvent)
  })
}

function emptySlot () {
  return { itemCount: 0 }
}

function item (itemId, itemCount = 1) {
  return {
    itemCount,
    itemId,
    addedComponentCount: 0,
    removedComponentCount: 0,
    components: [],
    removeComponents: []
  }
}

async function main () {
  const mcData = require('minecraft-data')(VERSION)
  const server = mc.createServer({
    version: VERSION,
    'online-mode': false,
    port: 0,
    motd: 'packet-journal smoke'
  })
  server.on('error', err => console.error('[server]', err))
  await waitFor(server, 'listening')
  const port = server.socketServer.address().port

  let serverClick = null
  let client = null
  let recorder = null

  try {
    server.on('playerJoin', (connection) => {
      connection.write('login', {
        ...mcData.loginPacket,
        enforceSecureChat: false,
        entityId: connection.id,
        isHardcore: false,
        gameMode: 0,
        previousGameMode: 1,
        hashedSeed: [0, 0],
        maxPlayers: 20,
        viewDistance: 4,
        reducedDebugInfo: false,
        enableRespawnScreen: true,
        isDebug: false,
        isFlat: true
      })
      connection.write('position', {
        x: 0,
        y: 64,
        z: 0,
        yaw: 0,
        pitch: 0,
        flags: 0
      })
      connection.write('system_chat', {
        content: nbt.comp({ text: nbt.string('secret server chat') }),
        isActionBar: false
      })
      connection.write('open_window', {
        windowId: 1,
        inventoryType: 0,
        windowTitle: nbt.comp({ text: nbt.string('Smoke Chest') })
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

      connection.on('window_click', (data) => {
        serverClick = data
      })
    })

    client = mc.createClient({
      host: '127.0.0.1',
      port,
      username: 'JournalSmoke',
      version: VERSION,
      auth: 'offline'
    })
    client.on('error', err => console.error('[client]', err))
    client.once('login', () => {
      // A real Mineflayer client sends this brand packet after it reaches
      // the play state; emulate it here.
      client.write('custom_payload', {
        channel: 'minecraft:brand',
        data: Buffer.concat([Buffer.from([7]), Buffer.from('vanilla')])
      })
    })

    recorder = new Recorder({
      outDir: OUT_DIR,
      filePrefix: 'smoke',
      server: { host: '127.0.0.1', port },
      protocolVersion: PROTOCOL,
      minecraftVersion: VERSION,
      username: 'JournalSmoke',
      clientBrand: 'vanilla',
      rotation: { maxRecords: 20, gzip: false },
      flush: { intervalMs: 25, fsyncIntervalMs: 100 },
      ringSize: 500
    })
    recorder.attach(client)
    assert.strictEqual(recorder.metadata.protocolVersion, PROTOCOL)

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

    await sleep(150)
    assert.ok(serverClick, 'server should receive window_click')
    assert.strictEqual(serverClick.stateId, 42)
    assert.strictEqual(serverClick.slot, 1)

    await recorder.flushNow()
    const statsBeforeClose = recorder.stats()
    assert.ok(statsBeforeClose.counters.captured > 0)
    assert.ok(statsBeforeClose.counters.out > 0)
    assert.ok(statsBeforeClose.counters.in > 0)
    assert.ok(statsBeforeClose.counters.redacted >= 1)

    recorder.detach()
    await recorder.close('smoke-done')

    const files = fs.readdirSync(OUT_DIR)
    assert.ok(files.length >= 1, 'journal files should exist')
    assert.ok(files.every(file => file.endsWith('.ndjson')), 'gzip is disabled for this run')

    const journal = await openJournal(OUT_DIR)
    assert.strictEqual(journal.sid, recorder.sessionId)
    const header = journal.header
    assert.strictEqual(header.client.protocolVersion, PROTOCOL)
    assert.strictEqual(header.client.minecraftVersion, VERSION)
    assert.strictEqual(header.client.username, 'JournalSmoke')

    const validation = await journal.validate()
    assert.deepStrictEqual(validation.issues, [])
    assert.strictEqual(validation.ok, true)

    const stats = await journal.stats()
    assert.ok(stats.packets > 0)
    assert.ok(stats.inbound > 0)
    assert.ok(stats.outbound > 0)
    assert.ok(stats.markers >= 1)
    assert.ok(stats.redacted >= 1)
    assert.ok(stats.seq.min >= 0)
    assert.ok(stats.seq.max >= stats.seq.min)

    const inbound = []
    for await (const record of journal.query({ direction: 'in' })) inbound.push(record)
    const windowItems = inbound.find(record => record.name === 'window_items')
    assert.ok(windowItems, 'window_items should be recorded')
    assert.strictEqual(windowItems.state, 'play')
    assert.strictEqual(windowItems.payload.stateId, 42)
    assert.deepStrictEqual(windowItems.payload.items[0], item(1))
    assert.deepStrictEqual(windowItems.payload.items[2], emptySlot())

    const outbound = []
    for await (const record of journal.query({ direction: 'out' })) outbound.push(record)
    const click = outbound.find(record => record.name === 'window_click')
    assert.ok(click, 'window_click should be recorded')
    assert.strictEqual(click.payload.stateId, 42)
    assert.strictEqual(click.payload.slot, 1)
    const loginStart = outbound.find(record => record.name === 'login_start')
    assert.ok(loginStart, 'login_start should be recorded')
    const brand = outbound.find(record => record.name === 'custom_payload')
    assert.ok(brand, 'brand custom_payload should be recorded')

    const chat = inbound.find(record => record.name === 'system_chat')
    assert.ok(chat, 'system_chat should be recorded')
    assert.strictEqual(chat.payload.content, '[redacted]')
    assert.ok(chat.redacted.includes('payload.content'))

    const markers = []
    for await (const record of journal.markers()) markers.push(record)
    assert.strictEqual(markers.length, 1)
    assert.strictEqual(markers[0].label, 'after-window-items')
    assert.deepStrictEqual(markers[0].data, { stateId: 42 })

    // Replay acceptance: every untampered packet must serialize and deserialize
    // back to exactly the payload that was stored in the journal.
    let replayed = 0
    for await (const record of journal.query({ includeControl: false })) {
      if (record.type !== 'packet') continue
      if (record.truncated || record.redacted) continue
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
      assert.strictEqual(parsed.data.name, record.name)
      // Optional fields may appear as explicit null in the packet decoded by
      // nmp but be omitted after a round-trip. Byte equality is the meaningful
      // replay guarantee.
      const reencoded = serializer.createPacketBuffer({
        name: parsed.data.name,
        params: parsed.data.params
      })
      assert.deepStrictEqual(reencoded, buffer, `replay mismatch for ${record.name}`)
      replayed++
    }
    assert.ok(replayed >= 10, `expected several replayable packets, got ${replayed}`)

    const cli = path.join(__dirname, '..', 'bin', 'packet-journal.js')
    const sessionsRun = spawnSync(process.execPath, [cli, 'sessions', OUT_DIR, '--json'], { encoding: 'utf8' })
    assert.strictEqual(sessionsRun.status, 0, sessionsRun.stderr)
    const sessions = JSON.parse(sessionsRun.stdout)
    assert.strictEqual(sessions.length, 1)
    assert.strictEqual(sessions[0].sessionId, recorder.sessionId)

    const validateRun = spawnSync(process.execPath, [cli, 'validate', OUT_DIR], { encoding: 'utf8' })
    assert.strictEqual(validateRun.status, 0, validateRun.stderr)
    assert.match(validateRun.stdout, /ok/)

    const queryRun = spawnSync(process.execPath, [cli, 'query', OUT_DIR, '--name', 'set_slot', '--dir', 'in'], { encoding: 'utf8' })
    assert.strictEqual(queryRun.status, 0, queryRun.stderr)
    const queried = queryRun.stdout.trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
    assert.ok(queried.length >= 1)
    assert.strictEqual(queried[0].name, 'set_slot')

    const statsRun = spawnSync(process.execPath, [cli, 'stats', OUT_DIR, '--json'], { encoding: 'utf8' })
    assert.strictEqual(statsRun.status, 0, statsRun.stderr)
    const cliStats = JSON.parse(statsRun.stdout)
    assert.strictEqual(cliStats.sessionId, recorder.sessionId)
    assert.ok(cliStats.packets > 0)

    console.log(`ok smoke-record: ${replayed} packets replayed, ${stats.packets} captured, ${files.length} segment(s)`)
    console.log(`   journal: ${OUT_DIR}`)
  } finally {
    if (recorder) {
      await recorder.close('smoke-finally').catch(() => {})
    }
    if (client && !client.ended) client.end('smoke done')
    server.close()
    await sleep(50)
  }
}

main().catch(err => {
  console.error('smoke-record failed:', err)
  process.exitCode = 1
})
