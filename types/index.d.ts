// Type definitions for packet-journal
// Project: https://github.com/packet-journal/packet-journal
// Definitions by: packet-journal contributors

/// <reference types="node" />

import { EventEmitter } from 'node:events'

export type Direction = 'in' | 'out'
export type ProtocolState = 'handshaking' | 'status' | 'login' | 'configuration' | 'play' | string
export type RedactionMode = 'none' | 'default' | 'strict'

export type JsonSafePrimitive = string | number | boolean | null
export interface JsonSafeObject { [key: string]: JsonSafeValue }
export interface JsonSafeArray extends Array<JsonSafeValue> {}
export type JsonSafeValue = JsonSafePrimitive | JsonSafeObject | JsonSafeArray

export interface RedactionRule {
  names?: string | RegExp | Array<string | RegExp>
  name?: string | RegExp | Array<string | RegExp>
  directions?: Direction | Direction[]
  direction?: Direction | Direction[]
  states?: ProtocolState | ProtocolState[]
  state?: ProtocolState | ProtocolState[]
  fields: string[]
  replacement?: unknown
  when?: (payload: Record<string, unknown>) => boolean
}

export type RedactionConfig =
  | RedactionMode
  | RedactionRule[]
  | {
      mode?: RedactionMode
      rules?: RedactionRule[]
    }

export interface FilterOptions {
  direction?: Direction | Direction[]
  directions?: Direction | Direction[]
  state?: ProtocolState | ProtocolState[]
  states?: ProtocolState | ProtocolState[]
  name?: string | string[]
  names?: string | string[]
  nameRegex?: RegExp | string
  regex?: RegExp | string
  sampleRate?: number
  sampleSeed?: number
}

export interface FlushOptions {
  /** How often the writer wakes up to drain its queue. Default 250. */
  intervalMs?: number
  /** How often the open segment is fsynced. Default 2000. Set 0 to fsync after every flush. */
  fsyncIntervalMs?: number
}

export interface RotationOptions {
  /** Rotate after this many bytes. Default 64 MiB. Set 0 or null to disable. */
  maxFileBytes?: number | null
  /** Rotate after this many records. Default null (disabled). */
  maxRecords?: number | null
  /** Rotate after this much wall time. Default null (disabled). */
  maxDurationMs?: number | null
  /** Gzip closed segments. Default true. */
  gzip?: boolean
  /** Gzip level 0-9. Default 6. */
  gzipLevel?: 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9
}

export interface RecorderOptions {
  /** Directory for journal segments. Default ".". */
  outDir?: string
  /** File name prefix. Default "journal". */
  filePrefix?: string
  /** Filter packets before serialization/redaction. */
  filter?: FilterOptions
  /** Redaction mode, custom rules, or both. Default "default". */
  redaction?: RedactionConfig
  /** Maximum serialized payload bytes before a preview-only record. Default 256 KiB. */
  maxPayloadBytes?: number
  /** Number of payload characters kept when truncating. Default 8192. */
  truncatePreviewBytes?: number
  /** Maximum object/array nesting depth. Default 32. */
  maxDepth?: number
  /** Maximum array length per value. Default 10000. */
  maxArrayLength?: number
  /** Maximum string length per value. Default 1 MiB. */
  maxStringLength?: number
  /** Maximum buffer bytes per value before truncation. Default 256 KiB. */
  maxBufferBytes?: number
  /** In-memory record ring size. Default 200. */
  ringSize?: number
  /** In-memory ring byte cap. Default 8 MiB. */
  ringMaxBytes?: number
  /** Hard cap on bytes waiting to be written; records are dropped past it. Default 32 MiB. */
  maxQueueBytes?: number
  flush?: FlushOptions
  rotation?: RotationOptions
  /** Capture client.writeRaw() buffers as raw records. Default true. */
  captureRawWrites?: boolean
  /** Close the journal when the client emits "end". Default true. */
  closeOnClientEnd?: boolean
  /** Allow attaching when the protocol version cannot be determined. Default false. */
  allowUnknownProtocol?: boolean
  /** Suppress default error logging. Default false. */
  silent?: boolean
  /** Explicit session id (ULID by default). */
  sessionId?: string
  /** Protocol version override. */
  protocolVersion?: number | null
  /** Minecraft version string override, e.g. "1.21.4". */
  minecraftVersion?: string | null
  /** Username override. */
  username?: string | null
  /** Client brand override. */
  clientBrand?: string | null
  /** Server metadata override. */
  server?: { host?: string | null; port?: number | null } | null
}

