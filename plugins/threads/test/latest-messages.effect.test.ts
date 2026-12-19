import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import type { MessagesEvent } from '../src/contracts.ts'
import { latestMessages, threadChanged } from '../src/ui/latest-messages.ts'

/**
 * 2026-12-19: a thread tab opened `messages.watch { tail: 1 }` twice, for the route chip and the subagent rows: the
 * transport client shares a stream with a late reader only when it replays. On a live page with agents running, the
 * chips and cards that follow it read again on every message: `threads.model`, `usage.thread`, `processes.list` and
 * `reviews.threadDiff` each about 35 times in 63 s for 3 threads.
 */

const snapshot = (cursor: number): MessagesEvent => ({ _tag: 'Snapshot', thread: 't1', messages: [], cursor })

/** Records the input and options of every stream a reader opens, and answers it with `events`. */
const recording = (options: { readonly opened: Ref.Ref<ReadonlyArray<string>>; readonly events: Stream.Stream<MessagesEvent> }): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: operation => Effect.die(`no ${operation} in this test`),
  stream: (operation, input, streamOptions) =>
    Stream.unwrap(
      Effect.as(
        Ref.update(options.opened, all => [...all, `${operation.id} ${JSON.stringify(input)} ${JSON.stringify(streamOptions)}`]),
        options.events.pipe(
          Stream.mapEffect(event => Schema.decodeUnknownEffect(operation.output)(event)),
          Stream.orDie,
        ),
      ),
    ),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('a thread’s latest messages', () => {
  it.effect('ask the newest message of the thread and replay it to a late reader, so a page shares one stream', () =>
    Effect.gen(function* () {
      const opened = yield* Ref.make<ReadonlyArray<string>>([])
      yield* latestMessages('t1').pipe(Stream.runDrain, Effect.provideService(KernelClient, recording({ opened, events: Stream.empty })))
      assert.deepStrictEqual(yield* Ref.get(opened), ['messages.watch {"thread":"t1","tail":1} {"replay":true}'])
    }),
  )

  it.effect('ask a reader to read again once per window while the thread keeps changing, and never for an event it ignores', () =>
    Effect.gen(function* () {
      const opened = yield* Ref.make<ReadonlyArray<string>>([])
      const sent = yield* Deferred.make<void>()
      const events = Stream.fromIterable(Array.from({ length: 10 }, (_, cursor) => snapshot(cursor))).pipe(
        Stream.concat(Stream.fromEffect(Deferred.succeed(sent, undefined)).pipe(Stream.drain)),
        Stream.concat(Stream.never),
      )
      const reads = yield* Ref.make(0)
      yield* threadChanged({ thread: 't1', changes: event => event.cursor > 0 }).pipe(
        Stream.runForEach(() => Ref.update(reads, count => count + 1)),
        Effect.provideService(KernelClient, recording({ opened, events })),
        Effect.forkChild,
      )
      yield* Deferred.await(sent)
      yield* Effect.repeat(Effect.yieldNow, { times: 50 })
      yield* Effect.repeat(TestClock.adjust('500 millis'), { times: 20 })
      assert.strictEqual(yield* Ref.get(reads), 1, 'nine changes in one window ask for one read')
    }),
  )
})
