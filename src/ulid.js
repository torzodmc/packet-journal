'use strict'

const crypto = require('node:crypto')

const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
const TIME_LEN = 10
const RANDOM_LEN = 16
const MAX_RANDOM = (1n << 80n) - 1n

let lastTime = -1
let lastRandom = null

function random80 () {
  return BigInt('0x' + crypto.randomBytes(10).toString('hex'))
}

function encodeTime (time) {
  let out = ''
  let value = time
  for (let i = 0; i < TIME_LEN; i++) {
    out = ALPHABET[value % 32] + out
    value = Math.floor(value / 32)
  }
  return out
}

function encodeRandom (value) {
  let out = ''
  let remaining = value
  for (let i = 0; i < RANDOM_LEN; i++) {
    out = ALPHABET[Number(remaining & 31n)] + out
    remaining >>= 5n
  }
  return out
}

/**
 * Generate a ULID. Time-sortable, URL/filename-safe, no dependency.
 * Monotonic within the same millisecond when possible.
 */
function ulid (now = Date.now()) {
  if (lastRandom === null) lastRandom = random80()

  if (now === lastTime) {
    lastRandom = (lastRandom + 1n) & MAX_RANDOM
    if (lastRandom === 0n) lastRandom = random80()
  } else {
    lastTime = now
    lastRandom = random80()
  }

  return encodeTime(now) + encodeRandom(lastRandom)
}

module.exports = { ulid }