export interface NormalizedOptions extends RecorderOptions {
  filter: FilterOptions
  flush: Required<FlushOptions>
  rotation: Required<RotationOptions>
  redaction: RedactionConfig
  outDir: string
  filePrefix: string
}

export interface SessionMetadata {
  protocolVersion: number | null
  minecraftVersion: string | null
  username: string | null
  clientBrand: string | null
  server: { host: string | null; port: number | null }
}

export interface HeaderRecord {
  type: 'header'
  v: number
  sid: string
  sessionId: string
  segment: number
  createdAt: string
  startedWallMs: number
  segmentOpenedAt: number
  recorder: { name: string; version: string }
  runtime: { node: string; platform: string }
  client: {
    protocolVersion: number | null
    minecraftVersion: string | null
    username: string | null
    clientBrand: string | null
    server: { host: string | null; port: number | null }
    attachPoint: 'pre-login' | 'mid-session'
  }
  options: Record<string, unknown>
  redacted?: string[]
}

export interface PacketRecord {
  type: 'packet'
  v: number
  sid: string
  pv: number | null
  seq: number
  /** Microseconds since the recorder attached. */
  t: number
  wall: number
  dir: Direction
  state: ProtocolState
  name: string
  id?: number
  bundle?: number
  bundleBoundary?: 'start' | 'end'
  payload: JsonSafeValue
  /** Serialized payload bytes. */
  bytes: number
  truncated?: boolean
  truncationReasons?: string[]
  redacted?: string[]
  replayable?: false
}

export interface RawRecord {
  type: 'raw'
  v: number
  sid: string
  pv: number | null
  seq: number
  t: number
  wall: number
  dir: 'out'
  state: ProtocolState
  payload: JsonSafeValue
  bytes: number
  replayable: false
  truncated?: boolean
  truncationReasons?: string[]
}

export interface MarkerRecord {
  type: 'marker'
  v: number
  sid: string
  pv: number | null
  seq: number
  t: number
  wall: number
  label: string
  data: JsonSafeValue
  bytes: number
  truncated?: boolean
  redacted?: string[]
}

export interface SessionInfoRecord {
  type: 'session_info'
  v: number
  sid: string
  pv: number | null
  seq: number
  t: number
  wall: number
  set: Partial<SessionMetadata>
}

export interface DropRecord {
  type: 'drop'
  v: number
  sid: string
  pv: number | null
  seq: number
  t: number
  wall: number
  count: number
  reason: string
  windowMs: number
}

export interface ErrorRecord {
  type: 'error'
  v: number
  sid: string
  pv: number | null
  seq: number
  t: number
  wall: number
  message: string
}

export interface FooterRecord {
  type: 'footer'
  v: number
  sid: string
  pv: number | null
  t: number
  wall: number
  segment: number
  reason: string
  openedAt: number
  endedAt: number
  segmentBytes: number
  segmentRecords: number
  file: string
  counts: Record<string, number>
  segments: Array<{
    index: number
    file: string
    gzFile: string | null
    records: number
    bytes: number
    compressed: boolean
  }>
}

export type JournalRecord =
  | HeaderRecord
  | PacketRecord
  | RawRecord
  | MarkerRecord
  | SessionInfoRecord
  | DropRecord
  | ErrorRecord
  | FooterRecord

export interface Counters {
  seen: number
  captured: number
  filtered: number
  sampled: number
  markers: number
  errors: number
  dropped: number
  truncated: number
  redacted: number
  in: number
  out: number
}

