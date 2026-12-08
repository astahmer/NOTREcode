import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute, definePlugin, Kernel } from '@maocode/kernel'
import { runKind, runsGet, runsStart, runsWatch } from '@maocode/runs'
import { type Message, messagesList, messagesSend, threadsCreate } from '@maocode/threads/contracts'
import { Deferred, Effect, Fiber, Ref, Schema, type Scope, Stream } from 'effect'
import { agentRun, agentSteer } from '../src/index.ts'
import { agentQueueAdd, agentQueueList, agentQueueMove, agentQueueRemove, agentQueueSend } from '../src/queue-contracts.ts'
import { fixtureTools, scratch, session } from './harness.ts'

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
 * An external runtime as agent-runtimes contributes one: its own turn kind started by `agent.run { agent: 'ext' }`, and
 * a steer on one of its turns posts the message and starts the next turn once that one ended. Its first turn waits on
 * `gates`; every turn records the thread it ran on.
 */
const externalRuntime = (
  gates: { readonly reached: Deferred.Deferred<void>; readonly release: Deferred.Deferred<void>; readonly followed: Deferred.Deferred<void> },
  turns: Ref.Ref<number>,
) => {
  const kind = 'fixture.external.turn'
  const start = (threadId: string) =>
    Effect.flatMap(Effect.service(Kernel), kernel =>
      kernel
        .invoke(runsStart, { kind, input: { threadId }, threadId })
        .pipe(Effect.forkDetach, Effect.as({ runId: 'pending', started: true, state: 'queued' as const })),
    )
  return definePlugin({
    id: 'fixture-external-runtime',
    version: '1.0.0',
    setup: Effect.succeed([
      ...runKind({
        kind,
        description: 'A fixture external turn.',
        input: Schema.Struct({ threadId: Schema.String }),
        output: Schema.Struct({}),
        startOperation: agentRun.id,
        run: () =>
          Effect.gen(function* () {
            if ((yield* Ref.getAndUpdate(turns, count => count + 1)) > 0) return yield* Deferred.succeed(gates.followed, undefined).pipe(Effect.as({}))
            yield* Deferred.succeed(gates.reached, undefined)
            yield* Deferred.await(gates.release)
            return {}
          }),
      }),
      contribute(agentRun).impl({ name: 'ext', strength: 'normal', match: { keys: ['ext'] }, run: input => start(input.threadId) }),
      contribute(agentSteer).around({
        name: 'ext',
        band: 'policy',
        wrap: next => input =>
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const run = yield* kernel.invoke(runsGet, { runId: input.runId }).pipe(Effect.orDie)
            if (run.kind !== kind || run.threadId === null) return yield* next(input)
            const message = yield* kernel.invoke(messagesSend, { thread: run.threadId, parts: [{ _tag: 'Text', text: input.text }] })
            const started = yield* start(run.threadId)
            return { runId: started.runId, messageSeq: message.seq, delivered: 'new-run' as const }
          }),
      }),
    ]),
  })
}

const live = <A, E>(name: string, test: () => Effect.Effect<A, E, NodeServices.NodeServices | Scope.Scope>) =>
  it.live(name, () => Effect.scoped(Effect.provide(test(), NodeServices.layer)), 10_000)

describe('the message queue', () => {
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
          assert.isNull(second.sent, 'a running turn queues the message')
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
          assert.deepStrictEqual(yield* kernel.invoke(agentQueueRemove, { threadId: thread.id, id: third.queued?.id ?? '' }), { removed: null })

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

  live('sends at once on a thread with no turn running', () =>
    Effect.gen(function* () {
      const dirs = yield* scratch
      yield* session(
        { home: dirs.home, workspace: dirs.workspace, agentLoop: { defaultModel: model }, turns: [{ text: ['hello back'] }] },
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const thread = yield* kernel.invoke(threadsCreate, { title: 'idle' })
          const done = yield* nextCompleted('')
          const added = yield* kernel.invoke(agentQueueAdd, { threadId: thread.id, text: 'hello' })
          assert.isNull(added.queued)
          assert.isNotNull(added.sent)
          yield* Fiber.join(done)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:hello', 'agent:hello back'])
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
          assert.isNull(second.sent, 'the external turn runs: the message waits')
          assert.notInclude(yield* messagesOf(thread.id), 'human:second')

          yield* Deferred.succeed(gates.release, undefined)
          yield* Deferred.await(gates.followed)
          assert.deepStrictEqual(yield* messagesOf(thread.id), ['human:first', 'human:second'])
          assert.strictEqual(yield* Ref.get(turns), 2, 'the queued message ran as the runtime’s next turn')
          assert.deepStrictEqual((yield* kernel.invoke(agentQueueList, { threadId: thread.id })).messages, [])
        }),
      )
    }),
  )
})
