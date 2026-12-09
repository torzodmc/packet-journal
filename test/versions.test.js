'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const mc = require('minecraft-protocol')
const nbt = require('prismarine-nbt')
const { Recorder } = require('../src')
const { openJournal } = require('../src/reader')
const { tmpDir, sleep, waitFor, startServer, loginPacket } = require('./helpers')

// Protocol numbers at the time of writing. The test derives the actual
// protocol from minecraft-data, so it keeps working as data is updated.
const VERSIONS = ['1.20.1', '1.20.6', '1.21.4', '1.21.11', '26.1']

test('records login and play packets across the supported version range', { timeout: 120000 }, async () => {
  for (const version of VERSIONS) {
    const mcData = require('minecraft-data')(version)
    const protocol = mcData.version.version
    const dir = tmpDir(`packet-journal-version-${version.replace(/\W/g, '_')}-`)

    const chatType = mcData.protocol.play.toClient.types.packet_system_chat
    const contentIsString = chatType[1].find(field => field.name === 'content').type === 'string'
    const server = await startServer({
      version,
      onJoin: connection => {
        loginPacket(mcData, connection)
        connection.write('system_chat', {
          content: contentIsString
            ? JSON.stringify({ text: `hello ${version}` })
            : nbt.comp({ text: nbt.string(`hello ${version}`) }),
          isActionBar: false
        })
      }
    })

    let client = null
    let recorder = null
    try {
      client = mc.createClient({
        host: '127.0.0.1',
        port: server.port,
        username: 'VersionTest',
        version,
        auth: 'offline'
      })
      client.on('error', () => {})

      recorder = new Recorder({
        outDir: dir,
        filePrefix: 'versions',
        rotation: { maxRecords: 100, gzip: false },
        flush: { intervalMs: 20, fsyncIntervalMs: 50 }
      })
      recorder.attach(client)
      assert.equal(recorder.metadata.protocolVersion, protocol, version)

      await waitFor(client, 'login')
      await sleep(150)
      await recorder.close(`version-${version}`)

      const journal = await openJournal(dir)
      assert.equal(journal.header.client.protocolVersion, protocol, version)
      assert.equal(journal.header.client.minecraftVersion, version)

      const validation = await journal.validate()
      assert.deepEqual(validation.issues, [], version)

      const outbound = []
      for await (const record of journal.query({ direction: 'out' })) outbound.push(record)
      assert.ok(outbound.some(record => record.name === 'login_start'), `${version} login_start`)

      const inbound = []
      for await (const record of journal.query({ direction: 'in' })) inbound.push(record)
      assert.ok(inbound.some(record => record.name === 'login'), `${version} login`)
      const chat = inbound.find(record => record.name === 'system_chat')
      assert.ok(chat, `${version} system_chat`)
      assert.equal(chat.payload.content, '[redacted]')
    } finally {
      if (recorder) await recorder.close('versions-finally').catch(() => {})
      if (client && !client.ended) client.end('versions done')
      await server.close()
    }
  }
})
