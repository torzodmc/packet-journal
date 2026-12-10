# packet-journal — implementation plan

> **Status:** recorder implementation, smoke verification, formal tests, docs, and examples complete. Publishing is pending a GitHub remote and license-holder confirmation.
> **Last updated:** 2026-12-09
> **Repo:** `E:\mineflayer\packet-journal`
> **Read this first if context was compacted.** The decisions, version matrix, format, and open items are all here.

---

## 0. Resume here

- The recorder is **implemented and verified** in this repo. `npm test` runs 74 formal tests; `npm run smoke` runs the serializer, local nmp, rotation/gzip, and real Mineflayer smoke scripts; `examples/window-audit.js` performs the offline window reconstruction and replay round-trip.
- Remaining recorder work: publish (git remote/GitHub + optional npm), optional CI workflow, optional benchmark. The user has additional instructions for a wider suite (**window-audit**, **mutator**, **proxy**) that are **not pasted yet**. Sections marked *PENDING* must be filled in before designing those components.
- Implementation order was explicitly changed by the user: **build the whole working implementation first**, verify it against real `minecraft-protocol` / `mineflayer` behaviour, then add unit/integration tests. This order has been followed: implementation, smoke verification against real nmp/Mineflayer, then the `test/` suite.
- Target Minecraft Java versions: **1.20 through the current latest (26.1 at time of writing), and future versions as `minecraft-data` adds them**.
- Node baseline is **>= 22** (required by current mineflayer 4.39.0 and minecraft-protocol 1.68.0).

---

## 1. Scope

### In scope (this package)
- General-purpose client-side Minecraft Java packet recorder.
- Attaches to any `minecraft-protocol` client and therefore a Mineflayer bot.
- Writes versioned, replayable NDJSON sessions.
- Bidirectional capture, sequence numbers, monotonic + wall-clock timestamps.
- JSON-safe serialization (BigInt, Buffer, NBT, cycles, undefined, NaN).
- Session header + schema version + per-record session/protocol IDs.
- Filtering, sampling, payload caps, redaction, markers.
- Ring buffer, in-process query API, offline reader.
- Rotation, gzip, backpressure, crash-safe flushing.
- CLI: `tail`, `follow`, `query`, `stats`, `markers`, `validate`.
- Thin Mineflayer plugin wrapper.
- Zero required runtime dependencies.

### Explicit non-goals (recorder core)
- Interpreting game state.
- Window state reconstruction (that is a consumer/audit concern).
- Detecting dupes/ghosts.
- Sending or mutating packets.
- Proxying the connection.

The acceptance test for "reconstruct the same window state offline" is satisfied by a **consumer** (`examples/window-audit.js` + future window-audit package) that reads the journal without importing Mineflayer. The recorder stays pure.

### Wider suite (PENDING)
The user's outline also mentions:
- Window-audit API and semantics
- Mutator API
- Proxy config and rule schema
- Shared protocol foundation
- Monorepo/layout decision

These are separate components/packages. Their exact specs are pending the user's next paste. Do not bake them into the recorder core.

---

## 2. Stack, layout, versions

### Stack decision
- **Plain CommonJS JavaScript** (not TypeScript), Node `>= 22`.
- JSDoc types + hand-written `.d.ts` files.
- No build step. Direct GitHub install and npm publish both work.
- Why: mineflayer/nmp are CJS, plugins are loaded with `require`, and this keeps the package inspectable and simple. TypeScript remains the alternative if the user asks.
- Package name: **`packet-journal`** (checked free on npm on 2026-12-09; re-check before publish).
- License: MIT (copyright holder to be confirmed).
- Tests: built-in `node:test` + `node:assert` (after the build-first phase).

### Repo layout (provisional)
`packet-journal` starts as a **standalone repo/package**. If the audit/mutator/proxy suite is confirmed, either:
1. move to a monorepo with npm workspaces (`packages/packet-journal`, `packages/window-audit`, ...), or
2. keep separate repos and share a small protocol/common package.

Recommendation: ship `packet-journal` standalone first, then decide with the full suite spec. Do not block the recorder on that decision.

