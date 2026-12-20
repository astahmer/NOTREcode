import { assert, describe, it } from '@effect/vitest'
import { Effect, Fiber, Stream } from 'effect'
import { composerMenuOpens, composerRequest } from '../src/composer-requests.ts'

const opensOf = (menuId: string, count: number) =>
  composerMenuOpens(menuId).pipe(
    Stream.take(count),
    Stream.runCollect,
    Effect.forkScoped,
    Effect.tap(() => Effect.yieldNow),
  )

/**
 * The `+` beside a composer shows before that composer's lazy menu chunk binds: a press in that window opened nothing,
 * so on a slow host the first `+` of a page did nothing (owner, 2026-12-18).
 */
describe('the composer `+` request', () => {
  it.effect('opens a menu pressed before it bound, once, and only that menu', () =>
    Effect.gen(function* () {
      composerRequest({ _tag: 'OpenCommands', menuId: 'mentions--a' })
      const other = yield* opensOf('mentions--b', 1)
      const early = yield* opensOf('mentions--a', 2)
      composerRequest({ _tag: 'OpenCommands', menuId: 'mentions--a' })
      assert.strictEqual((yield* Fiber.join(early)).length, 2, 'the early press and the next one')
      composerRequest({ _tag: 'OpenCommands', menuId: 'mentions--b' })
      assert.strictEqual((yield* Fiber.join(other)).length, 1, 'the other menu got only its own press')
    }).pipe(Effect.scoped),
  )

  it.effect('keeps a remounted menu bound when the earlier mount lets go', () =>
    Effect.gen(function* () {
      const first = yield* opensOf('mentions--c', 1)
      const second = yield* opensOf('mentions--c', 1)
      yield* Fiber.interrupt(first)
      composerRequest({ _tag: 'OpenCommands', menuId: 'mentions--c' })
      assert.strictEqual((yield* Fiber.join(second)).length, 1)
    }).pipe(Effect.scoped),
  )
})
