'use strict'

const DEFAULT_OPTIONS = {
  maxDepth: 32,
  maxArrayLength: 10000,
  maxStringLength: 1024 * 1024,
  maxObjectKeys: 10000,
  maxBufferBytes: 256 * 1024
}

function isTypedArray (value) {
  return ArrayBuffer.isView(value) && !(value instanceof DataView)
}

function isPlainObject (value) {
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function keyPath (base, key) {
  if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key)) return base + '.' + key
  return base + '[' + JSON.stringify(key) + ']'
}

function toJsonSafe (value, options = {}) {
  const cfg = { ...DEFAULT_OPTIONS, ...options }
  const state = {
    truncated: false,
    reasons: [],
    ancestors: new Map()
  }

  function mark (reason) {
    state.truncated = true
    if (!state.reasons.includes(reason)) state.reasons.push(reason)
  }

  function walk (current, depth, path) {
    if (current === null) return null

    switch (typeof current) {
      case 'string':
        if (current.length > cfg.maxStringLength) {
          mark('string')
          return {
            $type: 'truncated-string',
            length: current.length,
            value: current.slice(0, cfg.maxStringLength)
          }
        }
        return current

      case 'boolean':
        return current

      case 'number':
        if (Number.isNaN(current)) return { $type: 'number', value: 'NaN' }
        if (current === Infinity) return { $type: 'number', value: 'Infinity' }
        if (current === -Infinity) return { $type: 'number', value: '-Infinity' }
        if (Object.is(current, -0)) return { $type: 'number', value: '-0' }
        return current

      case 'bigint':
        return { $type: 'bigint', value: current.toString() }

      case 'undefined':
        return { $type: 'undefined' }

      case 'function':
      case 'symbol':
        return { $type: 'unsupported', kind: typeof current }

      default:
        break
    }

    if (Buffer.isBuffer(current) || isTypedArray(current)) {
      const buffer = Buffer.isBuffer(current)
        ? current
        : Buffer.from(current.buffer, current.byteOffset, current.byteLength)

      if (buffer.byteLength > cfg.maxBufferBytes) {
        mark('buffer')
        return {
          $type: 'truncated-buffer',
          bytes: buffer.byteLength,
          head: buffer.subarray(0, cfg.maxBufferBytes).toString('base64')
        }
      }

      return { $type: 'buffer', encoding: 'base64', data: buffer.toString('base64') }
    }

    if (current instanceof Date) {
      return { $type: 'date', value: current.toISOString() }
    }

    if (Array.isArray(current)) {
      if (depth >= cfg.maxDepth) {
        mark('depth')
        return { $type: 'truncated', reason: 'depth', path }
      }

      const existing = state.ancestors.get(current)
      if (existing !== undefined) return { $type: 'ref', path: existing }

      state.ancestors.set(current, path)
      const out = []
      const length = Math.min(current.length, cfg.maxArrayLength)
      for (let i = 0; i < length; i++) {
        out.push(walk(current[i], depth + 1, path + '[' + i + ']'))
      }
      if (current.length > length) {
        mark('array')
        out.push({ $type: 'truncated', reason: 'array', length: current.length })
      }
      state.ancestors.delete(current)
      return out
    }

    if (current instanceof Map) {
      if (depth >= cfg.maxDepth) {
        mark('depth')
        return { $type: 'truncated', reason: 'depth', path }
      }
      const existing = state.ancestors.get(current)
      if (existing !== undefined) return { $type: 'ref', path: existing }

      state.ancestors.set(current, path)
      const entries = []
      let index = 0
      for (const [k, v] of current) {
        if (index >= cfg.maxArrayLength) {
          mark('map')
          entries.push({ $type: 'truncated', reason: 'map', length: current.size })
          break
        }
        entries.push([
          walk(k, depth + 1, path + '.map[' + index + '][0]'),
          walk(v, depth + 1, path + '.map[' + index + '][1]')
        ])
        index++
      }
      state.ancestors.delete(current)
      return { $type: 'map', entries }
    }

    if (current instanceof Set) {
      if (depth >= cfg.maxDepth) {
        mark('depth')
        return { $type: 'truncated', reason: 'depth', path }
      }
      const existing = state.ancestors.get(current)
      if (existing !== undefined) return { $type: 'ref', path: existing }

      state.ancestors.set(current, path)
      const values = []
      let index = 0
      for (const v of current) {
        if (index >= cfg.maxArrayLength) {
          mark('set')
          values.push({ $type: 'truncated', reason: 'set', length: current.size })
          break
        }
        values.push(walk(v, depth + 1, path + '.set[' + index + ']'))
        index++
      }
      state.ancestors.delete(current)
      return { $type: 'set', values }
    }

    if (current instanceof Error) {
      return {
        $type: 'error',
        name: current.name,
        message: current.message
      }
    }

    if (depth >= cfg.maxDepth) {
      mark('depth')
      return { $type: 'truncated', reason: 'depth', path }
    }

    const existing = state.ancestors.get(current)
    if (existing !== undefined) return { $type: 'ref', path: existing }

    state.ancestors.set(current, path)

    const out = {}
    const keys = Object.keys(current)
    const length = Math.min(keys.length, cfg.maxObjectKeys)

    // Escape user objects that happen to contain a $type key so the
    // output cannot be mistaken for one of our sentinels.
    const escape = Object.prototype.hasOwnProperty.call(current, '$type')

    for (let i = 0; i < length; i++) {
      const key = keys[i]
      let child
      try {
        child = current[key]
      } catch (err) {
        mark('getter')
        out[key] = { $type: 'error', name: 'GetterError', message: String(err && err.message) }
        continue
      }
      out[key] = walk(child, depth + 1, keyPath(path, key))
    }

    if (keys.length > length) {
      mark('object')
      if (!Object.prototype.hasOwnProperty.call(out, '$truncated')) {
        out.$truncated = { reason: 'object', keys: keys.length }
      }
    }

    state.ancestors.delete(current)

    if (escape) return { $type: 'object', value: out }
    return out
  }

  const safe = walk(value, 0, '$')
  return {
    value: safe,
    truncated: state.truncated,
    reasons: state.reasons
  }
}

