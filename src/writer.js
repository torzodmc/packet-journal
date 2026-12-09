'use strict'

const fs = require('node:fs')
const fsp = require('node:fs/promises')
const path = require('node:path')
const zlib = require('node:zlib')
const { pipeline } = require('node:stream/promises')

const MAX_BATCH_BYTES = 1024 * 1024

const activeWriters = new Set()
let exitHookInstalled = false

function installExitHook () {
  if (exitHookInstalled) return
  exitHookInstalled = true
  process.on('exit', () => {
    for (const writer of Array.from(activeWriters)) {
      try {
        writer._flushSyncOnExit()
      } catch {
        // Exiting anyway; never throw from the exit hook.
      }
    }
  })
}

function utcStamp (date = new Date()) {
  const iso = date.toISOString()
  return iso.slice(0, 19).replace(/[-:]/g, '').replace('T', 'T') + 'Z'
}

function writeAllSync (fd, buffer) {
  let offset = 0
  while (offset < buffer.length) {
    const written = fs.writeSync(fd, buffer, offset, buffer.length - offset)
    if (written <= 0) throw new Error('Failed to write journal data')
    offset += written
  }
}

function fsyncAsync (fd) {
  return new Promise((resolve, reject) => {
    fs.fsync(fd, err => (err ? reject(err) : resolve()))
  })
}

function writeAsync (fd, buffer) {
  return new Promise((resolve, reject) => {
    let offset = 0
    function next () {
      fs.write(fd, buffer, offset, buffer.length - offset, null, (err, written) => {
        if (err) return reject(err)
        if (written <= 0) return reject(new Error('Failed to write journal data'))
        offset += written
        if (offset < buffer.length) next()
        else resolve()
      })
    }
    next()
  })
}

class JournalWriter {
  constructor ({
    outDir = '.',
    filePrefix = 'journal',
    sessionId,
    rotation = {},
    flush = {},
    maxQueueBytes = 32 * 1024 * 1024,
    headerFactory,
    footerFactory,
    onDrop = null,
    onError = null,
    silent = false
  }) {
    if (typeof headerFactory !== 'function') throw new Error('headerFactory is required')
    if (typeof footerFactory !== 'function') throw new Error('footerFactory is required')

    this.outDir = outDir
    this.filePrefix = filePrefix
    this.sessionId = sessionId
    this.rotation = {
      maxFileBytes: rotation.maxFileBytes ?? 64 * 1024 * 1024,
      maxRecords: rotation.maxRecords ?? null,
      maxDurationMs: rotation.maxDurationMs ?? null,
      gzip: rotation.gzip ?? true,
      gzipLevel: rotation.gzipLevel ?? 6
    }
    this.flushIntervalMs = flush.intervalMs ?? 250
    this.fsyncIntervalMs = flush.fsyncIntervalMs ?? 2000
    this.maxQueueBytes = maxQueueBytes
    this.headerFactory = headerFactory
    this.footerFactory = footerFactory
    this.onDrop = onDrop
    this.onError = onError
    this.silent = silent

    this.baseName = `${filePrefix}-${utcStamp()}-${sessionId.slice(-8)}`
    this.segments = []
    this.segmentIndex = 0
    this.current = null
    this.queue = []
    this.queuedBytes = 0
    this.pumping = false
    this.pumpScheduled = false
    this.accepting = true
    this.closed = false
    this.closing = null
    this.failed = false
    this.dirty = false
    this.lastFsync = 0
    this.fsyncInFlight = false
    this.dropped = 0
    this.pendingDropCount = 0
    this.idleWaiters = []
    this.compressionQueue = []
    this.compressionRunning = false
    this.compressionWaiters = []

    fs.mkdirSync(outDir, { recursive: true })
    this.openSegment()

    this.timer = setInterval(() => {
      if (this.queue.length > 0) this.schedulePump()
      this.fsyncIfNeeded().catch(err => this.reportError(err))
    }, Math.max(50, this.flushIntervalMs))
    this.timer.unref()

    activeWriters.add(this)
    installExitHook()
  }

  get currentFile () {
    return this.current ? this.current.file : null
  }

  get files () {
    return this.segments.map(segment => segment.compressed && segment.gzFile ? segment.gzFile : segment.file)
  }

  get stats () {
    return {
      sessionId: this.sessionId,
      baseName: this.baseName,
      outDir: this.outDir,
      currentFile: this.currentFile,
      files: this.files,
      segments: this.segments.slice(),
      queuedBytes: this.queuedBytes,
      queuedRecords: this.queue.length,
      dropped: this.dropped,
      failed: this.failed,
      closed: this.closed
    }
  }

