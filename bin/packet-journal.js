#!/usr/bin/env node
'use strict'

const path = require('node:path')
const {
  openJournal,
  openJournals,
  JournalFollower,
  discoverSessions,
  expandPaths
} = require('../src/reader')
const { version } = require('../src/format')

function usage () {
  return `packet-journal ${version()}

Usage:
  packet-journal <command> [options]

Commands:
  sessions <path...>            List recorded sessions
  stats <path...>               Summarize a session
  query <path...>               Print matching records as NDJSON
  tail <path...>                Follow a live or finished session
  validate <path...>            Check journal integrity
  markers <path...>             List markers in a session
  help                          Show this help

Common options:
  --session <id|prefix>         Select a session
  --dir in|out                  Filter by direction
  --state <name>                Filter by protocol state
  --name <name>                 Filter by packet name (repeatable)
  --regex <pattern>             Filter packet names by regex
  --payload <text|/regex/'>     Filter by payload text or regex
  --after-marker <label>        Start after a marker
  --before-marker <label>       Stop before a marker
  --since-seq <n>               Start at a sequence number
  --until-seq <n>               Stop at a sequence number
  --limit <n>                   Maximum records to print
  --include-control             Include header/footer/session_info records
  --include-raw                 Include raw outbound writes
  --json                        Print JSON instead of NDJSON where applicable
  --strict                      Fail on malformed lines
  --interval <ms>               Poll interval for tail/follow (default 250)
  --from-start                  For tail: read existing records first
  --no-markers                  For tail: hide marker records
  --help                        Show help

Paths may be files, directories, or .ndjson.gz segments.
`
}

function parseArgs (argv) {
  const args = { _: [], names: [] }
  const booleanFlags = new Set([
    'include-control',
    'include-raw',
    'json',
    'strict',
    'from-start',
    'no-markers',
    'help'
  ])

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!arg.startsWith('--')) {
      args._.push(arg)
      continue
    }

    const eq = arg.indexOf('=')
    const key = eq === -1 ? arg.slice(2) : arg.slice(2, eq)
    let value

    if (eq !== -1) value = arg.slice(eq + 1)
    else if (booleanFlags.has(key)) value = true
    else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) value = argv[++i]
    else value = true

    if (value === 'true') value = true
    else if (value === 'false') value = false
    else if (typeof value === 'string' && /^-?\d+$/.test(value)) value = Number(value)

    if (key === 'name') {
      args.names.push(String(value))
      continue
    }

    args[key] = value
  }

  return args
}

function buildQuery (args) {
  const names = args.names.length > 0 ? args.names : args.name
  let nameRegex = args.regex
  if (nameRegex && nameRegex.startsWith('/') && nameRegex.endsWith('/')) {
    nameRegex = nameRegex.slice(1, -1)
  }

  let payloadGrep = args.payload
  if (typeof payloadGrep === 'string' && payloadGrep.startsWith('/') && payloadGrep.endsWith('/')) {
    payloadGrep = new RegExp(payloadGrep.slice(1, -1))
  }

  return {
    direction: args.dir,
    state: args.state,
    name: names,
    nameRegex,
    payloadGrep,
    afterMarker: args['after-marker'],
    beforeMarker: args['before-marker'],
    sinceSeq: args['since-seq'],
    untilSeq: args['until-seq'],
    limit: args.limit,
    includeControl: args['include-control'] === true,
    includeRaw: args['include-raw'] === true,
    strict: args.strict === true
  }
}

function buildOpenOptions (args) {
  return {
    sessionId: args.session,
    strict: args.strict === true
  }
}

function fmtBytes (bytes) {
  if (bytes === null || bytes === undefined) return '-'
  const units = ['B', 'KiB', 'MiB', 'GiB']
  let value = bytes
  let unit = 0
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024
    unit++
  }
  return `${value >= 100 || unit === 0 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`
}

function fmtDuration (us) {
  if (!Number.isFinite(us) || us < 0) return '-'
  if (us < 1000) return `${us}us`
  if (us < 1e6) return `${(us / 1e3).toFixed(1)}ms`
  if (us < 6e7) return `${(us / 1e6).toFixed(2)}s`
  return `${(us / 6e7).toFixed(2)}min`
}

function printJson (value) {
  process.stdout.write(JSON.stringify(value, null, 2) + '\n')
}

function printNdjson (record) {
  process.stdout.write(JSON.stringify(record) + '\n')
}

async function cmdSessions (paths, args) {
  const sessions = await discoverSessions(paths, { gzipCache: new Map(), strict: args.strict === true })
  if (args.json) {
    printJson(sessions.map(session => ({
      sessionId: session.sid,
      createdAt: session.header.createdAt,
      protocolVersion: session.header.client?.protocolVersion ?? null,
      minecraftVersion: session.header.client?.minecraftVersion ?? null,
      username: session.header.client?.username ?? null,
      segments: session.files.length,
      files: session.files.map(file => file.file)
    })))
    return
  }

  if (sessions.length === 0) {
    process.stdout.write('No sessions found.\n')
    return
  }

  for (const session of sessions) {
    const header = session.header
    const client = header.client || {}
    process.stdout.write(
      `${session.sid}  ${header.createdAt || '-'}  ` +
      `mc=${client.minecraftVersion || '?'} pv=${client.protocolVersion ?? '?'} ` +
      `user=${client.username || '?'} segments=${session.files.length}\n`
    )
  }
}