export interface WriterStats {
  sessionId: string
  baseName: string
  outDir: string
  currentFile: string | null
  files: string[]
  segments: Array<{
    index: number
    file: string
    gzFile: string | null
    bytes: number
    records: number
    openedAt: number
    endedAt: number
    compressed: boolean
  }>
  queuedBytes: number
  queuedRecords: number
  dropped: number
  failed: boolean
  closed: boolean
}

export interface RecorderStats {
  sessionId: string
  protocolVersion: number | null
  minecraftVersion: string | null
  attached: boolean
  closed: boolean
  startedWall: number | null
  counters: Counters
  ring: { records: number; bytes: number }
  writer: WriterStats | null
  files: string[]
}

export interface RecentOptions {
  limit?: number
  name?: string | RegExp
  nameRegex?: string | RegExp
  direction?: Direction
  state?: ProtocolState
  type?: JournalRecord['type'] | JournalRecord['type'][]
  sinceSeq?: number
  untilSeq?: number
}

export interface MinecraftClient extends EventEmitter {
  state?: string
  version?: string
  username?: string
  options?: Record<string, unknown>
  serializer?: { writable?: boolean }
  compressor?: unknown
  framer?: unknown
  socket?: { remoteAddress?: string; remotePort?: number }
  write(name: string, params?: unknown): unknown
  writeRaw?(buffer: Uint8Array): unknown
}

export declare class Recorder extends EventEmitter {
  constructor(options?: RecorderOptions)

  readonly options: NormalizedOptions
  readonly sessionId: string
  readonly ring: {
    count: number
    bytes: number
    recent(options?: RecentOptions): JournalRecord[]
    find(predicate: (record: JournalRecord) => boolean): JournalRecord | null
    lastMarker(): MarkerRecord | null
    markers(): MarkerRecord[]
    toArray(): JournalRecord[]
    clear(): void
  }
  readonly filter: unknown
  readonly redactor: unknown
  seq: number
  metadata: SessionMetadata
  counters: Counters
  attached: boolean
  closed: boolean
  client: MinecraftClient | null
  writer: unknown

  attach(client: MinecraftClient): this
  detach(): this
  close(reason?: string): Promise<WriterStats | RecorderStats>
  mark(label: string, data?: unknown): number
  recent(options?: RecentOptions): JournalRecord[]
  find(predicate: (record: JournalRecord) => boolean): JournalRecord | null
  lastMarker(): MarkerRecord | null
  flushNow(): Promise<void>
  stats(): RecorderStats
  emitSessionInfo(patch: Partial<SessionMetadata>): SessionInfoRecord | null
  capturePacket(
    info: { direction: Direction; state: ProtocolState; name: string | null; id?: number },
    data: unknown,
    extras?: { bundle?: { id: number; boundary?: 'start' | 'end' } }
  ): void

  on(event: 'record', listener: (record: JournalRecord) => void): this
  on(event: 'marker', listener: (record: MarkerRecord) => void): this
  on(event: 'attach', listener: (client: MinecraftClient) => void): this
  on(event: 'detach', listener: () => void): this
  on(event: 'close', listener: (reason: string) => void): this
  on(event: 'drop', listener: (drop: { count: number; reason: string }) => void): this
  on(event: 'error', listener: (error: Error) => void): this
  once(event: string, listener: (...args: any[]) => void): this
}

export interface QueryOptions {
  direction?: Direction | Direction[]
  state?: ProtocolState | ProtocolState[]
  name?: string | string[] | RegExp
  nameRegex?: string | RegExp
  payloadGrep?: string | RegExp
  afterMarker?: string
  beforeMarker?: string
  sinceSeq?: number
  untilSeq?: number
  limit?: number
  markers?: boolean
  decode?: boolean
  types?: JournalRecord['type'][]
  includeControl?: boolean
  includeRaw?: boolean
}

