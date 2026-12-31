import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { type PlanDefinition, plansStart } from '@notrecode/plans'
import { builtin, local } from '@notrecode/runtime'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ConfigProvider, Effect, FileSystem, Layer, Schema } from 'effect'
import { BrowserUse } from '../src/contracts.ts'
import { browserUsePlugin } from '../src/plugin.ts'
import { owner } from './harness.ts'

/**
 * A step of a plan runs under the name of the person who started the plan, so asking for a human caller is not enough:
 * an agent drafts a plan with “lift the stop” in it, the owner starts it for its other steps. A real plan on a real
 * runtime, because only the real engine shows under which name and marks a step calls.
 */
describe('a plan the owner started', () => {
  it.effect(
    'cannot lift their stop from one of its steps',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notre-browser-use-plan-' })
        // A plan starts only on a thread that has a model; this step runs no turn, so none is ever called.
        const modelRoute = { model: 'scripted/default', account: null, effort: null }
        yield* fs.writeFileString(`${home}/config.json`, JSON.stringify({ plugins: { builtin: { 'agent-loop': { config: { modelRoute } } } } }))
        const runtime = local({
          project: null,
          pluginLoad: 'off',
          builtins: distribution => [
            ...distribution,
            builtin({ id: 'browser-use', description: 'Under test.', enabledByDefault: true, config: Schema.Struct({}), plugins: () => [browserUsePlugin()] }),
          ],
        }).pipe(Layer.provide(Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))))

        yield* Effect.gen(function* () {
          const kernel = yield* Kernel
          const { id: threadId } = yield* kernel.invoke(threadsCreate, { title: 'Order the parts' })
          const session = Effect.map(kernel.invoke(BrowserUse.session, { threadId }), answer => answer.session._tag)
          yield* kernel.invoke(BrowserUse.stop, { threadId })
          assert.strictEqual(yield* session, 'Ended')

          const plan: PlanDefinition = {
            title: 'Order the parts',
            steps: [
              {
                key: 'lift',
                title: 'Go on in the browser',
                run: [{ _tag: 'Invoke', operation: BrowserUse.goOn.id, input: { threadId } }],
                loop: { maxRounds: 1 },
                condition: { _tag: 'Event', name: 'never' },
              },
            ],
          }
          yield* kernel.invoke(plansStart, { threadId, plan })
          assert.strictEqual(yield* session, 'Ended', 'the step ran as the owner and lifted nothing')

          yield* kernel.invoke(BrowserUse.goOn, { threadId })
          assert.strictEqual(yield* session, 'None', 'the owner on the page does')
        }).pipe(withInvocation(owner), Effect.scoped, Effect.provide(runtime))
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // It boots a whole runtime with its database.
    20_000,
  )
})
