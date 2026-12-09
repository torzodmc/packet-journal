'use strict'

const assert = require('node:assert')
const {
  toJsonSafe,
  revive,
  encodePayload
} = require('../src/serializer')
const { createRedactor, DEFAULT_REPLACEMENT } = require('../src/redactor')
const { PacketFilter } = require('../src/filters')
const { RingBuffer } = require('../src/ring')
const { ulid } = require('../src/ulid')
const { makeHeader, validateRecord, sanitizeOptions } = require('../src/format')

function testSerialize () {
  const payload = {
    big: 12345678901234567890n,
    buffer: Buffer.from([1, 2, 3, 255]),
    date: new Date('2026-01-02T03:04:05.000Z'),
    nan: NaN,
    inf: Infinity,
    negzero: -0,
    nested: { arr: [1, 'two', null, true] },
    map: new Map([['a', 1], ['b', 2]]),
    set: new Set(['x', 'y'])
  }
  payload.self = payload

  const safe = toJsonSafe(payload)
  assert.deepStrictEqual(safe.value.big, { $type: 'bigint', value: '12345678901234567890' })
  assert.deepStrictEqual(safe.value.buffer, { $type: 'buffer', encoding: 'base64', data: 'AQID/w==' })
  assert.deepStrictEqual(safe.value.date, { $type: 'date', value: '2026-01-02T03:04:05.000Z' })
  assert.deepStrictEqual(safe.value.nan, { $type: 'number', value: 'NaN' })
  assert.deepStrictEqual(safe.value.negzero, { $type: 'number', value: '-0' })
  assert.strictEqual(safe.value.self.$type, 'ref')

  const json = JSON.stringify(safe.value)
  const back = revive(JSON.parse(json))
  assert.strictEqual(back.big, 12345678901234567890n)
  assert.deepStrictEqual(back.buffer, Buffer.from([1, 2, 3, 255]))
  assert.ok(back.date instanceof Date)
  assert.ok(Number.isNaN(back.nan))
  assert.ok(Object.is(back.negzero, -0))
  assert.strictEqual(back.self, back)
  assert.ok(back.map instanceof Map)
  assert.strictEqual(back.map.get('a'), 1)
  assert.ok(back.set instanceof Set)

  const escaped = toJsonSafe({ $type: 'not-a-sentinel', value: 1 })
  assert.deepStrictEqual(escaped.value, { $type: 'object', value: { $type: 'not-a-sentinel', value: 1 } })

  const deep = encodePayload({ data: 'x'.repeat(100) }, { maxPayloadBytes: 40, truncatePreviewBytes: 10 })
  assert.strictEqual(deep.truncated, true)
  assert.ok(deep.reasons.includes('payload'))
  assert.ok(JSON.stringify(deep.payload).length < 200)

  console.log('ok serialize')
}

function testRedact () {
  const redactor = createRedactor('default')
  const chat = { message: 'secret hello', signature: Buffer.from('sig'), extra: 'keep' }
  const result = redactor.redact('chat', 'out', 'play', chat)
  assert.strictEqual(result.payload.message, DEFAULT_REPLACEMENT)
  assert.strictEqual(result.payload.signature, DEFAULT_REPLACEMENT)
  assert.strictEqual(result.payload.extra, 'keep')
  assert.deepStrictEqual(result.redacted.sort(), ['payload.message', 'payload.signature'])

  const cookie = redactor.redact('store_cookie', 'in', 'configuration', { key: 'k', value: Buffer.from('secret') })
  assert.strictEqual(cookie.payload.value, DEFAULT_REPLACEMENT)
  assert.strictEqual(cookie.payload.key, 'k')

  const plugin = redactor.redact('login_plugin_response', 'out', 'login', { messageId: 1, data: Buffer.from('x') })
  assert.strictEqual(plugin.payload.data, DEFAULT_REPLACEMENT)

  const defaultPayload = redactor.redact('custom_payload', 'out', 'play', { channel: 'minecraft:brand', data: Buffer.from([5, 118]) })
  assert.ok(Buffer.isBuffer(defaultPayload.payload.data))

  const strict = createRedactor('strict')
  const strictPayload = strict.redact('custom_payload', 'out', 'play', { channel: 'minecraft:brand', data: Buffer.from([5, 118]) })
  assert.ok(Buffer.isBuffer(strictPayload.payload.data))
  const strictPayload2 = strict.redact('custom_payload', 'out', 'play', { channel: 'minecraft:secret', data: Buffer.from([5, 118]) })
  assert.strictEqual(strictPayload2.payload.data, DEFAULT_REPLACEMENT)

  const custom = createRedactor([{ names: ['custom_packet'], fields: ['a.b', 'list.*.secret'] }])
  const customResult = custom.redact('custom_packet', 'in', 'play', { a: { b: 1 }, list: [{ secret: 'x' }, { secret: 'y' }] })
  assert.strictEqual(customResult.payload.a.b, DEFAULT_REPLACEMENT)
  assert.strictEqual(customResult.payload.list[0].secret, DEFAULT_REPLACEMENT)
  assert.strictEqual(customResult.payload.list[1].secret, DEFAULT_REPLACEMENT)
  assert.strictEqual(customResult.redacted.length, 3)

  const none = createRedactor('none')
  const noneResult = none.redact('chat', 'out', 'play', { message: 'visible' })
  assert.strictEqual(noneResult.payload.message, 'visible')

  console.log('ok redact')
}

