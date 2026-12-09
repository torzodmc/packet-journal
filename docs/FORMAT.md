# Journal format (schema v1)

A journal is a sequence of **NDJSON** segments. Each line is one UTF-8 JSON
object, terminated by `\n`. A session is identified by a 26-character ULID in
the `sid` field; rotated segments share the same `sid`. Readers merge all
segments for a session in `segment` order.

Nothing in the format depends on the Minecraft version. Packet names, states,
and decoded payloads are stored as `minecraft-protocol` emits them, and the
protocol version is recorded so a replay tool can pick matching data.

## File naming

```text
<prefix>-<UTC timestamp>Z-<last 8 chars of sid>.part-<NNNN>.ndjson
```

Example:

```text
journal-20261209T175844Z-D0G8X8NB.part-0001.ndjson
journal-20261209T175844Z-D0G8X8NB.part-0001.ndjson.gz
```

- The UTC timestamp is when the writer was created (`YYYYMMDDTHHMMSSZ`).
- `part-NNNN` is the zero-based segment number plus one.
- Closed segments are written with a footer and, when gzip is enabled, replaced
  by `<file>.gz`. The plain file is removed only after the gzip file has been
  fully written and renamed. A `.tmp` file may exist during compression; it is
  not a journal segment.
- The open segment is never gzipped. A crash leaves a valid, footer-less
  `.ndjson` segment that the reader will still read.

## Common fields

Every record has:

| Field | Type | Meaning |
| --- | --- | --- |
| `type` | string | `header`, `packet`, `raw`, `marker`, `session_info`, `drop`, `error`, `footer` |
| `v` | number | Schema version, currently `1` |
| `sid` | string | Session ULID |
| `pv` | number \| null | Protocol version (763–775 for 1.20–26.1) |

Stream records also have:

| Field | Type | Meaning |
| --- | --- | --- |
| `seq` | integer | Global sequence number in the session, starting at 0 |
| `t` | integer | Microseconds since `attach()` (monotonic, not wall time) |
| `wall` | integer | Unix epoch milliseconds when the record was created |

`seq` is assigned when the record is emitted, before it enters the write queue.
It increases across rotation and is never reused. Headers and footers are
control records and do not consume `seq`; they carry `t`/`wall` but may be
inserted between stream records by rotation at any time. Consumers that need a
strict stream should ignore header/footer records.

`wall` is useful for correlating with external logs. `t` is unaffected by
system clock changes and is the right value for durations and packet timing.

## `header`

Written synchronously when a segment is opened.

```json
{
  "type": "header",
  "v": 1,
  "sid": "01M9DZAB3N89D4GPA9D0G8X8NB",
  "sessionId": "01M9DZAB3N89D4GPA9D0G8X8NB",
  "segment": 0,
  "createdAt": "2026-12-09T17:58:44.088Z",
  "startedWallMs": 1796839124086,
  "segmentOpenedAt": 1796839124088,
  "recorder": { "name": "packet-journal", "version": "0.1.0" },
  "runtime": { "node": "v24.22.3", "platform": "win32" },
  "client": {
    "protocolVersion": 769,
    "minecraftVersion": "1.21.4",
    "username": "JournalSmoke",
    "clientBrand": "vanilla",
    "server": { "host": "127.0.0.1", "port": 50751 },
    "attachPoint": "pre-login"
  },
  "options": { "...": "sanitized recorder options" },
  "protocolVersion": 769
}
```

- `sid` is the compact session id used by all records; `sessionId` and
  `protocolVersion` are the long aliases, kept for consumers that prefer
  readable keys.
- `createdAt` is ISO-8601 UTC for the segment. `startedWallMs` is when the
  recorder was created, `segmentOpenedAt` is when this segment was opened.
- `client.protocolVersion` is the protocol number (769 = 1.21.4). It may be
  `null` only when the recorder was explicitly attached with
  `allowUnknownProtocol: true`.
- `client.attachPoint` is `pre-login` when attaching before the handshake or
  `mid-session` when the client was already in another state.
- `options` is the sanitized configuration, not the live option object. Custom
  redaction rule contents are not written; `redaction` is `default`, `none`,
  `strict`, or `custom`.
- In `strict` redaction mode, `client.username` and `client.server.host` are
  replaced and listed in `redacted`.
