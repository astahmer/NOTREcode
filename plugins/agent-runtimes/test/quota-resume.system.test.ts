import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { agentEvents, agentRun, isAgentProgress } from '@notrecode/agent-loop'
import { agentQueueAdd, agentQueueList, agentQueueSend, agentTurnRoom } from '@notrecode/agent-loop/queue'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalRoom,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { configSet } from '@notrecode/config/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { runsCancel, runsGet, runsList, runsWatch } from '@notrecode/runs'
import { RunStates } from '@notrecode/runs/contracts'
import { interruptPartKind, messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { Clock, Effect, Fiber, Option, Ref, Schedule, type Scope, Stream } from 'effect'
import { messagesOf, scratch, session, textOf, type SessionOptions } from './harness.ts'

const timeout = 25_000

const live = (name: string, test: () => Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), timeout)

/**
 * A stand-in for `@notrecode/ai-accounts`: an ordinary lease names the `exhausted` profile, whose CLI refuses for quota
 * before any output, until `spent` is cleared; a strict check is spent until `resetAfter` milliseconds from the first one,
 * then leases `ok`; and the refused account is never leased twice in one turn. `unproven` counts the ordinary leases.
 */
const spentAccounts = (input: {
  readonly profiles: string
  readonly spent: Ref.Ref<boolean>
  readonly resetAfter: number
  readonly resetAt: Ref.Ref<number | null>
  readonly unproven: Ref.Ref<number>
}) =>
  definePlugin({
    id: 'fixture-spent-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed, agentExternalRoom],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'spent',
        run: request =>
          Effect.gen(function* () {
            const lease = (account: string): ExternalAccountLease => ({ account, environment: { CLAUDE_CONFIG_DIR: `${input.profiles}/${account}` } })
            if (request.requiredAccount !== undefined) return lease(request.requiredAccount)
            if (request.strictQuota === true) {
              const now = yield* Clock.currentTimeMillis
              const resetAt = yield* Ref.updateAndGet(input.resetAt, named => named ?? now + input.resetAfter)
              if (!(yield* Ref.get(input.spent)) || resetAt === null || now >= resetAt) return lease('ok')
              return yield* new ExternalAccountUnavailable({
                agent: request.agent,
                message: `every ${request.agent} account is spent until ${new Date(resetAt).toISOString()}`,
                hint: 'Wait for that reset, or add another account with accounts.add.',
                resetAt,
              })
            }
            yield* Ref.update(input.unproven, count => count + 1)
            if (!(yield* Ref.get(input.spent))) return lease('ok')
            if (request.exclude.includes('exhausted'))
              return yield* new ExternalAccountUnavailable({ agent: request.agent, message: 'every account refused: exhausted', hint: 'Add another account.' })

            return lease('exhausted')
          }),
      }),
      contribute(agentExternalRoom).impl({
        name: 'room',
        run: () =>
          Effect.gen(function* () {
            const spent = yield* Ref.get(input.spent)

            return { waitsUntil: spent ? yield* Ref.get(input.resetAt) : null, proven: !spent }
          }),
      }),
      contribute(agentExternalAccountFailed).impl({ name: 'refused', run: () => Effect.succeed({ retry: true }) }),
    ]),
  })

/** A saved agent's room: each account is spent until its time in `spent`, or has room when absent. */
const roomAccounts = (input: {
  readonly asked: Ref.Ref<ReadonlyArray<typeof agentExternalRoom.input.Type>>
  readonly spent: Ref.Ref<Readonly<Record<string, number | null>>>
  readonly unrestricted: number | null
}) =>
  definePlugin({
    id: 'fixture-room-accounts',
    version: '1.0.0',
    operations: [agentExternalAccount, agentExternalAccountFailed, agentExternalRoom],
    setup: Effect.succeed([
      contribute(agentExternalAccount).impl({
        name: 'room-lease',
        run: request =>
          Effect.succeed({ account: request.requiredAccount ?? request.accounts?.ids[0] ?? 'ambient', environment: {} } satisfies ExternalAccountLease),
      }),
      contribute(agentExternalAccountFailed).impl({ name: 'room-refused', run: () => Effect.succeed({ retry: true }) }),
      contribute(agentExternalRoom).impl({
        name: 'room',
        run: request =>
          Effect.gen(function* () {
            yield* Ref.update(input.asked, all => [...all, request])
            const spent = yield* Ref.get(input.spent)

            const waitsUntil = request.requiredAccount === undefined ? input.unrestricted : (spent[request.requiredAccount] ?? null)

            return { waitsUntil, proven: false }
          }),
      }),
    ]),
  })

