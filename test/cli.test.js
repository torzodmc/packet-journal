'use strict'

const { test } = require('node:test')
const assert = require('node:assert/strict')
const path = require('node:path')
const { spawn, spawnSync } = require('node:child_process')
const { writeFixture, SID_A, SID_B } = require('./support/journal-fixture')

const CLI = path.join(__dirname, '..', 'bin', 'packet-journal.js')

function run (args, options = {}) {
  return spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', ...options })
}

function parseNdjson (stdout) {
  return stdout.split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line))
}

test('CLI help and unknown commands', () => {
  const help = run(['help'])
  assert.equal(help.status, 0)
  assert.match(help.stdout, /packet-journal/)
  assert.match(help.stdout, /sessions/)
  assert.match(help.stdout, /validate/)

  const noArgs = run([])
  assert.equal(noArgs.status, 0)
  assert.match(noArgs.stdout, /Usage:/)

  const unknown = run(['bogus'])
  assert.equal(unknown.status, 2)
  assert.match(unknown.stderr, /Unknown command/)
})

test('CLI sessions lists every session and --json exposes details', () => {
  const fixture = writeFixture()

  const text = run(['sessions', fixture.dir])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, new RegExp(SID_A))
  assert.match(text.stdout, new RegExp(SID_B))
  assert.match(text.stdout, /Alice/)
  assert.match(text.stdout, /Bob/)

  const json = run(['sessions', fixture.dir, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const sessions = JSON.parse(json.stdout)
  assert.equal(sessions.length, 2)
  assert.deepEqual(sessions.map(session => session.sessionId), [SID_B, SID_A])
  assert.equal(sessions.find(session => session.sessionId === SID_A).segments, 2)
})

test('CLI stats works as text and JSON with a session selector', () => {
  const fixture = writeFixture()

  const text = run(['stats', fixture.dir, '--session', SID_A])
  assert.equal(text.status, 0, text.stderr)
  assert.match(text.stdout, new RegExp(`Session ${SID_A}`))
  assert.match(text.stdout, /packets\s+6/)
  assert.match(text.stdout, /markers\s+1/)
  assert.match(text.stdout, /dropped\s+3/)

  const json = run(['stats', fixture.dir, '--session', SID_A, '--json'])
  assert.equal(json.status, 0, json.stderr)
  const stats = JSON.parse(json.stdout)
  assert.equal(stats.sessionId, SID_A)
  assert.equal(stats.packets, 6)
  assert.equal(stats.markers, 1)
  assert.equal(stats.drops, 3)
})

test('CLI query filters names, direction, regex, payload, and sequence', () => {
  const fixture = writeFixture()

  const name = run(['query', fixture.dir, '--session', SID_A, '--name', 'open_window'])
  assert.equal(name.status, 0, name.stderr)
  const named = parseNdjson(name.stdout)
  assert.equal(named.length, 1)
  assert.equal(named[0].name, 'open_window')

  const direction = run(['query', fixture.dir, '--session', SID_A, '--dir', 'out'])
  assert.equal(direction.status, 0, direction.stderr)
  assert.deepEqual(parseNdjson(direction.stdout).map(record => record.name), ['window_click'])

  const regex = run(['query', fixture.dir, '--session', SID_A, '--regex', '^window_'])
  assert.equal(regex.status, 0, regex.stderr)
  assert.deepEqual(parseNdjson(regex.stdout).map(record => record.name), ['window_click'])

  const payload = run(['query', fixture.dir, '--session', SID_A, '--payload', 'stateId'])
  assert.equal(payload.status, 0, payload.stderr)
  assert.deepEqual(parseNdjson(payload.stdout).map(record => record.name), ['window_click'])

  const seq = run(['query', fixture.dir, '--session', SID_A, '--since-seq', '5', '--limit', '2'])
  assert.equal(seq.status, 0, seq.stderr)
  assert.deepEqual(parseNdjson(seq.stdout).map(record => record.seq), [5, 8])

  const control = run(['query', fixture.dir, '--session', SID_A, '--include-control'])
  assert.equal(control.status, 0, control.stderr)
  assert.ok(parseNdjson(control.stdout).some(record => record.type === 'header'))
})

test('CLI markers and validate', () => {
  const fixture = writeFixture()

  const markers = run(['markers', fixture.dir, '--session', SID_A])
  assert.equal(markers.status, 0, markers.stderr)
  assert.match(markers.stdout, /mid/)

  const markersJson = run(['markers', fixture.dir, '--session', SID_A, '--json'])
  assert.equal(markersJson.status, 0, markersJson.stderr)
  assert.equal(JSON.parse(markersJson.stdout).label, 'mid')

  const validate = run(['validate', fixture.dir])
  assert.equal(validate.status, 0, validate.stderr)
  assert.match(validate.stdout, /ok/)
  assert.match(validate.stdout, /14 records/)

  const validateJson = run(['validate', fixture.dir, '--session', SID_A, '--json'])
  assert.equal(validateJson.status, 0, validateJson.stderr)
  const report = JSON.parse(validateJson.stdout)
  assert.equal(report.ok, true)
  assert.deepEqual(report.issues, [])
})

test('CLI reports missing paths and validation failures', () => {
  const missing = run(['stats', path.join(__dirname, 'does-not-exist')])
  assert.notEqual(missing.status, 0)
  assert.match(missing.stderr, /not found|No packet journal/i)

  const fixture = writeFixture()
  // Corrupt a copy by removing increasing sequence order.
  const fs = require('node:fs')
  const badDir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'packet-journal-cli-bad-'))
  const file = path.join(badDir, 'bad.ndjson')
  fs.writeFileSync(file, [
    JSON.stringify({ type: 'header', v: 1, sid: SID_A, sessionId: SID_A, segment: 0 }),
    JSON.stringify({ type: 'packet', v: 1, sid: SID_A, pv: 769, seq: 1, t: 1, wall: 1, dir: 'in', state: 'play', name: 'a', payload: {} }),
    JSON.stringify({ type: 'packet', v: 1, sid: SID_A, pv: 769, seq: 1, t: 2, wall: 2, dir: 'in', state: 'play', name: 'b', payload: {} })
  ].join('\n') + '\n')

  const bad = run(['validate', badDir])
  assert.equal(bad.status, 1)
  assert.match(bad.stdout, /FAILED/)
  assert.match(bad.stdout, /seq is not strictly increasing/)
})

