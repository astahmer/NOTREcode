import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Array, Effect, FileSystem, Option, type Path, type Scope } from 'effect'
import { TestClock } from 'effect/testing'
import { GuardRules, makeLandingGuard } from '../src/landing-guard.ts'
import { tellHostReds } from '../src/landing-host-reds.ts'
import { makeLandingLedger } from '../src/landing-ledger.ts'
import { RowNotes } from '../src/landing-row-notes.ts'
import { makeLandingVerdicts, outOfMemory, TimeoutRules, VerdictRules } from '../src/landing-verdicts.ts'

/**
 * Verdict recording in TypeScript makes `landq.sh record_verdicts`' decisions (integration-queue-step2 S6a), on a
 * scratch ledger under a fixed clock: one decision per batch line from its last VERDICT line.
 */
const main = 'aaaaaaaaaaaa'

const fixture = (guarded: boolean, spare = false) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.parse('2026-12-13T12:00:00'))
    const fs = yield* FileSystem.FileSystem
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-fleet-verdicts-' })
    const ledger = yield* makeLandingLedger({ directory })
    const guard = guarded
      ? Option.some(
          yield* makeLandingGuard({
            directory,
            ledger,
            limits: { infraMax: 2, excuseMax: 2, excuseTtlSeconds: 7200 },
            lineFiles: () => Effect.succeed(Option.none()),
          }),
        )
      : Option.none()
    const verdicts = makeLandingVerdicts({ ledger, guard, main, spare })
    const events = (seq: number) => Effect.map(ledger.rows, rows => Array.filter(rows, row => row.seq === seq).map(row => `${row.state} ${row.detail}`))

    return { ledger, verdicts, events }
  })

const run = <A, E>(effect: Effect.Effect<A, E, FileSystem.FileSystem | Path.Path | Scope.Scope>) =>
  effect.pipe(Effect.scoped, Effect.provide(NodeServices.layer))

const lines = [
  { seq: 1, branch: 'l-a' },
  { seq: 2, branch: 'l-b' },
  { seq: 3, branch: 'l-c' },
  { seq: 4, branch: 'l-d' },
]

