import { beforeAll } from '@effect/vitest'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { AgentLoopSettings, agentLoopPlugin, ThreadSettings } from '@notrecode/agent-loop'
import { type AgentsOptions, agentsBuiltin } from '@notrecode/agents/builtin'
import { agentsPlugin } from '@notrecode/agents'
import { type AiAccountsOptions, aiAccountsPlugin } from '@notrecode/ai-accounts'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { HttpClient } from 'effect/http'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, local, type Runtime, type RuntimeServices, distributionBuiltins } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

/**
 * ai-accounts as the CLI entry sets it up (its capability built-in): the platform services, and an HTTP client nothing
 * answers so a test never leaves the machine.
 */
const offline = <R>(plugin: Plugin<R | NodeServices.NodeServices | HttpClient.HttpClient>): Plugin<R> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.provide(
      plugin.setup,
      Layer.merge(
        NodeServices.layer,
        Layer.succeed(
          HttpClient.HttpClient,
          HttpClient.make(request => Effect.die(`offline test: ${request.url}`)),
        ),
      ),
    ),
  })

/** A fresh installation home. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agents-' })

  return { home: path.join(root, 'home') }
})

/**
 * One process lifetime on `home`: the local runtime profile with the config built-in, the scripted provider and the
 * agent loop built from its own configuration, as a release boots it, so an agent the directory saves reaches the loop.
 */
export const session = <A, E>(
  options: {
    readonly home: string
    readonly turns: ReadonlyArray<ScriptedStep>
    readonly agents?: AgentsOptions
    readonly accounts?: AiAccountsOptions
    /** Plugins beside the profile's, such as a CLI harness fixture with its own model catalog. */
    readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>>
  },
  use: Effect.Effect<A, E, Kernel | Runtime>,
) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns, models: ['default', 'fast'] })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      load: async config => [agentLoopPlugin({ ...config, defaultModel: config.defaultModel ?? 'scripted/default' })],
    }),
  ]
  const accounts = options.accounts
  // The CLI entry ships ai-accounts among its capability built-ins; a test that reads catalogs adds it here.
  const accountsEntry =
    accounts === undefined
      ? []
      : [
          builtin({
            id: 'ai-accounts',
            description: 'AI accounts.',
            enabledByDefault: true,
            config: Schema.Struct({}),
            plugins: () => [offline(aiAccountsPlugin(accounts))],
          }),
        ]
  const agents = options.agents
  const entries =
    agents === undefined
      ? builtinPlugins
      : builtinPlugins.map(entry => (entry.id === 'agents' ? builtin({ ...agentsBuiltin, load: async () => [agentsPlugin(agents)] }) : entry))
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: () => withConfigBuiltin([...entries, ...extra, ...accountsEntry]),
    plugins: options.plugins ?? [],
  })
  const environment = Layer.mergeAll(
    NodeServices.layer,
    ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home, HOME: options.home } })),
  )
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/**
 * Loads the plugins once before the file's cases. The first boot of a process compiles every built-in plugin, which took
 * more than a case's 20 s on a loaded host before its first step (2026-12-24).
 */
export const firstBootInSetup = () =>
  beforeAll(
    () =>
      Effect.runPromise(
        Effect.flatMap(scratch, dirs => session({ home: dirs.home, turns: [] }, Effect.void)).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
      ),
    60_000,
  )
