import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { type Message, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Schema, type Scope, Stream } from 'effect'
import { agentChildren, agentDelegate, delegationResolve, delegationUnresolved } from '../src/contracts.ts'
import { delegationPlugin } from '../src/plugin.ts'

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/**
 * The worker fails every task but pears until its thread holds a retry; the coordinator delegates apples and plums,
 * then summarizes whatever report wakes it.
 */
const router = (request: ModelRequest): ScriptedTurn => {
  const text = textOf(request)
  if (request.system?.includes('WORKER') === true)
    return text.includes('pears') || text.includes('Retry') ? { text: ['counted: 3'] } : { fail: 'invalid-request' }
  if (text.includes('Subagent result')) return { text: ['Summary: done'] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated; ending my turn.'] }
  return {
    toolCalls: [
      {
        name: 'agent_delegate',
        params: {
          tasks: [
            { task: 'Task: count apples', agent: 'worker', title: 'apples' },
            { task: 'Task: count plums', agent: 'worker', title: 'plums' },
          ],
        },
      },
    ],
  }
}

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 60 }, () => router)

const session = <A, E>(home: string, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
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
          agents: [
            { id: 'coordinator', model: 'scripted/default', systemPrompt: 'COORDINATOR: delegate, then summarize.', tools: ['agent.delegate'] },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] },
          ],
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
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin({})],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
}

const textPart = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** The first message of the thread, already posted or still to come, whose text passes `matches`. */
const firstMessage = (threadId: string, matches: (text: string) => boolean) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.stream(messagesWatch, { thread: threadId }).pipe(
      Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
      Stream.map(textPart),
      Stream.filter(matches),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    )
  })

describe('a failed child stays open until it is retried or resolved', () => {
  it.live(
    'every later report names it, a retry that completes clears it, and delegation.resolve clears it with a note',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-unresolved-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text: 'Count the fruit.' }] })
            yield* kernel.invoke(agentRun, { threadId: parent.id, agent: 'coordinator', wait: true })
            yield* firstMessage(parent.id, text => text.startsWith('Summary:'))

            const children = yield* kernel.invoke(agentChildren, { threadId: parent.id })
            const apples = children.find(child => child.title === 'apples')
            const plums = children.find(child => child.title === 'plums')
            assert.isDefined(apples)
            assert.isDefined(plums)
            assert.isTrue(apples.reported && plums.reported, 'the failures were reported once, as before')

            const open = yield* kernel.invoke(delegationUnresolved, { threadId: parent.id })
            assert.deepStrictEqual(
              open.map(child => [child.title, child.state]).toSorted(),
              [
                ['apples', 'failed'],
                ['plums', 'failed'],
              ],
              'a reported failure is still open',
            )

            // A later child's report reminds the coordinator of both.
            yield* kernel.invoke(agentDelegate, { threadId: parent.id, tasks: [{ task: 'Task: count pears', agent: 'worker', title: 'pears' }] })
            const report = yield* firstMessage(parent.id, text => text.includes('### pears'))
            assert.include(report, 'Still open (2 failed or cancelled')
            assert.include(report, `apples — failed`)
            assert.include(report, `thread ${plums.threadId}`)

            // A retry by a new message that completes closes apples.
            yield* kernel.invoke(messagesSend, { thread: apples.threadId, parts: [{ _tag: 'Text', text: 'Retry: count apples.' }] })
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: apples.threadId, agent: 'worker', wait: true })).state, 'completed')
            assert.deepStrictEqual(
              (yield* kernel.invoke(delegationUnresolved, { threadId: parent.id })).map(child => child.title),
              ['plums'],
              'the retried child is closed',
            )

            // Resolved with a note: nothing stays open.
            const resolved = yield* kernel.invoke(delegationResolve, { childThreadId: plums.threadId, note: 'superseded by pears' })
            assert.strictEqual(resolved.childThreadId, plums.threadId)
            assert.deepStrictEqual(yield* kernel.invoke(delegationUnresolved, { threadId: parent.id }), [])

            const unknown = yield* Effect.flip(kernel.invoke(delegationResolve, { childThreadId: 'no-such-thread', note: 'x' }))
            assert.strictEqual(unknown._tag, 'DelegationRefused')
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and runs scripted turns for a coordinator and four children.
    60_000,
  )
})
