'use strict'

// Manual online smoke test. This is the only recorder script that talks to a
// real server. Configure it with environment variables; no credentials are
// ever written to the journal or printed by this script.
//
//   MC_HOST=play.example.net MC_PORT=25565 MC_VERSION=1.21.4 \
//   MC_USERNAME=JournalOnline MC_AUTH=offline MC_SECONDS=10 \
//   npm run smoke:online
//
// MC_AUTH=microsoft uses minecraft-protocol's device-code flow. The code is
// printed by nmp; the token cache lives in nmp's own profile directory.

const fs = require('node:fs')
const os = require('node:os')
const path = require('node:path')
const mc = require('minecraft-protocol')
const { Recorder } = require('../src')
const { openJournal } = require('../src/reader')

const HOST = process.env.MC_HOST
const PORT = Number(process.env.MC_PORT || 25565)
const VERSION = process.env.MC_VERSION || mc.supportedVersions[mc.supportedVersions.length - 1]
const USERNAME = process.env.MC_USERNAME || 'JournalOnline'
const AUTH = process.env.MC_AUTH || 'offline'
const SECONDS = Number(process.env.MC_SECONDS || 10)
const REDACTION = process.env.MC_REDACTION || 'default'
const OUT_DIR = process.env.MC_OUT || fs.mkdtempSync(path.join(os.tmpdir(), 'packet-journal-online-'))

function sleep (ms) {
  return new Promise(resolve => setTimeout(resolve, ms))
}

function fail (message) {
  console.error(`smoke-online: ${message}`)
  process.exitCode = 1
}

async function main () {
  if (!HOST) {
    fail('MC_HOST is required (for example MC_HOST=play.example.net)')
    return
  }
  if (!mc.supportedVersions.includes(VERSION)) {
    fail(`MC_VERSION ${VERSION} is not supported by minecraft-protocol ${require('minecraft-protocol/package.json').version}`)
    return
  }
  if (!(SECONDS > 0)) {
    fail('MC_SECONDS must be a positive number of seconds')
    return
  }

  const client = mc.createClient({
    host: HOST,
    port: PORT,
    username: USERNAME,
    version: VERSION,
    auth: AUTH
  })

  let closedByServer = false
  const clientError = new Promise((resolve, reject) => {
    client.once('error', reject)
    client.once('end', () => {
      closedByServer = true
      resolve()
    })
  })
  client.on('error', () => {}) // keep late errors from crashing the process

  const recorder = new Recorder({
    outDir: OUT_DIR,
    filePrefix: 'online',
    server: { host: HOST, port: PORT },
    minecraftVersion: VERSION,
    redaction: REDACTION,
    ringSize: 500
  })
  recorder.attach(client)

  try {
    await Promise.race([
      new Promise(resolve => client.once('login', resolve)),
      sleep(15000).then(() => {
        throw new Error('timed out waiting for login')
      }),
      clientError
    ])

    if (!closedByServer) {
      recorder.mark('online-smoke', { host: HOST, port: PORT, version: VERSION })
      await sleep(SECONDS * 1000)
    }

    if (!recorder.closed) await recorder.close('online-smoke-done')
  } finally {
    if (!client.ended) client.end('smoke-online done')
  }

  const journal = await openJournal(OUT_DIR)
  const validation = await journal.validate()
  if (!validation.ok) {
    for (const issue of validation.issues) console.error('  !', issue)
    fail(`validation reported ${validation.issues.length} issue(s)`)
    return
  }

  const stats = await journal.stats()
  if (stats.packets === 0) {
    fail('connected but captured no packets')
    return
  }

  console.log(`ok smoke-online: ${stats.packets} packets captured, ${stats.inbound} in / ${stats.outbound} out, ${stats.markers} marker(s)`)
  console.log(`   version: ${journal.header.client.minecraftVersion} (protocol ${journal.header.client.protocolVersion})`)
  console.log(`   journal: ${OUT_DIR}`)
  if (closedByServer) console.log('   note: the server closed the connection during the capture window')
}

main().catch(err => {
  console.error('smoke-online failed:', err)
  process.exitCode = 1
})
