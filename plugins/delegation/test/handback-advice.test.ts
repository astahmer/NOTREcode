import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import { type ModelRequest, modelsInvoke } from '@notrecode/models/contracts'
import { builtin, local, type RuntimeServices } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Ref, Schema, type Scope, Stream } from 'effect'
import { type DecideOutcome, decideAsk } from '../../decide/src/contracts.ts'
import { HandbackAdvice } from '../src/handback-advice.ts'
import { agentChildren } from '../src/contracts.ts'
import { delegationPlugin, type DelegationOptions } from '../src/plugin.ts'

/**
 * A child can end its turn without doing its task — it answers with a plan and says the work is left for a follow-up —
 * and its run still settles `completed`. With `delegation.handbackAdvice: 'decide'`, delegation puts an answer its own
 * rule cannot read to the `decide.ask` seam and resumes the child once, with the task restated. Off by default: the
 * answer is reported as the result and nothing is started again. No model is called by the judge here: a rules judge
 * replaces the seam's model turn, so these tests spend no tokens.
 */

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/** The nudge a resumed child reads: the marker these scripts answer with the real result. */
const resumeMarker = 'left the task unfinished'

/** The hand-back the child ends with on its first turn, and — in the loop test — on every turn. */
const handback = 'I read the inventory task. Left for a follow-up.'

/**
 * One stateless script for every agent: the worker hands its task back, or answers it once it reads the resume nudge;
 * the coordinator delegates it, ends its turn, and answers once the results message arrives.
 */
const router = (input: { readonly workerHandsBackAgain: boolean; readonly first: string }): ((request: ModelRequest) => ScriptedTurn) => {
  const first = input.first
  return request => {
    if (request.system?.includes('WORKER') === true) {
      const asked = request.messages.filter(message => message.role === 'user').map(message => message.content)
      const resumed = asked.some(text => text.includes(resumeMarker))
      if (resumed && !input.workerHandsBackAgain) return { text: ['apples: 3'] }
      return { text: [first] }
    }
    if (textOf(request).includes('Subagent result')) return { text: ['Summary: done'] }
    if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated one child; ending my turn.'] }
    return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'apples' }] } }] }
  }
}

/**
 * A rules judge standing in for the seam's model turn: it answers one fixed verdict and records the evidence it read, so
 * a test can show both that it decided and that nothing was asked it. `decide.ask` stays the real operation: the judge
 * answers through it, so delegation reaches it by id and depends on no decide package.
 */
const rulesJudge = (input: { readonly asked: Ref.Ref<ReadonlyArray<string>>; readonly verdict: 'pass' | 'fail' }) =>
  definePlugin({
    id: 'fixture-handback-judge',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(decideAsk).impl({
        name: 'rules',
        overrides: ['decide/judge-turn'],
        run: request =>
          Ref.update(input.asked, previous => [...previous, request.evidence ?? '']).pipe(
            Effect.as({
              verdict: input.verdict,
              reason: input.verdict === 'fail' ? 'the answer defers the work it was given' : 'the answer holds the result of the task',
              decidedBy: 'fixture/handback-judge',
              model: null,
              costMicros: 0,
            } satisfies DecideOutcome),
          ),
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

/** The worker's model calls: the one that handed the task back, and one more per resume. */
const workerRequests = (requests: ReadonlyArray<ModelRequest>) => requests.filter(request => request.system?.includes('WORKER') === true)

const textPart = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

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
  const booted = onlyBuiltins(['threads', 'runs', 'usage', 'decide'])
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...booted.entries(distribution), ...extra],
    plugins: [triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }), delegationPlugin(options.delegation), ...options.fixtures],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: options.home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
}

const scratchHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  return yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-handback-advice-' })
})

/**
 * One coordinator delegating one child, driven to the end: waits on the coordinator's summary, never on a clock, so the
 * child's resume and its second report have both happened by the time the assertions read.
 */
const runOneDelegation = (input: {
  readonly home: string
  readonly requests: Ref.Ref<ReadonlyArray<ModelRequest>>
  readonly delegation: DelegationOptions
  readonly fixtures: ReadonlyArray<Plugin<RuntimeServices>>
  readonly workerHandsBackAgain?: boolean
  readonly workerFirstAnswer?: string
}) =>
  session(
    {
      home: input.home,
      turns: Array.from({ length: 40 }, () =>
        router({ workerHandsBackAgain: input.workerHandsBackAgain ?? false, first: input.workerFirstAnswer ?? handback }),
      ),
      delegation: input.delegation,
      fixtures: [requestsPlugin(input.requests), ...input.fixtures],
    },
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
        child,
        requests: yield* Ref.get(input.requests),
        childMessages: (yield* kernel.invoke(messagesList, { thread: child.threadId, limit: 500 })).messages,
      }
    }),
  )

/** The nudge a resumed child reads, and how many it read: one per resume, so a loop would show more than one. */
const nudges = (messages: ReadonlyArray<Message>) => messages.filter(message => textPart(message).includes(resumeMarker))

