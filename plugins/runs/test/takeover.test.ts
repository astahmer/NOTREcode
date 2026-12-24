import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Clock, Deferred, Effect, Fiber, Layer, Option, Schema } from 'effect'
import { activity, awaitApproval, runKind, RunScope } from '../src/authoring.ts'
import { runsApprove, runsCancel, runsGet, runsHandover, runsPlugin, runsRecover, runsStart } from '../src/index.ts'
import { clockAhead, platform, scratch } from './fixtures.ts'

const Empty = Schema.Struct({})

/**
 * One process on the journal. With `hangs`, its body never ends by itself, and when it is cut it reports what
 * `takenOver` said: what a CLI turn asks before it stops its CLI.
 */
const processOn = (db: string, options: { readonly hangs: boolean }) =>
  Effect.gen(function* () {
    const reached = yield* Deferred.make<void>()
    const cut = yield* Deferred.make<boolean>()
    const hold = Effect.gen(function* () {
      const scope = yield* RunScope
      yield* Deferred.succeed(reached, undefined)
      yield* Effect.never.pipe(Effect.onInterrupt(() => Effect.flatMap(scope.takenOver, taken => Deferred.succeed(cut, taken))))
    })
    const plugin = definePlugin({
      id: 'fixture-held',
      version: '1.0.0',
      setup: Effect.succeed(
        runKind({
          kind: 'fixture.held',
          description: 'Runs one activity, which holds in the process under test.',
          input: Empty,
          output: Empty,
          run: () => activity('hold', () => (options.hangs ? Effect.as(hold, {}) : Effect.succeed({})), { output: Empty }),
        }),
      ),
    })
    const services = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const kernel = yield* makeKernel([runsPlugin({ heartbeat: 50 }), plugin]).pipe(Effect.provideContext(services))

    return { kernel, reached: Deferred.await(reached), cut: Deferred.await(cut) }
  })

/**
 * One process whose body asks a live approval once `ready`, as a CLI turn does for a question, until what asked is `gone`
 * for it. `heard` is what came back to the body: what a CLI turn would tell its CLI.
 */
const askingOn = (db: string, heartbeat: number, ready: Effect.Effect<void> = Effect.void) =>
  Effect.gen(function* () {
    const heard: Array<string> = []
    const waits = yield* Deferred.make<void>()
    const gone = yield* Deferred.make<void>()
    const plugin = definePlugin({
      id: 'fixture-asks',
      version: '1.0.0',
      setup: Effect.succeed(
        runKind({
          kind: 'fixture.asks',
          description: 'Asks one live approval and answers with the decision.',
          input: Empty,
          output: Schema.Struct({ decision: Schema.String }),
          run: () =>
            Effect.andThen(
              ready,
              awaitApproval('which one?', {
                key: 'question',
                request: { tool: 'Question', input: {}, cwd: '/work/app', agent: 'claude-code' },
                live: true,
                settledElsewhere: Deferred.succeed(waits, undefined).pipe(
                  Effect.andThen(Deferred.await(gone)),
                  Effect.as({ by: 'agent-runtimes', rejected: 'the CLI that asked ended' }),
                ),
              }),
            ).pipe(
              Effect.tapError(() => Effect.sync(() => heard.push('no answer'))),
              Effect.map(decision => ({ decision: decision._tag })),
              Effect.tap(({ decision }) => Effect.sync(() => heard.push(decision))),
            ),
        }),
      ),
    })
    const services = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const kernel = yield* makeKernel([runsPlugin({ heartbeat }), plugin]).pipe(Effect.provideContext(services))

    return { kernel, heard, waits: Deferred.await(waits), leave: Deferred.succeed(gone, undefined) }
  })

/**
 * Incident 2026-12-23: a loaded server missed its lease, the other server on the same home took its turns, and the first
 * one went on driving them. Each kept its connection to the turn's CLI session, so the session never counted as idle.
 */
