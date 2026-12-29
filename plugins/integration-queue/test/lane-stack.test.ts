import { assert, describe, it } from '@effect/vitest'
import { Array, Deferred, Effect, Fiber, Option } from 'effect'
import { QueueConfigRules } from '../src/landing-config.ts'
import { LandingQueueFiles } from '../src/landing-fleet.ts'
import { makeLandingHostSteps } from '../src/landing-host-steps.ts'
import { makeLaneCandidates, StackText } from '../src/lane-candidates.ts'
import { consumer as consumerPid, elapsed, type Fixture, fixture, live, verdict } from './lane-fixture.ts'
import type { ProgramGate } from './program-gates.ts'

/**
 * A lane that gates on top of the other lane's batch (`src/lane-candidates.ts`): lane 1 gates `l-under`, seq 1, lane 2
 * starts `l-top`, seq 2, once that batch is staged. The lander's own half is `tooling/land-queue/test/lane-stack.test.ts`.
 */
const under = [{ seq: 1, branch: 'l-under' }]
const top = [{ seq: 2, branch: 'l-top' }]
const row = 'batch of 1 on host-a (lane 2) mode=selected'

/** What a gate prints until its verdict, as land-git does: what it stands on and the commit its steps read. */
const staged = Effect.fnUntraced(function* (t: Fixture, gate: ProgramGate) {
  if (gate.stackBase !== undefined) yield* gate.print(`STACKED ${gate.token} ${gate.stackBase}`)
  const sha = yield* t.commit(gate.stackBase ?? (yield* t.main), gate.branches.join('+'))
  yield* gate.print(`STAGED ${gate.token} ${sha} ${gate.branches.join(' ')}`)

  return sha
})

const green =
  (t: Fixture, seconds: number) =>
  (gate: ProgramGate): Effect.Effect<number, unknown> =>
    Effect.gen(function* () {
      const sha = yield* staged(t, gate)
      yield* gate.wait(seconds)
      yield* Effect.forEach(gate.branches, branch => verdict.ready(gate, branch, sha, { batch: gate.branches.length }))

      return 0
    })

type Program = (gate: ProgramGate) => Effect.Effect<number, unknown>

/** Both lanes, their gates as they start (`l-top on l-under`, or `on main`), and lane 2 started once lane 1 is staged. */
const lanes = Effect.fnUntraced(function* (
  t: Fixture,
  options: {
    readonly under: Program
    readonly top: Program
    readonly lines?: number
    readonly underLines?: ReadonlyArray<{ seq: number; branch: string }>
    /** Whether someone moved `l-top` to the front of the queue. */
    readonly moved?: boolean
  },
) {
  yield* t.repositories
  const gates: Array<string> = []
  yield* t.gate(gate =>
    Effect.gen(function* () {
      const on = gate.stackBase === undefined ? 'main' : yield* t.git(t.lander, ['log', '-1', '--format=%s', gate.stackBase])
      gates.push(`${gate.branches.join('+')} on ${on}`)

      return yield* (gate.branches[0] === 'l-top' ? options.top : options.under)(gate)
    }),
  )
  if (options.moved === true) yield* t.ledger.append(2, 'l-top', 'queued', LandingQueueFiles.movedDetail(0, 'thread-lead'))
  yield* t.ledger.append(2, 'l-top', 'running', row)
  const script = t.path.join(t.root, 'delete-landed.sh')
  yield* t.fs.writeFileString(script, 'echo "asked: $*"\n')
  const log = t.path.join(t.root, 'delete-landed.log')
  const deleteLanded = { script, repo: t.lander, base: 'main', log, jjRepo: '', replaced: 'delete', localNames: 'off', untouched: [] }
  const consumer = Effect.gen(function* () {
    const candidates = yield* makeLaneCandidates()
    const stack = { candidates, lines: options.lines ?? 2 }

    return {
      candidates,
      one: yield* t.lane({ deleteLanded, beside: { lane: 1, stack } }),
      two: yield* t.lane({ deleteLanded, beside: { lane: 2, stack } }),
    }
  })
  const first = yield* consumer
  const underLines = options.underLines ?? under
  yield* Effect.forEach(underLines, line => t.ledger.append(line.seq, line.branch, 'running', row))
  const one = yield* Effect.forkScoped(first.one.land('selected', underLines))
  // Two of lane 1's ticks: its staged commit is named by then.
  // oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- over IdleTime this is the lanes' own clock
  yield* Effect.sleep('65 seconds')
  const two = yield* Effect.forkScoped(elapsed(first.two.land('selected', top)))

  return {
    ...first,
    consumer,
    one,
    two,
    gates,
    log: Effect.map(t.git(t.origin, ['log', '--format=%s', 'main']), text => text.split('\n')),
    /** What each ended gate asked the delete-landed hook: the lines its push carried, none without a push. */
    asked: Effect.map(t.fs.readFileString(log), text => text.match(/asked: .*/gu) ?? []),
    rows: (seq: number) => Effect.map(t.events(seq), events => events.filter(event => !event.startsWith('note '))),
  }
})

