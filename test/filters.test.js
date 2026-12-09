'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { PacketFilter, xorshift32 } = require('../src/filters')
const { ConfigError } = require('../src/errors')

test('filters accept and reject by direction, state, name, and regex', () => {
  const filter = new PacketFilter({
    direction: ['in', 'out'],
    states: ['play'],
    names: ['open_window', 'window_items', 'window_click'],
    nameRegex: '^(open_window|window_)'
  })

  assert.deepEqual(filter.check({ direction: 'in', state: 'play', name: 'open_window' }), {
    accepted: true,
    reason: null
  })
  assert.deepEqual(filter.check({ direction: 'in', state: 'play', name: 'window_items' }), {
    accepted: true,
    reason: null
  })
  assert.deepEqual(filter.check({ direction: 'out', state: 'play', name: 'window_click' }), {
    accepted: true,
    reason: null
  })
  assert.deepEqual(filter.check({ direction: 'in', state: 'play', name: 'other' }), {
    accepted: false,
    reason: 'filter'
  })
  assert.match('window_click', filter.nameRegex)
  assert.equal(filter.check({ direction: 'in', state: 'login', name: 'open_window' }).accepted, false)
  assert.equal(filter.check({ direction: 'in', state: 'play', name: 'close_window' }).accepted, false)
})

test('direction aliases and single string values are normalized', () => {
  const bySingular = new PacketFilter({ direction: 'in', state: 'play', name: 'x', regex: '^x$' })
  assert.equal(bySingular.check({ direction: 'in', state: 'play', name: 'x' }).accepted, true)
  assert.equal(bySingular.check({ direction: 'out', state: 'play', name: 'x' }).accepted, false)

  const byPlural = new PacketFilter({ directions: ['out'], states: ['configuration'], names: ['b'] })
  assert.equal(byPlural.check({ direction: 'out', state: 'configuration', name: 'b' }).accepted, true)
})

test('sampling is deterministic per seed and reports the sample reason', () => {
  const a = new PacketFilter({ sampleRate: 0.25, sampleSeed: 7 })
  const b = new PacketFilter({ sampleRate: 0.25, sampleSeed: 7 })
  const c = new PacketFilter({ sampleRate: 0.25, sampleSeed: 8 })

  const aVerdicts = []
  const bVerdicts = []
  const cVerdicts = []
  for (let i = 0; i < 200; i++) {
    const info = { direction: 'in', state: 'play', name: `packet_${i}` }
    aVerdicts.push(a.check(info).accepted)
    bVerdicts.push(b.check(info).accepted)
    cVerdicts.push(c.check(info).accepted)
  }

  assert.deepEqual(aVerdicts, bVerdicts)
  assert.notDeepEqual(aVerdicts, cVerdicts)
  assert.ok(aVerdicts.some(Boolean))
  assert.ok(aVerdicts.some(value => !value))

  const rejected = a.check({ direction: 'in', state: 'play', name: 'again' })
  assert.equal(rejected.accepted, false)
  assert.equal(rejected.reason, 'sample')
})

test('sample rates 0 and 1 are absolute', () => {
  const never = new PacketFilter({ sampleRate: 0 })
  const always = new PacketFilter({ sampleRate: 1 })
  for (let i = 0; i < 20; i++) {
    const info = { direction: 'in', state: 'play', name: 'x' }
    assert.deepEqual(never.check(info), { accepted: false, reason: 'sample' })
    assert.deepEqual(always.check(info), { accepted: true, reason: null })
  }
})

test('invalid filter configuration fails fast', () => {
  assert.throws(() => new PacketFilter({ direction: 'sideways' }), ConfigError)
  assert.throws(() => new PacketFilter({ direction: [1] }), ConfigError)
  assert.throws(() => new PacketFilter({ sampleRate: 1.5 }), ConfigError)
  assert.throws(() => new PacketFilter({ sampleRate: NaN }), ConfigError)
  assert.throws(() => new PacketFilter({ nameRegex: '[' }), ConfigError)
  assert.throws(() => new PacketFilter({ names: 42 }), ConfigError)
})

test('xorshift32 is deterministic and stays in [0, 1)', () => {
  const a = xorshift32(123)
  const b = xorshift32(123)
  const seen = new Set()
  for (let i = 0; i < 1000; i++) {
    const value = a()
    assert.equal(value, b())
    assert.ok(value >= 0 && value < 1)
    seen.add(value)
  }
  assert.ok(seen.size > 900)

  const zero = xorshift32(0)
  const first = zero()
  assert.ok(first > 0 && first < 1)
})
