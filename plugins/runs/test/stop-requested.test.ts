import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { type Duration, Effect, Fiber, Layer, Schema, Stream, Tracer } from 'effect'
import { activity, runKind, RunScope } from '../src/authoring.ts'
import { runsCancel, runsGet, runsPlugin, runsStart, runsWatch } from '../src/index.ts'
import { makeJournal } from '../src/journal.ts'
import { linesPlugin, platform, scratch, type Services } from './fixtures.ts'

const Empty = Schema.Struct({})

class Broke extends Schema.TaggedError<Broke>()('Broke', { message: Schema.String }) {}

const stoppablePlugin = () =>
  definePlugin({
    id: 'fixture-stoppable',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind: 'fixture.stoppable',
        description: 'Holds an activity on stopRequested until a cancel is recorded, then runs another.',
        input: Schema.Struct({}),
        output: Empty,
        run: () =>
          Effect.gen(function* () {
            yield* activity('hold', () => Effect.flatMap(RunScope, scope => scope.stopRequested).pipe(Effect.as({})), {
              output: Empty,
            })
            yield* activity('after', () => Effect.succeed({}), { output: Empty })

            return {}
          }),
      }),
      ...runKind({
        kind: 'fixture.breaks-when-stopped',
        description: 'Holds an activity on stopRequested until a cancel is recorded, then fails as a body whose outside work died does.',
        input: Schema.Struct({}),
        output: Empty,
        run: () =>
          activity(
            'hold',
            () => Effect.flatMap(RunScope, scope => scope.stopRequested).pipe(Effect.andThen(Effect.fail(new Broke({ message: 'its CLI died' })))),
            {
              output: Empty,
            },
          ),
      }),
    ]),
  })

const server = (db: string, pollInterval: Duration.Input = '20 millis') =>
  Effect.gen(function* () {
    const context = yield* Layer.build(SqlitePlatform.node({ filename: db }))
    const plugins: ReadonlyArray<Plugin<Services>> = [runsPlugin({ pollInterval }), stoppablePlugin(), linesPlugin()]
    const kernel = yield* makeKernel(plugins).pipe(Effect.provideContext(context))
    const journal = yield* makeJournal({ onEvent: Effect.void, onSignal: Effect.void }).pipe(Effect.provideContext(context))

    return { kernel, journal }
  })

const holdStarted = (kernel: KernelShape, runId: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Activity' && entry.event.name === 'hold' && entry.event.status === 'started'),
    Stream.runHead,
    Effect.asVoid,
  )

describe('stopRequested', () => {
  it.effect('a cancel recorded by another process cuts an activity that watches it, with no wake published', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { kernel, journal } = yield* server(db)
      const drive = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.stoppable', input: {}, runId: 'stoppable-other' }))
      yield* holdStarted(kernel, 'stoppable-other')
      assert.isTrue(
        yield* journal.recordSignal({
          runId: 'stoppable-other',
          signalId: 'cancel',
          kind: 'cancel',
          payload: { key: null, by: 'alice', as: 'person', reason: 'user stopped it' },
        }),
      )
      const final = yield* Fiber.join(drive)
      assert.strictEqual(final.state, 'cancelled')
      assert.strictEqual(final.reason, 'user stopped it')
      assert.deepStrictEqual(
        (yield* kernel.invoke(runsGet, { runId: 'stoppable-other' })).activities.map(entry => entry.name),
        ['hold'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  it.effect('runs.cancel cuts an activity that watches stopRequested at once', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { kernel } = yield* server(db)
      const drive = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.stoppable', input: {}, runId: 'stoppable-cancel' }))
      yield* holdStarted(kernel, 'stoppable-cancel')
      const cancelled = yield* kernel.invoke(runsCancel, { runId: 'stoppable-cancel', reason: 'user stopped it' }).pipe(withInvocation(human('alice')))
      assert.isTrue(cancelled.recorded)
      const final = yield* Fiber.join(drive)
      assert.strictEqual(final.state, 'cancelled')
      assert.strictEqual(final.reason, 'user stopped it')
      assert.deepStrictEqual(final.stoppedBy, { id: 'alice', as: 'person' })
      assert.deepStrictEqual(
        (yield* kernel.invoke(runsGet, { runId: 'stoppable-cancel' })).activities.map(entry => entry.name),
        ['hold'],
      )
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // A failed turn may be resumed on its own (`handoverRetry`); one a person stopped must not be.
  it.effect('a body that fails after the stop was recorded ends cancelled, not failed', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const { kernel } = yield* server(db)
      const drive = yield* Effect.forkChild(kernel.invoke(runsStart, { kind: 'fixture.breaks-when-stopped', input: {}, runId: 'stopped-then-broke' }))
      yield* holdStarted(kernel, 'stopped-then-broke')
      yield* kernel.invoke(runsCancel, { runId: 'stopped-then-broke', reason: 'user stopped it' }).pipe(withInvocation(human('alice')))
      const final = yield* Fiber.join(drive)
      assert.strictEqual(final.state, 'cancelled')
      assert.strictEqual(final.reason, 'user stopped it')
      assert.deepStrictEqual(final.stoppedBy, { id: 'alice', as: 'person' })
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )

  // 20 agents at work read `run_signals` 28,001 times in 35 s: every event of any run woke every running run's stop watch.
  it.effect('events of other runs do not make it look again, and a cancel still wakes it before the next poll', () =>
    Effect.gen(function* () {
      const { db, file } = yield* scratch
      const { kernel } = yield* server(db, '1 hour')
      let looks = 0
      const counting = Tracer.make({
        span: options => {
          const span = new Tracer.NativeSpan(options)
          const attribute = span.attribute.bind(span)
          span.attribute = (key, value) => {
            if (key === 'db.query.text' && String(value).includes('FROM run_signals')) looks++
            attribute(key, value)
          }
          return span
        },
      })
      const drive = yield* Effect.forkChild(
        kernel.invoke(runsStart, { kind: 'fixture.stoppable', input: {}, runId: 'stoppable-quiet' }).pipe(Effect.provideService(Tracer.Tracer, counting)),
      )
      yield* holdStarted(kernel, 'stoppable-quiet')
      yield* Effect.yieldNow
      // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `looks` counts on during the other run
      const before = looks
      assert.isAbove(before, 0)
      const lines = Array.from({ length: 20 }, (_, index) => `line ${index}`)
      yield* kernel.invoke(runsStart, { kind: 'fixture.lines', input: { path: file, lines }, runId: 'busy-neighbour' })
      assert.isAtMost(looks - before, 1)
      yield* kernel.invoke(runsCancel, { runId: 'stoppable-quiet', reason: 'user stopped it' }).pipe(withInvocation(human('alice')))
      assert.strictEqual((yield* Fiber.join(drive)).state, 'cancelled')
    }).pipe(Effect.scoped, Effect.provide(platform)),
  )
})
