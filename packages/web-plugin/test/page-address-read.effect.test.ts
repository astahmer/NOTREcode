import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import type { KernelClient } from '../src/client.ts'
import { PageAddress } from '../src/page-address.ts'

/**
 * 2026-12-19: a call by id with no `readOnly` is a write to the transport client: never shared, and it marks every answer
 * the page remembers stale. The public origin is a read.
 */

/** Records the options of every call by id; the server has no public origin. */
const recording = (asked: Array<string>): KernelClient['Service'] => ({
  participant: { id: 'local', kind: 'human' },
  invoke: operation => Effect.die(`no ${operation.id} in this test`),
  invokeById: (operation, _input, options) =>
    Effect.sync(() => {
      asked.push(`${operation} ${JSON.stringify(options)}`)
      return { origin: null }
    }),
  stream: operation => Stream.die(`no ${operation.id} in this test`),
  generations: Stream.empty,
  status: Stream.empty,
  nextAttempt: Stream.empty,
  retryNow: Effect.void,
  protocol: Effect.succeed(2),
  backlog: Effect.succeed({ streams: 0, queued: 0 }),
})

describe('the public origin read', () => {
  it.effect('is a read, so the page shares it and keeps its other answers fresh', () =>
    Effect.gen(function* () {
      const asked: Array<string> = []
      yield* PageAddress.refresh(recording(asked))
      assert.deepStrictEqual(asked, ['web.publicOrigin {"readOnly":true}'])
    }),
  )
})
