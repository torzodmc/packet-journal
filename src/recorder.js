'use strict'

const { EventEmitter } = require('node:events')
const { JournalWriter } = require('./writer')
const { PacketFilter } = require('./filters')
const { createRedactor } = require('./redactor')
const { encodePayload } = require('./serializer')
const { RingBuffer } = require('./ring')
const { ulid } = require('./ulid')
const {
  PacketJournalError,
  ConfigError,
  AlreadyAttachedError,
  ProtocolUnknownError
} = require('./errors')
const {
  SCHEMA_VERSION,
  makeHeader
} = require('./format')

const DEFAULTS = {
  outDir: '.',
  filePrefix: 'journal',
  maxPayloadBytes: 256 * 1024,
  truncatePreviewBytes: 8192,
  maxDepth: 32,
  maxArrayLength: 10000,
  maxStringLength: 1024 * 1024,
  maxBufferBytes: 256 * 1024,
  ringSize: 200,
  ringMaxBytes: 8 * 1024 * 1024,
  maxQueueBytes: 32 * 1024 * 1024,
  flush: { intervalMs: 250, fsyncIntervalMs: 2000 },
  rotation: {
    maxFileBytes: 64 * 1024 * 1024,
    maxRecords: null,
    maxDurationMs: null,
    gzip: true,
    gzipLevel: 6
  },
  captureRawWrites: true,
  closeOnClientEnd: true,
  allowUnknownProtocol: false,
  silent: false
}

function normalizeOptions (options) {
  const out = {
    ...DEFAULTS,
    ...options,
    flush: { ...DEFAULTS.flush, ...(options.flush || {}) },
    rotation: { ...DEFAULTS.rotation, ...(options.rotation || {}) },
    filter: { ...(options.filter || {}) }
  }

  if (typeof out.outDir !== 'string' || out.outDir.length === 0) {
    throw new ConfigError('outDir must be a non-empty string')
  }
  if (typeof out.filePrefix !== 'string' || out.filePrefix.length === 0) {
    throw new ConfigError('filePrefix must be a non-empty string')
  }
  for (const key of ['maxPayloadBytes', 'truncatePreviewBytes', 'maxDepth', 'maxArrayLength', 'maxStringLength', 'maxBufferBytes', 'sampleRate']) {
    if (out[key] !== undefined && (!Number.isFinite(out[key]) || out[key] < 0)) {
      throw new ConfigError(`${key} must be a non-negative number`)
    }
  }
  if (out.maxPayloadBytes <= 0) throw new ConfigError('maxPayloadBytes must be greater than zero')
  if (out.truncatePreviewBytes > out.maxPayloadBytes) {
    out.truncatePreviewBytes = out.maxPayloadBytes
  }
  if (!Number.isFinite(out.ringSize) || out.ringSize < 0) throw new ConfigError('ringSize must be >= 0')
  if (!Number.isFinite(out.ringMaxBytes) || out.ringMaxBytes < 0) throw new ConfigError('ringMaxBytes must be >= 0')
  if (!Number.isFinite(out.maxQueueBytes) || out.maxQueueBytes <= 0) throw new ConfigError('maxQueueBytes must be > 0')
  if (!Number.isFinite(out.flush.intervalMs) || out.flush.intervalMs <= 0) throw new ConfigError('flush.intervalMs must be > 0')
  if (!Number.isFinite(out.flush.fsyncIntervalMs) || out.flush.fsyncIntervalMs < 0) throw new ConfigError('flush.fsyncIntervalMs must be >= 0')
  if (out.rotation.maxFileBytes !== null && (!Number.isFinite(out.rotation.maxFileBytes) || out.rotation.maxFileBytes < 0)) {
    throw new ConfigError('rotation.maxFileBytes must be >= 0 or null')
  }
  if (out.rotation.maxRecords !== null && (!Number.isFinite(out.rotation.maxRecords) || out.rotation.maxRecords < 0)) {
    throw new ConfigError('rotation.maxRecords must be >= 0 or null')
  }
  if (out.rotation.maxDurationMs !== null && (!Number.isFinite(out.rotation.maxDurationMs) || out.rotation.maxDurationMs < 0)) {
    throw new ConfigError('rotation.maxDurationMs must be >= 0 or null')
  }
  if (![0, 1, 2, 3, 4, 5, 6, 7, 8, 9].includes(out.rotation.gzipLevel)) {
    throw new ConfigError('rotation.gzipLevel must be between 0 and 9')
  }
  if (out.redaction === undefined) out.redaction = 'default'
  return out
}

