import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentLoopPlugin, AgentLoopSettings, agentRun, ThreadSettings } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueList, agentQueuePause, agentQueueResume } from '@notrecode/agent-loop/queue'
import { agentEvents, agentSteer, isAgentProgress } from '@notrecode/agent-loop/contracts'
import { withConfigBuiltin } from '@notrecode/config/builtin'
import { agentChildren, type ChildStatus } from '@notrecode/delegation/contracts'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { agent, human } from '@notrecode/kernel-test/invocation'
import { modelsPlugin, scriptedModels, type ScriptedTurn } from '@notrecode/models'
import type { ModelRequest } from '@notrecode/models/contracts'
import { builtin, local } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { inboxList, inboxMarkAllRead, inboxMarkRead, inboxReadCommitted, inboxSnooze } from '@notrecode/inbox/contracts'
import { runsList, runsStart } from '@notrecode/runs/contracts'
import { drainGateContribution } from '@notrecode/runtime-contracts/serve-restart'
import { notifyPublish, type PublishReceipt } from '@notrecode/runtime-contracts/notifications'
import { type Message, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, ConfigProvider, Deferred, Effect, Fiber, FileSystem, Layer, Option, Ref, Schedule, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { budgetsGet, budgetsPlugin, type BudgetsOptions } from '@notrecode/budgets'
import {
  agentMailPlugin,
  type AgentMailOptions,
  agentsMail,
  agentsMailWatch,
  agentsRead,
  agentsSend,
  type Mail,
  type MailState,
  type SentMail,
} from '../src/index.ts'

const NoConfig = Schema.Struct({})

const lastUser = (request: ModelRequest) => {
  const message = request.messages.findLast(entry => entry.role === 'user')
  return message?.role === 'user' ? (typeof message.content === 'string' ? message.content : JSON.stringify(message.content)) : ''
}
const lastIsTool = (request: ModelRequest) => request.messages.at(-1)?.role === 'tool'
const toolOutput = (request: ModelRequest) => {
  const message = request.messages.at(-1)
  return message?.role === 'tool' ? JSON.stringify(message.content) : ''
}
const mailIn = (text: string) => /Message (\S+) from (\S+)/u.exec(text)?.slice(1) ?? []

/**
 * One stateless script for every agent. ALPHA asks beta a question by message, ends its turn, and reports the answer
 * when it arrives. BETA answers every message with a reply. With `pingPong`, they keep messaging whatever they get, so
 * only the loop guard stops them: `repeat` answers the same words every time, `fresh` answers with something new each
 * time, `cycle` passes each mail on around alpha → beta → gamma → alpha.
 */
const router =
  (options: { readonly pingPong: false | 'repeat' | 'fresh' | 'cycle' }) =>
  (request: ModelRequest): ScriptedTurn => {
    const alpha = request.system?.includes('ALPHA') === true
    const gamma = request.system?.includes('GAMMA') === true
    if (lastIsTool(request)) return { text: [toolOutput(request).includes('MailRefused') ? 'stopping: the conversation is looping' : 'sent; ending my turn'] }
    const text = lastUser(request)
    const [id, from] = mailIn(text)
    if (id === undefined || from === undefined) {
      if (alpha) return { toolCalls: [{ name: 'agents_send', params: { to: 'agent:beta', body: 'What is 2+2?' } }] }
      return { text: ['nothing to do'] }
    }
    if (text.includes('FYI')) return { text: ['noted'] }
    if (alpha && !options.pingPong) return { text: [`beta answered: ${text.split('\n')[2] ?? ''}`] }
    if (options.pingPong === 'cycle')
      return { toolCalls: [{ name: 'agents_send', params: { to: alpha ? 'agent:beta' : gamma ? 'agent:alpha' : 'agent:gamma', body: `about ${id}` } }] }
    const body = options.pingPong === 'fresh' ? `about ${id}` : alpha ? 'ping' : '4'
    return { toolCalls: [{ name: 'agents_send', params: { replyTo: id, body } }] }
  }

/**
 * Holds one person's mail notice where it really is published (`notify.publish`), so a test can read the notice in the
 * window between its commit and the message's delivery, or refuse it as a broken receiver would. Not a mock: the real
 * inbox still stores the row.
 */
const noticeGate = (gate: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void>; readonly refuse: boolean }) =>
  definePlugin({
    id: 'test-mail-notice-gate',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(notifyPublish).around({
        name: 'gate',
        wrap: next => input =>
          input.producer !== 'agent-mail' || input.subject.kind !== 'mail'
            ? next(input)
            : gate.refuse
              ? Effect.succeed({ _tag: 'Failed', message: 'the notification receiver is unavailable' } satisfies PublishReceipt)
              : Effect.gen(function* () {
                  const receipt = yield* next(input)
                  yield* Deferred.succeed(gate.entered, undefined)
                  yield* Deferred.await(gate.release)

                  return receipt
                }),
      }),
    ]),
  })

/** The thread whose next steer meets a busy turn; null once it did. */
interface Steers {
  thread: string | null
}

/**
 * The next steer once `thread` is set meets a turn that reads nothing until it ends, as a CLI runtime's does when another
 * server drives it: the message goes into the thread's real queue, and every later steer (the queue's own) passes.
 */
const busyOnce = (steers: Steers) =>
  definePlugin({
    id: 'agent-mail-test-busy-once',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(agentSteer).around({
        name: 'busy-once',
        wrap: next => input =>
          Effect.gen(function* () {
            const threadId = steers.thread
            if (threadId === null) return yield* next(input)
            steers.thread = null
            const kernel = yield* Kernel
            const queued = yield* kernel.invoke(agentQueueAdd, { threadId, text: input.text }).pipe(Effect.orDie)

            return { runId: input.runId, queuedId: queued.queued.id, mode: 'next-step' as const, delivered: 'queued' as const }
          }),
      }),
    ]),
  })

/** Refuses every new run while `on`, in the name of the guard `by` (`<plugin>/<name>`), as a real guard does. */
interface Gate {
  on: boolean
  readonly by: string
  readonly reason: string
}

const gated = (gate: Gate) => {
  const [id = '', name = ''] = gate.by.split('/')

  return definePlugin({
    id,
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([contribute(runsStart).admit({ name, guard: () => Effect.sync(() => (gate.on ? Verdict.deny(gate.reason) : Verdict.allow)) })]),
  })
}

/** A rules judge standing in for `decide.ask`: one deterministic verdict, and every question it read. */
const RulesAsk = defineOperation({
  id: 'decide.ask',
  kind: 'mutation',
  description: 'A rules judge: answers what the test told it to, and records the questions it read.',
  input: Schema.Struct({ question: Schema.String, criteria: Schema.String, evidence: Schema.optionalKey(Schema.String) }),
  output: Schema.Struct({
    verdict: Schema.String,
    reason: Schema.String,
    decidedBy: Schema.String,
    model: Schema.NullOr(Schema.String),
    costMicros: Schema.Int,
  }),
})

