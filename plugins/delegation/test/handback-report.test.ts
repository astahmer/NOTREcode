import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Ref, Schema, type Scope, Stream } from 'effect'
import { type DecideOutcome, decideAsk } from '@notrecode/decide/contracts'
import { delegationPlugin, type DelegationOptions } from '../src/plugin.ts'

/** Handed to the runtime below, with settings of their own. */
const ownPlugins = new Set(['delegation', 'triggers'])

/**
 * What a resumed child costs the coordinator. A child that hands its task back is started again with the task restated,
 * and the run that replaces the settled one is what wakes the coordinator — so the wave that only handed the task back
 * reports no result and wakes nobody. The resumed child's answer is the result: one results message, labelled as a
 * resume, and one wake on it. A coordinator turn is a model call the person pays for, which is why this test counts them.
 */

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/** The nudge a resumed child reads: the marker this script answers with the real result. */
const resumeMarker = 'left the task unfinished'

/** The hand-back the child ends its first turn with: prose only a judge can name, so the judge decides. */
const handback = 'I read the inventory task. Left for a follow-up.'

/** The result the resumed child answers with, and what the report of it must carry. */
const answer = 'apples: 3'

/**
 * One stateless script for every agent: the worker hands its task back, then answers it once it reads the resume nudge;
 * the coordinator delegates it, ends its turn, and answers once the results message arrives.
 */
const router = (request: ModelRequest): ScriptedTurn => {
  if (request.system?.includes('WORKER') === true) {
    const asked = request.messages.filter(message => message.role === 'user').map(message => message.content)
    if (asked.some(text => text.includes(resumeMarker))) return { text: [answer] }
    return { text: [handback] }
  }
  if (textOf(request).includes('Subagent result')) return { text: ['Summary: done'] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated one child; ending my turn.'] }
  return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'apples' }] } }] }
}

/**
 * A rules judge standing in for the seam's model turn: it answers `fail` — a hand-back — through the real `decide.ask`
 * operation, so no model is called by the judge and these tests spend no tokens.
 */
const rulesJudge = definePlugin({
  id: 'fixture-handback-judge',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(decideAsk).impl({
      name: 'rules',
      overrides: ['decide/judge-turn'],
      run: () =>
        Effect.succeed({
          verdict: 'fail',
          reason: 'the answer defers the work it was given',
          decidedBy: 'fixture/handback-judge',
          model: null,
          costMicros: 0,
        } satisfies DecideOutcome),
    }),
  ]),
})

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

/** The coordinator's model calls: its delegation turn, and one per wake the delegation gave it. */
const coordinatorRequests = (requests: ReadonlyArray<ModelRequest>) => requests.filter(request => request.system?.includes('COORDINATOR') === true)

const textPart = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** The results messages delegation posts into the coordinator's thread: one per wave it reports. */
const resultsMessages = (messages: ReadonlyArray<Message>) =>
  messages.filter(message => message.parts.some(part => part._tag === 'Extension' && part.kind === 'delegation.results'))

interface SessionOptions {
  readonly home: string
  readonly turns: ReadonlyArray<ScriptedStep>
  readonly delegation: DelegationOptions
  /** Loaded after the triggers: the delegation plugin under test, then the fixtures. */
  readonly fixtures: ReadonlyArray<Plugin<RuntimeServices>>
}

const session = <A, E>(options: SessionOptions, use: Effect.Effect<A, E, Kernel | Scope.Scope>) => {
  const extra = [
    builtin({
      id: 'models',
      description: 'Scripted models.',
      enabledByDefault: true,
      config: NoConfig,
      plugins: () => [modelsPlugin(), scriptedModels({ turns: options.turns })],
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
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(options.delegation), ...options.fixtures],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
}

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-handback-report-' })
})

/**
 * Waits until the coordinator has turned on the report of the resumed answer: the wake follows that message, so its
 * summary is the last thing to arrive and the thread is settled when this returns. The bound is not the signal — a report
 * that never comes is the failure this test is about, and it costs fifteen seconds of one red run, never a green one.
 */
const awaitReport = (kernel: KernelShape, threadId: string) =>
  Effect.gen(function* () {
    yield* kernel.stream(messagesWatch, { thread: threadId }).pipe(
      Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
      Stream.filter(message => textPart(message).startsWith('Summary: done')),
      Stream.runHead,
      Effect.timeoutOption('15 seconds'),
    )

    return (yield* kernel.invoke(messagesList, { thread: threadId, limit: 500 })).messages
  })

describe('the report of a resumed child', () => {
  it.live(
    'one labelled results message carrying the resumed answer, and one coordinator wake on it',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const history = yield* session(
          {
            home,
            turns: Array.from({ length: 40 }, () => router),
            delegation: { handbackAdvice: 'decide' },
            fixtures: [requestsPlugin(requests), rulesJudge],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            // The local profile supervises triggers while someone streams triggers.run (notre serve does it for a served one).
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Count the apples.' }] })
            assert.strictEqual((yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'coordinator', wait: true })).state, 'completed')
            return yield* awaitReport(kernel, thread.id)
          }),
        )
        const reports = resultsMessages(history)
        const carried = reports.filter(message => textPart(message).includes(answer))
        assert.lengthOf(carried, 1, 'the resumed answer is the one result reported: the hand-back wave reports none')
        const [report] = carried
        assert.isDefined(report)
        assert.include(textPart(report), '(handed the task back; resumed once)', 'the coordinator reads that this result came from a resume')
        assert.notInclude(textPart(report), handback, 'the hand-back is not the child’s result')
        assert.deepStrictEqual(
          reports.filter(message => textPart(message).includes(handback)),
          [],
          'no report presents the hand-back as a result',
        )
        const calls = coordinatorRequests(yield* Ref.get(requests))
        // One delegation turn is two model calls (the delegate, then the turn that ends), and the report wakes it once.
        assert.lengthOf(calls, 3, 'the coordinator pays for its delegation turn and one wake, never a second one')
        assert.lengthOf(
          calls.filter(request => textOf(request).includes(answer)),
          1,
          'one wake reads the resumed answer',
        )
        assert.deepStrictEqual(
          calls.filter(request => textOf(request).includes(handback)),
          [],
          'a coordinator turn is never spent reading a hand-back it did not ask for',
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite), runs four scripted agent turns and one judge; a busy CI host doubles it.
    30_000,
  )
})