function isWritable (client) {
  return !!(client && client.serializer && client.serializer.writable)
}

function readVarInt (buffer, offset = 0) {
  let value = 0
  let shift = 0
  let index = offset
  while (index < buffer.length && shift < 35) {
    const byte = buffer[index++]
    value |= (byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, size: index - offset }
    shift += 7
  }
  return null
}

function parseBrand (data) {
  if (typeof data === 'string') return data
  if (!Buffer.isBuffer(data)) return null
  const parsed = readVarInt(data, 0)
  if (!parsed || parsed.value < 0 || parsed.size + parsed.value > data.length) {
    // Some servers/proxies send an unhyphenated brand without a length.
    if (data.length > 0 && data.length <= 64) return data.toString('utf8')
    return null
  }
  return data.subarray(parsed.size, parsed.size + parsed.value).toString('utf8')
}

function utcIso () {
  return new Date().toISOString()
}

class Recorder extends EventEmitter {
  constructor (options = {}) {
    super()

    this.options = normalizeOptions(options)
    this.sessionId = options.sessionId ?? ulid()
    this.ring = new RingBuffer({
      size: this.options.ringSize,
      maxBytes: this.options.ringMaxBytes
    })
    this.filter = new PacketFilter(this.options.filter)
    this.redactor = createRedactor(this.options.redaction)

    this.seq = 0
    this.startMonoNs = null
    this.startedWall = null
    this.client = null
    this.writer = null
    this.attached = false
    this.closed = false
    this.attachPoint = null
    this.closingPromise = null
    this.metadata = {
      protocolVersion: options.protocolVersion ?? null,
      minecraftVersion: options.minecraftVersion ?? null,
      username: options.username ?? null,
      clientBrand: options.clientBrand ?? null,
      server: options.server ? { ...options.server } : { host: null, port: null }
    }

    this.counters = {
      seen: 0,
      captured: 0,
      filtered: 0,
      sampled: 0,
      markers: 0,
      errors: 0,
      dropped: 0,
      truncated: 0,
      redacted: 0,
      in: 0,
      out: 0
    }

    this._originalWrite = null
    this._originalWriteRaw = null
    this._patchedWrite = null
    this._patchedWriteRaw = null
    this._inboundListener = null
    this._endListener = null
    this._connectListener = null
    this._inboundBundleActive = false
    this._inboundBundleId = null
    this._outboundBundleActive = false
    this._outboundBundleId = null
    this._bundleCounter = 0
    this._errorKeys = new Set()
    this._lastSessionInfo = null

    if (options.sessionStartWall) this.startedWall = options.sessionStartWall
  }

