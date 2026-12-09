'use strict'

const DEFAULT_REPLACEMENT = '[redacted]'

// These target the text/auth-bearing fields of packets that nmp names
// consistently across 1.20 - 26.1. Unknown/renamed packets can be added
// through custom rules without changing the recorder core.
const DEFAULT_RULES = [
  { names: ['chat', 'chat_message'], fields: ['message', 'signature'] },
  { names: ['chat_command', 'chat_command_signed'], fields: ['command', 'argumentSignatures', 'signature'] },
  {
    names: ['player_chat'],
    fields: [
      'plainMessage',
      'unsignedChatContent',
      'networkName',
      'networkTargetName',
      'previousMessages',
      'signature'
    ]
  },
  { names: ['system_chat'], fields: ['content'] },
  { names: ['profileless_chat', 'disguised_chat'], fields: ['message', 'name', 'target'] },
  { names: ['chat_session_update'], fields: ['publicKey', 'signature'] },
  { names: ['login_plugin_request', 'login_plugin_response'], fields: ['data'] },
  { names: ['encryption_begin'], fields: ['verifyToken', 'sharedSecret'] },
  { names: ['store_cookie', 'cookie_store'], fields: ['value', 'payload', 'data', 'cookies'] },
  { names: ['cookie_response'], fields: ['value'] }
]

const STRICT_RULES = [
  {
    names: ['custom_payload'],
    fields: ['data'],
    when: payload => !payload || payload.channel !== 'minecraft:brand'
  }
]

function asArray (value) {
  if (value === undefined || value === null) return null
  return Array.isArray(value) ? value : [value]
}

function matchesName (rule, name) {
  if (!rule.names || rule.names.length === 0) return true
  if (name === null || name === undefined) return false
  for (const candidate of rule.names) {
    if (candidate instanceof RegExp) {
      if (candidate.test(name)) return true
    } else if (candidate === name) {
      return true
    }
  }
  return false
}

function matchesDirection (rule, direction) {
  if (!rule.directions || rule.directions.length === 0) return true
  return rule.directions.includes(direction)
}

function matchesState (rule, state) {
  if (!rule.states || rule.states.length === 0) return true
  return rule.states.includes(state)
}

function compileRule (rule) {
  if (!rule || typeof rule !== 'object') {
    throw new TypeError('Redaction rules must be objects')
  }
  if (!Array.isArray(rule.fields) || rule.fields.length === 0) {
    throw new TypeError('Redaction rules need a non-empty fields array')
  }

  return {
    names: asArray(rule.names ?? rule.name),
    directions: asArray(rule.directions ?? rule.direction),
    states: asArray(rule.states ?? rule.state),
    fields: rule.fields.map(field => {
      if (typeof field !== 'string' || field.length === 0) {
        throw new TypeError('Redaction field paths must be non-empty strings')
      }
      return field.split('.').filter(Boolean)
    }),
    replacement: rule.replacement ?? DEFAULT_REPLACEMENT,
    when: typeof rule.when === 'function' ? rule.when : null
  }
}

function redactPath (target, segments, replacement, basePath, redacted) {
  let current = target
  let path = basePath

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i]
    const last = i === segments.length - 1

    if (segment === '*') {
      if (Array.isArray(current)) {
        for (let index = 0; index < current.length; index++) {
          redactPath(current, [String(index)].concat(segments.slice(i + 1)), replacement, path, redacted)
        }
      } else if (current && typeof current === 'object') {
        for (const key of Object.keys(current)) {
          redactPath(current, [key].concat(segments.slice(i + 1)), replacement, path, redacted)
        }
      }
      return
    }

    if (current === null || typeof current !== 'object') return

    const safeSegment = Array.isArray(current) ? String(Number(segment)) : segment
    if (!Object.prototype.hasOwnProperty.call(current, safeSegment)) return

    const childPath = Array.isArray(current)
      ? path + '[' + safeSegment + ']'
      : path + '.' + safeSegment

    if (last) {
      // A null/undefined field carries no secret and may be semantically
      // meaningful (for example player_chat.networkTargetName).
      if (current[safeSegment] === null || current[safeSegment] === undefined) return
      current[safeSegment] = replacement
      if (!redacted.includes(childPath)) redacted.push(childPath)
      return
    }

    current = current[safeSegment]
    path = childPath
  }
}

function createRedactor (config = 'default') {
  let mode = 'default'
  let customRules = []
  let useDefaults = true

  if (config === 'none' || config === 'default' || config === 'strict') {
    mode = config
    useDefaults = config !== 'none'
  } else if (Array.isArray(config)) {
    mode = 'custom'
    useDefaults = false
    customRules = config
  } else if (config && typeof config === 'object') {
    mode = config.mode ?? 'default'
    if (!['none', 'default', 'strict'].includes(mode)) {
      throw new TypeError(`Unknown redaction mode: ${mode}`)
    }
    useDefaults = mode !== 'none'
    customRules = config.rules ?? []
    if (!Array.isArray(customRules)) throw new TypeError('redaction.rules must be an array')
  } else {
    throw new TypeError('redaction must be "none", "default", "strict", an object, or an array of rules')
  }

  const rules = []
  if (useDefaults) rules.push(...DEFAULT_RULES)
  if (mode === 'strict') rules.push(...STRICT_RULES)
  rules.push(...customRules)

  const compiled = rules.map(compileRule)

  function redact (name, direction, state, payload) {
    if (!payload || typeof payload !== 'object') {
      return { payload, redacted: [] }
    }

    const redacted = []
    for (const rule of compiled) {
      if (!matchesName(rule, name)) continue
      if (!matchesDirection(rule, direction)) continue
      if (!matchesState(rule, state)) continue

      if (rule.when) {
        let ok = false
        try {
          ok = rule.when(payload)
        } catch {
          ok = false
        }
        if (!ok) continue
      }

      for (const segments of rule.fields) {
        // Accept both `message` and `payload.message` in custom rules.
        const relative = segments[0] === 'payload' ? segments.slice(1) : segments
        if (relative.length > 0) {
          redactPath(payload, relative, rule.replacement, 'payload', redacted)
        }
      }
    }

    return { payload, redacted }
  }

  return {
    mode,
    ruleCount: compiled.length,
    redact
  }
}

function redactHeader (header, config) {
  let mode = 'default'
  if (config === 'none' || config === 'default' || config === 'strict') {
    mode = config
  } else if (config && typeof config === 'object' && !Array.isArray(config)) {
    mode = config.mode ?? 'default'
  } else if (Array.isArray(config)) {
    mode = 'default'
  }

  if (mode !== 'strict') return header

  if (header.client) {
    if (header.client.username) header.client.username = DEFAULT_REPLACEMENT
    if (header.client.server && header.client.server.host) {
      header.client.server.host = DEFAULT_REPLACEMENT
    }
  }

  header.redacted = [
    ...(header.redacted || []),
    'client.username',
    'client.server.host'
  ]
  return header
}

module.exports = {
  DEFAULT_RULES,
  STRICT_RULES,
  DEFAULT_REPLACEMENT,
  createRedactor,
  redactHeader,
  compileRule
}
