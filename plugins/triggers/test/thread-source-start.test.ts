import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { makeKernel } from '@notrecode/kernel/kernel'
import { definePlugin } from '@notrecode/kernel/plugin'
import { messagesWatch } from '@notrecode/threads/contracts'
import { Deferred, Effect, Stream } from 'effect'
import { triggersCheck, triggersSource, triggersSources } from '../src/contracts.ts'
import { threadSource } from '../src/sources/kernel.ts'

/**
 * A thread trigger's first start only records where the thread is. Opened without a page, `messages.watch` read the
 * whole thread for that: 26k messages on a coordinator thread, for one seq.
 */
describe('thread trigger source', () => {
  it.live('a first start opens the thread on its newest message, not its whole history', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const opened = yield* Deferred.make<typeof messagesWatch.input.Type>()
        const plugin = definePlugin({
          id: 'thread-source-start',
          version: '1.0.0',
          operations: [triggersSource, triggersCheck, triggersSources, messagesWatch],
          setup: Effect.succeed([
            ...threadSource,
            contribute(messagesWatch).impl({
              name: 'recording',
              run: input =>
                Stream.fromEffect(Effect.as(Deferred.succeed(opened, input), { _tag: 'Snapshot' as const, thread: input.thread, messages: [], cursor: 41 })),
            }),
          ]),
        })
        const kernel = yield* makeKernel([plugin])
        const first = yield* kernel
          .stream(triggersSource, { triggerId: 'trg-1', type: 'thread', config: { threadId: 't1' }, cursor: null, createdAt: 0 })
          .pipe(Stream.runHead)
        assert.deepStrictEqual(yield* Deferred.await(opened), { thread: 't1', tail: 1 })
        assert.deepStrictEqual(first._tag === 'Some' ? first.value.cursor : null, { seq: 41 })
      }),
    ),
  )
})
