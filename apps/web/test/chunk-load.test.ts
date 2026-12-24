import { assert, describe, it } from '@effect/vitest'
import { ChunkLoadFailed, loadChunk, loadChunkOnce } from '@notrecode/web-plugin/chunk-load'
import { Deferred, Effect, Fiber } from 'effect'
import { spentTries } from './fixtures/spent-tries.ts'

/** The chunks a view fetches on first use can fail without the page being wrong: a typed failure, never a dead fiber. */

describe('a chunk the page fetches on first use', () => {
  it.effect('a chunk that stays cut off fails as a reload after its tries, not as a defect', () =>
    Effect.gen(function* () {
      let asked = 0
      const failure = yield* spentTries(
        loadChunk(() => {
          asked += 1
          return Promise.reject(new Error('Failed to fetch dynamically imported module'))
        }).pipe(Effect.flip),
      )
      assert.strictEqual(asked, 6)
      assert.instanceOf(failure, ChunkLoadFailed)
      assert.strictEqual(failure.hint, 'reload the page')
      assert.include(failure.message, 'Failed to fetch dynamically imported module')
    }),
  )

  it.effect('a chunk that loads answers its module', () =>
    Effect.gen(function* () {
      const loaded = yield* loadChunk(() => Promise.resolve({ answer: 42 }))
      assert.strictEqual(loaded.answer, 42)
    }),
  )
})

/**
 * A chunk kept for the page's life (`loadChunkOnce`): one load for every read, and a load that failed dropped rather than
 * remembered, so a read after a short network drop gets the chunk instead of the same failure until the page reloads.
 */
describe('a chunk kept once it loads', () => {
  it.effect('a load that failed is asked for again, and the read after it answers', () =>
    Effect.gen(function* () {
      let loads = 0
      const chunk = loadChunkOnce(
        Effect.suspend(() => {
          loads += 1
          return loads === 1 ? Effect.fail(new ChunkLoadFailed({ message: 'the chunk did not load', hint: 'reload the page' })) : Effect.succeed('the views')
        }),
      )
      const refused = yield* Effect.flip(chunk)
      assert.strictEqual(refused.message, 'the chunk did not load', 'the read that asked while it was broken hears why')
      assert.strictEqual(yield* chunk, 'the views', 'the next read asks for the chunk again')
      assert.strictEqual(loads, 2, 'two loads: the one that failed and the one that answered')
    }),
  )

  it.effect('two reads that arrive before the first load finishes wait on that one', () =>
    Effect.gen(function* () {
      let loads = 0
      const release = yield* Deferred.make<void>()
      const chunk = loadChunkOnce(
        Effect.suspend(() => {
          loads += 1
          return Effect.as(Deferred.await(release), 'the views')
        }),
      )
      const both = yield* Effect.all([chunk, chunk], { concurrency: 'unbounded' }).pipe(Effect.forkChild)
      yield* Deferred.succeed(release, undefined)
      assert.deepStrictEqual(yield* Fiber.join(both), ['the views', 'the views'])
      assert.strictEqual(loads, 1, 'one load for two reads')
    }),
  )

  it.effect('a load that worked is not run again', () =>
    Effect.gen(function* () {
      let loads = 0
      const chunk = loadChunkOnce(
        Effect.sync(() => {
          loads += 1
          return loads
        }),
      )
      assert.strictEqual(yield* chunk, 1)
      assert.strictEqual(yield* chunk, 1, 'the same answer, not a second load')
      assert.strictEqual(loads, 1)
    }),
  )
})
