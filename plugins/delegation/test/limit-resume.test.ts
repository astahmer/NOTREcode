import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Effect, FileSystem, Layer, Option, Schema, type Scope, Stream } from 'effect'
import { agentChildren, delegationUnresolved } from '../src/contracts.ts'
import { limitResumeOf } from '../src/limit-resume.ts'
import { delegationPlugin } from '../src/plugin.ts'

/**
 * The reasons below are the ones the live installation recorded for failed turns on 2026-12-20, copied verbatim: a spent
 * weekly plan that names its reset, one only an hour of, a provider quota with no reset at all, a step that asked to wait
 * longer than the retry budget, a context-length failure and a plain stall. Only the limit ones are resumable, and the
 * failures the 14-day audit found went untreated were exactly these.
 */
const weekly =
  'ModelError: account opencode-go-alex-1 is spent: plan spent: Weekly limit, until 2026-12-21T00:00:00.000Z — Wait for the plan window to reset, pin another account, or check notre accounts list. A pinned account is never retried as another.'
const hourly =
  'ModelError: no account can pay for opencode-go/deepseek-v4.1-flash now: opencode-go-mathias (spent); opencode-go-alex-1 (quota exhausted until 2026-12-21T00) — Sign an account in or turn one on (notre accounts list), wait for a spent one to reset, or add a route another account pays for.'
const mistral =
  'ModelError: mistral quota is exhausted — Add credits, switch the account, or configure a fallback chain starting with mistral/deepseek-v4-1-flash-1017 in models.fallbacks.'
const waitedTooLong =
  'ModelError: claude-code quota is exhausted (it asked to wait 300 min, over the 10 min limit) — Add credits, switch the account, or fall back.'
const contextLength =
  'ModelError: opencode-go rejected the request: Upstream request failed: [BadRequestError] Input too long: model context limit 1048576 tokens exceeded trace_id: c5636df539b543b7 (POST https://opencode.ai/inference/go/openai/v1/chat/completions) [type: server_error] — Check the model id and request options.'
const stalled =
  'ModelError: codex stalled (gave up after 8 attempts) — The step is retried; raise agent-loop.modelRetry.firstPartTimeoutSeconds if a step legitimately waits longer.'

const failedAt = 1_797_590_000_000
const hour = 60 * 60_000

const plan = (input: Partial<Parameters<typeof limitResumeOf>[0]> & { readonly reason: string | null }) =>
  limitResumeOf({
    failedRun: 'run-1',
    state: 'failed',
    failedAt,
    afterMillis: 30 * 60_000,
    runAccount: null,
    accounts: [],
    answeredRun: null,
    ...input,
  })

describe('which failed turns are started again after a limit resets', () => {
  it('reads the reset a spent plan names, and the account it blames', () => {
    assert.deepStrictEqual(plan({ reason: weekly }), {
      _tag: 'resume',
      resumeAt: Date.parse('2026-12-21T00:00:00.000Z'),
      account: 'opencode-go-alex-1',
    })
  })

  it('reads a reset the provider only names to the hour, as UTC', () => {
    assert.deepStrictEqual(plan({ reason: hourly }), { _tag: 'resume', resumeAt: Date.parse('2026-12-21T00:00:00.000Z'), account: null })
  })

  it('takes the wait the provider asked for when that is all the failure says', () => {
    assert.deepStrictEqual(plan({ reason: waitedTooLong }), { _tag: 'resume', resumeAt: failedAt + 300 * 60_000, account: null })
  })

  it('falls back to the configured wait when nothing names a reset', () => {
    assert.deepStrictEqual(plan({ reason: mistral }), { _tag: 'resume', resumeAt: failedAt + 30 * 60_000, account: null })
  })

  it('takes the reset of the account that failed, when its quota read knows one', () => {
    const spent = 'ModelError: account claude-lm is spent: plan spent — Wait for the plan window to reset, pin another account, or check notre accounts list.'
    assert.deepStrictEqual(plan({ reason: spent, accounts: [{ id: 'claude-lm', enabled: true, exhaustedUntil: failedAt + 2 * hour }] }), {
      _tag: 'resume',
      resumeAt: failedAt + 2 * hour,
      account: 'claude-lm',
    })
  })

  it('never starts a turn again over a context window, a stall or a run that failed rather than stopped by a limit', () => {
    assert.deepStrictEqual(plan({ reason: contextLength }), { _tag: 'skip', why: 'not-a-limit' })
    assert.deepStrictEqual(plan({ reason: stalled }), { _tag: 'skip', why: 'not-a-limit' })
    assert.deepStrictEqual(plan({ reason: 'AgentLoopFailure: agents.list has no agent worker — Check agents.list, then agent.run.' }), {
      _tag: 'skip',
      why: 'not-a-limit',
    })
  })

  it('leaves a cancelled turn alone: someone stopping it is a decision, not a failure to retry', () => {
    assert.deepStrictEqual(plan({ reason: 'Cancelled by the owner', state: 'cancelled' }), { _tag: 'skip', why: 'not-failed' })
    assert.deepStrictEqual(plan({ reason: null, state: 'running' }), { _tag: 'skip', why: 'not-failed' })
  })

  it('starts a child again at most once until its own work succeeds, and never on an account a person turned off', () => {
    assert.deepStrictEqual(plan({ reason: weekly, answeredRun: 'run-1' }), { _tag: 'skip', why: 'already-resumed' })
    // A resumed turn that hit a limit again is not resumed again: one attempt, then the coordinator's report carries it.
    assert.deepStrictEqual(plan({ reason: weekly, answeredRun: 'run-9' }), { _tag: 'skip', why: 'already-resumed' })
    assert.deepStrictEqual(plan({ reason: weekly, accounts: [{ id: 'opencode-go-alex-1', enabled: false, exhaustedUntil: null }] }), {
      _tag: 'skip',
      why: 'account-disabled',
    })
    // The account the turn was pinned to counts too, when the failure names none.
    assert.deepStrictEqual(
      plan({ reason: mistral, runAccount: 'claude-existing-login', accounts: [{ id: 'claude-existing-login', enabled: false, exhaustedUntil: null }] }),
      {
        _tag: 'skip',
        why: 'account-disabled',
      },
    )
  })
})

