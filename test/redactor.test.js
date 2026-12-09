'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const {
  createRedactor,
  redactHeader,
  DEFAULT_REPLACEMENT,
  DEFAULT_RULES,
  STRICT_RULES
} = require('../src/redactor')

test('default redaction covers chat, commands, and player chat', () => {
  const redactor = createRedactor('default')

  const chat = redactor.redact('chat', 'out', 'play', { message: 'secret', signature: 'sig', keep: 1 })
  assert.equal(chat.payload.message, DEFAULT_REPLACEMENT)
  assert.equal(chat.payload.signature, DEFAULT_REPLACEMENT)
  assert.equal(chat.payload.keep, 1)
  assert.deepEqual(chat.redacted.sort(), ['payload.message', 'payload.signature'])

  const command = redactor.redact('chat_command', 'out', 'play', {
    command: 'op someone',
    argumentSignatures: [1, 2],
    timestamp: 1
  })
  assert.equal(command.payload.command, DEFAULT_REPLACEMENT)
  assert.equal(command.payload.argumentSignatures, DEFAULT_REPLACEMENT)
  assert.equal(command.payload.timestamp, 1)

  const player = redactor.redact('player_chat', 'in', 'play', {
    plainMessage: 'hello',
    unsignedChatContent: { text: 'hello' },
    networkName: { text: 'sender' },
    networkTargetName: null,
    previousMessages: [],
    signature: Buffer.from('sig'),
    type: 1
  })
  assert.equal(player.payload.plainMessage, DEFAULT_REPLACEMENT)
  assert.equal(player.payload.unsignedChatContent, DEFAULT_REPLACEMENT)
  assert.equal(player.payload.networkName, DEFAULT_REPLACEMENT)
  assert.equal(player.payload.previousMessages, DEFAULT_REPLACEMENT)
  assert.equal(player.payload.signature, DEFAULT_REPLACEMENT)
  assert.equal(player.payload.networkTargetName, null)
  assert.ok(!player.redacted.includes('payload.networkTargetName'))
  assert.equal(player.payload.type, 1)

  const system = redactor.redact('system_chat', 'in', 'play', { content: { text: 'secret' }, isActionBar: false })
  assert.equal(system.payload.content, DEFAULT_REPLACEMENT)

  const profileless = redactor.redact('profileless_chat', 'in', 'play', { message: 'a', name: 'b', target: 'c' })
  assert.equal(profileless.payload.message, DEFAULT_REPLACEMENT)
  assert.equal(profileless.payload.name, DEFAULT_REPLACEMENT)
  assert.equal(profileless.payload.target, DEFAULT_REPLACEMENT)
})

test('default redaction covers auth, cookies, and encryption', () => {
  const redactor = createRedactor('default')

  const request = redactor.redact('login_plugin_request', 'in', 'login', { messageId: 3, channel: 'x', data: Buffer.from('secret') })
  assert.equal(request.payload.data, DEFAULT_REPLACEMENT)
  assert.equal(request.payload.channel, 'x')

  const response = redactor.redact('login_plugin_response', 'out', 'login', { messageId: 3, data: Buffer.from('secret') })
  assert.equal(response.payload.data, DEFAULT_REPLACEMENT)

  const serverEncryption = redactor.redact('encryption_begin', 'in', 'login', {
    serverId: '',
    publicKey: Buffer.from('public'),
    verifyToken: Buffer.from('token')
  })
  assert.equal(serverEncryption.payload.verifyToken, DEFAULT_REPLACEMENT)
  assert.ok(Buffer.isBuffer(serverEncryption.payload.publicKey))

  const clientEncryption = redactor.redact('encryption_begin', 'out', 'login', {
    sharedSecret: Buffer.from('secret'),
    verifyToken: Buffer.from('token')
  })
  assert.equal(clientEncryption.payload.sharedSecret, DEFAULT_REPLACEMENT)
  assert.equal(clientEncryption.payload.verifyToken, DEFAULT_REPLACEMENT)

  const cookie = redactor.redact('store_cookie', 'in', 'configuration', { key: 'session', value: Buffer.from('secret') })
  assert.equal(cookie.payload.value, DEFAULT_REPLACEMENT)
  assert.equal(cookie.payload.key, 'k' === 'k' ? 'session' : cookie.payload.key)

  const cookieResponse = redactor.redact('cookie_response', 'out', 'play', { key: 'session', value: Buffer.from('secret') })
  assert.equal(cookieResponse.payload.value, DEFAULT_REPLACEMENT)
})

