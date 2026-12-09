# Redaction

The recorder must be safe to use in normal development without leaking chat,
authentication material, or session cookies. Redaction is applied to the
**decoded, JSON-safe payload** before the record is written. A redacted field is
replaced with a fixed marker and its path is listed in the record:

```json
{
  "type": "packet",
  "name": "chat_message",
  "payload": { "message": "[redacted]", "timestamp": 1796839125000 },
  "redacted": ["payload.message"],
  "replayable": false
}
```

The default replacement is `"[redacted]"`. Replacement is always a JSON string,
even if the original value was a Buffer, object, or number. Redacted records are
marked `replayable: false` so replay tooling cannot send the placeholder by
accident.

## Modes

| Mode | Behavior |
| --- | --- |
| `default` | Built-in rules below, header username/server retained |
| `strict` | Built-in rules + custom payloads + header privacy |
| `none` | No field redaction; header retained |
| `RedactionRule[]` | Only the supplied rules (built-ins are not applied) |
| `{ mode, rules }` | Built-in rules for `mode`, plus the supplied rules |

`default` is the default. Choose `none` only when you control the storage and
know the journal may contain secrets.

## Built-in rules

Rules are matched by packet name and optionally direction/state. The recorder's
packet names come from `minecraft-protocol` and are stable across the supported
range.

| Packet(s) | Fields replaced |
| --- | --- |
| `chat`, `chat_message` | `message`, `signature` |
| `chat_command`, `chat_command_signed` | `command`, `argumentSignatures`, `signature` |
| `player_chat` | `plainMessage`, `unsignedChatContent`, `networkName`, `networkTargetName`, `previousMessages`, `signature` |
| `system_chat` | `content` |
| `profileless_chat`, `disguised_chat` | `message`, `name`, `target` |
| `chat_session_update` | `publicKey`, `signature` |
| `login_plugin_request`, `login_plugin_response` | `data` |
| `encryption_begin` | `verifyToken`, `sharedSecret` |
| `store_cookie`, `cookie_store` | `value`, `payload`, `data`, `cookies` |
| `cookie_response` | `value` |

The `encryption_begin` rule covers both directions: the server→client variant
has a `verifyToken` (not secret by itself, but redacted for consistency), and
the client→server variant additionally carries the encrypted `sharedSecret`.

`login_plugin_request` is a server→client packet whose `data` can contain
authentication challenges or mod handshakes. `login_plugin_response` is the
client's answer. Both payloads can be sensitive, so both are removed by default.

## Strict mode

In addition to the built-in rules:

- `custom_payload.data` is replaced for every channel **except**
  `minecraft:brand`. Brand data is kept because it is useful session metadata
  and is not a secret.
- `client.username` becomes `[redacted]`.
- `client.server.host` becomes `[redacted]`.

The strict header fields are listed in `header.redacted`. The port, Minecraft
version, protocol version, and recorder metadata are retained.

Use strict mode for journals that may be shared publicly or uploaded:

```js
attach(client, { redaction: 'strict' })
```

## Custom rules

```js
attach(client, {
  redaction: {
    mode: 'default',
    rules: [
      {
        names: ['custom_payload', 'plugin_message'],
        directions: ['out'],
        fields: ['data', 'payload.value']
      },
      {
        names: ['chat_command'],
        fields: ['command'],
        replacement: '[command removed]'
      },
      {
        names: ['my_mod_packet'],
        fields: ['account.token', 'entries.*.secret'],
        when: payload => payload.scope === 'private'
      }
    ]
  }
})
```

Rule properties:

| Property | Meaning |
| --- | --- |
| `names` / `name` | string, RegExp, or arrays of either. Omit to match every packet |
| `directions` / `direction` | `'in'`, `'out'`, or arrays |
| `states` / `state` | protocol state(s) |
| `fields` | required array of dot paths |
| `replacement` | value used instead of `[redacted]` (any JSON-safe value) |
| `when` | optional predicate called with the payload; return truthy to apply |

Field paths use `.` for object keys and `*` for one level of array/object
iteration:

```js
fields: ['message']                 // payload.message
fields: ['entries.*.secret']        // every entries[i].secret
fields: ['payload.data']            // leading "payload." is ignored for
                                    // compatibility with reader paths
```

An array passed directly as `redaction` replaces the built-in rules:

```js
attach(client, {
  redaction: [
    { names: ['custom_payload'], fields: ['data'] }
  ]
})
```

## What is not redacted by default

- The username and server host in the header (strict does redact them).
- Server address/port, protocol version, client brand, UUIDs, entity ids,
  positions, movement, inventory, and ordinary game packets.
- `custom_payload` payloads other than brand (default mode). Strict redacts
  them.
- Packet names, states, sequence/timing fields, and marker labels.
- Marker/data supplied by your application through `mark()`. Markers are
  redacted by the same rules only if a rule matches the pseudo-packet name
  `marker`; otherwise their data is recorded verbatim.
- Error messages emitted by the recorder. Errors are written to stderr/events,
  not generally to the journal; if an `error` record is ever written it is not
  field-redacted.

If a packet name is not covered by a built-in rule, its payload is recorded as
decoded. Add a custom rule for proprietary plugin channels and mod packets.

## Header privacy

The header keeps `username` and `server.host` in default/none mode. This is
useful for identifying a session but may be personal data. For shared journals
use `strict`, or pass a prepared header config before recording. The header's
`options` object is sanitized: custom rule definitions are not written, only the
mode name `custom`.

## Ordering and guarantees

1. The packet is filtered.
2. The payload is converted to JSON-safe form and size caps are applied.
3. Redaction rules are applied to the JSON-safe payload.
4. The payload size cap is checked again.
5. The record is written.

Redaction never mutates the live packet: the recorder serializes first, so the
application, Mineflayer, and other plugins still see the original data.

Redaction is best-effort field substitution, not encryption. It cannot detect
secrets embedded inside arbitrary buffers or unknown packet layouts. When in
doubt, filter packets out entirely or use strict mode.

## Verifying

```js
const { openJournal } = require('packet-journal/reader')
const journal = await openJournal('./journals')

let redacted = 0
for await (const record of journal.query({ includeControl: true })) {
  if (record.redacted) {
    redacted++
    console.log(record.name, record.redacted)
  }
}
console.log({ redacted })
```

`docs/FORMAT.md` describes the `redacted` and `replayable` fields and the
JSON-safe encoding in more detail.