test('CLI tail follows a finished journal from the start', async () => {
  const fixture = writeFixture()
  const child = spawn(process.execPath, [
    CLI,
    'tail',
    fixture.dir,
    '--session',
    SID_A,
    '--from-start',
    '--interval',
    '20'
  ], { stdio: ['ignore', 'pipe', 'pipe'] })

  let stdout = ''
  let stderr = ''
  child.stdout.setEncoding('utf8')
  child.stderr.setEncoding('utf8')
  child.stdout.on('data', chunk => { stdout += chunk })
  child.stderr.on('data', chunk => { stderr += chunk })

  const deadline = setTimeout(() => child.kill(), 8000)

  try {
    await new Promise((resolve, reject) => {
      const poll = setInterval(() => {
        if (stdout.split(/\r?\n/).filter(Boolean).length >= 7) {
          clearInterval(poll)
          resolve()
        }
      }, 25)
      child.once('exit', code => {
        clearInterval(poll)
        reject(new Error(`tail exited early with ${code}: ${stderr}`))
      })
      child.once('error', err => {
        clearInterval(poll)
        reject(err)
      })
    })
  } finally {
    clearTimeout(deadline)
    child.kill()
  }

  const records = parseNdjson(stdout)
  assert.deepEqual(records.map(record => record.seq), [0, 1, 2, 3, 5, 8, 9])
  assert.ok(records.some(record => record.type === 'marker'))
})