### Environment verified
- Node **24.22.3**, npm **11.16.0**, git **2.53.0**, Windows.
- `mineflayer` **4.39.0**, `minecraft-protocol` **1.68.0**, `minecraft-data` **3.119.0**.
- npm name `packet-journal` is free (404).
- `gh` (GitHub CLI) is **not installed**; needed only at publish time.

### Node baseline
Current mineflayer and minecraft-protocol both declare `engines.node >= 22`. Use `>= 22`, CI on Node 22 and 24 (26 if available at implementation time).

### Supported Minecraft versions

The recorder is protocol-agnostic: it records whatever nmp decodes and stores the exact protocol version. "Support" therefore means:

| Tier | Meaning |
|---|---|
| **Tested** | Versions we will run integration/acceptance tests against. |
| **Supported** | All versions with `minecraft-data` data from 1.20 onward; `pv` is recorded exactly. |
| **Future** | New versions work when `minecraft-data`/nmp add data; no recorder code changes. Version-specific redaction aliases may need additions. |

Protocol matrix (from `minecraft-data`):

| Protocol | Minecraft Java versions | Notes |
|---:|---|---|
| 763 | 1.20, 1.20.1 | Start of support target |
| 764 | 1.20.2 | Configuration state, packet bundles |
| 765 | 1.20.3, 1.20.4 | |
| 766 | 1.20.5, 1.20.6 | Cookies / transfer, registry changes |
| 767 | 1.21, 1.21.1 | |
| 768 | 1.21.2, 1.21.3 | `minecraft-data` keys 1.21.3; 1.21.2 shares protocol |
| 769 | 1.21.4 | |
| 770 | 1.21.5 | |
| 771 | 1.21.6 (and protocol-equivalent 1.21.7) | `minecraft-data` keys 1.21.6 |
| 772 | 1.21.7, 1.21.8 | `minecraft-data` keys 1.21.8 |
| 773 | 1.21.9, 1.21.10 | 1.21.10 maps to 1.21.9 data |
| 774 | 1.21.11 | |
| 775 | 26.1 | Current latest at time of writing |

Mineflayer 4.39's own tested list (from `lib/version.js`):

```
1.20.1, 1.20.2, 1.20.4, 1.20.6, 1.21.1, 1.21.3, 1.21.4,
1.21.5, 1.21.6, 1.21.8, 1.21.9, 1.21.11, 26.1
```

The recorder additionally accepts 1.20, 1.20.3, 1.20.5, 1.21, 1.21.10, and any protocol-equivalent patch versions. Integration matrix after build: **1.20.1, 1.20.6, 1.21.4, current latest** (adjust if nmp's server can't do a version).

### Version differences the code must respect

- **1.20.2+**: `configuration` state, packet bundles (`bundle_delimiter`, `writeBundle`). nmp buffers inbound bundle packets and emits them when the bundle ends; timestamps reflect delivery, not wire arrival. Capture bundles without double-counting.
- **1.20.2+**: packet names/ids differ from 1.20.1. Never hard-code ids; use names from nmp metadata.
- **1.20.5+**: cookies (`cookie_request`, `cookie_store`) and registry/holder changes; cookie payloads are redacted by default.
- **1.21.2+**: some packet names were renamed (e.g. window/container names). Recorder stores names verbatim; audit/mutator layers need a version alias map later.
- **1.21.6+**: dialog packets; no special recorder handling.
- **26.1+**: new version numbering; recorder uses `pv` and data-driven names, so no code change.
- **Chat**: signed-chat packet shapes vary; redaction is alias-based and conservative.

### Verifying the API against real source

Facts confirmed from nmp/mineflayer source (use these; re-verify at implementation time):

