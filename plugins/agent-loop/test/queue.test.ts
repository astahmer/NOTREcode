import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { configSet, configUnset } from '@notrecode/config/contracts'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { runKind, runsStop, runsGet, runsList, runsStart, runsWatch } from '@notrecode/runs'
import { type Message, MessagePart, messagesList, messagesSend, messagesWatch, threadsCreate } from '@notrecode/threads/contracts'
import { Deferred, Effect, Fiber, Option, Ref, Result, Schedule, Schema, type Scope, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import { agentInterrupt, agentRun, agentSteer } from '../src/index.ts'
import { deliveryUncertain } from '../src/delivery-uncertain.ts'
import { DraftDocuments } from '@notrecode/drafts/document'
import { draftsOpen } from '@notrecode/drafts/contracts'
import { agentQueueAdd, agentQueueFind, agentQueueList, agentQueueMove, agentQueueRemove, agentQueueSend, agentQueueTransfer } from '../src/queue-contracts.ts'
import { threadsShare } from '@notrecode/members/contracts'
import { externalRuntime, fixtureTools, scratch, session, settled } from './harness.ts'

/**
 * The thread message queue: a message queued while a turn runs waits unposted and becomes the next turn once that one
 * completes; Remove takes one out, Move reorders what runs first, Send now steers with it, and a thread with no turn
 * running sends at once.
 */

const model = 'scripted/default'

const texts = (messages: ReadonlyArray<Message>) =>
  messages.flatMap(message => message.parts.flatMap(part => (part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : [])))

const messagesOf = (threadId: string) =>
  Effect.flatMap(Effect.service(Kernel), kernel => Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page => texts(page.messages)))

/** What the fixture's external turn journaled as the saved agent and model it was asked to carry. */
const decodeTurnInput = Schema.decodeUnknownSync(Schema.Struct({ profile: Schema.optionalKey(Schema.String), model: Schema.optionalKey(Schema.String) }))

/** The next turn that completes other than `runId`, watched before it can start. */
const nextCompleted = (runId: string) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* Effect.forkChild(
      kernel.stream(runsWatch, { fromNow: true }).pipe(
        Stream.filter(entry => entry.runId !== runId && entry.event._tag === 'Lifecycle' && entry.event.state === 'completed'),
        Stream.runHead,
      ),
      { startImmediately: true },
    )
  })

/**
 * An external runtime whose steer lands while a wake run answers (agent-runtimes: a background task's output is read by
 * a turn of its own, `input.wake`): the queued message is posted, but the run that completes next is the wake run, which
 * never read it. The first turn waits on `release`.
 */
const wakeRuntime = (gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }, wakes: Ref.Ref<number>) => {
  const kind = 'fixture.wake.turn'
  return definePlugin({
    id: 'fixture-wake-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind,
        description: 'A fixture turn that may be a wake run.',
        input: Schema.Struct({ threadId: Schema.String, wake: Schema.optionalKey(Schema.Struct({ keeperId: Schema.String })) }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: input =>
          Effect.gen(function* () {
            if (input.wake !== undefined) return yield* Ref.update(wakes, count => count + 1).pipe(Effect.as({}))
            yield* Deferred.succeed(gates.reached, undefined)
            yield* Deferred.await(gates.release)

            return {}
          }),
      }),
      contribute(agentRun).impl({
        name: 'wk',
        strength: 'normal',
        match: { keys: ['wk'] },
        run: input =>
          Effect.flatMap(Effect.service(Kernel), kernel =>
            kernel
              .invoke(runsStart, { kind, input: { threadId: input.threadId }, threadId: input.threadId })
              .pipe(Effect.forkDetach, Effect.as({ runId: 'pending', started: true, state: 'queued' as const })),
          ),
      }),
      contribute(agentSteer).around({
        name: 'wk',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
            if (run.kind !== kind || run.threadId === null) return yield* next(input)
            const message = yield* kernel.invoke(messagesSend, { thread: run.threadId, parts: [{ _tag: 'Text', text: input.text }] })
            yield* kernel
              .invoke(runsStart, { kind, input: { threadId: run.threadId, wake: { keeperId: 'k1' } }, threadId: run.threadId })
              .pipe(Effect.forkDetach)

            return { runId: 'pending', messageSeq: message.seq, delivered: 'new-run' as const }
          }),
      }),
    ]),
  })
}

/**
 * A runtime whose wake run never ends (owner 2026-12-14: an orphaned `wake-…` run stayed `running` for 20 hours after the
 * turn completed, and every queued message waited behind it). Its turns complete at once; a steer posts the text.
 */
const stuckWakeRuntime = (hold: Deferred.Deferred<void>) => {
  const kind = 'fixture.stuckwake.turn'
  return definePlugin({
    id: 'fixture-stuck-wake-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind,
        description: 'A fixture turn whose wake run never ends.',
        input: Schema.Struct({ threadId: Schema.String, wake: Schema.optionalKey(Schema.Struct({ keeperId: Schema.String })) }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: input => (input.wake === undefined ? Effect.succeed({}) : Effect.as(Deferred.await(hold), {})),
      }),
      contribute(agentRun).impl({
        name: 'sw',
        strength: 'normal',
        match: { keys: ['sw'] },
        run: input =>
          Effect.flatMap(Effect.service(Kernel), kernel =>
            Effect.map(kernel.invoke(runsStart, { kind, input: { threadId: input.threadId }, threadId: input.threadId }).pipe(Effect.orDie), started => ({
              runId: started.runId,
              started: true,
              state: 'queued' as const,
            })),
          ),
      }),
      contribute(agentSteer).around({
        name: 'sw',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
            if (run.kind !== kind || run.threadId === null) return yield* next(input)
            const message = yield* kernel.invoke(messagesSend, { thread: run.threadId, parts: [{ _tag: 'Text', text: input.text }] })

            return { runId: input.runId, messageSeq: message.seq, delivered: 'new-run' as const }
          }),
      }),
    ]),
  })
}

/**
 * An external runtime that cannot read a message mid-turn, as agent-runtimes steers a CLI turn that is not a live warm
 * session of this server: a steer on its running turn stores the text in the thread's queue (`delivered: "queued"`); a
 * steer on an ended turn posts it and starts the next one. Its first turn waits until it is cancelled.
 */
const queueingRuntime = (gates: { readonly reached: Deferred.Deferred<void>; readonly followed: Deferred.Deferred<void> }, turns: Ref.Ref<number>) => {
  const kind = 'fixture.queueing.turn'
  const start = (threadId: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel
        .invoke(runsStart, { kind, input: { threadId }, threadId })
        .pipe(Effect.forkDetach, Effect.as({ runId: 'pending', started: true, state: 'queued' as const })),
    )
  return definePlugin({
    id: 'fixture-queueing-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind,
        description: 'A fixture turn that reads no message until it ends.',
        input: Schema.Struct({ threadId: Schema.String }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(turns, count => count + 1)) > 0) return yield* Deferred.succeed(gates.followed, undefined).pipe(Effect.as({}))
            yield* Deferred.succeed(gates.reached, undefined)

            return yield* Effect.never
          }),
      }),
      contribute(agentRun).impl({ name: 'qr', strength: 'normal', match: { keys: ['qr'] }, run: input => start(input.threadId) }),
      contribute(agentInterrupt).around({
        name: 'qr',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
            if (run.kind !== kind) return yield* next(input)
            const cancelled = yield* kernel.invoke(runsStop, { runId: input.runId, force: input.force === true }).pipe(Effect.orDie)

            return { runId: input.runId, state: cancelled.run.state }
          }),
      }),
      contribute(agentSteer).around({
        name: 'qr',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
            if (run.kind !== kind || run.threadId === null) return yield* next(input)
            if (run.state === 'running') {
              const queued = yield* kernel.invoke(agentQueueAdd, { threadId: run.threadId, text: input.text }).pipe(Effect.orDie)
              return { runId: input.runId, queuedId: queued.queued.id, delivered: 'queued' as const }
            }
            const message = yield* kernel.invoke(messagesSend, { thread: run.threadId, parts: [{ _tag: 'Text', text: input.text }] })
            const started = yield* start(run.threadId)

            return { runId: started.runId, messageSeq: message.seq, delivered: 'new-run' as const }
          }),
      }),
    ]),
  })
}

/** The caller is an automation, as an agent's mail (`mail:…`) and a trigger's reminder (`trigger:…`) are. */
const byAutomation = (id: string) => withInvocation({ participant: { id, kind: 'automation' }, scope: {}, correlationId: `by-${id}` })

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

