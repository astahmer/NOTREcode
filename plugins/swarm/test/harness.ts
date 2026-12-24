import * as NodeServices from '@effect/platform-node/NodeServices'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { swarmPlugin } from '@notrecode/swarm'
import type { SwarmOptions } from '@notrecode/swarm/contracts'
import { ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import { readyFolder, withoutMaintenance } from '@notrecode/kernel-test/ready-folder'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Schema, type Scope, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { SqlClient } from 'effect/sql'

const NoConfig = Schema.Struct({})

/** A plugin whose setup needs services the local runtime does not provide itself. */
const withSetupServices = <Rest, A>(plugin: Plugin<Rest | A>, services: Layer.Layer<A>): Plugin<Exclude<Rest, A>> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

/** JJ has no identity on a fresh machine: the child processes get one explicitly instead of touching the user's config. */
const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local' }

export const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-swarm-start-' })

  return { root, home: path.join(root, 'home'), project: path.join(root, 'project') }
})

export interface SessionOptions {
  readonly home: string
  readonly project: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly swarm?: SwarmOptions
}

/**
 * One process lifetime on the local runtime profile: scripted models, threads, runs, usage, tools-core, the agent loop,
 * a real JJ workspace per thread (workspace), and the swarm plugin configured by the test. No model is called: the
 * scripted router answers every turn from the request alone.
 */
export const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.project), ShellJobs.layer))
  const workspaces = withSetupServices<SqlClient.SqlClient, NodeServices.NodeServices>(workspacePlugin({ environment: jjEnvironment }), NodeServices.layer)
  const entry = (id: string, plugins: () => ReadonlyArray<Plugin<RuntimeServices>>) =>
    builtin({ id, description: id, enabledByDefault: true, config: NoConfig, plugins: () => plugins() })
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [
      ...distribution.filter(each => each.id !== 'swarm' && each.id !== 'project-checks' && each.id !== 'workspace'),
      entry('models', () => [modelsPlugin(), scriptedModels({ turns: options.turns })]),
      entry('tools', () => [tools]),
      entry('workspace', () => [workspaces]),
      entry('agent-loop', () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [{ id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: attempt the task, answer briefly.', tools: [] }],
        }),
      ]),
    ],
    plugins: [swarmPlugin(options.swarm ?? {})],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/** Runs `jj` for test setup only: workspace has its own adapter, this one prepares a repository. */
const jj = (args: ReadonlyArray<string>, cwd: string) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    return yield* Effect.scoped(
      Effect.gen(function* () {
        const child = yield* spawner.spawn(ChildProcess.make('jj', [...args], { cwd, env: jjEnvironment, extendEnv: true, stdin: 'ignore' }))
        const [stdout, stderr, exitCode] = yield* Effect.all(
          [Stream.mkString(Stream.decodeText(child.stdout)), Stream.mkString(Stream.decodeText(child.stderr)), child.exitCode],
          { concurrency: 'unbounded' },
        )
        if (exitCode !== 0) return yield* Effect.die(new Error(`jj ${args.join(' ')} failed in ${cwd}: ${stderr}`))

        return stdout
      }),
    )
  })

const copyRepository = readyFolder(
  root =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      yield* jj(['git', 'init'], root)
      yield* withoutMaintenance(path.join(root, '.git', 'config'))
      yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
      yield* fs.writeFileString(path.join(root, 'one.txt'), 'one\n')
      yield* fs.writeFileString(path.join(root, 'two.txt'), 'two\n')
      yield* fs.writeFileString(path.join(root, 'three.txt'), 'three\n')
      yield* jj(['describe', '-m', 'base'], root)
      yield* jj(['bookmark', 'create', 'main', '-r', '@'], root)
      yield* jj(['new'], root)
    }),
  { onFirstUse: true },
)

/** A JJ project with a `main` bookmark and an empty working-copy change on top: every task branches from `main`. */
export const initRepo = (root: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    yield* fs.makeDirectory(root, { recursive: true })
    yield* copyRepository(root)
  })

/** The commit `main` points at: the packet's base. */
export const baseOf = (root: string) => Effect.map(jj(['log', '-r', 'main', '--no-graph', '-T', 'commit_id'], root), output => output.trim())
