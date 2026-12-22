import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { temporaryDatabase } from '@notrecode/kernel-test/database'
import { human } from '@notrecode/kernel-test/invocation'
import { CurrentInvocation, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { threadsPlugin } from '@notrecode/threads'
import { messagesSend, threadsCreate } from '@notrecode/threads/contracts'
import { ThreadCounts, threadsCounts, threadsCountsWatch, threadsMarkAllRead } from '@notrecode/threads/facts'
import { threadsSee } from '@notrecode/threads/seen'
import type { TransportClient } from '@notrecode/transport/client'
import { Deferred, Effect, Layer, Queue, Schema, Stream } from 'effect'
import { ServerThreadIds } from '../src/server-thread-ids.ts'
import { serverThreadContributions } from '../src/server-threads.ts'

const owner = human('josselin')
/** The owner's own phone, paired by its installation: it reads this server, never the others the owner paired. */
const phone = human('josselin', { installation: 'phone' })
const claudeCode: Invocation = { participant: { id: 'mcp:claude-code', kind: 'agent' }, scope: {}, correlationId: 'corr-mcp' }
const buildBox = { name: 'build-box', url: 'http://build-box.test:7340', token: 'secret:SERVER_BuildBox' }

const countsInput = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsCounts.input))
const countsOutput = Schema.encodeEffect(Schema.toCodecJson(ThreadCounts))
const markInput = Schema.decodeUnknownEffect(Schema.toCodecJson(threadsMarkAllRead.input))

const kernelCounts = (kernel: KernelShape, input: typeof threadsCounts.input.Type) =>
  (kernel.stream(threadsCountsWatch, input) as Stream.Stream<ThreadCounts, unknown>).pipe(
    Stream.provideService(CurrentInvocation, owner),
    Stream.mapEffect(counts => countsOutput(counts)),
  )

/** The paired server's socket, on that machine's own kernel as its owner; `old` answers as one from before `startedBy`. */
const pairedClient = (box: KernelShape, options: { readonly old?: boolean } = {}) => {
  const asked: Array<unknown> = []
  const narrow = (input: typeof threadsCounts.input.Type) => (options.old === true ? {} : input)
  const client: TransportClient = {
    participant: owner.participant,
    invoke: () => Effect.die('only invokeById reaches a paired server here'),
    invokeById: (operation, input) =>
      Effect.gen(function* () {
        asked.push(input)
        if (operation === threadsMarkAllRead.id) return yield* box.invoke(threadsMarkAllRead, yield* markInput(input)).pipe(withInvocation(owner))
        return yield* countsOutput(yield* box.invoke(threadsCounts, narrow(yield* countsInput(input))).pipe(withInvocation(owner)))
      }).pipe(Effect.orDie),
    // The typed output is erased on the wire: a paired server's stream answers encoded JSON, as `invokeById` does.
    stream: ((_operation: unknown, input: unknown) =>
      Stream.unwrap(
        Effect.map(countsInput(input), decoded => {
          asked.push(input)
          return kernelCounts(box, narrow(decoded))
        }),
      ).pipe(Stream.orDie)) as TransportClient['stream'],
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }
  return { client, asked }
}

const boxKernel = Effect.gen(function* () {
  return yield* makeKernelWithBus([threadsPlugin]).pipe(Effect.provide(yield* Layer.build(temporaryDatabase('box.db'))))
})

const hereWith = (client: Effect.Effect<TransportClient>) =>
  makeKernelWithBus([
    threadsPlugin,
    definePlugin({
      id: 'fixture-fleet',
      version: '1.0.0',
      setup: Effect.succeed(
        serverThreadContributions({
          servers: [buildBox],
          links: { client: () => client, status: () => Effect.succeed({ status: 'online', lastSeenAt: null }) },
          store: { load: Effect.succeed(new Map()), save: () => Effect.void },
          initial: new Map(),
        }),
      ),
    }),
  ])

/** An answer in `thread` the owner has not read. */
const answer = (kernel: KernelShape, thread: string) =>
  Effect.gen(function* () {
    yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'hello' }] }).pipe(withInvocation(owner))
    yield* kernel.invoke(threadsSee, { thread, seq: 1 }).pipe(withInvocation(owner))
    yield* kernel.invoke(messagesSend, { thread, parts: [{ _tag: 'Text', text: 'done' }] }).pipe(withInvocation(claudeCode))
  })

/** The owner's counts as pushed, and a wait for the first push that satisfies `ready`. */
const watching = (kernel: KernelShape, input: typeof threadsCounts.input.Type = {}) =>
  Effect.gen(function* () {
    const pushed = yield* Queue.unbounded<ThreadCounts>()
    yield* (kernel.stream(threadsCountsWatch, input) as Stream.Stream<ThreadCounts, unknown>).pipe(
      Stream.provideService(CurrentInvocation, owner),
      Stream.runForEach(counts => Queue.offer(pushed, counts)),
      Effect.forkScoped,
    )
    const until = (ready: (counts: ThreadCounts) => boolean): Effect.Effect<ThreadCounts> =>
      Effect.flatMap(Queue.take(pushed), counts => (ready(counts) ? Effect.succeed(counts) : until(ready)))
    return { next: Queue.take(pushed), until }
  })

