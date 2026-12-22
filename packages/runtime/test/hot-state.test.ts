import { assert, describe, it } from '@effect/vitest'
import { Effect, SubscriptionRef } from 'effect'
import { hotIdle, makeHotUpdates } from '../src/hot-state.ts'

const change = {
  at: 1_797_888_000_000,
  kind: 'plugin' as const,
  what: '@notrecode/threads',
  file: 'plugins/threads/src/ui/thread-list.ts',
  result: 'reloaded' as const,
  detail: '120 ms',
}

describe('the hot update state', () => {
  it.effect('a phase patch and a last patch sent together both survive', () =>
    Effect.gen(function* () {
      const hot = yield* makeHotUpdates(hotIdle)
      yield* Effect.all([hot.apply({ phase: 'failed', problem: 'the web build failed' }), hot.apply({ last: change })], {
        concurrency: 'unbounded',
      })
      const merged = yield* SubscriptionRef.get(hot.updates)
      assert.deepStrictEqual(merged, { phase: 'failed', problem: 'the web build failed', last: change })
    }),
  )
})
