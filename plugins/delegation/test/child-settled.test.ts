import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Ref, Schema, type Scope, Stream } from 'effect'
import { agentChildren } from '../src/contracts.ts'
import { delegationPlugin, type DelegationOptions } from '../src/plugin.ts'

/** Handed to the runtime below, with settings of their own. */
const ownPlugins = new Set(['delegation', 'triggers'])

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/**
 * One stateless script for every agent: the worker answers its task, the coordinator delegates it, ends its turn, and
 * answers again once the results message arrives. Children run concurrently, so a reply depends only on its request.
 */
const router = (request: ModelRequest): ScriptedTurn => {
  if (request.system?.includes('WORKER') === true) return { text: ['apples: 3'] }
  if (textOf(request).includes('Subagent result')) return { text: ['Summary: done'] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated one child; ending my turn.'] }
  return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'apples' }] } }] }
}

const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 40 }, () => router)

interface SessionOptions {
  readonly home: string
  /** Loaded after the triggers: the delegation plugin under test, then the fixtures. */
  readonly plugins: ReadonlyArray<Plugin<RuntimeServices>>
}

const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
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
            {
              id: 'coordinator',
              model: 'scripted/default',
              systemPrompt: 'COORDINATOR: delegate, then summarize.',
              tools: ['agent.delegate', 'agent.children'],
            },
            { id: 'worker', model: 'scripted/default', systemPrompt: 'WORKER: do the task and answer briefly.', tools: [] },
          ],
        }),
      ],
    }),
  ]
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => !ownPlugins.has(entry.id)), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), ...options.plugins],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

/** Records each `models.invoke` request, in the order the provider receives it. */
const requestsPlugin = (requests: Ref.Ref<ReadonlyArray<ModelRequest>>) =>
  definePlugin({
    id: 'fixture-requests',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(modelsInvoke).observe({
        name: 'record',
        tap: event => (event._tag === 'Started' ? Ref.update(requests, kept => [...kept, event.input]) : Effect.void),
      }),
    ]),
  })

/** The runtime context the agent loop injects: its own user messages, never the system prompt. */
const reminders = (request: ModelRequest) =>
  request.messages.flatMap(message => (message.role === 'user' && message.content.startsWith('<system-reminder>') ? [message.content] : []))

const textPart = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-child-settled-' })
})

/**
 * One coordinator delegating one child, driven to the end: the child runs, the batched trigger wakes the coordinator and
 * the summary lands. Waits on the summary, never on a clock.
 */
const runOneDelegation = (input: { readonly home: string; readonly requests: Ref.Ref<ReadonlyArray<ModelRequest>>; readonly delegation: DelegationOptions }) =>
  session(
    { home: input.home, plugins: [requestsPlugin(input.requests), delegationPlugin(input.delegation)] },
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // The local profile supervises triggers while someone streams triggers.run (notre serve does it for a served one).
      yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
      const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
      yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples.' }] })
      assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })).state, 'completed')
      const summary = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
        Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
        Stream.filter(message => textPart(message).startsWith('Summary:')),
        Stream.runHead,
        Effect.map(Option.getOrThrow),
      )
      assert.isDefined(summary)
      const [child] = yield* kernel.invoke(agentChildren, { threadId: thread.id })

      assert.isDefined(child)
      return {
        childRunId: child.runId,
        requests: yield* Ref.get(input.requests),
        messages: (yield* kernel.invoke(messagesList, { thread: thread.id, limit: 500 })).messages,
      }
    }),
  )

describe('a parent hears its settled children', () => {
  it.live(
    'with injectSettled on, the coordinator sees a child-settled entry without asking agent.children',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const run = yield* runOneDelegation({ home, requests, delegation: { injectSettled: true } })
        const coordinator = run.requests.filter(request => request.system?.includes('COORDINATOR') === true)
        const first = coordinator[0]
        assert.isDefined(first)
        assert.isAtLeast(coordinator.length, 2, 'one turn delegating, one woken by the report')
        const carrying = coordinator.filter(request => reminders(request).some(text => text.includes('child-settled (')))
        assert.isAtLeast(carrying.length, 1, 'the woken turn reads a child-settled entry')
        const request = carrying[0]
        assert.isDefined(request)
        const [reminder] = reminders(request).filter(text => text.includes('child-settled ('))
        assert.isDefined(reminder)
        assert.include(reminder, `child-settled (${run.childRunId})`, 'the key is the child run id')
        assert.include(reminder, 'apples — completed: apples: 3', 'the status and the one bounded result line')
        assert.strictEqual(request.system, first.system, 'the entry lands after the cached prefix, never inside the system prompt')
        assert.deepStrictEqual(request.messages.slice(0, first.messages.length), first.messages, 'the prefix keeps every byte')
        // Bounded: one line for the child, nothing of its transcript.
        const body = reminder.slice(reminder.indexOf(`child-settled (${run.childRunId}):`) + `child-settled (${run.childRunId}):`.length)
        assert.strictEqual(body.slice(0, body.indexOf('\n</system-reminder>')).trim(), 'apples — completed: apples: 3', 'one line, not a transcript')
        assert.isAtMost(body.length, 300 + '\n</system-reminder>'.length, 'the entry is bounded')
        // Posted once: a later step of the same turn reads the same snapshot and adds no bytes.
        assert.lengthOf(
          run.messages.filter(message => textPart(message).includes(`child-settled (${run.childRunId})`)),
          1,
          'one reminder for one settled child, not one per step',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and runs three scripted agent turns; a busy CI host doubles it.
    30_000,
  )

  it.live(
    'off by default, no prompt byte names the child: the report alone tells the coordinator',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const run = yield* runOneDelegation({ home, requests, delegation: {} })
        assert.deepStrictEqual(
          run.requests.filter(request => reminders(request).some(text => text.includes('child-settled ('))),
          [],
          'the setting is off by default: it changes prompt bytes',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and runs three scripted agent turns; a busy CI host doubles it.
    30_000,
  )
})
