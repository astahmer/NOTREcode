import { assert, describe, it } from '@effect/vitest'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Deferred, Effect, Exit, Fiber, Option, Schema } from 'effect'
import { RunScope, runKind } from '../src/authoring.ts'
import { runsCancel, runsGet, runsList, runsStart } from '../src/index.ts'
import { RunsConfig, runsOptionsOf } from '../src/settings.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

/**
 * `maxRunningTurns` caps how many agent turns (runs of a kind `agent.run` starts) this machine drives at once: 30
 * delegated turns overloaded one host. A turn over the cap stays `queued`, says it waits for a run slot, and starts when
 * a slot frees, oldest first. Runs of other kinds never wait for a slot.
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

const session = <A, E>(
  maxRunningTurns: number | undefined,
  use: (kernel: KernelShape, gate: (runId: string) => Effect.Effect<Gate>) => Effect.Effect<A, E, never>,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = new Map<string, Gate>()
      const kernel = yield* bootKernel({
        db: dirs.db,
        ...(maxRunningTurns === undefined ? {} : { runs: { maxRunningTurns } }),
        plugins: [heldPlugin(gates)],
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
const startTurn = (kernel: KernelShape, runId: string, kind = turnKind) =>
  Effect.gen(function* () {
    yield* kernel.invoke(runsStart, { kind, input: {}, runId, deferDrive: true })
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

const waitingForSlot = (run: { readonly state: string; readonly reason: string | null }) => run.state === 'queued' && run.reason === 'waiting for a run slot'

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
            ['turn-2', 'waiting for a run slot'],
            ['turn-3', 'waiting for a run slot'],
          ],
          'runs.list shows why each one waits',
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
        assert.isTrue(waitingForSlot(yield* kernel.invoke(runsGet, { runId: 'turn-3' })), 'the newer one still waits')

        yield* Deferred.succeed(second.release, undefined)
        assert.strictEqual((yield* Fiber.join(two)).state, 'completed')
        yield* Deferred.await(third.reached)
        yield* Deferred.succeed(third.release, undefined)
        assert.strictEqual((yield* Fiber.join(three)).state, 'completed')
      }),
    ),
  )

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

        const cancelled = yield* kernel.invoke(runsCancel, { runId: 'turn-2', reason: 'not needed' })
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