- Every segment has its own header. Header values may improve later in the
  session (for example `clientBrand` after the brand packet); consumers should
  merge `session_info` records with the header. `Journal.getMergedHeader()`
  does this for you.

## `packet`

```json
{
  "type": "packet",
  "v": 1,
  "sid": "01M9DZAB3N89D4GPA9D0G8X8NB",
  "pv": 769,
  "seq": 24,
  "t": 917154,
  "wall": 1796839125003,
  "dir": "in",
  "state": "play",
  "name": "open_window",
  "id": 50,
  "payload": {
    "windowId": 1,
    "inventoryType": 0,
    "windowTitle": { "type": "compound", "value": { "text": { "type": "string", "value": "Chest" } } }
  },
  "bytes": 123
}
```

| Field | Meaning |
| --- | --- |
| `dir` | `in` = server → client, `out` = client → server |
| `state` | Protocol state at capture: `handshaking`, `status`, `login`, `configuration`, or `play` |
| `name` | Packet name as emitted by `minecraft-protocol` |
| `id` | Numeric packet id, when nmp reports it |
| `payload` | Decoded payload converted to JSON-safe form |
| `bytes` | Byte length of the serialized `payload` JSON |
| `bundle` | Bundling group id, when the packet was inside a bundle |
| `bundleBoundary` | `start` or `end` for `bundle_delimiter` records |
| `truncated` | `true` when a value cap was hit |
| `truncationReasons` | `string`, `buffer`, `array`, `object`, `depth`, `getter`, `payload`, … |
| `redacted` | Field paths replaced by redaction |
| `replayable` | Present and `false` when redaction/truncation makes replay unsafe |

NMP emits inbound bundle contents and the `bundle_delimiter` markers together
at bundle end. The recorder preserves that order and tags every record with the
same `bundle` id; the start marker has `bundleBoundary: "start"` and the end
marker has `"end"`.

## `raw`

`raw` records come from `client.writeRaw(buffer)`. They contain the bytes
exactly as they were handed to nmp, including the framing/compression envelope
that nmp applies. They are outbound only and always `replayable: false`.

```json
{
  "type": "raw",
  "v": 1,
  "sid": "01M9DZ...",
  "pv": 769,
  "seq": 30,
  "t": 1200000,
  "wall": 1796839500000,
  "dir": "out",
  "state": "play",
  "payload": { "$type": "buffer", "encoding": "base64", "data": "AQID..." },
  "bytes": 24,
  "replayable": false
}
```

Use raw records only for byte-level debugging; decoded `packet` records are the
portable representation.

## `marker`

```json
{
  "type": "marker",
  "v": 1,
  "sid": "01M9DZ...",
  "pv": 769,
  "seq": 25,
  "t": 918001,
  "wall": 1796839125005,
  "label": "after-window-items",
  "data": { "stateId": 42 },
  "bytes": 15
}
```

`mark(label, data)` is the only application-level record the core emits. It is
in the same sequence space as packets, so a reader can ask for records after a
label. Data is serialized/redacted like a packet payload. Markers cannot be
created before `attach()`.

## `session_info`

`session_info` is written when metadata improves after the header, for example
when the client brand arrives or when the socket connects and the server address
becomes known.

```json
{
  "type": "session_info",
  "v": 1,
  "sid": "01M9DZ...",
  "pv": 769,
  "seq": 21,
  "t": 914000,
  "wall": 1796839125000,
  "set": { "clientBrand": "vanilla" }
}
```

Only keys in `client` (`protocolVersion`, `minecraftVersion`, `username`,
`clientBrand`) and `server` (`{host,port}`) are normally set. Readers should
apply them to the header in order.

## `drop`

When the write queue reaches `maxQueueBytes`, new records are discarded instead
of blocking the game client. After the queue drains, a `drop` record reports the
number discarded. The discarded records remain in the in-memory ring.

```json
{
  "type": "drop",
  "v": 1,
  "sid": "01M9DZ...",
  "pv": 769,
  "seq": 100,
  "t": 2000000,
  "wall": 1796839900000,
  "count": 17,
  "reason": "backpressure",
  "windowMs": 250
}
```

A journal with a `drop` record is incomplete; the packet stream has a gap even
though the JSON file itself is valid. `journal.stats().drops` reports the total.

## `error`

