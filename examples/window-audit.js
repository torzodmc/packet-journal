#!/usr/bin/env node
'use strict'

/*
 * Offline window-state audit example.
 *
 * This is deliberately not part of the recorder core: it reads a finished
 * packet journal and reconstructs the container state the server described,
 * using only the recorded packets. It also proves that every untouched packet
 * can be replayed with the matching minecraft-protocol version.
 *
 *   node examples/window-audit.js <journal-file-or-directory> [--session <id>]
 */

const path = require('node:path')
const { openJournal } = require('../src/reader')
const { revive } = require('../src')

function parseArgs (argv) {
  const args = { _: [] }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--session') args.session = argv[++i]
    else if (arg === '--no-replay') args.noReplay = true
    else if (arg === '--help' || arg === '-h') args.help = true
    else args._.push(arg)
  }
  return args
}

function short (value, size = 80) {
  const json = typeof value === 'string' ? value : JSON.stringify(value)
  if (json === undefined) return '-'
  return json.length > size ? json.slice(0, size) + '...' : json
}

function slotName (slot) {
  if (!slot) return 'empty'
  if (slot.itemCount === 0) return 'empty'
  const id = slot.itemId ?? slot.id ?? '?'
  const count = slot.itemCount ?? 1
  return `${count}x item#${id}`
}

function reconstruct (records) {
  const windows = new Map()
  const events = []

  function windowFor (id) {
    const key = String(id)
    if (!windows.has(key)) {
      windows.set(key, {
        id,
        inventoryType: null,
        title: null,
        stateId: null,
        slots: new Map(),
        openedSeq: null,
        closedSeq: null,
        events: []
      })
    }
    return windows.get(key)
  }

  for (const record of records) {
    if (record.type !== 'packet') continue
    const payload = record.payload || {}
    const windowId = payload.windowId

    if (record.dir === 'in' && record.name === 'open_window') {
      const window = windowFor(windowId)
      window.inventoryType = payload.inventoryType
      window.title = payload.windowTitle
      window.openedSeq = record.seq
      window.event = 'open'
      window.events.push({ seq: record.seq, name: 'open_window', inventoryType: payload.inventoryType })
      continue
    }

    if (record.dir === 'in' && record.name === 'window_items') {
      const window = windowFor(windowId)
      window.stateId = payload.stateId
      window.slots = new Map()
      const items = payload.items || []
      for (let i = 0; i < items.length; i++) {
        if (items[i] && items[i].itemCount > 0) window.slots.set(i, items[i])
      }
      window.events.push({ seq: record.seq, name: 'window_items', stateId: payload.stateId, slots: items.length })
      continue
    }

    if (record.dir === 'in' && record.name === 'set_slot') {
      const window = windowFor(windowId)
      window.stateId = payload.stateId
      if (payload.item && payload.item.itemCount > 0) window.slots.set(payload.slot, payload.item)
      else window.slots.delete(payload.slot)
      window.events.push({ seq: record.seq, name: 'set_slot', stateId: payload.stateId, slot: payload.slot })
      continue
    }

    if (record.dir === 'in' && record.name === 'close_window') {
      const window = windowFor(windowId)
      window.closedSeq = record.seq
      window.events.push({ seq: record.seq, name: 'close_window' })
      continue
    }

    if (record.dir === 'out' && record.name === 'window_click') {
      const window = windowFor(windowId)
      window.events.push({
        seq: record.seq,
        name: 'window_click',
        stateId: payload.stateId,
        slot: payload.slot,
        mode: payload.mode
      })
      continue
    }

    if (record.type === 'marker') {
      events.push({ seq: record.seq, label: record.label, data: record.data })
    }
  }

  return { windows: [...windows.values()], markers: events }
}