const roomBoot = (
  options: {
    readonly agents?: NonNullable<SessionOptions['agentLoop']>['agents']
    readonly spent: Readonly<Record<string, number | null>>
    readonly unrestricted?: number | null
  },
  use: (fixture: {
    readonly threadId: string
    readonly asked: Ref.Ref<ReadonlyArray<typeof agentExternalRoom.input.Type>>
    readonly spent: Ref.Ref<Readonly<Record<string, number | null>>>
  }) => Effect.Effect<void, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const asked = yield* Ref.make<ReadonlyArray<typeof agentExternalRoom.input.Type>>([])
    const spent = yield* Ref.make(options.spent)
    yield* session(
      {
        ...dirs,
        mode: 'vibe',
        config: true,
        ...(options.agents === undefined ? {} : { agentLoop: { agents: options.agents } }),
        plugins: [roomAccounts({ asked, spent, unrestricted: options.unrestricted ?? null })],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'room for Send now' })
        yield* post(thread.id, 'first')
        yield* use({ threadId: thread.id, asked, spent })
      }),
    )
  })

/** Keeps the note a stop leaves on the thread from landing: it is posted beside whatever else follows the stop, in no order. */
const stopNoteHeld = definePlugin({
  id: 'fixture-stop-note-held',
  version: '1.0.0',
  setup: Effect.succeed([
    contribute(messagesSend).around({
      name: 'hold the stop note',
      wrap: next => input => (input.parts.some(part => part._tag === 'Extension' && part.kind === interruptPartKind) ? Effect.never : next(input)),
    }),
  ]),
})

const post = (threadId: string, text: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text }] }))

const settled = (runId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.stream(runsWatch, { runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
      Effect.andThen(kernel.invoke(runsGet, { runId })),
    ),
  )

/** The follow-up a quota failure starts, once its run row exists: its id derives from the failed run. */
const followUpOf = (failedRunId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel =>
    kernel.invoke(runsGet, { runId: `quota-resume-1-${failedRunId}` }).pipe(Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 })),
  )

const boot = (
  options: { readonly quotaResume: boolean; readonly resetAfter: number; readonly unreadRetryMs?: number; readonly holdStopNote?: boolean },
  use: (fixture: {
    readonly threadId: string
    readonly spent: Ref.Ref<boolean>
    readonly unproven: Ref.Ref<number>
    readonly profiles: string
  }) => Effect.Effect<void, unknown, Kernel>,
) =>
  Effect.gen(function* () {
    const dirs = yield* scratch
    const profiles = `${dirs.home}/profiles`
    const spent = yield* Ref.make(true)
    const resetAt = yield* Ref.make<number | null>(null)
    const unproven = yield* Ref.make(0)
    yield* session(
      {
        ...dirs,
        mode: 'claude',
        runtimeOptions: { quotaResume: options.quotaResume, ...(options.unreadRetryMs === undefined ? {} : { unreadRetryMs: options.unreadRetryMs }) },
        plugins: [
          spentAccounts({ profiles, spent, resetAfter: options.resetAfter, resetAt, unproven }),
          ...(options.holdStopNote === true ? [stopNoteHeld] : []),
        ],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'quota resume' })
        yield* use({ threadId: thread.id, spent, unproven, profiles })
      }),
    )
  })