/**
 * A server that stops while the queue sends `text`: the send hangs before its message is posted (`before`) or right after
 * the steer posted it (`after`), `hit` says it got there, and the end of the session cuts it, so the next boot settles it.
 */
const stopsWhileSending = (options: { readonly text: string; readonly when: 'before' | 'after'; readonly hit: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'test-stops-while-sending',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(agentSteer).around({
        name: 'stop-while-sending',
        wrap: next => input =>
          input.text !== options.text
            ? next(input)
            : Effect.gen(function* () {
                if (options.when === 'after') yield* next(input)
                yield* Deferred.succeed(options.hit, undefined)
                return yield* Effect.never
              }),
      }),
    ]),
  })

/** Holds a post of `text` until `release`: a loaded host, where the message lands long after the press. */
const holdsPostingText = (text: string, gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void> }) =>
  definePlugin({
    id: 'fixture-holds-posting',
    version: '1.0.0',
    setup: Effect.succeed([
      contribute(messagesSend).prepare({
        name: 'fixture-holds-posting',
        map: input =>
          input.parts.some(part => part._tag === 'Text' && part.text === text)
            ? Deferred.succeed(gates.reached, undefined).pipe(Effect.andThen(Deferred.await(gates.release)), Effect.as(input))
            : Effect.succeed(input),
      }),
    ]),
  })

/** The first turn parks on the gate; the message queued meanwhile is what the next boot must settle. */
const queuedBehindAGate = (options: { readonly home: string; readonly workspace: string; readonly when: 'before' | 'after' }) =>
  Effect.gen(function* () {
    const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
    const hit = yield* Deferred.make<void>()
    return yield* session(
      {
        home: options.home,
        workspace: options.workspace,
        agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
        plugins: [fixtureTools(gates), stopsWhileSending({ text: 'second', when: options.when, hit })],
        turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['answered before the stop'] }],
      },
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const thread = yield* kernel.invoke(threadsCreate, { title: 'stopped' })
        yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
        yield* kernel.invoke(agentRun, { threadId: thread.id })
        yield* Deferred.await(gates.reached)
        assert.strictEqual((yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })).queued.state, 'queued')
        yield* Deferred.succeed(gates.release, undefined)
        yield* Deferred.await(hit)

        return thread.id
      }),
    )
  })

