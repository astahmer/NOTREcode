import { assert, describe, it } from '@effect/vitest'
import { Base64Url } from 'effect/encoding'
import { joins, parseReport, parseStatus, planParts, verdictOf } from '../detached.ts'
import { stubPart } from './stub-part.ts'

const status = (id: string, room: number, lines: ReadonlyArray<string> = []) =>
  parseStatus(id, ['cores 10', `room ${String(room)}`, 'free-disk-mb 9000', 'min-disk-mb 3000', 'queued 0', ...lines].join('\n'))

const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']
const times = ['ms 30000 a.test.ts', 'ms 20000 b.test.ts', 'ms 15000 c.test.ts', 'ms 5000 d.test.ts']

const done = (file: string, state = 'passed') =>
  `@@notre-file ${JSON.stringify({ file, state, at: 5, ms: 1, passed: state === 'passed' ? 2 : 1, failed: state === 'failed' ? 1 : 0, reds: state === 'failed' ? ['breaks'] : [] })}`
const report = (host: string, lines: ReadonlyArray<string>) => parseReport(host, lines.join('\n'))

describe('the plan of a detached run', () => {
  it('gives every file to exactly one host, and the longest file does not wait behind another', () => {
    const parts = planParts({ files, hosts: [status('one', 2, times), status('two', 2, times)] })
    assert.deepStrictEqual(parts.flatMap(part => part.files).sort(), files)
    assert.deepStrictEqual(
      parts.map(part => part.files[0]),
      ['a.test.ts', 'b.test.ts'],
    )
  })

  it('keeps a short run on one worker, and gives work to a host without room only when there is no other', () => {
    assert.deepStrictEqual(
      planParts({ files: ['new.test.ts'], hosts: [status('busy', 0), status('free', 3)] }).map(part => [part.workerId, part.workers]),
      [['free', 1]],
    )
    assert.strictEqual(planParts({ files, hosts: [status('busy', 0, times)] }).flatMap(part => part.files).length, 4)
  })

  it('asks for the workers the files can use, not the room at submit: the host decides when the run starts', () => {
    const asked = (room: number) => planParts({ files, hosts: [status('one', room, times)] }).map(part => part.workers)
    assert.deepStrictEqual([asked(0), asked(1), asked(6)], [[4], [4], [4]])
  })

  it('gives a file to the host that recorded it faster, when both are free', () => {
    const hosts = [status('slow', 2, ['ms 48000 a.test.ts']), status('fast', 2, ['ms 27000 a.test.ts'])]
    assert.deepStrictEqual(
      planParts({ files: ['a.test.ts'], hosts }).map(part => part.workerId),
      ['fast'],
    )
  })

  it('reads a host under its free-disk floor as full', () => {
    assert.isTrue(parseStatus('one', 'free-disk-mb 900\nmin-disk-mb 3000').diskFull)
    assert.isFalse(status('one', 1).diskFull)
  })
})

describe('joining the run the hosts already hold', () => {
  const part = (host: string, count: number, lines: ReadonlyArray<string> = ['known done', 'joinable yes']) =>
    status(host, 1, [...lines, 'known-attempt 1', `known-files ${String(count)}`])

  it('takes a whole run that ended with every file reported, or is still on its way', () => {
    assert.isTrue(joins({ hosts: [part('one', 2), part('two', 2)], files: 4, fresh: false }))
    assert.isTrue(joins({ hosts: [part('one', 4, ['known running', 'joinable yes']), status('two', 1)], files: 4, fresh: false }))
  })

  it('replaces a run that can give no whole answer: a dead part, a lost part, parts of two attempts', () => {
    assert.isFalse(joins({ hosts: [part('one', 2), part('two', 2, ['known done'])], files: 4, fresh: false }))
    assert.isFalse(joins({ hosts: [part('one', 2), status('two', 1)], files: 4, fresh: false }))
    assert.isFalse(
      joins({ hosts: [part('one', 2), status('two', 1, ['known done', 'joinable yes', 'known-attempt 0', 'known-files 2'])], files: 4, fresh: false }),
    )
    assert.isFalse(joins({ hosts: [status('one', 1)], files: 1, fresh: false }))
  })

  it('repeats an ended run when asked for a fresh one, and never one that still runs', () => {
    assert.isFalse(joins({ hosts: [part('one', 4)], files: 4, fresh: true }))
    assert.isTrue(joins({ hosts: [part('one', 4, ['known waiting', 'joinable yes'])], files: 4, fresh: true }))
  })

  it('names the tool a host lacks', () => {
    assert.strictEqual(status('one', 1, ['lacks flock']).lacks, 'flock')
  })
})