describe.concurrent('a turn every account refused for quota resumes after the reset when opted in', () => {
  live('starts one strict follow-up that waits for the reset, then answers the same message once', () =>
    boot({ quotaResume: true, resetAfter: 1_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        assert.include((yield* kernel.invoke(runsGet, { runId: first.runId })).reason ?? '', 'usage limit')

        const follow = yield* followUpOf(first.runId)
        assert.deepInclude(follow.input, { agent: 'claude-code', strictQuota: true })
        const done = yield* settled(follow.runId)
        assert.strictEqual(done.state, 'completed', done.reason ?? '')
        assert.strictEqual(done.activities.map(activity => activity.name).join(','), 'quota-check:1,quota-reset:1,quota-check:2,external,settle')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.strictEqual(text.split('prompt:first').length - 1, 1, 'the refused attempt posted nothing; the follow-up answered once')
        assert.include(text, `profile:${fixture.profiles}/ok`)
        const turns = yield* kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 })
        assert.strictEqual(turns.length, 2, 'one failure starts one follow-up')
      }),
    ),
  )

  live('the follow-up announces itself while it waits, so an open page leaves the failed turn for it', () =>
    boot({ quotaResume: true, resetAfter: 600_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const announced = yield* Effect.forkChild(
          kernel.stream(agentEvents, { threadId: fixture.threadId }).pipe(
            Stream.filter(isAgentProgress),
            Stream.map(delivery => delivery.event),
            Stream.filter(event => event._tag === 'StepStarted' && event.runId.startsWith('quota-resume-')),
            Stream.runHead,
          ),
          { startImmediately: true },
        )
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        const reason = (yield* kernel.invoke(runsGet, { runId: first.runId })).reason ?? ''
        assert.include(reason, 'goes on by itself')
        assert.notInclude(reason, 'agent-runtimes.quotaResume')

        const step = yield* Fiber.join(announced).pipe(Effect.timeout('10 seconds'))
        assert.strictEqual(Option.getOrUndefined(step)?.runId, `quota-resume-1-${first.runId}`)
        assert.strictEqual(
          (yield* followUpOf(first.runId)).activities.some(activity => activity.name === 'external'),
          false,
          'no CLI started',
        )
      }),
    ),
  )

  live('a message queued behind the waiting follow-up says when the limit refills and goes out then, by itself', () =>
    boot({ quotaResume: true, resetAfter: 3_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        const follow = yield* followUpOf(first.runId).pipe(
          Effect.filterOrFail(run => run.state === 'waiting'),
          Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'second' })
        const waiting = yield* kernel.invoke(agentQueueList, { threadId: fixture.threadId })
        assert.deepStrictEqual(
          waiting.messages.map(message => message.state),
          ['queued'],
        )
        assert.strictEqual(waiting.held?.runId, follow.runId)
        assert.strictEqual(waiting.held?.continuesAt, follow.pendingWait?.until, 'the refill sends it, no person has to')
        assert.strictEqual(waiting.held?.sendWaitsUntil, follow.pendingWait?.until, 'Send now waits for the same refill')

        yield* Ref.set(fixture.spent, false)
        const roomy = yield* kernel.invoke(agentQueueList, { threadId: fixture.threadId })
        if (roomy.held !== null) assert.isNull(roomy.held.sendWaitsUntil, 'an account has room: Send now sends at once')
        assert.strictEqual((yield* settled(follow.runId)).state, 'completed', 'the queue did not cancel the follow-up')
        const text = yield* messagesOf(fixture.threadId).pipe(
          Effect.map(textOf),
          Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: found => found.includes('prompt:second') }),
          Effect.timeout('10 seconds'),
        )
        assert.isBelow(text.indexOf('prompt:first'), text.indexOf('prompt:second'), 'the refused message is answered first')
      }),
    ),
  )

  live('Send now on a message behind the waiting follow-up sends it at once, in one turn with the refused message', () =>
    boot({ quotaResume: true, resetAfter: 600_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        const follow = yield* followUpOf(first.runId).pipe(
          Effect.filterOrFail(run => run.state === 'waiting'),
          Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'second' })
        yield* Ref.set(fixture.spent, false)
        const { sent } = yield* kernel.invoke(agentQueueSend, { threadId: fixture.threadId, id: queued.id })
        assert.strictEqual((yield* settled(sent?.runId ?? '')).state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: follow.runId })).state, 'cancelled')
        assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: fixture.threadId })).messages, [])
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.include(text, 'prompt:first')
        assert.strictEqual(text.split('second').length - 1 >= 2, true, 'posted, and answered')
      }),
    ),
  )

  // Lead 2026-12-24: Send now must never start a turn that spends extra usage.
  live('Send now while the limit is still reached starts no CLI: it waits for the same refill, and both messages are answered once', () =>
    boot({ quotaResume: true, resetAfter: 5_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const parked = (runId: string) =>
          kernel.invoke(runsGet, { runId }).pipe(
            Effect.filterOrFail(run => run.state === 'waiting'),
            Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
          )
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        const follow = yield* parked((yield* followUpOf(first.runId)).runId)
        const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'second' })
        yield* kernel.invoke(agentQueueAdd, { threadId: fixture.threadId, text: 'third' })
        const leased = yield* Ref.get(fixture.unproven)

        const { sent } = yield* kernel.invoke(agentQueueSend, { threadId: fixture.threadId, id: queued.id })
        const again = yield* parked(sent?.runId ?? '')
        assert.notStrictEqual(again.runId, follow.runId)
        assert.strictEqual(again.pendingWait?.until, follow.pendingWait?.until, 'the same refill')
        const { held } = yield* kernel.invoke(agentQueueList, { threadId: fixture.threadId })
        assert.strictEqual(held?.continuesAt, follow.pendingWait?.until, 'the queue says the same line')
        assert.notInclude(textOf(yield* messagesOf(fixture.threadId)), 'prompt:', 'no CLI answered while the limit was reached')

        assert.strictEqual((yield* settled(again.runId)).state, 'completed')
        assert.strictEqual(yield* Ref.get(fixture.unproven), leased, 'no account was asked for without proof of room')
        const answered = textOf(yield* messagesOf(fixture.threadId))
        assert.strictEqual(answered.split('prompt:first').length - 1, 1, 'the refused message is answered once')
        assert.isAbove(answered.lastIndexOf('second'), answered.indexOf('prompt:first'), 'the same turn answers the message sent by hand')
      }),
    ),
  )

  live('a new message cancels the waiting follow-up and runs a turn of its own', () =>
    boot({ quotaResume: true, resetAfter: 600_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        const follow = yield* followUpOf(first.runId).pipe(
          Effect.filterOrFail(run => run.state === 'waiting'),
          Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
        )
        assert.strictEqual(follow.pendingWait?.key, 'quota-reset:1')

        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, {
          threadId: fixture.threadId,
          agent: 'claude-code',
          wait: true,
          message: { parts: [{ _tag: 'Text', text: 'second' }] },
        })
        assert.notStrictEqual(next.runId, follow.runId)
        assert.strictEqual(next.state, 'completed')
        assert.strictEqual((yield* kernel.invoke(runsGet, { runId: follow.runId })).state, 'cancelled')
        const text = textOf(yield* messagesOf(fixture.threadId))
        assert.include(text, 'prompt:first')
        assert.include(text, 'second')
      }),
    ),
  )

  for (const holdStopNote of [false, true])
    live(
      `stopping the waiting follow-up starts no turn for a message it never read while the limit stands, and reads it once there is room${holdStopNote ? ', also when the note of the stop is late' : ''}`,
      () =>
        boot({ quotaResume: true, resetAfter: 600_000, unreadRetryMs: 100, holdStopNote }, fixture =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const turns = kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 })
            yield* post(fixture.threadId, 'first')
            const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
            const follow = yield* followUpOf(first.runId).pipe(
              Effect.filterOrFail(run => run.state === 'waiting'),
              Effect.retry({ schedule: Schedule.spaced('50 millis'), times: 200 }),
            )
            yield* post(fixture.threadId, 'second')
            yield* kernel.invoke(runsCancel, { runId: follow.runId, reason: 'not now' })
            // A bounded wait for what must not come: the turn this stop used to start took under a second.
            const started = yield* turns.pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 2 }),
              Effect.timeoutOption('2 seconds'),
            )
            assert.isTrue(Option.isNone(started), 'no turn starts on a spent account')
            assert.notInclude(textOf(yield* messagesOf(fixture.threadId)), 'prompt:')

            yield* Ref.set(fixture.spent, false)
            yield* turns.pipe(
              Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length === 3 && runs.every(run => RunStates.isTerminal(run.state)) }),
              Effect.timeout('10 seconds'),
            )
            assert.include(textOf(yield* messagesOf(fixture.threadId)), 'second')
            assert.include(textOf(yield* messagesOf(fixture.threadId)), 'prompt:')
          }),
        ),
    )

  live('fails the turn and starts nothing when the setting is off', () =>
    boot({ quotaResume: false, resetAfter: 1_000 }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* post(fixture.threadId, 'first')
        const first = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'claude-code', wait: true })
        assert.strictEqual(first.state, 'failed')
        yield* Ref.set(fixture.spent, false)
        const next = yield* kernel.invoke(agentRun, {
          threadId: fixture.threadId,
          agent: 'claude-code',
          wait: true,
          message: { parts: [{ _tag: 'Text', text: 'second' }] },
        })
        assert.strictEqual(next.state, 'completed')
        const turns = yield* kernel.invoke(runsList, { threadId: fixture.threadId, limit: 10 })
        assert.sameMembers(
          turns.map(run => run.runId),
          [first.runId, next.runId],
        )
      }),
    ),
  )
})

