import { assert, describe, it } from '@effect/vitest'
import { Effect, Ref, Stream } from 'effect'
import type { KernelClient } from '../src/client.ts'
import { runtimeInfo } from '../src/runtime-info.ts'

/**
 * 2026-12-19: a page opened with 3 thread tabs sent `runtime.info` 5 times, 2 of them on one page 40 ms apart: the copy
 * link, the update badge, the instructions and the history each read it by id, which the transport client takes for a
 * write it never shares nor reuses.
 */

/** Records the operation and options of every call by id. */
const recording = (asked: Ref.Ref<ReadonlyArray<string>>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, input, options) =>
    Effect.as(
      Ref.update(asked, all => [...all, `${operation} ${JSON.stringify(input)} ${JSON.stringify(options)}`]),
      {},
    ),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the runtime info a page reads', () => {
  it.effect('is a read every view of the page shares, and reuses while it is younger than 10 s', () =>
    Effect.gen(function* () {
      const asked = yield* Ref.make<ReadonlyArray<string>>([])
      yield* runtimeInfo(recording(asked))
      assert.deepStrictEqual(yield* Ref.get(asked), ['runtime.info {} {"readOnly":true,"maxAge":10000}'])
    }),
  )
})
