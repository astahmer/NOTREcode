import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { runsGet, runsList, runsWatch } from '@notrecode/runs'
import { messagesList, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin } from '@notrecode/triggers'
import { approvalsPlugin, ShellJobs, toolsCorePlugin, Workspace } from '@notrecode/tools-core'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Path, Schema, type Scope, Stream } from 'effect'
import { agentChildren, delegationReport, delegationSettled } from '../src/contracts.ts'
import { delegationPlugin } from '../src/index.ts'

/**
 * A person's pending decision outranks a child's report. A child parked on an approval still lets its coordinator finish
 * its turn, and a coordinator whose own turn is parked on a person is never woken by `delegation.report`: the results
 * message waits in its thread for the wait to resolve.
 */

const NoConfig = Schema.Struct({})

const withSetupServices = <R>(plugin: Plugin<R>, services: Layer.Layer<R>): Plugin<never> =>
  definePlugin({
    id: plugin.id,
    version: plugin.version,
    operations: plugin.operations ?? [],
    setup: Effect.flatMap(Layer.build(services), context => Effect.provide(plugin.setup, context)),
  })

const hold = defineOperation({
  id: 'fixture.hold',
  kind: 'query',
  description: 'Holds the calling tool until the test releases it.',
  input: Schema.Struct({}),
  output: Schema.Struct({ released: Schema.Boolean }),
})

const holdPlugin = (released: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'fixture-hold',
    version: '1.0.0',
    operations: [hold],
    setup: Effect.succeed([contribute(hold).impl({ name: 'hold', run: () => Effect.as(Deferred.await(released), { released: true }) })]),
  })

/** A coordinator that delegates one careful child to write a file, then ends its turn. */
const parkedChildRouter = (request: ModelRequest): ScriptedTurn => {
  if (request.system?.includes('CAREFUL') === true) return { toolCalls: [{ name: 'fs_write', params: { path: 'parked.txt', content: 'x' } }] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated; ending my turn.'] }
  return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'write parked.txt', agent: 'careful', title: 'write' }] } }] }
}

/** A coordinator that delegates a quick worker, then asks to write a file itself and parks on that approval. */
const parkedParentRouter = (request: ModelRequest): ScriptedTurn => {
  if (request.system?.includes('WORKER') === true) {
    if (request.messages.at(-1)?.role === 'tool') return { text: ['apples: 3'] }
    return { toolCalls: [{ name: 'fixture_hold', params: {} }] }
  }
  const toolResults = request.messages.filter(message => message.role === 'tool')
  if (toolResults.length === 0)
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'count apples', agent: 'worker', title: 'apples' }] } }] }
  if (toolResults.length === 1) return { toolCalls: [{ name: 'fs_write', params: { path: 'own.txt', content: 'x' } }] }
  return { text: ['Summary: done'] }
}

interface SessionOptions {
  readonly home: string
  readonly workspace: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly fixtures: ReadonlyArray<Plugin<RuntimeServices>>
}

const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const tools = withSetupServices(toolsCorePlugin(), Layer.mergeAll(NodeServices.layer, Workspace.layer(options.workspace), ShellJobs.layer))
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns })],
    }),
    builtin({
      id: 'tools',
      description: 'File and shell tools.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [tools, approvalsPlugin({ defaultMode: 'ask' })],
    }),
    builtin({
      id: 'agent-loop',
      description: 'Native agent loop.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [
        agentLoopPlugin({
          defaultModel: 'scripted/default',
          agents: [
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: delegate, then end your turn.',
              tools: ['agent.delegate', 'agent.children'],
            },
            {
              id: 'parked-coord',
              model: 'scripted/default',
              systemPrompt: 'PARKED-COORD: delegate, then write.',
              tools: ['agent.delegate', 'agent.children', 'fs.write'],
            },
            { id: 'careful', model: 'scripted/default', systemPrompt: 'CAREFUL: write the file.', tools: ['fs.write'] },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: answer briefly.', tools: ['fixture.hold'] },
          ],
        }),
      ],
    }),
  ]
  // Only what these cases call: a boot of every built-in imports the whole distribution first.
  const booted = onlyBuiltins(['threads', 'runs', 'usage'])
  const runtime = local({
    project: options.workspace,
    pluginLoad: 'off',
    builtins: distribution => [...booted.entries(distribution), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin({}), ...options.fixtures],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
}

/** The home and workspace of one test run. */
const scratch = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const root = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-parked-parent-' })
  const home = path.join(root, 'home')
  const workspace = path.join(root, 'workspace')
  yield* fs.makeDirectory(workspace, { recursive: true })

  return { home, workspace }
})

/** Completes once the run's journal records `state`. */
const untilState = (kernel: KernelShape, runId: string, state: string) =>
  kernel.stream(runsWatch, { runId }).pipe(
    Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === state),
    Stream.runHead,
    Effect.timeoutOption('10 seconds'),
  )

describe('a coordinator parked on a person', () => {
  it.live(
    'a child parked on an approval does not hold its parent’s turn: the parent finishes and the tree is quiet',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const steps = yield* session(
          { home: dirs.home, workspace: dirs.workspace, turns: Array.from({ length: 40 }, () => parkedChildRouter), fixtures: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'parked child' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Write parked.txt with a subagent.' }] })
            const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })
            assert.strictEqual(first.state, 'completed', 'the parent finishes though its child is parked on an approval')
            const children = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.lengthOf(children, 1)
            const child = children[0]
            assert.isDefined(child)
            yield* untilState(kernel, child.runId, 'waitingApproval')
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: child.runId })).state, 'waitingApproval')

            return yield* Stream.runCollect(kernel.stream(delegationSettled, { threadId: thread.id, after: first.runId }))
          }),
        )
        assert.deepStrictEqual([...steps], [{ _tag: 'Delegated', children: 1 }], 'a child parked on a person is resting, so the tree is quiet at once')
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )

  it.live(
    'delegation.report posts the results without waking a parent whose own turn is parked on an approval',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const released = yield* Deferred.make<void>()
        yield* Deferred.succeed(released, undefined)
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            turns: Array.from({ length: 40 }, () => parkedParentRouter),
            fixtures: [holdPlugin(released)],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'parked parent' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Delegate, then write own.txt.' }] })
            const parked = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'parked-coord', wait: true })
            assert.strictEqual(parked.state, 'waitingApproval')
            const children = yield* kernel.invoke(agentChildren, { threadId: thread.id })
            assert.lengthOf(children, 1)
            const child = children[0]
            assert.isDefined(child)
            yield* untilState(kernel, child.runId, 'completed')

            const report = yield* kernel.invoke(delegationReport, { parentThreadId: thread.id, runIds: [child.runId] })
            assert.isNull(report.runId, 'a parent parked on a person is not woken by the report')
            const runs = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id })
            assert.lengthOf(runs, 1, 'no turn was started beside the approval the parent owes')
            assert.strictEqual((yield* kernel.invoke(runsGet, { runId: parked.runId })).state, 'waitingApproval', 'the pending approval stays pending')
            const messages = (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 500 })).messages
            assert.isTrue(
              messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'delegation.results')),
              'the results message is posted and waits in the thread',
            )
          }),
        )
      }).pipe(Effect.provide(NodeServices.layer)),
    30_000,
  )
})
