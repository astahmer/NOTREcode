import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread list's one-press layout switch (the owner's words on question 03f0a537: "we might want a quick icon somewhere
 * in that panel to quickly switch it tho") as pictures of the head: the icon that shows the board, the board's head, and
 * the icon that shows the list again, at 1280 px and on a 390 px phone.
 *
 * The list is the only thing this file draws: no run, no thread of its own, so the head is read on its own and the
 * pictures stay small. On main the same file shoots the same head without the icon, which is the before picture.
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `thread-layout-toggle/<viewport>-<state>.png`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The rows are filed by the facts a page read brings: the footer stops saying it still reads them. */
const settled = (page: Page) =>
  Effect.promise(async () => {
    await page
      .locator('[data-part="list-checking"]')
      .waitFor({ state: 'detached', timeout: 90_000 })
      .catch(() => undefined)
  })

/** A phone reaches the list from its bottom bar's Threads. */
const openOnPhone = (page: Page) =>
  Effect.promise(async () => {
    await page.locator('#phone-nav-threads').click({ timeout: 15_000 })
    await page.locator('#thread-list').waitFor({ timeout: 30_000 })
  })

/** The head alone, its focus ring off: a person's screen shows the ring only while the keyboard has it. */
const blur = (page: Page) =>
  Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))

describe('the thread list’s layout switch, as pictures', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the layout button under a finger as the first row adds Select',
      () =>
        Effect.gen(function* () {
          const { open, invoke } = yield* openSession('[]')
          const page = yield* open({ name: 'phone', width: 390, height: 844, touch: true })
          yield* openOnPhone(page)
          const toggle = page.locator('#thread-layout-toggle')
          yield* Effect.promise(() => toggle.hover())
          const point = yield* Effect.promise(() =>
            toggle.evaluate(el => {
              const box = el.getBoundingClientRect()
              return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
            }),
          )
          yield* Effect.promise(() => page.mouse.down())
          const { id } = yield* Schema.decodeUnknownEffect(Schema.Struct({ id: Schema.String }))(
            yield* invoke('threads.create', { title: 'Review the release' }),
          )
          yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: 'Check the notes' }] })
          yield* Effect.promise(() => page.locator('#thread-select-start').waitFor({ timeout: 15_000 }))
          const target = yield* Effect.promise(() => page.evaluate(({ x, y }) => document.elementFromPoint(x, y)?.closest('button')?.id, point))
          yield* Effect.promise(() => page.mouse.up())
          assert.strictEqual(target, 'thread-layout-toggle')
          yield* Effect.promise(() => page.locator('#thread-board').waitFor({ timeout: 15_000 }))
        }).pipe(Effect.scoped),
      120_000,
    )
    it.effect(
      'shoots the head that shows a board, the board’s head, and the head that shows the list again, at 1280 and 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (viewport.width < 768) yield* openOnPhone(page)
            yield* settled(page)
            yield* blur(page)
            const shoot = (state: string) => paths.shoot(page, `thread-layout-toggle/${viewport.name}-${state}.png`)
            yield* shoot('list')

            // The one press: the head's icon, the same message Display's Layout row sends.
            yield* Effect.promise(() => page.locator('#thread-layout-toggle').click({ timeout: 15_000 }))
            yield* Effect.promise(() => page.locator('#thread-board').waitFor({ timeout: 15_000 }))
            yield* blur(page)
            const board = yield* Effect.promise(() => page.locator('#thread-layout-toggle').getAttribute('aria-label'))
            assert.strictEqual(board, 'Show as list', 'the head says what the next press does')
            yield* shoot('board')

            // And back: the list the person was reading, with no second state.
            yield* Effect.promise(() => page.locator('#thread-layout-toggle').click({ timeout: 15_000 }))
            yield* Effect.promise(() => page.locator('#thread-list-island[data-layout="list"]').waitFor({ timeout: 15_000 }))
            yield* blur(page)
            const list = yield* Effect.promise(() => page.locator('#thread-layout-toggle').getAttribute('aria-label'))
            assert.strictEqual(list, 'Show as board', 'a second press names the board again')
            yield* shoot('list-again')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors: the switch draws the other view and nothing else')
        }).pipe(Effect.scoped),
      300_000,
    )
  })
})
