import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Effect, Option, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type Fire, type SourceEvent, triggersCreate, triggersHistory, triggersList } from '../src/index.ts'
import { triggerSource } from '../src/source.ts'
import { as, boot, type Recorded, scratch, supervise } from './harness.ts'

/**
 * A one-shot wait has one event. A fire that was refused (a server handing over, a budget, a model the thread cannot run)
 * used to consume it: the trigger stayed enabled, its thread read as waiting, and nothing ever woke it (owner
 * 2026-12-23: five timers up to three days past due).
 */

class Refused extends Schema.TaggedError<Refused>()('Refused', { message: Schema.String }) {}

const fixtureWake = defineOperation({
  id: 'fixture.wake',
  kind: 'mutation',
  description: 'Refuses while the test says so. Runs only when the user asked.',
  input: Schema.Struct({}),
  output: Schema.Struct({ calls: Schema.Number }),
  error: Refused,
})

const fixture = (state: { readonly refusals: Ref.Ref<number>; readonly calls: Ref.Ref<number> }) =>
  definePlugin({
    id: 'fixture-lost-fire',
    version: '1.0.0',
    operations: [fixtureWake],
    setup: Effect.succeed([
      contribute(fixtureWake).impl({
        name: 'wake',
        run: () =>
          Effect.gen(function* () {
            const calls = yield* Ref.updateAndGet(state.calls, count => count + 1)
            const left = yield* Ref.getAndUpdate(state.refusals, count => Math.max(0, count - 1))
            if (left > 0) return yield* new Refused({ message: 'not now' })

            return { calls }
          }),
      }),
    ]),
  })

const decodePosition = Schema.decodeUnknownOption(Schema.Struct({ after: Schema.Int }))

/** Positions 1 and 2 fire nothing, 3 fires. `starts` records the saved position each start goes on from. */
const positions = (starts: Ref.Ref<ReadonlyArray<number>>) =>
  definePlugin({
    id: 'fixture-lost-position',
    version: '1.0.0',
    setup: Effect.succeed(
      triggerSource({
        type: 'fixture.positions',
        description: 'Goes on from its saved position; the third fires.',
        config: Schema.Struct({}),
        describe: () => ({ summary: 'positions' }),
        events: (_config, context) => {
          const after = Option.match(decodePosition(context.cursor), { onNone: () => 0, onSome: cursor => cursor.after })
          const event = (position: number): SourceEvent => ({
            key: position === 3 ? 'third' : null,
            subject: null,
            summary: '',
            data: null,
            cursor: { after: position },
            checkpoint: position !== 3,
          })

          return Stream.fromEffectDrain(Ref.update(starts, all => [...all, after])).pipe(
            Stream.concat(Stream.fromIterable([1, 2, 3].filter(position => position > after).map(event))),
            Stream.concat(Stream.never),
          )
        },
      }),
    ),
  })

const counters = (refusals: number) => Effect.all({ refusals: Ref.make(refusals), calls: Ref.make(0) })

/** The next fire, moving the clock until one happens: at most `minutes` of it. */
const nextWithin = (next: Effect.Effect<Fire>, minutes: number) =>
  Effect.raceFirst(
    Effect.asSome(next),
    Effect.as(
      Effect.forEach(Array.from({ length: minutes * 12 }), () => TestClock.adjust('5 seconds'), { discard: true }),
      Option.none<Fire>(),
    ),
  )

const timer = (kernel: KernelShape, after: string) =>
  as(
    kernel.invoke(triggersCreate, {
      name: 'wake me',
      source: { type: 'timer', config: { after } },
      action: { _tag: 'Invoke', operation: 'fixture.wake', input: {} },
    }),
  )

const enabled = (kernel: KernelShape) => Effect.map(kernel.invoke(triggersList, {}), triggers => triggers.map(trigger => trigger.enabled))

