'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { RingBuffer, matchesOptions } = require('../src/ring')

function packet (seq, name = 'p', dir = 'in', extra = {}) {
  return { type: 'packet', seq, name, dir, state: 'play', ...extra }
}

test('ring evicts by record count and returns the latest records in order', () => {
  const ring = new RingBuffer({ size: 3, maxBytes: 0 })
  for (let i = 0; i < 5; i++) ring.push(packet(i), 10)

  assert.equal(ring.count, 3)
  assert.deepEqual(ring.toArray().map(record => record.seq), [2, 3, 4])
  assert.deepEqual(ring.recent().map(record => record.seq), [2, 3, 4])
  assert.deepEqual(ring.recent({ limit: 2 }).map(record => record.seq), [3, 4])
  assert.deepEqual(ring.recent({ limit: 0 }), [])
})

test('ring evicts by byte cap but always keeps the newest record', () => {
  const ring = new RingBuffer({ size: 100, maxBytes: 30 })
  ring.push(packet(0), 10)
  ring.push(packet(1), 10)
  ring.push(packet(2), 25)

  assert.equal(ring.count, 1)
  assert.deepEqual(ring.toArray().map(record => record.seq), [2])

  ring.push(packet(3), 1)
  assert.deepEqual(ring.toArray().map(record => record.seq), [2, 3])
  assert.ok(ring.bytes <= ring.maxBytes)
})

test('recent filters by direction, state, name, regex, type, and sequence bounds', () => {
  const ring = new RingBuffer({ size: 20, maxBytes: 0 })
  ring.push({ type: 'marker', seq: 0, label: 'start', data: null }, 1)
  ring.push(packet(1, 'open_window', 'in'), 1)
  ring.push(packet(2, 'window_items', 'in'), 1)
  ring.push(packet(3, 'window_click', 'out'), 1)
  ring.push(packet(4, 'close_window', 'out', { state: 'configuration' }), 1)
  ring.push({ type: 'marker', seq: 5, label: 'end', data: null }, 1)

  assert.deepEqual(ring.recent({ direction: 'out' }).map(record => record.seq), [3, 4])
  assert.deepEqual(ring.recent({ name: 'open_window' }).map(record => record.seq), [1])
  assert.deepEqual(ring.recent({ nameRegex: '^window_' }).map(record => record.seq), [2, 3])
  assert.deepEqual(ring.recent({ state: 'configuration' }).map(record => record.seq), [4])
  assert.deepEqual(ring.recent({ type: 'marker' }).map(record => record.seq), [0, 5])
  assert.deepEqual(ring.recent({ sinceSeq: 2, untilSeq: 4 }).map(record => record.seq), [2, 3, 4])
  assert.deepEqual(ring.recent({ type: ['packet', 'marker'], limit: 2 }).map(record => record.seq), [4, 5])
})

test('find returns the newest match, and marker helpers work', () => {
  const ring = new RingBuffer({ size: 10, maxBytes: 0 })
  ring.push(packet(0, 'a'), 1)
  ring.push(packet(1, 'b'), 1)
  ring.push({ type: 'marker', seq: 2, label: 'first', data: { n: 1 } }, 1)
  ring.push(packet(3, 'a'), 1)
  ring.push({ type: 'marker', seq: 4, label: 'second', data: null }, 1)

  assert.equal(ring.find(record => record.name === 'a').seq, 3)
  assert.equal(ring.find(() => false), null)
  assert.equal(ring.lastMarker().label, 'second')
  assert.deepEqual(ring.markers().map(record => record.label), ['first', 'second'])

  ring.clear()
  assert.equal(ring.count, 0)
  assert.equal(ring.bytes, 0)
  assert.deepEqual(ring.recent(), [])
})

test('matchesOptions treats missing fields as wildcards', () => {
  const record = packet(9, 'foo', 'in')
  assert.equal(matchesOptions(record, undefined), true)
  assert.equal(matchesOptions(record, {}), true)
  assert.equal(matchesOptions(record, { direction: 'in' }), true)
  assert.equal(matchesOptions(record, { direction: 'out' }), false)
  assert.equal(matchesOptions(record, { name: /^f/ }), true)
  assert.equal(matchesOptions(record, { name: 'bar' }), false)
  assert.equal(matchesOptions(record, { sinceSeq: 10 }), false)
  assert.equal(matchesOptions(record, { untilSeq: 10 }), true)
})