// oxlint-disable-next-line notrecode/no-wall-clock-in-tests -- over IdleTime this is the lanes' own clock
const after = (seconds: number) => Effect.sleep(`${seconds} seconds`)

describe('LANDQ_STACK_LINES through the queue host', () => {
  const pair = [...under, { seq: 3, branch: 'l-extra' }]
  // A positive limit below the batch size catches either port falling back to the default of two.
  for (const [limit, batch, stacks] of [
    ['0', under, false],
    ['1', pair, false],
    ['2', pair, true],
  ] as const)
    it.live(`limit ${limit}, ${String(batch.length)} line(s) staged: lane 2 gates on ${stacks ? 'lane 1' : 'main'}`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          yield* t.repositories
          const env = new Map([
            ['LANDQ_DIR', t.queue],
            ['LANDQ_STACK_LINES', limit],
            ['LANDQ_GUARD', '0'],
          ])
          const config = QueueConfigRules.decode(
            t.path.join(t.root, 'landq.conf'),
            `fleet=${t.root}\norigin=${t.origin}\nhost host-a,ssh=local,cmd=gate`,
            name => Option.fromNullishOr(env.get(name)),
          )
          if (QueueConfigRules.problem(config)) throw new Error(config.message)
          const { ports } = yield* makeLandingHostSteps({ config, ledger: t.ledger, pid: consumerPid, hostname: 'host', gates: t.detached })
          yield* t.fs.writeFileString(t.path.join(t.queue, 'probe', 'host-a.env'), `LANDER_CLONE=${t.lander}\nLANDER_GATES=${t.gates}\n`)
          const firstRow = `batch of ${String(batch.length)} on host-a (lane 1) mode=selected`
          yield* Effect.forEach(batch, line => t.ledger.append(line.seq, line.branch, 'running', firstRow))
          yield* t.ledger.append(2, 'l-top', 'running', row)

          const sha = yield* t.commit(yield* t.main, 'under')
          const release = yield* Deferred.make<void>()
          const starts: Array<[string, string | undefined]> = []
          yield* t.gate(gate =>
            Effect.gen(function* () {
              const [first = ''] = gate.branches
              starts.push([first, gate.stackBase])
              if (first === 'l-under') {
                yield* gate.print(`STAGED ${gate.token} ${sha} ${gate.branches.join(' ')}`)
                yield* Deferred.await(release)
              }
              // Only the launch matters here. Neither gate asks for a push.
              yield* Effect.forEach(gate.branches, branch => verdict.red(gate, branch))

              return 0
            }),
          )
          const one = yield* Effect.forkScoped(ports.lane(1, 'host-a', 'selected', batch))
          yield* after(2) // Two ticks of the host's watcher on IdleTime, while lane 1 is staged.
          const allowed = yield* ports.stackable(2)
          yield* ports.lane(2, 'host-a', 'selected', top).pipe(Effect.ensuring(Deferred.succeed(release, undefined)))
          yield* Fiber.join(one)
          assert.strictEqual(allowed, stacks)
          assert.deepStrictEqual(starts, [
            ['l-under', undefined],
            ['l-top', stacks ? sha : undefined],
          ])
          assert.isFalse(yield* ports.stackable(2))
        }),
      ),
    )
})