- `client.version` = **Minecraft version string** (e.g. `"1.21.4"`), not the protocol number.
- `client.options.protocolVersion` = **integer protocol version** (set synchronously by nmp `createClient`), plus `client.options.majorVersion`.
- Mineflayer sets `bot.protocolVersion`, `bot.majorVersion`, `bot.version` after connect. At plugin attach time, prefer `bot._client.options.protocolVersion`.
- Mineflayer sets `options.brand = options.brand ?? 'vanilla'`, so the plugin wrapper can put the brand in the header immediately.
- Inbound: `client.on('packet', (data, metadata, buffer, fullBuffer))`; `metadata.name`, `metadata.state` are set. `client.on('raw', (buffer, metadata))` exists if raw capture is ever needed.
- Outbound: `client.write(name, params)` writes to the serializer; it silently returns if the serializer is not writable. `client.writeBundle([[name, params], ...])` wraps writes in `bundle_delimiter`. `client.writeRaw(buffer)` bypasses decoded writes.
- `client.state` is a lowercase state string (`handshaking`, `status`, `login`, `configuration`, `play`).
- nmp serialize/deserialize helpers are available via `minecraft-protocol/src/transforms/serializer` for offline replay validation.

---

## 3. Architecture

```
inbound:  client.on('packet')  ─┐
outbound: wrapped write/writeBundle ─┤→ filter → sampler → redact → JSON-safe
raw out:  wrapped writeRaw      ─┤        → payload cap → seq/timestamps
markers:  recorder.mark()       ─┘
                                              │
                               ┌──────────────┴──────────────┐
                               ▼                             ▼
                     writer queue (async)           ring buffer (memory)
                               │                             │
                     segment files + rotation       recent()/find() API
                     gzip closed segments
                               │
                     process-exit emergency flush

reader/CLI: streaming parse → query / tail / follow / stats / validate
```

- No socket interception, no proxy, no packet mutation.
- The outbound wrapper must preserve `this`, return values, and nmp's "not writable" semantics.
- Attach/detach must be symmetric and must not leave listeners or patched methods behind.

### Capture pipeline

1. **Filter** by direction/state/name/regex; cheap checks first.
2. **Sample** (seeded, deterministic) if configured.
3. **Redact** sensitive fields.
4. **Serialize** to JSON-safe values with depth/length/cycle guards.
5. **Cap** total payload size; truncate with a head preview.
6. **Assign** `seq`, `t` (monotonic µs), `wall` (epoch ms).
7. **Emit** record to writer queue and ring buffer; emit `record` event.
8. Count skipped/dropped/truncated/redacted for stats/footer.

Serialization happens synchronously at capture so ordering is exact. CPU is bounded by the caps. All file I/O, gzip, and fsync are asynchronous. Nothing awaits in the packet path.

### Attach timing
- Attach immediately after `createBot()` (before connect) to capture handshake/login. The Mineflayer plugin does this on load.
- If attached later, header records `attachPoint: "mid-session"` and the stream starts mid-state.
- One recorder per client; second attach throws `AlreadyAttached`.
- `detach()` restores `write`, `writeBundle`, `writeRaw` only if the current function is our wrapper; removes listeners/timers; flushes and closes.

### Outbound capture details
- Wrap `write(name, params)`; capture only if the serializer is writable (mirror nmp behaviour), then call the original with exact arguments.
- Wrap `writeBundle(packets)` with a bundle context; capture the individual writes once (no double counting). Record `bundle` id / boundary metadata where useful.
- Wrap `writeRaw(buffer)` as `type:"raw"`, `name:null`, base64 payload, `replayable:false`. Capturing can be disabled.
- Never mutate params or buffers; never change the return value.
- Serialization errors are isolated: emit an `error` record/event, drop that payload, keep recording.

### Session metadata
- Session ID: ULID (time-sortable, generated locally; small implementation, no dependency).
- Server host/port: `client.options.host/port`; Mineflayer wrapper can pass `bot._client.options` values.
- Username: `client.options.username` / `bot.username` when known.
- Client brand: `bot.options.brand` in the plugin path (known immediately); raw nmp path detects outbound `custom_payload` channel `minecraft:brand` and writes a `session_info` update if unknown at header time.
- Protocol version: `client.options.protocolVersion`; mineflayer fallback `bot.protocolVersion`; optional `minecraft-data` lookup from `client.version` for custom clients. If still unknown, require an option or throw at attach (with `allowUnknownProtocol` escape hatch).
- Minecraft version: `client.version` / `bot.version`; late confirmation via `session_info`.
- Header is written before any packet is enqueued; late metadata never rewrites the header.

---

## 4. Public API

### Recorder