describe('the message queue', () => {
  // Owner 2026-12-14: a queued message waited 20 hours behind a wake run that hung `running` after its turn completed.
  live('sends a queued message once the turn completed, even while a wake run of the thread still runs', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const hold = yield* Deferred.make<void>()
      const kinds: Array<string | undefined> = []
      const lists = definePlugin({
        id: 'fixture-run-lists',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(runsList).around({
            name: 'lists',
            wrap: next => input =>
              Effect.andThen(
                Effect.sync(() => kinds.push(input.kind)),
                next(input),
              ),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, plugins: [stuckWakeRuntime(hold), lists], turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'stuck wake' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const completed = yield* nextCompleted('')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'sw' })
          yield* Fiber.join(completed)
          yield* kernel
            .invoke(runsStart, {
              kind: 'fixture.stuckwake.turn',
              runId: 'wake-k1-1',
              input: { threadId: thread.id, wake: { keeperId: 'k1' } },
              threadId: thread.id,
            })
            .pipe(Effect.forkDetach)
          yield* kernel
            .invoke(runsList, { kind: 'fixture.stuckwake.turn', threadId: thread.id, states: ['running'] })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: runs => runs.length > 0 }), Effect.timeout('5 seconds'))
          kinds.length = 0
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: texts => texts.includes('human:second') }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'nothing waits behind the wake run')
          // Each installed runtime adds a turn kind: the thread's last turn is one list, not one per runtime.
          assert.notInclude(kinds, 'fixture.stuckwake.turn')
          yield* Deferred.succeed(hold, undefined)
        }),
      )
    }),
  )

  // Owner 2026-12-12: the whole queue went out when a turn ended. A wake run that completes without having read the
  // queued message it overlapped is not the turn that answered it: the next queued message waits.
  live('sends one queued message per answering turn: a wake run that never read the last one sends nothing more', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const wakes = yield* Ref.make(0)
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, plugins: [wakeRuntime(gates, wakes)], turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'one at a time' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'wk' })
          yield* Deferred.await(gates.reached)
          const [run] = yield* kernel.invoke(runsList, { kind: 'fixture.wake.turn', threadId: thread.id })
          assert.strictEqual((yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })).queued.state, 'queued')
          assert.strictEqual((yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'third' })).queued.state, 'queued')
          const next = yield* nextCompleted(run?.runId ?? '')
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(next)
          // The wake run that took `second` completed; give the follower time to act on it.
          yield* Ref.get(wakes).pipe(Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: count => count > 0 }), Effect.timeout('5 seconds'))
          const thirdPosted = yield* kernel.stream(messagesWatch, { thread: thread.id }).pipe(
            Stream.filter(event => texts(event._tag === 'Delta' ? [event.message] : event.messages).includes('human:third')),
            Stream.runHead,
            Effect.timeoutOption('1 second'),
          )
          assert.isTrue(Option.isNone(thirdPosted), 'the follower posted nothing more')
          const listed = (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => message.text)
          assert.deepStrictEqual(listed, ['third'], 'the next message waits for the turn that answers the last one')
          assert.notInclude(yield* messagesOf(thread.id), 'human:third')
        }),
      )
    }),
  )

  live('holds a message while the turn runs, sends it as the next turn once that one completes, and drops a removed one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'queue' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)

          const third = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'third' })
          const second = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.strictEqual(second.queued.state, 'queued', 'a running turn queues the message')
          const listed = () => Effect.map(kernel.invoke(agentQueueList, { threadId: thread.id }), found => found.messages.map(message => message.text))
          assert.deepStrictEqual(yield* listed(), ['third', 'second'])
          // Move puts `second` first; an index past the end means last; a message that is gone moves nothing.
          const moved = yield* kernel.invoke(agentQueueMove, { threadId: thread.id, id: second.queued?.id ?? '', index: 0 })
          assert.deepStrictEqual([moved.moved, moved.messages.map(message => message.text)], [true, ['second', 'third']])
          assert.deepStrictEqual(yield* listed(), ['second', 'third'], 'the order is stored, not only answered')
          assert.isFalse((yield* kernel.invoke(agentQueueMove, { threadId: thread.id, id: 'gone', index: 0 })).moved)
          assert.notInclude(yield* messagesOf(thread.id), 'human:second', 'a queued message is not posted: the running turn never reads it')
          // Remove answers the message it took out (an edit puts its text back in the composer), then nothing.
          assert.strictEqual((yield* kernel.invoke(agentQueueRemove, { threadId: thread.id, id: third.queued?.id ?? '' })).removed?.text, 'third')
          assert.deepStrictEqual(yield* kernel.invoke(agentQueueRemove, { threadId: thread.id, id: third.queued?.id ?? '' }), { removed: null, place: null })

          const next = yield* nextCompleted(run.runId)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(next)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first done', 'human:second', 'agent:second done'])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'sent once, then gone')
          assert.deepStrictEqual(yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: second.queued?.id ?? '' }), { sent: null }, 'never twice')
        }),
      )
    }),
  )

  live('an add with the sender id it already queued stores one row and answers that row', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'twice' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const once = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', clientId: 'composer-1' })
          const twice = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', clientId: 'composer-1' })
          assert.strictEqual(twice.queued?.id, once.queued?.id, 'the second press answers the first row')
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => [message.text, message.state]),
            [['second', 'queued']],
          )
          const find = (clientId: string) => Effect.map(kernel.invoke(agentQueueFind, { threadId: thread.id, clientId }), found => found.state)
          assert.deepStrictEqual([yield* find('composer-1'), yield* find('composer-2')], ['queued', 'missing'])

          // Its answer was lost and it went out since: the same press again answers that message, and posts nothing.
          const next = yield* nextCompleted(run.runId)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(next)
          assert.strictEqual(yield* find('composer-1'), 'posted')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', clientId: 'composer-1' })
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first done', 'human:second', 'agent:second done'])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [])
        }),
      )
    }),
  )

  live('a send the server stopped before its post is queued again on the next boot and sent once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const threadId = yield* queuedBehindAGate({ ...dirs, when: 'before' })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model, tools: [] }] }, turns: [{ text: ['second done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // The boot settles the row on its own, so the answer may already be there: wait on the thread, not a later event.
          const answered = yield* messagesOf(threadId).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: texts => texts.includes('agent:second done') }),
          )
          assert.deepStrictEqual(answered, ['human:first', 'agent:first done', 'human:second', 'agent:second done'])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId })).messages, [], 'sent once, then gone')
        }),
      )
    }),
  )

  live('a send the server stopped after its post is marked uncertain on the next boot and never re-sent on its own', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const threadId = yield* queuedBehindAGate({ ...dirs, when: 'after' })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model }] }, turns: [] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const settled = yield* kernel
            .invoke(agentQueueList, { threadId })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.messages.every(message => message.state !== 'sending') }))
          assert.deepStrictEqual(
            settled.messages.map(message => [message.text, message.state]),
            [['second', 'uncertain']],
          )
          assert.lengthOf(
            (yield* messagesOf(threadId)).filter(text => text === 'human:second'),
            1,
            'posted once, by the server that stopped',
          )
        }),
      )
    }),
  )

  live('several messages added in a row while a turn runs keep their order and go out one turn each', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { text: ['first done'] },
            { text: ['second done'] },
            { text: ['third done'] },
            { text: ['fourth done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'fast presses' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          // Three presses in a row, each with the sender id its own press made.
          const pressed = yield* Effect.forEach(['second', 'third', 'fourth'], (text, at) =>
            kernel.invoke(agentQueueAdd, { threadId: thread.id, text, clientId: `press-${at}` }),
          )
          assert.deepStrictEqual(
            pressed.map(message => message.queued?.text),
            ['second', 'third', 'fourth'],
            'queued in the order they were pressed',
          )
          yield* Deferred.succeed(gates.release, undefined)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: texts => texts.includes('agent:fourth done') }),
            Effect.timeout('8 seconds'),
          )
          assert.deepStrictEqual(yield* messagesOf(thread.id), [
            'human:first',
            'agent:first done',
            'human:second',
            'agent:second done',
            'human:third',
            'agent:third done',
            'human:fourth',
            'agent:fourth done',
          ])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'each sent once, then gone')
        }),
      )
    }),
  )

  live('a message queued with a picture while the turn runs is posted with that picture as the next turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['seen it'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'picture' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/shot.png', mediaType: 'image/png', name: 'shot.png', size: 70 }
          // Queued by someone other than the process's own caller: the message is posted as them, not as the follower that
          // sends it (owner 2026-12-11: a queued message read "project" and left its annotations in the composer).
          const queued = yield* kernel
            .invoke(agentQueueAdd, { threadId: thread.id, text: 'look at this', attachments: [picture] })
            .pipe(withInvocation({ participant: { id: 'person-a', kind: 'human' }, scope: {}, correlationId: 'queue-person-a' }))
          assert.deepStrictEqual(queued.queued?.attachments, [picture], 'the queue keeps the picture with the text')
          const next = yield* nextCompleted(run.runId)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(next)
          const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 500 })
          const sent = page.messages.find(message => message.parts.some(part => part._tag === 'Text' && part.text === 'look at this'))
          assert.deepStrictEqual(sent?.parts, [{ _tag: 'Text', text: 'look at this' }, picture], 'posted whole: the text and its picture')
          assert.strictEqual(sent?.author.id, 'person-a', 'posted as the person who queued it')
          assert.include(yield* messagesOf(thread.id), 'agent:seen it')
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'sent once, then gone')
        }),
      )
    }),
  )

  // A queued picture on an idle thread starts the next turn as the runtime of the thread's last turn, carrying the saved
  // agent the thread keeps as its `agent-loop.agent` (the web's agent select writes or unsets it).
  live('a message with an attachment queued on an idle thread keeps the saved agent its last turn ran as', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            defaultAgent: 'ext',
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'scribe', model: 'ext/unservable' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'saved agent picture' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'scribe', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* nextCompleted('')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'scribe' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(first)
          const second = yield* nextCompleted('')
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/shot.png', mediaType: 'image/png', name: 'shot.png', size: 70 }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at this', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          assert.strictEqual(decodeTurnInput(input).profile, 'scribe')
        }),
      )
    }),
  )

  // The loop's default agent bound to a CLI by its harness carries its profile like any saved agent.
  live('a queued picture keeps the default agent bound to a CLI as its profile', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'default', harness: 'ext', model: 'ext/default' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'default agent picture' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'default', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* nextCompleted('')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'default' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(first)
          const second = yield* nextCompleted('')
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/default.png', mediaType: 'image/png', name: 'default.png', size: 70 }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at this', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          assert.strictEqual(decodeTurnInput(input).profile, 'default')
        }),
      )
    }),
  )

  // A no-harness agent on a thread with its own model runs the thread's model, not its own.
  live('a queued picture keeps the profile but drops the agent model when the thread has its own model', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'plain', model: 'ext/opus' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'thread model picture' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'plain', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(configSet, { key: 'agent-loop.defaultModel', value: 'ext/sonnet', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* nextCompleted('')
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'plain' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* Fiber.join(first)
          const second = yield* nextCompleted('')
          const picture = {
            _tag: 'AttachmentRef' as const,
            uri: 'fixture://queue-test/thread-model.png',
            mediaType: 'image/png',
            name: 'thread-model.png',
            size: 70,
          }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at this', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          const turn = decodeTurnInput(input)
          assert.strictEqual(turn.profile, 'plain')
          assert.isUndefined(turn.model, 'the thread own model stands before the no-harness agent model')
        }),
      )
    }),
  )

  // A queued message whose saved agent was deleted since carries no profile: the runtime decides what that means.
  live('a queued message whose saved agent was deleted passes no profile, leaving the decision to the runtime', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: { defaultAgent: 'ext', agents: [{ id: 'ext', model: 'ext/unservable' }] },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'deleted saved agent' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'gone', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'gone' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(first.runId)
          const second = yield* nextCompleted(first.runId)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/deleted.png', mediaType: 'image/png', name: 'deleted.png', size: 70 }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          assert.isUndefined(decodeTurnInput(input).profile, 'the deleted agent profile was dropped')
          assert.strictEqual(yield* Ref.get(turns), 2, 'the queued message still ran a turn')
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second'])
        }),
      )
    }),
  )

  // A queued message runs the saved agent the thread switched to, not the one the last turn carried.
  live('a queued message runs as the saved agent the thread switched to since the last turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            defaultAgent: 'ext',
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'scribe', harness: 'ext', model: 'ext/scribe' },
              { id: 'reviewer', harness: 'ext', model: 'ext/reviewer' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'switched saved agent' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'scribe', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'scribe' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(first.runId)
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'reviewer', scope: 'thread', thread: thread.id })
          const second = yield* nextCompleted(first.runId)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/switched.png', mediaType: 'image/png', name: 'switched.png', size: 70 }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          const turn = decodeTurnInput(input)
          assert.strictEqual(turn.profile, 'reviewer', 'the queued turn ran as the thread current saved agent')
          assert.strictEqual(turn.model, 'ext/reviewer', 'the queued turn ran the new saved agent model')
          assert.strictEqual(yield* Ref.get(turns), 2)
        }),
      )
    }),
  )

  // A thread whose agent a person cleared runs its queued message on the CLI alone, with no profile.
  live('a queued message runs with no profile after the thread cleared its agent', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            defaultAgent: 'ext',
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'scribe', harness: 'ext', model: 'ext/unservable' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cleared saved agent' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'scribe', scope: 'thread', thread: thread.id })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const first = yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext', profile: 'scribe' })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          yield* settled(first.runId)
          yield* kernel.invoke(configUnset, { key: 'agent-loop.agent', scope: 'thread', thread: thread.id })
          const second = yield* nextCompleted(first.runId)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/cleared.png', mediaType: 'image/png', name: 'cleared.png', size: 70 }
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second', attachments: [picture] })
          const done = Option.getOrThrow(yield* Fiber.join(second))
          const input = (yield* kernel.invoke(runsGet, { runId: done.runId })).input
          assert.isUndefined(decodeTurnInput(input).profile, 'the cleared thread carried no profile')
          assert.strictEqual(yield* Ref.get(turns), 2)
        }),
      )
    }),
  )

  // PR #127: a posted row naming another agent runs as that agent alone, never as the thread's saved agent.
  live('a posted row that names an agent starts that agent with no saved agent profile or model', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          config: true,
          agentLoop: {
            defaultAgent: 'ext',
            agents: [
              { id: 'ext', model: 'ext/unservable' },
              { id: 'scribe', model: 'ext/scribe' },
            ],
          },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'posted row agent' })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'scribe', scope: 'thread', thread: thread.id })
          const message = yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'mail' }] })
          const completed = yield* nextCompleted('')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'mail', posted: { seq: message.seq, agent: 'ext' } })
          yield* Deferred.await(gates.reached)
          yield* Deferred.succeed(gates.release, undefined)
          const done = Option.getOrThrow(yield* Fiber.join(completed))
          const run = yield* kernel.invoke(runsGet, { runId: done.runId })
          assert.strictEqual(run.kind, 'agent.external.ext', 'the row named the agent that runs its turn')
          const turn = decodeTurnInput(run.input)
          assert.isUndefined(turn.profile, 'another agent does not carry the thread saved agent profile')
          assert.isUndefined(turn.model, 'another agent does not carry the thread saved agent model')
        }),
      )
    }),
  )

  live('Send now on a queued message with a picture steers it into the running turn, picture included', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['seen it'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'steer picture' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-test/shot.png', mediaType: 'image/png', name: 'shot.png', size: 70 }
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'look at this', attachments: [picture] })
          const sent = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: queued.queued?.id ?? '' })
          const page = yield* kernel.invoke(messagesList, { thread: thread.id, limit: 500 })
          const posted = page.messages.find(message => message.parts.some(part => part._tag === 'Text' && part.text === 'look at this'))
          assert.deepStrictEqual(sent, { sent: { runId: run.runId, messageId: posted?.id ?? '' } }, 'steered into the turn in flight, as the message it posted')
          assert.deepStrictEqual(posted?.parts, [{ _tag: 'Text', text: 'look at this' }, picture], 'posted whole: the text and its picture')
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'sent once, then gone')
          yield* Deferred.succeed(gates.release, undefined)
          yield* kernel
            .invoke(runsGet, { runId: run.runId })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: detail => detail.state === 'completed' }), Effect.timeout('5 seconds'))
        }),
      )
    }),
  )

  // Owner 2026-12-15: on a thread whose external turn had ended, the composer held the words until the add answered,
  // which waited for the post and the turn's start. The add answers once the row is stored; the send follows it.
  live('sends at once on a thread with no turn running, after answering with the stored row', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const posting = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const slowPost = definePlugin({
        id: 'fixture-slow-post',
        version: '1.0.0',
        setup: Effect.succeed([
          contribute(messagesSend).prepare({
            name: 'fixture-slow-post',
            map: input => Deferred.succeed(posting.reached, undefined).pipe(Effect.andThen(Deferred.await(posting.release)), Effect.as(input)),
          }),
        ]),
      })
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [{ text: ['hello back'] }], plugins: [slowPost] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'idle' })
          const done = yield* nextCompleted('')
          // The post is held: the add answers anyway, with the row it stored.
          const added = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'hello' })
          assert.strictEqual(added.queued.text, 'hello')
          yield* Deferred.await(posting.reached)
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => message.state),
            ['sending'],
            'the row is being sent',
          )
          yield* Deferred.succeed(posting.release, undefined)
          yield* Fiber.join(done)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:hello', 'agent:hello back'])
        }),
      )
    }),
  )

  // Council 2026-12-15: the thread route is the only source a queued message runs on. The queue copied the last turn's
  // bare model, so a pick made in the picker after that turn was ignored and its account and effort dropped.
  live("a queued message runs on the thread's route, not on the model the last turn ran on", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, config: true, agentLoop: {}, turns: [{ text: ['first done'] }, { text: ['second done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'route' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, model: 'scripted/a', wait: true })
          const route = { model: 'scripted/b', account: null, effort: 'low' as const }
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          const done = yield* nextCompleted('')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          yield* Fiber.join(done)
          const [last] = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id, limit: 1 })
          const input = (yield* kernel.invoke(runsGet, { runId: last?.runId ?? '' })).input
          assert.include(JSON.stringify(input), '"route":{"model":"scripted/b","account":null,"effort":"low"}')
          const kept = yield* kernel.invoke(configResolve, { key: 'agent-loop.modelRoute', threadId: thread.id })
          assert.deepStrictEqual(kept.value, route, 'the thread keeps the route it picked')
        }),
      )
    }),
  )

  // Owner 2026-12-16 (Q-B): a remembered route that can no longer run is never swapped; the queued message waits as failed.
  live('a queued message on a thread whose remembered route was lost is refused, never sent on another route', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, config: true, agentLoop: {}, turns: [{ text: ['never asked'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'lost route' })
          // Its account was removed since the thread picked it: no account pays for that route here any more.
          const route = { model, account: 'gone', effort: null }
          yield* kernel.invoke(configSet, { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: thread.id })
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'go' })
          const [failed] = yield* kernel.invoke(agentQueueList, { threadId: thread.id }).pipe(
            Effect.map(listed => listed.messages),
            Effect.repeat({ schedule: Schedule.spaced('50 millis'), until: messages => messages.some(message => message.state === 'failed') }),
            Effect.timeout('10 seconds'),
          )
          assert.include(failed?.error ?? '', 'TurnRouteLost')
          assert.lengthOf(yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id }), 0, 'no turn ran on another route')
        }),
      )
    }),
  )

  // Owner 2026-12-15: the thread's agent is the only agent a queued message runs; a pick made since the last turn wins.
  live("a queued message runs the thread's agent, not the agent the last turn ran", () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const agents = [
        { id: 'reviewer', model },
        { id: 'writer', model },
      ]
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, config: true, agentLoop: { agents }, turns: [{ text: ['first done'] }, { text: ['second done'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'agent' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'reviewer', wait: true })
          yield* kernel.invoke(configSet, { key: 'agent-loop.agent', value: 'writer', scope: 'thread', thread: thread.id })
          const done = yield* nextCompleted('')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          yield* Fiber.join(done)
          const [last] = yield* kernel.invoke(runsList, { kind: 'agent.turn', threadId: thread.id, limit: 1 })
          assert.include(JSON.stringify((yield* kernel.invoke(runsGet, { runId: last?.runId ?? '' })).input), '"agent":"writer"')
        }),
      )
    }),
  )

  // Owner 2026-12-15 (thread dbe0ea6f): Send now on a Claude Code turn that hung `running` only moved the message to the
  // end of the queue, so nothing the person did sent it; stopping the turn was the way out.
  live('Send now on a turn that reads nothing mid-turn keeps the message in its place and names Stop; after a stop it sends', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultAgent: 'qr', agents: [{ id: 'qr', model: 'qr/unservable' }] },
          plugins: [queueingRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'send now on a hung turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'qr' })
          yield* Deferred.await(gates.reached)
          const [hung] = yield* kernel.invoke(runsList, { kind: 'fixture.queueing.turn', threadId: thread.id })
          const second = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'third' })

          const refused = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: second.queued?.id ?? '' }).pipe(Effect.flip)
          assert(refused._tag === 'QueueFailure')
          assert.match(refused.hint, /stopped or fails, it stays queued: press Send now/)
          const waiting = (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages
          assert.deepStrictEqual(
            waiting.map(message => [message.id, message.text, message.state, message.heldBy]),
            [
              [second.queued?.id, 'second', 'queued', hung?.runId ?? null],
              [waiting[1]?.id, 'third', 'queued', null],
            ],
            'the message keeps its row and its place, and nothing was copied',
          )

          // The row's Stop and send: the turn that held it is interrupted, then the same Send now sends it as the next turn.
          const stopped = yield* kernel.invoke(agentInterrupt, { runId: waiting[0]?.heldBy ?? '', force: true })
          assert.strictEqual(stopped.state, 'cancelled')
          const sent = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: second.queued?.id ?? '' })
          assert.isNotNull(sent.sent, 'after the stop, Send now starts the next turn')
          yield* Deferred.await(gates.followed)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second'])
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => message.text),
            ['third'],
          )
        }),
      )
    }),
  )

  /** A thread whose turn was stopped while a person's message and two mails waited behind it. */
  const stoppedWithMail = <E>(use: (threadId: string, stoppedRun: string) => Effect.Effect<void, E, Kernel>) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['next turn'] }, { text: ['turn after'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'stopped with mail' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'mine' })
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'mail one' }).pipe(byAutomation('mail:local'))
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'mail two' }).pipe(byAutomation('mail:local'))
          yield* kernel.invoke(agentInterrupt, { runId: run.runId, force: true })
          yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'cancelled'),
            Stream.runHead,
          )
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first'], 'a stop starts nothing by itself')
          yield* use(thread.id, run.runId)
        }),
      )
    })

  const answered = (threadId: string) =>
    messagesOf(threadId).pipe(
      Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('agent:next turn') }),
      Effect.timeout('5 seconds'),
    )

  // Work item p7hq4mxd: a mail sent to a parked turn stayed queued when that turn was ended, and a newer mail overtook it.
  live('a mail that starts a turn after a stop brings the mails that waited before it, and leaves a person’s message queued', () =>
    stoppedWithMail((threadId, runId) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(agentSteer, { runId, text: 'mail three', mode: 'next-step' }).pipe(byAutomation('mail:local'))
        yield* answered(threadId)
        assert.deepStrictEqual((yield* messagesOf(threadId)).slice(0, 5), [
          'human:first',
          'automation:mail one',
          'automation:mail two',
          'automation:mail three',
          'agent:next turn',
        ])
      }),
    ),
  )

  live('a trigger that fires after a stop starts a turn that reads the mails before it, and leaves a person’s message queued', () =>
    stoppedWithMail(threadId =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(agentQueueAdd, { threadId, text: 'reminder' }).pipe(byAutomation('trigger:a'))
        yield* answered(threadId)
        assert.deepStrictEqual((yield* messagesOf(threadId)).slice(0, 5), [
          'human:first',
          'automation:mail one',
          'automation:mail two',
          'automation:reminder',
          'agent:next turn',
        ])
      }),
    ),
  )

  live('a person’s own message after a stop has a turn of its own: the mails that waited go in the turn after', () =>
    stoppedWithMail((threadId, runId) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* kernel.invoke(agentSteer, { runId, text: 'go on', mode: 'next-step' })
        yield* answered(threadId)
        assert.deepStrictEqual((yield* messagesOf(threadId)).slice(0, 3), ['human:first', 'human:go on', 'agent:next turn'])
      }),
    ),
  )

  // A stopped turn is not a completed one: what waited behind it stays on hold, neither sent nor failed.
  live('a stopped turn leaves the messages queued behind it on hold until Send now sends one', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'stopped' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          const run = yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(gates.reached)
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.strictEqual(queued.queued.state, 'queued', 'the running turn holds it')
          yield* kernel.invoke(agentInterrupt, { runId: run.runId, force: true })
          yield* kernel.stream(runsWatch, { runId: run.runId }).pipe(
            Stream.filter(entry => entry.event._tag === 'Lifecycle' && entry.event.state === 'cancelled'),
            Stream.runHead,
          )
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => [message.text, message.state]),
            [['second', 'queued']],
            'still queued, neither sent nor failed',
          )
          assert.notInclude(yield* messagesOf(thread.id), 'human:second', 'a stop sends nothing on its own')
          const sent = yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: queued.queued?.id ?? '' })
          assert.isNotNull(sent.sent, 'Send now sends it as the next turn')
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: texts => texts.includes('agent:second done') }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second', 'agent:second done'])
        }),
      )
    }),
  )

  live('holds a message while an external runtime’s turn runs and sends it through that runtime once the turn completes', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          // A native agent sharing the runtime's id must not take the queued turn (the loop has no `ext/` provider).
          agentLoop: { defaultAgent: 'ext', agents: [{ id: 'ext', model: 'ext/unservable' }] },
          plugins: [externalRuntime(gates, turns)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'external queue' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext' })
          yield* Deferred.await(gates.reached)

          const second = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.strictEqual(second.queued.state, 'queued', 'the external turn runs: the message waits')
          assert.notInclude(yield* messagesOf(thread.id), 'human:second')

          yield* Deferred.succeed(gates.release, undefined)
          yield* Deferred.await(gates.followed)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second'])
          assert.strictEqual(yield* Ref.get(turns), 2, 'the queued message ran as the runtime’s next turn')
          // The turn runs before the send that started it has taken its row away.
          yield* kernel
            .invoke(agentQueueList, { threadId: thread.id })
            .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.messages.length === 0 }), Effect.timeout('5 seconds'))
        }),
      )
    }),
  )

  // Owner 2026-12-16: under host load a press that landed while the previous queue row was still being posted (the
  // turn it follows had not started yet, so `lastTurn` still read the old completed turn) sent BOTH queued messages.
  live('a message queued while the one before it is still being sent waits for its own turn', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const tool = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      const post = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(tool), holdsPostingText('second', post)],
          turns: [{ toolCalls: [{ name: 'fixture_wait', params: {} }] }, { text: ['first done'] }, { text: ['second done'] }, { text: ['third done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'slow send' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id })
          yield* Deferred.await(tool.reached)
          const second = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.strictEqual(second.queued.state, 'queued')
          // The turn ends and the queue starts sending `second`, whose post the loaded host holds.
          yield* Deferred.succeed(tool.release, undefined)
          yield* Deferred.await(post.reached)
          const early = yield* Effect.forkChild(
            kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.filter(event => texts(event._tag === 'Delta' ? [event.message] : event.messages).includes('human:third')),
              Stream.runHead,
              Effect.timeoutOption('500 millis'),
            ),
            { startImmediately: true },
          )
          // The person queues `third` while `second` is still being sent: it must wait for the next turn.
          const third = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'third' })
          assert.strictEqual(third.queued.state, 'queued')
          assert.isTrue(Option.isNone(yield* Fiber.join(early)), 'third is not posted while second is still being sent')
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => [message.text, message.state]),
            [
              ['second', 'sending'],
              ['third', 'queued'],
            ],
          )
          yield* Deferred.succeed(post.release, undefined)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('agent:third done') }),
            Effect.timeout('8 seconds'),
          )
          assert.deepStrictEqual(yield* messagesOf(thread.id), [
            'human:first',
            'agent:first done',
            'human:second',
            'agent:second done',
            'human:third',
            'agent:third done',
          ])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'each sent once, then gone')
        }),
      )
    }),
  )

  // A starting generation (any plugin turned on or off) or server put back a message another one was sending: it went out twice.
  for (const starts of ['plugin generation', 'server'] as const)
    live(`a message being sent while a new ${starts} starts is posted once`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const release = yield* Deferred.make<void>()
        const reached = yield* Deferred.make<void>()
        const again = yield* Deferred.make<void>()
        const slowPost = definePlugin({
          id: 'fixture-counts-posting',
          version: '1.0.0',
          setup: Effect.succeed([
            contribute(messagesSend).prepare({
              name: 'fixture-counts-posting',
              map: input =>
                Effect.gen(function* () {
                  if (!input.parts.some(part => part._tag === 'Text' && part.text === 'second')) return input
                  if (!(yield* Deferred.succeed(reached, undefined))) yield* Deferred.succeed(again, undefined)
                  yield* Deferred.await(release)

                  return input
                }),
            }),
          ]),
        })
        const options = {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          plugins: [slowPost],
          turns: [{ text: ['first answer'] }, { text: ['second answer'] }, { text: ['sent twice'] }],
        }
        yield* session(
          options,
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'a start during a send' })
            // Recovery sends only on a thread whose last turn completed.
            const first = yield* nextCompleted('')
            yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'first' })
            yield* Fiber.join(first)
            yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
            yield* Deferred.await(reached)
            const sentAgain = Deferred.await(again).pipe(Effect.timeoutOption('1 second'))
            const second =
              starts === 'server'
                ? yield* session(
                    options,
                    Effect.gen(function* () {
                      assert.notStrictEqual(yield* Kernel, kernel, 'a server of its own')

                      return yield* sentAgain
                    }),
                  )
                : yield* Effect.andThen(kernel.refresh(), sentAgain)
            assert.isTrue(Option.isNone(second), `the new ${starts} leaves the message to its sender`)
            yield* Deferred.succeed(release, undefined)
            yield* messagesOf(thread.id).pipe(
              Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('agent:second answer') }),
              Effect.timeout('5 seconds'),
            )
            assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first answer', 'human:second', 'agent:second answer'])
          }),
        )
      }),
    )

  live('a message whose sender crashed is sent once its claim lapsed, not before', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const opened = yield* Deferred.make<SqlClient.SqlClient>()
      const database = definePlugin({
        id: 'fixture-database',
        version: '1.0.0',
        setup: Effect.gen(function* () {
          yield* Deferred.succeed(opened, yield* SqlClient.SqlClient)

          return []
        }),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model, queue: { enabled: true, retryMillis: [20] } },
          plugins: [database],
          turns: [{ text: ['first answer'] }, { text: ['second answer'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const sql = yield* Deferred.await(opened)
          const thread = yield* kernel.invoke(threadsCreate, { title: 'a crashed sender' })
          const first = yield* nextCompleted('')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'first' })
          yield* Fiber.join(first)
          // What a sender killed right after its claim leaves behind.
          const farAhead = 8_000_000_000_000
          yield* sql`INSERT INTO message_queue (id, thread_id, text, created_at, seq, state, sending_until) VALUES ('crashed', ${thread.id}, 'second', 1, 1, 'sending', ${farAhead})`
          const second = yield* nextCompleted('')
          yield* kernel.refresh()
          assert.isTrue(Option.isNone(yield* Fiber.join(second).pipe(Effect.timeoutOption('300 millis'))), 'a live claim is left alone')
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first answer'])
          const sent = yield* nextCompleted('')
          yield* sql`UPDATE message_queue SET sending_until = 1 WHERE id = 'crashed'`
          yield* Fiber.join(sent).pipe(Effect.timeout('5 seconds'))
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first answer', 'human:second', 'agent:second answer'])
        }),
      )
    }),
  )

  // Owner 2026-12-16: two quick presses on a thread waiting on its subagents went out together; one message per turn.
  live('two quick presses on an idle thread post one message per turn, not both at once', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const post = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultModel: model },
          plugins: [holdsPostingText('first', post)],
          turns: [{ text: ['first answer'] }, { text: ['second answer'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'quick presses' })
          const first = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'first' })
          assert.strictEqual(first.queued.state, 'queued')
          yield* Deferred.await(post.reached)
          const early = yield* Effect.forkChild(
            kernel.stream(messagesWatch, { thread: thread.id }).pipe(
              Stream.filter(event => texts(event._tag === 'Delta' ? [event.message] : event.messages).includes('human:second')),
              Stream.runHead,
              Effect.timeoutOption('500 millis'),
            ),
            { startImmediately: true },
          )
          const second = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
          assert.strictEqual(second.queued.state, 'queued')
          assert.isTrue(Option.isNone(yield* Fiber.join(early)), 'the second message is not posted while the first is being sent')
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages.map(message => [message.text, message.state]),
            [
              ['first', 'sending'],
              ['second', 'queued'],
            ],
          )
          yield* Deferred.succeed(post.release, undefined)
          yield* messagesOf(thread.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes('agent:second answer') }),
            Effect.timeout('8 seconds'),
          )
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'agent:first answer', 'human:second', 'agent:second answer'])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [], 'each sent once, then gone')
        }),
      )
    }),
  )
})