  openSegment () {
    const index = this.segmentIndex++
    const file = path.join(
      this.outDir,
      `${this.baseName}.part-${String(index + 1).padStart(4, '0')}.ndjson`
    )
    const fd = fs.openSync(file, 'a', 0o600)
    const header = this.headerFactory(index)
    const headerLine = Buffer.from(JSON.stringify(header) + '\n', 'utf8')

    try {
      writeAllSync(fd, headerLine)
    } catch (err) {
      try { fs.closeSync(fd) } catch {}
      throw err
    }

    this.current = {
      index,
      file,
      fd,
      bytes: headerLine.length,
      records: 0,
      openedAt: Date.now(),
      headerBytes: headerLine.length
    }

    return this.current
  }

  enqueue (line, bytes = null) {
    if (!this.accepting || this.closed) return false
    const measured = bytes ?? Buffer.byteLength(line)
    if (this.maxQueueBytes > 0 && this.queuedBytes + measured > this.maxQueueBytes) {
      this.dropped++
      this.pendingDropCount++
      return false
    }
    this.queue.push({ line, bytes: measured })
    this.queuedBytes += measured
    this.schedulePump()
    return true
  }

  schedulePump () {
    if (this.pumpScheduled || this.pumping || this.queue.length === 0) return
    this.pumpScheduled = true
    setImmediate(() => {
      this.pumpScheduled = false
      this.pump().catch(err => this.reportError(err))
    })
  }

  async pump () {
    if (this.pumping) return
    this.pumping = true

    try {
      while (this.queue.length > 0) {
        if (!this.current) this.openSegment()
        if (this.shouldRotate()) {
          await this.rotate('rotate')
          continue
        }

        const maxRecords = this.rotation.maxRecords > 0 ? this.rotation.maxRecords : Infinity
        const maxFileBytes = this.rotation.maxFileBytes > 0 ? this.rotation.maxFileBytes : Infinity

        let count = 0
        let batchBytes = 0
        while (count < this.queue.length) {
          const item = this.queue[count]
          if (count > 0 && batchBytes + item.bytes > MAX_BATCH_BYTES) break
          if (this.current.records + count >= maxRecords) break
          if (count > 0 && this.current.bytes + batchBytes + item.bytes > maxFileBytes) break
          batchBytes += item.bytes
          count++
          if (this.current.records + count >= maxRecords) break
        }

        if (count === 0) count = 1
        const items = this.queue.splice(0, count)
        const actualBytes = items.reduce((sum, item) => sum + item.bytes, 0)
        this.queuedBytes -= actualBytes

        const buffer = Buffer.from(items.map(item => item.line).join(''), 'utf8')
        await writeAsync(this.current.fd, buffer)
        this.current.bytes += buffer.length
        this.current.records += items.length
        this.dirty = true

        if (this.shouldRotate()) {
          await this.rotate('rotate')
        }

        await this.fsyncIfNeeded()
        this.maybeFlushDropNotice()
      }
    } finally {
      this.pumping = false
      if (this.queue.length > 0) {
        this.schedulePump()
      } else {
        this.resolveIdleWaiters()
      }
    }
  }

  shouldRotate () {
    if (!this.current || this.current.records === 0) return false
    const { maxFileBytes, maxRecords, maxDurationMs } = this.rotation
    if (maxFileBytes > 0 && this.current.bytes >= maxFileBytes) return true
    if (maxRecords > 0 && this.current.records >= maxRecords) return true
    if (maxDurationMs > 0 && Date.now() - this.current.openedAt >= maxDurationMs) return true
    return false
  }

  async rotate (reason = 'rotate') {
    if (!this.current) return
    await this.closeCurrent(reason, false)
    this.openSegment()
    this.dirty = true
  }

  async closeCurrent (reason, final = false) {
    if (!this.current) return

    const segment = this.current
    const endedAt = Date.now()
    let footerLine = ''
    try {
      const footer = this.footerFactory({
        segment: segment.index,
        reason,
        bytes: segment.bytes,
        records: segment.records,
        openedAt: segment.openedAt,
        endedAt,
        file: segment.file
      })
      footerLine = JSON.stringify(footer) + '\n'
      const buffer = Buffer.from(footerLine, 'utf8')
      await writeAsync(segment.fd, buffer)
      segment.bytes += buffer.length
    } catch (err) {
      this.reportError(err)
    }

    try {
      await fsyncAsync(segment.fd)
    } catch (err) {
      this.reportError(err)
    }

    try {
      fs.closeSync(segment.fd)
    } catch (err) {
      this.reportError(err)
    }

    const info = {
      index: segment.index,
      file: segment.file,
      gzFile: this.rotation.gzip ? segment.file + '.gz' : null,
      bytes: segment.bytes,
      records: segment.records,
      openedAt: segment.openedAt,
      endedAt,
      compressed: false
    }
    this.segments.push(info)
    this.current = null
    this.dirty = true

    if (this.rotation.gzip) this.scheduleCompression(info)
    if (final) this.resolveIdleWaiters()
    return info
  }

