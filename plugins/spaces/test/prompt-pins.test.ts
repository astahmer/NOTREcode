import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentContext, AgentLoopSettings, agentLoopPlugin, ThreadSettings } from '@notrecode/agent-loop'
import { instructionsPlugin } from '@notrecode/instructions'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, offlineModels, scriptedModels } from '@notrecode/models'
import { builtin, local, type Runtime } from '@notrecode/runtime'
import { threadsCreate } from '@notrecode/threads/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { assert, describe, it } from '@effect/vitest'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { makeSpacesPlugin, spacesCreate, spacesPageCreate, spacesPin } from '../src/index.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['spaces'])

const NoConfig = Schema.Struct({})

/** Provides a plugin's setup with services the runtime does not own (tools-core needs a workspace and the job table). */
const withSetupServices = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** A fresh installation home that shares and a plain directory for the tools, which no JJ workspace backs. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-spaces-pins-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })
  // Spaces is added as a plain plugin, so no requirement turns drafts on: the home shares, as a fresh one does not
  // (multiplayer M34).
  yield* fs.makeDirectory(home, { recursive: true })
  yield* fs.writeFileString(path.join(home, 'config.json'), `${JSON.stringify({ sharing: true })}\n`)

  return { home, workspace }
})

/**
 * One local runtime on `home` with the built-ins (drafts among them) plus models (scripted), tools-core, instructions,
 * the agent loop and spaces. Deliberately no `workspace` and no workspace created for any thread: this is the
 * harness for the claim that a thread with no workspace still gets its pinned pages, through its project folder.
 */
const session = <A, E>(options: { readonly home: string; readonly workspace: string }, use: Effect.Effect<A, E, Kernel | Runtime>) => {
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer))
  const extra = [
    builtin({
      id: 'models',
      description: 'Models with the scripted provider.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: [] }), offlineModels()],
    }),
    builtin({ id: 'tools', description: 'File and shell tools.', enabledByDefault: true, config: NoConfig, plugins: () => [tools] }),
    builtin({
      id: 'instructions',
      description: 'AGENTS.md discovery.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [instructionsPlugin({ globalRoots: [], home: options.home })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: AgentLoopSettings,
      threadSettings: ThreadSettings.fields,
      plugins: () => [agentLoopPlugin({ defaultModel: 'scripted/default' })],
    }),
  ]
  const runtime = local({
    project: options.workspace,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra],
    plugins: [makeSpacesPlugin()],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/**
 * VISION §5.24: a thread with no workspace is not a thread without pins. `instructionsFor` asks the workspace root and
 * resolves the instructions in the thread's scope, so a plugin that extends `instructions.resolve` (`pinned-pages`) is
 * answered even when nothing provisioned a JJ workspace for the thread: the tools-core default `installation-root` impl
 * answers with the project the thread recorded.
 */
describe('spaces: pins for a thread with no workspace', () => {
  it.live('reaches the prompt of a thread with no workspace, and only that thread', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        dirs,
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const pinned = yield* kernel.invoke(threadsCreate, { title: 'pinned' })
          const other = yield* kernel.invoke(threadsCreate, { title: 'other' })

          yield* kernel.invoke(spacesCreate, { title: 'Ops', scope: { kind: 'thread', ref: pinned.id } })
          yield* kernel.invoke(spacesPageCreate, { space: 'ops', title: 'Runbook', text: 'rollback with the blue switch\n' })
          yield* kernel.invoke(spacesPin, { thread: pinned.id, page: 'ops/runbook', mode: 'inline' })

          const context = yield* kernel.invoke(agentContext, { threadId: pinned.id })
          assert.include(context.system, 'Pages pinned into this thread', 'the pinned pages are part of the prompt')
          assert.include(context.system, 'rollback with the blue switch', 'an inline pin carries the page body')
          assert.include(
            context.instructions,
            `notrecode:spaces/${pinned.id}`,
            'the documents list names the pinned document: instructions.resolve answered in the thread',
          )

          const without = yield* kernel.invoke(agentContext, { threadId: other.id })
          assert.notInclude(without.system, 'Pages pinned into this thread', 'another thread carries none of it')
          assert.notInclude(without.instructions, `notrecode:spaces/${other.id}`, 'and no document of its own')
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
