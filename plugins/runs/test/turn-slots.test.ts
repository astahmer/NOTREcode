import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { Deferred, type Duration, Effect, Exit, Fiber, Option, Schema } from 'effect'
import { RunScope, runKind } from '../src/authoring.ts'
import { goesFirst } from '../src/goes-first.ts'
import { runsStop, runsChildren, runsGet, runsList, runsStart } from '../src/index.ts'
import { RunsConfig, runsOptionsOf } from '../src/settings.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'
import { TestClock } from 'effect/testing'

/**
 * `maxRunningTurns` caps how many agent turns (runs of a kind `agent.run` starts) run at once: 30
 * delegated turns overloaded one host. A turn over the cap stays `queued`, says it waits for a run slot, and starts when
 * a slot frees: threads marked `goesFirst` first, then oldest first. Runs of other kinds never wait for a slot.
 */

const turnKind = 'fixture.turn'
const plainKind = 'fixture.plain-held'
const Output = Schema.Struct({ ok: Schema.Boolean })

interface Gate {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

const heldPlugin = (gates: Map<string, Gate>) => {
  const held = Effect.gen(function* () {
    const gate = gates.get((yield* RunScope).runId)
    if (gate === undefined) return { ok: true }
    yield* Deferred.succeed(gate.reached, undefined)
    yield* Deferred.await(gate.release)

    return { ok: true }
  })
  return definePlugin({
    id: 'fixture-turn-slots',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: turnKind,
        description: 'An agent turn that runs until the test releases it.',
        input: Schema.Struct({}),
        output: Output,
        startOperation: 'agent.run',
        run: () => held,
      }),
      ...runKind({
        kind: plainKind,
        description: 'Not a turn: runs until the test releases it.',
        input: Schema.Struct({}),
        output: Output,
        startOperation: null,
        run: () => held,
      }),
    ]),
  })
}

/** Answers `config.resolve` for `runs.goesFirst` from the threads marked now, as the config plugin does from a thread's own value. */
const marksPlugin = (marked: ReadonlySet<string>) =>
  definePlugin({
    id: 'fixture-thread-marks',
    version: '1.0.0',
    operations: [configResolve],
    setup: Effect.succeed([
      contribute(configResolve).impl({
        name: 'marks',
        run: ({ key, threadId }) => {
          const own = key === 'runs.goesFirst' && threadId !== undefined && marked.has(threadId)
          return Effect.succeed({
            key,
            value: own ? true : null,
            source: own ? ('thread' as const) : ('default' as const),
            apply: 'live' as const,
            threadScoped: true,
          })
        },
      }),
    ]),
  })

const session = <A, E>(
  maxRunningTurns: number | undefined,
  use: (kernel: KernelShape, gate: (runId: string) => Effect.Effect<Gate>) => Effect.Effect<A, E, never>,
  options: { readonly marked?: ReadonlySet<string>; readonly pollInterval?: Duration.Input } = {},
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = new Map<string, Gate>()
      const kernel = yield* bootKernel({
        db: dirs.db,
        runs: { goesFirst, pollInterval: options.pollInterval ?? '20 millis', ...(maxRunningTurns === undefined ? {} : { maxRunningTurns }) },
        plugins: [heldPlugin(gates), marksPlugin(options.marked ?? new Set())],
      })
      const gate = (runId: string) =>
        Effect.gen(function* () {
          const made = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
          gates.set(runId, made)

          return made
        })
      return yield* use(kernel, gate)
    }),
  ).pipe(Effect.provide(platform))

/** What `agent.run` does without `wait`: journal the row, then drive it from its own fiber by starting the same id again. */
const startTurn = (kernel: KernelShape, runId: string, kind = turnKind, threadId?: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(runsStart, { kind, input: {}, runId, deferDrive: true, ...(threadId === undefined ? {} : { threadId }) })
    return yield* Effect.forkChild(kernel.invoke(runsStart, { kind, input: {}, runId }))
  })

