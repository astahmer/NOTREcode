import * as NodeServices from '@effect/platform-node/NodeServices'
import { AgentLoopSettings, ThreadSettings, agentLoopPlugin } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { instructionsPlugin } from '@notrecode/instructions'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, type BuiltinPlugin, local, distributionBuiltins, type RuntimeServices } from '@notrecode/runtime'
import { approvalsPlugin, type ApprovalsOptions, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Context, Deferred, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { identitiesEnsure } from '../src/contracts.ts'
import { KeyIdentities, type KeyIdentity } from '../src/identity.ts'
import { makeFederationPlugin } from '../src/plugin.ts'
import { bindFederationServer } from '../src/server.ts'
import { FederationEvents, LocalInstallation } from '../src/services.ts'
import { layerFederatedInstallation } from '../src/node.ts'

/** The distribution's built-in entries, the runtime's and those its plugin packages carry. */
const builtinPlugins = await Effect.runPromise(distributionBuiltins().pipe(Effect.provide(NodeServices.layer)))

const NoConfig = Schema.Struct({})

const scriptedModel = 'scripted/default'

const withSetupServices = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

export interface AgentInstallationOptions {
  readonly name: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly approvals?: ApprovalsOptions | undefined
  /** Loads the config built-in (`config.*`, thread-scope settings). */
  readonly withConfig?: boolean
  /** Built-in ids left out of this installation, to act as a target whose plugin is missing or older. */
  readonly omitBuiltins?: ReadonlyArray<string> | undefined
  /**
   * More built-ins in this installation (members, for a guarded peer call). A test one carrying the id `members` *replaces*
   * the built-in of that id, since the profile loads one entry per id.
   */
  readonly builtins?: ReadonlyArray<BuiltinPlugin> | undefined
  readonly plugins?: ReadonlyArray<Plugin<RuntimeServices>> | undefined
  /** The model the loop's own agent names (and a person's new thread starts on); any name under the scripted provider. */
  readonly defaultModel?: string
  /** More agents beside `default`, each on the scripted model unless it names one (M54: a host's agents seen from a peer). */
  readonly agents?: ReadonlyArray<{
    readonly id: string
    readonly name?: string
    readonly glyph?: string
    readonly tone?: number
    readonly description?: string
    /** `false`: turned off on its installation (the `@` menu leaves it out; a peer may not run it, D134). */
    readonly enabled?: boolean
  }>
}

/**
 * A real installation with the native agent loop: the runtime's local profile (threads, runs, budgets, triggers…), a
 * scripted model, tools-core in its own workspace, and federation on its own loopback port, as the runtime's server
 * profile hosts it. The peer app is served with the runtime's kernel once it is ready.
 */
export const startAgentInstallation = Effect.fn('federation test agent installation')(function* (options: AgentInstallationOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: `notre-agent-${options.name}-` })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })
  const server = yield* bindFederationServer({})
  const hosted = yield* Deferred.make<{
    readonly identities: KeyIdentities['Service']
    readonly installation: KeyIdentity
    readonly events: FederationEvents['Service']
  }>()
  const federation = makeFederationPlugin()
  const federationBuiltin = definePlugin({
    id: federation.id,
    version: federation.version,
    operations: federation.operations ?? [],
    setup: Effect.gen(function* () {
      const services = yield* Layer.build(layerFederatedInstallation({ url: server.url }))
      const contributions = yield* Effect.provideContext(federation.setup, services)
      yield* Deferred.succeed(hosted, {
        identities: Context.get(services, KeyIdentities),
        installation: Context.get(services, LocalInstallation).identity,
        events: Context.get(services, FederationEvents),
      })

      return contributions
    }),
  })
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(workspace), ShellJobs.layer))
  const replaced = new Set((options.builtins ?? []).map(entry => entry.id))
  const listed = [
    ...builtinPlugins.filter(entry => !(options.omitBuiltins ?? []).includes(entry.id) && !replaced.has(entry.id)),
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns })],
    }),
    builtin({
      id: 'tools',
      description: 'File and shell tools.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => (options.approvals === undefined ? [tools] : [tools, approvalsPlugin(options.approvals)]),
    }),
    builtin({
      id: 'instructions',
      description: 'AGENTS.md discovery.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [instructionsPlugin({ globalRoots: [], home })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      threadOnlySettings: ThreadSettings.threadOnlyFields,
      // The shared agent names its model: a peer's call is no person's start, so it runs only on what the agent names.
      plugins: () => [
        agentLoopPlugin({
          defaultModel: options.defaultModel ?? scriptedModel,
          agents: [
            { id: 'default', model: options.defaultModel ?? scriptedModel },
            ...(options.agents ?? []).map(agent => ({ ...agent, model: options.defaultModel ?? scriptedModel })),
          ],
        }),
      ],
    }),
    ...(options.builtins ?? []),
  ]
  const builtins = options.withConfig === true ? withConfigBuiltin(listed) : listed
  const runtime = local({ project: workspace, pluginLoad: 'off', builtins: () => builtins, plugins: [federationBuiltin, ...(options.plugins ?? [])] })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  const context = yield* Layer.build(runtime.pipe(Layer.provide(environment)))
  const kernel = Context.get(context, Kernel)
  const services = yield* Deferred.await(hosted)
  yield* server.serve({ kernel, ...services })

  const participant = (name: string) =>
    Effect.map(kernel.invoke(identitiesEnsure, { name }), created => ({ id: created.did, kind: 'human' as const, installation: services.installation.did }))
  return {
    did: services.installation.did,
    url: server.url,
    kernel,
    workspace,
    databasePath: path.join(home, 'data', 'notrecode.sqlite'),
    participant,
  }
})
