'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const { toJsonSafe, revive, encodePayload } = require('../src/serializer')

test('toJsonSafe encodes JavaScript values JSON cannot represent', () => {
  const value = {
    big: 12345678901234567890n,
    buffer: Buffer.from([1, 2, 3, 255]),
    typed: new Uint8Array([9, 8]),
    date: new Date('2026-01-02T03:04:05.000Z'),
    nan: NaN,
    infinity: Infinity,
    negativeInfinity: -Infinity,
    negativeZero: -0,
    missing: undefined,
    map: new Map([['a', 1], ['b', 2]]),
    set: new Set(['x', 'y']),
    error: new Error('boom')
  }
  value.self = value

  const safe = toJsonSafe(value)
  assert.deepEqual(safe.value.big, { $type: 'bigint', value: '12345678901234567890' })
  assert.deepEqual(safe.value.buffer, { $type: 'buffer', encoding: 'base64', data: 'AQID/w==' })
  assert.deepEqual(safe.value.typed, { $type: 'buffer', encoding: 'base64', data: 'CQg=' })
  assert.deepEqual(safe.value.date, { $type: 'date', value: '2026-01-02T03:04:05.000Z' })
  assert.deepEqual(safe.value.nan, { $type: 'number', value: 'NaN' })
  assert.deepEqual(safe.value.infinity, { $type: 'number', value: 'Infinity' })
  assert.deepEqual(safe.value.negativeInfinity, { $type: 'number', value: '-Infinity' })
  assert.deepEqual(safe.value.negativeZero, { $type: 'number', value: '-0' })
  assert.deepEqual(safe.value.missing, { $type: 'undefined' })
  assert.equal(safe.value.map.$type, 'map')
  assert.deepEqual(safe.value.map.entries, [['a', 1], ['b', 2]])
  assert.deepEqual(safe.value.set, { $type: 'set', values: ['x', 'y'] })
  assert.equal(safe.value.error.$type, 'error')
  assert.equal(safe.value.error.message, 'boom')
  assert.equal(safe.value.self.$type, 'ref')
  assert.equal(safe.value.self.path, '$')
  assert.equal(safe.truncated, false)
})

test('revive restores sentinels and shared references', () => {
  const value = {
    big: 42n,
    buffer: Buffer.from([1, 2]),
    typed: Buffer.from([3, 4]),
    date: new Date('2026-02-03T04:05:06.000Z'),
    nan: NaN,
    negzero: -0,
    missing: undefined,
    map: new Map([['k', 7]]),
    set: new Set([1, 2])
  }
  value.self = value
  value.list = [value]

  const safe = JSON.parse(JSON.stringify(toJsonSafe(value).value))
  const back = revive(safe)
  assert.equal(back.big, 42n)
  assert.deepEqual(back.buffer, Buffer.from([1, 2]))
  assert.ok(back.date instanceof Date)
  assert.ok(Number.isNaN(back.nan))
  assert.ok(Object.is(back.negzero, -0))
  assert.equal(back.missing, undefined)
  assert.ok(back.map instanceof Map)
  assert.equal(back.map.get('k'), 7)
  assert.ok(back.set instanceof Set)
  assert.equal(back.self, back)
  assert.equal(back.list[0], back)
})

test('objects that look like sentinels are escaped', () => {
  const safe = toJsonSafe({ $type: 'user-value', nested: { $type: 'also-user' } })
  assert.deepEqual(safe.value, {
    $type: 'object',
    value: {
      $type: 'user-value',
      nested: { $type: 'object', value: { $type: 'also-user' } }
    }
  })

  const back = revive(safe.value)
  assert.deepEqual(back, {
    $type: 'user-value',
    nested: { $type: 'also-user' }
  })
})

test('caps are reported and applied', () => {
  const safe = toJsonSafe(
    {
      long: 'x'.repeat(20),
      buffer: Buffer.alloc(20),
      array: [1, 2, 3, 4, 5],
      nested: { a: { b: { c: 1 } } }
    },
    {
      maxStringLength: 5,
      maxBufferBytes: 4,
      maxArrayLength: 2,
      maxDepth: 2
    }
  )

  assert.equal(safe.truncated, true)
  assert.ok(safe.reasons.includes('string'))
  assert.ok(safe.reasons.includes('buffer'))
  assert.ok(safe.reasons.includes('array'))
  assert.ok(safe.reasons.includes('depth'))
  assert.deepEqual(safe.value.long, { $type: 'truncated-string', length: 20, value: 'xxxxx' })
  assert.equal(safe.value.buffer.$type, 'truncated-buffer')
  assert.equal(safe.value.buffer.bytes, 20)
  assert.equal(safe.value.array.length, 3)
  assert.deepEqual(safe.value.array[2], { $type: 'truncated', reason: 'array', length: 5 })
})

test('getters that throw are recorded without aborting the payload', () => {
  const value = { ok: 1 }
  Object.defineProperty(value, 'bad', {
    enumerable: true,
    get () {
      throw new Error('nope')
    }
  })
  const safe = toJsonSafe(value)
  assert.equal(safe.value.ok, 1)
  assert.equal(safe.value.bad.$type, 'error')
  assert.equal(safe.truncated, true)
  assert.ok(safe.reasons.includes('getter'))
})

test('encodePayload replaces oversized payloads with a preview', () => {
  const result = encodePayload(
    { text: 'x'.repeat(1000) },
    { maxPayloadBytes: 80, truncatePreviewBytes: 20 }
  )
  assert.equal(result.truncated, true)
  assert.ok(result.reasons.includes('payload'))
  assert.equal(result.payload.$truncated, true)
  assert.equal(typeof result.payload.head, 'string')
  assert.ok(result.payload.head.length <= 20)
  assert.ok(result.bytes < 200)
})

test('encodePayload keeps normal payloads intact', () => {
  const result = encodePayload({ hello: 'world', n: 1 })
  assert.deepEqual(result.payload, { hello: 'world', n: 1 })
  assert.equal(result.truncated, false)
  assert.equal(result.originalBytes, result.bytes)
})
