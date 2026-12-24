// @vitest-environment happy-dom
import { type Command, Component, Query, Renderer } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { threadsWatch } from '@notrecode/threads/contracts'
import { LoadThreadsPage, ReadClock, ThreadListMessage, ThreadListNoDeps } from '@notrecode/threads/ui/thread-list'
import { IslandEvents } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Layer, Stream } from 'effect'
import { membersAdd, orgsCreate, threadsShare, threadsUnshare } from '../src/contracts.ts'
import { alice, bob, createThread, database, membersKernel, open, root } from './harness.ts'

/**
 * The web thread list of a member against a real members plugin, when access is taken away while a page of the list is on
 * its way. Taking access away changes who reads the thread, not the thread, so the removal has no place in the thread
 * history to compare the page with. Every step waits for the one before it: the page is read, then the thread is made
 * private, then the removal is delivered, then the page.
 */

const pageName = 'thread-list-island/LoadThreadsPage'
const clockName = 'thread-list-island/ReadClock'

/** What a command body may read from the page's framework; reading a page uses none of it. */
const nowhere = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 }
const framework = Layer.mergeAll(
  Query.layer(),
  Layer.succeed(Renderer.Refs, { lookup: () => Effect.succeedNone }),
  Layer.succeed(Html.Host, {
    focus: () => undefined,
    blur: () => undefined,
    scrollIntoView: () => undefined,
    measure: () => nowhere,
    select: () => undefined,
    requestSubmit: () => false,
    showPicker: () => false,
  }),
)

/** Bob's page: his calls reach the kernel as him. */
const bobsClient = (kernel: KernelShape) =>
  KernelClient.of({
    participant: bob.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(withInvocation(bob)),
    invokeById: operation => Effect.die(`no ${operation} in this test`),
    stream: operation => Stream.die(`no ${operation.id} in this test`),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

/** `acme` with a thread of alice's that bob, a viewer, reads: his list drew it, and his watch of the list is open. */
const bobsList = Effect.gen(function* () {
  const kernel = yield* membersKernel()
  yield* kernel.invoke(orgsCreate, { id: 'acme', name: 'Acme' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'alice', role: 'member' }).pipe(withInvocation(root))
  yield* kernel.invoke(membersAdd, { org: 'acme', participant: 'bob', role: 'viewer' }).pipe(withInvocation(root))
  const thread = yield* createThread(kernel, alice)
  // The rows come from `threads.list`; the watch says what changes, so its own first snapshot is empty.
  const watch = yield* open(kernel.stream(threadsWatch, { limit: 0 }), bob)
  assert.deepInclude(yield* watch.take, { _tag: 'Snapshot', threads: [] })

  const list = (yield* Story.make(ThreadListNoDeps, {})).emitted(IslandEvents.TitleChanged({ title: '' }))
  const page = LoadThreadsPage.layer.pipe(Layer.provide(Layer.succeed(KernelClient, bobsClient(kernel))), Layer.merge(framework))
  /** The server's answer to the page the list asks for now, read by the list's own command and not yet delivered. */
  const readPage = Effect.gen(function* () {
    const asked: Effect.Effect<ThreadListMessage | Component.Noop, never, LoadThreadsPage | Command.FrameworkService> | undefined = list.pending.find(
      entry => entry.command.name === pageName,
    )?.command.effect
    if (asked === undefined) return assert.fail('expected the list to ask for a page')

    const answer = yield* asked.pipe(Effect.provide(page))
    if (Component.isNoop(answer)) return assert.fail('expected the page to answer')

    return answer
  })
  const deliverPage = (answer: ThreadListMessage) => {
    list.resolve(LoadThreadsPage, answer)
    // The clock the row ages are drawn from: read for each page, it changes no row.
    while (list.pending.some(entry => entry.command.name === clockName)) list.resolve(ReadClock, ThreadListMessage.Ticked({ now: 10_000 }))
  }
  /** Alice makes the thread private; bob's list gets what his watch says about it. */
  const takeAway = Effect.gen(function* () {
    yield* kernel.invoke(threadsUnshare, { thread: thread.id }).pipe(withInvocation(alice))
    const event = yield* watch.take
    assert.deepStrictEqual(event, { _tag: 'Removed', thread: thread.id }, 'the removal has no place in the thread history')
    list.subscription('threads', ThreadListMessage.Watched({ event }))
  })
  const drawn = () => list.model.threads.map(row => row.id)

  deliverPage(yield* readPage)
  assert.deepStrictEqual(drawn(), [thread.id])

  return { kernel, thread, list, watch, readPage, deliverPage, takeAway, drawn }
})

describe('a page of the thread list that answers after access was taken away', () => {
  // Planted fault: draw a page's rows as they come when the removal had no cursor. The thread bob may no longer read is
  // back on his screen, and nothing takes it away again until the next list.
  it.effect('does not bring the thread back', () =>
    Effect.gen(function* () {
      const { list, readPage, deliverPage, takeAway, drawn } = yield* bobsList
      list.send(ThreadListMessage.Refresh())
      const late = yield* readPage
      assert.isTrue(late._tag === 'ReceivedPage' && late.threads.length === 1, 'the page was read while bob could still read the thread')
      yield* takeAway
      assert.deepStrictEqual(drawn(), [])
      deliverPage(late)
      assert.deepStrictEqual(drawn(), [])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: leave the relist out of the watch filter. Nobody changes the thread, so bob waits for it for good.
  it.effect('a thread shared again comes back on its own, with a list read anew', () =>
    Effect.gen(function* () {
      const { kernel, thread, list, watch, readPage, deliverPage, takeAway, drawn } = yield* bobsList
      yield* takeAway
      assert.deepStrictEqual(drawn(), [])
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
      const events = [yield* watch.take, yield* watch.take]
      assert.deepStrictEqual(
        events.map(event => event._tag),
        ['Gone', 'Snapshot'],
      )
      for (const event of events) list.subscription('threads', ThreadListMessage.Watched({ event }))
      deliverPage(yield* readPage)
      assert.deepStrictEqual(drawn(), [thread.id])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )

  // Planted fault: leave `asked` out of the answer in `LoadThreadsPage`. A page asked for after the removal then reads as
  // one from before it, and a thread shared again never shows until the page is reloaded.
  it.effect('a thread shared again shows on the next page asked for', () =>
    Effect.gen(function* () {
      const { kernel, thread, list, readPage, deliverPage, takeAway, drawn } = yield* bobsList
      yield* takeAway
      assert.deepStrictEqual(drawn(), [])
      yield* kernel.invoke(threadsShare, { thread: thread.id, with: 'bob', rights: ['read'] }).pipe(withInvocation(alice))
      list.send(ThreadListMessage.Refresh())
      deliverPage(yield* readPage)
      assert.deepStrictEqual(drawn(), [thread.id])
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