describe("threads.counts over the owner's paired servers (multiplayer M77)", () => {
  it.live("counts what the list lists: theirs too for the owner, only this server's for a project, `localOnly` or a paired device", () =>
    Effect.gen(function* () {
      const box = yield* boxKernel
      yield* box.invoke(threadsCreate, { title: 'box: mine' }).pipe(withInvocation(owner))
      yield* box.invoke(threadsCreate, { title: 'box: claude code' }).pipe(withInvocation(claudeCode))
      const { client, asked } = pairedClient(box)
      const here = yield* hereWith(Effect.succeed(client))
      yield* here.invoke(threadsCreate, { title: 'here: mine' }).pipe(withInvocation(owner))
      const all = (input: typeof threadsCounts.input.Type, as = owner) =>
        Effect.map(here.invoke(threadsCounts, input).pipe(withInvocation(as)), counts => counts.all)

      assert.strictEqual(yield* all({}), 3)
      assert.strictEqual(yield* all({ startedBy: [{ id: 'josselin' }] }), 2)
      assert.strictEqual(yield* all({ startedBy: [{ id: 'mcp:claude-code' }] }), 1)
      assert.strictEqual(yield* all({ startedBy: [] }), 0)
      const open = ServerThreadIds.of('build-box', 'thread-open')
      yield* all({ open: ['thread-here', open] })
      assert.deepStrictEqual(asked.at(-1), { localOnly: true, open: ['thread-open'] }, 'its own threads only, under the ids it knows them by')

      const before = asked.length
      assert.strictEqual(yield* all({ localOnly: true }), 1, 'a server paired back never fans out again')
      assert.strictEqual(yield* all({ project: '' }), 1)
      assert.strictEqual(yield* all({}, phone), 1)
      assert.strictEqual(asked.length, before, "a paired device's counts never reach the owner's other machines")
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('here.db'))),
  )

  it.live('leaves out a server from before `startedBy`, which would count every creator', () =>
    Effect.gen(function* () {
      const box = yield* boxKernel
      yield* box.invoke(threadsCreate, { title: 'box: claude code' }).pipe(withInvocation(claudeCode))
      const here = yield* hereWith(Effect.succeed(pairedClient(box, { old: true }).client))
      const all = (input: typeof threadsCounts.input.Type) => Effect.map(here.invoke(threadsCounts, input).pipe(withInvocation(owner)), counts => counts.all)

      assert.strictEqual(yield* all({ startedBy: [{ id: 'josselin' }] }), 0)
      assert.strictEqual(yield* all({}), 1, 'with no creator asked for, its counts are the right ones')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('here.db'))),
  )

  it.live("the watch sends this server's counts at once and adds each paired server's as it pushes them, once", () =>
    Effect.gen(function* () {
      const box = yield* boxKernel
      yield* box.invoke(threadsCreate, { title: 'box: one' }).pipe(withInvocation(owner))
      const { client } = pairedClient(box)
      const dial = yield* Deferred.make<TransportClient>()
      const here = yield* hereWith(Deferred.await(dial))
      yield* here.invoke(threadsCreate, { title: 'here: one' }).pipe(withInvocation(owner))

      const watch = yield* watching(here)
      assert.strictEqual((yield* watch.next).all, 1, 'a paired server still dialling never holds back the first counts')
      yield* Deferred.succeed(dial, client)
      yield* watch.until(counts => counts.all === 2)
      yield* box.invoke(threadsCreate, { title: 'box: two' }).pipe(withInvocation(owner))
      yield* watch.until(counts => counts.all === 3)
      yield* here.invoke(threadsCreate, { title: 'here: two' }).pipe(withInvocation(owner))
      assert.strictEqual((yield* watch.next).all, 4, 'the paired counts are added once, not by the watch and the count under it')
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('here.db'))),
  )

  it.live('marking all read clears the unread it counts on the paired servers too', () =>
    Effect.gen(function* () {
      const box = yield* boxKernel
      const there = yield* box.invoke(threadsCreate, { title: 'box: mine' }).pipe(withInvocation(owner))
      yield* answer(box, there.id)
      const here = yield* hereWith(Effect.succeed(pairedClient(box).client))
      const mine = yield* here.invoke(threadsCreate, { title: 'here: mine' }).pipe(withInvocation(owner))
      yield* answer(here, mine.id)
      const unread = Effect.map(here.invoke(threadsCounts, {}).pipe(withInvocation(owner)), counts => counts.unread)
      const mark = (input: typeof threadsMarkAllRead.input.Type) =>
        Effect.map(here.invoke(threadsMarkAllRead, input).pipe(withInvocation(owner)), read => read.marked)

      assert.strictEqual(yield* unread, 2)
      assert.strictEqual(yield* mark({ localOnly: true }), 1)
      assert.strictEqual(yield* unread, 1)
      assert.strictEqual(yield* mark({}), 1)
      assert.strictEqual(yield* unread, 0)
    }).pipe(Effect.scoped, Effect.provide(temporaryDatabase('here.db'))),
  )
})