async function replayCheck (journal, records) {
  let mc
  try {
    mc = require('minecraft-protocol')
  } catch {
    return { skipped: true, reason: 'minecraft-protocol is not installed' }
  }

  const version = journal.header.client?.minecraftVersion
  if (!version) return { skipped: true, reason: 'journal header has no minecraftVersion' }

  let checked = 0
  let skipped = 0
  const failures = []

  for (const record of records) {
    if (record.type !== 'packet') continue
    if (record.replayable === false || record.redacted || record.truncated) {
      skipped++
      continue
    }

    try {
      const serializer = mc.createSerializer({
        state: record.state,
        isServer: record.dir === 'in',
        version
      })
      const buffer = serializer.createPacketBuffer({
        name: record.name,
        params: revive(record.payload)
      })
      const deserializer = mc.createDeserializer({
        state: record.state,
        isServer: record.dir !== 'in',
        version,
        noErrorLogging: true
      })
      const parsed = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('decode timeout')), 3000)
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
      if (parsed.data.name !== record.name) {
        throw new Error(`decoded as ${parsed.data.name}`)
      }
      checked++
    } catch (err) {
      failures.push({ seq: record.seq, name: record.name, error: err.message })
    }
  }

  return { skipped: false, checked, skippedCount: skipped, failures }
}

function usage () {
  return `Usage: node examples/window-audit.js <journal-file-or-directory> [--session <id>] [--no-replay]

Reconstructs container windows from recorded packets and verifies that every
untouched packet round-trips through minecraft-protocol.`
}

async function main () {
  const args = parseArgs(process.argv.slice(2))
  if (args.help || args._.length === 0) {
    console.log(usage())
    return
  }

  const journal = await openJournal(path.resolve(args._[0]), { sessionId: args.session })
  const records = []
  for await (const record of journal.query({ includeControl: false, includeRaw: false })) {
    records.push(record)
  }
  for await (const record of journal.markers()) records.push(record)
  records.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))

  const header = journal.header
  console.log(`Session    ${journal.sid}`)
  console.log(`Version    ${header.client?.minecraftVersion || '?'} (protocol ${header.client?.protocolVersion ?? '?'})`)
  console.log(`Client     ${header.client?.username || '?'} @ ${header.client?.server?.host || '?'}:${header.client?.server?.port ?? '?'}`)
  console.log(`Segments   ${journal.files.length}`)
  console.log('')

  if (!args.noReplay) {
    const replay = await replayCheck(journal, records)
    if (replay.skipped) {
      console.log(`Replay     skipped (${replay.reason})`)
    } else {
      console.log(`Replay     ${replay.checked} verified, ${replay.failures.length} failed, ${replay.skippedCount} skipped`)
      for (const failure of replay.failures) {
        console.log(`  ! seq ${failure.seq} ${failure.name}: ${failure.error}`)
      }
    }
    console.log('')
  }

  const { windows, markers } = reconstruct(records)

  if (windows.length === 0) {
    console.log('No container windows were opened in this session.')
  }

  for (const window of windows) {
    const status = window.closedSeq !== null ? `closed at seq ${window.closedSeq}` : 'open at end of recording'
    console.log(`Window ${window.id}  type=${window.inventoryType ?? '?'}  state=${window.stateId ?? '?'}  ${status}`)
    console.log(`  title    ${short(window.title)}`)
    if (window.slots.size > 0) {
      const entries = [...window.slots.entries()]
        .sort((a, b) => a[0] - b[0])
        .slice(0, 12)
        .map(([slot, item]) => `${slot}:${slotName(item)}`)
      console.log(`  slots    ${entries.join(' ')}${window.slots.size > 12 ? ' ...' : ''}`)
    } else {
      console.log('  slots    empty')
    }
    for (const event of window.events) {
      const pieces = [`seq ${event.seq}`, event.name]
      if (event.stateId !== undefined) pieces.push(`state=${event.stateId}`)
      if (event.slot !== undefined) pieces.push(`slot=${event.slot}`)
      if (event.mode !== undefined) pieces.push(`mode=${event.mode}`)
      if (event.inventoryType !== undefined) pieces.push(`type=${event.inventoryType}`)
      if (event.slots !== undefined) pieces.push(`slots=${event.slots}`)
      console.log(`  - ${pieces.join('  ')}`)
    }
    console.log('')
  }

  if (markers.length > 0) {
    console.log('Markers')
    for (const marker of markers) console.log(`  seq ${marker.seq}  ${marker.label}  ${short(marker.data)}`)
  }
}

main().catch(err => {
  console.error('window-audit:', err.message)
  if (process.env.PACKET_JOURNAL_DEBUG) console.error(err.stack)
  process.exitCode = 1
})