describe.concurrent('what Send now waits for, with a saved agent', () => {
  const resetAt = 1_900_000_000_000

  live('asks about the saved agent one account', () =>
    roomBoot(
      {
        agents: [{ id: 'vibe-one', harness: 'vibe', model: 'vibe/thinker', account: 'only' }],
        spent: { only: resetAt },
      },
      fixture =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'vibe-one', scope: 'thread', thread: fixture.threadId })
          const turn = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'vibe-one', wait: true })
          assert.strictEqual(turn.state, 'completed')
          const room = yield* kernel.invoke(agentTurnRoom, { runId: turn.runId })
          assert.strictEqual(room.waitsUntil, resetAt)
          assert.deepStrictEqual(yield* Ref.get(fixture.asked), [{ agent: 'vibe', threadId: fixture.threadId, model: 'thinker', requiredAccount: 'only' }])
        }),
    ),
  )

  live('asks each account of the saved agent set: one with room answers null, both spent answer the earliest', () =>
    roomBoot(
      {
        agents: [{ id: 'vibe-set', harness: 'vibe', model: 'vibe/thinker', account: { ids: ['set-one', 'set-two'], rest: 'stop' } }],
        spent: { 'set-one': resetAt },
      },
      fixture =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'vibe-set', scope: 'thread', thread: fixture.threadId })
          const turn = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'vibe-set', wait: true })
          assert.strictEqual(turn.state, 'completed')
          const roomy = yield* kernel.invoke(agentTurnRoom, { runId: turn.runId })
          assert.isNull(roomy.waitsUntil, 'one account of the set has room')
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.asked)).map(call => call.requiredAccount),
            ['set-one', 'set-two', undefined],
          )
          yield* Ref.set(fixture.asked, [])
          yield* Ref.set(fixture.spent, { 'set-one': resetAt, 'set-two': resetAt + 5_000 })
          const waiting = yield* kernel.invoke(agentTurnRoom, { runId: turn.runId })
          assert.strictEqual(waiting.waitsUntil, resetAt, 'both spent: the earliest reset')
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.asked)).map(call => call.requiredAccount),
            ['set-one', 'set-two'],
          )
        }),
    ),
  )

  live('answers the spent account time when the other set account is unusable and the unrestricted question names a time', () =>
    roomBoot(
      {
        agents: [{ id: 'vibe-unusable', harness: 'vibe', model: 'vibe/thinker', account: { ids: ['unusable', 'spent'], rest: 'stop' } }],
        spent: { spent: resetAt },
        unrestricted: resetAt,
      },
      fixture =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'vibe-unusable', scope: 'thread', thread: fixture.threadId })
          const turn = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'vibe-unusable', wait: true })
          assert.strictEqual(turn.state, 'completed')
          const room = yield* kernel.invoke(agentTurnRoom, { runId: turn.runId })
          assert.strictEqual(room.waitsUntil, resetAt, 'the spent account time, since nothing anywhere has room')
          assert.deepStrictEqual(
            (yield* Ref.get(fixture.asked)).map(call => call.requiredAccount),
            ['unusable', 'spent', undefined],
          )
        }),
    ),
  )

  live('without a saved agent asks the thread route model and account, as before', () =>
    roomBoot({ spent: { 'thread-one': resetAt } }, fixture =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(configSet, {
          key: 'agent-loop.modelRoute',
          value: { model: 'vibe/thinker', account: 'thread-one', effort: null, pickedBy: 'person' },
          scope: 'thread',
          thread: fixture.threadId,
        })
        const turn = yield* kernel.invoke(agentRun, { threadId: fixture.threadId, agent: 'vibe', wait: true })
        assert.strictEqual(turn.state, 'completed')
        const room = yield* kernel.invoke(agentTurnRoom, { runId: turn.runId })
        assert.strictEqual(room.waitsUntil, resetAt)
        assert.deepStrictEqual(yield* Ref.get(fixture.asked), [{ agent: 'vibe', threadId: fixture.threadId, model: 'thinker', requiredAccount: 'thread-one' }])
      }),
    ),
  )
})
