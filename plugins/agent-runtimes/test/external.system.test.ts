import { assert, describe } from '@effect/vitest'
import { agentEvents, agentInterrupt, agentRun, agentsGet, agentSteer, agentsList, isAgentProgress } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueList } from '@notrecode/agent-loop/queue'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { inboxList } from '@notrecode/inbox/contracts'
import { usageRequests, usageThread } from '@notrecode/usage/contracts'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { JournalError, runsApprove, runsDriving, runsGet, runsList, runsRecover, runsStart, runsWatch } from '@notrecode/runs'
import { runsBody } from '@notrecode/runs/contracts'
import { approvalsPlugin } from '@notrecode/tools-core'
import {
  interruptPartKind,
  messagesList,
  messagesSend,
  messagesWatch,
  type Message,
  threadsArchive,
  threadsCreate,
  threadsModel,
} from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, FileSystem, Option, Schedule, Schema, Stream } from 'effect'
import { ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import { ExternalThreadHistory } from '../src/history.ts'
import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import { agentOscKind } from '../src/notification.ts'
import {
  accountIn,
  findPart,
  firstBootInSetup,
  live,
  messagesOf,
  scratch,
  session,
  sessionMarkers,
  spawns,
  textOf,
  threadWith,
  withSession,
} from './harness.ts'

const claudeTurnKind = 'agent.external.claude-code'

/**
 * Holds the first `runs.start` of one agent kind before the journal records the row, so a second caller can arrive while
 * the turn is claimed and its run does not exist yet. The rest of the runs of that kind start normally.
 */
const heldFirstStart = (options: { readonly kind: string; readonly entered: Deferred.Deferred<string>; readonly release: Deferred.Deferred<void> }) => {
  let held = false
  return definePlugin({
    id: 'test-held-first-start',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).around({
        name: 'hold-first-start',
        wrap: next => input => {
          if (input.kind !== options.kind || held) return next(input)
          held = true
          return Effect.gen(function* () {
            yield* Deferred.succeed(options.entered, input.runId ?? 'unnamed')
            yield* Deferred.await(options.release)
            return yield* next(input)
          })
        },
      }),
    ]),
  })
}

/** Refuses the first `runs.start` of one agent kind with a typed journal error, before any row exists. */
const refusedFirstStart = (kind: string) => {
  let refused = false
  return definePlugin({
    id: 'test-refused-first-start',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).around({
        name: 'refuse-first-start',
        wrap: next => input => {
          if (input.kind !== kind || refused) return next(input)
          refused = true
          return Effect.fail(new JournalError({ operation: 'runs.start', message: 'the journal is closed', hint: 'Retry once it is writable.' }))
        },
      }),
    ]),
  })
}

/** Refuses every `runs.start` while `draining.on` holds, as the drain gate of a handed-off `notre serve` does. */
const drainGate = (draining: { on: boolean }) =>
  definePlugin({
    id: 'test-drain-gate',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(runsStart).admit({
        name: 'handed-off',
        guard: () => Effect.succeed(draining.on ? Verdict.deny('this server handed its port to a successor and starts no new run') : Verdict.allow),
      }),
    ]),
  })

/**
 * Records each `messages.list` read as it is asked: a recovery pass over a thread with nothing unread reads only past the
 * turn's prompt. `followedUp[n]` completes once the read a settled turn's own follow-up makes (the thread's newest page)
 * is recorded, for the n-th turn that settled: it runs beside the settled row, so a test that only waits for the row can
 * still meet it later.
 */
const messageReads = (reads: Array<typeof messagesList.input.Type>, followedUp: ReadonlyArray<Deferred.Deferred<void>> = []) => {
  let ended = 0
  return definePlugin({
    id: 'test-message-reads',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesList).around({
        name: 'record',
        wrap: next => input =>
          Effect.suspend(() => {
            reads.push(input)
            const followed = input.order === 'desc' ? followedUp[ended - 1] : undefined

            return followed === undefined ? next(input) : Effect.andThen(Deferred.succeed(followed, undefined), next(input))
          }),
      }),
      // The turn's body ends before its run settles, and the follow-up reads only after that.
      contribute(runsBody).around({
        name: 'count-ended',
        wrap: next => input =>
          Effect.ensuring(
            next(input),
            Effect.sync(() => {
              if (input.kind === claudeTurnKind) ended += 1
            }),
          ),
      }),
    ]),
  })
}

/** The thread's turns of this kind once `count` of them exist and every one settled. */
const settledTurns = (threadId: string, count: number) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(runsList, { threadId, kind: claudeTurnKind, limit: 10 }).pipe(
      Effect.repeat({
        schedule: Schedule.spaced('100 millis'),
        until: runs => runs.length >= count && runs.every(run => ['completed', 'failed', 'cancelled'].includes(run.state)),
      }),
      Effect.timeout('20 seconds'),
    ),
  )

/**
 * Whether the hang CLI said it is awake. A watch subscribes after the run starts, so a message the CLI already wrote
 * arrives in its snapshot, not as a delta: a case reads both.
 */