/** Reads a run until `check` holds: a forked start creates the run and reaches its slot wait on its own schedule. */
const until = (kernel: KernelShape, runId: string, check: (run: typeof runsGet.output.Type) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const run = yield* Effect.option(kernel.invoke(runsGet, { runId }))
      if (Option.isSome(run) && check(run.value)) return run.value
      yield* Effect.yieldNow
    }
  })

const waitingForSlot = (run: { readonly state: string; readonly reason: string | null }) =>
  run.state === 'queued' && run.reason?.startsWith('Waiting to start: ') === true

describe('maxRunningTurns setting', () => {
  const decode = Schema.decodeUnknownExit(RunsConfig)

  it('accepts a positive cap, and null or nothing for no cap', () => {
    assert.isTrue(Exit.isSuccess(decode({ maxRunningTurns: 4 })))
    assert.isTrue(Exit.isSuccess(decode({ maxRunningTurns: null })))
    assert.isTrue(Exit.isSuccess(decode({})))
    assert.deepStrictEqual(runsOptionsOf({ maxRunningTurns: 4 }).maxRunningTurns, 4)
    assert.isUndefined(runsOptionsOf({ maxRunningTurns: null }).maxRunningTurns)
    assert.isUndefined(runsOptionsOf({}).maxRunningTurns)
  })

  it('refuses zero, a negative, a fraction and a non-number', () => {
    for (const maxRunningTurns of [0, -1, 1.5, '2']) assert.isTrue(Exit.isFailure(decode({ maxRunningTurns })), `refuses ${String(maxRunningTurns)}`)
  })
})