const rulesJudge = (options: { readonly asked: Ref.Ref<ReadonlyArray<string>>; readonly verdict: string }) =>
  definePlugin({
    id: 'agent-mail-test-rules-judge',
    version: '0.0.0',
    operations: [RulesAsk],
    setup: Effect.succeed([
      contribute(RulesAsk).impl({
        name: 'rules',
        strength: 'default',
        run: input =>
          Ref.update(options.asked, previous => [...previous, input.evidence ?? '']).pipe(
            Effect.as({ verdict: options.verdict, reason: 'rules', decidedBy: 'agent-mail-test/rules-judge', model: null, costMicros: 0 }),
          ),
      }),
    ]),
  })

/** Lists these threads as subagents, where the delegation plugin would: agent mail adds what each has not read. */
const childrenOf = (threads: Ref.Ref<ReadonlyArray<string>>) =>
  definePlugin({
    id: 'agent-mail-test-children',
    version: '0.0.0',
    operations: [agentChildren],
    setup: Effect.succeed([
      contribute(agentChildren).impl({
        name: 'listed',
        strength: 'default',
        run: () => Effect.map(Ref.get(threads), ids => ids.map(childAt)),
      }),
    ]),
  })

/** Counts the pages of messages read. */
const countingReads = (reads: Ref.Ref<number>) =>
  definePlugin({
    id: 'agent-mail-test-reads',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'counted',
        wrap: next => input =>
          Effect.andThen(
            Ref.update(reads, count => count + 1),
            next(input),
          ),
      }),
    ]),
  })

const childAt = (threadId: string): ChildStatus => ({
  threadId,
  runId: 'run',
  agent: null,
  title: 'child',
  depth: 1,
  parentThreadId: 'parent',
  task: '',
  state: 'completed',
  reported: true,
  result: null,
  triggerId: null,
  runState: null,
  account: null,
  model: null,
  lastMessageAt: null,
  current: 'finished',
  waitingOn: null,
  lastStepAt: null,
})

/**
 * A recipient whose turn never says it read the mail, as a CLI that takes no message mid-turn: the real event stream
 * without its read reports. `opened` and `ended` say when the mail's follower started and stopped listening.
 */
const silentRecipient = (follower: { readonly opened: Deferred.Deferred<void>; readonly ended: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'agent-mail-test-silent-recipient',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(agentEvents).around({
        name: 'silent',
        wrap: next => input =>
          next(input).pipe(
            Stream.filter(event => !isAgentProgress(event) || (event.event._tag !== 'StepStarted' && event.event._tag !== 'SteerDelivery')),
            Stream.onStart(Deferred.succeed(follower.opened, undefined)),
            Stream.ensuring(Deferred.succeed(follower.ended, undefined)),
          ),
      }),
    ]),
  })

/** Records how many runs each `runs.list` answered with. */
const runsRead = (read: Array<number>) =>
  definePlugin({
    id: 'agent-mail-test-runs-read',
    version: '0.0.0',
    operations: [],
    setup: Effect.succeed([
      contribute(runsList).finalize({ name: 'count-runs', band: 'outermost', map: output => Effect.sync(() => (read.push(output.length), output)) }),
    ]),
  })

/** Finished background runs of `thread`, all made at `at`. */
const backgroundRuns = (input: { readonly thread: string; readonly name: string; readonly count: number; readonly at: number }) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient
    const rows = Array.from({ length: input.count }, (_, index) => {
      const run_id = `${input.name}-${index}`
      return {
        run_id,
        kind: 'fixture.background',
        thread_id: input.thread,
        input: '{}',
        snapshot: JSON.stringify({ value: 'completed', context: { runId: run_id, pendingApproval: null, approvalRequests: 0, reason: null } }),
        state: 'completed',
        pin_identity: 'pin',
        pin_plugins: '[]',
        created_at: input.at,
        updated_at: input.at,
        last_activity_at: input.at,
      }
    })
    yield* sql.withTransaction(Effect.forEach(rows, row => sql`INSERT INTO runs ${sql.insert(row)}`, { discard: true }))
  })

const session = <A, E>(
  options: {
    readonly pingPong: false | 'repeat' | 'fresh' | 'cycle'
    readonly mail?: AgentMailOptions
    readonly budgets?: BudgetsOptions
    readonly calls?: { count: number }
    readonly notice?: { readonly entered: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void>; readonly refuse: boolean }
    readonly judge?: { readonly asked: Ref.Ref<ReadonlyArray<string>>; readonly verdict: string }
    readonly steers?: Steers
    readonly children?: Ref.Ref<ReadonlyArray<string>>
    readonly reads?: Ref.Ref<number>
    readonly silent?: { readonly opened: Deferred.Deferred<void>; readonly ended: Deferred.Deferred<void> }
    readonly gate?: Gate
    readonly runsRead?: Array<number>
  },
  use: Effect.Effect<A, E, Kernel | SqlClient.SqlClient | Scope.Scope>,
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-agent-mail-' })
    const extra = [
      builtin({
        id: 'models',
        description: 'Scripted models.',
        enabledByDefault: true,
        config: NoConfig,
        plugins: () => [
          modelsPlugin(),
          scriptedModels({
            turns: [
              request => {
                if (options.calls !== undefined) options.calls.count += 1
                return router(options)(request)
              },
            ],
            repeat: true,
          }),
        ],
      }),
      builtin({
        id: 'agent-loop',
        description: 'Native agent loop.',
        enabledByDefault: true,
        // A turn started on a named agent keeps it as its thread's (`agent-loop.agent`), the one the answer's wake runs.
        config: AgentLoopSettings,
        threadSettings: ThreadSettings.fields,
        threadOnlySettings: ThreadSettings.threadOnlyFields,
        plugins: () => [
          agentLoopPlugin({
            defaultModel: 'scripted/default',
            // A turn refused by a server that handed over is tried again within the test, then rarely.
            queue: { retryMillis: [30, 60, 5000, 5000] },
            agents: [
              { id: 'alpha', model: 'scripted/default', systemPrompt: 'ALPHA: ask beta, report its answer.', tools: ['agents.send', 'agents.read'] },
              { id: 'beta', model: 'scripted/default', systemPrompt: 'BETA: answer every message.', tools: ['agents.send'] },
              { id: 'gamma', model: 'scripted/default', systemPrompt: 'GAMMA: pass every message on.', tools: ['agents.send'] },
            ],
          }),
        ],
      }),
    ]
    // What the cases call; the plugins under test and their stand-ins are added below.
    const booted = onlyBuiltins(['threads', 'runs', 'inbox', 'usage', 'ui-host'])
    const runtime = local({
      project: null,
      pluginLoad: 'off',
      builtins: distribution => withConfigBuiltin([...booted.entries(distribution), ...extra]),
      plugins: [
        agentMailPlugin(options.mail),
        ...(options.budgets === undefined ? [] : [budgetsPlugin(options.budgets)]),
        ...(options.notice === undefined ? [] : [noticeGate(options.notice)]),
        ...(options.judge === undefined ? [] : [rulesJudge(options.judge)]),
        ...(options.steers === undefined ? [] : [busyOnce(options.steers)]),
        ...(options.children === undefined ? [] : [childrenOf(options.children)]),
        ...(options.reads === undefined ? [] : [countingReads(options.reads)]),
        ...(options.silent === undefined ? [] : [silentRecipient(options.silent)]),
        ...(options.gate === undefined ? [] : [gated(options.gate)]),
        ...(options.runsRead === undefined ? [] : [runsRead(options.runsRead)]),
      ],
    })
    const environment = Layer.mergeAll(NodeServices.layer, ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } })))
    return yield* use.pipe(Effect.provide(runtime.pipe(Layer.provide(environment))), booted.named)
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.provideService(CurrentInvocation, alice))

