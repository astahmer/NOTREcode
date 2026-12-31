import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { delegationPlugin } from '@notrecode/delegation'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { notifyPublish } from '@notrecode/runtime-contracts/notifications'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, local } from '@notrecode/runtime'
import { triggersPlugin } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Ref, Schema, type Scope } from 'effect'
import { budgetsPlugin, type BudgetsOptions } from '../src/index.ts'

/** Handed to the runtime below, with settings of their own. */
const ownPlugins = new Set(['budgets', 'delegation', 'triggers'])

const NoConfig = Schema.Struct({})

/** One micro-dollar per token in and out, so a spend reads as a token count. */
const fakePrice = { inputPerMillion: 1_000_000, outputPerMillion: 1_000_000 }

export const alice = human('alice', { correlationId: 'test' })

/** A receiver an installation could install instead of the center: it records each neutral event and accepts it. */
const captureReceiver = (seen: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'budgets-capture',
    version: '1.0.0',
    operations: [notifyPublish],
    setup: Effect.succeed([
      contribute(notifyPublish).impl({
        name: 'capture',
        run: event =>
          Effect.gen(function* () {
            yield* Ref.update(seen, events => [
              ...events,
              `${event.producer}/${event.kind}:${event.audience._tag}:${event.audience._tag === 'Participant' ? event.audience.participant : ''}`,
            ])

            return { _tag: 'Accepted' } as const
          }),
      }),
    ]),
  })

export interface SessionOptions {
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly budgets: BudgetsOptions
  readonly agents?: ReadonlyArray<{ readonly id: string; readonly systemPrompt: string; readonly tools: ReadonlyArray<string> }>
  /**
   * Where the neutral events budgets publishes are recorded, when given: the inbox built-in is left out of this session
   * and a capture receiver accepts `notify.publish` instead, so the writer is proven without a center.
   */
  readonly capture?: Ref.Ref<ReadonlyArray<string>>
}

/** The local runtime (SQLite, threads, runs, inbox, usage) with scripted models at a fake price, the agent loop, triggers, delegation and budgets. */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-budgets-' })
    const extra = [
      builtin({
        id: 'models',
        description: 'Scripted models at a fake price.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [modelsPlugin(), scriptedModels({ price: fakePrice, turns: options.turns })],
      }),
      builtin({
        id: 'agent-loop',
        description: 'Native agent loop.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [
          agentLoopPlugin({
            defaultModel: 'scripted/default',
            agents: (options.agents ?? [{ id: 'worker', systemPrompt: 'WORKER', tools: [] }]).map(agent => ({ model: 'scripted/default', ...agent })),
          }),
        ],
      }),
    ]
    const capture = options.capture
    // A case that captures the notices is an installation without the inbox: the capture is their only receiver.
    const leftOut = capture === undefined ? ownPlugins : ownPlugins.union(new Set(['inbox']))
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => [...distribution.filter(entry => !leftOut.has(entry.id)), ...extra],
      plugins: [
        triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
        delegationPlugin(),
        budgetsPlugin(options.budgets),
        ...(capture === undefined ? [] : [captureReceiver(capture)]),
      ],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
