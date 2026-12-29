import { assert, describe, it } from '@effect/vitest'
import { Base64Url } from 'effect/encoding'
import { sshArgs } from '../connection.ts'
import {
  freerHost,
  goneSenders,
  hasPlace,
  heldBy,
  joins,
  lacksVersion,
  ownRuns,
  parseReport,
  parseStatus,
  planParts,
  recordingSwitchRefusal,
  replacedBy,
  senderWordOf,
  slowedByGate,
  verdictOf,
  watchedFolders,
  wholeTreeNotice,
} from '../detached.ts'
import { stubRows } from './stub-part.ts'

const status = (id: string, room: number, lines: ReadonlyArray<string> = []) =>
  parseStatus(id, ['cores 10', `room ${String(room)}`, 'free-disk-mb 9000', 'min-disk-mb 3000', 'queued 0', ...lines].join('\n'))

/** Seconds a short run and any run would wait there. */
const waits = (short: number, any: number) => [`ahead-short ${String(short)}`, `ahead-any ${String(any)}`]

const files = ['a.test.ts', 'b.test.ts', 'c.test.ts', 'd.test.ts']
const times = ['ms 30000 a.test.ts', 'ms 20000 b.test.ts', 'ms 15000 c.test.ts', 'ms 5000 d.test.ts']

const done = (file: string, state = 'passed') =>
  `@@notre-file ${JSON.stringify({ file, state, at: 5, ms: 1, passed: state === 'passed' ? 2 : 1, failed: state === 'failed' ? 1 : 0, reds: state === 'failed' ? ['breaks'] : [] })}`
const report = (host: string, lines: ReadonlyArray<string>) => parseReport(host, lines.join('\n'))

describe('the recording switches a run carries to the worker', () => {
  it('sends a single value whole: the render baseline switch and the others alike', () => {
    assert.isUndefined(recordingSwitchRefusal('NOTRECODE_RENDER_BASELINE', '1'))
    assert.isUndefined(recordingSwitchRefusal('NOTRECODE_RENDER_BASELINE', 'b8b-config-set'))
    assert.isUndefined(recordingSwitchRefusal('NOTRECODE_SCREENSHOTS', '1'))
  })

  it('refuses a list of names with the sentence that says what to send, never cuts it', () => {
    const refused = recordingSwitchRefusal('NOTRECODE_RENDER_BASELINE', 'b8b-config-set,b8b-config-set-string')
    assert.include(refused ?? '', 'comma-separated list (b8b-config-set,b8b-config-set-string)')
    assert.include(refused ?? '', 'NOTRECODE_RENDER_BASELINE=1')
  })
})

describe('the runs of one owner that wait', () => {
  it('counts a long batch once, however many runs it is, and not the runs about to be replaced', () => {
    const host = status('one', 0, ['waiting-limit 2', 'mine r1 batch', 'mine r2 batch', 'mine r3 other'])
    assert.deepStrictEqual(
      [hasPlace(status('one', 0, ['waiting-limit 2', 'mine r1 batch', 'mine r2 batch']), []), hasPlace(host, []), hasPlace(host, ['r3'])],
      [true, false, true],
    )
  })

  it('moves a run only to a host where its owner has a place left, except a landing run', () => {
    const hosts = [status('here', 0, waits(400, 400)), status('there', 2, ['waiting-limit 2', 'mine r1 a', 'mine r2 b'])]
    assert.strictEqual(freerHost({ from: 'here', files, hosts }), undefined)
    assert.strictEqual(freerHost({ from: 'here', files, hosts, landing: true })?.workerId, 'there')
  })

  it('replaces an older version only when every part of it is seen, waits and is asked for again', () => {
    const older = (line: string, other: ReadonlyArray<string> = []) => replacedBy([status('one', 0, [line]), status('two', 0, other)])
    assert.deepStrictEqual(older('older r1 waiting yes 2 2'), ['r1'])
    assert.deepStrictEqual(older('older r1 waiting yes 2 4', ['older r1 waiting yes 2 4']), ['r1'])
    assert.deepStrictEqual(older('older r1 waiting yes 2 4', ['older r1 running yes 2 4']), [])
    assert.deepStrictEqual(older('older r1 waiting yes 2 4'), [], 'the host with the other part did not answer')
    assert.deepStrictEqual(older('older r1 waiting no 2 2'), [])
  })
})