const alice = human('alice', { correlationId: 'test' })
const bob = human('bob', { correlationId: 'none' })

const textOf = (message: Message) => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/** The first time the mail reaches `state`, from the watch (the current row first, then changes). */
const reaches = (id: string, state: MailState) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(agentsMailWatch, { id }).pipe(
      Stream.filter(mail => mail.state === state),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  )

const agentSays = (thread: string, prefix: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(messagesWatch, { thread }).pipe(
      Stream.flatMap(event => Stream.fromIterable(event._tag === 'Snapshot' ? event.messages : [event.message])),
      Stream.filter(message => message.author.kind === 'agent' && textOf(message).startsWith(prefix)),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
  )

const stamps = (mail: Mail) => [mail.createdAt > 0, mail.deliveredAt !== null, mail.readAt !== null, mail.answeredAt !== null]

/** Alpha starts talking to beta in a new thread; the first refused mail, and every mail's (depth, sent or refused). */
const talkUntilRefused = Effect.gen(function* () {
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsCreate, { title: 'ping pong' })
  yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Start talking to beta.' }] })
  // Subscribed before the first message: the refusal may come from a later turn than the one started here.
  const refused = yield* Effect.forkChild(
    kernel.stream(agentsMailWatch, {}).pipe(
      Stream.filter(mail => mail.state === 'refused'),
      Stream.runHead,
      Effect.map(Option.getOrThrow),
    ),
    { startImmediately: true },
  )
  yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'alpha' })
  const refusal = yield* Fiber.join(refused)
  const everything = yield* kernel.invoke(agentsRead, { box: 'all', limit: 50 })
  const hops = everything.toSorted((a, b) => a.depth - b.depth).map(mail => [mail.depth, mail.state === 'refused' ? 'refused' : 'sent'])

  return { refusal, hops }
})