```js
const { Recorder } = require('packet-journal')

const rec = new Recorder({
  outDir: './journals',
  filter: { direction: ['in', 'out'] },
  ringSize: 200,
  rotation: { maxFileBytes: 64 * 1024 * 1024, gzip: true },
})

rec.attach(bot._client)            // or any minecraft-protocol client
rec.mark('before-click', { slot: 5 })
rec.recent({ limit: 20, direction: 'in' })
rec.find(r => r.name === 'window_items')
rec.stats()
rec.flushNow()
await rec.close('done')            // flush → footer → compact closed segments
rec.detach()
```

Events: `record`, `marker`, `segment`, `drop`, `error`, `close`.
- `error` has a default listener; recording must never crash the bot.
- `mark(label, data)` returns the marker `seq`.
- `close()` is idempotent and awaitable.
- `flushNow()` forces the current buffer to disk.

### Mineflayer plugin

```js
const packetJournal = require('packet-journal/mineflayer')

bot.loadPlugin(packetJournal({ outDir: './journals' }))
bot.journal.mark('step-1')         // recorder instance
```

- Plugin factory returns `(bot) => {...}`.
- Reads `bot.options.brand`, `bot._client.options`, attaches immediately.
- Closes on `bot.once('end')` (best-effort) and exposes `bot.journal`.
- Does not reconnect; a new bot gets a new session.

### Reader

```js
const { openJournal, revive } = require('packet-journal/reader')

const j = await openJournal('./journals')    // file, dir, or array
j.header                                      // merged header + session_info
for await (const rec of j.query({
  direction: 'in', name: /window_/, markers: true
})) { /* ... */ }
console.log(await j.stats())
```

- Directory discovery groups by `sid`, merges segments, selects newest session by default.
- Options: `{ sessionId, all, strict }`.
- `query({ direction, state, name, nameRegex, sinceSeq, untilSeq, afterMarker, beforeMarker, markers, limit, payloadGrep })`.
- `markers()`, `validate()`, `stats()`, `close()`.
- Streaming, gzip auto-detect, tolerates crash-truncated final line unless `strict`.
- `revive(value)` restores BigInt/Buffer sentinels.

### Exports map

```json
{
  ".": "./src/index.js",
  "./mineflayer": "./src/mineflayer.js",
  "./reader": "./src/reader.js",
  "./format": "./src/format.js",
  "./serialize": "./src/serializer.js",
  "./package.json": "./package.json"
}
```

---

## 5. Journal schema v1 (normative)

NDJSON; one compact JSON object per line. Every line has:
`v` (schema), `sid` (ULID), `pv` (protocol version), `seq`, `t` (monotonic µs since start), `wall` (epoch ms), `type`.
Packet records add `dir`, `state`, `name`, `payload`; `raw` records add `payload` only (base64).

Short `sid`/`pv` are used on each line for size; the header carries full `sessionId` and `protocolVersion`. The reader normalizes both.

### Header (first line of every segment)

```json
{"type":"header","v":1,"sid":"01JD...","sessionId":"01JD...","segment":0,
 "createdAt":"2026-12-09T17:20:00.000Z","startedWallMs":1765291200000,
 "recorder":{"name":"packet-journal","version":"0.1.0"},
 "runtime":{"node":"24.22.3","platform":"win32"},
 "client":{"protocolVersion":769,"minecraftVersion":"1.21.4","username":"...",
   "clientBrand":"vanilla","server":{"host":"localhost","port":25565},
   "attachPoint":"pre-login"},
 "options":{"filter":{...},"sampling":{...},"redaction":"default",
   "maxPayloadBytes":262144,"rotation":{...},"ringSize":200}}
```

### Packet

```json
{"type":"packet","v":1,"sid":"01JD...","pv":769,"seq":42,"t":12345678,
 "wall":1765291212345,"dir":"in","state":"play","name":"window_items",
 "payload":{"windowId":1,"items":[...]},"bytes":87,"truncated":false,
 "redacted":["payload.message"]}
```

Optional fields: `bundle` (id), `bundleBoundary` (`start`|`end`), `id` (packet id if metadata provides it), `replayable` (false for raw).