describe('a host with another version of a tool', () => {
  const needs = [{ tool: 'jj', version: '0.48.0', files: ['b.test.ts'] }]
  const old = ['tool jj 0.47.1']

  it('gets none of the files that run the tool, and still its share of the others', () => {
    const hosts = [status('old', 3, [...times, ...old]), status('same', 1, [...times, 'tool jj 0.48.0'])]
    const refuses = (host: (typeof hosts)[number], file: string) => lacksVersion(host, needs, file)
    const parts = planParts({ files, hosts, refuses })
    assert.include(parts.find(part => part.workerId === 'same')?.files ?? [], 'b.test.ts')
    assert.isAbove(parts.find(part => part.workerId === 'old')?.files.length ?? 0, 0)
    assert.deepStrictEqual(parts.flatMap(part => part.files).sort(), files)
    // One short file, for which the free host would be the only one looked at.
    const busy = [status('old', 3, old), status('same', 0, ['tool jj 0.48.0', ...waits(20, 20)])]
    assert.deepStrictEqual(
      planParts({ files: ['b.test.ts'], hosts: busy, refuses }).map(part => part.workerId),
      ['same'],
    )
  })

  it('gets none of them by a move either, and a host that says no version is not judged', () => {
    const to = (lines: ReadonlyArray<string>, file = 'b.test.ts') =>
      freerHost({ from: 'here', files: [file], hosts: [status('here', 0, waits(400, 400)), status('there', 2, lines)], needs })?.workerId
    assert.deepStrictEqual(
      [to(old), to(old, 'a.test.ts'), to(['tool jj 0.48.0']), to(['tool jj none']), to([])],
      [undefined, 'there', 'there', undefined, 'there'],
    )
  })
})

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
      planParts({ files: ['new.test.ts'], hosts: [status('busy', 0, waits(20, 20)), status('free', 3)] }).map(part => [part.workerId, part.workers]),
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

  it('waits for the shorter line, not for the host with the most workers', () => {
    const hosts = [status('big', 0, [...waits(300, 900), 'ms 10000 a.test.ts']), status('small', 0, [...waits(5, 60), 'ms 25000 a.test.ts'])]
    assert.deepStrictEqual(
      planParts({ files: ['a.test.ts'], hosts }).map(part => part.workerId),
      ['small'],
    )
  })

  it('prices a short run by the short runs before it, and a long one by all of them', () => {
    const placed = (ms: number) => {
      const time = `ms ${String(ms)} a.test.ts`
      return planParts({ files: ['a.test.ts'], hosts: [status('long-line', 0, [...waits(0, 900), time]), status('even', 0, [...waits(60, 60), time])] })[0]
        ?.workerId
    }
    assert.deepStrictEqual([placed(10_000), placed(90_000), placed(600_000)], ['long-line', 'even', 'even'])
  })

  it('reads a host under its free-disk floor as full', () => {
    assert.isTrue(parseStatus('one', 'free-disk-mb 900\nmin-disk-mb 3000').diskFull)
    assert.isFalse(status('one', 1).diskFull)
  })
})

