import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { openSession, platform } from '@notrecode/web-plugin/testing'

/** The thread list's head on a phone: its buttons stay where they are when the first row adds Select beside them. */
describe('the thread list’s head', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps Display under a finger as the first row adds Select',
      () =>
        Effect.gen(function* () {
          const { open, invoke } = yield* openSession('[]')
          const page = yield* open({ name: 'phone', width: 390, height: 844, touch: true })
          // A phone reaches the list from its bottom bar's Threads.
          yield* Effect.promise(() => page.locator('#phone-nav-threads').click({ timeout: 15_000 }))
          const display = page.locator('#thread-display')
          const point = yield* Effect.promise(() =>
            display.evaluate(el => {
              const box = el.getBoundingClientRect()
              return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
            }),
          )
          const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
            yield* invoke('threads.create', { title: 'Review the release' }),
          )
          yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: 'Check the notes' }] })
          yield* Effect.promise(() => page.locator('#thread-select-start').waitFor({ timeout: 15_000 }))
          const target = yield* Effect.promise(() => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.id, point))
          assert.strictEqual(target, 'thread-display')
        }).pipe(Effect.scoped),
      // A served process and a browser start first.
      120_000,
    )
  })
})
