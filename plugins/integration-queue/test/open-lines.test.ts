import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { Effect, FileSystem, Option, Path, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { ChildProcessSpawner } from 'effect/process'
import { LandingQueueFiles } from '../src/landing-fleet.ts'
import { LedgerFormat } from '../src/landing-ledger.ts'
import { program } from '../src/landing-ledger-main.ts'
import { makeOpenLines, OpenLinesRules } from '../src/open-lines.ts'
import { answeredPrograms } from './answered-programs.ts'
import { callProgram } from './call-program.ts'

/**
 * Between 23 and 25 December 2026, 28 finished commits were lost: their line was cancelled or refused, the ledger called it
 * settled, and nobody was told that main never got the work.
 */

const threadA = 'aaaaaaaa-1111-4111-8111-111111111111'

const event = (seq: number, branch: string, state: string, detail = '', at = '2026-12-24 10:00:00') => ({ seq, at, branch, state, detail })

const kept = (seq: number) => ({
  seq,
  bookmark: `l-${String(seq)}`,
  state: 'cancelled' as const,
  stoppedAt: '2026-12-24 10:00:00',
  reason: 'by lead',
  by: 'lead',
  thread: threadA,
  commits: [{ sha: `${String(seq)}`.padStart(40, '0'), title: `feat: ${String(seq)}`, carriedBy: null }],
  tip: null,
})

describe('open lines: the rules', () => {
  it('reads back the note a drop writes, for a whole line and for one commit', () => {
    const whole = OpenLinesRules.dropped({ by: 'the lead', reason: 'the owner\nkept the rail' })
    const one = OpenLinesRules.dropped({ by: 'lead', reason: 'replaced', commit: 'abcdef123456' })
    assert.strictEqual(whole, 'dropped by the-lead: the owner kept the rail')
    const drops = OpenLinesRules.drops([
      event(4, 'l-a', 'note', whole),
      event(5, 'l-b', 'note', one),
      event(6, 'l-c', 'note', 'dropped a file'),
      event(7, 'l-d', 'cancelled', whole),
    ])
    assert.deepStrictEqual(drops, [
      { seq: 4, commit: null },
      { seq: 5, commit: 'abcdef123456' },
    ])
    assert.isTrue(OpenLinesRules.isDropped(drops, 5, `abcdef123456${'0'.repeat(28)}`))
    assert.isFalse(OpenLinesRules.isDropped(drops, 5, 'f'.repeat(40)))
  })

  it('names a thread by its full id, or by eight characters only one full id of the ledger starts with', () => {
    const lines = OpenLinesRules.lines([
      event(1, 'l-a', 'queued', `by=thread-${threadA}`),
      event(2, 'l-b', 'queued', 'by=aaaaaaaa'),
      event(3, 'l-c', 'queued', 'by=cccccccc'),
    ])
    assert.deepStrictEqual(
      lines.map(line => OpenLinesRules.threadOf(line.by, lines)),
      [threadA, threadA, null],
    )
    assert.isNull(OpenLinesRules.threadOf('lead', lines))
  })

  it('takes a repaired copy for the same work, and a title alone for nothing', () => {
    const want = Array.from({ length: 40 }, (_, index) => `a.ts\tline ${String(index)}`)
    assert.isTrue(OpenLinesRules.carries(want, new Set(want.slice(0, 35))))
    assert.isTrue(OpenLinesRules.carries(want, new Set(want.slice(0, 33))))
    assert.isFalse(OpenLinesRules.carries(want, new Set(want.slice(0, 20))))
  })

  it('compares again when main or the ledger moved, at most once a minute, and every ten minutes in case a run failed', () => {
    const last = { key: 'a', at: 1000 }
    assert.isFalse(OpenLinesRules.due({ last, key: 'b', now: 1059 }))
    assert.isTrue(OpenLinesRules.due({ last, key: 'b', now: 1060 }))
    assert.isFalse(OpenLinesRules.due({ last, key: 'a', now: 1599 }))
    assert.isTrue(OpenLinesRules.due({ last, key: 'a', now: 1600 }))
  })

  it('hides a line dropped since the last comparison, and one commit of a line that keeps another', () => {
    const line = { ...kept(1), commits: [...kept(1).commits, ...kept(2).commits] }
    const shown = (drops: Parameters<typeof OpenLinesRules.standing>[1]) =>
      OpenLinesRules.standing([line], drops).map(each => each.commits.map(commit => commit.title))
    assert.deepStrictEqual(shown([]), [['feat: 1', 'feat: 2']])
    assert.deepStrictEqual(shown([{ seq: 1, commit: '0'.repeat(39) + '1' }]), [['feat: 2']])
    assert.deepStrictEqual(shown([{ seq: 1, commit: null }]), [])
    assert.deepStrictEqual(shown([{ seq: 7, commit: null }]), [['feat: 1', 'feat: 2']])
  })
})

const text = (name: string, count = 12) => Array.from({ length: count }, (_, index) => `${name} says line number ${String(index)}\n`).join('')

/** An origin whose main branch is `landed`, the queue's own clone of it, and every git command the comparison starts. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const real = yield* ChildProcessSpawner.ChildProcessSpawner
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-open-lines-' })
  const origin = path.join(directory, 'origin')
  const repo = path.join(directory, 'queue.git')
  const git = Effect.fn('scratch git')(function* (args: ReadonlyArray<string>, cwd = origin) {
    const ran = yield* captureProcess({
      command: 'git',
      args: ['-c', 'user.name=Scratch', '-c', 'user.email=scratch@example.invalid', '-c', 'commit.gpgsign=false', ...args],
      cwd,
      timeout: '30 seconds',
      maxBytes: 64 * 1024,
    })
    if (ran.exitCode !== 0) return yield* Effect.die(new Error(`git ${args.join(' ')}: ${ran.stderr}`))

    return ran.stdout.trim()
  })
  yield* git(['init', '-q', '--initial-branch=work', origin], directory)
  yield* git(['init', '-q', '--bare', repo], directory)
  const commit = Effect.fn('scratch commit')(function* (parent: string | null, file: string, content: string, title: string) {
    if (parent !== null) yield* git(['checkout', '-q', '--detach', parent])
    yield* fs.makeDirectory(path.dirname(path.join(origin, file)), { recursive: true })
    yield* fs.writeFileString(path.join(origin, file), content)
    yield* git(['add', '-A'])
    yield* git(['commit', '-q', '-m', title])

    return yield* git(['rev-parse', 'HEAD'])
  })
  const point = (branch: string, sha: string) => git(['update-ref', `refs/heads/${branch}`, sha])
  const remove = (branch: string) => git(['update-ref', '-d', `refs/heads/${branch}`])
  const started: Array<string> = []
  const spawner = ChildProcessSpawner.make(command => {
    if (command._tag === 'StandardCommand') started.push(command.args.find(arg => typeof arg === 'string' && /^[a-z][a-z-]+$/u.test(arg))?.toString() ?? '')

    return real.spawn(command)
  })
  const lines = makeOpenLines({ directory, repo, origin, base: 'landed' })
  const refresh = (events: Parameters<typeof lines.refresh>[0]) =>
    Effect.map(lines.refresh(events).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)), file =>
      file.lines.map(line => [line.seq, line.commits.map(each => (each.carriedBy === null ? each.title : `${each.title} (in ${String(each.carriedBy)})`))]),
    )

  return { directory, git, repo, commit, point, remove, lines, refresh, startedSince: () => started.splice(0) }
})

const run = <A, E>(body: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | Scope.Scope>) =>
  body.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

describe('open lines: a queue compared with main', () => {
  // About 60 git commands on two small repositories.
  it.live(
    'a stopped line stays open until its work is on main, travels in a later line or is dropped',
    () =>
      run(
        Effect.gen(function* () {
          const { commit, point, remove, refresh, startedSince, git, repo } = yield* scratch
          const base = yield* commit(null, 'readme.txt', 'base\n', 'base')
          yield* commit(base, 'one.txt', text('one'), 'feat: one as landed')
          yield* commit('HEAD', 'plugins/a/test/moved.txt', text('moved'), 'test: moved')
          const landed = yield* commit('HEAD', 'partial.txt', text('something else'), 'feat: partial')
          yield* point('landed', landed)
          const retry = yield* commit(base, 'retry.txt', text('retry'), 'feat: retry')
          const branches = [
            ['l-same-patch', yield* commit(base, 'one.txt', text('one'), 'feat: one as queued')],
            ['l-moved', yield* commit(base, 'apps/web/test/moved.txt', text('moved'), 'test: moved')],
            ['l-partial', yield* commit(base, 'partial.txt', text('partial'), 'feat: partial')],
            ['l-retry', retry],
            ['l-retry-2', yield* commit(landed, 'retry.txt', text('retry', 13), 'feat: retry')],
            ['l-carried', yield* commit(base, 'carried.txt', text('carried'), 'feat: carried')],
            ['l-carrier', yield* commit(landed, 'carried.txt', text('carried'), 'feat: carried')],
            ['l-pushed', retry],
          ] as const
          yield* Effect.forEach(branches, ([name, sha]) => point(name, sha), { discard: true })
          const queued = branches.map(([name], index) => event(index + 1, name, 'queued', 'by=lead'))
          assert.deepStrictEqual(yield* refresh(queued), [])

          // A person who tidies up deletes the branches of a cancelled round: the queue's own refs still hold the work.
          yield* Effect.forEach(['l-same-patch', 'l-partial', 'l-retry', 'l-carried'], remove, { discard: true })
          const stopped = [
            ...queued,
            event(1, 'l-same-patch', 'refused', 'NOT_PUSHED'),
            event(2, 'l-moved', 'cancelled', 'by lead'),
            event(3, 'l-partial', 'refused', 'NOT_PUSHED'),
            event(4, 'l-retry', 'cancelled', 'by lead'),
            event(5, 'l-retry-2', 'host-failed', 'ssh 255'),
            event(6, 'l-carried', 'cancelled', 'by lead'),
            event(8, 'l-pushed', 'pushed', 'x'),
          ]
          const open = [
            [3, ['feat: partial']],
            [5, ['feat: retry']],
            [6, ['feat: carried (in 7)']],
          ]
          assert.deepStrictEqual(yield* refresh(stopped), open)

          // Nothing moved: no commit is read or compared again.
          startedSince()
          assert.deepStrictEqual(yield* refresh(stopped), open)
          assert.deepStrictEqual(
            startedSince().filter(name => ['log', 'show', 'cherry', 'merge-base', 'fetch'].includes(name)),
            [],
          )

          // The carrier stops too: the work is open there, and the earlier line hands it over.
          const carrierStopped = [...stopped, event(7, 'l-carrier', 'refused', 'NOT_PUSHED')]
          assert.deepStrictEqual(yield* refresh(carrierStopped), [
            [3, ['feat: partial']],
            [5, ['feat: retry']],
            [7, ['feat: carried']],
          ])

          yield* point('landed', yield* commit(landed, 'retry.txt', text('retry', 13), 'feat: retry'))
          assert.deepStrictEqual(yield* refresh(carrierStopped), [
            [3, ['feat: partial']],
            [7, ['feat: carried']],
          ])

          const dropped = [...carrierStopped, event(3, 'l-partial', 'note', OpenLinesRules.dropped({ by: 'lead', reason: 'the other one won' }))]
          assert.deepStrictEqual(yield* refresh(dropped), [[7, ['feat: carried']]])
          assert.deepStrictEqual((yield* git(['for-each-ref', '--format=%(refname)', 'refs/landq/stopped'], repo)).split('\n'), ['refs/landq/stopped/7'])
        }),
      ),
    30_000,
  )

  it.live(
    'one commit of a line is dropped alone',
    () =>
      run(
        Effect.gen(function* () {
          const { commit, point, refresh } = yield* scratch
          const base = yield* commit(null, 'readme.txt', 'base\n', 'base')
          yield* point('landed', base)
          const first = yield* commit(base, 'first.txt', text('first'), 'feat: first')
          yield* point('l-two', yield* commit(first, 'second.txt', text('second'), 'feat: second'))
          yield* refresh([event(1, 'l-two', 'queued', 'by=lead')])
          const events = [
            event(1, 'l-two', 'queued', 'by=lead'),
            event(1, 'l-two', 'cancelled', 'by lead'),
            event(1, 'l-two', 'note', OpenLinesRules.dropped({ by: 'lead', reason: 'not wanted', commit: first.slice(0, 12) })),
          ]
          assert.deepStrictEqual(yield* refresh(events), [[1, ['feat: second']]])
        }),
      ),
    30_000,
  )

  it.effect('one comparison runs at a time, and a lock a killed run left is taken after ten minutes', () =>
    run(
      Effect.gen(function* () {
        const { lines, directory } = yield* scratch
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const lock = path.join(directory, 'open-lines.lock')
        const inside = yield* lines.alone(lines.alone(Effect.succeed('second')))
        assert.deepStrictEqual(inside, Option.some(Option.none()))
        assert.isFalse(yield* fs.exists(lock))

        yield* fs.makeDirectory(lock)
        yield* fs.utimes(lock, 1_700_000_000, 1_700_000_000)
        yield* TestClock.setTime(1_700_000_000_000 + 60_000)
        assert.isTrue(Option.isNone(yield* lines.alone(Effect.succeed('early'))))
        yield* TestClock.setTime(1_700_000_000_000 + 601_000)
        assert.deepStrictEqual(yield* lines.alone(Effect.succeed('later')), Option.some('later'))
      }),
    ),
  )
})

const ledgerText = [
  '1\t2026-12-24 10:00:00\tl-one\tqueued\tby=lead',
  '2\t2026-12-24 10:01:00\tl-two\tqueued\tby=lead',
  '3\t2026-12-24 10:02:00\tl-three\tqueued\tby=lead',
  '3\t2026-12-24 10:03:00\tl-three\trefused\tNOT_PUSHED',
  '',
].join('\n')

/** `landq.sh` on a scratch ledger; only `hostname` really starts, any other program fails the test. */
const commands = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-open-lines-cli-' })
  const state = path.join(root, 'landq')
  yield* fs.makeDirectory(path.join(state, 'state'), { recursive: true })
  yield* fs.writeFileString(path.join(state, 'ledger.tsv'), ledgerText)
  const conf = path.join(root, 'landq.conf')
  yield* fs.writeFileString(conf, `fleet=${root}\nhost host-a,config=/h/lander.conf,cmd=bash /h/land-git.sh\n`)
  const call = (...args: ReadonlyArray<string>) =>
    Effect.flatMap(answeredPrograms({}, ['hostname']), spawner =>
      callProgram(program.pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner)), {
        args: ['--conf', conf, ...args, '--by', 'tester'],
        env: { LANDQ_NO_START: '1' },
      }),
    )
  const ledger = fs.readFileString(path.join(state, 'ledger.tsv'))
  const standing = Effect.map(ledger, all => new Map(LedgerFormat.rows(all).map(row => [row.seq, row.state])))
  const notes = Effect.map(ledger, all => LandingQueueFiles.notes(all).map(note => [note.seq, note.detail]))

  const stoppedThree = { ...kept(3), bookmark: 'l-three', commits: [{ sha: `abcdef123456${'0'.repeat(28)}`, title: 'feat: three', carriedBy: null }] }
  yield* fs.writeFileString(
    path.join(state, OpenLinesRules.file),
    JSON.stringify({ main: 'a'.repeat(40), through: 3, basis: '', lines: [{ ...stoppedThree, tip: null }] }),
  )

  return { call, standing, notes }
})