describe('the fixed hand-back rule', () => {
  it('names an explicit hand-back and leaves prose to the judge', () => {
    const named = [
      'HANDED BACK: the login flow is blocked until the fixture lands.',
      'I am handing this back: the credentials are missing.',
      'Not done — the workspace was still rebasing.',
      'I did not start the migration; it needs a decision from you.',
      'The chart is left undone.',
    ]
    for (const answer of named) assert.strictEqual(HandbackAdvice.classify(answer), 'handback', answer)
    const unclear = ['Left for a follow-up.', 'Plan: read the schema, then write the migration. Next steps below.', 'apples: 3', '', '   ']
    for (const answer of unclear) assert.strictEqual(HandbackAdvice.classify(answer), 'unclear', JSON.stringify(answer))
  })
})

describe('a child that hands its task back', () => {
  it.live(
    'with handbackAdvice decide, a judge reads the answer and the child is resumed once',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const run = yield* runOneDelegation({
          home,
          requests,
          delegation: { handbackAdvice: 'decide' },
          fixtures: [rulesJudge({ asked, verdict: 'fail' })],
        })
        assert.lengthOf(workerRequests(run.requests), 2, 'the worker ran once, and once more after the resume')
        assert.lengthOf(nudges(run.childMessages), 1, 'one nudge, with the task restated')
        const [nudge] = nudges(run.childMessages)
        assert.isDefined(nudge)
        assert.include(textPart(nudge), 'Task: count apples', 'the resume carries the task it must do')
        const questions = yield* Ref.get(asked)
        assert.lengthOf(questions, 1, 'one question for one undecided answer')
        assert.include(questions[0] ?? '', handback, 'the judge reads the child’s own answer')
        assert.strictEqual(run.child.state, 'completed', 'the resumed turn is the one that settled')
        // The resumed answer is the result the coordinator read: the first answer never was one.
        const last = run.childMessages.at(-1)
        assert.isDefined(last)
        assert.notInclude(textPart(last), handback, 'the last answer of the child is its real result')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite), runs four scripted agent turns and one judge; a busy CI host doubles it.
    30_000,
  )

  it.live(
    'a child that hands the task back again after its resume is not resumed a second time',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const run = yield* runOneDelegation({
          home,
          requests,
          delegation: { handbackAdvice: 'decide' },
          fixtures: [rulesJudge({ asked, verdict: 'fail' })],
          workerHandsBackAgain: true,
        })
        assert.lengthOf(workerRequests(run.requests), 2, 'one resume, never a loop: the second hand-back is reported as it stands')
        assert.lengthOf(nudges(run.childMessages), 1, 'one nudge for the whole delegation')
        assert.lengthOf(yield* Ref.get(asked), 1, 'the second hand-back is not judged again')
        const last = run.childMessages.at(-1)
        assert.isDefined(last)
        assert.include(textPart(last), handback, 'the child’s own answer stands as its result')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite), runs four scripted agent turns and one judge; a busy CI host doubles it.
    30_000,
  )

  it.live(
    'on by default: an unset handbackAdvice reads the answer and resumes the child once',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const run = yield* runOneDelegation({ home, requests, delegation: {}, fixtures: [rulesJudge({ asked, verdict: 'fail' })] })
        assert.lengthOf(yield* Ref.get(asked), 1, 'the judge reads the unclear answer')
        assert.lengthOf(workerRequests(run.requests), 2, 'and the child is resumed once')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite), runs four scripted agent turns and one judge; a busy CI host doubles it.
    30_000,
  )

  it.live(
    'with handbackAdvice off, the hand-back is the result and nothing is started again',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const run = yield* runOneDelegation({
          home,
          requests,
          delegation: { handbackAdvice: 'off' },
          fixtures: [rulesJudge({ asked, verdict: 'fail' })],
        })
        assert.lengthOf(workerRequests(run.requests), 1, 'off: no resume, no tokens spent')
        assert.deepStrictEqual(nudges(run.childMessages), [], 'no nudge is posted into the child thread')
        assert.deepStrictEqual(yield* Ref.get(asked), [], 'the judge is never asked')
        const last = run.childMessages.at(-1)
        assert.isDefined(last)
        assert.include(textPart(last), handback, 'the answer the coordinator reads')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and runs three scripted agent turns; a busy CI host doubles it.
    30_000,
  )

  it.live(
    'the rule names an explicit hand-back itself, without a judge call',
    () =>
      Effect.gen(function* () {
        const home = yield* scratchHome
        const requests = yield* Ref.make<ReadonlyArray<ModelRequest>>([])
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const run = yield* runOneDelegation({
          home,
          requests,
          delegation: { handbackAdvice: 'decide' },
          fixtures: [rulesJudge({ asked, verdict: 'pass' })],
          workerFirstAnswer: 'HANDED BACK: the login flow is blocked until the fixture lands.',
        })
        assert.lengthOf(yield* Ref.get(asked), 0, 'the fixed rule read this answer: no tokens')
        assert.lengthOf(workerRequests(run.requests), 2, 'it was resumed on the rule alone')
        assert.lengthOf(nudges(run.childMessages), 1, 'one nudge')
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite) and runs four scripted agent turns; a busy CI host doubles it.
    30_000,
  )
})
