import * as NodeServices from '@effect/platform-node/NodeServices'
import { AgentLoopSettings, agentLoopPlugin, ThreadSettings } from '@notrecode/agent-loop'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels } from '@notrecode/models'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { builtin, local, type Runtime } from '@notrecode/runtime'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'

/** A plugin whose setup needs `services`, with them built in: the runtime provides only its own. */
const withServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Exclude<Rest, A>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** A fresh installation home that shares. */
export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-comments-' })
  const home = path.join(root, 'home')
  // Comments load only on a home that shares (multiplayer M34): a fresh one is solo.
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify({ sharing: true })}\n`)

  return { home }
})

/**
 * One process lifetime on `home`: the local runtime profile a release boots (comments and the inbox are on by default),
 * with the scripted provider and the agent loop so `agent.context` can say what a model call would read. `project` boots
 * in that folder, so the file tools load and a comment can sit on one of its lines.
 */
export const session = <A, E>(options: { readonly home: string; readonly project?: string }, use: Effect.Effect<A, E, Kernel | Runtime>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: Schema.Struct({}),
      plugins: () => [modelsPlugin(), scriptedModels({ turns: [] })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      load: async config => [agentLoopPlugin({ ...config, defaultModel: 'scripted/default' })],
    }),
  ]
  if (options.project !== undefined) {
    const root = options.project
    // The file tools on that folder, as the release's `tools` entry loads them for a project.
    extra.push(
      builtin({
        id: 'tools',
        description: 'File tools on the test project.',
        enabledByDefault: true,
        config: Schema.Struct({}),
        plugins: () => [withServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(root), ShellJobs.layer))],
      }),
    )
  }
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => withConfigBuiltin([...distribution.filter(each => !extra.some(mine => mine.id === each.id)), ...extra]),
    plugins: [],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}
