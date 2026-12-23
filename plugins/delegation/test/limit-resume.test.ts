import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, agentRun } from '@notrecode/agent-loop'
import { agentCliFallback } from '@notrecode/agent-loop/contracts'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { contribute } from '@notrecode/kernel/contribution'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { modelsPlugin, scriptedModels, type ScriptedStep, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsKinds, runsList } from '@notrecode/runs/contracts'
import { builtin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { triggersCreate, triggersPlugin, triggersRun } from '@notrecode/triggers'
import { ConfigProvider, Deferred, Effect, FileSystem, Layer, Option, Path, Ref, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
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

const session = <A, E>(
  home: string,
  use: Effect.Effect<A, E, Kernel | Scope.Scope>,
  plugins: ReadonlyArray<Plugin> = [],
  afterMinutes = 0,
  script: (request: ModelRequest) => ScriptedTurn = router,
) => {
  const turns: ReadonlyArray<ScriptedStep> = Array.from({ length: 60 }, () => script)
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
    // Every minute in a live installation; the sweep's own clock here, so the test reads the resume without waiting.
    plugins: [
      triggersPlugin({ reconcileInterval: '50 millis', restartDelay: '50 millis' }),
      delegationPlugin({ limitResume: { afterMinutes, checkEveryMillis: 50 } }),
      ...plugins,
    ],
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

/** Runs `before` ahead of the calls the limit sweep itself makes, and of no other caller's. */
const inSweep = <A, E, R>(before: Effect.Effect<unknown>, call: Effect.Effect<A, E, R>) =>
  Effect.flatMap(CurrentInvocation, invocation => (invocation.correlationId === 'delegation-limit-resume' ? Effect.andThen(before, call) : call))

/** The coordinator delegates apples, whose turn stops on the limit, and ends its own turn. */
const delegateApples = Effect.gen(function* () {
  const kernel = yield* Kernel
  yield* Effect.forkScoped(Stream.runDrain(kernel.stream(triggersRun, {})))
  const parent = yield* kernel.invoke(threadsCreate, { title: 'fruit inventory' })
  yield* kernel.invoke(messagesSend, { thread: parent.id, parts: [{ _tag: 'Text', text: 'Count the fruit.' }] })
  yield* kernel.invoke(agentRun, { threadId: parent.id, agent: 'coordinator', wait: true })

  return parent
})

const resumes = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const { messages } = yield* kernel.invoke(messagesList, { thread: threadId, limit: 200 })

    return messages.filter(message => textPart(message).startsWith('Your last turn stopped on a limit')).length
  })

describe('a child whose turn hit a limit is started again by a new message', () => {
  it.live(
    'a child that answered its first task is told its last order again, not the first task',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-order-' })
        const pears = 'Now count the pears.'
        // The worker answers the apples; the pears, asked later, spend the plan until the resume.
        const answersApples = (request: ModelRequest): ScriptedTurn => {
          const text = textOf(request)
          return request.system?.includes('WORKER') === true && !text.includes(pears) ? { text: ['apples: 3'] } : router(request)
        }
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* delegateApples
            const apples = (yield* kernel.invoke(agentChildren, { threadId: parent.id })).find(child => child.title === 'apples')
            assert.isDefined(apples)
            yield* firstMessage(apples.threadId, text => text === 'apples: 3')
            yield* kernel.invoke(messagesSend, { thread: apples.threadId, parts: [{ _tag: 'Text', text: pears }] })
            yield* kernel.invoke(agentRun, { threadId: apples.threadId, agent: 'worker' })
            const resumed = yield* firstMessage(apples.threadId, text => text.startsWith('Your last turn stopped on a limit'))
            assert.include(resumed, pears)
            assert.notInclude(resumed, 'Task: count apples')
          }),
          [],
          0,
          answersApples,
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )

  it.live(
    'a server leaves the child alone when another one on the same database claimed it after the sweep read it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-claim-' })
        const claimed = yield* Deferred.make<string>()
        const sweptAgain = yield* Deferred.make<void>()
        // The other server: its own connection, writing its claim between this server's read of the row and its write.
        const claimElsewhere = (thread: string) =>
          Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient
            yield* sql`UPDATE delegations SET limit_resumed_run = run_id WHERE child_thread = ${thread}`
            yield* Deferred.succeed(claimed, thread)
          }).pipe(
            Effect.provide(SqlitePlatform.node({ filename: path.join(home, 'data', 'notrecode.sqlite') })),
            Effect.provide(NodeServices.layer),
            Effect.scoped,
            Effect.orDie,
          )
        const otherServer = definePlugin({
          id: 'other-server',
          version: '0.0.0',
          operations: [threadsGet, runsList],
          setup: Effect.succeed([
            contribute(threadsGet).around({ name: 'claim first', wrap: next => input => inSweep(claimElsewhere(input.thread), next(input)) }),
            // A sweep lists runs before it looks at a child, so a list after the claim is the next sweep: this one ended.
            contribute(runsList).around({
              name: 'see the next sweep',
              wrap: next => input =>
                inSweep(
                  Effect.flatMap(Deferred.isDone(claimed), done => (done ? Effect.asVoid(Deferred.succeed(sweptAgain, undefined)) : Effect.void)),
                  next(input),
                ),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            yield* delegateApples
            const child = yield* Deferred.await(claimed)
            yield* Deferred.await(sweptAgain)
            assert.strictEqual(yield* resumes(child), 0)
          }),
          [otherServer],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator and its child.
    60_000,
  )

  it.live(
    'a second server that reads the child between the claim and its new run does not start it too',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-between-' })
        const claimed = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const sweptWhole = yield* Deferred.make<void>()
        // The report is armed after the claim and before the row names the new run: the first server stops there.
        const holdsClaim = definePlugin({
          id: 'holds-claim',
          version: '0.0.0',
          operations: [triggersCreate],
          setup: Effect.succeed([
            contribute(triggersCreate).around({
              name: 'hold after the claim',
              wrap: next => input => inSweep(Effect.andThen(Deferred.succeed(claimed, undefined), Deferred.await(release)), next(input)),
            }),
          ]),
        })
        // A pass reads the run kinds once, before it looks at a child: the second read says the first pass ended.
        const passes = yield* Ref.make(0)
        const saysSwept = definePlugin({
          id: 'says-swept',
          version: '0.0.0',
          operations: [runsKinds],
          setup: Effect.succeed([
            contribute(runsKinds).around({
              name: 'see the next sweep',
              wrap: next => input =>
                inSweep(
                  Effect.flatMap(
                    Ref.updateAndGet(passes, count => count + 1),
                    count => (count < 2 ? Effect.void : Effect.asVoid(Deferred.succeed(sweptWhole, undefined))),
                  ),
                  next(input),
                ),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* delegateApples
            yield* Deferred.await(claimed)
            const apples = (yield* kernel.invoke(agentChildren, { threadId: parent.id })).find(child => child.title === 'apples')
            assert.isDefined(apples)
            yield* session(
              home,
              Effect.gen(function* () {
                yield* Deferred.await(sweptWhole)
                assert.strictEqual(yield* resumes(apples.threadId), 0, 'the second server leaves a claimed child to the first')
                yield* Deferred.succeed(release, undefined)
                yield* firstMessage(parent.id, text => text.includes('### apples — completed'))
                assert.strictEqual(yield* resumes(apples.threadId), 1)
              }),
              [saysSwept],
            )
          }),
          [holdsClaim],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) twice and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )

  it.live(
    'a resume whose report could not be armed is tried again by the next sweep',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-release-' })
        const refused = yield* Deferred.make<void>()
        const refuseOnce = definePlugin({
          id: 'refuse-once',
          version: '0.0.0',
          operations: [triggersCreate],
          setup: Effect.succeed([
            contribute(triggersCreate).around({
              name: 'refuse the first',
              wrap: next => input =>
                inSweep(
                  Effect.flatMap(Deferred.succeed(refused, undefined), first => (first ? Effect.die('no trigger now') : Effect.void)),
                  next(input),
                ),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* delegateApples
            yield* Deferred.await(refused)
            const apples = (yield* kernel.invoke(agentChildren, { threadId: parent.id })).find(child => child.title === 'apples')
            assert.isDefined(apples)
            yield* firstMessage(parent.id, text => text.includes('### apples — completed'))
            assert.strictEqual(yield* resumes(apples.threadId), 1)
          }),
          [refuseOnce],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )

  it.live(
    'a replaced plugin generation stops sweeping, although a pinned run keeps it open',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-generation-' })
        const sweeping = yield* Deferred.make<void>()
        const sweptOn = yield* Deferred.make<void>()
        // Each generation's sweep is one fiber that reads the run kinds once a pass: this lists whose pass it was.
        const passes: Array<number> = []
        const before = new Set<number>()
        const watchPasses = definePlugin({
          id: 'watch-passes',
          version: '0.0.0',
          operations: [runsKinds, triggersCreate],
          setup: Effect.succeed([
            contribute(runsKinds).around({
              name: 'whose pass',
              wrap: next => input =>
                inSweep(
                  Effect.flatMap(Effect.fiberId, fiber => {
                    passes.push(fiber)
                    const after = passes.filter(pass => !before.has(pass)).length
                    // About eight passes: the replaced generation may still finish the one it had started.
                    return before.size > 0 && after >= 40 ? Deferred.succeed(sweptOn, undefined) : Deferred.succeed(sweeping, undefined)
                  }),
                  next(input),
                ),
            }),
            // No report can be armed, so the child stays open and every pass has something to read.
            contribute(triggersCreate).around({ name: 'refuse', wrap: next => input => inSweep(Effect.die('no trigger now'), next(input)) }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* delegateApples
            yield* Deferred.await(sweeping)
            yield* kernel.pin
            for (const pass of passes) before.add(pass)
            yield* kernel.refresh()
            yield* Deferred.await(sweptOn)
            assert.deepStrictEqual(
              passes.slice(-8).filter(pass => before.has(pass)),
              [],
              'the replaced generation still sweeps beside the new one',
            )
          }),
          [watchPasses],
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator and its child.
    60_000,
  )

  // Work item v7k3h8mq: @executor waited for its API accounts' reset though its Vibe account had room.
  it.live(
    'before the reset, the child starts again as soon as its agent has a CLI with room, and not earlier',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-limit-elsewhere-' })
        const asked: Array<string | undefined> = []
        const started: Array<number> = []
        const cliHasRoom = definePlugin({
          id: 'cli-has-room',
          version: '0.0.0',
          operations: [agentCliFallback, triggersCreate],
          setup: Effect.succeed([
            // No room at the first two looks, then room.
            contribute(agentCliFallback).around({
              name: 'room at the third look',
              wrap: () => input =>
                Effect.sync(() => {
                  asked.push(input.agent)
                  return asked.length < 3 ? null : { harness: 'vibe', model: 'vibe/deepseek-v4-1-flash-1017' }
                }),
            }),
            contribute(triggersCreate).around({
              name: 'when the resume starts',
              wrap: next => input =>
                inSweep(
                  Effect.sync(() => started.push(asked.length)),
                  next(input),
                ),
            }),
          ]),
        })
        yield* session(
          home,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const parent = yield* delegateApples
            yield* firstMessage(parent.id, text => text.includes('### apples — completed')).pipe(Effect.timeout('30 seconds'))
            const apples = (yield* kernel.invoke(agentChildren, { threadId: parent.id })).find(child => child.title === 'apples')
            assert.isDefined(apples)
            const { messages } = yield* kernel.invoke(messagesList, { thread: apples.threadId, limit: 200 })
            const resumed = messages.map(textPart).filter(text => text.startsWith('Your last turn stopped on a limit'))
            assert.strictEqual(resumed.length, 1)
            assert.include(resumed[0], 'Another account has room')
            assert.notInclude(resumed[0], 'The limit has reset')
            assert.deepStrictEqual(started, [3], 'started once, at the first look that found room')
            assert.deepStrictEqual([...new Set(asked)], ['worker'], "asked for the child's own agent")
          }),
          [cliHasRoom],
          // The scripted limit names no reset, so this wait stands for it: far past the test's end.
          600,
        )
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
    // Boots the local runtime (SQLite, every built-in) and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )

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
    // Boots the local runtime (SQLite) and runs scripted turns for a coordinator, its child and a resume.
    60_000,
  )
})