const saysWorking = (messages: ReadonlyArray<Message>) =>
  messages.some(message => message.parts.some(part => part._tag === 'Text' && part.text.includes('working')))

/** How many times the thread's text sent a prompt to a CLI: one per turn that actually spawned one. */
const promptsIn = (text: string) => text.split('prompt:').length - 1

firstBootInSetup()

describe.concurrent('external agent runtimes', () => {
  live(
    'agent.steer on an external run: next-step starts the follow-up turn on the same CLI session',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first task')
          const first = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          const steer = yield* kernel.invoke(agentSteer, { runId: first.runId, text: 'and a follow-up' })
          assert.deepInclude(steer, { delivered: 'new-run', mode: 'next-step' })
          assert.notStrictEqual(steer.runId, first.runId)
          const followUp = yield* kernel.stream(runsWatch, { runId: steer.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
            Stream.runHead,
          )
          assert.isTrue(followUp._tag === 'Some')
          const text = textOf(yield* messagesOf(threadId))
          assert.include(text, 'prompt:and a follow-up resume:sess-1', 'the steering message is the next turn, resuming the CLI session')
        }),
      ),
    spawns(2),
  )

  live(
    'mail to an idle claude-code thread starts the turn that answers it, resuming the CLI session',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first task')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          // agents.send by id: this package does not depend on agent-mail, which the runtime loads as a built-in.
          const sent = Schema.decodeUnknownSync(Schema.Struct({ runId: Schema.NullOr(Schema.String) }))(
            yield* kernel.invokeEncoded('agents.send', { to: `thread:${threadId}`, body: 'a mailed task' }),
          )
          if (sent.runId === null) return yield* Effect.die('the mail started no turn')
          const answered = yield* kernel.stream(runsWatch, { runId: sent.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
            Stream.runHead,
          )
          assert.isTrue(answered._tag === 'Some')
          assert.match(textOf(yield* messagesOf(threadId)), /prompt:Message [^]*a mailed task[^]*resume:sess-1/u)
        }),
      ),
    spawns(2),
  )

  live(
    'a message sent while a claude-code turn runs is stored in the queue, not posted into the turn, and stays listed after the turn is stopped',
    () =>
      withSession('hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          const working = yield* Deferred.make<void>()
          const watch = yield* Effect.forkChild(
            kernel
              .stream(messagesWatch, { thread: threadId })
              .pipe(
                Stream.runForEach(event =>
                  saysWorking(event._tag === 'Delta' ? [event.message] : event.messages) ? Deferred.succeed(working, undefined) : Effect.void,
                ),
              ),
            { startImmediately: true },
          )
          yield* Deferred.await(working)
          yield* Fiber.interrupt(watch)
          const steer = yield* kernel.invoke(agentSteer, { runId: started.runId, text: 'and a follow-up' })
          assert.deepInclude(steer, { runId: started.runId, delivered: 'queued' })
          // `now` would need the CLI to take input mid-turn: the message is queued as the next turn rather than refused.
          const now = yield* kernel.invoke(agentSteer, { runId: started.runId, text: 'right now', mode: 'now' })
          assert.deepInclude(now, { runId: started.runId, delivered: 'queued' })
          const listed = () => Effect.map(kernel.invoke(agentQueueList, { threadId }), found => found.messages.map(message => [message.text, message.state]))
          assert.deepStrictEqual(yield* listed(), [
            ['and a follow-up', 'queued'],
            ['right now', 'queued'],
          ])
          assert.notInclude(textOf(yield* messagesOf(threadId)), 'and a follow-up', 'stored for the next turn, not posted into the running one')
          // A stopped turn sends nothing on its own: the message waits for the person's Send now or Remove.
          yield* kernel.invoke(agentInterrupt, { runId: started.runId })
          yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'cancelled'),
            Stream.runHead,
          )
          assert.deepStrictEqual(yield* listed(), [
            ['and a follow-up', 'queued'],
            ['right now', 'queued'],
          ])
        }),
      ),
    spawns(1),
  )

  for (const elsewhere of [true, false])
    live(
      elsewhere
        ? 'a message for a turn another server drives is queued with the name of that turn, for its server to steer in'
        : 'a message for a turn this server drives without a live CLI is an ordinary queued one',
      () => {
        const added: Array<typeof agentQueueAdd.input.Type> = []
        const plugin = definePlugin({
          id: 'fixture-added',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(agentQueueAdd).around({
              name: 'fixture-added',
              wrap: next => input => Effect.suspend(() => (added.push(input), next(input))),
            }),
            ...(elsewhere ? [contribute(runsDriving).around({ name: 'fixture-elsewhere', wrap: () => () => Effect.succeed({ runIds: [] }) })] : []),
          ]),
        })

        return withSession(
          'hang',
          () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const threadId = yield* threadWith('work forever')
              const { runId } = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
              // Until it runs, a turn waits in line and no server drives it.
              yield* kernel
                .invoke(runsGet, { runId })
                .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: run => run.state === 'running' }), Effect.timeout('5 seconds'))
              const steer = yield* kernel.invoke(agentSteer, { runId, text: 'right now', mode: 'now' })
              assert.deepInclude(steer, { runId, delivered: 'queued', queuedFor: elsewhere ? 'this-turn' : 'next-turn' })
              assert.deepStrictEqual(added, [{ threadId, text: 'right now', ...(elsewhere ? { steers: { runId, mode: 'now' as const } } : {}) }])
              yield* kernel.invoke(agentInterrupt, { runId })
            }),
          { plugins: [plugin] },
        )
      },
      spawns(1),
    )

  live(
    'a claude-code turn says on agent.events that it started, so a page that did not send it shows it running',
    () =>
      withSession('hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const listen = (tag: 'StepStarted' | 'Interrupted') =>
            Effect.forkChild(
              kernel.stream(agentEvents, { threadId }).pipe(
                Stream.filter(isAgentProgress),
                Stream.map(delivery => delivery.event),
                Stream.filter(event => event._tag === tag),
                Stream.runHead,
                Effect.timeout('5 seconds'),
              ),
              { startImmediately: true },
            )
          const started = yield* listen('StepStarted')
          const stopped = yield* listen('Interrupted')
          const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          const step = yield* Fiber.join(started)
          yield* kernel.invoke(agentInterrupt, { runId: run.runId })
          const end = yield* Fiber.join(stopped)
          assert.deepInclude(Option.getOrThrow(step), { runId: run.runId, threadId, step: 1 })
          assert.deepInclude(Option.getOrThrow(end), { runId: run.runId, threadId, state: 'cancelled' })
          // A page that created the thread opens its watch only now: from where agent.run says the turn began, it misses nothing.
          assert.isDefined(run.eventsFrom)
          const replayed = yield* kernel
            .stream(agentEvents, { threadId, after: run.eventsFrom ?? 0 })
            .pipe(Stream.filter(isAgentProgress), Stream.runHead, Effect.timeout('5 seconds'))
          assert.deepStrictEqual(Option.getOrThrow(replayed).event, Option.getOrThrow(step), 'the turn is read from its first event')
          const messages = yield* messagesOf(threadId)
          assert.isTrue(messages.some(message => message.parts.some(part => part._tag === 'Extension' && part.kind === interruptPartKind)))
          assert.strictEqual(ExternalThreadHistory.lastOwnSeq(messages, 'claude-code'), 0, 'a stop notice did not answer the prompt')
        }),
      ),
    spawns(1),
  )

  live(
    'a terminal notification escape the CLI prints becomes one neutral inbox row for the user, sourced to the agent and thread',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('notify-me when done')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.strictEqual(started.state, 'completed', 'the escape does not break the JSON stream')
          const inbox = yield* kernel.invoke(inboxList, { thread: threadId })
          const row = inbox.items.find(item => item.notification?.kind === agentOscKind.id)
          assert.deepInclude(row, { title: 'Claude Code', body: 'waiting for you', thread: threadId })
          assert.deepStrictEqual(row?.notification?.subject, { kind: 'agent', id: 'claude-code', thread: threadId })
          assert.notInclude(textOf(yield* messagesOf(threadId)), '\u001b')
        }),
      ),
    spawns(1),
  )

  live(
    'runs a CLI in the folder of its own thread when a thread of another folder starts the turn',
    () =>
      withSession(
        'claude',
        dirs =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const fs = yield* FileSystem.FileSystem
            const root = yield* fs.realPath(dirs.workspace)
            const folders = { sender: `${root}/sender`, recipient: `${root}/recipient` }
            yield* Effect.forEach(Object.values(folders), folder => fs.makeDirectory(folder))
            const thread = yield* kernel.invoke(threadsCreate, { title: 'recipient', project: folders.recipient })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'where are you' }] })
            const turn = yield* kernel
              .invoke(agentRun, { threadId: thread.id, agent: 'claude-code', wait: true })
              .pipe(withInvocation({ participant: { id: 'local', kind: 'human' }, scope: { project: folders.sender }, correlationId: 'mail' }))
            assert.strictEqual(turn.state, 'completed')
            assert.include(textOf(yield* messagesOf(thread.id)), `cwd:${folders.recipient}`)
          }),
        { fileTools: true },
      ),
    spawns(1),
  )

  live(
    'runs claude-code in the thread workspace: posts text and tool messages, records usage, stores the session',
    () =>
      withSession('claude', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const threadId = yield* threadWith('read the readme')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.isTrue(started.started)
          assert.strictEqual(started.state, 'completed')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).kind, 'agent.external.claude-code')

          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, 'prompt:read the readme resume:none')
          assert.include(text, 'done')
          // The prompt says its own cwd: the CLI ran in the thread's workspace root, not the harness's.
          const workspace = yield* fs.realPath(dirs.workspace)
          assert.include(text, `cwd:${workspace}`)
          // PWD names that same directory: a CLI reading it (opencode does) must not start in the terminal's directory.
          assert.include(text, `pwd:${dirs.workspace}`)
          assert.deepStrictEqual(findPart(messages, 'ToolCall'), { _tag: 'ToolCall', callId: 'toolu-1', tool: 'Read', input: { path: 'README.md' } })
          assert.deepStrictEqual(findPart(messages, 'ToolResult'), {
            _tag: 'ToolResult',
            callId: 'toolu-1',
            output: { text: 'file body' },
            isError: false,
          })
          assert.deepStrictEqual(sessionMarkers(messages), ['sess-1'])

          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          const group = usage.groups.find(entry => entry.key === threadId)
          assert.deepInclude(group, { calls: 1, inputTokens: 140, cachedTokens: 20, outputTokens: 30, costMicros: 12_000, estimatedCalls: 0 })
          // The Requests log times an external turn as it does a model call: its duration and time to its first part.
          const [request] = (yield* kernel.invoke(usageRequests, { thread: threadId })).requests
          assert.isNumber(request?.durationMs)
          assert.isNumber(request?.ttftMs)
          assert.deepInclude(yield* kernel.invoke(usageThread, { threadId }), { turns: 1, steps: 1 })

          const agents = yield* kernel.invoke(agentsList, {})
          assert.include(
            agents.map(agent => agent.id),
            'claude-code',
          )
          assert.strictEqual((yield* kernel.invoke(agentsGet, { id: 'claude-code' })).model, null)

          // Nothing new waits: the contract tells the caller to post a message instead of spawning a second CLI.
          const empty = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true }))
          assert.strictEqual(empty._tag, 'NothingToRun')
        }),
      ),
    spawns(1),
  )

  live(
    'asks the person before a Write on the run’s approval card, and the answer reaches the CLI that asked',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('write hello')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'waitingApproval'),
              Stream.take(1),
              Stream.runDrain,
            )
            const parked = yield* kernel.invoke(runsGet, { runId: started.runId })
            assert.strictEqual(parked.pendingApproval?.request?.tool, 'Write')
            yield* kernel.invoke(runsApprove, { runId: started.runId })
            yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.take(1),
              Stream.runDrain,
            )
            // The CLI ran in the mode that asks, got `allow` on its stdin, and only then finished its turn.
            assert.include(textOf(yield* messagesOf(threadId)), 'permission:allow mode:default')
          }),
        { plugins: [approvalsPlugin({ defaultMode: 'ask' })] },
      ),
    spawns(1),
  )

  live(
    'a Claude turn that fails under a mode that asks never says a CLI turn cannot ask a person (qs-2026-12-11b C)',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('crash-me')
            const failed = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.strictEqual(failed.state, 'failed')
            const reason = (yield* kernel.invoke(runsGet, { runId: failed.runId })).reason ?? ''
            assert.include(reason, 'fake-claude: crashed')
            assert.include(reason, '"freshSession":true,"wait":true}')
            // Claude asks before a guarded call (its piped permission prompt): its hint never routes the write elsewhere.
            assert.notInclude(reason, 'cannot ask a person')
          }),
        { plugins: [approvalsPlugin({ defaultMode: 'ask' })] },
      ),
    spawns(1),
  )

  live(
    'records a turn whose stream ends with two result lines once: the process ledger, subagent work included',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('background-agent')
          assert.strictEqual((yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })).state, 'completed')
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
          // 12 uncached + 142 648 cache reads + 78 097 cache writes is the whole prompt; 1 911 output is more than the two
          // segments' 479 + 354, because the ledger also counts the subagent.
          assert.deepInclude(
            usage.groups.find(entry => entry.key === threadId),
            { inputTokens: 220_757, cachedTokens: 142_648, outputTokens: 1_911, costMicros: 14_735 },
          )
        }),
      ),
    spawns(1),
  )

  live(
    'a content block of a newer CLI leaves its line’s answer on the thread and is counted as an unhandled line',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('newer-block')
          const run = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.include(textOf(yield* messagesOf(threadId)), 'prompt:newer-block', 'the text beside the unknown block was posted')
          const detail = yield* kernel.invoke(runsGet, { runId: run.runId })
          const output = Schema.decodeUnknownSync(ExternalTurnOutput)(detail.output)
          assert.strictEqual(output.unhandledLines, 1, 'the line with the unknown block is counted, once, where runs.get shows it')
        }),
      ),
    spawns(1),
  )

  live(
    'the thread shows the model the CLI reported, once: a second turn on the same model records no change',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          const report = yield* kernel.invoke(threadsModel, { thread: threadId })
          assert.deepStrictEqual(report.current, { model: 'claude-sonnet-4-5', provider: 'claude-code', effort: null })
          assert.deepStrictEqual(
            report.changes.map(change => [change.reason, change.to.model, change.detail]),
            [['initial', 'claude-sonnet-4-5', null]],
          )
        }),
      ),
    spawns(2),
  )

  live(
    'a turn whose CLI reports no model posts no model change while the thread has one on record (qs-2026-12-11b H)',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'silent-model' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'third' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          const report = yield* kernel.invoke(threadsModel, { thread: threadId })
          assert.deepStrictEqual(report.current, { model: 'claude-sonnet-4-5', provider: 'claude-code', effort: null })
          // Nothing said the model changed, so neither the silent turn nor the one after it records a change.
          assert.deepStrictEqual(
            report.changes.map(change => [change.reason, change.to.model]),
            [['initial', 'claude-sonnet-4-5']],
          )
        }),
      ),
    spawns(3),
  )

  // Owner 2026-12-11: a thread on the `opus` alias logged "claude-opus-5-5 → opus" and back on every warm turn.
  live(
    'a turn whose CLI reports no model records no change from the id its alias resolved to',
    () =>
      Effect.flatMap(scratch, dirs =>
        session(
          { ...dirs, mode: 'claude', runtimeOptions: { model: 'sonnet' } },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first')
            yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'silent-model' }] })
            yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'third' }] })
            yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            const report = yield* kernel.invoke(threadsModel, { thread: threadId })
            assert.deepStrictEqual(report.current, { model: 'claude-sonnet-4-5', provider: 'claude-code', effort: null })
            assert.deepStrictEqual(
              report.changes.map(change => [change.reason, change.from?.model ?? null, change.to.model]),
              [['initial', null, 'claude-sonnet-4-5']],
            )
          }),
        ),
      ),
    spawns(3),
  )

  // Owner 2026-12-11: a message posted as a turn finished joined that turn after it had read its prompt, and nothing
  // answered it until the next message came.
  live(
    'a message that joins a turn after it read its prompt starts the next turn once that one settles',
    () =>
      withSession('claude', dirs =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const fs = yield* FileSystem.FileSystem
          const gate = `${dirs.workspace}/gate`
          const threadId = yield* threadWith(`first wait-for:${gate}`)
          const first = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          yield* fs.exists(`${gate}.started`).pipe(Effect.filterOrFail(Boolean), Effect.retry(Schedule.spaced('20 millis')))
          const joined = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', message: { parts: [{ _tag: 'Text', text: 'second' }] } })
          assert.deepInclude(joined, { runId: first.runId, started: false })
          yield* fs.writeFileString(gate, '')
          yield* kernel.stream(messagesWatch, { thread: threadId }).pipe(
            Stream.filter(event => textOf(event._tag === 'Delta' ? [event.message] : event.messages).includes('prompt:second')),
            Stream.runHead,
          )
          assert.include(textOf(yield* messagesOf(threadId)), 'prompt:second')
        }),
      ),
    spawns(3),
  )

  live(
    'resumes the CLI session on the next turn and sends only the new messages',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          const messages = yield* messagesOf(threadId)
          const text = textOf(messages)
          assert.include(text, 'prompt:first resume:none')
          assert.include(text, 'prompt:second resume:sess-1')
          assert.deepStrictEqual(sessionMarkers(messages), ['sess-1'], 'the session marker is written once, not per turn')
        }),
      ),
    spawns(2),
  )

  live(
    'runs codex: shell tool calls and results are informational messages, usage is recorded',
    () =>
      withSession('codex', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('list the files')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
          assert.strictEqual(started.state, 'completed')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: started.runId })).kind, 'agent.external.codex')
          assert.include(
            (yield* kernel.invoke(agentsList, {})).map(agent => agent.id),
            'codex',
          )
          const messages = yield* messagesOf(threadId)
          assert.include(textOf(messages), 'prompt:list the files resume:none')
          assert.deepInclude(findPart(messages, 'ToolCall'), { _tag: 'ToolCall', callId: 'item-1', tool: 'shell', input: { command: 'ls' } })
          assert.deepInclude(findPart(messages, 'ToolResult'), { _tag: 'ToolResult', callId: 'item-1', isError: false })
          assert.deepStrictEqual(sessionMarkers(messages), ['thr-1'])
          const usage = yield* kernel.invoke(usageReport, { groupBy: 'model' })
          assert.deepInclude(
            usage.groups.find(entry => entry.key === 'codex'),
            { calls: 1, inputTokens: 100, cachedTokens: 10, outputTokens: 25 },
          )
          const [request] = (yield* kernel.invoke(usageRequests, { thread: threadId })).requests
          assert.isNumber(request?.durationMs)
          assert.isNumber(request?.ttftMs)
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'again' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
          const again = yield* messagesOf(threadId)
          assert.include(textOf(again), 'prompt:again resume:thr-1')
          // The resumed turn reported the session's 200 so far: only its own 100 is new.
          assert.deepInclude(
            (yield* kernel.invoke(usageReport, { groupBy: 'model' })).groups.find(entry => entry.key === 'codex'),
            { calls: 2, inputTokens: 200, cachedTokens: 20, outputTokens: 50 },
          )
          assert.deepStrictEqual(sessionMarkers(again), ['thr-1'], 'the session total rides beside the marker, not as a new one')
          assert.deepInclude(yield* kernel.invoke(usageThread, { threadId }), { turns: 2, steps: 2 })
        }),
      ),
    spawns(2),
  )

  live(
    'a codex CLI that exits cleanly before its turn.completed line fails the turn instead of completing it with no answer',
    () =>
      withSession('codex', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('stop-early')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
          assert.strictEqual(started.state, 'failed', 'a turn whose turn.completed line never came is not a completed turn')
          assert.include((yield* kernel.invoke(runsGet, { runId: started.runId })).reason ?? '', 'result')
        }),
      ),
    spawns(1),
  )

  live(
    'a codex turn that spent and then failed records what its rollout says it spent',
    () =>
      withSession(
        'codex',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('fails-after-spending')
            const started = yield* kernel.invoke(agentRun, { threadId, agent: 'codex', wait: true })
            assert.strictEqual(started.state, 'failed')
            assert.deepInclude(
              (yield* kernel.invoke(usageReport, { groupBy: 'model' })).groups.find(entry => entry.key === 'codex'),
              { calls: 1, inputTokens: 5000, cachedTokens: 4000, outputTokens: 60 },
            )
          }),
        {
          account: dirs => [
            accountIn({ runtime: 'codex', account: 'codex-work', profileDir: `${dirs.home}/codex-work`, environment: profile => ({ CODEX_HOME: profile }) }),
          ],
        },
      ),
    spawns(1),
  )

  live(
    'resume: false always starts a fresh CLI session',
    () =>
      withSession('claude-fresh', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('first')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: 'second' }] })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          const text = textOf(yield* messagesOf(threadId))
          assert.include(text, 'prompt:first resume:none')
          assert.include(text, 'prompt:second resume:none', 'a fresh session is not resumed from the thread marker')
        }),
      ),
    spawns(2),
  )

  live(
    'claude-code and codex load side by side: each turn runs on its own kind, and interrupt reaches the runtime that owns the run',
    () =>
      withSession('hang-with-codex', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const codexThread = yield* threadWith('list the files')
          const codex = yield* kernel.invoke(agentRun, { threadId: codexThread, agent: 'codex', wait: true })
          assert.strictEqual(codex.state, 'completed')
          assert.strictEqual((yield* kernel.invoke(runsGet, { runId: codex.runId })).kind, 'agent.external.codex')

          const claudeThread = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId: claudeThread, agent: 'claude-code' })
          const working = yield* kernel.stream(messagesWatch, { thread: claudeThread }).pipe(
            Stream.filter(event => saysWorking(event._tag === 'Delta' ? [event.message] : event.messages)),
            Stream.runHead,
          )
          assert.isTrue(working._tag === 'Some')
          yield* kernel.invoke(agentInterrupt, { runId: started.runId })
          const cancelled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(cancelled._tag === 'Some', 'the claude-code CLI was killed although codex also wraps agent.interrupt')
        }),
      ),
    spawns(2) + 5_000,
  )

  live(
    'agent.interrupt kills the CLI process group and the run ends cancelled',
    () =>
      withSession('hang', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('work forever')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          assert.isTrue(started.started)
          const working = yield* Deferred.make<void>()
          const watch = yield* Effect.forkChild(
            kernel
              .stream(messagesWatch, { thread: threadId })
              .pipe(
                Stream.runForEach(event =>
                  saysWorking(event._tag === 'Delta' ? [event.message] : event.messages) ? Deferred.succeed(working, undefined) : Effect.void,
                ),
              ),
            { startImmediately: true },
          )
          yield* Deferred.await(working)
          yield* Fiber.interrupt(watch)
          const running = yield* kernel.invoke(harnessProcesses, {})
          assert.deepStrictEqual(
            running.map(entry => ({ agent: entry.agent, thread: entry.thread, runId: entry.runId })),
            [{ agent: 'claude-code', thread: threadId, runId: started.runId }],
            'the host dashboard can name the thread of the CLI this turn started',
          )
          assert.isTrue(running.every(entry => entry.pid > 0))
          yield* kernel.invoke(agentInterrupt, { runId: started.runId })
          const cancelled = yield* kernel.stream(runsWatch, { runId: started.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && event.event.state === 'cancelled'),
            Stream.take(1),
            Stream.runHead,
            Effect.timeout('5 seconds'),
          )
          assert.isTrue(cancelled._tag === 'Some', 'the interrupted run reached cancelled')
          assert.deepStrictEqual(yield* kernel.invoke(harnessProcesses, {}), [], 'an ended CLI leaves the list')
        }),
      ),
    spawns(1) + 5_000,
  )

  live(
    'a claude-code CLI that exits cleanly before its result line fails the turn instead of completing it with no answer',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('stop-early')
          const started = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          assert.strictEqual(started.state, 'failed', 'a turn whose result never came is not a completed turn')
          assert.include((yield* kernel.invoke(runsGet, { runId: started.runId })).reason ?? '', 'result')
        }),
      ),
    spawns(1),
  )

  live(
    'concurrent requests cannot consume the same prompt twice: a call that arrives before the journal holds the row joins the claim',
    () => {
      const entered = Deferred.makeUnsafe<string>()
      const release = Deferred.makeUnsafe<void>()
      return withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('only once')
            // The first call answers only once its row is written (d1b8fb3c), so it runs beside the second one while held.
            const starting = yield* Effect.forkChild(kernel.invoke(agentRun, { threadId, agent: 'claude-code', runId: 'run-external-claim' }))
            // The turn is claimed and its runs.start is held: no row exists for the journal to find.
            assert.strictEqual(yield* Deferred.await(entered), 'run-external-claim')
            // Reading the journal alone would claim a second turn here and spend the prompt on a second CLI.
            const joined = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.deepInclude(joined, { runId: 'run-external-claim', started: false, state: 'queued' })
            assert.isDefined(joined.eventsFrom)
            yield* Deferred.succeed(release, undefined)
            const first = yield* Fiber.join(starting)
            assert.deepInclude(first, { runId: 'run-external-claim', started: true, state: 'queued' })
            assert.isDefined(first.eventsFrom)
            const completed = yield* kernel.stream(runsWatch, { runId: first.runId }).pipe(
              Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
              Stream.runHead,
              Effect.timeout('10 seconds'),
            )
            assert.isTrue(completed._tag === 'Some', 'the claimed run started once released')
            const runs = yield* kernel.invoke(runsList, { threadId, kind: claudeTurnKind, limit: 10 })
            assert.deepStrictEqual(
              runs.map(run => run.runId),
              ['run-external-claim'],
            )
            assert.strictEqual(promptsIn(textOf(yield* messagesOf(threadId))), 1, 'exactly one CLI read the prompt')
          }),
        { plugins: [heldFirstStart({ kind: claudeTurnKind, entered, release })] },
      )
    },
    spawns(1),
  )

  live(
    'a start refused before the journal holds it leaves no claim: an explicit retry claims a new turn and runs it',
    () =>
      withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('retry me')
            const refused = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'claude-code', runId: 'run-refused', wait: true }))
            assert.strictEqual(refused._tag, 'AgentLoopFailure')
            assert.include(refused.hint, 'runs.get')
            const retried = yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            assert.isTrue(retried.started, 'the retry starts a new turn instead of joining the refused claim')
            assert.notStrictEqual(retried.runId, 'run-refused')
            assert.strictEqual(retried.state, 'completed')
            assert.strictEqual(promptsIn(textOf(yield* messagesOf(threadId))), 1)
          }),
        { plugins: [refusedFirstStart(claudeTurnKind)] },
      ),
    spawns(1),
  )

  live(
    'a message whose turn a draining server refused is answered once by the next recovery pass, with no new message',
    () => {
      const draining = { on: false }
      const reads: Array<typeof messagesList.input.Type> = []
      const firstFollowedUp = Deferred.makeUnsafe<void>()
      const secondFollowedUp = Deferred.makeUnsafe<void>()
      return withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first task')
            yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            yield* Deferred.await(firstFollowedUp)
            draining.on = true
            const refused = yield* Effect.exit(
              kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true, message: { parts: [{ _tag: 'Text', text: 'sent while draining' }] } }),
            )
            assert.isTrue(refused._tag === 'Failure', 'the draining server starts no turn')
            draining.on = false
            yield* kernel.invoke(runsRecover, {})
            yield* settledTurns(threadId, 2)
            // The settled turn's own follow-up reads the newest page: it is not the next pass's read.
            yield* Deferred.await(secondFollowedUp)
            reads.length = 0
            yield* kernel.invoke(runsRecover, {})
            // Nothing is left unread: the pass (it runs beside runs.recover) reads the few messages past the latest turn's
            // prompt, not the thread's newest page.
            const first = yield* Effect.sync(() => reads.find(read => read.thread === threadId)).pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: read => read !== undefined }),
              Effect.timeout('10 seconds'),
            )
            assert.strictEqual(first?.order ?? 'asc', 'asc')
            assert.isDefined(first?.cursor, 'the pass reads past the turn it settled')
            const again = yield* Effect.flip(kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true }))
            assert.strictEqual(again._tag, 'NothingToRun', 'the second pass claimed nothing: no turn is left to join')
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId, kind: claudeTurnKind, limit: 10 }), 2)
            const text = textOf(yield* messagesOf(threadId))
            assert.include(text, 'prompt:sent while draining')
            assert.strictEqual(promptsIn(text), 2)
          }),
        { plugins: [drainGate(draining), messageReads(reads, [firstFollowedUp, secondFollowedUp])] },
      )
    },
    spawns(2),
  )

  live(
    'the recovery pass leaves an archived thread alone, whatever input its last turn never read',
    () => {
      const draining = { on: false }
      const reads: Array<typeof messagesList.input.Type> = []
      return withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const archived = yield* threadWith('archived later')
            const open = yield* threadWith('still open')
            yield* kernel.invoke(agentRun, { threadId: archived, agent: 'claude-code', wait: true })
            yield* kernel.invoke(agentRun, { threadId: open, agent: 'claude-code', wait: true })
            draining.on = true
            for (const threadId of [archived, open])
              yield* Effect.exit(
                kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true, message: { parts: [{ _tag: 'Text', text: 'sent while draining' }] } }),
              )
            draining.on = false
            yield* kernel.invoke(threadsArchive, { thread: archived })
            reads.length = 0
            yield* kernel.invoke(runsRecover, {})
            yield* settledTurns(open, 2)
            assert.isUndefined(
              reads.find(read => read.thread === archived),
              'every pass read the archived thread and failed its turn on ThreadArchived (2026-12-20: 500+ warnings an hour)',
            )
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: archived, kind: claudeTurnKind, limit: 10 }), 1)
          }),
        { plugins: [drainGate(draining), messageReads(reads)] },
      )
    },
    spawns(3),
  )

  live(
    'the recovery pass leaves a thread alone when another agent already answered the input its last turn never read',
    () => {
      const draining = { on: false }
      return withSession(
        'both',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const movedOn = yield* threadWith('moved on to codex')
            const open = yield* threadWith('still on claude')
            yield* kernel.invoke(agentRun, { threadId: movedOn, agent: 'claude-code', wait: true })
            yield* kernel.invoke(agentRun, { threadId: open, agent: 'claude-code', wait: true })
            yield* kernel.invoke(agentRun, { threadId: movedOn, agent: 'codex', wait: true, message: { parts: [{ _tag: 'Text', text: 'answered by codex' }] } })
            draining.on = true
            yield* Effect.exit(
              kernel.invoke(agentRun, {
                threadId: open,
                agent: 'claude-code',
                wait: true,
                message: { parts: [{ _tag: 'Text', text: 'sent while draining' }] },
              }),
            )
            draining.on = false
            yield* kernel.invoke(runsRecover, {})
            yield* settledTurns(open, 2)
            assert.lengthOf(
              yield* kernel.invoke(runsList, { threadId: movedOn, kind: claudeTurnKind, limit: 10 }),
              1,
              'every pass restarted Claude Code on a thread codex had taken over, under that thread’s route (2026-12-20: opencode-go model refused 3× a pass)',
            )
          }),
        { plugins: [drainGate(draining)] },
      )
    },
    spawns(4),
  )

  live(
    'after a restart, a message sent to a thread idle since before it is answered by the recovery pass; a thread waiting on its owner stays idle',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const threads = yield* session(
          { ...dirs, mode: 'claude' },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const idle = yield* threadWith('first task')
            const waiting = yield* threadWith('a question for the owner')
            yield* kernel.invoke(agentRun, { threadId: idle, agent: 'claude-code', wait: true })
            yield* kernel.invoke(agentRun, { threadId: waiting, agent: 'claude-code', wait: true })

            return { idle, waiting }
          }),
        )
        yield* session(
          { ...dirs, mode: 'claude' },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(messagesSend, { thread: threads.idle, parts: [{ _tag: 'Text', text: 'sent during the restart' }] })
            yield* kernel.invoke(runsRecover, {})
            yield* settledTurns(threads.idle, 2)
            assert.include(textOf(yield* messagesOf(threads.idle)), 'prompt:sent during the restart')
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: threads.waiting, kind: claudeTurnKind, limit: 10 }), 1)
          }),
        )
      }),
    spawns(3),
  )

  live(
    'a recovery pass racing a fresh message on a thread with a refused turn sends each message to a CLI once',
    () => {
      const draining = { on: false }
      return withSession(
        'claude',
        () =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const threadId = yield* threadWith('first task')
            yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
            draining.on = true
            yield* Effect.exit(
              kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true, message: { parts: [{ _tag: 'Text', text: 'sent while draining' }] } }),
            )
            draining.on = false
            yield* Effect.all(
              [
                kernel.invoke(runsRecover, {}),
                kernel.invoke(agentRun, { threadId, agent: 'claude-code', message: { parts: [{ _tag: 'Text', text: 'a fresh message' }] } }),
              ],
              { concurrency: 'unbounded' },
            )
            const answers = yield* messagesOf(threadId).pipe(
              Effect.map(messages => textOf(messages.filter(message => message.author.id === 'agent:claude-code'))),
              Effect.repeat({
                schedule: Schedule.spaced('100 millis'),
                until: text => text.includes('sent while draining') && text.includes('a fresh message'),
              }),
              Effect.timeout('20 seconds'),
            )
            // Whichever claims first, the other joins it: each message reaches a CLI once.
            assert.strictEqual(answers.split('sent while draining').length - 1, 1)
            assert.strictEqual(answers.split('a fresh message').length - 1, 1)
          }),
        { plugins: [drainGate(draining)] },
      )
    },
    spawns(2),
  )

  live(
    'a claude-code turn opens with the thread’s goals: the brief leads the prompt its CLI receives',
    () =>
      withSession('claude', () =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadWith('carry the release to the end')
          // goals.create by id: this package depends on no goals plugin, which the runtime loads as a built-in. Its
          // rounds name the CLI's own model, so the goal is accepted on a thread nothing picked a route for.
          yield* kernel.invokeEncoded('goals.create', {
            threadId,
            objective: 'Ship the parser fix',
            maxRounds: 30,
            start: false,
            route: { model: 'claude-code/sonnet', account: null, effort: null },
          })
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code', wait: true })
          // A CLI gets no agent-loop injection: the brief is the only way the turn's goal reaches this prompt.
          assert.match(
            textOf(yield* messagesOf(threadId)),
            /prompt:<goals>\nYour goal, round 0\/30, last round \d+m ago: Ship the parser fix\n<\/goals>\n\ncarry the release to the end/u,
          )
        }),
      ),
    spawns(1),
  )
})
