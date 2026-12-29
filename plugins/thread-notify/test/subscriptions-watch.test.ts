import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Queue, Stream } from 'effect'
import { threadsMute, threadsSubscribe, threadsSubscriptions, threadsSubscriptionsWatch, threadsUnsubscribe } from '../src/contracts.ts'
import { agentOn, agentThread, scratch, session } from './harness.ts'

/** What the cards beside both threads follow: one event for each change of a pair, whoever makes it. */

/** A cold SQLite boot, which loads every built-in when it is a worker's first. */
const timeout = 120_000

describe('thread-notify: following one thread’s subscriptions', () => {
  it.live(
    'tells both threads of a pair each time it changes, and nobody when nothing did',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script: () => ({ text: ['done'] }) },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* kernel.invoke(threadsCreate, { title: 'Child' })
            const other = yield* kernel.invoke(threadsCreate, { title: 'Other' })
            const follow = (thread: string) =>
              Effect.gen(function* () {
                const queue = yield* Queue.unbounded<{ readonly at: number }>()
                yield* kernel.stream(threadsSubscriptionsWatch, { thread }).pipe(
                  Stream.runForEach(event => Queue.offer(queue, event)),
                  Effect.forkScoped,
                )
                const next = Queue.take(queue).pipe(Effect.timeout('6 seconds'))
                // The first event answers the subscription itself: from here on, every change is one event.
                yield* next

                return { next, waiting: Queue.size(queue) }
              })
            const [onLead, onChild, onOther] = yield* Effect.all([follow(lead.id), follow(child.id), follow(other.id)])
            const told = Effect.all([onLead.next, onChild.next])
            const pair = { threadId: child.id, subscriberThreadId: lead.id }

            yield* kernel.invoke(threadsSubscribe, pair)
            yield* told
            yield* kernel.invoke(threadsMute, { thread: lead.id, target: child.id, muted: true })
            yield* told
            const read = yield* kernel.invoke(threadsSubscriptions, { thread: lead.id })
            assert.strictEqual(read.watching[0]?.state, 'muted', 'the answer says it in a word a row can draw')
            // Muted already: nothing changed, so nobody reads again.
            yield* kernel.invoke(threadsMute, { thread: lead.id, target: child.id, muted: true })
            yield* kernel.invoke(threadsMute, { thread: lead.id, target: child.id, muted: false })
            yield* told
            yield* kernel.invoke(threadsUnsubscribe, pair)
            yield* told
            assert.deepStrictEqual(yield* Effect.all([onLead.waiting, onChild.waiting, onOther.waiting]), [0, 0, 0])

            // The one an agent's create records is told as well.
            yield* agentThread(kernel, { creator: lead.id, title: 'Fix the parser' })
            yield* onLead.next

            const refused = yield* kernel
              .stream(threadsSubscriptionsWatch, { thread: lead.id })
              .pipe(Stream.runHead, withInvocation(agentOn(child.id)), Effect.flip)
            assert.strictEqual(refused._tag, 'ThreadWatchRefused', 'a thread follows only its own')
          }),
        )
      }),
    timeout,
  )
})
