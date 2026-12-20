import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { guardsCreate } from '@notrecode/guards/contracts'
import { guardsPlugin } from '@notrecode/guards'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { Effect, Fiber, Layer, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { triggersCheck, triggersPlugin, triggersSource } from '../src/index.ts'

const database = temporaryDatabase('notrecode.sqlite')

/** What the watched world says on each read: a flag, or a read that fails (the guard's `unknown`). */
type Reading = boolean | 'fails'

const fixtureFlag = defineOperation({
  id: 'fixture.flag',
  kind: 'query',
  description: 'Fixture: the next scripted reading, the last one repeating.',
  input: Schema.Struct({}),
  output: Schema.Struct({ ok: Schema.Boolean }),
  error: Schema.String,
})

const flagFixture = (readings: Ref.Ref<ReadonlyArray<Reading>>) =>
  definePlugin({
    id: 'fixture-flag',
    version: '1.0.0',
    operations: [fixtureFlag],
    setup: Effect.succeed([
      contribute(fixtureFlag).impl({
        name: 'fixture',
        run: () =>
          Effect.flatMap(
            Ref.modify(readings, ([head, ...rest]) => [head ?? false, rest.length === 0 && head !== undefined ? [head] : rest]),
            reading => (reading === 'fails' ? Effect.fail('the flag service is down') : Effect.succeed({ ok: reading })),
          ),
      }),
    ]),
  })

const boot = (script: ReadonlyArray<Reading>) =>
  Effect.gen(function* () {
    const readings = yield* Ref.make(script)
    const kernel = yield* makeKernel([triggersPlugin({ reconcileInterval: '1 day', restartDelay: '1 day' }), guardsPlugin(), flagFixture(readings)])
    const guard = yield* kernel.invoke(guardsCreate, {
      objective: 'the flag is up',
      reads: [{ as: 'flag', op: 'fixture.flag' }],
      clauses: [{ path: 'flag.ok', equals: true }],
    })

    return { kernel, guardId: guard.id }
  })

/** The first `count` events of a guard source, the clock moved one interval per read so no real time passes. */
const firstEvents = (input: { readonly kernel: KernelShape; readonly config: typeof Schema.Json.Type; readonly count: number; readonly reads: number }) =>
  Effect.gen(function* () {
    const fiber = yield* input.kernel
      .stream(triggersSource, { triggerId: 'probe', type: 'guard', config: input.config, cursor: null, createdAt: 0 })
      .pipe(Stream.take(input.count), Stream.runCollect, Effect.forkChild)
    yield* Effect.forEach(Array.from({ length: input.reads }), () => TestClock.adjust('1 minute'), { discard: true })

    return [...(yield* Fiber.join(fiber))]
  })

describe('the guard source', () => {
  it.effect('fires on a flip that two reads agree on, with the baseline only moving the cursor', () =>
    Effect.gen(function* () {
      const { kernel, guardId } = yield* boot([false, false, true, true, true])
      const events = yield* firstEvents({ kernel, config: { guardId }, count: 2, reads: 6 })
      assert.deepStrictEqual(
        events.map(event => [event.checkpoint ?? false, event.cursor]),
        [
          [true, { status: 'unmet' }],
          [false, { status: 'met' }],
        ],
      )
      assert.strictEqual(events[1]?.key, `guard:${guardId}:r1:180000`, 'the fourth read, a minute apart, is the second to agree')
      assert.deepInclude(events[1]?.data, { guardId, status: 'met', from: 'unmet' })
      assert.match(events[1]?.summary ?? '', /flipped unmet → met$/)
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('one stray read and an unknown never fire', () =>
    Effect.gen(function* () {
      const { kernel, guardId } = yield* boot([false, false, true, false, 'fails', true, false, false, true, 'fails', true, true])
      const events = yield* firstEvents({ kernel, config: { guardId, to: 'met' }, count: 2, reads: 14 })
      assert.deepStrictEqual(
        events.map(event => [event.checkpoint ?? false, event.cursor]),
        [
          [true, { status: 'unmet' }],
          [false, { status: 'met' }],
        ],
        'the stray true at read 3, the one at 6 and the one at 9 are broken by a disagreeing or unknown read',
      )
      assert.strictEqual(events[1]?.key, `guard:${guardId}:r1:660000`, 'only the twelfth read settles met')
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )

  it.effect('is checked by triggers.check', () =>
    Effect.gen(function* () {
      const { kernel, guardId } = yield* boot([true])
      assert.strictEqual((yield* kernel.invoke(triggersCheck, { type: 'guard', config: { guardId, to: 'met' } })).summary, `guard ${guardId} becomes met`)
      for (const config of [{ guardId, every: '10ms' }, { guardId, stable: 1 }, {}]) {
        const refused = yield* Effect.result(kernel.invoke(triggersCheck, { type: 'guard', config }))
        assert.strictEqual(refused._tag, 'Failure', `${JSON.stringify(config)} is refused`)
      }
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, database))),
  )
})
