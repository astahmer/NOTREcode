import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { awaitApproval, RunScope, runKind } from '../src/authoring.ts'
import { runsApprove, runsStop, runsGet, runsRecover, runsStart } from '../src/index.ts'
import { goesFirst } from '../src/goes-first.ts'
import { bootKernel, platform, scratch } from './fixtures.ts'

/**
 * `maxRunningTurns` holds for the installation, not for one process: two servers drove turns on one database, each
 * counted only its own, and a cap of 36 let 40 run (owner's screenshots, 2026-12-23). Every kernel here is one server on
 * the same file. A message a person sent starts at once, and its turn still counts for the others.
 */

const turnKind = 'fixture.turn'
const askingKind = 'fixture.asking-turn'

interface Gate {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

const Input = Schema.Struct({
  user: Schema.optionalKey(Schema.Struct({ id: Schema.String, kind: Schema.String })),
  wake: Schema.optionalKey(Schema.Struct({ keeperId: Schema.String })),
})
type Input = typeof Input.Type
const Output = Schema.Struct({ ok: Schema.Boolean })

const person: Input = { user: { id: 'local', kind: 'human' } }
const agent: Input = { user: { id: 'agent:lead', kind: 'agent' } }

const turnsPlugin = (gates: ReadonlyMap<string, Gate>) => {
  const held = Effect.gen(function* () {
    const gate = gates.get((yield* RunScope).runId)
    if (gate === undefined) return { ok: true }
    yield* Deferred.succeed(gate.reached, undefined)
    yield* Deferred.await(gate.release)

    return { ok: true }
  })
  const turn = { input: Input, output: Output, startOperation: 'agent.run' }
  return definePlugin({
    id: 'fixture-turns',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({ ...turn, kind: turnKind, description: 'An agent turn that runs until the test releases it.', run: () => held }),
      ...runKind({ ...turn, kind: askingKind, description: 'A turn that asks first, then runs.', run: () => Effect.andThen(awaitApproval('go on?'), held) }),
    ]),
  })
}

const makeGates = (...runIds: ReadonlyArray<string>) =>
  Effect.map(
    Effect.forEach(runIds, runId =>
      Effect.gen(function* () {
        const made: Gate = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }

        return [runId, made] as const
      }),
    ),
    entries => {
      const gates = new Map(entries)
      const of = (runId: string) => {
        const gate = gates.get(runId)
        return gate === undefined ? Effect.die(`no gate ${runId}`) : Effect.succeed(gate)
      }
      return {
        plugin: turnsPlugin(gates),
        reached: (runId: string) => Effect.flatMap(of(runId), gate => Deferred.await(gate.reached)),
        release: (runId: string) => Effect.flatMap(of(runId), gate => Deferred.succeed(gate.release, undefined)),
      }
    },
  )

type Gates = Effect.Success<ReturnType<typeof makeGates>>

