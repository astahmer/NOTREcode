// @vitest-environment happy-dom
import * as NodeSocket from '@effect/platform-node/NodeSocket'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { type Thread, type ThreadsEvent, ThreadNotFound, threadsList, threadsRename, threadsWatch } from '@notrecode/threads/contracts'
import { type Authenticated, layerStaticTokens, serve } from '@notrecode/transport'
import { connect } from '@notrecode/transport/client'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Fiber, Queue, Ref, Stream } from 'effect'
import { ThreadGuesses } from '@notrecode/web-plugin/thread-guesses'
import { runThreadAct } from '../src/web/shell/thread-tab-acts.ts'
import { threadListChanges } from '../src/web/shell/thread-titles.ts'

/**
 * Owner 2026-12-17: the page sent `threads.list {limit: 200}` (62.8 kB per answer) several times within seconds: the
 * shell read the whole list again on every `threads.watch` event. The titles now come from the watch's own events.
 */

const thread = (id: string, title: string, updatedAt: number): Thread => ({
  id,
  title,
  project: null,
  createdBy: { id: 'alice', kind: 'human', installation: null },
  createdAt: 1,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

const owner: Authenticated = { participant: { id: 'alice', kind: 'human' }, scope: {} }

const turnEvents: ReadonlyArray<ThreadsEvent> = [
  { _tag: 'Snapshot', threads: [thread('a', 'Alpha', 20), thread('b', 'Beta', 10)] },
  // A turn's activity: the same title and order, nothing to tell the shell.
  { _tag: 'Upserted', thread: thread('a', 'Alpha', 21) },
  { _tag: 'Upserted', thread: thread('b', 'Beta renamed', 30) },
  { _tag: 'Removed', thread: 'a' },
]

const start = (events: ReadonlyArray<ThreadsEvent> = turnEvents) =>
  Effect.gen(function* () {
    const listed = yield* Ref.make(0)
    const watchedLimits = yield* Ref.make<ReadonlyArray<number | undefined>>([])
    const plugin = definePlugin({
      id: 'thread-titles-fixture',
      version: '1.0.0',
      operations: [threadsList, threadsWatch],
      setup: Effect.succeed([
        contribute(threadsList).impl({
          name: 'impl',
          run: () => Ref.update(listed, count => count + 1).pipe(Effect.as({ threads: [], next: null, empty: [] })),
        }),
        contribute(threadsWatch).impl({
          name: 'impl',
          run: input => Stream.fromIterable(events).pipe(Stream.onStart(Ref.update(watchedLimits, limits => [...limits, input.limit]))),
        }),
      ]),
    })
    const kernel = yield* makeKernel([plugin])
    const server = yield* serve({ expose: [threadsList.id, threadsWatch.id], port: 0 }).pipe(
      Effect.provideService(Kernel, kernel),
      Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
    )
    const client = yield* connect(server.wsUrl, { token: 'alice-token' })

    return { client, listed, watchedLimits }
  })

/** A page whose `threads.rename` waits for the test's answer and whose watch sends the test's `events`, with the shell's titles as they come. */
const renaming = Effect.gen(function* () {
  const answer = yield* Deferred.make<Thread, ThreadNotFound>()
  const events = yield* Queue.unbounded<ThreadsEvent>()
  const plugin = definePlugin({
    id: 'thread-titles-rename-fixture',
    version: '1.0.0',
    operations: [threadsRename, threadsWatch],
    setup: Effect.succeed([
      contribute(threadsRename).impl({ name: 'impl', run: () => Deferred.await(answer) }),
      contribute(threadsWatch).impl({
        name: 'impl',
        run: () =>
          Stream.concat(Stream.make({ _tag: 'Snapshot', threads: [thread('a', 'Alpha', 20), thread('b', 'Beta', 10)] } as const), Stream.fromQueue(events)),
      }),
    ]),
  })
  const kernel = yield* makeKernel([plugin])
  const server = yield* serve({ expose: [threadsRename.id, threadsWatch.id], port: 0 }).pipe(
    Effect.provideService(Kernel, kernel),
    Effect.provide(layerStaticTokens(new Map([['alice-token', owner]]))),
  )
  const client = KernelClient.of(yield* connect(server.wsUrl, { token: 'alice-token' }))
  const seen = yield* Queue.unbounded<ReadonlyArray<string> | string>()
  yield* threadListChanges.pipe(
    Stream.runForEach(message => Queue.offer(seen, message._tag === 'ReceivedThreadTitles' ? message.threads.map(each => each.title) : message._tag)),
    Effect.provideService(KernelClient, client),
    Effect.forkScoped,
  )

  return { answer, client, events, seen }
})

describe('the shell thread titles', () => {
  it.layer(NodeSocket.layerWebSocketConstructor, { excludeTestServices: true })(it => {
    it.effect('apply the watch events in place and never read threads.list', () =>
      Effect.gen(function* () {
        const { client, listed } = yield* start()
        const messages = yield* threadListChanges.pipe(Stream.take(4), Stream.runCollect, Effect.provideService(KernelClient, KernelClient.of(client)))
        assert.deepStrictEqual(
          messages.map(message =>
            message._tag === 'ReceivedThreadTitles'
              ? message.threads.map(each => each.title)
              : message._tag === 'ThreadLeftList'
                ? `left ${message.threadId}`
                : message._tag,
          ),
          [['Alpha', 'Beta'], ['Beta renamed', 'Alpha'], ['Beta renamed'], 'left a'],
        )
        assert.strictEqual(yield* Ref.get(listed), 0)
      }),
    )

    // A resumed watch replays changes the shell already applied, out of order: an older upsert must neither bring back a
    // removed thread nor put back an older title.
    it.effect('drop a replayed change older than the one applied, so a removed thread stays gone', () =>
      Effect.gen(function* () {
        const { client } = yield* start([
          { _tag: 'Snapshot', threads: [thread('a', 'Alpha', 20), thread('b', 'Beta', 10)], cursor: 'g:2' },
          { _tag: 'Removed', thread: 'a', cursor: 'g:3' },
          { _tag: 'Upserted', thread: thread('b', 'Beta new', 40), cursor: 'g:5' },
          { _tag: 'Upserted', thread: thread('a', 'Alpha again', 30), cursor: 'g:3' },
          { _tag: 'Upserted', thread: thread('b', 'Beta old', 35), cursor: 'g:4' },
          { _tag: 'Upserted', thread: thread('c', 'Gamma', 50), cursor: 'g:6' },
        ])
        const messages = yield* threadListChanges.pipe(Stream.take(5), Stream.runCollect, Effect.provideService(KernelClient, KernelClient.of(client)))
        assert.deepStrictEqual(
          messages.map(message =>
            message._tag === 'ReceivedThreadTitles'
              ? message.threads.map(each => each.title)
              : message._tag === 'ThreadLeftList'
                ? `left ${message.threadId}`
                : message._tag,
          ),
          [['Alpha', 'Beta'], ['Beta'], 'left a', ['Beta new'], ['Gamma', 'Beta new']],
        )
      }),
    )

    // Owner 2026-12-19: every page load sent `threads.watch {limit: 200}` and got a 65 kB snapshot back. The shell only
    // names open tabs and the phone landing; an older thread's title still arrives with its next upsert.
    it.effect('asks the watch for the newest page of threads, not two hundred', () =>
      Effect.gen(function* () {
        const { client, watchedLimits } = yield* start()
        yield* threadListChanges.pipe(Stream.take(1), Stream.runDrain, Effect.provideService(KernelClient, KernelClient.of(client)))
        const limits = yield* Ref.get(watchedLimits)
        assert.isTrue(limits.length === 1 && limits[0] !== undefined && limits[0] <= 30, `watched with ${JSON.stringify(limits)}`)
      }),
    )

    // Fault: taking the new title from the watch only: it then waits for the server's answer and the feed's event.
    it.effect('a tab renamed on this page shows its title before threads.rename answers, and keeps it when it does', () =>
      Effect.gen(function* () {
        const { answer, client, seen } = yield* renaming
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Beta'])
        const acting = yield* runThreadAct({ client, threadId: 'b', act: { _tag: 'Rename', title: 'Ship it' } }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Ship it'])
        assert.isUndefined(acting.pollUnsafe(), 'threads.rename has not answered yet')
        yield* Deferred.succeed(answer, thread('b', 'Ship it', 30))
        yield* Fiber.join(acting)
        // The page's next change shows what the titles kept: no feed event ever came for the rename.
        yield* ThreadGuesses.during({ guess: { _tag: 'Renamed', threadId: 'a', title: 'Second' }, write: Effect.never }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Second', 'Ship it'])
      }),
    )

    // Fault: dropping the guess without drawing the titles again, so a refused rename stays on the tab.
    it.effect('a refused rename puts the old title back', () =>
      Effect.gen(function* () {
        const { answer, client, seen } = yield* renaming
        yield* Queue.take(seen)
        const acting = yield* runThreadAct({ client, threadId: 'b', act: { _tag: 'Rename', title: 'Ship it' } }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Ship it'])
        yield* Deferred.fail(answer, new ThreadNotFound({ thread: 'b', hint: 'List the threads with threads.list.' }))
        yield* Fiber.join(acting)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Beta'])
      }),
    )

    // Fault: drawing a rename whose thread has no row as one older than the page, also when the server took the thread
    // away: its title is back while the rename is in flight, and stays once it answers.
    it.effect('a thread taken away while its rename is in flight stays out of the titles', () =>
      Effect.gen(function* () {
        const { answer, client, events, seen } = yield* renaming
        yield* Queue.take(seen)
        const acting = yield* runThreadAct({ client, threadId: 'b', act: { _tag: 'Rename', title: 'Ship it' } }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Ship it'])
        yield* Queue.offer(events, { _tag: 'Removed', thread: 'b' })
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha'])
        assert.strictEqual(yield* Queue.take(seen), 'ThreadLeftList')
        yield* Deferred.succeed(answer, thread('b', 'Ship it', 30))
        yield* Fiber.join(acting)
        // The page's next change shows what the titles kept.
        yield* ThreadGuesses.during({ guess: { _tag: 'Renamed', threadId: 'a', title: 'Second' }, write: Effect.never }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Second'])
      }),
    )

    // Fault: telling the feed nothing of an archive the server took: the rename still in flight then reads as one of a
    // thread older than the page, and its title is back until the feed's own removal arrives.
    it.effect('a thread archived here while its rename is in flight stays out of the titles', () =>
      Effect.gen(function* () {
        const { client, seen } = yield* renaming
        yield* Queue.take(seen)
        yield* runThreadAct({ client, threadId: 'b', act: { _tag: 'Rename', title: 'Ship it' } }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Ship it'])
        yield* ThreadGuesses.during({ guess: { _tag: 'Archived', threadId: 'b' }, write: Effect.succeed(40), at: at => at })
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha'])
        yield* ThreadGuesses.during({ guess: { _tag: 'Renamed', threadId: 'a', title: 'Second' }, write: Effect.never }).pipe(Effect.forkScoped)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Second'])
      }),
    )

    // Fault: closing the thread's tab at the press: a refused archive would have closed it for nothing.
    it.effect('an archive in flight hides the title and closes no tab', () =>
      Effect.gen(function* () {
        const { seen } = yield* renaming
        yield* Queue.take(seen)
        const gate = yield* Deferred.make<void, string>()
        const archiving = yield* ThreadGuesses.during({ guess: { _tag: 'Archived', threadId: 'a' }, write: Deferred.await(gate) }).pipe(
          Effect.exit,
          Effect.forkScoped,
        )
        assert.deepStrictEqual(yield* Queue.take(seen), ['Beta'])
        yield* Deferred.fail(gate, 'offline')
        yield* Fiber.join(archiving)
        assert.deepStrictEqual(yield* Queue.take(seen), ['Alpha', 'Beta'], 'no ThreadLeftList came in between')
      }),
    )
  })
})