### Marker

```json
{"type":"marker","v":1,"sid":"01JD...","pv":769,"seq":43,"t":12346000,
 "wall":1765291213000,"label":"before-click","data":{"slot":5}}
```

### Other record types

| Type | Fields / purpose |
|---|---|
| `session_info` | Late metadata: `{set:{clientBrand, protocolVersion, minecraftVersion, username}}`. Reader merges. |
| `raw` | Outbound raw buffer: `{dir:"out", payload:{"$type":"buffer",...}, replayable:false}`. |
| `drop` | `{count, reason, windowMs}` aggregated backpressure/writer drop notice. |
| `error` | `{name?, state?, message}` sanitized serialization failure; no payload. |
| `footer` | Segment close: end times, reason, per-segment counts, segment index. |

### Invariants
- `seq` is global per session, assigned at emit time, **no gaps**. Filtered/sampled packets are counted, not emitted. Markers/drops/raw/footers consume seq.
- `t` is monotonic microseconds since session start; `wall` is epoch ms.
- `state` is nmp's state string.
- `payload` is always JSON-safe and revivable.
- Footer is best-effort; crashed journals may end mid-line.
- Readers ignore unknown record types/fields within `v:1`; breaking changes bump to `v:2`.

### JSON-safe sentinels

| JS value | Encoding |
|---|---|
| BigInt | `{"$type":"bigint","value":"184..."}` |
| Buffer / typed array | `{"$type":"buffer","encoding":"base64","data":"..."}` |
| Circular ref | `{"$type":"ref","path":"$.payload.foo"}` |
| `undefined` | `{"$type":"undefined"}` |
| `NaN` / `±Infinity` | `{"$type":"number","value":"NaN"}` |
| Truncated payload | `{"$truncated":true,"bytes":123456,"head":"...first 8 KiB..."}` |

Limits: depth 32, 10k array items, 1 MiB strings, 256 KiB payload default. Redaction runs before truncation.

### Segments and naming
- Active: `journal-<utcstamp>-<sid8>.part-0001.ndjson`.
- Closed + compressed: `...part-0001.ndjson.gz`.
- Every segment has header/footer and the same `sid`; reader sorts by header `segment`.
- Raw is deleted only after gzip succeeds; on gzip failure the raw file is kept.

---

## 6. Config defaults

```js
{
  outDir: '.',
  filePrefix: 'journal',
  sessionId: ulid(),
  maxPayloadBytes: 262144,
  truncatePreviewBytes: 8192,
  maxDepth: 32,
  maxArrayLength: 10000,
  maxStringLength: 1048576,

  filter: {
    direction: null,
    states: null,
    names: null,
    nameRegex: null,
    sampleRate: 1,
    sampleSeed: 1,
  },
  redaction: 'default',              // 'default' | 'strict' | 'none' | Rule[]
  ringSize: 200,
  ringMaxBytes: 8 * 1024 * 1024,

  flush: { intervalMs: 250, fsyncIntervalMs: 2000 },
  maxQueueBytes: 32 * 1024 * 1024,

  rotation: {
    maxFileBytes: 64 * 1024 * 1024,
    maxRecords: null,
    maxDurationMs: null,
    gzip: true,
    gzipLevel: 6,
  },

  header: { redactServer: false, redactUsername: false },
  captureRawWrites: true,
  allowUnknownProtocol: false,
  silent: false,
}
```

- Fail fast on invalid config at construction.
- Never throw during packet capture.
- Sampling is deterministic per session (seeded xorshift), so reruns are reproducible.
- Filtering/sampling counters are reported in stats/footer.

---

## 7. Redaction defaults

- Chat: `chat_message.message`, legacy `chat.message`, `chat_command.command`, signed variants.
- Auth: `login_plugin_response.data`.
- Cookies: `cookie_store` payload/cookies.
- Encryption: `encryption_begin` `sharedSecret`, `verifyToken`.
- `strict`: also redacts header host/username and all non-brand `custom_payload` data.
- Markers are redacted through the same rules.
- Structure preserved; leaves replaced with `[redacted]`; paths listed in the record's `redacted` array.
- Rules support packet name (string/regex), direction, state, and JSON path/field list, with aliases for version-renamed packets.
- Default rules are conservative: unknown future chat/auth-like packets should be easy to add; no secrets in fixture output.
- Documented in `docs/REDACTION.md`.
- Header host/username are kept by default because the brief requires them; strict mode is the privacy option.

