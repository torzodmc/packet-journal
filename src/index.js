'use strict'

const { Recorder, DEFAULTS, normalizeOptions } = require('./recorder')
const { toJsonSafe, revive, encodePayload } = require('./serializer')
const { DEFAULT_RULES, createRedactor } = require('./redactor')
const { SCHEMA_VERSION, validateRecord, normalizeRecord } = require('./format')

function attach (client, options = {}) {
  const recorder = new Recorder(options)
  recorder.attach(client)
  return recorder
}

function createRecorder (options = {}) {
  return new Recorder(options)
}

module.exports = {
  Recorder,
  createRecorder,
  attach,
  DEFAULTS,
  normalizeOptions,
  toJsonSafe,
  revive,
  encodePayload,
  DEFAULT_RULES,
  createRedactor,
  SCHEMA_VERSION,
  validateRecord,
  normalizeRecord,
  version: require('../package.json').version
}