describe('fleet verdicts', () => {
  it('reads the last verdict of a branch: awk kind, cut detail, 300 characters', () => {
    const output = `VERDICT agent-imp-l-a NOT_PUSHED old\nVERDICT agent-imp-l-ab PUSHED x\nVERDICT agent-imp-l-a  READY 1  2 ${'z'.repeat(400)}\n`
    const verdict = VerdictRules.of(output, 'l-a')
    assert.strictEqual(verdict.kind, 'READY')
    assert.isTrue(verdict.detail.startsWith('READY 1  2 z'))
    assert.strictEqual(verdict.detail.length, 300)
    assert.deepStrictEqual(VerdictRules.of(output, 'l-x'), { kind: '', detail: '', notes: [] })
  })

  it.effect('records pushed, already on main, a refusal and a READY whose push failed, in batch order', () =>
    run(
      Effect.gen(function* () {
        const { ledger, verdicts, events } = yield* fixture(false)
        const output = [
          'VERDICT agent-imp-l-a PUSHED abc123 gate 2m',
          'VERDICT agent-imp-l-b NO_TIP',
          'VERDICT agent-imp-l-c NOT_PUSHED agent-imp-l-c gate=tests first=reds',
          'VERDICT agent-imp-l-d READY def456 gate 3m',
        ].join('\n')
        yield* verdicts.record({ output, lines, pushWhy: 'main-moved', over: '', lander: 'host-a' })
        assert.deepStrictEqual(yield* events(1), ['pushed abc123 gate 2m'])
        assert.deepStrictEqual(yield* events(2), ['pushed already on main'])
        assert.deepStrictEqual(yield* events(3), ['refused NOT_PUSHED (full reds: landq.sh log 3) agent-imp-l-c gate=tests first=reds'])
        assert.deepStrictEqual(yield* events(4), ['queued verified commit not pushed: main-moved; re-gating'])
        assert.deepStrictEqual(
          (yield* ledger.rows).map(row => row.seq),
          [1, 2, 3, 4],
        )
      }),
    ),
  )

  it.effect('ends a line the lander left out as cancelled, naming who withdrew it, and lands the rest', () =>
    run(
      Effect.gen(function* () {
        const { ledger, verdicts, events } = yield* fixture(true)
        yield* Effect.forEach(lines, line => ledger.append(line.seq, line.branch, 'running', 'batch of 4 on host-a (lane 1)'))
        yield* ledger.cancel('l-c', 'ada')
        const output = lines
          .map(line => `VERDICT agent-imp-${line.branch} ${line.branch === 'l-c' ? 'WITHDRAWN left out of the next gate' : 'PUSHED sha'}\n`)
          .join('')
        yield* verdicts.record({ output, lines, pushWhy: '', over: '', lander: 'host-a' })
        const withdrawn = yield* events(3)
        assert.strictEqual(withdrawn.at(-1), 'cancelled withdrawn (hold) by ada while it ran (queued: left out of the next gate)')
        assert.deepStrictEqual(
          (yield* ledger.latest).map(row => row.state),
          ['pushed', 'pushed', 'cancelled', 'pushed'],
        )
      }),
    ),
  )

  it.effect('queues a line handed back again without a refusal or a host failure', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(true)
        const why = 'handed back: m1 runs it sooner (9 direct tests need about 400s here, the limit is 300s); no retry used'
        yield* verdicts.record({ output: `VERDICT agent-imp-l-a HANDED_BACK ${why}\n`, lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'host-a' })
        assert.deepStrictEqual(yield* events(1), [`queued ${why}`])
      }),
    ),
  )

  it.effect('names a red of one host in the pushed row, inside its 300 characters', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const output = `HOST_RED m1 cascade a.test.ts > holds\nHOST_RED m1 cascade a.test.ts > holds\nHOST_RED m1 cascade b.test.ts > holds\nVERDICT agent-imp-l-a PUSHED abc123 gate ${'z'.repeat(400)}\n`
        yield* verdicts.record({ output, lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'm1' })
        const [row = ''] = yield* events(1)
        assert.isTrue(row.startsWith('pushed abc123 gate z'))
        assert.isTrue(row.endsWith('; HOST RED 2 fails alone on m1, passes on cascade: a.test.ts > holds'))
        assert.strictEqual(row.length, 'pushed '.length + 300)
      }),
    ),
  )

  const longGate = `gate 3m14s (install 0 ${'z'.repeat(400)}`
  const regate = 'regate rebase-only: ran system, reused typecheck,lint: only the red steps run'

  it.effect('keeps the regate note and the repro command of a long verdict after the cut, and the same red still reads the same', () =>
    run(
      Effect.gen(function* () {
        const { ledger, verdicts, events } = yield* fixture(false)
        const refused = (sha: string) =>
          `agent-imp-l-c gate=tests reds=tests first=reds new=1 said=0a1b2c3d; first new: a/b.test.ts > holds; ${longGate}`.concat(
            `; ${regate}; steps: oxlint) repro=${sha} pnpm install --frozen-lockfile && pnpm exec vitest run a/b.test.ts`,
          )
        const output = [
          `VERDICT agent-imp-l-a PUSHED (git batch of 1) abc1234 ${longGate}; ${regate}); untested 0`,
          'VERDICT agent-imp-l-b PUSHED (git batch of 1) abc1234 gate 1m',
          `VERDICT agent-imp-l-c NOT_PUSHED ${refused('1111111')}`,
        ].join('\n')
        yield* verdicts.record({ output, lines: lines.slice(0, 3), pushWhy: '', over: '', lander: 'm1' })
        const [pushed = ''] = yield* events(1)
        assert.isTrue(pushed.startsWith('pushed (git batch of 1) abc1234 gate 3m14s (install 0 z'))
        assert.isTrue(pushed.endsWith(`z…; ${regate}`), pushed)
        assert.deepStrictEqual(yield* events(2), ['pushed (git batch of 1) abc1234 gate 1m'])
        const [row = ''] = yield* events(3)
        assert.isTrue(row.startsWith('refused NOT_PUSHED (full reds: landq.sh log 3) agent-imp-l-c gate=tests'))
        assert.isTrue(row.endsWith(`z…; ${regate}; repro=1111111 pnpm install --frozen-lockfile && pnpm exec vitest run a/b.test.ts`), row)
        const [, , stored] = yield* ledger.rows
        assert.isTrue(Option.isSome(GuardRules.fingerprint(stored?.detail ?? '')))
        assert.deepStrictEqual(GuardRules.fingerprint(stored?.detail ?? ''), GuardRules.fingerprint(`NOT_PUSHED ${refused('2222222')}`))
      }),
    ),
  )

  it('a red the cut ends in keeps its name and its fingerprint, whatever the repro after it', () => {
    const text = (sha: string) => `gate=tests reds=tests first=reds ${'y'.repeat(120)} repro=${sha} node --run lint`
    const row = (sha: string) => RowNotes.add(text(sha).slice(0, 80), RowNotes.of(text(sha)))
    assert.isTrue(row('1111111').endsWith('y…; repro=1111111 node --run lint'))
    assert.deepStrictEqual(GuardRules.fingerprint(row('1111111')), GuardRules.fingerprint(text('2222222').slice(0, 80)))
  })

  it('a repro too long for a row ends between two files', () => {
    const files = Array.makeBy(60, index => `plugins/some-plugin/test/file-${String(index)}.test.ts`)
    const [note = ''] = RowNotes.of(`gate=tests repro=1111111 pnpm exec vitest run ${files.join(' ')}`)
    assert.isAtMost(note.length, 602)
    assert.match(note, /^repro=1111111 pnpm exec vitest run (?:plugins\/some-plugin\/test\/file-\d+\.test\.ts )+…$/u)
  })

  it.effect('writes a red of one host to the notify log once per test and day', () =>
    run(
      Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-23T13:05:00'))
        const fs = yield* FileSystem.FileSystem
        const file = `${yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-host-reds-' })}/main-red.log`
        const tell = (output: string) => tellHostReds({ output, notify: Option.some(file) })
        yield* fs.writeFileString(file, '12:59 MAIN-RED a.test.ts > holds after 23722530f793\n')
        yield* tell('HOST_RED m1 cascade a.test.ts > holds\nVERDICT agent-imp-l-a PUSHED abc\n')
        yield* tell('HOST_RED m1 cascade a.test.ts > holds\nHOST_RED m1 cascade a.test.ts > holds twice\n')
        yield* tell('VERDICT agent-imp-l-a PUSHED abc\n')
        yield* TestClock.setTime(Date.parse('2026-12-24T09:00:00'))
        yield* tell('HOST_RED m1 cascade a.test.ts > holds\n')
        assert.deepStrictEqual((yield* fs.readFileString(file)).split('\n'), [
          '12:59 MAIN-RED a.test.ts > holds after 23722530f793',
          '13:05 MAIN-RED (machine m1) a.test.ts > holds passes on cascade, 2026-12-23',
          '13:05 MAIN-RED (machine m1) a.test.ts > holds twice passes on cascade, 2026-12-23',
          '09:00 MAIN-RED (machine m1) a.test.ts > holds passes on cascade, 2026-12-24',
          '',
        ])
      }),
    ),
  )

  it.effect('sends a READY with no push and a missing verdict through the guard, which requeues them as infrastructure', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(true)
        yield* verdicts.record({ output: 'VERDICT agent-imp-l-a READY abc\n', lines: lines.slice(0, 2), pushWhy: '', over: '', lander: 'host-a' })
        assert.deepStrictEqual(yield* events(1), [`queued infra-requeue 1/2: READY from the lander with no push on host-a key=l-a@${main}`])
        assert.deepStrictEqual(yield* events(2), [`queued infra-requeue 1/2: no verdict from the lander on host-a key=l-b@${main}`])
      }),
    ),
  )

  it.effect('with the guard off, infrastructure refuses at once and no refusal is excused', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        yield* verdicts.record({ output: 'VERDICT agent-imp-l-b CONFLICTS a.ts\n', lines: lines.slice(0, 2), pushWhy: '', over: '', lander: 'host-a' })
        assert.deepStrictEqual(yield* events(1), ['refused no verdict from the lander'])
        assert.deepStrictEqual(yield* events(2), ['refused CONFLICTS a.ts'])
      }),
    ),
  )

  it.effect('requeues a host failure twice, then refuses it', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const failed = verdicts.record({ output: 'VERDICT agent-imp-l-a HOST_FAILED ssh 255\n', lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'h' })
        yield* failed
        yield* failed
        yield* failed
        assert.deepStrictEqual(yield* events(1), [
          'host-failed ssh 255',
          'queued requeued after a machine failure',
          'host-failed ssh 255',
          'queued requeued after a machine failure',
          'refused machine failed three times: ssh 255. Check the lander connection and requeue when the host is ready. No code failure was confirmed.',
        ])
      }),
    ),
  )

  it.effect('a gate killed for lack of memory requeues its lines once, then stops them without calling it a red, and counts toward no other limit', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const killed = verdicts.hostFailed(1, 'l-a', outOfMemory, 1)
        yield* killed
        assert.deepStrictEqual(yield* events(1), [`host-failed ${outOfMemory}`, 'queued requeued after its machine was short of memory'])
        yield* verdicts.hostFailed(1, 'l-a', 'ssh 255', 1)
        yield* verdicts.hostFailed(1, 'l-a', 'ssh 255', 1)
        assert.deepStrictEqual((yield* events(1)).at(-1), 'queued requeued after a machine failure')
        yield* killed
        assert.match((yield* events(1)).at(-1) ?? '', /^refused stopped, and not for a red: .* for the second time\. The line may be fine: enqueue it again/u)
      }),
    ),
  )

  it.effect('a gate stopped only by a static red already on main requeues every time, and never counts toward the three strikes', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const why = 'main red: lint is red on main, not on the line (x effect-traits-ui(render-optional-children-with-and)); tests stopped at it'
        const stopped = verdicts.record({ output: `VERDICT agent-imp-l-a HOST_FAILED ${why}\n`, lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'h' })
        yield* stopped
        yield* stopped
        yield* stopped
        assert.deepStrictEqual(
          yield* events(1),
          Array.flatten(Array.makeBy(3, () => [`host-failed ${why}`, 'queued requeued while main is red: no retry used'])),
        )
        yield* verdicts.record({ output: 'VERDICT agent-imp-l-a HOST_FAILED ssh 255\n', lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'h' })
        assert.deepStrictEqual((yield* events(1)).at(-1), 'queued requeued after a machine failure')
      }),
    ),
  )

  it.effect('a batch past its budget splits: every line requeues with half the batch as its cap', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const over = 'gate over its 600 s budget, ran out of time at step tests 540s, after landing what it had'
        yield* verdicts.record({ output: '', lines, pushWhy: '', over, lander: 'h' })
        for (const { seq } of lines) {
          assert.deepStrictEqual(yield* events(seq), [`host-failed ${over}`, 'queued requeued after a timeout in a batch of 4: the next batch takes at most 2'])
        }
        assert.deepStrictEqual(TimeoutRules.cap((yield* events(1)).map(event => event.slice(event.indexOf(' ') + 1))), Option.some(2))
        assert.isTrue(Option.isNone(TimeoutRules.cap(['requeued after a machine failure'])))
      }),
    ),
  )

  it.effect('a lone line past its budget is refused at once, naming the step it ran out of time at (PR #36: no identical re-gate)', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false)
        const over = 'gate over its 600 s budget, ran out of time at step system 560s, after landing what it had'
        yield* verdicts.record({ output: '', lines: lines.slice(1, 2), pushWhy: '', over, lander: 'h' })
        assert.deepStrictEqual(yield* events(2), [
          `host-failed ${over}`,
          'refused gate over its budget alone: split the line or speed up the step it ran out of time at, then requeue (600 s budget, ran out of time at step system 560s, after landing what it had)',
        ])
      }),
    ),
  )

  it.effect('on a spare lander a host failure and a lone timeout requeue every time, and never count toward the three strikes', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(false, true)
        const failed = verdicts.record({
          output: 'VERDICT agent-imp-l-a HOST_FAILED ssh 255\n',
          lines: lines.slice(0, 1),
          pushWhy: '',
          over: '',
          lander: 'eve',
        })
        yield* failed
        yield* failed
        yield* failed
        assert.deepStrictEqual(
          yield* events(1),
          Array.flatten(Array.makeBy(3, () => ['host-failed spare lander: ssh 255', 'queued requeued after a spare lander failed'])),
        )
        const over = 'gate over its 600 s budget, ran out of time at step system 560s, after landing what it had'
        yield* verdicts.record({ output: '', lines: lines.slice(1, 2), pushWhy: '', over, lander: 'eve' })
        assert.deepStrictEqual(yield* events(2), [`host-failed spare lander: ${over}`, 'queued requeued after a spare lander failed'])
        const { verdicts: main, events: after } = yield* fixture(false)
        yield* main.record({ output: 'VERDICT agent-imp-l-a HOST_FAILED ssh 255\n', lines: lines.slice(0, 1), pushWhy: '', over: '', lander: 'h' })
        assert.deepStrictEqual((yield* after(1)).at(-1), 'queued requeued after a machine failure')
      }),
    ),
  )

  it.effect('requeues a line that conflicts only with a batch peer twice, then refuses it as CONFLICTS', () =>
    run(
      Effect.gen(function* () {
        const { verdicts, events } = yield* fixture(true)
        const clash = Effect.forEach(
          Array.makeBy(3, () => 'VERDICT agent-imp-l-b PEER_CONFLICT a.ts (with l-a)\n'),
          output => verdicts.record({ output, lines: lines.slice(1, 2), pushWhy: '', over: '', lander: 'host-a' }),
        )
        yield* clash
        assert.deepStrictEqual(yield* events(2), [
          'queued requeued after a conflict with its batch peer: a.ts (with l-a)',
          'queued requeued after a conflict with its batch peer: a.ts (with l-a)',
          'refused CONFLICTS a.ts (with l-a)',
        ])
      }),
    ),
  )
})
