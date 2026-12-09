'use strict'

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const mc = require('minecraft-protocol')

function tmpDir (prefix = 'packet-journal-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix))
}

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

async function startServer ({ version = '1.21.4', onJoin } = {}) {
  const server = mc.createServer({
    version,
    'online-mode': false,
    port: 0,
    motd: 'packet-journal test'
  })
  server.on('error', () => {})
  await waitFor(server, 'listening')
  const port = server.socketServer.address().port
  if (onJoin) server.on('playerJoin', onJoin)
  return {
    server,
    port,
    close: async () => {
      server.close()
      await sleep(50)
    }
  }
}

function loginPacket (mcData, connection, overrides = {}) {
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
    isFlat: true,
    ...overrides
  })
  connection.write('position', {
    x: 0,
    y: 64,
    z: 0,
    yaw: 0,
    pitch: 0,
    flags: 0
  })
}

module.exports = {
  tmpDir,
  sleep,
  waitFor,
  item,
  emptySlot,
  startServer,
  loginPacket
}