---

## 8. Writer, rotation, backpressure, crash safety

- Synchronous JSON-safe serialization at capture; asynchronous buffered writes.
- Writer pump: enqueue line → batch writev (≤ 1 MiB or 250 ms) → optional `datasync` every 2 s.
- Queue cap 32 MiB. On overflow: drop, count, emit aggregated `drop` records. Never backpressure the bot/socket.
- Rotation by bytes/records/duration checked between records inside the pump; no interleaving.
- Active segment plain `.ndjson`; close → footer → gzip in background (concurrency 1) → delete raw after success.
- Crash safety: flush 250 ms, fsync 2 s, active file always readable, process `exit` hook does a synchronous emergency flush/footer when possible.
- `SIGINT`/`SIGTERM` handlers are opt-in only (CLI installs them); the library must not hijack the host app's signals.
- File mode `0o600` where supported.
- `close()` awaits drain, footer, fsync, and close; compression may continue in background but raw is never deleted before success.
- Reader/follower tolerate a missing footer and a truncated last line.

---

## 9. Ring, reader, query, follower

### Ring
- Last N by count and/or bytes (`ringSize`, `ringMaxBytes`).
- Stores JSON-safe records plus measured size.
- `recent({limit, direction, name, nameRegex, sinceSeq})`, `find(predicate)`, `lastMarker()`, `markers()`.

### Reader
- File/dir/file-list; gzip by magic bytes; multi-segment discover/sort by header `segment`.
- Directory with multiple sessions: newest by default; `{sessionId}` or `{all:true}`.
- Streaming async iterator; optional strict validation.
- Query filters as above; `payloadGrep` documented as slower.
- `stats()`: duration, packets/s, bytes in/out, top names, states, markers, redacted/truncated/dropped/filtered/sampled, segments, footer presence.
- `validate()`: schema, seq monotonicity, header consistency, truncated tail.
- `revive()` export.

### Follower
- Incremental follow across active file, rotation, and gzip replacement.
- Per-file offsets; dedupe by global `seq`; `fs.watch` + 250 ms polling fallback (Windows-safe).
- Used by CLI `tail -f` / `follow`.

---

## 10. CLI

Zero-dependency, `node:util.parseArgs`, binary `packet-journal`.

```
packet-journal tail <journal> [-f] [-n 50] [--direction in|out] [--name glob|regex]
                   [--state play] [--markers] [--json] [--no-color]
packet-journal query <journal> [--direction] [--name] [--regex] [--since N] [--until N]
                    [--after-marker LABEL] [--before-marker LABEL] [--limit N]
                    [--format pretty|json|ndjson] [--payload-grep REGEX]
packet-journal follow <journal> [same filters as tail]
packet-journal stats <journal> [--by name|direction|state] [--json]
packet-journal validate <journal> [--strict]
packet-journal markers <journal>
```

- Human lines: `seq  t  →/←  name  preview`; `--json` raw NDJSON.
- Colors only on TTY; `NO_COLOR`.
- Streams and respects stdout backpressure.
- Exit codes: 0 ok, 1 runtime, 2 usage.
- Invalid regex: clear message, no crash.

---

## 11. Testing and verification strategy

The user explicitly asked to **build the complete implementation first**, verify against real docs/APIs, and add formal tests afterwards. Keep that order:

