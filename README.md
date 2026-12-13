# packet-journal

[![CI](https://github.com/torzodmc/packet-journal/actions/workflows/ci.yml/badge.svg)](https://github.com/torzodmc/packet-journal/actions/workflows/ci.yml)

Record, inspect, and replay Minecraft Java protocol sessions from
[`minecraft-protocol`](https://github.com/PrismarineJS/node-minecraft-protocol)
clients and [Mineflayer](https://github.com/PrismarineJS/mineflayer) bots.

`packet-journal` is a recorder, not a proxy and not a game bot. It attaches to
the client you already have and writes a compact, versioned NDJSON journal of
both directions. It does not interpret game state, mutate packets, or need
anything installed on a server.

- **Any `minecraft-protocol` client** – one `attach()` call.
- **Mineflayer** – a thin plugin wrapper, `bot.journal`.
- **Minecraft Java 1.20 through 26.1** (protocols 763–775) and future versions
  supported by `minecraft-data`.
- **Bidirectional** capture with global sequence numbers, monotonic and
  wall-clock timestamps, protocol/state metadata, and decoded payloads.
- **JSON-safe serialization** of BigInt, Buffer, typed arrays, NBT, Map, Set,
  dates, circular references, and non-finite numbers.
- **No secrets by default** – chat, authentication, cookie, and encryption
  fields are redacted; `strict` also strips identity and custom payloads.
- **Offline reader and CLI** – `stats`, `query`, `markers`, `validate`, `tail`.
- **Rotation, gzip, backpressure, crash-safe flushing** and an in-memory ring
  for live queries.
- **Zero required runtime dependencies.** Node.js 22 or newer.

## Install

Install from the GitHub repository for now:

```sh
npm install torzodmc/packet-journal
```

The npm registry release is pending; the command will change to
`npm install packet-journal` once it is published.

For local development in this repository:

```sh
npm install
npm run smoke
```

## Quick start with minecraft-protocol

```js
const mc = require('minecraft-protocol')
const { attach } = require('packet-journal')

const client = mc.createClient({
  host: 'localhost',
  port: 25565,
  username: 'JournalUser',
  version: '1.21.4',
  auth: 'offline'
})

const journal = attach(client, {
  outDir: './journals',
  filePrefix: 'session',
  server: { host: 'localhost', port: 25565 }
})

client.once('login', () => {
  journal.mark('joined-world', { dimension: 'overworld' })
})

client.on('end', async () => {
  await journal.close('client-end')
})
```

Attach immediately after `createClient()` so the handshake and login packets
are included. If the client connects later, the recorder also listens for a
`connect` event and records a `session_info` update with the socket's remote
address. Pass `server` explicitly when you want a stable hostname and port in
the header.

## Quick start with Mineflayer

```js
const mineflayer = require('mineflayer')
const packetJournal = require('packet-journal/mineflayer')

const bot = mineflayer.createBot({
  host: 'localhost',
  port: 25565,
  username: 'JournalBot',
  version: '1.21.4',
  auth: 'offline'
})

bot.loadPlugin(packetJournal({
  outDir: './journals',
  filePrefix: 'bot'
}))

bot.once('spawn', () => {
  bot.journal.mark('spawned', { position: bot.entity.position })
})
```

`packet-journal` does not replace Mineflayer's client and does not change how
the bot behaves. The plugin closes the journal when the bot ends (and the
recorder also has `closeOnClientEnd` enabled by default). Use
`await bot.journal.close()` for an explicit shutdown.

## What a journal looks like

A session is one or more `.ndjson` segments. Every segment starts with a
header; when rotation or shutdown closes a segment, a footer is appended. If
compression is enabled (the default), closed segments are gzipped and the plain
file is removed.

```text
journals/
  journal-20261209T175750Z-8N3KQ2M1.part-0001.ndjson.gz
  journal-20261209T175750Z-8N3KQ2M1.part-0002.ndjson.gz
  journal-20261209T175750Z-8N3KQ2M1.part-0003.ndjson
```

One line is one JSON record. Packet and marker records use compact keys:

```json
{"type":"packet","v":1,"sid":"01M9DZ...","pv":769,"seq":24,"t":182734,"wall":1765303070123,"dir":"in","state":"play","name":"open_window","payload":{"windowId":1,"inventoryType":0,"windowTitle":{}},"bytes":81,"id":50}
{"type":"marker","v":1,"sid":"01M9DZ...","pv":769,"seq":25,"t":185001,"wall":1765303070152,"label":"after-window-items","data":{"stateId":42},"bytes":15}
```

Headers carry the full session id, client version/server, recorder version,
attach point, and the sanitized recorder options. See
[docs/FORMAT.md](docs/FORMAT.md) for the complete schema.

## Reading a journal

```js
const { openJournal, openJournals } = require('packet-journal/reader')

const journal = await openJournal('./journals')

console.log(journal.header.client)
console.log(await journal.stats())

for await (const record of journal.query({
  direction: 'in',
  name: 'window_items',
  limit: 10
})) {
  console.log(record.seq, record.state, record.payload)
}

const validation = await journal.validate()
if (!validation.ok) console.error(validation.issues)
```

`openJournal()` accepts a file, a directory, or an array of either. Directories
are scanned non-recursively for `*.ndjson` and `*.ndjson.gz`. A session is
identified by the `sid` in its header, so all rotated segments are merged
automatically. `openJournals()` returns every session in the input.

Useful query options:

| Option | Meaning |
| --- | --- |
| `direction` | `'in'`, `'out'`, or an array |
| `state` | `'handshaking'`, `'status'`, `'login'`, `'configuration'`, `'play'` |
| `name` | packet name or array of names |
| `nameRegex` | string or RegExp matched against packet names |
| `payloadGrep` | string or RegExp searched in the serialized payload |
| `afterMarker` / `beforeMarker` | bound a window of records by `mark()` labels |
| `sinceSeq` / `untilSeq` | bound by global sequence number |
| `limit` | stop after this many records |
| `markers` | include marker records in the output |
| `includeControl` | include headers, footers, session_info, drops, errors |
| `includeRaw` | include raw outbound writes |

The reader never loads a whole journal into memory. `records()` is an async
generator over segments and lines; gzip files are detected from their magic
bytes as well as their extension.

## Canonical suite/1 export

The recorder is the canonical capture layer of a four-tool suite. `src/contract.js`
converts a session into `suite/1` records without interpreting window state:

```js
const { openJournal } = require('packet-journal/reader')
const { toSuite } = require('packet-journal/contract')

const journal = await openJournal('./journals')
for await (const record of toSuite(journal)) {
  // suite.session/1, suite.packet/1, suite.marker/1, suite.footer/1
}
```

Conversions: microseconds to milliseconds, `in`/`out` to `s2c`/`c2s`,
`handshaking` to `handshake`, and packet-journal's `$type` tags to canonical
`$b64`/`$bigint`/`$date`. Every converted packet is `replayable: false`; inbound
bytes were never captured, and decoded payloads alone are not byte-exact.
Outbound `writeRaw()` bytes keep their base64 under the reserved name `raw`.

## CLI

```sh
npx packet-journal sessions ./journals
npx packet-journal stats ./journals
npx packet-journal query ./journals --name window_items --dir in
npx packet-journal query ./journals --regex '^window_' --payload 42
npx packet-journal markers ./journals
npx packet-journal validate ./journals
npx packet-journal tail ./journals --from-start
```

`tail` follows a live recording, polling the open segment and reading newly
gzipped segments once they are complete. `--from-start` replays existing
records first; by default only records appended after the follower starts are
printed. `--session <id-or-prefix>` selects one session when a directory
contains several.

Run `npx packet-journal help` for all options.

## Replaying packets

The journal stores decoded, JSON-safe payloads. To replay a packet, convert the
payload back to its runtime shape and use the matching `minecraft-protocol`
version:

```js
const mc = require('minecraft-protocol')
const { openJournal } = require('packet-journal/reader')
const { revive } = require('packet-journal')

const journal = await openJournal('./journals')
const version = journal.header.client.minecraftVersion

for await (const record of journal.query({ direction: 'in' })) {
  if (record.replayable === false || record.redacted || record.truncated) continue

  const serializer = mc.createSerializer({
    state: record.state,
    isServer: true,          // replay a server -> client packet
    version
  })
  const buffer = serializer.createPacketBuffer({
    name: record.name,
    params: revive(record.payload)
  })
  // feed buffer to your server/proxy/replay transport
}
```

Records are marked `replayable: false` when they were redacted or truncated, so
a replay tool cannot accidentally send a placeholder. `raw` records are
outbound wire bytes captured from `client.writeRaw()` and are also not marked
replayable.

The repository includes an offline window-state example that reconstructs
container contents from a journal and round-trips every untouched packet:

```sh
node examples/window-audit.js ./journals
```

## Filtering, sampling, and markers

```js
const journal = attach(client, {
  outDir: './journals',
  filter: {
    direction: ['in', 'out'],
    states: ['play'],
    nameRegex: '^(window_|click_|set_slot|open_window)',
    sampleRate: 0.25,
    sampleSeed: 7
  }
})
```

Filters run before serialization and redaction. `sampleRate` uses a small
deterministic PRNG seeded per recorder, so the same seed and packet stream
produce the same sample. Filtered packets are counted in
`journal.stats().counters.filtered` and sampled-out packets in
`counters.sampled`.

Markers are explicit wall-clock annotations in the same sequence space:

```js
journal.mark('before-click', { windowId: 1, slot: 5 })
```

`journal.recent({ name: 'window_items', limit: 5 })`, `journal.find()`, and
`journal.lastMarker()` query the in-memory ring (200 records / 8 MiB by
default). The ring is also updated when the writer is under backpressure, so it
is the right place for low-latency inspection.

## Configuration

| Option | Default | Description |
| --- | --- | --- |
| `outDir` | `'.'` | Directory for segments |
| `filePrefix` | `'journal'` | File name prefix |
| `filter` | none | Direction/state/name/regex/sample filter |
| `redaction` | `'default'` | `'none'`, `'default'`, `'strict'`, rules, or `{ mode, rules }` |
| `maxPayloadBytes` | 256 KiB | Cap on one serialized payload |
| `truncatePreviewBytes` | 8192 | Payload preview kept when over the cap |
| `maxDepth` | 32 | Nesting depth cap |
| `maxArrayLength` | 10000 | Array length cap |
| `maxStringLength` | 1 MiB | String length cap |
| `maxBufferBytes` | 256 KiB | Buffer bytes kept before truncation |
| `ringSize` | 200 | In-memory records |
| `ringMaxBytes` | 8 MiB | In-memory byte cap |
| `maxQueueBytes` | 32 MiB | Write queue cap before dropping |
| `flush.intervalMs` | 250 | Queue drain interval |
| `flush.fsyncIntervalMs` | 2000 | Fsync interval |
| `rotation.maxFileBytes` | 64 MiB | Segment size limit |
| `rotation.maxRecords` | `null` | Segment record limit |
| `rotation.maxDurationMs` | `null` | Segment duration limit |
| `rotation.gzip` | `true` | Compress closed segments |
| `captureRawWrites` | `true` | Capture `client.writeRaw()` buffers |
| `closeOnClientEnd` | `true` | Close on client `end` |
| `allowUnknownProtocol` | `false` | Attach without a protocol version |
| `silent` | `false` | Suppress default error logging |

## Backpressure and crash safety

Writes are batched and drained asynchronously so a slow disk does not block
packet handling. The open segment is fsynced every 2 seconds by default, and a
`process.on('exit')` hook writes any queued lines, appends a footer, fsyncs, and
closes the file synchronously. A hard kill (SIGKILL, power loss) can lose at
most the last flush window; the reader still accepts a segment without a footer,
and `stats().footers` shows how many complete segments were closed normally.

If the write queue exceeds `maxQueueBytes`, new records are dropped and a
`drop` record is written when the queue recovers. `journal.stats().counters` and
the CLI `stats` command report the count. The ring still contains the dropped
records, so live inspection can recover what the file could not keep.

## Redaction

The default mode removes the contents of chat and signed-chat fields, login
plugin payloads, cookie values, and encryption secrets. The header keeps the
username and server address unless you choose `strict`. Custom rules can target
any packet/field path.

See [docs/REDACTION.md](docs/REDACTION.md) for the exact list, the strict mode,
and examples. Redaction is not a substitute for transport encryption or for not
recording what you do not need.

## Version support

`packet-journal` records whatever the installed `minecraft-protocol` and
`minecraft-data` understand:

- Minecraft Java **1.20 – 26.1** (protocols 763–775) are supported. The local
  test matrix records real nmp sessions on 1.20.1, 1.20.6, 1.21.4, 1.21.11,
  and 26.1.
- Future versions work as soon as `minecraft-data` has their protocol; the
  journal schema does not change.
- The journal records both `pv` (protocol number) and the Minecraft version in
  the header. Packet names and decoded payloads are stored exactly as
  `minecraft-protocol` emits them.
- A session recorded with one version can be read with any newer
  `packet-journal`; replay requires the matching `minecraft-data` version.

## Scope

The core package records. It does not:

- act as a proxy or modify packets on the wire;
- run game logic or reconstruct world state (the `window-audit` example is a
  separate offline consumer);
- require a server plugin;
- upload anything.

Additional suite components (window audit, mutation, proxy) are separate
consumers of the same journal format and are intentionally not part of the
recorder core.

## Development

```sh
npm install
npm run smoke        # serializer, local server recording, rotation/gzip, Mineflayer
npm test             # node:test unit/integration suite (includes the version matrix)
npm run example:window -- ./journals

# Optional: record a real server for a few seconds (never commit credentials)
MC_HOST=play.example.net MC_VERSION=1.21.4 MC_USERNAME=JournalOnline \
  MC_AUTH=offline MC_SECONDS=10 npm run smoke:online
```

The smoke scripts start a local `minecraft-protocol` server, connect a real
client or Mineflayer bot, record packets, read the journal back, and round-trip
every untouched packet through the serializer. `test/versions.test.js` repeats
a real login/play capture on 1.20.1, 1.20.6, 1.21.4, 1.21.11, and 26.1.

## License

MIT. See [LICENSE](LICENSE).