function revive (input) {
  const refs = new Map()

  function resolve (path) {
    return refs.get(path)
  }

  function sentinel (value, path) {
    switch (value.$type) {
      case 'bigint':
        return BigInt(value.value)

      case 'buffer':
        return Buffer.from(value.data, value.encoding || 'base64')

      case 'number':
        if (value.value === 'NaN') return NaN
        if (value.value === 'Infinity') return Infinity
        if (value.value === '-Infinity') return -Infinity
        if (value.value === '-0') return -0
        return Number(value.value)

      case 'undefined':
        return undefined

      case 'date':
        return new Date(value.value)

      case 'ref': {
        const found = resolve(value.path)
        if (found === undefined) return { $type: 'ref', path: value.path }
        return found
      }

      case 'map': {
        const map = new Map()
        refs.set(path, map)
        const entries = value.entries || []
        for (let i = 0; i < entries.length; i++) {
          const [k, v] = entries[i]
          map.set(
            ctx(k, path + '.map[' + i + '][0]'),
            ctx(v, path + '.map[' + i + '][1]')
          )
        }
        return map
      }

      case 'set': {
        const set = new Set()
        refs.set(path, set)
        for (let i = 0; i < (value.values || []).length; i++) {
          set.add(ctx(value.values[i], path + '.set[' + i + ']'))
        }
        return set
      }

      case 'error': {
        const err = new Error(value.message)
        err.name = value.name || 'Error'
        return err
      }

      case 'object':
        // The wrapper escapes a user object whose own keys include $type.
        // Rebuild it as a literal object; only its children are revived.
        return ctxLiteral(value.value, path)

      case 'truncated':
      case 'truncated-string':
      case 'truncated-buffer':
      case 'unsupported':
        return { ...value }

      default:
        return { ...value }
    }
  }

  function ctxLiteral (value, path) {
    const out = {}
    refs.set(path, out)
    for (const key of Object.keys(value)) {
      out[key] = ctx(value[key], keyPath(path, key))
    }
    return out
  }

  function ctx (value, path) {
    if (Array.isArray(value)) {
      const out = []
      refs.set(path, out)
      for (let i = 0; i < value.length; i++) {
        out.push(ctx(value[i], path + '[' + i + ']'))
      }
      return out
    }

    if (value && typeof value === 'object') {
      if (Object.prototype.hasOwnProperty.call(value, '$type') && typeof value.$type === 'string') {
        return sentinel(value, path)
      }
      const out = {}
      refs.set(path, out)
      for (const key of Object.keys(value)) {
        out[key] = ctx(value[key], keyPath(path, key))
      }
      return out
    }

    return value
  }

  return ctx(input, '$')
}

function encodePayload (value, options = {}) {
  const { maxPayloadBytes = 256 * 1024, truncatePreviewBytes = 8192 } = options
  const safe = toJsonSafe(value, options)
  const json = JSON.stringify(safe.value)
  const bytes = Buffer.byteLength(json)

  if (bytes > maxPayloadBytes) {
    const payload = {
      $truncated: true,
      bytes,
      head: json.slice(0, truncatePreviewBytes)
    }
    return {
      payload,
      bytes: Buffer.byteLength(JSON.stringify(payload)),
      originalBytes: bytes,
      truncated: true,
      reasons: safe.reasons.concat('payload')
    }
  }

  return {
    payload: safe.value,
    bytes,
    originalBytes: bytes,
    truncated: safe.truncated,
    reasons: safe.reasons
  }
}

module.exports = {
  toJsonSafe,
  revive,
  encodePayload,
  DEFAULT_OPTIONS,
  isPlainObject
}