describe('a turn that failed on its own', () => {
  for (const { what, reason, limit } of [
    { what: 'its limit', reason: 'Claude usage limit reached; it resets at 14:00', limit: true },
    { what: 'a login', reason: 'the external agent exited with code 1 — Check its quota, or that claude is authenticated', limit: false },
    { what: 'its own error', reason: 'the model refused the request\nwith a second line of detail', limit: false },
  ])
    live(`holds the queue after ${what}, says why, and Send now sends`, () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
        const turns = yield* Ref.make(0)
        yield* session(
          {
            home: dirs.home,
            workspace: dirs.workspace,
            agentLoop: { defaultAgent: 'ext', agents: [{ id: 'ext', model: 'ext/unservable' }] },
            plugins: [externalRuntime(gates, turns, reason)],
            turns: [],
          },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = yield* kernel.invoke(threadsCreate, { title: 'failed turn' })
            yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
            yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext' })
            yield* Deferred.await(gates.reached)
            const { queued } = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'second' })
            assert.isNull((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).held, 'a running turn holds nothing: its end sends')

            yield* Deferred.succeed(gates.release, undefined)
            const waiting = yield* kernel
              .invoke(agentQueueList, { threadId: thread.id })
              .pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.held !== null }), Effect.timeout('5 seconds'))
            assert.include(waiting.held?.reason ?? '', reason.split(/\n| — /u)[0]!)
            assert.strictEqual(waiting.held?.limit, limit, 'a limit is told from any other failure, by its own words and not its hint')
            assert.notInclude(waiting.held?.reason ?? '', 'second line', 'one line, the run keeps the rest')
            assert.notMatch(waiting.held?.reason ?? '', /^\w+(Error|Failure|Failed): /u, "the words, not the error's name")
            assert.deepStrictEqual(
              waiting.messages.map(message => message.state),
              ['queued'],
            )

            yield* kernel.invoke(agentQueueSend, { threadId: thread.id, id: queued.id })
            yield* Deferred.await(gates.followed).pipe(Effect.timeout('5 seconds'))
            assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second'])
          }),
        )
      }),
    )
})