function testFilter () {
  const filter = new PacketFilter({ direction: 'in', names: ['keep_me', 'also_me'] })
  assert.strictEqual(filter.check({ direction: 'in', name: 'keep_me' }).accepted, true)
  assert.strictEqual(filter.check({ direction: 'out', name: 'keep_me' }).accepted, false)
  assert.strictEqual(filter.check({ direction: 'in', name: 'drop_me' }).accepted, false)

  const regex = new PacketFilter({ nameRegex: /^window_/ })
  assert.strictEqual(regex.check({ direction: 'out', name: 'window_click' }).accepted, true)
  assert.strictEqual(regex.check({ direction: 'out', name: 'chat' }).accepted, false)

  const sampled = new PacketFilter({ sampleRate: 0.5, sampleSeed: 42 })
  let accepted = 0
  for (let i = 0; i < 1000; i++) {
    if (sampled.check({ direction: 'in', name: 'p' }).accepted) accepted++
  }
  assert.ok(accepted > 400 && accepted < 600, `expected ~500 samples, got ${accepted}`)

  const repeat = new PacketFilter({ sampleRate: 0.5, sampleSeed: 42 })
  let accepted2 = 0
  for (let i = 0; i < 1000; i++) {
    if (repeat.check({ direction: 'in', name: 'p' }).accepted) accepted2++
  }
  assert.strictEqual(accepted, accepted2)

  console.log('ok filter')
}

function testRing () {
  const ring = new RingBuffer({ size: 3, maxBytes: 0 })
  for (let i = 0; i < 5; i++) {
    ring.push({ type: 'packet', seq: i, name: i % 2 === 0 ? 'even' : 'odd', dir: i % 2 === 0 ? 'in' : 'out' })
  }
  assert.strictEqual(ring.count, 3)
  assert.deepStrictEqual(ring.toArray().map(r => r.seq), [2, 3, 4])
  assert.deepStrictEqual(ring.recent({ name: 'even' }).map(r => r.seq), [2, 4])
  assert.deepStrictEqual(ring.recent({ direction: 'out' }).map(r => r.seq), [3])
  assert.deepStrictEqual(ring.recent({ limit: 2 }).map(r => r.seq), [3, 4])
  ring.push({ type: 'marker', seq: 5, label: 'here' })
  assert.strictEqual(ring.lastMarker().label, 'here')

  const bytes = new RingBuffer({ size: 100, maxBytes: 100 })
  bytes.push({ type: 'packet', data: 'a'.repeat(150) }, 150)
  bytes.push({ type: 'packet', data: 'b' }, 10)
  assert.strictEqual(bytes.count, 1)

  console.log('ok ring')
}

function testUlid () {
  const ids = []
  for (let i = 0; i < 1000; i++) ids.push(ulid())
  assert.strictEqual(new Set(ids).size, ids.length)
  for (const id of ids) {
    assert.match(id, /^[0-9A-HJKMNP-TV-Z]{26}$/)
  }
  const sorted = ids.slice().sort()
  assert.deepStrictEqual(sorted, ids)
  console.log('ok ulid')
}

function testFormat () {
  const options = sanitizeOptions({ filter: { direction: 'in', nameRegex: /chat/i }, redaction: 'strict' })
  assert.deepStrictEqual(options.filter.direction, ['in'])
  assert.deepStrictEqual(options.filter.nameRegex, { source: 'chat', flags: 'i' })
  assert.strictEqual(options.redaction, 'strict')

  const header = makeHeader({
    sessionId: ulid(),
    segment: 0,
    startedWall: Date.now(),
    metadata: { protocolVersion: 769, minecraftVersion: '1.21.4', username: 'u', server: { host: 'h', port: 1 } },
    options: { redaction: 'strict' }
  })
  assert.deepStrictEqual(validateRecord(header), [])
  assert.strictEqual(header.client.username, DEFAULT_REPLACEMENT)
  assert.strictEqual(header.client.server.host, DEFAULT_REPLACEMENT)

  const good = { type: 'packet', v: 1, sid: header.sid, seq: 0, t: 0, wall: Date.now(), dir: 'in', name: 'x', payload: {} }
  assert.deepStrictEqual(validateRecord(good), [])
  const bad = { type: 'packet', v: 1, sid: 'x', seq: -1, t: -1, wall: 'nope', dir: 'sideways', name: '', payload: undefined }
  const issues = validateRecord(bad)
  assert.ok(issues.length >= 4)

  console.log('ok format')
}

testSerialize()
testRedact()
testFilter()
testRing()
testUlid()
testFormat()
console.log('smoke-serialize: all ok')
