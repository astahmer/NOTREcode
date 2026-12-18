import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { claudeCacheLifetimeMs, claudeCacheWarmDefaultMs, makeCliCacheWarmer, type PingUsage } from '../src/cli-cache-warm.ts'

const hit: PingUsage = { cachedTokens: 22_230, cacheWriteTokens: 38 }
const miss: PingUsage = { cachedTokens: 0, cacheWriteTokens: 22_230 }

const counting = (answers: ReadonlyArray<PingUsage>) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make(0)
    const ping = Ref.getAndUpdate(sent, count => count + 1).pipe(Effect.map(count => answers[Math.min(count, answers.length - 1)]))

    return { sent, ping }
  })

const passMinutes = (minutes: number) => TestClock.adjust(Duration.minutes(minutes))

describe('cli cache warmer', () => {
  it.effect('pings at 90% of the lifetime, twice in two hours, then stops', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer(2)
        const counter = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs })
        yield* passMinutes(53)
        assert.strictEqual(yield* Ref.get(counter.sent), 0)
        yield* passMinutes(1)
        assert.strictEqual(yield* Ref.get(counter.sent), 1)
        yield* passMinutes(54)
        assert.strictEqual(yield* Ref.get(counter.sent), 2)
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 2)
      }),
    ),
  )

  it.effect('stops once a ping writes more than it reads: the cache was already gone', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer(2)
        const counter = yield* counting([miss, hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs })
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 1)
      }),
    ),
  )

  it.effect('a new turn disarms the thread, another thread keeps warming', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer(2)
        const first = yield* counting([hit])
        const second = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: first.ping, lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs })
        yield* warmer.arm({ threadId: 't2', ping: second.ping, lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs })
        yield* passMinutes(30)
        yield* warmer.disarm('t1')
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(first.sent), 0)
        assert.strictEqual(yield* Ref.get(second.sent), 2)
      }),
    ),
  )
})
