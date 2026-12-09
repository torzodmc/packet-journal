'use strict'

function matchesOptions (record, options) {
  if (!options) return true

  if (options.direction && record.dir !== options.direction) return false
  if (options.state && record.state !== options.state) return false

  if (options.name !== undefined && options.name !== null) {
    if (options.name instanceof RegExp) {
      if (!options.name.test(record.name || '')) return false
    } else if (record.name !== options.name) {
      return false
    }
  }

  if (options.nameRegex) {
    const regex = options.nameRegex instanceof RegExp ? options.nameRegex : new RegExp(options.nameRegex)
    if (!regex.test(record.name || '')) return false
  }

  if (options.type) {
    const types = Array.isArray(options.type) ? options.type : [options.type]
    if (!types.includes(record.type)) return false
  }

  if (options.sinceSeq !== undefined && record.seq !== undefined && record.seq < options.sinceSeq) return false
  if (options.untilSeq !== undefined && record.seq !== undefined && record.seq > options.untilSeq) return false

  return true
}

class RingBuffer {
  constructor ({ size = 200, maxBytes = 8 * 1024 * 1024 } = {}) {
    this.size = size
    this.maxBytes = maxBytes
    this.records = []
    this.bytes = 0
  }

  push (record, bytes = null) {
    const measured = bytes ?? Buffer.byteLength(JSON.stringify(record))
    this.records.push({ record, bytes: measured })
    this.bytes += measured

    while (this.records.length > this.size || (this.maxBytes > 0 && this.bytes > this.maxBytes && this.records.length > 1)) {
      const removed = this.records.shift()
      this.bytes -= removed.bytes
    }

    return record
  }

  recent (options = {}) {
    const limit = options.limit ?? this.records.length
    if (limit <= 0) return []

    const out = []
    for (let i = this.records.length - 1; i >= 0 && out.length < limit; i--) {
      const record = this.records[i].record
      if (matchesOptions(record, options)) out.push(record)
    }
    out.reverse()
    return out
  }

  find (predicate) {
    for (let i = this.records.length - 1; i >= 0; i--) {
      const record = this.records[i].record
      if (predicate(record)) return record
    }
    return null
  }

  lastMarker () {
    return this.find(record => record.type === 'marker')
  }

  markers () {
    return this.records.map(entry => entry.record).filter(record => record.type === 'marker')
  }

  toArray () {
    return this.records.map(entry => entry.record)
  }

  clear () {
    this.records = []
    this.bytes = 0
  }

  get count () {
    return this.records.length
  }
}

module.exports = { RingBuffer, matchesOptions }
