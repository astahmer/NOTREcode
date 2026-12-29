import { assert, beforeAll, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { ModelRequest } from '@notrecode/models/contracts'
import { runsList, runsWatch } from '@notrecode/runs/contracts'
import { threadsCreate } from '@notrecode/threads/contracts'
import { Effect, Stream } from 'effect'
import { threadsMute, threadsSubscriptions } from '../src/contracts.ts'
import { agentOn, agentThread, nextNotice, noticeFeed, noticesOf, prompt, scratch, session, textOf } from './harness.ts'

/**
 * A thread's own view of its subscriptions (VISION 5.27): the threads it hears and the threads hearing it, each with
 * whether it wakes anybody. Muting keeps the watch — the notice still lands in the thread — and stops the wake, so a lead
 * reads a child's turns when it looks rather than every time one ends.
 */

/** Cold SQLite boots with scripted turns; the 2 s default is too tight for a runtime boot plus several turns. */
const timeout = 10_000

const userText = (request: ModelRequest) => request.messages.flatMap(message => (message.role === 'user' ? [String(message.content)] : [])).join('\n')

/** The scripted agent: it acknowledges a turn-end notice and answers anything else with its standard line. */
const script = (request: ModelRequest) => (userText(request).includes('[thread notice]') ? { text: ['acknowledged'] } : { text: ['parser fixed'] })

/** The first runtime a worker boots loads every built-in, 3.5 s alone and more on a loaded host; it is paid here, not by the first case. */
const firstStart = Effect.gen(function* () {
  const dirs = yield* scratch
  yield* session({ home: dirs.home, script }, Effect.asVoid(Kernel))
}).pipe(Effect.scoped)

describe('thread-notify: muting one subscription', () => {
  beforeAll(() => Effect.runPromise(firstStart), 120_000)

  it.live(
    'a muted subscription records the turn but wakes nobody, and unmuting wakes again',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Fix the parser' })
            const feed = yield* noticeFeed(kernel, lead.id)

            // The lead's own watch of the child is the one direction it may mute, and it starts waking it.
            const muted = yield* kernel.invoke(threadsMute, { target: child.id, muted: true }).pipe(withInvocation(agentOn(lead.id)))
            assert.isTrue(muted.changed, 'the recorded watch was muted')
            assert.isTrue(muted.muted)

            // The child's turn ends: the notice is recorded in the lead's thread, and no turn starts to read it.
            yield* prompt(kernel, child.id, 'fix it')
            const recorded = yield* nextNotice(feed)
            assert.include(textOf(recorded), 'status: completed')
            const wokenByMuted = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' })
            assert.strictEqual(wokenByMuted.length, 0, 'a muted watch posts the notice but starts no turn')

            // Unmuted again, the next turn end both records and wakes — once, because the first one never did.
            const unmuted = yield* kernel.invoke(threadsMute, { target: child.id, muted: false }).pipe(withInvocation(agentOn(lead.id)))
            assert.isTrue(unmuted.changed, 'the same watch was unmuted')
            assert.isFalse(unmuted.muted)
            yield* prompt(kernel, child.id, 'do it again')
            const woken = yield* nextNotice(feed)
            assert.include(textOf(woken), 'status: completed')
            // The notice is posted first and the turn that reads it starts after: wait for that run, not for the notice.
            yield* kernel.stream(runsWatch, { threadId: lead.id }).pipe(Stream.runHead, Effect.timeout('6 seconds'))
            const wokenByUnmuted = yield* kernel.invoke(runsList, { threadId: lead.id, kind: 'agent.turn' })
            assert.strictEqual(wokenByUnmuted.length, 1, 'the unmuted turn end started exactly one turn')
            const notices = yield* noticesOf(kernel, lead.id)
            assert.strictEqual(notices.length, 2, 'both turn ends were recorded in the lead’s thread')
          }),
        )
      }),
    timeout,
  )

  it.live(
    'lists what a thread hears and who hears it, and refuses a thread whose subscriptions are not its own',
    () =>
      Effect.gen(function* () {
        const dirs = yield* scratch
        yield* session(
          { home: dirs.home, script },
          Effect.gen(function* () {
            const kernel = yield* Kernel
            const lead = yield* kernel.invoke(threadsCreate, { title: 'Lead' })
            const child = yield* agentThread(kernel, { creator: lead.id, title: 'Fix the parser' })
            // The subscription is recorded by an observer the kernel runs detached: the first turn's notice proves it landed.
            const feed = yield* noticeFeed(kernel, lead.id)
            yield* prompt(kernel, child.id, 'fix it')
            yield* nextNotice(feed)

            // The creator's side: it hears the child, and nobody hears the lead.
            const fromLead = yield* kernel.invoke(threadsSubscriptions, {}).pipe(withInvocation(agentOn(lead.id)))
            assert.strictEqual(fromLead.thread, lead.id)
            assert.deepStrictEqual(
              fromLead.watching.map(entry => entry.thread),
              [child.id],
            )
            assert.strictEqual(fromLead.watching[0]?.title, 'Fix the parser', 'the row names the thread it hears')
            assert.isFalse(fromLead.watching[0]?.muted)
            assert.deepStrictEqual(fromLead.watchers, [])

            // The child's side is the same subscription seen from the other end.
            const fromChild = yield* kernel.invoke(threadsSubscriptions, {}).pipe(withInvocation(agentOn(child.id)))
            assert.strictEqual(fromChild.thread, child.id)
            assert.deepStrictEqual(fromChild.watching, [])
            assert.deepStrictEqual(
              fromChild.watchers.map(entry => entry.thread),
              [lead.id],
            )

            // A thread reads and mutes only its own subscriptions: naming another thread is refused, and changes nothing.
            const read = yield* kernel.invoke(threadsSubscriptions, { thread: lead.id }).pipe(withInvocation(agentOn(child.id)), Effect.flip)
            assert.strictEqual(read._tag, 'ThreadWatchRefused')
            assert.include(read.hint, 'notre threads subscriptions --thread <id>')
            assert.notInclude(read.hint, '--thread-id')
            const mute = yield* kernel
              .invoke(threadsMute, { thread: lead.id, target: child.id, muted: true })
              .pipe(withInvocation(agentOn(child.id)), Effect.flip)
            assert.strictEqual(mute._tag, 'ThreadWatchRefused')
            const unchanged = yield* kernel.invoke(threadsSubscriptions, {}).pipe(withInvocation(agentOn(lead.id)))
            assert.isFalse(unchanged.watching[0]?.muted, 'the refused mute recorded nothing')

            // Muting a pair nobody recorded says so instead of inventing a watch.
            const absent = yield* kernel.invoke(threadsMute, { target: lead.id, muted: true }).pipe(withInvocation(agentOn(child.id)))
            assert.isFalse(absent.changed, 'a thread that watches nothing has nothing to mute')
            assert.isFalse(absent.muted)
          }),
        )
      }),
    timeout,
  )
})
