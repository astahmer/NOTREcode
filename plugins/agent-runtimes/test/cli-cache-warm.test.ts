import { assert, describe, it } from '@effect/vitest'
import { Duration, Effect, Ref } from 'effect'
import { TestClock } from 'effect/testing'
import { claudeCacheLifetimeMs, claudeCacheWarmDefaultMs, makeCliCacheWarmer, pingSpend, type PingUsage } from '../src/cli-cache-warm.ts'

const hit: PingUsage = { cachedTokens: 22_230, cacheWriteTokens: 38 }
const miss: PingUsage = { cachedTokens: 0, cacheWriteTokens: 22_230 }

const counting = (answers: ReadonlyArray<PingUsage>) =>
  Effect.gen(function* () {
    const sent = yield* Ref.make(0)
    const ping = Ref.getAndUpdate(sent, count => count + 1).pipe(Effect.map(count => answers[Math.min(count, answers.length - 1)]))

    return { sent, ping }
  })

const passMinutes = (minutes: number) => TestClock.adjust(Duration.minutes(minutes))

const warm = { lifetimeMs: claudeCacheLifetimeMs, durationMs: claudeCacheWarmDefaultMs, promptTokens: 80_000, compactAt: 167_000 }

describe('cli cache warmer', () => {
  it.effect('says when a ping renewed the cache, until the next turn starts', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const counter = yield* counting([hit])
        const lost = yield* counting([miss])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, ...warm })
        yield* warmer.arm({ threadId: 't2', ping: lost.ping, ...warm })
        assert.isNull(warmer.refreshedAt('t1'))
        yield* passMinutes(54)
        assert.strictEqual(warmer.refreshedAt('t1'), 54 * 60_000)
        assert.isNull(warmer.refreshedAt('t2'), 'a ping that found the cache gone renewed nothing')
        yield* warmer.disarm('t1')
        assert.isNull(warmer.refreshedAt('t1'))
      }),
    ),
  )

  // 2026-12-23 to 25: a ping of a session at its compaction limit had the CLI summarize it first, 3,500 to 37,000 output
  // tokens that no session kept, because a ping saves nothing.
  it.effect('sends none to a session its next request would compact', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const [near, below] = yield* Effect.all([counting([hit]), counting([hit])])
        yield* warmer.arm({ threadId: 'near', ping: near.ping, ...warm, promptTokens: 160_000 })
        yield* warmer.arm({ threadId: 'below', ping: below.ping, ...warm, promptTokens: 155_000 })
        yield* passMinutes(54)
        assert.deepStrictEqual(yield* Effect.all([Ref.get(near.sent), Ref.get(below.sent)]), [0, 1])
      }),
    ),
  )

  it.effect('sends none when the session’s limit or its size is not known, also with no minimum size', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 0 })
        const [noLimit, noSize] = yield* Effect.all([counting([hit]), counting([hit])])
        yield* warmer.arm({ threadId: 'no-limit', ping: noLimit.ping, ...warm, compactAt: undefined })
        yield* warmer.arm({ threadId: 'no-size', ping: noSize.ping, ...warm, promptTokens: 0 })
        yield* passMinutes(54)
        assert.deepStrictEqual(yield* Effect.all([Ref.get(noLimit.sent), Ref.get(noSize.sent)]), [0, 0])
      }),
    ),
  )

  it.effect('pings once at 90% of the lifetime by default, then stops', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const counter = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, ...warm })
        yield* passMinutes(53)
        assert.strictEqual(yield* Ref.get(counter.sent), 0)
        yield* passMinutes(1)
        assert.strictEqual(yield* Ref.get(counter.sent), 1)
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 1)
      }),
    ),
  )

  it.effect('pings every 54 minutes while a longer warm window lasts', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const counter = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, ...warm, durationMs: 2 * claudeCacheLifetimeMs })
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 2)
      }),
    ),
  )

  it.effect('leaves a session whose prompt is under the minimum alone: its rewrite costs less than the pings', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const counter = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, ...warm, promptTokens: 49_999 })
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 0)
      }),
    ),
  )

  it.effect('stops once a ping writes more than it reads: the cache was already gone', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const counter = yield* counting([miss, hit])
        yield* warmer.arm({ threadId: 't1', ping: counter.ping, ...warm, durationMs: 2 * claudeCacheLifetimeMs })
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(counter.sent), 1)
      }),
    ),
  )

  it.effect('a new turn disarms the thread, another thread keeps warming', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const warmer = yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: 50_000 })
        const first = yield* counting([hit])
        const second = yield* counting([hit])
        yield* warmer.arm({ threadId: 't1', ping: first.ping, ...warm, durationMs: 2 * claudeCacheLifetimeMs })
        yield* warmer.arm({ threadId: 't2', ping: second.ping, ...warm, durationMs: 2 * claudeCacheLifetimeMs })
        yield* passMinutes(30)
        yield* warmer.disarm('t1')
        yield* passMinutes(240)
        assert.strictEqual(yield* Ref.get(first.sent), 0)
        assert.strictEqual(yield* Ref.get(second.sent), 2)
      }),
    ),
  )
})

// Claude Code 2.1.346, probed 2026-12-19 on haiku: a `--resume` restores the session's running totals, so the ping's
// `modelUsage` and `total_cost_usd` carry every earlier turn of the session on top of its own 13 output tokens.
describe('what a ping spent', () => {
  const session = { inputTokens: 44_226, outputTokens: 108, cachedTokens: 44_124, cacheWriteTokens: 100, costMicros: 4_535 }

  it('is the ping alone: the session totals the resume restored are taken off', () => {
    const reported = { inputTokens: 76_510, outputTokens: 121, cachedTokens: 76_332, cacheWriteTokens: 176, costMicros: 4_879, ledger: 'process' as const }
    assert.deepStrictEqual(pingSpend({ reported, session }), {
      inputTokens: 32_284,
      outputTokens: 13,
      cachedTokens: 32_208,
      cacheWriteTokens: 76,
      costMicros: 344,
    })
  })

  it('is the whole report when the resume restored nothing', () => {
    const reported = { inputTokens: 32_286, outputTokens: 13, cachedTokens: 32_208, cacheWriteTokens: 76, costMicros: 344 }
    assert.deepStrictEqual(pingSpend({ reported: { ...reported, ledger: 'process' }, session }), reported)
  })

  // Claude Code 2.1.354 reports what each call spent. A turn of one call read a little less than the ping after it, and
  // taking it off left 270 input tokens at no cost (2026-12-26) for a ping that read the whole prompt.
  it('is the whole report when the CLI reports each call alone, however little the turn before it spent', () => {
    const reported = { inputTokens: 44_496, outputTokens: 4, cachedTokens: 44_400, cacheWriteTokens: 94, costMicros: 22_900 }
    assert.deepStrictEqual(pingSpend({ reported, session }), reported)
  })
})
