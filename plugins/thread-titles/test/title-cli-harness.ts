import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { agentExternalAccount } from '@notrecode/agent-runtime-contracts/accounts'
import { claudeCodeRuntime } from '@notrecode/agent-runtimes'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { builtin, local } from '@notrecode/runtime'
import { threadTitlesPlugin } from '@notrecode/thread-titles'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, type Scope } from 'effect'

const NoConfig = Schema.Struct({})
const alice = human('alice', { correlationId: 'test' })

const withServices = <R, Provided>(plugin: Plugin<R>, services: Layer.Layer<Provided>): Plugin<Exclude<R, Provided>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

const leasedAs = (account: string) =>
  definePlugin({
    id: 'title-test-account',
    version: '1.0.0',
    operations: [agentExternalAccount],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'title-test-account',
        strength: 'normal',
        run: () => Effect.succeed({ account, environment: {} }),
      }),
    ]),
  })

export interface TitleCliOptions {
  readonly model: string
  readonly cli: { readonly binary: string; readonly args: ReadonlyArray<string> }
}

export const withTitleCli = <A, E>(
  options: TitleCliOptions,
  use: (kernel: KernelShape) => Effect.Effect<A, E, Kernel | Scope.Scope>,
): Effect.Effect<A, E | unknown, never> =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-title-cli-' })
    const home = path.join(root, 'home')
    const workspace = path.join(root, 'workspace')
    yield* fs.makeDirectory(home, { recursive: true })
    yield* fs.makeDirectory(workspace, { recursive: true })
    const extra = [
      builtin({
        id: 'models',
        description: 'Scripted models.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [modelsPlugin(), scriptedModels({ turns: [], repeat: true, models: ['default', 'other'] })],
      }),
      builtin({
        id: 'agent-loop',
        description: 'Native agent loop.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [agentLoopPlugin({ defaultModel: 'scripted/default' })],
      }),
    ]
    const runtime = local({
      project: workspace,
      pluginLoad: 'off',
      builtins: distribution => [...distribution.filter(entry => !['thread-titles', 'agent-runtimes', 'ai-accounts'].includes(entry.id)), ...extra],
      plugins: [
        leasedAs('claude-default'),
        threadTitlesPlugin({ model: { model: options.model, account: null, effort: null } }),
        withServices(claudeCodeRuntime(options.cli), NodeServices.layer),
      ],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    const body = Effect.gen(function* () {
      const kernel = yield* Kernel

      return yield* use(kernel)
    })

    return yield* body.pipe(Effect.provideService(CurrentInvocation, alice), Effect.provide(runtime.pipe(Layer.provide(environment))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))
