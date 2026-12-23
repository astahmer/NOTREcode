import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesList, messagesSend, threadsCreate, threadsGet } from '@notrecode/threads/contracts'
import { Effect, type Scope } from 'effect'
import { threadsShare } from '@notrecode/members/contracts'
import { agentQueueAdd, agentQueueFind, agentQueueList, agentQueuePause, agentQueueSend, agentQueueSendAll } from '../src/queue-contracts.ts'
import { scratch, session } from './harness.ts'

/**
 * What an invited guest may do and is refused on a thread's queue, asked through the real guard of the runtime a release boots.
 */

const as = (id: string, correlationId = `corr-${id}`) => withInvocation({ participant: { id, kind: 'human' }, scope: {}, correlationId })
const guest = as('guest:inv_q:1')
const viewer = as('guest:inv_v:1')

const waitingId = 'client-waiting'
const postedId = 'client-posted'

interface Threads {
  /** Shared with `guest` to read, queue and steer, and with `viewer` to read. */
  readonly shared: string
  /** Shared with nobody. */
  readonly unshared: string
  /** The words that wait on a thread, as the owner reads them. */
  readonly waiting: (threadId: string) => Effect.Effect<ReadonlyArray<string>, unknown>
}

/** Two threads that each hold one posted message and one that waits in a paused queue, so nothing leaves by itself. */
const live = (name: string, body: (threads: Threads) => Effect.Effect<void, unknown, Kernel>) =>
  it.live(
    name,
    () => {
      const test: Effect.Effect<void, unknown, NodeServices.NodeServices | Scope.Scope> = Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, workspace: dirs.workspace, agentLoop: { agents: [{ id: 'default', model: 'scripted/default' }] }, turns: [] },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const thread = (title: string) =>
              Effect.gen(function* () {
                const { id } = yield* kernel.invoke(threadsCreate, { title })
                yield* kernel.invoke(agentQueuePause, { threadId: id })
                yield* kernel.invoke(messagesSend, { thread: id, parts: [{ _tag: 'Text', text: 'posted' }] }).pipe(as('root', postedId))
                yield* kernel.invoke(agentQueueAdd, { threadId: id, text: 'waits', clientId: waitingId })

                return id
              })
            const shared = yield* thread('shared')
            const unshared = yield* thread('unshared')
            yield* kernel.invoke(threadsShare, { thread: shared, with: 'guest:inv_q:*', rights: ['read', 'queue', 'steer'] })
            yield* kernel.invoke(threadsShare, { thread: shared, with: 'guest:inv_v:*', rights: ['read'] })
            yield* body({
              shared,
              unshared,
              waiting: threadId => Effect.map(kernel.invoke(agentQueueList, { threadId }), listed => listed.messages.map(message => message.text)),
            })
          }),
        )
      })
      return Effect.scoped(Effect.provide(test, NodeServices.layer))
    },
    10_000,
  )

/** The whole refusal a caller is given, with the thread id it named itself taken out: what is left must not tell two threads apart. */
const refusal = <A, E, R>(call: Effect.Effect<A, E, R>, named: string) =>
  Effect.map(Effect.flip(call), error => JSON.stringify(error).replaceAll(named, '<thread>'))

describe("a guest on a thread's queue", () => {
  live('is refused sendAll and find on a thread not shared with them, and nothing leaves its queue', ({ shared, unshared, waiting }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      assert.strictEqual((yield* kernel.invoke(agentQueueFind, { threadId: shared, clientId: waitingId }).pipe(guest)).state, 'queued', 'theirs answers')
      const sendAll = yield* Effect.flip(kernel.invoke(agentQueueSendAll, { threadId: unshared }).pipe(guest))
      assert.strictEqual(sendAll._tag, 'OperationDenied')
      const find = yield* Effect.flip(kernel.invoke(agentQueueFind, { threadId: unshared, clientId: waitingId }).pipe(guest))
      assert.strictEqual(find._tag, 'OperationDenied')
      assert.deepStrictEqual(yield* waiting(unshared), ['waits'])
    }),
  )

  live('sends the whole queue of a thread shared with them to steer', ({ shared, waiting }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const answer = yield* kernel.invoke(agentQueueSendAll, { threadId: shared }).pipe(guest)
      assert.lengthOf(answer.sent, 1)
      assert.isNull(answer.stopped)
      assert.deepStrictEqual(yield* waiting(shared), [])
    }),
  )

  live('who may only read is refused sendAll, as agent.queue.send refuses them, and nothing leaves the queue', ({ shared, waiting }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const listed = yield* kernel.invoke(agentQueueList, { threadId: shared }).pipe(viewer)
      const send = yield* Effect.flip(kernel.invoke(agentQueueSend, { threadId: shared, id: listed.messages[0]?.id ?? '' }).pipe(viewer))
      assert.strictEqual(send._tag, 'OperationDenied')
      const sendAll = yield* Effect.flip(kernel.invoke(agentQueueSendAll, { threadId: shared }).pipe(viewer))
      assert.strictEqual(sendAll._tag, 'OperationDenied')
      assert.deepStrictEqual(yield* waiting(shared), ['waits'])
    }),
  )

  live('is told the same by find on a thread not shared with them whether the message waits, was posted or never was', ({ unshared }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const states = yield* Effect.forEach([waitingId, postedId, 'client-never'], clientId =>
        Effect.map(kernel.invoke(agentQueueFind, { threadId: unshared, clientId }), found => found.state),
      )
      assert.deepStrictEqual(states, ['queued', 'posted', 'missing'], 'the owner is told which')
      const find = (clientId: string) => refusal(kernel.invoke(agentQueueFind, { threadId: unshared, clientId }).pipe(guest), unshared)
      const never = yield* find('client-never')
      assert.include(never, 'OperationDenied')
      assert.strictEqual(yield* find(waitingId), never)
      assert.strictEqual(yield* find(postedId), never)
    }),
  )

  live('is told to ask for a new invitation by every call on a thread not open to them, in one wording', ({ unshared }) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const absent = '00000000-0000-4000-8000-000000000000'
      const calls = {
        'agent.queue.list': (threadId: string) => refusal(kernel.invoke(agentQueueList, { threadId }).pipe(guest), threadId),
        'agent.queue.send': (threadId: string) => refusal(kernel.invoke(agentQueueSend, { threadId, id: 'q1' }).pipe(guest), threadId),
        'agent.queue.sendAll': (threadId: string) => refusal(kernel.invoke(agentQueueSendAll, { threadId }).pipe(guest), threadId),
        'agent.queue.find': (threadId: string) => refusal(kernel.invoke(agentQueueFind, { threadId, clientId: waitingId }).pipe(guest), threadId),
        'messages.list': (threadId: string) => refusal(kernel.invoke(messagesList, { thread: threadId }).pipe(guest), threadId),
        'threads.get': (threadId: string) => refusal(kernel.invoke(threadsGet, { thread: threadId }).pipe(guest), threadId),
      }
      for (const [operation, call] of Object.entries(calls)) {
        const told = yield* call(unshared)
        assert.include(told, 'OperationDenied', operation)
        assert.include(told, 'ask the person who invited you for a new invitation', operation)
        assert.strictEqual(yield* call(absent), told, operation)
      }
      const owner = yield* Effect.flip(kernel.invoke(threadsGet, { thread: absent }))
      assert.strictEqual(owner._tag, 'ThreadNotFound', 'the owner is told there is no such thread')
    }),
  )
})