async function cmdStats (paths, args) {
  const journals = args.session
    ? await openJournals(paths, buildOpenOptions(args))
    : await openJournals(paths, buildOpenOptions(args))

  if (journals.length === 0) throw new Error(`No packet journal sessions found at ${paths.join(', ')}`)

  const results = []
  for (const journal of journals) results.push(await journal.stats())

  if (args.json) {
    printJson(results.length === 1 ? results[0] : results)
    return
  }

  for (let i = 0; i < results.length; i++) {
    const stats = results[i]
    if (i > 0) process.stdout.write('\n')
    const header = stats.header.client || {}
    process.stdout.write(`Session ${stats.sessionId}\n`)
    process.stdout.write(`  minecraft   ${header.minecraftVersion || '?'} (protocol ${header.protocolVersion ?? '?'})\n`)
    process.stdout.write(`  user/server ${header.username || '?'} @ ${header.server?.host || '?'}:${header.server?.port ?? '?'}\n`)
    process.stdout.write(`  files       ${stats.files.length}\n`)
    for (const file of stats.files) process.stdout.write(`              ${file}\n`)
    process.stdout.write(`  packets     ${stats.packets} (in ${stats.inbound}, out ${stats.outbound})\n`)
    process.stdout.write(`  payload     ${fmtBytes(stats.bytes)} (in ${fmtBytes(stats.inboundBytes)}, out ${fmtBytes(stats.outboundBytes)})\n`)
    process.stdout.write(`  duration    ${fmtDuration(stats.durationUs)}\n`)
    process.stdout.write(`  markers     ${stats.markers}\n`)
    process.stdout.write(`  redacted    ${stats.redacted}\n`)
    process.stdout.write(`  truncated   ${stats.truncated}\n`)
    process.stdout.write(`  dropped     ${stats.drops}\n`)
    process.stdout.write(`  errors      ${stats.errors}\n`)
    if (stats.states && Object.keys(stats.states).length > 0) {
      process.stdout.write(`  states      ${Object.entries(stats.states).map(([k, v]) => `${k}=${v}`).join(' ')}\n`)
    }
    if (stats.topPackets.length > 0) {
      process.stdout.write('  top packets:\n')
      for (const entry of stats.topPackets) {
        process.stdout.write(`    ${String(entry.count).padStart(7)}  ${entry.name}\n`)
      }
    }
    if (stats.warnings.length > 0) {
      process.stdout.write(`  warnings    ${stats.warnings.length}\n`)
    }
  }
}

async function cmdQuery (paths, args) {
  const journal = await openJournal(paths, buildOpenOptions(args))
  for await (const record of journal.query(buildQuery(args))) {
    printNdjson(record)
  }
}

async function cmdMarkers (paths, args) {
  const journal = await openJournal(paths, buildOpenOptions(args))
  for await (const record of journal.query({ ...buildQuery(args), types: ['marker'], markers: true, includeControl: false })) {
    if (record.type !== 'marker') continue
    if (args.json) printJson(record)
    else process.stdout.write(`${record.seq}  ${record.t}us  ${record.label}  ${JSON.stringify(record.data)}\n`)
  }
}

async function cmdValidate (paths, args) {
  const journals = await openJournals(paths, buildOpenOptions(args))
  if (journals.length === 0) throw new Error(`No packet journal sessions found at ${paths.join(', ')}`)

  let failed = false
  const reports = []
  for (const journal of journals) {
    const report = await journal.validate()
    reports.push(report)
    if (!report.ok) failed = true
  }

  if (args.json) {
    printJson(reports.length === 1 ? reports[0] : reports)
  } else {
    for (const report of reports) {
      process.stdout.write(`${report.sessionId}: ${report.ok ? 'ok' : 'FAILED'} (${report.records} records, ${report.files.length} files)\n`)
      for (const issue of report.issues) {
        process.stdout.write(`  ! ${issue.file || ''}${issue.seq !== undefined ? `#${issue.seq}` : ''} ${issue.issue}\n`)
      }
    }
  }

  if (failed) process.exitCode = 1
}

async function cmdTail (paths, args) {
  const follower = new JournalFollower(paths, {
    sessionId: args.session,
    intervalMs: typeof args.interval === 'number' ? args.interval : 250,
    fromCurrent: args['from-start'] !== true,
    markers: args['no-markers'] !== true
  })

  const shutdown = () => {
    follower.stop()
  }
  process.once('SIGINT', shutdown)
  process.once('SIGTERM', shutdown)

  try {
    for await (const record of follower.follow()) {
      printNdjson(record)
    }
  } finally {
    process.removeListener('SIGINT', shutdown)
    process.removeListener('SIGTERM', shutdown)
  }
}

function resolvePathArgs (args) {
  if (args._.length > 0) return args._.map(item => path.resolve(String(item)))
  return [process.cwd()]
}

async function main () {
  const argv = process.argv.slice(2)
  if (argv.length === 0 || argv[0] === 'help' || argv[0] === '--help' || argv[0] === '-h') {
    process.stdout.write(usage())
    return
  }

  const command = argv[0]
  const args = parseArgs(argv.slice(1))

  if (args.help === true) {
    process.stdout.write(usage())
    return
  }

  const paths = resolvePathArgs(args)

  switch (command) {
    case 'sessions':
      return cmdSessions(paths, args)
    case 'stats':
      return cmdStats(paths, args)
    case 'query':
      return cmdQuery(paths, args)
    case 'markers':
      return cmdMarkers(paths, args)
    case 'validate':
      return cmdValidate(paths, args)
    case 'tail':
    case 'follow':
      return cmdTail(paths, args)
    default:
      process.stderr.write(`Unknown command: ${command}\n\n`)
      process.stderr.write(usage())
      process.exitCode = 2
  }
}

main().catch(err => {
  process.stderr.write(`packet-journal: ${err.message}\n`)
  if (process.env.PACKET_JOURNAL_DEBUG) process.stderr.write(err.stack + '\n')
  process.exitCode = 1
})
