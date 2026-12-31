import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { backlogPlugin } from '@notrecode/backlog'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, type Scope } from 'effect'
import type { SqlClient } from 'effect/sql'
import { taskCollabPlugin } from '../src/index.ts'

/** Handed to the runtime below with settings of its own. */
const ownPlugins = new Set(['task-collab'])

const NoConfig = Schema.Struct({})

const withSetupServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Exclude<Rest, A>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

const lastUser = (request: ModelRequest) => {
  const message = request.messages.findLast(entry => entry.role === 'user')
  return message?.role === 'user' && typeof message.content === 'string' ? message.content : ''
}

/** The reviewer passes the work only once a contribution says tests were added. */
const reviewer = (request: ModelRequest): ScriptedTurn =>
  lastUser(request).includes('tests added') ? { text: ['All parts are there. VERDICT: PASS'] } : { text: ['The tests are missing. VERDICT: FAIL'] }

export const session = <A, E>(
  use: (dirs: { readonly workspace: string }) => Effect.Effect<A, E, Kernel | Scope.Scope | FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>,
  extraPlugins: ReadonlyArray<Plugin<RuntimeServices>> = [],
  /** What the installation's configuration says of a built-in plugin, such as one switched off. */
  configured: Readonly<Record<string, Schema.Json>> = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-task-collab-' })
    const workspace = path.join(root, 'workspace')
    const home = path.join(root, 'home')
    yield* fs.makeDirectory(workspace, { recursive: true })
    yield* fs.makeDirectory(home, { recursive: true })
    // The answers here are the plugin's own refusals, not the ask that comes before a call of an agent.
    yield* fs.writeFileString(path.join(home, 'config.json'), JSON.stringify({ approvals: { mode: 'full-access' }, plugins: { builtin: configured } }))
    const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(workspace), ShellJobs.layer))
    const entry = (id: string, plugins: () => ReadonlyArray<Plugin<RuntimeServices>>) =>
      builtin({ id, description: id, enabledByDefault: true, config: NoConfig, plugins: () => plugins() })
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => [
        ...distribution.filter(entry => !ownPlugins.has(entry.id)),
        entry('models', () => [modelsPlugin(), scriptedModels({ turns: [reviewer], repeat: true })]),
        entry('tools', () => [tools]),
        entry('agent-loop', () => [
          agentLoopPlugin({
            defaultModel: 'scripted/default',
            agents: [{ id: 'reviewer', model: 'scripted/default', systemPrompt: 'REVIEWER: answer with a verdict.', tools: [] }],
          }),
        ]),
        entry('backlog', () => [backlogPlugin({})]),
      ],
      plugins: [taskCollabPlugin(), ...extraPlugins],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use({ workspace }).pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provideService(CurrentInvocation, alice))

const alice = human('alice', { correlationId: 'test' })
export const agent = (id: string): Participant => ({ id: `agent:${id}`, kind: 'agent' })
export const as = (participant: Participant) => withInvocation({ participant, scope: {}, correlationId: `test-${participant.id}` })