describe('agent mail', () => {
  it.live(
    'a mail nobody read yet stops being followed when the runtime closes, so a stopped server can exit',
    () =>
      Effect.gen(function* () {
        const silent = { opened: yield* Deferred.make<void>(), ended: yield* Deferred.make<void>() }
        const whileOpen = yield* session(
          { pingPong: false, silent },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const mail = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'FYI: nothing to answer.' })
            yield* Deferred.await(silent.opened)
            // The mail woke a turn and the turn answered: from here only the read report nobody sends would end the follower.
            yield* agentSays(mail.thread ?? '', 'noted')

            return yield* Deferred.isDone(silent.ended)
          }),
        )
        const atClose = yield* Deferred.isDone(silent.ended)
        const soonAfter = Option.isSome(yield* Deferred.await(silent.ended).pipe(Effect.timeoutOption('3 seconds')))

        assert.deepStrictEqual({ whileOpen, atClose, soonAfter }, { whileOpen: false, atClose: true, soonAfter: true })
      }),
    // The file's first test: it loads the whole local runtime cold, over 10 s on a busy host, before its one scripted turn.
    40_000,
  )

  it.live(
    'two scripted agents exchange messages: queued → delivered → read → answered, the answer wakes the asker',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'ask beta' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Ask beta what 2+2 is.' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'alpha', wait: true })

          const [asked] = yield* kernel
            .invoke(agentsRead, { box: 'all', thread: thread.id, limit: 10 })
            .pipe(Effect.map(rows => rows.filter(row => row.replyTo === null)))
          if (asked === undefined) return assert.fail('alpha sent no message')
          assert.deepInclude(asked, {
            from: { id: 'agent:alpha', kind: 'agent' },
            fromThread: thread.id,
            to: 'agent:beta',
            toKind: 'agent',
            agent: 'beta',
            depth: 1,
          })

          const answered = yield* reaches(asked.id, 'answered')
          assert.deepStrictEqual(stamps(answered), [true, true, true, true], 'every state was reached and stamped')
          assert.isTrue((answered.deliveredAt ?? 0) <= (answered.readAt ?? 0) && (answered.readAt ?? 0) <= (answered.answeredAt ?? 0))
          assert.isNotNull(answered.thread)
          assert.notStrictEqual(answered.thread, thread.id, "the question lands in beta's mailbox thread")

          const reply = yield* kernel.invoke(agentsMail, { id: answered.answerId ?? '' })
          assert.deepInclude(reply, {
            from: { id: 'agent:beta', kind: 'agent' },
            to: `thread:${thread.id}`,
            thread: thread.id,
            replyTo: asked.id,
            depth: 2,
            body: '4',
          })
          // The reply steered alpha's thread: the steer's delivered event marks it read.
          const read = yield* reaches(reply.id, 'read')
          assert.isNotNull(read.readAt)

          const summary = yield* agentSays(thread.id, 'beta answered:')
          assert.strictEqual(textOf(summary), 'beta answered: 4')

          const inbox = yield* kernel.invoke(agentsRead, {}).pipe(Effect.provideService(CurrentInvocation, agent('agent:beta', { correlationId: 'none' })))
          assert.deepStrictEqual(
            inbox.map(mail => mail.id),
            [asked.id],
            "beta's inbox holds alpha's question only",
          )
        }),
      ),
    // Boots the local runtime (SQLite) and runs four scripted agent turns.
    15_000,
  )

  it.live(
    'a mail reads the few newest runs of a thread to find its last turn, and more only when background runs hide it',
    () => {
      const read: Array<number> = []

      return session(
        { pingPong: false, runsRead: read },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'many runs' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'FYI: hello.' }] })
          yield* backgroundRuns({ thread: thread.id, name: 'older', count: 10, at: 1 })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'beta', wait: true })
          const send = Effect.gen(function* () {
            read.length = 0
            const mail = yield* kernel.invoke(agentsSend, { to: `thread:${thread.id}`, body: 'FYI: noted.', wake: false })

            // Something else asks for one run now and then; the longest list is this send's.
            return { agent: mail.agent, longest: Math.max(...read) }
          })

          const inFront = yield* send
          yield* backgroundRuns({ thread: thread.id, name: 'newer', count: 6, at: (yield* Clock.currentTimeMillis) + 60_000 })
          const behind = yield* send

          assert.deepStrictEqual({ inFront, behind }, { inFront: { agent: 'beta', longest: 4 }, behind: { agent: 'beta', longest: 17 } })
        }),
      )
    },
    // Boots the local runtime (SQLite) and runs one scripted agent turn.
    15_000,
  )

  it.live(
    "a turn a message started counts against the sender's run tree: the whole conversation is one budget subject",
    () => {
      const calls = { count: 0 }
      return session(
        { pingPong: false, calls, budgets: { maxOutputTokens: 16, budgets: [{ id: 'tree', scope: 'run', metric: 'calls', window: 'run', limit: 100 }] } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'ask beta, on a budget' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'Ask beta what 2+2 is.' }] })
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'alpha', wait: true })
          yield* agentSays(thread.id, 'beta answered:')
          const tree = yield* kernel.invoke(budgetsGet, { id: 'tree' })
          assert.deepStrictEqual(
            tree.statuses.map(status => [status.subject, status.spent]),
            [[first.runId, calls.count]],
            "alpha's turns and beta's mail-started turn are all spent under alpha's first run",
          )
          assert.isAtLeast(calls.count, 5, 'alpha asked (2 calls), beta answered (2), alpha reported (1)')
        }),
      )
    },
    // Boots the local runtime with budgets and runs three scripted turns.
    15_000,
  )

  it.live(
    'the loop guard stops two agents answering each other with nothing new, and records the refusal',
    () =>
      session(
        { pingPong: 'repeat' },
        Effect.gen(function* () {
          const loop = yield* talkUntilRefused
          assert.match(loop.refusal.reason ?? '', /^loop: repeats mail \S+ with nothing new/u)
          assert.deepStrictEqual(loop.hops, [
            [1, 'sent'],
            [2, 'sent'],
            [3, 'sent'],
            [4, 'refused'],
          ])
        }),
      ),
    15_000,
  )

  it.live(
    'two agents saying something new each time talk past maxDepth, up to maxPairDepth',
    () =>
      session(
        { pingPong: 'fresh', mail: { maxDepth: 4, maxPairDepth: 8 } },
        Effect.gen(function* () {
          const loop = yield* talkUntilRefused
          assert.match(loop.refusal.reason ?? '', /^loop: 9 hops between two parties exceed 8/u)
          assert.deepStrictEqual(
            loop.hops,
            [1, 2, 3, 4, 5, 6, 7, 8].map(depth => [depth, 'sent']).concat([[9, 'refused']]),
            'a long two-party conversation is not a loop until maxPairDepth',
          )
        }),
      ),
    20_000,
  )

  it.live(
    'a cycle across three agents stops at maxDepth even when each mail says something new',
    () =>
      session(
        { pingPong: 'cycle', mail: { maxDepth: 4, maxPairDepth: 8 } },
        Effect.gen(function* () {
          const loop = yield* talkUntilRefused
          assert.match(loop.refusal.reason ?? '', /^loop: 5 hops across 4 parties exceed 4/u)
          assert.deepStrictEqual(loop.hops, [
            [1, 'sent'],
            [2, 'sent'],
            [3, 'sent'],
            [4, 'sent'],
            [5, 'refused'],
          ])
        }),
      ),
    15_000,
  )

  it.live(
    'read tracking without a live wake: a wake: false message is read once a turn’s prompt reached it; a person reads by marking the inbox item',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const quiet = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'FYI: the build is green.', wake: false })
          assert.strictEqual(quiet.state, 'delivered')
          assert.notProperty(quiet, 'body', 'the sender is not handed back the text it just wrote')
          const kept = yield* kernel.invoke(agentsMail, { id: quiet.id })
          assert.strictEqual(kept.state, 'delivered', 'no turn has read it yet')
          assert.strictEqual(kept.body, 'FYI: the build is green.', 'a lookup still has the text')
          yield* kernel.invoke(agentRun, { threadId: quiet.thread ?? '', agent: 'beta', wait: true })
          const read = yield* kernel.invoke(agentsMail, { id: quiet.id })
          assert.strictEqual(read.state, 'read', "the step's promptThrough reached the message")
          assert.isNotNull(read.runId)

          const toAlice = yield* kernel.invoke(agentsSend, { to: 'human:alice', body: 'FYI: deploy done.' }).pipe(Effect.provideService(CurrentInvocation, bob))
          assert.deepInclude(toAlice, { toKind: 'human', state: 'delivered' })
          const reading = yield* Effect.forkChild(reaches(toAlice.id, 'read'), { startImmediately: true })
          const items = yield* kernel.invoke(inboxList, {})
          // The row names the message in its notice's subject; the mail keeps no id of its own row.
          const item = items.items.find(entry => entry.notification?.subject.id === toAlice.id)
          assert.isNull(toAlice.messageId)
          if (item === undefined) return assert.fail('the message is not in alice’s inbox')
          assert.strictEqual(item.notification?.kind, 'mail.received')
          yield* kernel.invoke(inboxMarkRead, { ids: [item.id] })
          assert.isNotNull((yield* Fiber.join(reading)).readAt, 'marking the inbox item read reads the message')
        }),
      ),
    // Boots the local runtime and runs one scripted turn.
    15_000,
  )

  it.live(
    'a subagent’s unread count holds the mails no turn has read, and none once a turn read them',
    () =>
      Effect.gen(function* () {
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          { pingPong: false, children },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
            const other = yield* kernel.invoke(threadsCreate, { title: 'nobody wrote to it' })
            yield* Ref.set(children, [child.id, other.id])
            const counts = Effect.map(kernel.invoke(agentChildren, {}), rows => rows.map(row => row.unreadMail))
            const tell = (body: string) => kernel.invoke(agentsSend, { to: `thread:${child.id}`, body, wake: false })

            yield* tell('FYI: one.')
            yield* tell('FYI: two.')
            assert.deepStrictEqual(yield* counts, [2, 0])
            yield* kernel.invoke(agentRun, { threadId: child.id, agent: 'beta', wait: true })
            assert.deepStrictEqual(yield* counts, [0, 0], 'the turn read both')
            yield* tell('FYI: three.')
            assert.deepStrictEqual(yield* counts, [1, 0])
          }),
        )
      }),
    // Boots the local runtime and runs one scripted turn.
    15_000,
  )

  /** What a turn posts: its own message, which says how far its prompt reached. */
  const turnPosts = (thread: string, promptThrough: number) =>
    Effect.flatMap(Kernel, kernel =>
      kernel
        .invoke(messagesSend, {
          thread,
          parts: [
            { _tag: 'Extension', kind: 'agent.step', data: { runId: 'run-1', step: 1, promptThrough } },
            { _tag: 'Text', text: 'working' },
          ],
        })
        .pipe(Effect.provideService(CurrentInvocation, agent('agent:beta', { correlationId: 'run-1' }))),
    )

  it.live(
    'the unread count of 40 subagents reads no message',
    () =>
      Effect.gen(function* () {
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        const reads = yield* Ref.make(0)
        yield* session(
          { pingPong: false, children, reads },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threads = yield* Effect.forEach(Array.from({ length: 40 }), (_, index) => kernel.invoke(threadsCreate, { title: `child ${index}` }))
            yield* Ref.set(
              children,
              threads.map(thread => thread.id),
            )
            yield* Effect.forEach(threads, thread => kernel.invoke(agentsSend, { to: `thread:${thread.id}`, body: 'FYI: one.', wake: false }), {
              discard: true,
            })
            // The first one's turn read its mail.
            yield* turnPosts(threads[0]?.id ?? '', 1)

            yield* Ref.set(reads, 0)
            const rows = yield* kernel.invoke(agentChildren, {})
            assert.deepStrictEqual(
              rows.map(row => row.unreadMail),
              threads.map((_, index) => (index === 0 ? 0 : 1)),
            )
            assert.strictEqual(yield* Ref.get(reads), 0, 'until 2026-12-25: up to 500 messages of each, one thread after another')
          }),
        )
      }),
    // Boots the local runtime and writes 40 threads.
    15_000,
  )

  it.live(
    'a mail that arrives while a turn writes 500 more messages is read by the next turn',
    () =>
      Effect.gen(function* () {
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        yield* session(
          { pingPong: false, children },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
            yield* Ref.set(children, [child.id])
            const unread = Effect.map(kernel.invoke(agentChildren, {}), rows => rows[0]?.unreadMail)
            const sent = yield* kernel.invoke(agentsSend, { to: `thread:${child.id}`, body: 'FYI: one.', wake: false })
            // The turn that runs started before the mail: its prompt never held it.
            yield* Effect.forEach(Array.from({ length: 501 }), () => turnPosts(child.id, 0), { discard: true })
            assert.strictEqual(yield* unread, 1)

            yield* turnPosts(child.id, 1)
            assert.strictEqual(yield* unread, 0)
            assert.deepInclude(yield* kernel.invoke(agentsMail, { id: sent.id }), { state: 'read', runId: 'run-1' })
          }),
        )
      }),
    // Boots the local runtime and writes 500 messages.
    15_000,
  )

  it.live(
    'mail from before the read record was kept is looked up once',
    () =>
      Effect.gen(function* () {
        const children = yield* Ref.make<ReadonlyArray<string>>([])
        const reads = yield* Ref.make(0)
        yield* session(
          { pingPong: false, children, reads },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const sql = yield* SqlClient.SqlClient
            const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
            yield* Ref.set(children, [child.id])
            yield* kernel.invoke(agentsSend, { to: `thread:${child.id}`, body: 'FYI: one.', wake: false })
            yield* turnPosts(child.id, 0)
            // As the migration finds it: the turn read the mail and only its message says so.
            yield* sql`UPDATE messages SET parts = replace(parts, '"promptThrough":0', '"promptThrough":1') WHERE thread_id = ${child.id}`
            yield* sql`UPDATE agent_mail_read_through SET through = NULL, run_id = NULL, at = NULL WHERE thread = ${child.id}`

            yield* Ref.set(reads, 0)
            const unread = Effect.map(kernel.invoke(agentChildren, {}), rows => rows[0]?.unreadMail)
            assert.deepStrictEqual([yield* unread, yield* unread], [0, 0])
            assert.strictEqual(yield* Ref.get(reads), 1)
          }),
        )
      }),
    15_000,
  )

  it.live(
    'mail an agent sends a person is kept in agent mail and never rings their inbox',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const byAgent = yield* kernel
            .invoke(agentsSend, { to: 'human:alice', body: 'FYI: deploy done.' })
            .pipe(Effect.provideService(CurrentInvocation, agent('agent:beta', { correlationId: 'none' })))
          assert.deepInclude(byAgent, { toKind: 'human', state: 'delivered' })
          assert.deepStrictEqual((yield* kernel.invoke(inboxList, { status: 'all' })).items, [])
        }),
      ),
    // Boots the local runtime; nothing scripted runs.
    15_000,
  )

  it.live(
    'a bulk read settles only the mail it read: a snoozed message stays unread until its own markRead',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fromBeta = (body: string) => kernel.invoke(agentsSend, { to: 'human:alice', body }).pipe(Effect.provideService(CurrentInvocation, bob))
          const shown = yield* fromBeta('FYI: the build is green.')
          const sleeping = yield* fromBeta('FYI: the deploy is done.')
          const items = (yield* kernel.invoke(inboxList, {})).items
          const itemOf = (mail: SentMail) => items.find(entry => entry.notification?.subject.id === mail.id)
          const shownItem = itemOf(shown)
          const sleepingItem = itemOf(sleeping)
          if (shownItem === undefined || sleepingItem === undefined) return assert.fail('both messages are in alice’s inbox')
          yield* kernel.invoke(inboxSnooze, {
            ids: [sleepingItem.id],
            snooze: { _tag: 'Until', at: (yield* Clock.currentTimeMillis) + 3_600_000 },
          })

          const reading = yield* Effect.forkChild(reaches(shown.id, 'read'), { startImmediately: true })
          const marked = yield* kernel.invoke(inboxMarkAllRead, {})
          assert.strictEqual(marked.marked, 1, 'the bulk read changed the one row it could see')
          assert.isNotNull((yield* Fiber.join(reading)).readAt)

          const waiting = yield* kernel.invoke(agentsMail, { id: sleeping.id })
          assert.strictEqual(waiting.state, 'delivered', 'the snoozed notice was not read by the bulk read')
          assert.isNull(waiting.readAt)

          const settling = yield* Effect.forkChild(reaches(sleeping.id, 'read'), { startImmediately: true })
          yield* kernel.invoke(inboxMarkRead, { ids: [sleepingItem.id] })
          assert.isNotNull((yield* Fiber.join(settling)).readAt, 'the snoozed item’s own markRead reads its message')
        }),
      ),
    // Boots the local runtime; nothing scripted runs.
    15_000,
  )

  it.live(
    'a committed read settles a message only for its own recipient and only from this plugin’s own notice',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sent = yield* kernel
            .invoke(agentsSend, { to: 'human:alice', body: 'FYI: only alice reads this.' })
            .pipe(Effect.provideService(CurrentInvocation, bob))
          const notice = (yield* kernel.invoke(inboxList, {})).items.find(entry => entry.notification?.subject.id === sent.id)
          if (notice === undefined) return assert.fail('the notice is not in alice’s inbox')
          const provenance = { producer: 'agent-mail', kind: 'mail.received', kindVersion: 1, subject: { kind: 'mail', id: sent.id } }
          const receipts = (input: { readonly participant: typeof notice.participant; readonly producer: string; readonly at: number }) =>
            kernel.invoke(inboxReadCommitted, {
              receipts: [
                {
                  item: notice.id,
                  participant: input.participant,
                  readAt: input.at,
                  notice: { ...provenance, producer: input.producer },
                },
              ],
            })

          // Another person's receipt names the same row: the mail is alice's, so bob reading it settles nothing.
          yield* receipts({ participant: { id: 'bob', kind: 'human', installation: null }, producer: 'agent-mail', at: yield* Clock.currentTimeMillis })
          assert.strictEqual((yield* kernel.invoke(agentsMail, { id: sent.id })).state, 'delivered', 'a stranger’s read is not the recipient’s')

          // Another producer's `mail` subject is a different fact, however it is worded.
          yield* receipts({ participant: notice.participant, producer: 'someone-else', at: yield* Clock.currentTimeMillis })
          assert.strictEqual((yield* kernel.invoke(agentsMail, { id: sent.id })).state, 'delivered', 'a foreign mail subject forges nothing')

          // The row's own markRead settles it, through the same signal the forged receipts used.
          assert.strictEqual((yield* kernel.invoke(inboxMarkRead, { ids: [notice.id] })).marked, 1)
          const read = yield* kernel.invoke(agentsMail, { id: sent.id })
          assert.strictEqual(read.state, 'read')
          assert.isNotNull(read.readAt)

          // A repeated receipt of the same read changes nothing: the state machine is idempotent, not restamped.
          yield* receipts({ participant: notice.participant, producer: 'agent-mail', at: (read.readAt ?? 0) + 1_000 })
          assert.strictEqual((yield* kernel.invoke(agentsMail, { id: sent.id })).readAt, read.readAt, 'a repeated receipt is a no-op')
        }),
      ),
    // Boots the local runtime; nothing scripted runs.
    15_000,
  )

  it.live(
    'a read that lands while the notice is published but before the message is delivered is kept, and settles once',
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        return yield* session(
          { pingPong: false, notice: { entered, release, refuse: false } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const sending = yield* Effect.forkChild(
              kernel.invoke(agentsSend, { to: 'human:alice', body: 'FYI: sent while you were reading' }).pipe(Effect.provideService(CurrentInvocation, bob)),
              { startImmediately: true },
            )
            // The notice is committed and the message is still queued: this is the window the two paths race in.
            yield* Deferred.await(entered)
            const notice = (yield* kernel.invoke(inboxList, {})).items.find(entry => entry.notification?.kind === 'mail.received')
            if (notice === undefined) return assert.fail('the notice is not in alice’s inbox')
            const mailId = notice.notification?.subject.id ?? ''
            yield* kernel.invoke(inboxMarkRead, { ids: [notice.id] })

            const queued = yield* kernel.invoke(agentsMail, { id: mailId })
            assert.strictEqual(queued.state, 'queued', 'the read did not wait for delivery')
            assert.isNotNull(queued.readAt, 'the read is kept on the queued message instead of being lost')

            yield* Deferred.succeed(release, undefined)
            const sent = yield* Fiber.join(sending)
            assert.strictEqual(sent.state, 'read', 'delivery kept the read that came first')
            const settled = yield* kernel.invoke(agentsMail, { id: sent.id })
            assert.strictEqual(settled.readAt, sent.readAt, 'the read was applied once, not restamped')
          }),
        )
      }),
    // Boots the local runtime and delivers one message to a person.
    15_000,
  )

  it.live(
    'a notice the receiver refused is recorded as failed, never reported as delivered',
    () =>
      Effect.gen(function* () {
        const entered = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        return yield* session(
          { pingPong: false, notice: { entered, release, refuse: true } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const sent = yield* kernel
              .invoke(agentsSend, { to: 'human:alice', body: 'FYI: nobody will read this' })
              .pipe(Effect.provideService(CurrentInvocation, bob))
            assert.strictEqual(sent.state, 'failed', 'a refused notice is not a delivery')
            assert.include(sent.reason ?? '', 'unavailable', 'the refusal names why the notice was not stored')
            assert.deepStrictEqual((yield* kernel.invoke(inboxList, {})).items, [], 'nothing reached the inbox')
            assert.strictEqual((yield* kernel.invoke(agentsMail, { id: sent.id })).state, 'failed', 'the recorded row agrees')
          }),
        )
      }),
    // Boots the local runtime; nothing scripted runs.
    15_000,
  )

  it.live(
    'a sender over the rate limit is refused with a hint; an unknown agent is refused before anything is recorded',
    () =>
      session(
        { pingPong: false, mail: { rateLimit: { max: 2, perSeconds: 3_600 } } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const send = (body: string) => kernel.invoke(agentsSend, { to: 'agent:beta', body, wake: false })
          yield* send('one')
          yield* send('two')
          const third = yield* Effect.flip(send('three'))
          assert.strictEqual(third._tag, 'MailRefused')
          assert.deepInclude(third, { reason: 'rateLimited' })
          const posted = yield* kernel.invoke(agentsRead, { box: 'out' })
          assert.deepStrictEqual(
            posted.map(mail => [mail.body, mail.state]),
            [
              ['three', 'refused'],
              ['two', 'delivered'],
              ['one', 'delivered'],
            ],
          )
          const unknown = yield* Effect.flip(kernel.invoke(agentsSend, { to: 'agent:nobody', body: 'hello' }))
          assert.deepInclude(unknown, { _tag: 'MailRefused', reason: 'unknownRecipient' })

          const panels = Schema.decodeUnknownSync(Schema.Array(Schema.Struct({ _tag: Schema.String, id: Schema.String })))(
            yield* kernel.invokeEncoded('ui.contributions', {}),
          )
          assert.deepInclude(panels, { _tag: 'PanelKind', id: 'agent-mail.messages' }, 'the web panel is a layout contribution')
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )
  // Replays the week's refused calls: ids copied from a list that shows their first 8 characters.
  for (const ran of [true, false])
    it.live(
      `a message sent while the server hands over is read once the next server starts turns, and is posted once (${ran ? 'the agent worked before' : 'its first message'})`,
      () => {
        const gate: Gate = { on: false, by: drainGateContribution, reason: 'this server handed its port over' }

        return session(
          { pingPong: false, gate },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            if (ran) {
              const first = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'What is 1+1?' })
              yield* reaches(first.id, 'answered')
              // Its turn is over, so the next message needs a new one: that is the turn the server refuses.
              yield* kernel
                .invoke(runsList, { threadId: first.thread ?? '', limit: 20 })
                .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: runs => runs.length > 0 && runs.every(run => run.state === 'completed') }))
            }
            gate.on = true
            const sent = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'What is 2+2?' })
            assert.strictEqual(sent.state, 'delivered', 'the message is in the thread, and the sender is told so')
            const thread = sent.thread ?? ''
            const [row] = yield* kernel.invoke(agentQueueList, { threadId: thread }).pipe(
              Effect.map(found => found.messages),
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: rows => rows.some(entry => entry.retryAt !== null) }),
            )
            assert.isTrue(row?.posted, 'the queue holds only the turn')
            assert.include(row?.error ?? '', 'restarting')

            gate.on = false
            yield* reaches(sent.id, 'answered')
            const { messages } = yield* kernel.invoke(messagesList, { thread, limit: 100 })
            assert.lengthOf(
              messages.filter(message => textOf(message).startsWith(`Message ${sent.id} from`)),
              1,
              'posted once',
            )
          }),
        )
      },
      // Boots the local runtime and runs up to two scripted turns.
      15_000,
    )

  it.live(
    'a message a guard refused names that guard’s reason and its own next step',
    () => {
      const gate: Gate = { on: true, by: 'agent-mail-test-guard/closed', reason: 'no new turns after 18:00' }

      return session(
        { pingPong: false, gate },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const error = yield* Effect.flip(kernel.invoke(agentsSend, { to: 'agent:beta', body: 'What is 2+2?' }))
          assert.deepInclude(error, { _tag: 'MailRefused', reason: 'notAllowed' })
          assert.include(error._tag === 'MailRefused' ? error.message : '', 'no new turns after 18:00')
        }),
      )
    },
    // Boots the local runtime; nothing scripted runs.
    15_000,
  )

  it.live(
    'a shortened id: reading, answering and sending to a thread take it, and the answer shows the whole id and the title',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          const mail = yield* kernel.invoke(agentsSend, { to: `thread:${thread.id}`, body: 'report', wake: false })
          const short = mail.id.slice(0, 8)
          assert.strictEqual((yield* kernel.invoke(agentsMail, { id: short })).id, mail.id)

          const sent = yield* kernel.invoke(agentsSend, { to: `thread:${thread.id.slice(0, 8)}`, body: 'second report', wake: false })
          assert.deepInclude(sent, { to: `thread:${thread.id}`, thread: thread.id, title: 'coordinator' })
          const reply = yield* kernel.invoke(agentsSend, { replyTo: short, to: `thread:${thread.id}`, body: 'answer', wake: false })
          assert.strictEqual(reply.replyTo, mail.id)

          const tooShort = yield* Effect.flip(kernel.invoke(agentsSend, { to: `thread:${thread.id.slice(0, 7)}`, body: 'report', wake: false }))
          assert.deepInclude(tooShort, { _tag: 'MailRefused', reason: 'unknownRecipient' })
          const noMail = yield* Effect.flip(kernel.invoke(agentsSend, { replyTo: mail.id.slice(0, 7), body: 'answer', wake: false }))
          assert.strictEqual(noMail._tag, 'MailNotFound')
          const nowhere = yield* Effect.flip(kernel.invoke(agentsSend, { to: 'thread:no-such-thread', body: 'report', wake: false }))
          assert.deepInclude(nowhere, { _tag: 'MailRefused', reason: 'unknownRecipient' })

          const kept = yield* kernel.invoke(agentsRead, { box: 'all', limit: 10 })
          assert.deepStrictEqual(
            kept.map(row => row.id),
            [reply.id, sent.id, mail.id],
            'a refused address leaves no message behind',
          )
          const relayed = {
            participant: { id: 'bob', kind: 'human', onBehalfOf: { id: 'alice', kind: 'human' } },
            scope: {},
            correlationId: 'relayed',
          } as const
          assert.deepStrictEqual(
            yield* kernel.invoke(agentsRead, { box: 'all', limit: 10 }).pipe(withInvocation(relayed)),
            [],
            'someone acting for a person reads only their own',
          )
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )
  // Each mail a page's text names asked for itself: a long thread sent up to 12 `agents.mail` before anyone scrolled.
  it.live(
    'several messages are read at once: each under the id it was asked by, and one that names none, several or a hidden one leaves the others',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          const send = (body: string) => kernel.invoke(agentsSend, { to: `thread:${thread.id}`, body, wake: false })
          const first = yield* send('first')
          const second = yield* send('second')
          // Two ids that start alike: their common start names both, so neither may answer to it.
          const sql = yield* SqlClient.SqlClient
          yield* Effect.forEach(['twins-ab1', 'twins-ab2'], id => sql`UPDATE agent_mail SET id = ${id} WHERE id = ${id === 'twins-ab1' ? first.id : second.id}`)
          const third = yield* send('third')
          const short = third.id.slice(0, 8)

          const read = yield* kernel.invoke(agentsRead, { ids: ['twins-ab2', 'twins-ab', 'no-such-mail', short, 'twins-ab1', third.id] })
          assert.deepStrictEqual(
            read.map(mail => [mail.ref, mail.id, mail.body]),
            [
              ['twins-ab2', 'twins-ab2', 'second'],
              [short, third.id, 'third'],
              ['twins-ab1', 'twins-ab1', 'first'],
              [third.id, third.id, 'third'],
            ],
          )

          // A peer's agent reads the same ids: it neither sent nor received one, so it learns of none.
          const peer = yield* kernel
            .invoke(agentsRead, { ids: ['twins-ab1', third.id] })
            .pipe(withInvocation({ participant: { id: 'did:key:peer', kind: 'agent', installation: 'did:key:other' }, scope: {}, correlationId: 'peer' }))
          assert.deepStrictEqual(peer, [])
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )
  it.live(
    'the rate limit counts each sending thread apart; a refused report reaches its recipient once as a notice',
    () =>
      session(
        { pingPong: false, mail: { rateLimit: { max: 2, perSeconds: 3_600 } } },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parent = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          const first = yield* kernel.invoke(threadsCreate, { title: 'child one' })
          const second = yield* kernel.invoke(threadsCreate, { title: 'child two' })
          // Every Claude Code child calls in through the same MCP identity: only its thread tells them apart.
          const report = (child: string, body: string) =>
            kernel
              .invoke(agentsSend, { to: `thread:${parent.id}`, body, wake: false })
              .pipe(Effect.provideService(CurrentInvocation, agent('mcp:claude-code', { correlationId: `${child}-${body}`, scope: { thread: child } })))
          yield* report(first.id, 'one: started')
          yield* report(first.id, 'one: halfway')
          yield* report(second.id, 'two: started')
          yield* report(second.id, 'two: halfway')
          const over = yield* Effect.flip(report(first.id, 'one: done, tests green'))
          assert.deepInclude(over, { _tag: 'MailRefused', reason: 'rateLimited' })
          assert.include(over.hint, parent.id, 'the sender is told its recipient heard of the refusal')
          yield* Effect.flip(report(first.id, 'one: done, again'))

          const posted = (yield* kernel.invoke(messagesList, { thread: parent.id })).messages.map(textOf)
          const notices = posted.filter(text => text.includes('rate limit'))
          assert.strictEqual(notices.length, 1, 'one notice per sending thread and window, not one per refusal')
          assert.include(notices[0], first.id, 'the notice names the sending thread')
          assert.include(notices[0], 'one: done, tests green', 'the notice carries the refused body')
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )
  it.live(
    'by default only a burst is refused: a child reporting all along is never stopped, thirty mails in a minute are',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const parent = yield* kernel.invoke(threadsCreate, { title: 'coordinator' })
          const child = yield* kernel.invoke(threadsCreate, { title: 'child' })
          const report = (n: number) =>
            kernel
              .invoke(agentsSend, { to: `thread:${parent.id}`, body: `progress ${n}`, wake: false })
              .pipe(Effect.provideService(CurrentInvocation, agent('mcp:claude-code', { correlationId: `report-${n}`, scope: { thread: child.id } })))
          const sent = yield* Effect.forEach(
            Array.from({ length: 30 }, (_, n) => n + 1),
            report,
          )
          assert.deepStrictEqual(new Set(sent.map(mail => mail.state)), new Set(['delivered']), 'thirty reports in a row all arrive')
          const burst = yield* Effect.flip(report(31))
          assert.deepInclude(burst, { _tag: 'MailRefused', reason: 'rateLimited' })
          assert.include(burst.message, 'in the last 60 seconds', 'the window is a burst, not an hour')
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )
  it.live(
    'a local message cannot carry a reply address: a peer’s reply channel is refused with a hint',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const refused = yield* Effect.flip(
            kernel.invoke(agentsSend, {
              to: 'agent:beta',
              body: 'local',
              reply: { thread: 'notre://did/thread/x', invitation: {}, mail: 'm', depth: 1 },
            }),
          )
          assert.deepInclude(refused, { _tag: 'MailRefused', reason: 'notAllowed' })
          assert.include(refused.hint, 'replyTo', 'the hint says what a local send does instead')
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )

  it.live(
    'one mail takes at most three answers: a fourth is refused and recorded, so a peer cannot flood the mailbox thread',
    () =>
      session(
        { pingPong: false },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const asked = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'flood me' })
          // A peer installation's agent answers: a foreign participant, as a pushed answer arrives.
          const asPeer = (n: number) =>
            withInvocation({
              participant: { id: `did:key:peer${n}`, kind: 'agent' as const, installation: 'did:key:other' },
              scope: {},
              correlationId: `peer-${n}`,
            })
          const answer = (n: number) => kernel.invoke(agentsSend, { replyTo: asked.id, body: `answer ${n}` }).pipe(asPeer(n))
          yield* Effect.forEach([1, 2, 3], answer, { discard: true })
          const fourth = yield* Effect.flip(answer(4))
          assert.deepInclude(fourth, { _tag: 'MailRefused', reason: 'notAllowed' })
          assert.include(fourth.message, '3 answers')
          const answers = (yield* kernel.invoke(agentsRead, { box: 'all', limit: 20 })).filter(mail => mail.replyTo === asked.id)
          // Newest first, and the row order breaks a same-millisecond tie: the four answers share `createdAt`, so the
          // refused fourth answer is the first row because it was written last (store.test.ts).
          assert.strictEqual(answers[0]?.body, 'answer 4', 'the refused fourth answer is newest')
          assert.deepStrictEqual(answers.map(mail => mail.body).toSorted(), ['answer 1', 'answer 2', 'answer 3', 'answer 4'])
          assert.include(
            answers.map(mail => `${mail.body}:${mail.state}`),
            'answer 4:refused',
            'only the fourth is refused; the three before it are delivered',
          )
          assert.isTrue(
            answers.filter(mail => mail.state === 'delivered').every(mail => mail.body !== 'answer 4'),
            'no other answer is refused',
          )
        }),
      ),
    // Boots the local runtime (SQLite).
    15_000,
  )

  it.live(
    'a mail that waits in the thread’s queue says queued until its message is posted, then delivered and read',
    () => {
      const steers: Steers = { thread: null }
      const children = Ref.makeUnsafe<ReadonlyArray<string>>([])

      return session(
        { pingPong: false, steers, children },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const first = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'FYI: one' })
          yield* reaches(first.id, 'read')
          const thread = first.thread
          if (thread === null) return assert.fail('the first mail was posted to beta’s mailbox thread')
          yield* agentSays(thread, 'noted')
          // Paused, so the queue holds the message for as long as this test reads it.
          yield* kernel.invoke(agentQueuePause, { threadId: thread })
          steers.thread = thread
          yield* Ref.set(children, [thread])

          const sent = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'FYI: two' })
          assert.lengthOf((yield* kernel.invoke(agentQueueList, { threadId: thread })).messages, 1, 'the message waits in the queue')
          assert.deepInclude(sent, { state: 'queued', thread, messageId: null, deliveredAt: null }, 'nothing is posted, so nothing is delivered')
          assert.strictEqual((yield* kernel.invoke(agentsMail, { id: sent.id })).state, 'queued', 'reading it again changes nothing')
          // Work item p7hq4mxd: mail left in the queue by a stopped turn is seen by the coordinator that sent it.
          const [child] = yield* kernel.invoke(agentChildren, {})
          assert.strictEqual(child?.unreadMail, 1, 'a mail in the queue counts as not read')

          yield* kernel.invoke(agentQueueResume, { threadId: thread })
          // The queue posts after the resume returned; the test's own limit bounds the wait.
          const settled = yield* kernel
            .invoke(agentsMail, { id: sent.id })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: mail => mail.state !== 'queued' }))
          const { messages } = yield* kernel.invoke(messagesList, { thread, limit: 200 })
          const post = messages.find(message => textOf(message).includes('FYI: two'))
          assert.include(['delivered', 'read'], settled.state)
          assert.strictEqual(settled.messageId, post?.id)
          assert.strictEqual(settled.deliveredAt, post?.at, 'delivered when its message was posted, not when it was sent')
        }),
      )
    },
    // Boots the local runtime (SQLite, every built-in).
    15_000,
  )
  describe('wake advice', () => {
    /** One mail to beta with `wake` left to the plugin: whether a turn started, and what the judge read. */
    const mailBeta = (input: { readonly verdict: string; readonly mail: AgentMailOptions; readonly wake?: boolean }) =>
      Effect.gen(function* () {
        const asked = yield* Ref.make<ReadonlyArray<string>>([])
        const sent = yield* session(
          { pingPong: false, mail: input.mail, judge: { asked, verdict: input.verdict } },
          Effect.gen(function* () {
            const kernel = yield* Kernel

            return yield* kernel.invoke(agentsSend, {
              to: 'agent:beta',
              body: 'FYI: the nightly build is green again.',
              ...(input.wake === undefined ? {} : { wake: input.wake }),
            })
          }),
        )

        return { sent, asked: yield* Ref.get(asked) }
      })

    it.live(
      'off (the default) wakes the recipient and asks no judge',
      () =>
        Effect.gen(function* () {
          const { sent, asked } = yield* mailBeta({ verdict: 'fail', mail: {} })
          assert.isNotNull(sent.runId, 'a mail wakes its recipient by default')
          assert.lengthOf(asked, 0)
        }),
      15_000,
    )

    it.live(
      'a judge that reads FYI posts the mail without starting a turn',
      () =>
        Effect.gen(function* () {
          const { sent, asked } = yield* mailBeta({ verdict: 'fail', mail: { wakeAdvice: 'decide' } })
          assert.strictEqual(sent.state, 'delivered', 'FYI mail is still delivered, never dropped')
          assert.isNull(sent.runId, 'no turn started for FYI mail')
          assert.lengthOf(asked, 1)
          assert.include(asked[0] ?? '', 'the nightly build is green again', 'the judge reads the body')
        }),
      15_000,
    )

    it.live(
      'a judge that reads an ask wakes the recipient',
      () =>
        Effect.gen(function* () {
          const { sent, asked } = yield* mailBeta({ verdict: 'pass', mail: { wakeAdvice: 'decide' } })
          assert.isNotNull(sent.runId)
          assert.lengthOf(asked, 1)
        }),
      15_000,
    )

    it.live(
      'a sender that says wake keeps it, and an abstaining judge wakes too',
      () =>
        Effect.gen(function* () {
          const explicit = yield* mailBeta({ verdict: 'fail', mail: { wakeAdvice: 'decide' }, wake: true })
          assert.isNotNull(explicit.sent.runId, 'an explicit wake is the sender’s call')
          assert.lengthOf(explicit.asked, 0, 'and is never put to a judge')
          const abstained = yield* mailBeta({ verdict: 'not sure', mail: { wakeAdvice: 'decide' } })
          assert.isNotNull(abstained.sent.runId, 'an unreadable answer keeps the default wake')
          assert.lengthOf(abstained.asked, 1)
        }),
      30_000,
    )

    it.live(
      'the posted mail ends with the line that says a thanks or a plain status goes with wake false',
      () =>
        Effect.gen(function* () {
          const posted = yield* session(
            { pingPong: false, mail: {} },
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const sent = yield* kernel.invoke(agentsSend, { to: 'agent:beta', body: 'Thanks, landed.' })
              assert.strictEqual(sent.state, 'delivered', 'the mail is posted to the recipient’s thread')
              const { messages } = yield* kernel.invoke(messagesList, { thread: sent.thread ?? '', limit: 100 })

              return messages.find(message => message.id === sent.messageId)
            }),
          )
          if (posted === undefined) return assert.fail('the mail was posted to the recipient’s thread')
          const last = textOf(posted).split('\n').at(-1) ?? ''
          assert.match(last, /^Answer it with agents_send \{ .*\}\. A thanks or a plain status goes with "wake": false\.$/u)
        }),
      15_000,
    )
  })
})