  attach (client) {
    if (this.attached) throw new AlreadyAttachedError()
    if (this.closed) throw new PacketJournalError('This recorder is closed', 'ERR_PACKET_JOURNAL_CLOSED')
    if (!client || typeof client.on !== 'function') {
      throw new TypeError('attach() needs a minecraft-protocol client')
    }

    const metadata = this.resolveMetadata(client)
    if (metadata.protocolVersion === null && !this.options.allowUnknownProtocol) {
      throw new ProtocolUnknownError(
        'Could not determine protocolVersion; pass options.protocolVersion or set allowUnknownProtocol'
      )
    }

    this.client = client
    this.metadata = metadata
    this.attachPoint = this.client.state && this.client.state !== 'handshaking'
      ? 'mid-session'
      : 'pre-login'
    this.startedWall = this.startedWall ?? Date.now()
    this.startMonoNs = process.hrtime.bigint()

    try {
      this.writer = new JournalWriter({
        outDir: this.options.outDir,
        filePrefix: this.options.filePrefix,
        sessionId: this.sessionId,
        rotation: this.options.rotation,
        flush: this.options.flush,
        maxQueueBytes: this.options.maxQueueBytes,
        headerFactory: index => this.makeHeader(index),
        footerFactory: info => this.makeFooter(info),
        onDrop: drop => this.onWriterDrop(drop),
        onError: err => this.reportError(err),
        silent: this.options.silent
      })
    } catch (err) {
      this.client = null
      this.writer = null
      throw err
    }

    this._inboundListener = (data, meta) => this.onInbound(data, meta)
    client.on('packet', this._inboundListener)

    if (!this.options.server && !client.socket && typeof client.once === 'function') {
      this._connectListener = () => {
        this._connectListener = null
        if (!this.client || !this.client.socket) return
        const socket = this.client.socket
        if (socket.remoteAddress && socket.remotePort) {
          this.emitSessionInfo({
            server: { host: socket.remoteAddress, port: socket.remotePort }
          })
        }
      }
      client.once('connect', this._connectListener)
    }

    this.patchOutbound(client)

    if (this.options.closeOnClientEnd) {
      this._endListener = reason => {
        this.close('client_end').catch(err => this.reportError(err))
      }
      client.once('end', this._endListener)
    }

    this.attached = true
    this.emit('attach', client)
    return this
  }

  resolveMetadata (client) {
    const opts = client.options || {}
    let protocolVersion = this.options.protocolVersion ?? opts.protocolVersion ?? client.protocolVersion ?? null
    if (protocolVersion === null && client.version) {
      try {
        const md = require('minecraft-data')(client.version)
        protocolVersion = md?.version?.version ?? null
      } catch {}
    }

    let minecraftVersion = this.options.minecraftVersion ?? (typeof client.version === 'string' ? client.version : null)
    if (!minecraftVersion && opts.version && typeof opts.version === 'string') {
      minecraftVersion = opts.version
    }

    const username = this.options.username ?? opts.username ?? client.username ?? null

    let clientBrand = this.options.clientBrand ?? opts.brand ?? client.brand ?? null

    let server = this.options.server ? { ...this.options.server } : null
    if (!server) {
      server = {
        host: opts.host ?? client.socket?.remoteAddress ?? null,
        port: opts.port ?? client.socket?.remotePort ?? null
      }
    }

    const state = client.state
    const attachPoint = state && state !== 'handshaking' ? 'mid-session' : 'pre-login'

    return {
      protocolVersion,
      minecraftVersion,
      username,
      clientBrand,
      server
    }
  }

  patchOutbound (client) {
    if (typeof client.write === 'function') {
      this._originalWrite = client.write
      const recorder = this
      const patched = function journalWrite (name, params) {
        const writable = isWritable(client)
        const result = recorder._originalWrite.apply(this, arguments)
        if (writable) recorder.captureOutbound(name, params)
        return result
      }
      patched.__packetJournalPatched = true
      this._patchedWrite = patched
      client.write = patched
    }

    if (typeof client.writeRaw === 'function') {
      this._originalWriteRaw = client.writeRaw
      const recorder = this
      const patchedRaw = function journalWriteRaw (buffer) {
        const stream = client.compressor == null ? client.framer : client.compressor
        const writable = !!(stream && stream.writable)
        const result = recorder._originalWriteRaw.apply(this, arguments)
        if (writable && recorder.options.captureRawWrites) recorder.captureRaw(buffer)
        return result
      }
      patchedRaw.__packetJournalPatched = true
      this._patchedWriteRaw = patchedRaw
      client.writeRaw = patchedRaw
    }
  }

  detach () {
    if (!this.attached) return this

    if (this.client && this._inboundListener) {
      this.client.removeListener('packet', this._inboundListener)
    }
    if (this.client && this._endListener) {
      this.client.removeListener('end', this._endListener)
    }
    if (this.client && this._connectListener) {
      this.client.removeListener('connect', this._connectListener)
    }
    if (this.client && this._patchedWrite && this.client.write === this._patchedWrite) {
      this.client.write = this._originalWrite
    }
    if (this.client && this._patchedWriteRaw && this.client.writeRaw === this._patchedWriteRaw) {
      this.client.writeRaw = this._originalWriteRaw
    }

    this._inboundListener = null
    this._endListener = null
    this._connectListener = null
    this._patchedWrite = null
    this._patchedWriteRaw = null
    this._inboundBundleActive = false
    this._inboundBundleId = null
    this._outboundBundleActive = false
    this._outboundBundleId = null
    this.attached = false
    this.emit('detach')
    return this
  }

