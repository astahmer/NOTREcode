import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsList } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect } from 'effect'
import { threadsSubscribe, threadsSubscriptions } from '../src/contracts.ts'
import { agentOn, nextNotice, noticeFeed, noticesOf, prompt, scratch, session, textOf } from './harness.ts'

/**
 * `threads.subscribe` (owner-approved 2026-12-05): a person or an agent makes one thread hear another by name, choosing
 * which events it hears; the loop guard the watches recorded by `threads.create` use refuses a pair that would make two
 * threads wake each other forever.
 */

/** Cold SQLite boots with scripted turns; the default is too tight for a runtime boot plus several turns. */
const timeout = 10_000

const person = human('alice', { correlationId: 'subscribe-test' })

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

const script = (request: ModelRequest) => (userText(request).includes('[thread notification]') ? { text: ['acknowledged'] } : { text: ['parser fixed'] })

describe('thread-notify: threads.subscribe', () => {
  it.live(
    'a person subscribes one thread to another: its turn ends arrive and wake it; a turn-less choice hears none',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const worker = yield* kernel.invoke(threadsCreate, { title: 'Fix the parser' })
            const quiet = yield* kernel.invoke(threadsCreate, { title: 'Reviewer' })

            // The goal-only subscription is recorded first: notifications go out in recorded order, so one it wrongly got
            // would land before the lead's.
            yield* kernel.invoke(threadsSubscribe, { threadId: worker.id, subscriberThreadId: quiet.id, events: ['goal'] }).pipe(withInvocation(person))
            const first = yield* kernel.invoke(threadsSubscribe, { threadId: worker.id, subscriberThreadId: lead.id }).pipe(withInvocation(person))
            assert.deepStrictEqual(first, { subscribed: true, events: ['turn', 'question', 'goal'] })
            const listed = yield* kernel.invoke(threadsSubscriptions, { thread: worker.id }).pipe(withInvocation(person))
            assert.sameDeepMembers(
              listed.watchers.map(entry => [entry.thread, entry.source, entry.events]),
              [
                [quiet.id, 'manual', ['goal']],
                [lead.id, 'manual', ['turn', 'question', 'goal']],
              ],
            )

            const feed = yield* noticeFeed(kernel, lead.id)
            yield* prompt(kernel, worker.id, 'fix it')
            assert.include(textOf(yield* nextNotice(feed)), 'status: completed')
            // The notification is posted first and the wake started right after it, so a read taken the instant the notification
            // lands is early: wait for the run the wake starts, as the other notification tests do.
            const woke = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }).pipe(Effect.repeat({ until: runs => runs.length >= 1 }))
            assert.lengthOf(woke, 1, 'the notification woke the lead once')
            assert.lengthOf(yield* noticesOf(kernel, quiet.id), 0, 'a subscription that chose only goals hears no turn end')

            // Subscribing again changes the events in place: still one pair.
            const again = yield* kernel
              .invoke(threadsSubscribe, { threadId: worker.id, subscriberThreadId: quiet.id, events: ['turn'] })
              .pipe(withInvocation(person))
            assert.deepStrictEqual(again, { subscribed: false, events: ['turn'] })
          }),
        )
      }),
    timeout,
  )

  it.live(
    'a subscriber thread nothing picked a model for keeps its notifications without a turn: nothing wakes it on a default',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script, unrouted: true },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const worker = yield* kernel.invoke(threadsCreate, { title: 'Fix the parser' })
            yield* kernel.invoke(threadsSubscribe, { threadId: worker.id, subscriberThreadId: lead.id }).pipe(withInvocation(person))
            const feed = yield* noticeFeed(kernel, lead.id)

            yield* prompt(kernel, worker.id, 'fix it')
            assert.include(textOf(yield* nextNotice(feed)), 'status: completed')
            // The second notification goes out after the first one's wake was tried, so the count below sees both tries.
            yield* prompt(kernel, worker.id, 'fix it again')
            assert.include(textOf(yield* nextNotice(feed)), 'status: completed')
            assert.lengthOf(yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' }), 0, 'no notification woke the lead')
            assert.lengthOf(yield* noticesOf(kernel, lead.id), 2)
          }),
        )
      }),
    timeout,
  )

  it.live(
    'the loop guard refuses a pair that closes a cycle and a thread hearing itself, and a thread subscribes only itself',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const a = yield* kernel.invoke(threadsCreate, { title: 'A' })
            const b = yield* kernel.invoke(threadsCreate, { title: 'B' })
            const c = yield* kernel.invoke(threadsCreate, { title: 'C' })
            yield* kernel.invoke(threadsSubscribe, { threadId: b.id, subscriberThreadId: a.id }).pipe(withInvocation(person))
            yield* kernel.invoke(threadsSubscribe, { threadId: c.id, subscriberThreadId: b.id }).pipe(withInvocation(person))

            const cycle = yield* Effect.flip(kernel.invoke(threadsSubscribe, { threadId: a.id, subscriberThreadId: c.id }).pipe(withInvocation(person)))
            assert.strictEqual(cycle._tag, 'ThreadWatchRefused')
            assert.include(cycle.message, 'already reaches it')
            const self = yield* Effect.flip(kernel.invoke(threadsSubscribe, { threadId: a.id, subscriberThreadId: a.id }).pipe(withInvocation(person)))
            assert.include(self.message, 'cannot watch itself')

            // An agent in thread C subscribes C itself; naming another subscriber is refused.
            const own = yield* kernel.invoke(threadsSubscribe, { threadId: a.id, events: ['question'] }).pipe(withInvocation(agentOn(c.id)), Effect.flip)
            assert.include(own.message, 'already reaches it', 'C hearing A closes A → B → C → A')
            const other = yield* Effect.flip(kernel.invoke(threadsSubscribe, { threadId: b.id, subscriberThreadId: a.id }).pipe(withInvocation(agentOn(c.id))))
            assert.strictEqual(other._tag, 'ThreadWatchRefused')
          }),
        )
      }),
    timeout,
  )
})
