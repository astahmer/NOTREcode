import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { type Thread, threadsWatch } from '@notrecode/threads/contracts'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Ref, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { threadChanges } from '../src/ui/thread-changes.ts'

/**
 * Seen live 2026-12-20: the Media and Deliverables panels re-read `artifacts.media` every 15 s, each read walking the
 * oldest 10k messages of every thread in scope, on a host already queueing scroll-back pages for seconds. A panel now
 * re-reads when a message lands in its scope, once per burst, and once a minute to keep its read handles alive.
 */
const alice = human('alice')

const clientOf = (kernel: KernelShape) =>
  KernelClient.of({
    participant: alice.participant,
    invoke: (operation, input) => kernel.invoke(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
    invokeById: (operation, input) => kernel.invokeEncoded(operation, input).pipe(Effect.provideService(CurrentInvocation, alice)),
    stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice)),
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  })

const threadOf = (id: string, updatedAt: number): Thread => ({
  id,
  title: id,
  project: null,
  createdBy: { id: 'alice', kind: 'human', installation: 'local' },
  createdAt: 0,
  updatedAt,
  archivedAt: null,
  forkedFrom: null,
  importedFrom: null,
})

/** A `threads.watch` that upserts `ids` in order, then stays open. */
const watching = (ids: ReadonlyArray<string>, sent: Deferred.Deferred<void>) =>
  definePlugin({
    id: 'threads-watch-fixture',
    version: '1.0.0',
    operations: [threadsWatch],
    setup: Effect.succeed([
      contribute(threadsWatch).impl({
        name: 'impl',
        run: () =>
          Stream.fromIterable(ids.map((id, at) => ({ _tag: 'Upserted' as const, thread: threadOf(id, at) }))).pipe(
            Stream.concat(Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain)),
            Stream.concat(Stream.never),
          ),
      }),
    ]),
  })

const readsAfter = (options: { readonly scope: string; readonly ids: ReadonlyArray<string>; readonly wait: '4 seconds' | '61 seconds' }) =>
  Effect.gen(function* () {
    const sent = yield* Deferred.make<void>()
    const kernel = yield* makeKernel([watching(options.ids, sent)])
    const reads = yield* Ref.make(0)
    yield* threadChanges(options.scope).pipe(
      Stream.runForEach(() => Ref.update(reads, count => count + 1)),
      Effect.provideService(KernelClient, clientOf(kernel)),
      Effect.forkChild,
    )
    // The upserts cross several fibers before they reach the window: let them all arrive, then move time.
    yield* Deferred.await(sent)
    yield* Effect.repeat(Effect.yieldNow, { times: 50 })
    yield* TestClock.adjust(options.wait)
    return yield* Ref.get(reads)
  })

describe('a media panel’s re-reads', () => {
  it.effect('a burst of messages in the panel’s thread asks for one read, and another thread’s asks for none', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* readsAfter({ scope: 't1', ids: ['t1', 't2', 't1', 't1'], wait: '4 seconds' }), 1)
      assert.strictEqual(yield* readsAfter({ scope: 't1', ids: ['t2', 't2'], wait: '4 seconds' }), 0, 'nothing reads before a minute when nothing landed')
      assert.strictEqual(yield* readsAfter({ scope: '', ids: ['t2'], wait: '4 seconds' }), 1, 'the all-threads panel reads on any thread')
    }),
  )

  it.effect('a quiet panel re-reads once a minute, before its read handles expire', () =>
    Effect.gen(function* () {
      assert.strictEqual(yield* readsAfter({ scope: 't1', ids: [], wait: '61 seconds' }), 1)
    }),
  )
})
