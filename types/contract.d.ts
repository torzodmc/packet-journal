import type { Journal, JournalHeader } from './index'

export type SuiteDirection = 'c2s' | 's2c'
export type SuiteState = 'handshake' | 'status' | 'login' | 'configuration' | 'play'

export interface SuiteSessionHeader {
  v: 'suite.session/1'
  sessionId: string
  startedAt: string
  timeUnit: 'ms'
  minecraftVersion: string
  protocolVersion: number | null
  generator: { name: string; version: string }
  direction: 'both' | SuiteDirection
  recording: 'all' | 'containers' | 'custom'
  connection?: { remote?: string; local?: string; username?: string }
  redaction?: { level: 'none' | 'default' | 'strict'; fields: string[] }
  rotation?: { sequence: number; previousFile?: string }
  notes?: string
}

export interface SuitePacketRecord {
  v: 'suite.packet/1'
  seq: number
  /** Milliseconds since session start. */
  t: number
  wall?: string
  dir: SuiteDirection
  state: SuiteState
  name: string
  id?: number
  payload: unknown
  bytes?: number
  stream: 'observed' | 'effective' | 'synthetic'
  origin: 'client' | 'server' | 'rule' | 'mutator' | 'replay' | 'synthetic'
  sourceSeq?: number
  raw?: string
  rawComplete?: boolean
  replayable: boolean
  truncated?: boolean
  redacted?: string[]
  annotations?: Record<string, unknown>
}

export interface SuiteMarkerRecord {
  v: 'suite.marker/1'
  seq: number
  t: number
  wall?: string
  kind:
    | 'marker'
    | 'session'
    | 'audit'
    | 'mutation'
    | 'annotation'
    | 'drop'
    | 'error'
    | 'metrics'
  label: string
  data: unknown
}

export interface SuiteFooterRecord {
  v: 'suite.footer/1'
  endedAt: string
  reason: string
  counts: Record<string, number>
  sha256?: string
}

export type SuiteRecord = SuiteSessionHeader | SuitePacketRecord | SuiteMarkerRecord | SuiteFooterRecord

export const SESSION_CONTRACT: 'suite.session/1'
export const PACKET_CONTRACT: 'suite.packet/1'
export const MARKER_CONTRACT: 'suite.marker/1'
export const FOOTER_CONTRACT: 'suite.footer/1'

/** Convert packet-journal's tagged values into canonical JSON tags. */
export function fromJournalTags(value: unknown): unknown

export function headerToSession(header: JournalHeader): SuiteSessionHeader

export function recordToSuite(record: unknown): SuiteRecord | null

export function footerToRecord(record: unknown): SuiteFooterRecord

/** Stream one packet-journal session as suite/1 records. */
export function toSuite(journal: Journal): AsyncGenerator<SuiteRecord, void, unknown>