  async close (reason = 'close') {
    if (this.closed && !this.closingPromise) return this.stats()
    if (this.closingPromise) return this.closingPromise

    this.closingPromise = (async () => {
      this.detach()
      let result = this.stats()
      if (this.writer) {
        try {
          result = await this.writer.close(reason)
        } catch (err) {
          this.reportError(err)
        }
      }
      this.closed = true
      this.emit('close', reason)
      return result
    })()

    return this.closingPromise
  }

  onInbound (data, meta) {
    if (!this.attached || this.closed) return
    try {
      const info = {
        direction: 'in',
        state: meta?.state ?? this.client?.state ?? 'unknown',
        name: meta?.name ?? null,
        id: meta?.id
      }
      this.counters.seen++
      const verdict = this.filter.check(info)
      if (!verdict.accepted) {
        if (verdict.reason === 'sample') this.counters.sampled++
        else this.counters.filtered++
        return
      }

      const bundle = this.trackInboundBundle(info.name)
      this.capturePacket(info, data, { id: meta?.id, bundle })
    } catch (err) {
      this.reportError(err)
    }
  }

  trackInboundBundle (name) {
    if (name === 'bundle_delimiter') {
      if (!this._inboundBundleActive) {
        this._inboundBundleActive = true
        this._inboundBundleId = ++this._bundleCounter
        return { id: this._inboundBundleId, boundary: 'start' }
      }
      const id = this._inboundBundleId
      this._inboundBundleActive = false
      this._inboundBundleId = null
      return { id, boundary: 'end' }
    }

    if (this._inboundBundleActive) return { id: this._inboundBundleId }
    return null
  }

  trackOutboundBundle (name) {
    if (name === 'bundle_delimiter') {
      if (!this._outboundBundleActive) {
        this._outboundBundleActive = true
        this._outboundBundleId = ++this._bundleCounter
        return { id: this._outboundBundleId, boundary: 'start' }
      }
      const id = this._outboundBundleId
      this._outboundBundleActive = false
      this._outboundBundleId = null
      return { id, boundary: 'end' }
    }

    if (this._outboundBundleActive) return { id: this._outboundBundleId }
    return null
  }

  captureOutbound (name, params) {
    if (!this.attached || this.closed) return
    try {
      const info = {
        direction: 'out',
        state: this.client?.state ?? 'unknown',
        name
      }
      this.counters.seen++
      const verdict = this.filter.check(info)
      if (!verdict.accepted) {
        if (verdict.reason === 'sample') this.counters.sampled++
        else this.counters.filtered++
        return
      }

      const bundle = this.trackOutboundBundle(name)
      this.capturePacket(info, params, { bundle })

      if (name === 'custom_payload' && params && params.channel === 'minecraft:brand') {
        const brand = parseBrand(params.data)
        if (brand && brand !== this.metadata.clientBrand) {
          this.emitSessionInfo({ clientBrand: brand })
        }
      }
    } catch (err) {
      this.reportError(err)
    }
  }

  captureRaw (buffer) {
    if (!this.attached || this.closed) return
    try {
      const info = {
        direction: 'out',
        state: this.client?.state ?? 'unknown',
        name: null
      }
      this.counters.seen++
      const verdict = this.filter.check(info)
      if (!verdict.accepted) {
        if (verdict.reason === 'sample') this.counters.sampled++
        else this.counters.filtered++
        return
      }

      const encoded = encodePayload(buffer, this.payloadOptions())
      const record = this.nextBase('raw')
      record.dir = 'out'
      record.state = info.state
      record.payload = encoded.payload
      record.bytes = encoded.bytes
      record.replayable = false
      if (encoded.truncated) {
        record.truncated = true
        record.truncationReasons = encoded.reasons
        this.counters.truncated++
      }
      this.counters.captured++
      this.counters.out++
      this.emitRecord(record)
    } catch (err) {
      this.reportError(err)
    }
  }

