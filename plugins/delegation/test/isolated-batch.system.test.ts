import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedStep } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersPlugin } from '@notrecode/triggers'
import { workspacePlugin } from '@notrecode/workspace'
import { makeJj } from '@notrecode/workspace/jj'
import { ConfigProvider, Effect, FileSystem, Layer, Path, Ref, Schema, type Scope } from 'effect'
import { agentDelegate } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

const NoConfig = Schema.Struct({})

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 20 }, () => (_request: ModelRequest) => ({ text: ['done'] }))

const jjEnvironment = { JJ_USER: 'Notrecode Test', JJ_EMAIL: 'test@notrecode.local', JJ_CONFIG: '/dev/null' }

/** A jj project with a `main` bookmark, beside the `<root>-threads` folder its workspaces go to. */
const project = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-isolated-batch-' })
  yield* Effect.addFinalizer(() => fs.remove(`${root}-threads`, { recursive: true, force: true }).pipe(Effect.ignore))
  const jj = yield* makeJj({ environment: jjEnvironment })
  yield* jj.text(['git', 'init'], { cwd: root })
  yield* fs.writeFileString(path.join(root, 'README.md'), 'base\n')
  yield* jj.text(['describe', '-m', 'base'], { cwd: root })
  yield* jj.text(['bookmark', 'create', 'main', '-r', '@'], { cwd: root })
  yield* jj.text(['new'], { cwd: root })

  return root
})

/** Records every child thread the batch created, so a test can ask what became of it. */
const childThreads = (children: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'fixture-child-threads',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(threadsCreate).observe({
        name: 'children',
        tap: event =>
          event._tag === 'Succeeded' && event.input.title !== 'parent' ? Ref.update(children, threads => [...threads, event.output.id]) : Effect.void,
      }),
    ]),
  })

const session = <A, E>(input: { readonly home: string; readonly children: Ref.Ref<ReadonlyArray<string>> }, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          defaultAgent: 'worker',
          agents: [{ id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] }],
        }),
      ],
    }),
  ]
  // Only what these cases call: a boot of every built-in imports the whole distribution first.
  const booted = onlyBuiltins(['threads', 'runs', 'usage'])
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...booted.entries(distribution), ...extra],
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      delegationPlugin({ stagger: { enabled: false } }),
      workspacePlugin({ environment: jjEnvironment, trailerDirectory: `${input.home}/shell-trailers` }),
      childThreads(input.children),
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { ...process.env, NOTRECODE_HOME: input.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
}

const alice = human('alice', { correlationId: 'test' })

describe('a delegated batch with real isolated workspaces', () => {
  it.live(
    'two children each get their own workspace',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-isolated-batch-home-' })
        const root = yield* project
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          { home, children },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* kernel.invoke(threadsCreate, { title: 'parent', project: root })
            yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text: 'Split the fruit count.' }] })
            const delegated = yield* kernel.invoke(agentDelegate, {
              threadId: parent.id,
              workspace: 'isolated',
              tasks: [
                { task: 'Task: apples', title: 'apples' },
                { task: 'Task: pears', title: 'pears' },
              ],
            })
            assert.lengthOf(delegated.children, 2)
            const paths = yield* Effect.forEach(delegated.children, child =>
              Effect.map(kernel.invokeEncoded('workspaces.get', { thread: child.threadId }), found => JSON.stringify(found)),
            )
            assert.lengthOf(new Set(paths), 2, 'each child has its own workspace')
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )

  it.live(
    'a batch whose workspaces cannot be created leaves no live child thread',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-isolated-batch-home-' })
        const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-not-a-repo-' })
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          { home, children },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* kernel.invoke(threadsCreate, { title: 'parent', project: root })
            yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text: 'Split the fruit count.' }] })
            yield* Effect.flip(
              kernel.invoke(agentDelegate, {
                threadId: parent.id,
                workspace: 'isolated',
                tasks: [
                  { task: 'Task: apples', title: 'apples' },
                  { task: 'Task: pears', title: 'pears' },
                ],
              }),
            )
            const created = yield* Ref.get(children)
            for (const thread of created) {
              const found = yield* kernel.invoke(threadsGet, { thread })
              assert.isNotNull(found.archivedAt, `child ${thread} is archived`)
            }
          }).pipe(Effect.provideService(CurrentInvocation, alice)),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    120_000,
  )
})