export interface JournalStats {
  sessionId: string
  header: HeaderRecord
  files: string[]
  packets: number
  inbound: number
  outbound: number
  markers: number
  drops: number
  errors: number
  redacted: number
  truncated: number
  bytes: number
  inboundBytes: number
  outboundBytes: number
  durationUs: number
  startedAt: string | null
  endedAt: string | null
  seq: { min: number | null; max: number | null }
  topPackets: Array<{ name: string; count: number }>
  states: Record<string, number>
  types: Record<string, number>
  footers: number
  warnings: Array<{ file?: string; error: string }>
}

export interface ValidationIssue {
  file?: string
  line?: number
  seq?: number
  issue: string
}

export interface ValidationReport {
  ok: boolean
  sessionId: string
  files: string[]
  records: number
  issues: ValidationIssue[]
  warnings: Array<{ file?: string; error: string }>
}

export declare class Journal {
  readonly sid: string
  readonly header: HeaderRecord
  readonly files: string[]
  readonly segments: Array<{ file: string; segment: number }>
  readonly strict: boolean
  readonly warnings: Array<{ file?: string; error: string }>
  closed: boolean

  records(): AsyncGenerator<JournalRecord, void, void>
  query(options?: QueryOptions): AsyncGenerator<JournalRecord, void, void>
  markers(): AsyncGenerator<MarkerRecord, void, void>
  stats(): Promise<JournalStats>
  validate(options?: { strict?: boolean }): Promise<ValidationReport>
  getMergedHeader(): Promise<HeaderRecord>
  close(): void
}

export interface DiscoveredSession {
  sid: string
  header: HeaderRecord
  files: Array<{ file: string; segment: number; header: HeaderRecord }>
}

export declare function discoverSessions(
  input: string | string[],
  options?: { sessionId?: string; strict?: boolean; gzipCache?: Map<string, boolean> }
): Promise<DiscoveredSession[]>

export declare function expandPaths(input: string | string[]): Promise<string[]>

export declare class JournalFollower {
  constructor(input: string | string[], options?: {
    intervalMs?: number
    startSeq?: number
    fromCurrent?: boolean
    sessionId?: string
    markers?: boolean
  })
  readonly input: string | string[]
  sessionId?: string
  stop(): void
  follow(): AsyncGenerator<JournalRecord, void, void>
}

export declare function openJournal(
  input: string | string[],
  options?: { sessionId?: string; strict?: boolean; gzipCache?: Map<string, boolean> }
): Promise<Journal>

export declare function openJournals(
  input: string | string[],
  options?: { sessionId?: string; strict?: boolean; gzipCache?: Map<string, boolean> }
): Promise<Journal[]>

export interface SerializerOptions {
  maxDepth?: number
  maxArrayLength?: number
  maxStringLength?: number
  maxObjectKeys?: number
  maxBufferBytes?: number
}

export interface SafeValue {
  value: JsonSafeValue
  truncated: boolean
  reasons: string[]
}

export declare function toJsonSafe(value: unknown, options?: SerializerOptions): SafeValue
export declare function revive(value: JsonSafeValue): unknown
export declare function encodePayload(value: unknown, options?: SerializerOptions & {
  maxPayloadBytes?: number
  truncatePreviewBytes?: number
}): {
  payload: JsonSafeValue
  bytes: number
  originalBytes: number
  truncated: boolean
  reasons: string[]
}

export declare function validateRecord(record: unknown): string[]
export declare function normalizeRecord(record: Record<string, unknown>): JournalRecord

export declare const SCHEMA_VERSION: number
export declare const DEFAULTS: Required<RecorderOptions>

export declare function createRecorder(options?: RecorderOptions): Recorder
export declare function attach(client: MinecraftClient, options?: RecorderOptions): Recorder
export declare function createRedactor(config?: RedactionConfig): {
  mode: RedactionMode | 'custom'
  ruleCount: number
  redact(
    name: string | null,
    direction: Direction,
    state: ProtocolState,
    payload: Record<string, unknown>
  ): { payload: Record<string, unknown>; redacted: string[] }
}
export declare const DEFAULT_RULES: RedactionRule[]
export declare const version: string
