import { assert, describe, it } from '@effect/vitest'
import { makeKernelWithBus } from '@notrecode/events-bus/testing'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import type { KernelShape } from '@notrecode/kernel/kernel-service'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Deferred, Effect, Queue, Ref, Schema, Stream } from 'effect'
import { TestClock } from 'effect/testing'
import { type MessagePart, type MessagesEvent, messagesSend } from '../src/contracts.ts'
import { threadsPlugin } from '../src/index.ts'
import { latestMessages, threadChanged } from '../src/ui/latest-messages.ts'
import { agent, alice, createThread, database, watchMessages } from './harness.ts'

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

/** A page's client over a real kernel, so the server's own page view answers. */
const clientOf = (kernel: KernelShape): KernelClient['Service'] => ({
  ...recording({ opened: Ref.makeUnsafe<ReadonlyArray<string>>([]), events: Stream.empty }),
  stream: (operation, input) => kernel.stream(operation, input).pipe(Stream.provideService(CurrentInvocation, alice), Stream.orDie),
})

const bytesOf = (event: MessagesEvent) => new TextEncoder().encode(JSON.stringify(event)).length

const messageOf = (event: MessagesEvent) => (event._tag === 'Snapshot' ? event.messages.at(-1) : event.message)

describe('a thread’s latest messages', () => {
  it.effect('ask the newest message of the thread and replay it to a late reader, so a page shares one stream', () =>
    Effect.gen(function* () {
      const opened = yield* Ref.make<ReadonlyArray<string>>([])
      yield* latestMessages('t1').pipe(Stream.runDrain, Effect.provideService(KernelClient, recording({ opened, events: Stream.empty })))
      assert.deepStrictEqual(yield* Ref.get(opened), ['messages.watch {"thread":"t1","tail":1,"view":"outline"} {"replay":true}'])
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

  it.live('carry no message body, and what their readers look at: who wrote it and that it holds a review card', () =>
    Effect.gen(function* () {
      const kernel = yield* makeKernelWithBus([threadsPlugin])
      const thread = yield* createThread(kernel)
      // `reviewPartKind` of @notrecode/reviews: the card's reader finds the part by this kind.
      const card: MessagePart = { _tag: 'Extension', kind: 'review.card', data: { reviewId: 'r1', status: 'open', round: 1 } }
      const parts: ReadonlyArray<MessagePart> = [
        { _tag: 'Text', text: 'small words' },
        { _tag: 'ToolResult', callId: 'call-1', output: 'x'.repeat(24_000), isError: false },
        card,
      ]
      const write = kernel.invoke(messagesSend, { thread: thread.id, parts }).pipe(withInvocation(agent))
      yield* write

      const whole = yield* watchMessages(kernel, { thread: thread.id, tail: 1 })
      const events = yield* Queue.unbounded<MessagesEvent>()
      yield* latestMessages(thread.id).pipe(
        Stream.runForEach(event => Queue.offer(events, event)),
        Effect.provideService(KernelClient, clientOf(kernel)),
        Effect.forkScoped,
      )
      const first = yield* Queue.take(events)
      yield* write
      const pairs = [
        { full: whole.first, sent: first },
        { full: yield* whole.next, sent: yield* Queue.take(events) },
      ]
      assert.deepStrictEqual(
        pairs.map(({ sent }) => sent._tag),
        ['Snapshot', 'Delta'],
      )
      for (const { full, sent } of pairs) {
        assert.isAbove(bytesOf(full), 24_000)
        assert.isBelow(bytesOf(sent), 1_000, 'no body travels a second time')
        const message = messageOf(sent)
        assert.strictEqual(message?.id, messageOf(full)?.id)
        assert.strictEqual(message?.author.kind, 'agent')
        assert.deepStrictEqual(message?.parts, [{ ...card, data: null }], 'the kind of the card, and no other part')
      }
    }).pipe(Effect.scoped, Effect.provide(database)),
  )
})