Reserved for recorder/serialization failures that can be represented without
aborting the session. Current versions generally report errors as events and
keep writing; if an `error` record is present, it has `message` plus the common
stream fields.

## `footer`

Written when a segment is closed by rotation, shutdown, or the synchronous
process-exit hook.

```json
{
  "type": "footer",
  "v": 1,
  "sid": "01M9DZ...",
  "pv": 769,
  "t": 905270,
  "wall": 1796839124991,
  "segment": 0,
  "reason": "rotate",
  "openedAt": 1796839124089,
  "endedAt": 1796839124991,
  "segmentBytes": 203223,
  "segmentRecords": 20,
  "file": "C:\\journals\\journal-...-part-0001.ndjson",
  "counts": { "seen": 20, "captured": 20, "in": 15, "out": 5, "written": 20, "...": 0 },
  "segments": []
}
```

- `reason` is `rotate`, the close reason supplied to `close()`, or
  `process_exit`.
- `file` is the segment path at write time. If compression is enabled, the
  final file is `<file>.gz`.
- `counts` is a snapshot of the recorder counters at footer time.
- `segments` describes earlier segments known to the writer.

A missing footer is valid and common after a crash. A footer without a matching
header, or duplicate sequence numbers, indicates corruption; use
`journal.validate()`.

## JSON-safe encoding

Payloads are converted to plain JSON. Values that JSON cannot represent are
tagged with a `$type` sentinel so they can be restored:

| JavaScript value | Encoded form |
| --- | --- |
| `123n` | `{"$type":"bigint","value":"123"}` |
| `Buffer.from([1,2])` / typed array | `{"$type":"buffer","encoding":"base64","data":"AQI="}` |
| `new Date()` | `{"$type":"date","value":"2026-01-02T03:04:05.000Z"}` |
| `NaN`, `Infinity`, `-0` | `{"$type":"number","value":"NaN"}` etc. |
| `undefined` | `{"$type":"undefined"}` |
| circular reference | `{"$type":"ref","path":"$.a.b"}` |
| `Map` | `{"$type":"map","entries":[[key,value],…]}` |
| `Set` | `{"$type":"set","values":[…]}` |
| error object | `{"$type":"error","name":"Error","message":"…"}` |
| over the cap | `{"$type":"truncated",…}` |

Objects that already contain a `$type` key are wrapped as
`{"$type":"object","value":{…}}` so user data cannot be confused with a
sentinel. `revive()` from the package restores these values (except truncated
and unsupported values, which are returned as marker objects).

Payload caps (`maxPayloadBytes`, `maxStringLength`, `maxBufferBytes`,
`maxArrayLength`, `maxDepth`, `maxObjectKeys`) are applied before the payload
is written. If the serialized payload is still too large, the record contains:

```json
{
  "$truncated": true,
  "bytes": 1258291,
  "head": "{\"dimensionCodec\":…"
}
```

`record.bytes` is the byte length of the payload as written, not the original
wire size.

## Rotation and ordering

- `seq` is globally increasing across segments for all stream records.
- Records within a segment are in capture order.
- Headers/footers may appear at segment boundaries and carry no `seq`.
- Rotation is checked before and after each write batch, honoring
  `maxFileBytes`, `maxRecords`, and `maxDurationMs`. A single oversized record
  can exceed `maxFileBytes`; the next record starts a new segment.
- Gzip is applied to closed segments only, in the background. Shutdown waits for
  compression to finish.
- The open segment is fsynced every `flush.fsyncIntervalMs` (default 2000 ms)
  and on `flushNow()`/`close()`.

## Reader behavior

- Directories are scanned non-recursively for `.ndjson` and `.ndjson.gz`.
- Gzip is detected by the `\x1f\x8b` magic bytes, not only by suffix.
- Session grouping uses `header.sid` (falling back to `header.sessionId`).
- Segments are sorted by `header.segment`, then by path.
- A malformed line is skipped with a warning by default; `strict: true` throws.
- `validate()` checks JSON, schema fields, session id consistency, and strictly
  increasing `seq`. It does not require a footer.

## Compatibility promise

Schema `v1` is stable. New record types may be added, but existing fields will
not change meaning. Readers should ignore unknown record types and unknown
fields. A future schema change will use a new `v` and remain readable by the
current release where possible.
