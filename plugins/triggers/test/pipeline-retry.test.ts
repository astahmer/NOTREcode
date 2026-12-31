import type { StepsAction } from '@notrecode/runtime-contracts/trigger-spec'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { mcpPlugin } from '@notrecode/mcp/plugin'
import { runsPlugin } from '@notrecode/runs'
import { layerEnvSecrets } from '@notrecode/runtime-contracts/secrets'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { threadsPlugin } from '@notrecode/threads'
import { ConfigProvider, Effect, Layer, Ref, Schema } from 'effect'
import { triggersCreate, triggersRunNow, triggersHistory, triggersPlugin } from '../src/index.ts'
import { as, scratch } from './harness.ts'

class FlakyStepFailed extends Schema.TaggedError<FlakyStepFailed>()('FlakyStepFailed', { message: Schema.String }) {}

const fixtureStep = defineOperation({
  id: 'fixture.step',
  kind: 'mutation',
  description: 'Records that it ran, and how many times it ran. Runs only when the user asked.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ name: Schema.String, calls: Schema.Number }),
})

const fixtureFlaky = defineOperation({
  id: 'fixture.flaky',
  kind: 'mutation',
  description: 'Fails on its first call and succeeds afterwards. Runs only when the user asked.',
  input: Schema.Struct({ key: Schema.String }),
  output: Schema.Struct({ key: Schema.String, attempt: Schema.Number }),
  error: FlakyStepFailed,
})

/** Every step that ran, in order, and how many times the flaky one was called. */
const ran = Effect.runSync(Ref.make<ReadonlyArray<string>>([]))
const attempts = Effect.runSync(Ref.make(0))

const fixturePlugin = definePlugin({
  id: 'fixture-pipeline-retry',
  version: '1.0.0',
  operations: [fixtureStep, fixtureFlaky],
  setup: Effect.succeed([
    contribute(fixtureStep).impl({
      name: 'step',
      run: input =>
        Effect.map(
          Ref.updateAndGet(ran, previous => [...previous, input.name]),
          names => ({
            name: input.name,
            calls: names.filter(name => name === input.name).length,
          }),
        ),
    }),
    contribute(fixtureFlaky).impl({
      name: 'flaky',
      run: input =>
        Effect.gen(function* () {
          const attempt = yield* Ref.updateAndGet(attempts, previous => previous + 1)
          yield* Ref.update(ran, previous => [...previous, 'flaky'])
          if (attempt === 1) return yield* new FlakyStepFailed({ message: 'the flaky step failed once' })

          return { key: input.key, attempt }
        }),
    }),
  ]),
})

/** One process lifetime on `db`, with the counting fixtures above in place of the harness ones. */
const boot = (db: string) =>
  Effect.flatMap(
    Layer.build(
      Layer.mergeAll(
        SqlitePlatform.node({ filename: db }),
        NodeServices.layer,
        layerEnvSecrets().pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })))),
      ),
    ),
    services =>
      makeKernelWithBus([
        threadsPlugin,
        runsPlugin(),
        mcpPlugin({}),
        triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
        fixturePlugin,
      ]).pipe(Effect.provideContext(services)),
  )

/** Step 1 always succeeds; step 2 fails its first call and succeeds afterwards. */
const twoSteps = (): StepsAction => ({
  _tag: 'Steps',
  steps: [
    { _tag: 'Invoke', operation: 'fixture.step', input: { name: 'first' } },
    { _tag: 'Invoke', operation: 'fixture.flaky', input: { key: 'second' } },
  ],
})

describe('steps: a retry resumes the firing instead of replaying it', () => {
  it.live('a retried firing skips the step that already succeeded and resumes at the failed one', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Ref.set(ran, [])
      yield* Ref.set(attempts, 0)
      const kernel = yield* boot(db)
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'flaky second step',
          source: { type: 'timer', config: { every: '1h' } },
          action: twoSteps(),
        }),
      )

      const first = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-1', summary: 'a redelivered webhook' })
      assert.strictEqual(first.outcome, 'failed')
      assert.deepStrictEqual(yield* Ref.get(ran), ['first', 'flaky'], 'the first attempt ran both steps in order')

      const retry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-1', summary: 'a redelivered webhook' })
      assert.strictEqual(retry.outcome, 'fired')
      assert.deepStrictEqual(yield* Ref.get(ran), ['first', 'flaky', 'flaky'], 'the retry ran step 1 once and step 2 twice')
      assert.match(retry.reason, /step 1 skipped \(done in attempt 1\)/)
      assert.deepStrictEqual(retry.result, {
        steps: [
          { name: 'first', calls: 1 },
          { key: 'second', attempt: 2 },
        ],
        skipped: [{ step: 1, attempt: 1 }],
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('triggers.history says which step the retry skipped, and in which attempt it ran', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Ref.set(ran, [])
      yield* Ref.set(attempts, 0)
      const kernel = yield* boot(db)
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'flaky second step',
          source: { type: 'timer', config: { every: '1h' } },
          action: twoSteps(),
        }),
      )
      yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-2' })
      const retry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-2' })
      const history = yield* kernel.invoke(triggersHistory, { id: trigger.id, limit: 10 })
      const recorded = history.find(fire => fire.id === retry.id)
      assert.isDefined(recorded)
      assert.match(recorded.reason, /step 1 skipped \(done in attempt 1\)/)
      assert.deepStrictEqual(
        history.map(fire => fire.outcome),
        ['fired'],
        'one firing, one history row',
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  it.live('two firings with different keys do not share steps', () =>
    Effect.gen(function* () {
      const { db } = yield* scratch
      yield* Ref.set(ran, [])
      yield* Ref.set(attempts, 0)
      const kernel = yield* boot(db)
      const trigger = yield* as(
        kernel.invoke(triggersCreate, {
          name: 'flaky second step',
          source: { type: 'timer', config: { every: '1h' } },
          action: twoSteps(),
        }),
      )
      yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-3' })
      const other = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-4' })
      assert.strictEqual(other.outcome, 'fired')
      assert.deepStrictEqual(yield* Ref.get(ran), ['first', 'flaky', 'first', 'flaky'], 'a different firing runs every step')
      assert.deepStrictEqual(other.result, {
        steps: [
          { name: 'first', calls: 2 },
          { key: 'second', attempt: 2 },
        ],
      })
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
