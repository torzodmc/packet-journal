'use strict'

const assert = require('node:assert')
const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const { spawnSync } = require('node:child_process')
const mc = require('minecraft-protocol')
const mineflayer = require('mineflayer')
const nbt = require('prismarine-nbt')
const packetJournal = require('../src/mineflayer')
const { openJournal } = require('../src/reader')

const VERSION = '1.21.4'
const OUT_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'packet-journal-mf-'))

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function waitFor (emitter, event, timeoutMs = 15000, filter = null) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      emitter.removeListener(event, onEvent)
      reject(new Error(`Timed out waiting for ${event}`))
    }, timeoutMs)
    function onEvent (...args) {
      if (filter && !filter(...args)) return
      clearTimeout(timer)
      emitter.removeListener(event, onEvent)
      resolve(args)
    }
    emitter.on(event, onEvent)
  })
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

function emptySlot () {
  return { itemCount: 0 }
}

async function main () {
  const mcData = require('minecraft-data')(VERSION)
  const server = mc.createServer({
    version: VERSION,
    'online-mode': false,
    port: 0,
    motd: 'packet-journal mineflayer smoke'
  })
  server.on('error', err => console.error('[server]', err))
  await waitFor(server, 'listening')
  const port = server.socketServer.address().port

  let bot = null
  let serverClick = null
  let serverChat = null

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
      connection.write('update_health', {
        health: 20,
        food: 20,
        foodSaturation: 5
      })
      connection.write('system_chat', {
        content: nbt.comp({ text: nbt.string('welcome to the smoke test') }),
        isActionBar: false
      })
      connection.write('open_window', {
        windowId: 1,
        inventoryType: 0,
        windowTitle: nbt.comp({ text: nbt.string('Smoke Chest') })
      })
      const items = []
      for (let i = 0; i < 9; i++) {
        items.push(i < 3 ? item(i + 1) : emptySlot())
      }
      connection.write('window_items', {
        windowId: 1,
        stateId: 42,
        items,
        carriedItem: emptySlot()
      })

      connection.on('window_click', data => {
        serverClick = data
      })
      connection.on('chat_message', data => {
        serverChat = data
      })
      connection.on('chat_command', data => {
        serverChat = data
      })
    })

    bot = mineflayer.createBot({
      host: '127.0.0.1',
      port,
      username: 'JournalBot',
      version: VERSION,
      auth: 'offline',
      brand: 'smoke-bot'
    })
    const injectAllowed = waitFor(bot, 'inject_allowed')
    const spawned = waitFor(bot, 'spawn')
    const windowOpened = waitFor(bot, 'windowOpen')
    bot.loadPlugin(packetJournal({
      outDir: OUT_DIR,
      filePrefix: 'bot',
      server: { host: '127.0.0.1', port },
      rotation: { maxRecords: 100, gzip: false },
      flush: { intervalMs: 25, fsyncIntervalMs: 100 }
    }))
    bot.on('error', err => console.error('[bot error]', err))

    await injectAllowed
    await spawned
    assert.ok(bot.journal, 'bot.journal should be installed by the plugin')
    assert.strictEqual(bot.journal.metadata.protocolVersion, 769)
    assert.strictEqual(bot.journal.metadata.username, 'JournalBot')

    const [window] = await windowOpened
    assert.strictEqual(window.id, 1)
    bot.journal.mark('window-open', { id: window.id, slots: window.slots.length })
    assert.strictEqual(bot.journal.lastMarker().label, 'window-open')

    await bot.clickWindow(1, 0, 0).catch(err => {
      // A minimal fake server has no real container transaction; recording the
      // attempt is still what this smoke test is about.
      console.error('[clickWindow]', err.message)
    })
    bot.chat('super secret bot chat')

    await sleep(200)
    assert.ok(serverClick, 'server should receive window_click')
    assert.strictEqual(serverClick.windowId, 1)
    assert.strictEqual(serverClick.stateId, 42)
    assert.strictEqual(serverClick.slot, 1)
    assert.ok(serverChat, 'server should receive chat_message')
    assert.strictEqual(serverChat.message, 'super secret bot chat')

    await bot.journal.flushNow()
    await bot.journal.close('mineflayer-smoke-done')
    assert.strictEqual(bot.journal, null)

    const journal = await openJournal(OUT_DIR)
    assert.strictEqual(journal.header.client.username, 'JournalBot')
    assert.strictEqual(journal.header.client.protocolVersion, 769)
    assert.strictEqual(journal.header.client.clientBrand, 'smoke-bot')

    const validation = await journal.validate()
    assert.deepStrictEqual(validation.issues, [])
    assert.strictEqual(validation.ok, true)

    const names = new Set()
    for await (const record of journal.query({})) names.add(record.name)
    assert.ok(names.has('login_start'), 'login_start should be captured')
    assert.ok(names.has('custom_payload'), 'client brand custom_payload should be captured')
    assert.ok(names.has('window_click'), 'window_click should be captured')
    assert.ok(names.has('chat_message'), 'chat_message should be captured')
    assert.ok(names.has('window_items'), 'inbound window_items should be captured')

    for await (const record of journal.query({ name: 'chat_message' })) {
      assert.strictEqual(record.payload.message, '[redacted]')
      assert.ok(record.redacted.includes('payload.message'))
    }

    const click = await journal.query({ name: 'window_click' }).next()
    assert.strictEqual(click.value.payload.stateId, 42)

    const markers = []
    for await (const record of journal.markers()) markers.push(record)
    assert.strictEqual(markers.length, 1)
    assert.deepStrictEqual(markers[0].data, { id: 1, slots: 45 })

    const stats = await journal.stats()
    assert.ok(stats.packets > 0)
    assert.ok(stats.outbound > 0)
    assert.ok(stats.inbound > 0)

    const cli = path.join(__dirname, '..', 'bin', 'packet-journal.js')
    const run = spawnSync(process.execPath, [cli, 'stats', OUT_DIR], { encoding: 'utf8' })
    assert.strictEqual(run.status, 0, run.stderr)
    assert.match(run.stdout, /Session/)

    console.log(`ok smoke-mineflayer: ${stats.packets} packets captured, ${stats.outbound} out / ${stats.inbound} in`)
    console.log(`   journal: ${OUT_DIR}`)
  } finally {
    if (bot) {
      try {
        if (bot.journal) await bot.journal.close('smoke-finally')
      } catch {}
      try { bot.end('smoke done') } catch {}
    }
    server.close()
    await sleep(50)
  }
}

main().catch(err => {
  console.error('smoke-mineflayer failed:', err)
  process.exitCode = 1
})