test('direction and state restrictions are honored', () => {
  const redactor = createRedactor([
    { names: ['x'], directions: 'out', fields: ['secret'] },
    { names: ['y'], states: ['play'], fields: ['secret'] }
  ])
  assert.equal(redactor.redact('x', 'out', 'login', { secret: 1 }).payload.secret, DEFAULT_REPLACEMENT)
  assert.equal(redactor.redact('x', 'in', 'login', { secret: 1 }).payload.secret, 1)
  assert.equal(redactor.redact('y', 'in', 'play', { secret: 1 }).payload.secret, DEFAULT_REPLACEMENT)
  assert.equal(redactor.redact('y', 'in', 'login', { secret: 1 }).payload.secret, 1)
})

test('custom rules support wildcards, nested paths, replacements, and when', () => {
  const redactor = createRedactor([
    {
      name: 'mod_packet',
      fields: ['entries.*.secret', 'deep.value', 'payload.legacy'],
      replacement: '[gone]'
    },
    {
      names: ['conditional'],
      fields: ['secret'],
      when: payload => payload.private === true
    }
  ])

  const result = redactor.redact('mod_packet', 'in', 'play', {
    entries: [{ secret: 'a', keep: 1 }, { secret: 'b' }],
    deep: { value: 'c' },
    legacy: 'd'
  })
  assert.equal(result.payload.entries[0].secret, '[gone]')
  assert.equal(result.payload.entries[0].keep, 1)
  assert.equal(result.payload.entries[1].secret, '[gone]')
  assert.equal(result.payload.deep.value, '[gone]')
  assert.equal(result.payload.legacy, '[gone]')
  assert.deepEqual(result.redacted.sort(), [
    'payload.deep.value',
    'payload.entries[0].secret',
    'payload.entries[1].secret',
    'payload.legacy'
  ])

  assert.equal(redactor.redact('conditional', 'in', 'play', { private: true, secret: 1 }).payload.secret, DEFAULT_REPLACEMENT)
  assert.equal(redactor.redact('conditional', 'in', 'play', { private: false, secret: 1 }).payload.secret, 1)
})

test('strict mode redacts non-brand custom payloads and header identity', () => {
  const strict = createRedactor('strict')
  const brand = strict.redact('custom_payload', 'out', 'play', {
    channel: 'minecraft:brand',
    data: Buffer.from([7, 118])
  })
  assert.ok(Buffer.isBuffer(brand.payload.data))

  const other = strict.redact('custom_payload', 'out', 'play', {
    channel: 'minecraft:secret',
    data: Buffer.from([1, 2])
  })
  assert.equal(other.payload.data, DEFAULT_REPLACEMENT)

  const plain = createRedactor('default').redact('custom_payload', 'out', 'play', {
    channel: 'minecraft:secret',
    data: Buffer.from([1, 2])
  })
  assert.ok(Buffer.isBuffer(plain.payload.data))

  const header = {
    client: {
      username: 'Player',
      server: { host: 'example.com', port: 25565 }
    }
  }
  redactHeader(header, 'strict')
  assert.equal(header.client.username, DEFAULT_REPLACEMENT)
  assert.equal(header.client.server.host, DEFAULT_REPLACEMENT)
  assert.equal(header.client.server.port, 25565)
  assert.ok(header.redacted.includes('client.username'))
})

test('none mode and array mode leave non-matching data untouched', () => {
  const none = createRedactor('none')
  assert.equal(none.redact('chat', 'out', 'play', { message: 'visible' }).payload.message, 'visible')

  const customOnly = createRedactor([{ names: ['chat'], fields: ['message'] }])
  assert.equal(customOnly.redact('chat', 'out', 'play', { message: 'hidden', signature: 'visible' }).payload.signature, 'visible')

  const withDefaults = createRedactor({ mode: 'default', rules: [{ names: ['custom'], fields: ['x'] }] })
  assert.equal(withDefaults.redact('chat', 'out', 'play', { message: 'hidden' }).payload.message, DEFAULT_REPLACEMENT)
  assert.equal(withDefaults.redact('custom', 'in', 'play', { x: 1 }).payload.x, DEFAULT_REPLACEMENT)
})

test('rule definitions contain the documented packet names', () => {
  const names = new Set(DEFAULT_RULES.flatMap(rule => rule.names))
  for (const name of [
    'chat',
    'chat_message',
    'chat_command',
    'chat_command_signed',
    'player_chat',
    'system_chat',
    'login_plugin_request',
    'login_plugin_response',
    'encryption_begin',
    'store_cookie',
    'cookie_response'
  ]) {
    assert.ok(names.has(name), `missing default rule for ${name}`)
  }
  assert.deepEqual(STRICT_RULES[0].names, ['custom_payload'])
})

test('invalid rules fail fast', () => {
  assert.throws(() => createRedactor('bogus'), /redaction/)
  assert.throws(() => createRedactor([{ names: ['x'] }]), /fields/)
  assert.throws(() => createRedactor([{ names: ['x'], fields: [''] }]), /field paths/)
})
