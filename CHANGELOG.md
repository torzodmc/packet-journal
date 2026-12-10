# Changelog

## 0.1.0 – 2026-12-10

Initial release.

- Attach to `minecraft-protocol` clients and Mineflayer bots.
- Bidirectional capture with global sequence numbers, monotonic microseconds,
  wall-clock milliseconds, protocol version, state, and direction.
- NDJSON session format with per-segment headers/footers, rotation, gzip,
  asynchronous draining, fsync, queue backpressure, and a synchronous exit
  flush.
- JSON-safe payload encoding for BigInt, Buffer/typed arrays, Date, Map, Set,
  circular references, non-finite numbers, and undefined.
- Payload size/depth/array/string/buffer caps with truncation markers.
- Default redaction for chat, login-plugin payloads, cookies, and encryption
  fields; strict mode and custom rules.
- Direction/state/name/regex/sampling filters.
- In-memory ring, `mark()` markers, and live query helpers.
- Offline reader, session discovery, query, markers, stats, and validation.
- CLI: `sessions`, `stats`, `query`, `markers`, `validate`, `tail`.
- Offline window reconstruction example with `minecraft-protocol` replay
  round-trip.
- Node.js 22+, zero required runtime dependencies.