describe('a drive whose run another process took', () => {
  it.live('ends at its next heartbeat and tells its body that the run goes on elsewhere', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const first = yield* processOn(db, { hangs: true })
      const driving = yield* Effect.forkChild(first.kernel.invoke(runsStart, { kind: 'fixture.held', input: {}, runId: 'taken' }))
      yield* first.reached

      const second = yield* processOn(db, { hangs: false })
      const recovered = yield* second.kernel.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, yield* clockAhead(60_000)))
      assert.deepStrictEqual(
        recovered.resumed.map(run => [run.runId, run.state]),
        [['taken', 'completed']],
      )

      const ended = yield* Fiber.join(driving).pipe(Effect.timeoutOption('5 seconds'))
      assert.isTrue(Option.isSome(ended), 'the superseded drive went on after another process took its run')
      assert.isTrue(yield* first.cut)
      assert.strictEqual((yield* first.kernel.invoke(runsGet, { runId: 'taken' })).state, 'completed', 'the old drive left the settled run alone')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('ends when another process force-stops the run, and nobody continues it', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const first = yield* processOn(db, { hangs: true })
      const driving = yield* Effect.forkChild(first.kernel.invoke(runsStart, { kind: 'fixture.held', input: {}, runId: 'stopped' }))
      yield* first.reached

      const second = yield* processOn(db, { hangs: false })
      const forced = yield* second.kernel.invoke(runsCancel, { runId: 'stopped', force: true }).pipe(withInvocation(human('alice')))
      assert.strictEqual(forced.run.state, 'cancelled')

      const ended = yield* Fiber.join(driving).pipe(Effect.timeoutOption('5 seconds'))
      assert.isTrue(Option.isSome(ended), 'the superseded drive went on after another process stopped its run')
      assert.isFalse(yield* first.cut, 'a stopped run is not taken over: its body stops what it started')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('leaves the question it asked to the drive that goes on with it', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      // Its heartbeat comes too late to tell it that its claim is gone, as for a server that was stalled.
      const first = yield* askingOn(db, 60_000)
      const driving = yield* Effect.forkChild(first.kernel.invoke(runsStart, { kind: 'fixture.asks', input: {}, runId: 'asked' }))
      yield* first.waits

      const second = yield* askingOn(db, 50)
      const ahead = yield* clockAhead(60_000)
      const recovering = yield* Effect.forkChild(second.kernel.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, ahead)))
      yield* second.waits
      yield* first.leave
      const read = second.kernel.invoke(runsGet, { runId: 'asked' })
      yield* Effect.forEach(Array.from({ length: 50 }), () => read, { discard: true })
      yield* second.kernel.invoke(runsApprove, { runId: 'asked' }).pipe(withInvocation(human('alice')))
      yield* Fiber.join(recovering)
      assert.deepStrictEqual((yield* read).output, { decision: 'Approved' }, 'the first drive answered for the second')
      assert.isTrue(Option.isSome(yield* Fiber.join(driving).pipe(Effect.timeoutOption('5 seconds'))), 'the first drive went on waiting')
      assert.deepStrictEqual([first.heard, second.heard], [[], ['Approved']], 'one drive hands the answer on')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 2026-12-25: it told its CLI "no answer" while the next server still held the question open for the person.
  it.live('hears nothing when it asks only after the other drive took the run, and ends', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const reached = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const first = yield* askingOn(db, 60_000, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(go)))
      const driving = yield* Effect.forkChild(first.kernel.invoke(runsStart, { kind: 'fixture.asks', input: {}, runId: 'late' }))
      yield* Deferred.await(reached)

      const second = yield* askingOn(db, 50)
      const ahead = yield* clockAhead(60_000)
      const recovering = yield* Effect.forkChild(second.kernel.invoke(runsRecover, {}).pipe(Effect.provideService(Clock.Clock, ahead)))
      yield* second.waits
      yield* Deferred.succeed(go, undefined)
      assert.isTrue(Option.isSome(yield* Fiber.join(driving).pipe(Effect.timeoutOption('5 seconds'))), 'the first drive went on after it lost the run')
      assert.deepStrictEqual(first.heard, [], 'the first drive told its body something it could pass on')

      yield* second.kernel.invoke(runsApprove, { runId: 'late' }).pipe(withInvocation(human('alice')))
      yield* Fiber.join(recovering)
      assert.deepStrictEqual((yield* second.kernel.invoke(runsGet, { runId: 'late' })).output, { decision: 'Approved' })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.live('hears nothing when it asks after its server began to hand its runs over', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const reached = yield* Deferred.make<void>()
      const go = yield* Deferred.make<void>()
      const server = yield* askingOn(db, 50, Effect.andThen(Deferred.succeed(reached, undefined), Deferred.await(go)))
      yield* Effect.forkChild(server.kernel.invoke(runsStart, { kind: 'fixture.asks', input: {}, runId: 'handed' }))
      yield* Deferred.await(reached)
      assert.deepStrictEqual(yield* server.kernel.invoke(runsHandover, {}), { runIds: ['handed'], staying: [] })
      yield* Deferred.succeed(go, undefined)
      const read = server.kernel.invoke(runsGet, { runId: 'handed' })
      yield* Effect.forEach(Array.from({ length: 50 }), () => read, { discard: true })
      assert.deepStrictEqual(server.heard, [], 'the body heard something it could pass on')
      assert.strictEqual((yield* read).state, 'running', 'the next server goes on with it')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