describe('the verdict of a detached run', () => {
  const green = report('one', ['state done', 'rc 0', 'whole 2', 'want a.test.ts', done('a.test.ts')])
  const other = report('two', ['state done', 'rc 0', 'whole 2', 'want b.test.ts', done('b.test.ts')])

  it('is green when every host ended with 0 and every file reported', () => {
    assert.include(verdictOf([green, other]), { _tag: 'Green', files: 2, tests: 4, unheard: 0 })
  })

  it('is not green while a host that holds a part does not answer', () => {
    assert.include(verdictOf([green]), { _tag: 'Incomplete', unheard: 1 })
  })

  it('is not green when a file never finished, when a run ended badly, or while one still runs', () => {
    const cut = report('two', ['state done', 'rc 0', 'whole 2', 'want b.test.ts', '@@notre-file {"file":"b.test.ts","state":"started","at":1}'])
    assert.deepStrictEqual(verdictOf([green, cut]).missing, ['b.test.ts'])
    assert.strictEqual(verdictOf([green, cut])._tag, 'Incomplete')
    assert.strictEqual(verdictOf([green, { ...other, exitCode: 1 }])._tag, 'Red')
    assert.strictEqual(verdictOf([green, { ...other, state: 'running' }])._tag, 'Waiting')
    assert.strictEqual(verdictOf([])._tag, 'Unknown')
  })

  it('reads only the newest attempt, so a part a returning host kept does not speak for the run that replaced it', () => {
    const stale = report('two', ['state done', 'rc 143', 'whole 1', 'attempt 0', 'want a.test.ts'])
    const newest = report('one', ['state done', 'rc 0', 'whole 1', 'attempt 1', 'want a.test.ts', done('a.test.ts')])
    assert.include(verdictOf([stale, newest]), { _tag: 'Green', files: 1, unheard: 0 })
  })

  it('counts a file two hosts hold once, so it cannot stand in for one nobody holds', () => {
    const twice = report('two', ['state done', 'rc 0', 'whole 2', 'want a.test.ts', done('a.test.ts')])
    assert.include(verdictOf([green, twice]), { _tag: 'Incomplete', unheard: 1 })
  })

  it('keeps what a narrowed run left out, and reads a run without a note as whole', () => {
    assert.strictEqual(report('one', ['state done', `note ${Base64Url.encode('Narrowed: 1 file')}`]).note, 'Narrowed: 1 file')
    assert.strictEqual(report('one', ['state done', 'note -']).note, '')
    assert.strictEqual(green.note, '')
  })

  it('names each red test', () => {
    const red = report('two', ['state done', 'rc 1', 'whole 2', 'want b.test.ts', done('b.test.ts', 'failed'), '@@log', 'AssertionError'])
    assert.deepStrictEqual(verdictOf([green, red]).reds, ['b.test.ts > breaks'])
    assert.deepStrictEqual(red.log, ['AssertionError'])
  })
})

/** The stub's parts and their checks. The parts about processes are in `detached.system.test.ts`. */
const parts = {
  verdict: 8,
  files: 5,
  gate: 3,
  seat: 2,
  order: 4,
  hosts: 7,
  workers: 5,
  limits: 4,
  verbs: 7,
  changed: 1,
  preflight: 4,
  'preflight-red': 3,
  record: 5,
  nightly: 3,
  versions: 2,
}

// These get 60 s: over three runs on m1 at load 50 to 60 (2026-12-23) each took 26 to 32 s at least once and five were cut at
// 30 s, while another run of the same code there was green. On cachyos at load 17 the longest takes 15 s.
const slow = new Set(['verdict', 'gate', 'seat', 'order', 'hosts', 'verbs', 'preflight'])

// Three parts at a time: the queue gives this file one worker, and more at once made each part outlast its limit on a loaded host.
const names = Object.entries(parts)
for (let from = 0; from < names.length; from += 3)
  describe.concurrent(`the detached client and its host script, parts ${String(from + 1)} to ${String(Math.min(from + 3, names.length))}`, () => {
    for (const [part, checks] of names.slice(from, from + 3)) stubPart(part, checks, slow.has(part) ? 60_000 : undefined)
  })