describe('a run that still waits', () => {
  const one = ['a.test.ts']
  const from = (hosts: ReadonlyArray<ReturnType<typeof status>>) => freerHost({ from: 'here', files: one, hosts })?.workerId

  it('goes to the host that would start it first', () => {
    assert.strictEqual(from([status('here', 0, waits(90, 90)), status('later', 0, waits(30, 30)), status('now', 2)]), 'now')
  })

  it('does not shuttle a run between long queues as their estimates trade places', () => {
    let host = 'a'
    let moves = 0
    for (const [a, b] of [
      [1740, 1735],
      [1735, 1740],
      [1740, 1735],
      [1735, 1740],
    ] as const) {
      const next = freerHost({ from: host, files: one, hosts: [status('a', 0, waits(a, a)), status('b', 0, waits(b, b))] })
      if (next === undefined) continue
      host = next.workerId
      moves++
    }
    assert.strictEqual(moves, 0)
    assert.strictEqual(from([status('here', 0, waits(1740, 1740)), status('there', 0, waits(1600, 1600))]), 'there')
    assert.strictEqual(from([status('here', 0, waits(5, 5)), status('now', 1)]), 'now')
  })

  it('stays when the gain is under a few seconds, or when no other host answers', () => {
    assert.isUndefined(from([status('here', 0, waits(4, 4)), status('now', 2)]))
    assert.isUndefined(from([status('here', 0, waits(90, 90))]))
    assert.isUndefined(from([status('now', 2)]))
  })

  it('leaves a host a landing gate has kept busy for ten minutes, also for a longer line, but not for another gate', () => {
    const here = (seconds: number) => status('here', 0, [...waits(300, 300), 'gate yes', `behind-gate ${String(seconds)}`])
    const line = status('line', 0, waits(400, 400))
    assert.isUndefined(from([here(599), line]))
    assert.strictEqual(from([here(600), line]), 'line')
    assert.isUndefined(from([here(600), status('gated', 0, [...waits(400, 400), 'gate yes'])]))
  })

  it('leaves a closed host only for one that starts it at once, and a landing run for any open one', () => {
    const closed = 'closed its hours are 08:00 to 20:00'
    const here = status('here', 0, [...waits(400, 400), closed])
    const line = status('line', 0, waits(5, 5))
    assert.isUndefined(from([here, line]))
    assert.isUndefined(from([here, status('full', 0)]))
    assert.strictEqual(from([here, line, status('now', 1)]), 'now')
    assert.strictEqual(freerHost({ from: 'here', files: one, hosts: [here, line], landing: true })?.workerId, 'line')
    assert.isUndefined(from([here, status('shut', 0, [closed])]))
  })

  it('stays when the other host is closed, has no disk, no flock or a part of this same run', () => {
    const here = status('here', 0, waits(90, 90))
    assert.isUndefined(from([here, status('shut', 2, ['closed its hours are 08:00 to 20:00'])]))
    assert.isUndefined(from([here, status('full', 2, ['free-disk-mb 1'])]))
    assert.isUndefined(from([here, status('bare', 2, ['lacks flock'])]))
    assert.isUndefined(from([here, status('holds', 2, ['known waiting', 'joinable yes', 'known-attempt 1', 'known-files 1'])]))
  })
})

describe('a check of the whole tree before a handover', () => {
  it('is told the shorter check that does, and which lines the preflight is for', () => {
    // The small check is asked for as `preflight` too: its own name would tell the reader nothing.
    for (const project of ['typecheck', 'precheck', 'preflight']) {
      const notice = wholeTreeNotice({ project, landing: false }) ?? ''
      assert.include(notice, 'node --run test:remote -- handover')
      assert.notInclude(notice, 'precheck')
      assert.notInclude(notice, '\n')
      if (project !== 'typecheck') assert.include(notice, 'registration, operation, flag, setting, feature entry or generated file')
    }
  })

  it('is told nothing for test files, or when the run is part of a landing', () => {
    for (const project of ['unit', 'handover']) assert.isUndefined(wholeTreeNotice({ project, landing: false }))
    assert.isUndefined(wholeTreeNotice({ project: 'typecheck', landing: true }))
  })
})

describe('a run whose sender is gone', () => {
  const word = senderWordOf('m1', '/work/ws')
  const stateOf = (table: Record<string, 'there' | 'missing'>) => (folder: string) => table[folder] ?? 'unknown'
  const sender = (from: string) => ({ host: 'a', id: 'run01', from })
  const gone = (machine: string, from: string, table: Record<string, 'there' | 'missing'>) =>
    goneSenders({ machine, senders: [sender(from)], stateOf: stateOf(table) }).map(item => item.id)

  it('leaves a waiting run whose workspace folder is missing while its parent is there', () => {
    assert.deepStrictEqual(gone('m1', word, { '/work/ws': 'missing', '/work': 'there' }), ['run01'])
  })

  it('keeps it when the folder is there, when its parent is missing or cannot be seen, and when the folder is unknown', () => {
    assert.deepStrictEqual(gone('m1', word, { '/work/ws': 'there', '/work': 'there' }), [])
    assert.deepStrictEqual(gone('m1', word, { '/work/ws': 'missing', '/work': 'missing' }), [])
    assert.deepStrictEqual(gone('m1', word, { '/work/ws': 'missing' }), [])
  })

  it('keeps it for another machine, a run with no word, a machine with no name, and a word that is not one', () => {
    assert.deepStrictEqual(gone('m2', word, { '/work/ws': 'missing', '/work': 'there' }), [])
    assert.deepStrictEqual(gone('m1', '-', { '/work/ws': 'missing', '/work': 'there' }), [])
    assert.deepStrictEqual(gone('', word, { '/work/ws': 'missing', '/work': 'there' }), [])
    assert.deepStrictEqual(gone('m1', 'not a word!', { '/work/ws': 'missing', '/work': 'there' }), [])
  })

  it('names the folder and its parent a word stands for, and nothing for the root', () => {
    assert.deepStrictEqual(watchedFolders('m1', word), ['/work/ws', '/work'])
    assert.deepStrictEqual(watchedFolders('m1', senderWordOf('m1', '/')), [])
  })

  it('reads the sender words a host reports, one per run that has one', () => {
    assert.deepStrictEqual(parseStatus('a', `from run01 ${word}`).senders, [{ id: 'run01', from: word }])
    assert.deepStrictEqual(parseStatus('a', 'queued 0').senders, [])
  })
})