describe('a lane on top of the other lane', () => {
  for (const [name, seconds] of [
    ['is pushed without a second gate once the other batch was pushed', { under: 200, top: 400 }],
    ['that is green first waits for the other batch, then is pushed without a second gate', { under: 500, top: 60 }],
  ] as const)
    it.live(name, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const ran = yield* lanes(t, { under: green(t, seconds.under), top: green(t, seconds.top) })
          yield* Fiber.join(ran.one)
          yield* Fiber.join(ran.two)
          assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
          assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
          const rows = yield* ran.rows(2)
          assert.deepStrictEqual(rows.slice(0, 2), [`running ${row}`, `running ${row}; on top of 1`])
          assert.match(rows[2] ?? '', /^pushed /u)
          assert.lengthOf(rows, 3)
          assert.deepStrictEqual(yield* ran.asked, ['asked: origin l-under', 'asked: origin l-top'])
        }),
      ),
    )

  it.live('starts again on main at once when the other batch is refused, and nothing of that batch is pushed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, {
          under: gate => Effect.as(staged(t, gate).pipe(Effect.andThen(gate.wait(200)), Effect.andThen(verdict.red(gate, 'l-under'))), 0),
          top: green(t, 500),
        })
        yield* Fiber.join(ran.one)
        const seconds = yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
        assert.isBelow(seconds, 800, 'the first gate ran to its end')
        assert.strictEqual((yield* ran.rows(2))[2], `running ${row}; on main again without 1: the other lane did not push them`)
        assert.match((yield* ran.rows(1)).at(-1) ?? '', /^refused /u)
      }),
    ),
  )

  const handedBack = 'handed back: host-b runs it sooner (9 direct tests need about 400s here, the limit is 300s); no retry used'
  const handBack =
    (t: Fixture, seconds: number) =>
    (gate: ProgramGate): Effect.Effect<number, unknown> =>
      Effect.gen(function* () {
        yield* staged(t, gate)
        yield* gate.wait(seconds)
        yield* Effect.forEach(gate.branches, branch => gate.print(`VERDICT agent-imp-${branch} HANDED_BACK ${handedBack}`))

        return 0
      })

  it.live('starts again on main when the other batch is handed back to a faster lander, and nothing of that batch is pushed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: handBack(t, 200), top: green(t, 500) })
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
        assert.strictEqual((yield* ran.rows(1)).at(-1), `queued ${handedBack}`)
      }),
    ),
  )

  it.live('handed back itself, it is queued again without a second gate on main', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 200), top: handBack(t, 60) })
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
        assert.strictEqual((yield* ran.rows(2)).at(-1), `queued ${handedBack}`)
      }),
    ),
  )

  it.live('a green commit it prints while its gate still runs is not pushed before the other batch, and never with a refused one', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, {
          under: gate => Effect.as(staged(t, gate).pipe(Effect.andThen(gate.wait(400)), Effect.andThen(verdict.red(gate, 'l-under'))), 0),
          top: gate => (gate.stackBase === undefined ? green(t, 60)(gate) : Effect.tap(green(t, 60)(gate), gate.wait(900))),
        })
        yield* after(200)
        assert.deepStrictEqual(yield* ran.log, ['base'])
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.match((yield* ran.rows(1)).at(-1) ?? '', /^refused /u)
      }),
    ),
  )

  it.live('starts again on main when the other batch splits, not at the end of the split', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const splitEnd = yield* Deferred.make<void>()
        const ran = yield* lanes(t, {
          underLines: [...under, { seq: 3, branch: 'l-bad' }],
          under: gate =>
            Effect.gen(function* () {
              yield* staged(t, gate)
              yield* gate.wait(200)
              yield* verdict.split(gate)
              yield* gate.wait(400)
              yield* verdict.red(gate, 'l-under')
              yield* verdict.red(gate, 'l-bad')
              yield* Deferred.succeed(splitEnd, undefined)

              return 0
            }),
          top: gate =>
            gate.stackBase === undefined
              ? Effect.andThen(
                  Effect.map(Deferred.isDone(splitEnd), done => assert.isFalse(done)),
                  green(t, 60)(gate),
                )
              : green(t, 900)(gate),
        })
        yield* Fiber.join(ran.two)
        yield* Fiber.join(ran.one)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under+l-bad on main', 'l-top on l-under+l-bad', 'l-top on main'])
      }),
    ),
  )

  for (const state of ['cancelled', 'held'] as const)
    it.live(`starts again on main when a line of the other batch is ${state} while it gates`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const ran = yield* lanes(t, { under: green(t, 580), top: green(t, 200) })
          yield* after(30)
          yield* t.ledger.append(1, 'l-under', state, 'someone took it back')
          yield* Fiber.join(ran.two)
          assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
          assert.deepStrictEqual(ran.gates.slice(0, 3), ['l-under on main', 'l-top on l-under', 'l-top on main'])
          assert.match((yield* ran.rows(2)).at(-1) ?? '', /^pushed /u)
        }),
      ),
    )

  it.live('starts again on main when a line of the other batch is withdrawn to be held, though its row still says running', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 580), top: green(t, 200) })
        yield* after(30)
        yield* t.ledger.cancel('l-under', 'ada')
        const seconds = yield* Fiber.join(ran.two)
        assert.isBelow(seconds, 400, 'it waited for the held batch to end')
        yield* Fiber.join(ran.one)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
        assert.match((yield* ran.rows(1)).at(-1) ?? '', /^cancelled /u)
      }),
    ),
  )

  it.live('stays on a batch whose line is withdrawn as replaced: that line still lands when green', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 200), top: green(t, 400) })
        yield* after(30)
        yield* t.ledger.cancel('l-under', 'ada', 'replaced')
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
      }),
    ),
  )

  it.live('a line withdrawn while it stands on a batch that is refused is not gated again', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, {
          under: gate => Effect.as(staged(t, gate).pipe(Effect.andThen(gate.wait(200)), Effect.andThen(verdict.red(gate, 'l-under'))), 0),
          top: green(t, 500),
        })
        yield* t.ledger.cancel('l-top', 'ada')
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
        assert.match((yield* ran.rows(2)).at(-1) ?? '', /^cancelled /u)
        assert.deepStrictEqual(yield* ran.asked, ['asked: origin', 'asked: origin'], 'neither gate pushed: no branch counts as landed')
      }),
    ),
  )

  it.live('gates again when a third push reached main after the other batch', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 100), top: green(t, 300) })
        yield* Fiber.join(ran.one)
        yield* t.pushOther
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'other', 'l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
        assert.isTrue((yield* ran.rows(2)).some(event => event.startsWith('running re-gating on new main')))
      }),
    ),
  )

  it.live('starts again when a third push made the other batch gate again', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 100), top: green(t, 300) })
        yield* t.pushOther
        yield* Fiber.join(ran.one)
        yield* Fiber.join(ran.two)
        assert.sameMembers(yield* ran.log, ['l-top', 'l-under', 'other', 'base'])
        assert.strictEqual(ran.gates.filter(gate => gate === 'l-top on l-under').length, 1)
        assert.match((yield* ran.rows(2)).at(-1) ?? '', /^pushed /u)
      }),
    ),
  )

  /** The consumer ends while both gates run, and a new one follows what it finds. */
  const restart = Effect.fnUntraced(function* (ran: Effect.Success<ReturnType<typeof lanes>>, t: Fixture) {
    const [lockOne, lockTwo] = [yield* t.lockOf(1), yield* t.lockOf(2)]
    yield* Fiber.interruptAll([ran.one, ran.two])

    return { next: yield* ran.consumer, lockOne, lockTwo }
  })

  it.live('a restarted consumer follows both gates and pushes both, each gated once', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 400), top: green(t, 200) })
        yield* after(65)
        const { next, lockOne, lockTwo } = yield* restart(ran, t)
        yield* Effect.all([next.one.land('selected', under, lockOne), next.two.land('selected', top, lockTwo)], { concurrency: 'unbounded' })
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
      }),
    ),
  )

  it.live('an output that is copied anew after an ssh drop does not take the other batch back', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 400), top: green(t, 200) })
        const file = (yield* t.fs.readDirectory(t.queue)).find(name => name.startsWith('.out.lane1.'))
        assert.isDefined(file)
        yield* t.fs.writeFileString(t.path.join(t.queue, file ?? ''), '')
        yield* Effect.all([Fiber.join(ran.one), Fiber.join(ran.two)])
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
      }),
    ),
  )

  it.live("a handover while the green lane on top waits for the other's push: both are still pushed, each gated once", () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 400), top: green(t, 60) })
        // Lane 2 is green and waits for lane 1's push.
        yield* after(200)
        const { next, lockOne, lockTwo } = yield* restart(ran, t)
        yield* Effect.all([next.one.land('selected', under, lockOne), next.two.land('selected', top, lockTwo)], { concurrency: 'unbounded' })
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under'])
      }),
    ),
  )

  it.live('a handover asked for while a gate is being launched waits until that gate can be followed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.repositories
        const launched = yield* Deferred.make<void>()
        let gates = 0
        yield* t.gate(gate =>
          Effect.gen(function* () {
            gates += 1
            yield* Deferred.succeed(launched, undefined)

            return yield* green(t, 200)(gate)
          }),
        )
        yield* t.ledger.append(1, 'l-under', 'running', row)
        const old = yield* Effect.forkScoped((yield* t.lane()).land('selected', under))
        yield* Deferred.await(launched)
        yield* Fiber.interrupt(old)
        const lock = yield* t.lockOf(1)
        assert.isTrue(Option.isSome(lock))
        yield* (yield* t.lane()).land('selected', under, lock)
        assert.strictEqual(gates, 1)
        assert.strictEqual(yield* t.git(t.origin, ['log', '-1', '--format=%s', 'main']), 'l-under')
      }),
    ),
  )

  it.live('a handover asked for right after a push waits until the row says pushed', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        yield* t.repositories
        const pushed = yield* Deferred.make<void>()
        yield* t.gate(green(t, 60))
        yield* t.ledger.append(1, 'l-under', 'running', row)
        const lane = yield* t.lane({ records: Deferred.succeed(pushed, undefined).pipe(Effect.andThen(after(30))) })
        const old = yield* Effect.forkScoped(lane.land('selected', under))
        // The row is written beside the records: the handover comes before anything else is read, while both are under way.
        yield* Deferred.await(pushed)
        yield* Fiber.interrupt(old)
        assert.strictEqual(yield* t.git(t.origin, ['log', '-1', '--format=%s', 'main']), 'l-under')
        assert.match((yield* t.events(1)).at(-1) ?? '', /^pushed /u)
      }),
    ),
  )

  it.live('a restarted consumer never pushes a line that was refused before it started, though the green commit contains it', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 580), top: green(t, 200) })
        yield* after(65)
        const { next, lockTwo } = yield* restart(ran, t)
        yield* t.ledger.append(1, 'l-under', 'refused', 'red')
        yield* next.two.land('selected', top, lockTwo)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
      }),
    ),
  )

  it.live('a red on top of the other batch is not refused: the lander gates it again on main', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, {
          under: green(t, 580),
          top: gate =>
            Effect.gen(function* () {
              yield* staged(t, gate)
              yield* gate.wait(60)
              yield* gate.print(`UNSTACKED ${gate.token} red gate=tests first=reds; gating again without ${gate.stackBase ?? ''}`)
              const sha = yield* t.commit(yield* t.main, 'l-top')
              yield* gate.print(`STAGED ${gate.token} ${sha} l-top`)
              yield* gate.wait(60)
              yield* verdict.ready(gate, 'l-top', sha)

              return 0
            }),
        })
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
        const rows = yield* ran.rows(2)
        assert.match(rows[2] ?? '', /; on main again without 1: red gate=tests first=reds; gating again/u)
        assert.match(rows.at(-1) ?? '', /^pushed /u)
      }),
    ),
  )

  it.live('a gate that runs out of its time on top of the other batch is gated again on main, not refused', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, {
          under: green(t, 100),
          top: gate => (gate.stackBase === undefined ? green(t, 60)(gate) : Effect.as(Effect.andThen(staged(t, gate), gate.wait(86_400)), 0)),
        })
        yield* Fiber.join(ran.two)
        assert.deepStrictEqual(ran.gates, ['l-under on main', 'l-top on l-under', 'l-top on main'])
        assert.deepStrictEqual(yield* ran.log, ['l-top', 'l-under', 'base'])
        assert.isFalse((yield* ran.rows(2)).some(event => event.startsWith('refused') || event.startsWith('queued')))
      }),
    ),
  )

  it.live('its own commit is named for the other lane only once what it stands on is on main', () =>
    live(
      Effect.gen(function* () {
        const t = yield* fixture
        const ran = yield* lanes(t, { under: green(t, 300), top: green(t, 580) })
        yield* after(100)
        assert.isTrue(Option.isNone(yield* ran.candidates.under(1, 2)), 'two levels')
        yield* Fiber.join(ran.one)
        yield* after(65)
        assert.deepStrictEqual(
          Option.map(yield* ran.candidates.under(1, 2), one => one.seqs),
          Option.some([2]),
        )
        yield* Fiber.join(ran.two)
        assert.isTrue(Option.isNone(yield* ran.candidates.under(1, 2)), 'a pushed batch is still named')
      }),
    ),
  )

  for (const off of [
    { name: 'the setting is 0', lines: 0, underLines: under },
    { name: 'the other batch has more lines than the setting allows', lines: 1, underLines: [...under, { seq: 3, branch: 'l-more' }] },
    { name: 'someone moved its line to the front of the queue', lines: 2, underLines: under, moved: true },
  ])
    it.live(`gates on main as before when ${off.name}`, () =>
      live(
        Effect.gen(function* () {
          const t = yield* fixture
          const ran = yield* lanes(t, { under: green(t, 300), top: green(t, 60), ...off })
          yield* Fiber.join(ran.two)
          assert.deepStrictEqual(ran.gates[1], 'l-top on main')
          assert.deepStrictEqual(yield* ran.log, ['l-top', 'base'])
          assert.isFalse((yield* ran.rows(2)).some(event => event.includes('on top of')))
        }),
      ),
    )
})

