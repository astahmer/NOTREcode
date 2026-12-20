import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { pageTurns } from '../src/page-sources.ts'

describe('the page turns a plugin view reads', () => {
  // Council round 5 (codex-ask13): the sidebar kept "Needs you" until the run's driver heard the answer, while the
  // header had already moved on.
  it.effect('a question this page answered moves its row at once, before the run says so', () =>
    Effect.gen(function* () {
      const steps = yield* pageTurns.answeredHere.pipe(
        // The answer may land before the list listens: it repeats until the first step arrives.
        Stream.merge(Stream.fromEffectRepeat(Effect.sync(() => pageTurns.answered('thread-1'))).pipe(Stream.drain)),
        Stream.take(1),
        Stream.runCollect,
      )
      assert.deepStrictEqual(Array.from(steps), [{ threadId: 'thread-1', state: 'running' }])
    }),
  )
})