describe('a one-shot wait whose fire did not go through', () => {
  it.effect('fires again until it goes through, as one firing, and only then ends', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const state = yield* counters(2)
      const kernel = yield* boot({
        db,
        calls: yield* Ref.make<ReadonlyArray<Recorded>>([]),
        plugins: [fixture(state)],
        triggers: { reconcileInterval: '1 minute' },
      })
      const trigger = yield* timer(kernel, '30m')
      const fires = yield* supervise(kernel)

      assert.strictEqual(Option.getOrThrow(yield* nextWithin(fires.next, 40)).outcome, 'failed')
      assert.deepStrictEqual(yield* enabled(kernel), [true])
      assert.strictEqual(Option.getOrUndefined(yield* nextWithin(fires.next, 10))?.outcome, 'failed', 'the refused wake was never tried again')
      assert.strictEqual(Option.getOrUndefined(yield* nextWithin(fires.next, 10))?.outcome, 'fired')
      assert.deepStrictEqual(yield* enabled(kernel), [false])
      const history = yield* kernel.invoke(triggersHistory, { id: trigger.id })
      assert.deepStrictEqual(
        history.map(fire => fire.outcome),
        ['fired'],
        'the retries of one event are one row of history',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('fires after a restart when the process stopped before the refused fire went through', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const state = yield* counters(1)
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* boot({ db, calls, plugins: [fixture(state)], triggers: { reconcileInterval: '1 minute', restartDelay: '1 day' } })
          yield* timer(kernel, '30m')
          const fires = yield* supervise(kernel)
          assert.strictEqual(Option.getOrThrow(yield* nextWithin(fires.next, 40)).outcome, 'failed')
        }),
      )
      const kernel = yield* boot({ db, calls, plugins: [fixture(state)], triggers: { reconcileInterval: '1 minute' } })
      const fires = yield* supervise(kernel)
      assert.strictEqual(Option.getOrUndefined(yield* nextWithin(fires.next, 10))?.outcome, 'fired', 'the restarted server forgot the timer')
      assert.deepStrictEqual(yield* enabled(kernel), [false])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('keeps its place among positions that are saved late: only those before the refused event are saved', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const state = yield* counters(1)
      const starts = yield* Ref.make<ReadonlyArray<number>>([])
      const calls = yield* Ref.make<ReadonlyArray<Recorded>>([])
      const plugins = [fixture(state), positions(starts)]
      yield* Effect.scoped(
        Effect.gen(function* () {
          const kernel = yield* boot({
            db,
            calls,
            plugins,
            triggers: { reconcileInterval: '1 minute', restartDelay: '1 day', checkpointInterval: '1 minute' },
          })
          yield* as(
            kernel.invoke(triggersCreate, {
              name: 'third',
              source: { type: 'fixture.positions', config: {} },
              action: { _tag: 'Invoke', operation: 'fixture.wake', input: {} },
              once: true,
            }),
          )
          const fires = yield* supervise(kernel)
          assert.strictEqual(Option.getOrThrow(yield* nextWithin(fires.next, 1)).outcome, 'failed')
          // Past the interval: the late save of position 2 runs while the refused event still waits for its next try.
          yield* TestClock.adjust('2 minutes')
        }),
      )
      const kernel = yield* boot({ db, calls, plugins, triggers: { reconcileInterval: '1 minute' } })
      const fires = yield* supervise(kernel)
      assert.strictEqual(Option.getOrUndefined(yield* nextWithin(fires.next, 10))?.outcome, 'fired', 'the position moved past the refused event')
      assert.deepStrictEqual(yield* Ref.get(starts), [0, 2])
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.effect('waits while the server hands its address over, and fires once it serves again', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      const state = yield* counters(0)
      const serving = yield* Ref.make(false)
      const kernel = yield* boot({
        db,
        calls: yield* Ref.make<ReadonlyArray<Recorded>>([]),
        plugins: [fixture(state)],
        triggers: { reconcileInterval: '1 minute', restartDelay: '5 seconds', serving: Ref.get(serving) },
      })
      yield* timer(kernel, '30m')
      const fires = yield* supervise(kernel)
      assert.isTrue(Option.isNone(yield* nextWithin(fires.next, 40)), 'a server that handed over fired a trigger')
      assert.strictEqual(yield* Ref.get(state.calls), 0)
      yield* Ref.set(serving, true)
      assert.strictEqual(Option.getOrUndefined(yield* nextWithin(fires.next, 10))?.outcome, 'fired')
      assert.strictEqual(yield* Ref.get(state.calls), 1)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