describe('the connection to a host', () => {
  it('is shared by every call to it, and still gives up on a host that is off', () => {
    const args = sshArgs('box', 'true', 2)
    assert.includeMembers([...args], ['ControlMaster=auto', 'ControlPath=~/.ssh/notrecode-test-%C', 'ConnectTimeout=2', 'BatchMode=yes'])
    assert.deepStrictEqual(args.slice(-3), ['--', 'box', 'true'])
  })

  it('says it brings its own, so the settings of this machine do not look for one to share', () => {
    const args = sshArgs('box', 'true', 2)
    assert.include(args, 'Tag=shared')
    assert.isBelow(args.indexOf('IgnoreUnknown=Tag,UseKeychain'), args.indexOf('Tag=shared'), 'an ssh without tags reads the guard first')
    assert.isAtLeast(args.indexOf('IgnoreUnknown=Tag,UseKeychain'), 0)
  })

  it('is another one for the calls that stay open, so ten of them leave the short calls their place', () => {
    const socket = (verb: string) => sshArgs('box', 'true', 2, verb).find(word => word.startsWith('ControlPath='))
    const short = ['status', 'log', 'submit', 'stop'].map(socket)
    assert.deepStrictEqual([...new Set(short)], ['ControlPath=~/.ssh/notrecode-test-%C'])
    assert.deepStrictEqual(['wait', 'started'].map(socket), ['ControlPath=~/.ssh/notrecode-wait-%C', 'ControlPath=~/.ssh/notrecode-wait-%C'])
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

  it('takes a run on its way that holds every asked file, and none that lacks one or whose newest try does', () => {
    const held = (asked: number, ...hosts: ReadonlyArray<ReadonlyArray<string>>) =>
      heldBy({ hosts: hosts.map((lines, at) => status(String(at), 1, lines)), files: asked })
    assert.strictEqual(held(2, ['same r1 1 2']), 'r1')
    assert.strictEqual(held(3, ['same r1 1 2'], ['same r1 1 1']), 'r1', 'its parts on two hosts')
    assert.isUndefined(held(3, ['same r1 1 2'], ['same r2 1 2']), 'two runs that each hold a part')
    assert.isUndefined(held(2, ['same r1 1 1'], ['same r1 2 1']), 'a part of an older try')
    assert.isUndefined(held(1, []))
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

  it('is not green when a run was stopped, lost, came back empty or ran no test', () => {
    const tag = (...lines: ReadonlyArray<string>) => verdictOf([report('one', lines)])._tag
    const passed = ['whole 1', 'want a.test.ts', done('a.test.ts')]
    assert.deepStrictEqual(
      {
        stopped: tag('state done', 'rc 143', 'whole 1', 'want a.test.ts'),
        stoppedAndEmptied: tag('state done', 'rc 143', 'whole '),
        lost: tag('state unknown'),
        emptyState: tag('state ', 'rc 0', ...passed),
        emptyExitCode: tag('state done', 'rc ', ...passed),
        zeroBytes: tag('state done', 'rc \0\0', ...passed),
        noExitCode: tag('state done', ...passed),
        noFiles: tag('state done', 'rc 0', 'whole 0'),
        everythingEmpty: tag('state done', 'rc ', 'whole ', 'attempt '),
        noTest: tag('state done', 'rc 0', 'whole 1', 'want a.test.ts', done('a.test.ts').replace('"passed":2', '"passed":0')),
      },
      {
        stopped: 'Incomplete',
        stoppedAndEmptied: 'Incomplete',
        lost: 'Unknown',
        emptyState: 'Unknown',
        emptyExitCode: 'Incomplete',
        zeroBytes: 'Incomplete',
        noExitCode: 'Incomplete',
        noFiles: 'Incomplete',
        everythingEmpty: 'Incomplete',
        noTest: 'Incomplete',
      },
    )
  })

  it('is green without a count of tests for a typecheck, which reports none', () => {
    const whole = '@@notre-file {"file":"typecheck","state":"passed","at":1,"ms":5}'
    assert.strictEqual(verdictOf([report('one', ['state done', 'rc 0', 'whole 1', 'want typecheck', whole])])._tag, 'Green')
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

  it('says why its host ran it a second time, and nothing for a run that was not repeated', () => {
    assert.deepStrictEqual(
      [['repeated 137'], ['repeated 74'], ['repeated 72'], ['repeated '], []].map(lines => report('one', ['state done', ...lines]).repeated),
      [
        'killed for lack of memory, repeated once',
        'not started because its memory limit could not be set, repeated once',
        'ended without a result, repeated once',
        'ended without a result, repeated once',
        '',
      ],
    )
  })

  it('has no verdict, not a red, when the host has no result to give', () => {
    const lost = ['rc 70', 'rc 71', 'rc 72', 'rc 73', 'rc ', ''].map(rc => report('one', ['state done', rc, 'whole 1', 'want a.test.ts', done('a.test.ts')]))
    assert.deepStrictEqual(
      lost.map(part => verdictOf([part])._tag),
      lost.map(() => 'Incomplete'),
    )
    const red = report('one', ['state done', 'rc 73', 'whole 1', 'want a.test.ts', done('a.test.ts', 'failed')])
    assert.strictEqual(verdictOf([red])._tag, 'Red')
  })

  it('names the host of a gate when every red is a time limit, and not when one is something else', () => {
    const late = (host: string, file: string, slow: number, gate: ReadonlyArray<string>) =>
      report(host, [
        'state done',
        'rc 1',
        'whole 2',
        ...gate,
        `want ${file}`,
        `@@notre-file ${JSON.stringify({ file, state: 'failed', at: 5, ms: 1, passed: 0, failed: 1, reds: ['late'], slow })}`,
      ])
    const beside = late('one', 'a.test.ts', 1, ['gate yes'])
    assert.deepStrictEqual([...slowedByGate([beside, other])], ['one'])
    assert.deepStrictEqual([...slowedByGate([beside, late('two', 'b.test.ts', 0, [])])], [])
    assert.deepStrictEqual([...slowedByGate([late('one', 'a.test.ts', 1, [])])], [])
  })

  it('names each red test', () => {
    const red = report('two', ['state done', 'rc 1', 'whole 2', 'want b.test.ts', done('b.test.ts', 'failed'), '@@log', 'AssertionError'])
    assert.deepStrictEqual(verdictOf([green, red]).reds, ['b.test.ts > breaks'])
    assert.deepStrictEqual(red.log, ['AssertionError'])
  })
})

stubRows('the client and its verdicts', {
  verdict: 8,
  newer: 11,
  newest: 8,
  'preflight-small': 5,
  preflight: 4,
  whole: 4,
  modules: 6,
  verbs: 7,
  files: 5,
  vanishes: 1,
  'preflight-red': 3,
  log: 6,
  'one-tree': 4,
  nightly: 3,
  orphans: 1,
  record: 5,
  versions: 2,
  killed: 2,
  edited: 1,
  changed: 1,
  handover: 4,
})

describe('the list of runs', () => {
  const row = (id: string, state: string, owner: string) => `${id.repeat(16)} ${state} ${owner} unit 0/2 files, 0 red, rc=, for 19min`
  const host = ['repo.git: 749 MB in 74 packs', 'machine: load 15.00, room for 1 workers']
  const running = row('a', 'running', 'theirs')
  const mine = [row('b', 'waiting', 'mine'), row('c', 'done', 'mine')]

  it('names what runs and the own runs of the caller, and counts the others', () => {
    const others = [row('d', 'waiting', 'theirs'), row('e', 'waiting', 'theirs'), row('f', 'waiting', 'third'), row('0', 'done', 'third')]
    assert.deepStrictEqual(ownRuns([...host, running, ...mine, ...others, ''].join('\n'), 'mine').split('\n'), [
      ...host,
      running,
      ...mine,
      'and 3 waiting from 2 other workspaces, 1 ended: ls --all names them',
    ])
  })

  it('adds no line when nothing is left out', () => {
    assert.deepStrictEqual(ownRuns([...host, running, ...mine].join('\n'), 'mine').split('\n'), [...host, running, ...mine])
  })
})