describe('a turn that was cut off', () => {
  const restarted = 'stopped at a restart: the plugins it was started with are no longer loaded'
  const lost = `${deliveryUncertain}: the warm session and its keeper ended before this turn was answered`

  /** The thread's posts by author, the one line about the cut-off turn among them. */
  const linesOf = (threadId: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      Effect.map(kernel.invoke(messagesList, { thread: threadId, limit: 500 }), page =>
        page.messages.flatMap(message =>
          message.parts.flatMap(part =>
            part._tag === 'Text' ? [`${message.author.kind}:${part.text}`] : part._tag === 'Extension' && part.kind === 'agent.cut-off' ? ['cut off'] : [],
          ),
        ),
      ),
    )

  /** A thread whose first turn runs with `queued` waiting behind it, then ends with `reason`. */
  const cutOff = <A, E>(
    options: {
      readonly reason: string
      readonly worker: Effect.Effect<'gone' | 'running' | 'unknown'>
      readonly queued: ReadonlyArray<{ readonly text: string; readonly from: 'human' | 'agent' | 'automation' }>
      readonly proofMillis?: number
    },
    use: (at: { readonly threadId: string; readonly followed: Deferred.Deferred<void> }) => Effect.Effect<A, E, Kernel>,
  ) =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), followed: yield* Deferred.make<void>() }
      const turns = yield* Ref.make(0)
      return yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: {
            defaultAgent: 'ext',
            agents: [{ id: 'ext', model: 'ext/unservable' }],
            // The rechecks follow the shorter of these; the claim is only how often this case looks.
            queue: { claimMillis: 100, ...(options.proofMillis === undefined ? {} : { proofMillis: options.proofMillis }) },
          },
          plugins: [externalRuntime(gates, turns, options.reason, options.worker)],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'cut-off turn' })
          yield* kernel.invoke(messagesSend, { thread: thread.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: thread.id, agent: 'ext' })
          yield* Deferred.await(gates.reached)
          for (const { text, from } of options.queued)
            yield* kernel
              .invoke(agentQueueAdd, { threadId: thread.id, text })
              .pipe(withInvocation({ participant: { id: `${from}-a`, kind: from }, scope: {}, correlationId: `cut-off-${text}` }))
          yield* Deferred.succeed(gates.release, undefined)

          return yield* use({ threadId: thread.id, followed: gates.followed })
        }),
      )
    })

  const heldWith = (threadId: string, words: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel
        .invoke(agentQueueList, { threadId })
        .pipe(
          Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => (found.held?.reason ?? '').includes(words) }),
          Effect.timeout('5 seconds'),
        ),
    )

  for (const { what, reason } of [
    { what: 'a restart', reason: restarted },
    { what: 'a lost process', reason: lost },
  ])
    live(`sends the waiting messages by themselves after ${what} once the old process is gone, with one line that says so`, () =>
      cutOff({ reason, worker: Effect.succeed('gone'), queued: [{ text: 'second', from: 'human' }] }, ({ threadId, followed }) =>
        Effect.gen(function* () {
          yield* Deferred.await(followed).pipe(Effect.timeout('5 seconds'))
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first', 'cut off', 'human:second'])
        }),
      ),
    )

  live('waits while the old process still works, says so, and goes on when it stopped', () =>
    Effect.gen(function* () {
      const worker = yield* Ref.make<'gone' | 'running'>('running')
      yield* cutOff({ reason: lost, worker: Ref.get(worker), queued: [{ text: 'second', from: 'human' }] }, ({ threadId, followed }) =>
        Effect.gen(function* () {
          yield* heldWith(threadId, 'goes on by itself once its old process has stopped')
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first'])
          yield* Ref.set(worker, 'gone')
          yield* Deferred.await(followed).pipe(Effect.timeout('5 seconds'))
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first', 'cut off', 'human:second'])
        }),
      )
    }),
  )

  live('holds a message for Send now when nothing proves in time that the old process stopped', () =>
    cutOff({ reason: lost, worker: Effect.succeed('unknown'), queued: [{ text: 'second', from: 'human' }], proofMillis: 50 }, ({ threadId, followed }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const held = yield* heldWith(threadId, 'nothing proves that its old process stopped')
        assert.deepStrictEqual(yield* linesOf(threadId), ['human:first'])
        yield* kernel.invoke(agentQueueSend, { threadId, id: held.messages[0]!.id })
        yield* Deferred.await(followed).pipe(Effect.timeout('5 seconds'))
        assert.deepStrictEqual(yield* messagesOf(threadId), ['human:first', 'human:second'])
      }),
    ),
  )

  live("sends an agent's mail at once past a person's held message when nothing is known of the old process", () =>
    cutOff(
      {
        reason: lost,
        worker: Effect.succeed('unknown'),
        queued: [
          { text: 'second', from: 'human' },
          { text: 'a mail', from: 'agent' },
        ],
      },
      ({ threadId, followed }) =>
        Effect.gen(function* () {
          yield* Deferred.await(followed).pipe(Effect.timeout('5 seconds'))
          assert.deepStrictEqual((yield* linesOf(threadId)).slice(0, 3), ['human:first', 'cut off', 'agent:a mail'])
        }),
    ),
  )

  live("keeps an agent's mail waiting while the old process is known to work", () =>
    Effect.gen(function* () {
      const worker = yield* Ref.make<'gone' | 'running'>('running')
      yield* cutOff({ reason: lost, worker: Ref.get(worker), queued: [{ text: 'a mail', from: 'agent' }] }, ({ threadId, followed }) =>
        Effect.gen(function* () {
          yield* heldWith(threadId, 'goes on by itself')
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first'])
          yield* Ref.set(worker, 'gone')
          yield* Deferred.await(followed).pipe(Effect.timeout('5 seconds'))
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first', 'cut off', 'agent:a mail'])
        }),
      )
    }),
  )

  /** Reads the thread until `line` is in it. */
  const readUntil = (threadId: string, line: string) =>
    linesOf(threadId).pipe(Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: found => found.includes(line) }), Effect.timeout('5 seconds'))

  // Joins the two rules: a newer mail takes the older ones with it, but not while the cut-off turn's process still works.
  live('a newer mail waits with the older one while the old process works, and both go oldest first once it stopped', () =>
    Effect.gen(function* () {
      const worker = yield* Ref.make<'gone' | 'running'>('running')
      const looks = yield* Ref.make(0)
      const look = Effect.andThen(
        Ref.update(looks, count => count + 1),
        Ref.get(worker),
      )
      yield* cutOff({ reason: lost, worker: look, queued: [{ text: 'mail one', from: 'automation' }] }, ({ threadId }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* heldWith(threadId, 'goes on by itself')
          yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail two' }).pipe(byAutomation('mail:local'))
          // The queue looked at the old process a few more times since the mail came, and still sent nothing.
          const before = yield* Ref.get(looks)
          yield* Ref.get(looks).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: count => count >= before + 4 }),
            Effect.timeout('5 seconds'),
          )
          assert.deepStrictEqual(yield* linesOf(threadId), ['human:first'])
          yield* Ref.set(worker, 'gone')
          assert.deepStrictEqual(yield* readUntil(threadId, 'automation:mail two'), ['human:first', 'cut off', 'automation:mail one', 'automation:mail two'])
        }),
      )
    }),
  )

  live('a newer mail takes the older one with it after a restart when nothing is known of the old process', () =>
    cutOff({ reason: restarted, worker: Effect.succeed('unknown'), queued: [{ text: 'mail one', from: 'automation' }] }, ({ threadId }) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        yield* heldWith(threadId, 'goes on by itself')
        assert.deepStrictEqual(yield* linesOf(threadId), ['human:first'])
        yield* kernel.invoke(agentQueueAdd, { threadId, text: 'mail two' }).pipe(byAutomation('mail:local'))
        assert.deepStrictEqual(yield* readUntil(threadId, 'automation:mail two'), ['human:first', 'automation:mail one', 'automation:mail two'])
      }),
    ),
  )
})