  capturePacket (info, data, extras = {}) {
    const encoded = encodePayload(data, this.payloadOptions())
    const redaction = this.redactor.redact(info.name, info.direction, info.state, encoded.payload)

    let payload = redaction.payload
    let payloadJson = JSON.stringify(payload)
    let payloadBytes = Buffer.byteLength(payloadJson)
    let truncated = encoded.truncated
    const reasons = encoded.reasons.slice()

    // Re-apply the cap after redaction (redaction normally shrinks, but a
    // custom rule can expand a value).
    if (payloadBytes > this.options.maxPayloadBytes) {
      payload = {
        $truncated: true,
        bytes: payloadBytes,
        head: payloadJson.slice(0, this.options.truncatePreviewBytes)
      }
      payloadBytes = Buffer.byteLength(JSON.stringify(payload))
      truncated = true
      if (!reasons.includes('payload')) reasons.push('payload')
    }

    const record = this.nextBase('packet')
    record.dir = info.direction
    record.state = info.state
    record.name = info.name ?? 'unknown'
    if (info.id !== undefined) record.id = info.id
    if (extras.bundle) {
      record.bundle = extras.bundle.id
      if (extras.bundle.boundary) record.bundleBoundary = extras.bundle.boundary
    }
    record.payload = payload
    record.bytes = payloadBytes
    if (truncated) {
      record.truncated = true
      record.truncationReasons = reasons
      record.replayable = false
      this.counters.truncated++
    }
    if (redaction.redacted.length > 0) {
      record.redacted = redaction.redacted
      record.replayable = false
      this.counters.redacted++
    }

    this.counters.captured++
    if (info.direction === 'in') this.counters.in++
    else this.counters.out++
    this.emitRecord(record)
  }

  mark (label, data = {}) {
    if (!this.attached) throw new PacketJournalError('Cannot mark before attach()', 'ERR_PACKET_JOURNAL_NOT_ATTACHED')
    if (this.closed) throw new PacketJournalError('Cannot mark a closed recorder', 'ERR_PACKET_JOURNAL_CLOSED')
    if (typeof label !== 'string' || label.length === 0) {
      throw new TypeError('mark(label, data) needs a non-empty label')
    }

    const encoded = encodePayload(data, this.payloadOptions())
    const redaction = this.redactor.redact('marker', 'in', this.client?.state ?? 'unknown', encoded.payload)
    let payload = redaction.payload
    let payloadJson = JSON.stringify(payload)
    let payloadBytes = Buffer.byteLength(payloadJson)
    let truncated = encoded.truncated

    if (payloadBytes > this.options.maxPayloadBytes) {
      payload = {
        $truncated: true,
        bytes: payloadBytes,
        head: payloadJson.slice(0, this.options.truncatePreviewBytes)
      }
      payloadBytes = Buffer.byteLength(JSON.stringify(payload))
      truncated = true
    }

    const record = this.nextBase('marker')
    record.label = label
    record.data = payload
    record.bytes = payloadBytes
    if (truncated) {
      record.truncated = true
      this.counters.truncated++
    }
    if (redaction.redacted.length > 0) {
      record.redacted = redaction.redacted
      this.counters.redacted++
    }

    this.counters.markers++
    this.emitRecord(record, 'marker')
    return record.seq
  }

  emitSessionInfo (patch) {
    if (!this.writer || this.closed) return null
    const set = {}
    for (const [key, value] of Object.entries(patch)) {
      if (value !== undefined && this.metadata[key] !== value) {
        set[key] = value
        this.metadata[key] = value
      }
    }
    if (Object.keys(set).length === 0) return null

    const record = this.nextBase('session_info')
    record.set = set
    this.emitRecord(record, 'session_info')
    this._lastSessionInfo = set
    return record
  }

  onWriterDrop (drop) {
    this.counters.dropped += drop.count
    try {
      const record = this.nextBase('drop')
      record.count = drop.count
      record.reason = drop.reason
      record.windowMs = this.options.flush.intervalMs
      this.emitRecord(record, 'drop')
    } catch (err) {
      this.reportError(err)
    }
    this.emit('drop', drop)
  }