const NoConfig = Schema.Struct({})

const textOf = (request: ModelRequest) => request.messages.map(message => (message.role === 'user' ? message.content : JSON.stringify(message))).join('\n')

/**
 * The coordinator delegates apples; the worker's first turn spends the plan and its second, started by the resume,
 * answers. The coordinator summarizes whatever report wakes it.
 */
const router = (request: ModelRequest): ScriptedTurn => {
  const text = textOf(request)
  if (request.system?.includes('WORKER') === true) return text.includes('stopped on a limit') ? { text: ['counted: 3'] } : { fail: 'quota' }
  if (text.includes('Subagent result')) return { text: ['Summary: done'] }
  if (request.messages.at(-1)?.role === 'tool') return { text: ['Delegated; ending my turn.'] }
  return { toolCalls: [{ name: 'agent_delegate', params: { tasks: [{ task: 'Task: count apples', agent: 'worker', title: 'apples' }] } }] }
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
  const runtime = local({
    project: null,
    pluginLoad: 'off',
    builtins: distribution => [...distribution.filter(entry => entry.id !== 'triggers' && entry.id !== 'delegation'), ...extra],
    // Every minute in a live installation; the sweep's own clock here, so the test reads the resume without waiting.
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      delegationPlugin({ limitResume: { afterMinutes: 0, checkEveryMillis: 50 } }),
    ],
  })
  const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
  return use.pipe(Effect.scoped, Effect.provide(runtime.pipe(Layer.provide(environment))))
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

describe('a child whose turn hit a limit is started again by a new message', () => {
  it.live(
    'the resume is posted once, the resumed answer is reported, and the child leaves the open failures',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-resume-' })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
            const parent = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
            yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text: 'Count the fruit.' }] })
            yield* kernel.invoke(agentRun, { threadId: parent.id, agent: 'coordinator', wait: true })
            yield* firstMessage(parent.id, text => text.startsWith('Summary:'))

            const apples = (yield* kernel.invoke(agentChildren, { threadId: parent.id })).find(child => child.title === 'apples')
            assert.isDefined(apples)

            // The sweep starts it again with a message of its own, never with a retry of the turn that failed.
            const started = yield* firstMessage(apples.threadId, text => text.startsWith('Your last turn stopped on a limit')).pipe(
              Effect.timeoutOption('20 seconds'),
            )
            assert.isTrue(Option.isSome(started), 'nothing started the child again after its turn spent the plan')
            assert.include(Option.getOrThrow(started), 'Task: count apples')

            // Its answer, not another failure, reaches the coordinator and closes the open failure.
            const reported = yield* firstMessage(parent.id, text => text.includes('### apples — completed')).pipe(Effect.timeoutOption('20 seconds'))
            assert.isTrue(Option.isSome(reported), 'the resumed answer never reached the coordinator')
            assert.deepStrictEqual(yield* kernel.invoke(delegationUnresolved, { threadId: parent.id }), [])

            // One resume: the sweep kept running after the child settled and started nothing else.
            const messages = yield* kernel.invoke(messagesList, { thread: apples.threadId, limit: 200 })
            assert.strictEqual(
              messages.messages.filter(message => textPart(message).startsWith('Your last turn stopped on a limit')).length,
              1,
              'a child is started again once per failure',
            )
          }),
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )
})