  scheduleCompression (segment) {
    this.compressionQueue.push(segment)
    if (!this.compressionRunning) {
      this.compressionRunning = true
      setImmediate(() => this.runCompression().catch(err => this.reportError(err)))
    }
  }

  async runCompression () {
    while (this.compressionQueue.length > 0) {
      const segment = this.compressionQueue.shift()
      const tmp = segment.gzFile + '.tmp'
      try {
        try { await fsp.unlink(tmp) } catch {}
        await pipeline(
          fs.createReadStream(segment.file),
          zlib.createGzip({ level: this.rotation.gzipLevel }),
          fs.createWriteStream(tmp, { mode: 0o600 })
        )
        await fsp.rename(tmp, segment.gzFile)
        await fsp.unlink(segment.file)
        segment.compressed = true
      } catch (err) {
        try { await fsp.unlink(tmp) } catch {}
        this.reportError(err)
      }
    }
    this.compressionRunning = false
    if (this.compressionQueue.length > 0) {
      this.compressionRunning = true
      setImmediate(() => this.runCompression().catch(err => this.reportError(err)))
      return
    }
    const waiters = this.compressionWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  waitForCompression () {
    if (!this.compressionRunning && this.compressionQueue.length === 0) return Promise.resolve()
    return new Promise(resolve => this.compressionWaiters.push(resolve))
  }

  async fsyncIfNeeded (force = false) {
    if (!this.dirty || !this.current || this.fsyncInFlight) return
    if (!force && Date.now() - this.lastFsync < this.fsyncIntervalMs) return
    this.fsyncInFlight = true
    try {
      await fsyncAsync(this.current.fd)
      this.lastFsync = Date.now()
      this.dirty = false
    } finally {
      this.fsyncInFlight = false
    }
  }

  maybeFlushDropNotice () {
    if (this.pendingDropCount === 0 || !this.onDrop) return
    if (this.queuedBytes > this.maxQueueBytes / 2) return
    const count = this.pendingDropCount
    this.pendingDropCount = 0
    try {
      this.onDrop({ count, reason: 'backpressure' })
    } catch (err) {
      this.reportError(err)
    }
  }

  resolveIdleWaiters () {
    if (this.pumping || this.queue.length > 0) return
    const waiters = this.idleWaiters.splice(0)
    for (const resolve of waiters) resolve()
  }

  waitIdle () {
    if (!this.pumping && this.queue.length === 0) return Promise.resolve()
    return new Promise(resolve => this.idleWaiters.push(resolve))
  }

  async flushNow () {
    if (this.closed) return
    this.schedulePump()
    await this.waitIdle()
    await this.fsyncIfNeeded(true)
    this.maybeFlushDropNotice()
  }

  async close (reason = 'close') {
    if (this.closing) return this.closing
    this.closing = (async () => {
      this.accepting = false
      this.schedulePump()
      await this.waitIdle()
      await this.closeCurrent(reason, true)
      await this.waitForCompression()
      this.closed = true
      this.accepting = false
      clearInterval(this.timer)
      activeWriters.delete(this)
      return this.stats
    })()
    return this.closing
  }

  reportError (err) {
    this.failed = true
    if (this.onError) {
      try { this.onError(err) } catch {}
    } else if (!this.silent) {
      console.error('[packet-journal]', err && err.message ? err.message : err)
    }
  }

  _flushSyncOnExit () {
    if (this.closed) return
    const segment = this.current
    if (!segment) return

    try {
      if (this.queue.length > 0) {
        const buffer = Buffer.from(this.queue.map(item => item.line).join(''), 'utf8')
        writeAllSync(segment.fd, buffer)
        segment.bytes += buffer.length
        segment.records += this.queue.length
        this.queue = []
        this.queuedBytes = 0
      }

      try {
        const footer = this.footerFactory({
          segment: segment.index,
          reason: 'process_exit',
          bytes: segment.bytes,
          records: segment.records,
          openedAt: segment.openedAt,
          endedAt: Date.now(),
          file: segment.file
        })
        const buffer = Buffer.from(JSON.stringify(footer) + '\n', 'utf8')
        writeAllSync(segment.fd, buffer)
        segment.bytes += buffer.length
      } catch (err) {
        this.reportError(err)
      }

      fs.fsyncSync(segment.fd)
      fs.closeSync(segment.fd)
      this.current = null
      this.closed = true
      this.accepting = false
      activeWriters.delete(this)
    } catch (err) {
      this.reportError(err)
    }
  }
}

module.exports = { JournalWriter, utcStamp }
