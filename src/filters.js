'use strict'

const { ConfigError } = require('./errors')

function toSet (value, label) {
  if (value === undefined || value === null) return null
  if (typeof value === 'string') return new Set([value])
  if (!Array.isArray(value) && !(value instanceof Set)) {
    throw new ConfigError(`${label} must be a string, an array, or a Set`)
  }
  const set = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string') throw new ConfigError(`${label} entries must be strings`)
    set.add(entry)
  }
  return set
}

function compileRegex (value, label) {
  if (value === undefined || value === null) return null
  if (value instanceof RegExp) return value
  if (typeof value !== 'string') throw new ConfigError(`${label} must be a RegExp or a string`)
  try {
    return new RegExp(value)
  } catch (err) {
    throw new ConfigError(`Invalid ${label}: ${err.message}`)
  }
}

// Small deterministic PRNG so sampled runs are reproducible per session.
function xorshift32 (seed) {
  let state = seed >>> 0
  if (state === 0) state = 0x9e3779b9
  return function next () {
    state ^= state << 13
    state ^= state >>> 17
    state ^= state << 5
    state >>>= 0
    return state / 0x100000000
  }
}

class PacketFilter {
  constructor (options = {}) {
    const directions = options.direction ?? options.directions ?? null
    this.directions = toSet(directions, 'filter.direction')
    if (this.directions) {
      for (const direction of this.directions) {
        if (direction !== 'in' && direction !== 'out') {
          throw new ConfigError('filter.direction entries must be "in" or "out"')
        }
      }
    }

    this.states = toSet(options.states ?? options.state, 'filter.states')
    this.names = toSet(options.names ?? options.name, 'filter.names')
    this.nameRegex = compileRegex(options.nameRegex ?? options.regex, 'filter.nameRegex')

    const rate = options.sampleRate ?? 1
    if (typeof rate !== 'number' || Number.isNaN(rate) || rate < 0 || rate > 1) {
      throw new ConfigError('filter.sampleRate must be a number between 0 and 1')
    }
    this.sampleRate = rate
    this.nextRandom = xorshift32(options.sampleSeed ?? 1)
  }

  check (info) {
    if (this.directions && !this.directions.has(info.direction)) {
      return { accepted: false, reason: 'filter' }
    }

    if (this.states && !this.states.has(info.state)) {
      return { accepted: false, reason: 'filter' }
    }

    if (this.names && !this.names.has(info.name)) {
      return { accepted: false, reason: 'filter' }
    }

    if (this.nameRegex && !this.nameRegex.test(info.name ?? '')) {
      return { accepted: false, reason: 'filter' }
    }

    if (this.sampleRate < 1) {
      if (this.sampleRate === 0) return { accepted: false, reason: 'sample' }
      if (this.nextRandom() >= this.sampleRate) return { accepted: false, reason: 'sample' }
    }

    return { accepted: true, reason: null }
  }
}

module.exports = { PacketFilter, xorshift32 }