describe('a turn that ends while its message is still being sent', () => {
  /**
   * A turn may be over before `agent.run` answers the queue that started it. The first turn of the thread under test holds
   * that answer until the queue has seen the turn end: it handles ends in order, so once it sent the message behind a
   * second thread's turn, which ends later, it is done with this one.
   */
  const within = (signal: Deferred.Deferred<void>, what: string) =>
    Effect.map(Effect.timeoutOption(Deferred.await(signal), '2 seconds'), came => assert.isTrue(Option.isSome(came), what))

  live('sends the next message too, though the queue saw the end before the send was over', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const kind = 'fixture.short.turn'
      const gate = Effect.all({ reached: Deferred.make<void>(), release: Deferred.make<void>(), followed: Deferred.make<void>() })
      const short = yield* gate
      const other = yield* gate
      const otherThread = yield* Ref.make('')
      const seen = yield* Ref.make<ReadonlyArray<string>>([])
      const runtime = definePlugin({
        id: 'fixture-short-turns',
        version: '1.0.0',
        setup: Effect.succeed([
          ...runKind({
            kind,
            description: 'A fixture turn that ends before its start is answered.',
            input: Schema.Struct({ threadId: Schema.String }),
            output: Schema.Struct({}),
            startOperation: agentRun.id,
            run: ({ threadId }) =>
              Effect.gen(function* () {
                const gates = threadId === (yield* Ref.get(otherThread)) ? other : short
                if ((yield* Ref.getAndUpdate(seen, threads => [...threads, threadId])).includes(threadId))
                  return yield* Deferred.succeed(gates.followed, undefined).pipe(Effect.as({}))
                yield* Deferred.succeed(gates.reached, undefined)
                yield* Deferred.await(gates.release)

                return {}
              }),
          }),
          // Around, not an implementation of its own: the queue names no agent on a thread that never ran a turn.
          contribute(agentRun).around({
            name: 'ext',
            band: 'policy',
            wrap:
              () =>
              ({ threadId }) =>
                Effect.gen(function* () {
                  const kernel = yield* Kernel
                  const turn = kernel.invoke(runsStart, { kind, input: { threadId }, threadId })
                  const first = !(yield* Ref.get(seen)).includes(threadId)
                  if (threadId === (yield* Ref.get(otherThread)) || !first) yield* Effect.forkDetach(turn)
                  else {
                    yield* turn.pipe(Effect.orDie)
                    yield* Deferred.succeed(other.release, undefined)
                    yield* Deferred.await(other.followed)
                  }

                  return { runId: 'pending', started: true, state: 'queued' as const }
                }),
          }),
          // The message behind a turn that ended is sent as a steer on it: posted, and the next turn starts.
          contribute(agentSteer).around({
            name: 'ext',
            band: 'policy',
            wrap: () => input =>
              Effect.gen(function* () {
                const kernel = yield* Kernel
                const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
                const threadId = run.threadId ?? ''
                const message = yield* kernel.invoke(messagesSend, { thread: threadId, parts: [{ _tag: 'Text', text: input.text }] })
                yield* Effect.forkDetach(kernel.invoke(runsStart, { kind, input: { threadId }, threadId }))

                return { runId: 'pending', messageSeq: message.seq, delivered: 'new-run' as const }
              }),
          }),
        ]),
      })
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { defaultAgent: 'ext', agents: [{ id: 'ext', model: 'ext/unservable' }] },
          plugins: [runtime],
          turns: [],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const second = yield* kernel.invoke(threadsCreate, { title: 'ends later' })
          yield* Ref.set(otherThread, second.id)
          yield* kernel.invoke(agentQueueAdd, { threadId: second.id, text: 'other one' })
          yield* within(other.reached, 'the second thread’s turn runs')
          yield* kernel.invoke(agentQueueAdd, { threadId: second.id, text: 'other two' })

          const thread = yield* kernel.invoke(threadsCreate, { title: 'short turn' })
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'one' })
          yield* within(short.reached, 'the short turn runs')
          yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'two' })
          yield* Deferred.succeed(short.release, undefined)
          yield* within(other.followed, 'the queue handled the end of both first turns')

          yield* within(short.followed, 'the message behind the short turn was sent')
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:one', 'human:two'])
        }),
      )
    }),
  )
})