describe('runs over the turn cap', () => {
  it.effect('a turn that waits longer than a lease for its slot still waits, and one left by a process that ended waits for a slot too', () =>
    session(
      1,
      (kernel, gate) =>
        Effect.gen(function* () {
          const first = yield* gate('turn-1')
          const one = yield* startTurn(kernel, 'turn-1')
          yield* Deferred.await(first.reached)
          const two = yield* startTurn(kernel, 'turn-2')
          yield* until(kernel, 'turn-2', waitingForSlot)
          // Written down and never driven, as a process that ended between the two leaves it.
          yield* kernel.invoke(runsStart, { kind: turnKind, input: {}, runId: 'turn-3', deferDrive: true })
          yield* TestClock.adjust('2 minutes')
          yield* until(kernel, 'turn-3', waitingForSlot)
          const waited = yield* kernel.invoke(runsGet, { runId: 'turn-2' })
          assert.deepStrictEqual([waited.state, waited.reason], ['queued', 'Waiting to start: next, 1 of 1 slot taken'], 'the cap holds, and so does its place')

          yield* Deferred.succeed(first.release, undefined)
          yield* Fiber.join(one)
          assert.strictEqual((yield* Fiber.join(two)).state, 'completed')
          yield* until(kernel, 'turn-3', run => run.state === 'completed')
        }),
      { pollInterval: '1 second' },
    ),
  )

  it.effect('turns queued in the same millisecond start in the order they were queued', () =>
    session(1, (kernel, gate) =>
      Effect.gen(function* () {
        const first = yield* gate('turn-1')
        const one = yield* startTurn(kernel, 'turn-1')
        yield* Deferred.await(first.reached)
        const queued = ['turn-c', 'turn-a', 'turn-b']
        const gates = yield* Effect.forEach(queued, runId => Effect.map(gate(runId), made => ({ runId, ...made })))
        const turns = yield* Effect.forEach(queued, runId => Effect.tap(startTurn(kernel, runId), () => until(kernel, runId, waitingForSlot)))

        const listed = yield* kernel.invoke(runsList, { states: ['queued'] })
        assert.deepStrictEqual(
          queued.map(runId => listed.find(run => run.runId === runId)?.reason),
          ['next', '1 ahead', '2 ahead'].map(place => `Waiting to start: ${place}, 1 of 1 slot taken`),
        )

        yield* Deferred.succeed(first.release, undefined)
        yield* Fiber.join(one)
        const started: Array<string> = []
        for (const _ of queued) {
          const waiting = gates.filter(turn => !started.includes(turn.runId))
          const next = yield* Effect.raceAll(waiting.map(turn => Effect.as(Deferred.await(turn.reached), turn)))
          started.push(next.runId)
          yield* Deferred.succeed(next.release, undefined)
        }
        assert.deepStrictEqual(started, queued)
        for (const turn of turns) assert.strictEqual((yield* Fiber.join(turn)).state, 'completed')
      }),
    ),
  )

  it.effect('runs one run started in the same millisecond are listed in the order it started them', () =>
    session(undefined, kernel =>
      Effect.gen(function* () {
        const started = ['child-c', 'child-a', 'child-b']
        yield* kernel.invoke(runsStart, { kind: plainKind, input: {}, runId: 'parent' })
        for (const runId of started) yield* kernel.invoke(runsStart, { kind: plainKind, input: {}, runId, parentRunId: 'parent' })

        const children = yield* kernel.invoke(runsChildren, { runId: 'parent' })
        assert.deepStrictEqual(
          children.map(child => child.runId),
          started,
        )
      }),
    ),
  )

  it.live('a turn over the cap stays queued with its reason, then starts oldest first when a slot frees; other kinds never wait', () =>
    session(1, (kernel, gate) =>
      Effect.gen(function* () {
        const first = yield* gate('turn-1')
        const second = yield* gate('turn-2')
        const third = yield* gate('turn-3')
        const plain = yield* gate('plain-1')
        const one = yield* startTurn(kernel, 'turn-1')
        yield* Deferred.await(first.reached)
        const two = yield* startTurn(kernel, 'turn-2')
        yield* until(kernel, 'turn-2', waitingForSlot)
        const three = yield* startTurn(kernel, 'turn-3')
        yield* until(kernel, 'turn-3', waitingForSlot)

        const listed = yield* kernel.invoke(runsList, { states: ['queued'] })
        assert.deepStrictEqual(
          listed.map(run => [run.runId, run.reason]).sort(),
          [
            ['turn-2', 'Waiting to start: next, 1 of 1 slot taken'],
            ['turn-3', 'Waiting to start: 1 ahead, 1 of 1 slot taken'],
          ],
          'runs.list shows why each one waits, and its place',
        )

        const other = yield* startTurn(kernel, 'plain-1', plainKind)
        yield* Deferred.await(plain.reached)
        yield* Deferred.succeed(plain.release, undefined)
        assert.strictEqual((yield* Fiber.join(other)).state, 'completed', 'a run of another kind takes no slot')

        yield* Deferred.succeed(first.release, undefined)
        assert.strictEqual((yield* Fiber.join(one)).state, 'completed')
        yield* Deferred.await(second.reached)
        const running = yield* kernel.invoke(runsGet, { runId: 'turn-2' })
        assert.strictEqual(running.state, 'running', 'the oldest waiting turn took the freed slot')
        assert.isNull(running.reason)
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'turn-3' })).reason, 'Waiting to start: next, 1 of 1 slot taken', 'the newer one moved up')

        yield* Deferred.succeed(second.release, undefined)
        assert.strictEqual((yield* Fiber.join(two)).state, 'completed')
        yield* Deferred.await(third.reached)
        yield* Deferred.succeed(third.release, undefined)
        assert.strictEqual((yield* Fiber.join(three)).state, 'completed')
      }),
    ),
  )

  it.live('a thread marked to go first while its turn waits takes the next free slot, and stops no running turn', () => {
    const marked = new Set<string>()

    return session(
      1,
      (kernel, gate) =>
        Effect.gen(function* () {
          const first = yield* gate('turn-1')
          const second = yield* gate('turn-2')
          const lead = yield* gate('turn-lead')
          const one = yield* startTurn(kernel, 'turn-1')
          yield* Deferred.await(first.reached)
          const two = yield* startTurn(kernel, 'turn-2', turnKind, 'thread-other')
          yield* until(kernel, 'turn-2', waitingForSlot)
          const three = yield* startTurn(kernel, 'turn-lead', turnKind, 'thread-lead')
          yield* until(kernel, 'turn-lead', waitingForSlot)
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'turn-lead' })).reason, 'Waiting to start: 1 ahead, 1 of 1 slot taken')

          marked.add('thread-lead')
          yield* until(kernel, 'turn-lead', run => run.reason === 'Waiting to start: next, 1 of 1 slot taken')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'turn-2' })).reason, 'Waiting to start: 1 ahead, 1 of 1 slot taken')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'turn-1' })).state, 'running')

          yield* Deferred.succeed(first.release, undefined)
          yield* Fiber.join(one)
          yield* Deferred.await(lead.reached)
          assert.isTrue(waitingForSlot(yield* kernel.invoke(runsGet, { runId: 'turn-2' })), 'the older turn waits behind the marked thread')

          yield* Deferred.succeed(lead.release, undefined)
          yield* Deferred.succeed(second.release, undefined)
          assert.deepStrictEqual([(yield* Fiber.join(three)).state, (yield* Fiber.join(two)).state], ['completed', 'completed'])
        }),
      { marked },
    )
  })

  it.live('a start that waits for its run (agent.run wait: true) waits for a slot too', () =>
    session(1, (kernel, gate) =>
      Effect.gen(function* () {
        const first = yield* gate('turn-1')
        const one = yield* startTurn(kernel, 'turn-1')
        yield* Deferred.await(first.reached)
        const waited = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: turnKind, input: {}, runId: 'turn-2' }))
        yield* until(kernel, 'turn-2', waitingForSlot)
        yield* Deferred.succeed(first.release, undefined)
        yield* Fiber.join(one)
        assert.strictEqual((yield* Fiber.join(waited)).state, 'completed')
      }),
    ),
  )

  it.live('cancelling a waiting turn settles it at once and leaves the slot to the next one', () =>
    session(1, (kernel, gate) =>
      Effect.gen(function* () {
        const first = yield* gate('turn-1')
        const third = yield* gate('turn-3')
        const one = yield* startTurn(kernel, 'turn-1')
        yield* Deferred.await(first.reached)
        const two = yield* startTurn(kernel, 'turn-2')
        yield* until(kernel, 'turn-2', waitingForSlot)
        const three = yield* startTurn(kernel, 'turn-3')
        yield* until(kernel, 'turn-3', waitingForSlot)

        const cancelled = yield* kernel.invoke(runsStop, { runId: 'turn-2', reason: 'not needed' })
        assert.strictEqual(cancelled.run.state, 'cancelled', 'the cancel does not wait for a slot')
        assert.strictEqual((yield* Fiber.join(two)).state, 'cancelled')

        yield* Deferred.succeed(first.release, undefined)
        yield* Fiber.join(one)
        yield* Deferred.await(third.reached)
        yield* Deferred.succeed(third.release, undefined)
        assert.strictEqual((yield* Fiber.join(three)).state, 'completed')
      }),
    ),
  )

  it.live('without a cap, turns never wait for a slot', () =>
    session(undefined, (kernel, gate) =>
      Effect.gen(function* () {
        const first = yield* gate('turn-1')
        const second = yield* gate('turn-2')
        const one = yield* startTurn(kernel, 'turn-1')
        const two = yield* startTurn(kernel, 'turn-2')
        yield* Effect.all([Deferred.await(first.reached), Deferred.await(second.reached)])
        yield* Deferred.succeed(first.release, undefined)
        yield* Deferred.succeed(second.release, undefined)
        assert.deepStrictEqual([(yield* Fiber.join(one)).state, (yield* Fiber.join(two)).state], ['completed', 'completed'])
      }),
    ),
  )
})
