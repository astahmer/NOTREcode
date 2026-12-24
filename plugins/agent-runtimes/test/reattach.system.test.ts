import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentRun } from '@notrecode/agent-loop'
import { questionsAnswer, questionsList } from '@notrecode/agent-loop/questions'
import { subagentThreadPartKind } from '@notrecode/agent-runtime-contracts/ids'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { usageReport } from '@notrecode/runtime-contracts/usage'
import { runsWatch } from '@notrecode/runs'
import { RunStates, runsLease } from '@notrecode/runs/contracts'
import { type Message, messagesList, messagesSend } from '@notrecode/threads/contracts'
import { Effect, Option, Schema, Stream } from 'effect'
import { firstBootInSetup, messagesOf, partsOf, session } from './harness.ts'
import { countOf, ended, eventually, serverProcess, shortLease, threadSaying, turnHome, turnsOf } from './turn-home.ts'
import type { TurnServerCommand } from './turn-server.ts'

/**
 * A server that takes a turn over goes on after the last message the turn stored, and leaves the thread, the usage and the
 * questions as one server would have. After the switch of 2026-12-24 20:53 it applied every line again: eleven of thirteen
 * turns said nothing new for more than nine minutes.
 */
firstBootInSetup()

const childOf = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))
const ids = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g

/** What messages say, without the names each home gives its runs and threads. A session marker is a reader's own note. */
const said = (messages: ReadonlyArray<Message>) =>
  messages
    .map(message => message.parts.filter(part => part._tag !== 'Extension' || part.kind !== 'agent.external.session'))
    .filter(parts => parts.length > 0)
    .map(parts => JSON.stringify(parts).replaceAll(ids, 'id'))

/** Everything one ended turn left: its thread and its subagent's, its journal of calls, its usage and its questions. */
const leftBy = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const messages = yield* messagesOf(threadId)
    const children = partsOf(messages).flatMap(part =>
      part._tag === 'Extension' && part.kind === subagentThreadPartKind ? Option.toArray(childOf(part.data)) : [],
    )
    const subagents = yield* Effect.forEach(children, child => Effect.map(messagesOf(child.threadId), said))
    const [run] = yield* turnsOf(threadId)
    const calls = yield* kernel.stream(runsWatch, { runId: run?.runId ?? '' }).pipe(
      Stream.takeUntil(({ event }) => event._tag === 'Lifecycle' && RunStates.isTerminal(event.state)),
      Stream.runCollect,
      Effect.map(events => [...events].flatMap(({ event }) => (event._tag === 'Progress' ? [`${event.key} ${event.phase}`] : []))),
    )
    const usage = yield* kernel.invoke(usageReport, { groupBy: 'thread' })
    const counted = usage.groups.find(group => group.key === threadId)
    const questions = yield* kernel.invoke(questionsList, { threadId, status: 'all' })

    return {
      state: run?.state,
      messages: said(messages),
      subagents,
      calls,
      usage: [counted?.calls, counted?.inputTokens, counted?.outputTokens, counted?.costMicros],
      questions: questions.map(each => [each.question, each.status]),
    }
  })

const openQuestion = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const open = yield* eventually('the question is open', kernel.invoke(questionsList, { threadId }), questions => questions.length > 0)
    assert.lengthOf(open, 1, 'the question is asked once')

    return open[0]?.id ?? ''
  })

const answer = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    yield* kernel.invoke(questionsAnswer, { id: yield* openQuestion(threadId), selected: ['A'] })
  })

const finished = (threadId: string) => eventually('the turn ended', turnsOf(threadId), ended)

/** The turn, never interrupted: read once, compared with every interrupted one. */
const uninterrupted = Effect.runSync(
  Effect.cached(
    Effect.gen(function* () {
      const home = yield* turnHome
      yield* home.answerLate

      return yield* session(
        { ...home.options, runs: shortLease },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threadId = yield* threadSaying('take STEPS')
          yield* kernel.invoke(agentRun, { threadId, agent: 'claude-code' })
          yield* answer(threadId)
          yield* finished(threadId)

          return yield* leftBy(threadId)
        }),
      )
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer), Effect.orDie),
  ),
)

type HoldPost = NonNullable<Extract<typeof TurnServerCommand.Type, { readonly _tag: 'ask' }>['holdPost']>

