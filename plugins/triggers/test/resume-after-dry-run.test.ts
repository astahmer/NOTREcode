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
  id: 'fixture.resume-step',
  kind: 'mutation',
  description: 'Records that it ran, and how many times it ran. Runs only when the user asked.',
  input: Schema.Struct({ name: Schema.String }),
  output: Schema.Struct({ name: Schema.String, calls: Schema.Number }),
})

const fixtureFlaky = defineOperation({
  id: 'fixture.resume-flaky',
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
  id: 'fixture-resume-after-dry-run',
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
    { _tag: 'Invoke', operation: 'fixture.resume-step', input: { name: 'first' } },
    { _tag: 'Invoke', operation: 'fixture.resume-flaky', input: { key: 'second' } },
  ],
})

describe('a settle before the claim is a fire of its own', () => {
  it.live('a dry run between a failed firing and its retry leaves the failure to resume', () =>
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

      // The user tries the same event out before fixing the step: a dry run of the same key, as `triggers.runNow` does.
      const dry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-1', summary: 'a redelivered webhook', dryRun: true })
      assert.strictEqual(dry.outcome, 'dryRun')
      assert.notStrictEqual(dry.id, first.id, 'the dry run is a fire of its own, not the failed firing rewritten')
      const afterDry = yield* kernel.invoke(triggersHistory, { id: trigger.id, limit: 10 })
      assert.strictEqual(
        afterDry.find(fire => fire.id === first.id)?.outcome,
        'failed',
        'the failed firing is still a failure, so the next delivery resumes it instead of starting over',
      )

      // The step is fixed; the delivery arrives again.
      const retry = yield* kernel.invoke(triggersRunNow, { id: trigger.id, key: 'delivery-1', summary: 'a redelivered webhook' })
      assert.strictEqual(retry.outcome, 'fired')
      assert.strictEqual(retry.id, first.id, 'the retry continues the failed firing')
      assert.deepStrictEqual(yield* Ref.get(ran), ['first', 'flaky', 'flaky'], 'step 1 ran once in total, step 2 twice')
      assert.match(retry.reason, /step 1 skipped \(done in attempt 1\)/)
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