  nextBase (type) {
    const now = process.hrtime.bigint()
    const t = this.startMonoNs === null ? 0 : Number((now - this.startMonoNs) / 1000n)
    return {
      type,
      v: SCHEMA_VERSION,
      sid: this.sessionId,
      pv: this.metadata.protocolVersion ?? null,
      seq: this.seq++,
      t,
      wall: Date.now()
    }
  }

  controlBase (type) {
    const now = process.hrtime.bigint()
    const t = this.startMonoNs === null ? 0 : Number((now - this.startMonoNs) / 1000n)
    return {
      type,
      v: SCHEMA_VERSION,
      sid: this.sessionId,
      pv: this.metadata.protocolVersion ?? null,
      t,
      wall: Date.now()
    }
  }

  emitRecord (record, eventName = 'record') {
    if (!this.writer) return record
    const line = JSON.stringify(record) + '\n'
    const bytes = Buffer.byteLength(line)
    this.ring.push(record, bytes)
    this.writer.enqueue(line, bytes)
    this.emit(eventName, record)
    return record
  }

  payloadOptions () {
    return {
      maxPayloadBytes: this.options.maxPayloadBytes,
      truncatePreviewBytes: this.options.truncatePreviewBytes,
      maxDepth: this.options.maxDepth,
      maxArrayLength: this.options.maxArrayLength,
      maxStringLength: this.options.maxStringLength,
      maxBufferBytes: this.options.maxBufferBytes
    }
  }

  makeHeader (segment) {
    return makeHeader({
      sessionId: this.sessionId,
      segment,
      startedWall: this.startedWall,
      metadata: this.metadata,
      options: this.options,
      attachPoint: this.attachPoint ?? 'pre-login'
    })
  }

  makeFooter (info) {
    const record = this.controlBase('footer')
    record.segment = info.segment
    record.reason = info.reason
    record.openedAt = info.openedAt
    record.endedAt = info.endedAt
    record.segmentBytes = info.bytes
    record.segmentRecords = info.records
    record.file = info.file
    record.counts = {
      ...this.counters,
      dropped: this.writer ? this.writer.dropped : this.counters.dropped,
      captured: this.counters.captured,
      written: this.writer
        ? this.writer.segments.reduce((sum, s) => sum + s.records, 0) +
          (this.writer.current ? this.writer.current.records : 0)
        : 0
    }
    record.segments = this.writer
      ? this.writer.segments.map(s => ({
          index: s.index,
          file: s.file,
          gzFile: s.gzFile,
          records: s.records,
          bytes: s.bytes,
          compressed: s.compressed
        }))
      : []
    return record
  }

  reportError (err) {
    this.counters.errors++
    try {
      if (this.listenerCount('error') > 0) {
        this.emit('error', err)
      } else if (!this.options.silent) {
        const key = err && (err.code || err.message) ? String(err.code || err.message) : 'unknown'
        if (!this._errorKeys.has(key)) {
          this._errorKeys.add(key)
          console.error('[packet-journal]', err && err.message ? err.message : err)
        }
      }
    } catch {}
  }

  recent (options = {}) {
    return this.ring.recent(options)
  }

  find (predicate) {
    return this.ring.find(predicate)
  }

  lastMarker () {
    return this.ring.lastMarker()
  }

  flushNow () {
    return this.writer ? this.writer.flushNow() : Promise.resolve()
  }

  stats () {
    const writer = this.writer ? this.writer.stats : null
    return {
      sessionId: this.sessionId,
      protocolVersion: this.metadata.protocolVersion,
      minecraftVersion: this.metadata.minecraftVersion,
      attached: this.attached,
      closed: this.closed,
      startedWall: this.startedWall,
      counters: { ...this.counters, dropped: writer ? writer.dropped : this.counters.dropped },
      ring: {
        records: this.ring.count,
        bytes: this.ring.bytes
      },
      writer,
      files: writer ? writer.files : []
    }
  }
}

module.exports = { Recorder, DEFAULTS, normalizeOptions, parseBrand, utcIso }