describe('what a gate says of the commits it stands on and leaves', () => {
  const text = (...lines: ReadonlyArray<string>) => lines.map(line => `${line}\n`).join('')

  it('the last word on its base counts', () => {
    assert.deepStrictEqual(StackText.base(text('STACKED t a1')), Option.some('a1'))
    assert.deepStrictEqual(StackText.base(text('STACKED t a1', 'UNSTACKED t red gate=tests')), Option.none())
    assert.deepStrictEqual(StackText.dropped(text('STACKED t a1', 'UNSTACKED t red gate=tests')), Option.some('red gate=tests'))
  })

  for (const line of [
    'BATCH_FAILED gate=tests {}',
    'VERDICT l-a NOT_PUSHED l-a gate=tests',
    'VERDICT agent-imp-l-b WITHDRAWN left out of the next gate',
    'LANDED t b2',
    'UNSTACKED t red gate=tests',
  ])
    it(`a staged commit is named no more after ${line}`, () => {
      assert.deepStrictEqual(StackText.staged(text('STAGED t b1 l-a l-b')), Option.some({ sha: 'b1', branches: ['l-a', 'l-b'] }))
      assert.deepStrictEqual(StackText.staged(text('STAGED t b1 l-a l-b', line)), Option.none())
    })

  it('a green commit stays named until its push', () => {
    const ready = text('STAGED t b1 l-a', 'LANDED t b1', 'VERDICT l-a READY (git batch of 1) b1 gate 1m')
    assert.isTrue(Option.isSome(StackText.staged(ready)))
  })

  it('a row says what the gate stands on, then why it does not any more', () => {
    const on = StackText.onTop('batch of 1', [3387, 3389])
    assert.strictEqual(on, 'batch of 1; on top of 3387, 3389')
    assert.deepStrictEqual(StackText.again(on, 'red'), Option.some('batch of 1; on main again without 3387, 3389: red'))
    assert.deepStrictEqual(StackText.again('batch of 1', 'red'), Option.none())
  })
})