describe('moving a queued message to another thread', () => {
  live('moves queued messages to a busy thread with their sender and attachments, and posts them once its gate opens', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { text: ['a done'] },
            { text: ['b done'] },
            { text: ['carry answered'] },
            { text: ['spare'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(threadsCreate, { title: 'busy source' })
          const b = yield* kernel.invoke(threadsCreate, { title: 'busy target' })
          yield* Effect.all(
            [
              kernel.invoke(messagesSend, { thread: a.id, parts: [{ _tag: 'Text', text: 'first a' }] }),
              kernel.invoke(messagesSend, { thread: b.id, parts: [{ _tag: 'Text', text: 'first b' }] }),
            ],
            { discard: true },
          )
          yield* Effect.all([kernel.invoke(agentRun, { threadId: a.id }), kernel.invoke(agentRun, { threadId: b.id })], {
            concurrency: 'unbounded',
            discard: true,
          })
          yield* Deferred.await(gates.reached)

          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-transfer/pic.png', mediaType: 'image/png', name: 'pic.png', size: 42 }
          const carry = yield* kernel
            .invoke(agentQueueAdd, { threadId: a.id, text: 'carry' })
            .pipe(withInvocation({ participant: { id: 'person-a', kind: 'human' }, scope: {}, correlationId: 'queue-transfer-a' }))
          const pics = yield* kernel.invoke(agentQueueAdd, { threadId: a.id, text: 'pics', attachments: [picture] })
          const carryId = carry.queued?.id ?? ''
          const picsId = pics.queued?.id ?? ''

          const movedCarry = yield* kernel.invoke(agentQueueTransfer, { threadId: a.id, id: carryId, toThreadId: b.id })
          const movedPics = yield* kernel.invoke(agentQueueTransfer, { threadId: a.id, id: picsId, toThreadId: b.id })
          assert.deepStrictEqual([movedCarry.moved?.threadId, movedCarry.drafted], [b.id, false])
          assert.deepStrictEqual([movedPics.moved?.threadId, movedPics.drafted], [b.id, false])

          const onB = (yield* kernel.invoke(agentQueueList, { threadId: b.id })).messages
          assert.deepStrictEqual(
            onB.map(message => [message.id, message.text, message.attachments]),
            [
              [carryId, 'carry', []],
              [picsId, 'pics', [picture]],
            ],
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: a.id })).messages, [], 'nothing waits on the source')

          assert.strictEqual((yield* kernel.invoke(agentQueueRemove, { threadId: b.id, id: picsId })).removed?.id, picsId)
          yield* Deferred.succeed(gates.release, undefined)
          yield* messagesOf(b.id).pipe(
            Effect.repeat({ schedule: Schedule.spaced('20 millis'), until: texts => texts.includes('human:carry') }),
            Effect.timeout('5 seconds'),
          )
          const page = yield* kernel.invoke(messagesList, { thread: b.id, limit: 500 })
          const posted = page.messages.find(message => message.parts.some(part => part._tag === 'Text' && part.text === 'carry'))
          assert.strictEqual(posted?.author.id, 'person-a', 'posted as the person who queued it')
          assert.notInclude(yield* messagesOf(a.id), 'human:carry')
          assert.notInclude(yield* messagesOf(b.id), 'human:pics', 'the removed one never went out')
        }),
      )
    }),
  )

  live('puts a message moved to an idle thread in its composer draft and sends nothing', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { text: ['first done'] },
            { text: ['spare'] },
            { text: ['spare'] },
            { text: ['spare'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(threadsCreate, { title: 'busy source' })
          const c = yield* kernel.invoke(threadsCreate, { title: 'idle target' })
          yield* kernel.invoke(messagesSend, { thread: a.id, parts: [{ _tag: 'Text', text: 'first' }] })
          yield* kernel.invoke(agentRun, { threadId: a.id })
          yield* Deferred.await(gates.reached)
          const picture = { _tag: 'AttachmentRef' as const, uri: 'fixture://queue-transfer/draft.png', mediaType: 'image/png', name: 'draft.png', size: 42 }
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: a.id, text: 'moved text', attachments: [picture] })

          const answer = yield* kernel.invoke(agentQueueTransfer, { threadId: a.id, id: queued.queued?.id ?? '', toThreadId: c.id })
          assert.isTrue(answer.drafted, 'the idle target takes it in its composer draft')
          assert.strictEqual(answer.moved?.text, 'moved text')
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: a.id })).messages, [])
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: c.id })).messages, [], 'nothing waits in the target queue')
          assert.deepStrictEqual(yield* messagesOf(c.id), [], 'the idle target runs nothing')
          const opened = yield* kernel.invoke(draftsOpen, { thread: c.id, purpose: 'composer' })
          assert.strictEqual(opened.text, 'moved text', 'the target draft holds the text')
          const crdt = yield* DraftDocuments.load()
          const parts = crdt.meta(opened.state, 'parts')
          assert.isTrue(Result.isSuccess(parts))
          if (Result.isSuccess(parts)) {
            const stored = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(MessagePart)))(parts.success)
            assert.deepStrictEqual(stored, [picture], 'the target draft holds its pictures')
          }
          yield* Deferred.succeed(gates.release, undefined)
        }),
      )
    }),
  )

  live('refuses to move a message that is being sent now', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const threadId = yield* queuedBehindAGate({ ...dirs, when: 'before' })
      const hit = yield* Deferred.make<void>()
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model }] },
          plugins: [stopsWhileSending({ text: 'second', when: 'before', hit })],
          turns: [{ text: ['second done'] }],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* Deferred.await(hit)
          const sending = (yield* kernel.invoke(agentQueueList, { threadId })).messages.find(message => message.state === 'sending')
          assert.isDefined(sending, 'the row is being sent')
          const other = yield* kernel.invoke(threadsCreate, { title: 'other' })
          const refused = yield* Effect.flip(kernel.invoke(agentQueueTransfer, { threadId, id: sending?.id ?? '', toThreadId: other.id }))
          assert.strictEqual(refused._tag, 'QueueFailure')
          if (refused._tag === 'QueueFailure') assert.include(refused.message, 'being sent now')
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId })).messages.map(message => [message.id, message.threadId]),
            [[sending?.id, threadId]],
            'the row stays in its thread',
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: other.id })).messages, [])
        }),
      )
    }),
  )

  live('a guest queued on one thread cannot move a message to a thread it is not shared with', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      const gates = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
      yield* session(
        {
          home: dirs.home,
          workspace: dirs.workspace,
          agentLoop: { agents: [{ id: 'default', model, tools: ['fixture.wait'] }] },
          plugins: [fixtureTools(gates)],
          turns: [
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { toolCalls: [{ name: 'fixture_wait', params: {} }] },
            { text: ['a done'] },
            { text: ['b done'] },
            { text: ['c done'] },
          ],
        },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const a = yield* kernel.invoke(threadsCreate, { title: 'shared source' })
          const b = yield* kernel.invoke(threadsCreate, { title: 'private target' })
          yield* Effect.all(
            [
              kernel.invoke(messagesSend, { thread: a.id, parts: [{ _tag: 'Text', text: 'first a' }] }),
              kernel.invoke(messagesSend, { thread: b.id, parts: [{ _tag: 'Text', text: 'first b' }] }),
            ],
            { discard: true },
          )
          yield* Effect.all([kernel.invoke(agentRun, { threadId: a.id }), kernel.invoke(agentRun, { threadId: b.id })], {
            concurrency: 'unbounded',
            discard: true,
          })
          yield* Deferred.await(gates.reached)
          yield* kernel.invoke(threadsShare, { thread: a.id, with: 'guest:inv_q:*', rights: ['read', 'queue'] })
          const guest = withInvocation({ participant: { id: 'guest:inv_q:1', kind: 'human' }, scope: {}, correlationId: 'queue-guest' })
          const queued = yield* kernel.invoke(agentQueueAdd, { threadId: a.id, text: 'carry' }).pipe(guest)
          const id = queued.queued?.id ?? ''

          const refused = yield* Effect.flip(kernel.invoke(agentQueueTransfer, { threadId: a.id, id, toThreadId: b.id }).pipe(guest))
          assert.strictEqual(refused._tag, 'OperationDenied')
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: a.id })).messages.map(message => message.id),
            [id],
            'the row stays in the source thread',
          )
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: b.id })).messages, [])

          yield* kernel.invoke(threadsShare, { thread: b.id, with: 'guest:inv_q:*', rights: ['read', 'queue'] })
          const moved = yield* kernel.invoke(agentQueueTransfer, { threadId: a.id, id, toThreadId: b.id }).pipe(guest)
          assert.strictEqual(moved.moved?.threadId, b.id)
          assert.isFalse(moved.drafted, 'the busy target queues it')
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: a.id })).messages, [])
          assert.deepStrictEqual(
            (yield* kernel.invoke(agentQueueList, { threadId: b.id })).messages.map(message => message.id),
            [id],
          )
          yield* Deferred.succeed(gates.release, undefined)
        }),
      )
    }),
  )
})