### Phase A — build + runnable smoke verification (COMPLETE)
- Read nmp/mineflayer source while implementing (already verified key APIs; re-check installed versions).
- `scripts/smoke-serialize.js`: sentinels, cycles, caps.
- `scripts/smoke-record.js`: local `minecraft-protocol` server + plain nmp client; record window flow; read back; marker ordering; rotation/gzip.
- `scripts/smoke-rotate.js`: rotation to multiple gzip segments, reader/follower over finished segments, live follower offsets.
- `scripts/smoke-mineflayer.js`: local server + real Mineflayer bot + plugin wrapper.
- `scripts/smoke-online.js` (optional, manual, wired as `npm run smoke:online`): real server via env vars (`MC_HOST`, `MC_PORT`, `MC_VERSION`, `MC_USERNAME`, `MC_AUTH`, `MC_SECONDS`). Never commit credentials. (Script ready; not run, awaits credentials or a real server.)
- Acceptance-window demo: record a window flow and reconstruct state with `examples/window-audit.js` (reader only, no Mineflayer), to prove the data is sufficient.
- Replay round-trip: revive and re-encode recorded packets with nmp's serializer offline; no packets sent.

### Phase B — formal tests (COMPLETE; optional Docker/CI remain)
- Unit: serializer, redaction, filters/sampling, writer/rotation/gzip/backpressure, ring, reader, follower, CLI, format golden test.
- Integration: local nmp server; real recorder capture/replay; detach/no-leak checks.
- Acceptance: offline window-state reconstruction; replay round-trip; redaction leak checks.
- Multi-version matrix: 1.20.1 (763), 1.20.6 (766), 1.21.4 (769), 1.21.11 (774), 26.1 (775) — `test/versions.test.js` records login/play packets, validates, and checks redaction per version.
- Dockerized real server (later): `itzg/minecraft-server` (offline mode) for integration if Docker is available; otherwise local nmp server remains the default.
- CI: `.github/workflows/ci.yml` added; runs Node 22/24 on Ubuntu + Windows, `npm run smoke:serialize`, `npm test`, `npm pack --dry-run` once a remote exists.

### Formal acceptance criterion (unchanged)
An unfiltered recorded session can be replayed offline to reconstruct the exact same window state without importing Mineflayer. The audit consumer lives outside the recorder core.

---

## 12. File layout (as implemented)

```
packet-journal/
  PLAN.md
  package.json  package-lock.json  README.md  LICENSE  CHANGELOG.md  .gitignore
  bin/packet-journal.js
  src/
    index.js  recorder.js  writer.js  serializer.js  redactor.js
    filters.js  ring.js  reader.js  format.js  ulid.js  mineflayer.js  errors.js
  types/ (index.d.ts, reader.d.ts, mineflayer.d.ts, format.d.ts, serialize.d.ts)
  docs/FORMAT.md  docs/REDACTION.md
  examples/window-audit.js
  scripts/smoke-serialize.js  smoke-record.js  smoke-rotate.js  smoke-mineflayer.js
  test/
    helpers.js  support/journal-fixture.js
    serializer.test.js  redactor.test.js  filters.test.js  ring.test.js
    format.test.js  writer.test.js  reader.test.js  cli.test.js
    recorder.test.js  integration.test.js  versions.test.js
  .github/workflows/ci.yml  .gitattributes
```

---

## 13. Implementation milestones (updated order)

1. **Scaffold + recorder core** — COMPLETE: package metadata, ULID, format module, serializer/revive, redactor, filters, ring, recorder, writer (rotation/gzip/backpressure/fsync), reader, follower, CLI, Mineflayer wrapper.
2. **Smoke verification** — COMPLETE: local nmp server, rotation/gzip, Mineflayer; real API mismatches fixed.
3. **Window acceptance demo** — COMPLETE: `examples/window-audit.js`, offline reconstruction, replay round-trip.
4. **Formal test suite** — COMPLETE for 1.21.4: unit + integration + CLI + acceptance; multi-version matrix remains pending.
5. **Docs + types** — COMPLETE: README, FORMAT.md, REDACTION.md, example, types. Benchmark optional/deferred.
6. **Publish** — PENDING: git init/commit, GitHub repo, tag `v0.1.0`, optional npm publish.
7. **Suite expansion (PENDING)** — window-audit, mutator, proxy specs after user paste.

---

## 14. Publishing plan