describe('open lines: landq.sh', () => {
  it.live('a cancel says what becomes of the commits: without a word nothing is cancelled', () =>
    run(
      Effect.gen(function* () {
        const { call, standing, notes } = yield* commands
        for (const words of [[], ['drop'], ['later'], ['hold', 'on']]) {
          const refused = yield* call('cancel', 'l-one', ...words)
          assert.notStrictEqual(refused.code, 0, words.join(' '))
        }
        assert.strictEqual((yield* standing).get(1), 'queued')
        assert.strictEqual((yield* call('cancel', 'l-one', 'hold')).code, 0)
        assert.strictEqual((yield* call('cancel', '2', 'drop', 'the', 'owner', 'said', 'no')).code, 0)
        assert.deepStrictEqual([(yield* standing).get(1), (yield* standing).get(2)], ['cancelled', 'cancelled'])
        assert.deepStrictEqual(yield* notes, [[2, 'dropped by tester: the owner said no']])
      }),
    ),
  )

  it.live('drop closes a stopped entry or one commit of it with a reason, and refuses a waiting one', () =>
    run(
      Effect.gen(function* () {
        const { call, standing, notes } = yield* commands
        assert.notStrictEqual((yield* call('drop', 'l-three')).code, 0)
        assert.notStrictEqual((yield* call('drop', 'l-one', 'not', 'wanted')).code, 0)
        assert.deepStrictEqual(yield* notes, [])
        assert.include((yield* call('status')).stdout, 'feat: three')
        assert.strictEqual((yield* call('drop', '3', 'only', 'this', '--commit', 'abcdef123456')).code, 0)
        assert.notInclude((yield* call('status')).stdout, 'feat: three', 'a drop shows at once, before the next comparison')
        assert.strictEqual((yield* standing).get(3), 'refused', 'one commit given up leaves the verdict')
        assert.strictEqual((yield* call('drop', 'l-three', 'replaced', 'by', 'l-four')).code, 0)
        assert.deepStrictEqual(yield* notes, [
          [3, 'dropped abcdef123456 by tester: only this'],
          [3, 'dropped by tester: replaced by l-four'],
        ])
        // Given up as a whole, the refusal is settled too: the panel must not ask for it under Needs attention again.
        assert.strictEqual((yield* standing).get(3), 'cancelled')
      }),
    ),
  )
})