/** The thread `lead` is marked to go first in the line (`runs.goesFirst`), as its own settings would say. */
const leadGoesFirst = definePlugin({
  id: 'fixture-lead-goes-first',
  version: '1.0.0',
  operations: [configResolve],
  setup: Effect.succeed([
    contribute(configResolve).impl({
      name: 'lead',
      run: ({ key, threadId }) => {
        const own = key === 'runs.goesFirst' && threadId === 'lead'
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

/** One server of the installation; `maxRunningTurns` undefined is a server that knows no cap, like an older build's own count. */
const server = (options: { readonly db: string; readonly gates: Gates; readonly maxRunningTurns?: number }) =>
  bootKernel({
    db: options.db,
    runs: { goesFirst, pollInterval: '20 millis', ...(options.maxRunningTurns === undefined ? {} : { maxRunningTurns: options.maxRunningTurns }) },
    plugins: [options.gates.plugin, leadGoesFirst],
  })

const startTurn = (kernel: KernelShape, runId: string, input: Input = agent, kind = turnKind, threadId?: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(runsStart, { kind, input, runId, deferDrive: true, ...(threadId === undefined ? {} : { threadId }) })
    return yield* Effect.forkChild(kernel.invoke(runsStart, { kind, input, runId }))
  })

type Run = typeof runsGet.output.Type

const until = (kernel: KernelShape, runId: string, check: (run: Run) => boolean) =>
  Effect.gen(function* () {
    while (true) {
      const run = yield* Effect.option(kernel.invoke(runsGet, { runId }))
      if (Option.isSome(run) && check(run.value)) return run.value
      yield* Effect.yieldNow
    }
  })

const waitsForSlot = (run: Run) => run.reason?.startsWith('Waiting to start: ') === true
/** Settled on one side or the other: a turn the cap missed answers `running` here instead of hanging the test. */
const waitsOrRuns = (run: Run) => run.state === 'running' || waitsForSlot(run)

const asAgent = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.service(CurrentInvocation), invocation => withInvocation({ ...invocation, participant: { id: 'agent:lead', kind: 'agent' } })(effect))

describe('the turn cap of an installation', () => {
  it.live('two servers on one database share the slots', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'turn-2')
      const first = yield* server({ db, gates, maxRunningTurns: 1 })
      const second = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(first, 'turn-1')
      yield* gates.reached('turn-1')

      const two = yield* startTurn(second, 'turn-2')
      assert.strictEqual((yield* until(second, 'turn-2', waitsOrRuns)).state, 'queued', "the other server's turn holds the only slot")

      yield* gates.release('turn-1')
      assert.strictEqual((yield* Fiber.join(one)).state, 'completed')
      yield* gates.reached('turn-2')
      yield* gates.release('turn-2')
      assert.strictEqual((yield* Fiber.join(two)).state, 'completed', 'it starts once the other server freed the slot')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('the turns of a server that counts for itself (an older build) take slots here', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('old-1', 'old-2', 'turn-1')
      const older = yield* server({ db, gates })
      const current = yield* server({ db, gates, maxRunningTurns: 2 })
      const old = [yield* startTurn(older, 'old-1'), yield* startTurn(older, 'old-2')]
      yield* gates.reached('old-1')
      yield* gates.reached('old-2')

      const turn = yield* startTurn(current, 'turn-1')
      assert.strictEqual((yield* until(current, 'turn-1', waitsOrRuns)).state, 'queued')

      yield* gates.release('old-1')
      yield* gates.reached('turn-1')
      yield* gates.release('old-2')
      yield* gates.release('turn-1')
      for (const fiber of [...old, turn]) assert.strictEqual((yield* Fiber.join(fiber)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a turn a restart recovered holds its slot', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const before = yield* makeGates('turn-1')
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* server({ db, gates: before, maxRunningTurns: 1 })
          const drive = yield* startTurn(kernel, 'turn-1')
          yield* before.reached('turn-1')
          // The server stops with its turn still running: the drive ends and gives its lease back.
          yield* Fiber.interrupt(drive)
        }),
      )
      const gates = yield* makeGates('turn-1', 'turn-2')
      const kernel = yield* server({ db, gates, maxRunningTurns: 1 })
      const recovery = yield* Effect.forkChild(kernel.invoke(runsRecover, {}))
      yield* gates.reached('turn-1')

      const two = yield* startTurn(kernel, 'turn-2')
      assert.strictEqual((yield* until(kernel, 'turn-2', waitsOrRuns)).state, 'queued', 'the recovered turn counts')

      yield* gates.release('turn-1')
      yield* Fiber.join(recovery)
      yield* gates.reached('turn-2')
      yield* gates.release('turn-2')
      assert.strictEqual((yield* Fiber.join(two)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live("a turn a CLI's background work woke waits like any other, also in a person's thread", () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1')
      const kernel = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(kernel, 'turn-1')
      yield* gates.reached('turn-1')

      const woken = yield* startTurn(kernel, 'wake-session-1-12', { ...person, wake: { keeperId: 'session-1' } })
      assert.strictEqual((yield* until(kernel, 'wake-session-1-12', waitsOrRuns)).state, 'queued')

      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      assert.strictEqual((yield* Fiber.join(woken)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a message a person sent starts at once behind waiting agents, and its turn counts for them', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'turn-2', 'mine')
      const kernel = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(kernel, 'turn-1')
      yield* gates.reached('turn-1')
      const two = yield* startTurn(kernel, 'turn-2')
      yield* until(kernel, 'turn-2', waitsForSlot)

      const mine = yield* startTurn(kernel, 'mine', person)
      assert.strictEqual((yield* until(kernel, 'mine', waitsOrRuns)).state, 'running', 'the person does not wait')
      yield* gates.reached('mine')

      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      assert.isTrue(waitsForSlot(yield* kernel.invoke(runsGet, { runId: 'turn-2' })), "the person's turn holds the slot now")
      yield* gates.release('mine')
      yield* Fiber.join(mine)
      yield* gates.reached('turn-2')
      yield* gates.release('turn-2')
      assert.strictEqual((yield* Fiber.join(two)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a parked turn an agent answered waits for a slot; one a person answered goes on at once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'asked-1', 'asked-2')
      const kernel = yield* server({ db, gates, maxRunningTurns: 1 })
      for (const runId of ['asked-1', 'asked-2']) yield* Fiber.join(yield* startTurn(kernel, runId, agent, askingKind))
      const one = yield* startTurn(kernel, 'turn-1')
      yield* gates.reached('turn-1')

      const byAgent = yield* Effect.forkChild(asAgent(kernel.invoke(runsApprove, { runId: 'asked-1' })))
      const answered = yield* until(kernel, 'asked-1', waitsOrRuns)
      assert.isTrue(waitsForSlot(answered), 'the parked turn waits, with its answer recorded')

      const byPerson = yield* Effect.forkChild(kernel.invoke(runsApprove, { runId: 'asked-2' }))
      yield* gates.reached('asked-2')

      for (const runId of ['turn-1', 'asked-2']) yield* gates.release(runId)
      yield* Fiber.join(one)
      yield* Fiber.join(byPerson)
      yield* gates.reached('asked-1')
      yield* gates.release('asked-1')
      yield* Fiber.join(byAgent)
      assert.strictEqual((yield* kernel.invoke(runsGet, { runId: 'asked-1' })).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a turn waiting on one server is cancelled at once from another', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1')
      const first = yield* server({ db, gates, maxRunningTurns: 1 })
      const second = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(first, 'turn-1')
      yield* gates.reached('turn-1')
      const two = yield* startTurn(first, 'turn-2')
      yield* until(first, 'turn-2', waitsForSlot)

      assert.strictEqual((yield* second.invoke(runsStop, { runId: 'turn-2' })).run.state, 'cancelled')
      assert.strictEqual((yield* Fiber.join(two)).state, 'cancelled', 'the server it waited on lets it go')
      yield* gates.release('turn-1')
      yield* Fiber.join(one)
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a queued turn whose starter died waits for a slot and is driven by the running server', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'left')
      const kernel = yield* bootKernel({
        db,
        runs: { pollInterval: '20 millis', timerPollInterval: '20 millis', lease: 300, heartbeat: 50, maxRunningTurns: 1 },
        plugins: [gates.plugin],
      })
      const one = yield* startTurn(kernel, 'turn-1')
      yield* gates.reached('turn-1')
      // Written down and never driven: what a command killed between the two leaves.
      yield* kernel.invoke(runsStart, { kind: turnKind, input: agent, runId: 'left', deferDrive: true })
      assert.strictEqual((yield* until(kernel, 'left', waitsOrRuns)).state, 'queued', 'the only slot is taken')

      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      yield* gates.reached('left')
      yield* gates.release('left')
      yield* until(kernel, 'left', run => run.state === 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('turns waiting on two servers stand in one line, oldest first, and each server says every place', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'turn-2', 'turn-3')
      const first = yield* server({ db, gates, maxRunningTurns: 1 })
      const second = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(first, 'turn-1')
      yield* gates.reached('turn-1')
      const two = yield* startTurn(second, 'turn-2')
      yield* until(second, 'turn-2', waitsForSlot)
      const three = yield* startTurn(first, 'turn-3')
      yield* until(first, 'turn-3', waitsForSlot)
      for (const kernel of [first, second]) {
        const reasons = yield* Effect.forEach(['turn-2', 'turn-3'], runId => Effect.map(kernel.invoke(runsGet, { runId }), run => run.reason))
        assert.deepStrictEqual(reasons, ['Waiting to start: next, 1 of 1 slot taken', 'Waiting to start: 1 ahead, 1 of 1 slot taken'])
      }

      // The slot frees on the server where the newer turn waits: that one asks at once, and still lets the older go first.
      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      yield* gates.reached('turn-2')
      assert.strictEqual((yield* first.invoke(runsGet, { runId: 'turn-3' })).reason, 'Waiting to start: next, 1 of 1 slot taken')
      yield* gates.release('turn-2')
      yield* Fiber.join(two)
      yield* gates.reached('turn-3')
      yield* gates.release('turn-3')
      assert.strictEqual((yield* Fiber.join(three)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a marked thread goes before an older turn that waits on another server', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'turn-2', 'turn-lead')
      const first = yield* server({ db, gates, maxRunningTurns: 1 })
      const second = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(first, 'turn-1')
      yield* gates.reached('turn-1')
      const two = yield* startTurn(first, 'turn-2')
      yield* until(first, 'turn-2', waitsForSlot)
      const lead = yield* startTurn(second, 'turn-lead', agent, turnKind, 'lead')
      yield* until(second, 'turn-lead', waitsForSlot)
      assert.strictEqual((yield* first.invoke(runsGet, { runId: 'turn-2' })).reason, 'Waiting to start: 1 ahead, 1 of 1 slot taken')

      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      yield* gates.reached('turn-lead')
      assert.isTrue(waitsForSlot(yield* first.invoke(runsGet, { runId: 'turn-2' })))
      for (const runId of ['turn-lead', 'turn-2']) yield* gates.release(runId)
      assert.deepStrictEqual([(yield* Fiber.join(lead)).state, (yield* Fiber.join(two)).state], ['completed', 'completed'])
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('a message a person sent starts at once in front of a marked thread that waits', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'mine')
      const first = yield* server({ db, gates, maxRunningTurns: 1 })
      const second = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(first, 'turn-1')
      yield* gates.reached('turn-1')
      const lead = yield* startTurn(first, 'turn-lead', agent, turnKind, 'lead')
      yield* until(first, 'turn-lead', waitsForSlot)

      const mine = yield* startTurn(second, 'mine', person)
      assert.strictEqual((yield* until(second, 'mine', waitsOrRuns)).state, 'running')
      yield* gates.reached('mine')
      for (const runId of ['turn-1', 'mine']) yield* gates.release(runId)
      for (const fiber of [one, mine, lead]) assert.strictEqual((yield* Fiber.join(fiber)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('a turn whose server is gone holds its place for ten seconds, then nobody waits behind it', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const gates = yield* makeGates('turn-1', 'turn-3')
      const current = yield* server({ db, gates, maxRunningTurns: 1 })
      const one = yield* startTurn(current, 'turn-1')
      yield* gates.reached('turn-1')
      // What a killed server leaves: a queued turn, and its mark in the line that nobody says again.
      yield* current.invoke(runsStart, { kind: turnKind, input: agent, runId: 'turn-2', deferDrive: true })
      const storage = yield* Layer.build(SqlitePlatform.node({ filename: db }))
      const sql = yield* SqlClient.SqlClient.pipe(Effect.provideContext(storage))
      const at = yield* Clock.currentTimeMillis
      yield* sql`INSERT INTO run_line ${sql.insert({ run_id: 'turn-2', goes_first: 1, created_at: at, until: at + 10_000 })}`
      const three = yield* startTurn(current, 'turn-3')
      assert.strictEqual((yield* until(current, 'turn-3', waitsForSlot)).reason, 'Waiting to start: 1 ahead, 1 of 1 slot taken')

      yield* gates.release('turn-1')
      yield* Fiber.join(one)
      yield* TestClock.adjust('9 seconds')
      assert.strictEqual(
        (yield* current.invoke(runsGet, { runId: 'turn-3' })).reason,
        'Waiting to start: 1 ahead, 0 of 1 slot taken',
        'the free slot is kept for it',
      )
      yield* TestClock.adjust('2 seconds')
      yield* gates.reached('turn-3')
      yield* gates.release('turn-3')
      assert.strictEqual((yield* Fiber.join(three)).state, 'completed')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