/** The first server runs the turn up to `hold` (its question answered first, or left open) and is killed there. */
const interrupted = (options: { readonly hold: HoldPost | null; readonly answered: boolean }) =>
  Effect.gen(function* () {
    const whole = yield* uninterrupted
    assert.deepStrictEqual(whole.state, 'completed')
    const home = yield* turnHome
    yield* session(
      { ...home.options, runs: shortLease },
      Effect.gen(function* () {
        const threadId = yield* threadSaying('take STEPS')
        const other = yield* serverProcess({ ...home.dirs, runs: shortLease })
        yield* other.tell({ _tag: 'ask', threadId, wait: false, ...(options.hold === null ? {} : { holdPost: options.hold }) })
        if (options.answered) yield* answer(threadId)
        else if (options.hold === null) yield* openQuestion(threadId)
        if (options.hold !== null) yield* other.next('held')
        yield* other.kill
        yield* home.answerLate
        if (!options.answered) yield* answer(threadId)
        yield* finished(threadId)
        assert.deepStrictEqual(yield* leftBy(threadId), whole)
        assert.lengthOf(yield* home.read, 1, 'the CLI read the message once')
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** Waits until this server drives the turn the other one began: its claim lapsed. */
const takenFrom = (threadId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const [run] = yield* turnsOf(threadId)
    yield* eventually('this server took the turn', kernel.invoke(runsLease, { runId: run?.runId ?? '' }), lease => lease.epoch > 1 && lease.owner !== null)
  })

/** The first server loses its claim on the turn while it still runs, and goes on later: what it then does is `wakes`. */
const outlived = (options: {
  readonly runs: { readonly lease: number; readonly heartbeat: number; readonly timerPollInterval: number }
  readonly hold: HoldPost | null
  /** `wakes` already waited for it to leave the turn. */
  readonly leavesEarly?: boolean
  readonly wakes: (at: { readonly threadId: string; readonly first: Effect.Success<ReturnType<typeof serverProcess>> }) => Effect.Effect<void, unknown, Kernel>
}) =>
  Effect.gen(function* () {
    const whole = yield* uninterrupted
    const home = yield* turnHome
    yield* session(
      { ...home.options, runs: shortLease },
      Effect.gen(function* () {
        const threadId = yield* threadSaying('take STEPS')
        const first = yield* serverProcess({ ...home.dirs, runs: options.runs })
        yield* first.tell({ _tag: 'ask', threadId, wait: false, ...(options.hold === null ? {} : { holdPost: options.hold }) })
        if (options.hold === null) yield* openQuestion(threadId)
        else yield* first.next('held')
        yield* options.wakes({ threadId, first })
        yield* home.answerLate
        yield* finished(threadId)
        if (options.leavesEarly !== true) yield* first.next('left')
        assert.deepStrictEqual(yield* leftBy(threadId), whole)
        assert.lengthOf(yield* home.read, 1, 'the CLI read the message once')
      }).pipe(Effect.scoped),
    )
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

/** How many times the server that takes over asks the store for one message or sends one, before its first new message. */
const callsBeforeNew = (old: number) =>
  Effect.gen(function* () {
    const home = yield* turnHome
    let calls = 0
    let counting = true
    const counted = definePlugin({
      id: 'test-counts-store-calls',
      version: '1.0.0',
      setup: Effect.succeed([
        contribute(messagesList).around({
          name: 'counted',
          wrap: next => input => {
            if (counting && input.correlationId !== undefined) calls += 1
            return next(input)
          },
        }),
        contribute(messagesSend).around({
          name: 'counted',
          wrap: next => input => {
            if (JSON.stringify(input.parts).includes('last words')) counting = false
            if (counting) calls += 1
            return next(input)
          },
        }),
      ]),
    })
    yield* session(
      { ...home.options, runs: shortLease, plugins: [counted] },
      Effect.gen(function* () {
        const threadId = yield* threadSaying(`take STEPS${String(old)}`)
        const other = yield* serverProcess({ ...home.dirs, runs: shortLease })
        yield* other.tell({ _tag: 'ask', threadId, wait: false, holdPost: { text: 'words after the answer', at: 'after' } })
        yield* answer(threadId)
        yield* other.next('held')
        yield* other.kill
        calls = 0
        yield* home.answerLate
        yield* finished(threadId)
        assert.strictEqual(countOf(yield* messagesOf(threadId), 'last words'), 1)
      }).pipe(Effect.scoped),
    )
    assert.isFalse(counting, 'the new message was posted here')

    return calls
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer))

// Each case boots the built-in plugins twice, one of them in a process of its own; the first one the whole turn's too.
describe('a turn whose server is killed leaves what one server would have left', () => {
  it.live('before a message is stored', () => interrupted({ hold: { text: 'first words', at: 'before' }, answered: false }), 90_000)
  it.live('after a message is stored', () => interrupted({ hold: { text: 'first words', at: 'after' }, answered: false }), 90_000)
  it.live('in the middle of a call', () => interrupted({ hold: { text: '"tool":"Bash"', at: 'after' }, answered: false }), 90_000)
  it.live('while a subagent runs', () => interrupted({ hold: { text: 'words beside the helper', at: 'after' }, answered: false }), 90_000)
  it.live('with its question open', () => interrupted({ hold: null, answered: false }), 90_000)
  it.live('after its question was answered', () => interrupted({ hold: { text: 'words after the answer', at: 'after' }, answered: true }), 90_000)
})

// 2026-12-24 21:54: a server that stalled at the switch still drove five turns 6.6 s after the next one had taken them.
describe('a server that wakes up after another one took its turn leaves nothing in it', () => {
  it.live(
    'about to store a message, and long unaware that its claim is gone',
    () =>
      outlived({
        runs: { ...shortLease, heartbeat: 60_000 },
        hold: { text: 'first words', at: 'before' },
        wakes: ({ threadId, first }) =>
          Effect.gen(function* () {
            yield* takenFrom(threadId)
            yield* openQuestion(threadId)
            yield* first.tell({ _tag: 'go' })
            yield* answer(threadId)
          }),
      }),
    90_000,
  )
  it.live(
    'waiting on its question, and long unaware that its claim is gone',
    () =>
      outlived({
        runs: { ...shortLease, heartbeat: 60_000 },
        hold: null,
        // It hears the answer too, and leaves when the session is over.
        wakes: ({ threadId }) => Effect.andThen(takenFrom(threadId), answer(threadId)),
      }),
    90_000,
  )
  it.live(
    'frozen while its question was open',
    () =>
      outlived({
        runs: shortLease,
        hold: null,
        leavesEarly: true,
        wakes: ({ threadId, first }) =>
          Effect.gen(function* () {
            yield* first.freeze
            yield* takenFrom(threadId)
            yield* first.thaw
            yield* first.next('left')
            yield* answer(threadId)
          }),
      }),
    90_000,
  )
})

describe('a turn taken over by another server', () => {
  it.live(
    'asks the store as often before its first new message after 60 old calls as after 5',
    () =>
      Effect.gen(function* () {
        assert.strictEqual(yield* callsBeforeNew(60), yield* callsBeforeNew(5))
      }),
    120_000,
  )
})