- DONE: `git init -b main`, `.gitignore` (node_modules, journals, coverage, journals/segments), MIT license, README, CHANGELOG, `.gitattributes`, CI workflow. Three commits on `main` (recorder core; version matrix/CI/docs; online smoke).
- PENDING: public GitHub repo `packet-journal` under the user's account; tag `v0.1.0` + release notes. The working tree is clean after the docs pass.
- `gh` is missing: install via `winget install --id GitHub.cli -e` and `gh auth login`, or create the empty repo in the browser and provide the URL; then add remote and push.
- CI on push: Node 22/24, Ubuntu + Windows, `npm run smoke:serialize`, `npm test`, `npm pack --dry-run`.
- npm is optional and only with user approval; name is free. `npm whoami` currently returns 401, and `GITHUB_TOKEN` is unset. No credentials or session journals committed.

---

## 15. PENDING — wider suite notes from the user's outline

These must be specified before implementing the non-recorder components. The user will paste the detailed instructions; do not invent APIs.

### 15.1 Window-audit API and semantics (PENDING)
Must define:
- Exact query/event names.
- Pending-click timeout defaults.
- How resync causes are classified.
- Ghost-item definition.
- Packet-name aliases across 1.20 → 26.1 (window/container renames).
- Whether it is a separate package, an example, or an optional subpath.

### 15.2 Mutator API (PENDING)
Must define:
- Exact action signatures.
- Drag phases.
- Legacy action-ID vs state-ID handling.
- Validation rules.
- Replay pipeline.
- How it consumes/records the journal.
- Version differences in window-click fields across 1.20 → 26.1.

### 15.3 Proxy config and rules (PENDING)
Must define:
- Exact rule schema.
- Auth modes.
- How it records/replays.
- How it shares the mutator.
- Note: proxy contradicts the recorder's non-goal, so it must be a separate component/package, not part of the recorder core.

### 15.4 Shared protocol foundation (PARTLY DECIDED)
- Libraries: `minecraft-protocol`, `minecraft-data`, `protodef`; optional `prismarine-*` for audit/mutator.
- Version matrix above.
- Detection: `client.options.protocolVersion`, `client.version`, mineflayer `bot.protocolVersion` after connect.
- Shared version-alias module for renamed packets, used by audit/mutator/redaction, not by the recorder core.

### 15.5 Stack/layout (PARTLY DECIDED)
- Recorder: plain CJS JS, Node >=22, standalone npm `packet-journal`, no runtime deps.
- Monorepo vs separate repos for the suite: deferred until the full spec arrives. Recommendation: standalone recorder first; then a workspace monorepo or separate repos based on coupling.
- Package names for audit/mutator/proxy: pending user/name availability.

### 15.6 Testing/publishing (PARTLY DECIDED)
- Build first, smoke verify, then formal tests.
- Local nmp server for deterministic integration.
- Dockerized vanilla server later if Docker is available.
- Optional real online server smoke via env vars.
- CI matrix, MIT license, README requirements as above.

---

## 16. Decision log / defaults

| Topic | Decision |
|---|---|
| Language | Plain CJS JavaScript, JSDoc + `.d.ts` |
| Node | `>= 22` |
| Package | `packet-journal` (npm free as of 2026-12-09) |
| Recorder scope | Pure recorder + reader; no game logic |
| Window audit | Consumer/example + future package; not core |
| Version target | 1.20 through latest (26.1) and future data-supported versions |
| Version detection | `client.options.protocolVersion` primary; mineflayer fallback; `minecraft-data` optional |
| Record fields | Compact `sid`/`pv` per line; full names in header |
| Redaction | Default-on for chat/auth/cookies/encryption; header PII kept unless `strict` |
| Rotation | 64 MiB / optional records/duration; gzip closed segments |
| Ring | 200 records / 8 MiB default |
| Testing order | Build + smoke first; formal tests after |
| Repo | Public GitHub `packet-journal`, MIT, tag `v0.1.0` |
| npm publish | Optional, only on request |

---

## 17. Open questions before implementation

1. Paste the additional instructions for window-audit / mutator / proxy; confirm whether they are separate packages or part of one suite.
2. Confirm the suite layout (standalone recorder first vs monorepo now).
3. Confirm license holder name and GitHub username/repo URL for publishing.
4. Confirm whether "online testing" means a real remote server (credentials/address later) or a Dockerized local vanilla server.
5. Confirm default redaction scope (chat/auth/cookies/encryption redacted, header host/username kept).
