import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The launcher's "Choose a view" tiles are draggable (owner round 14, PP1): a tile dropped on a layout zone opens that
 * view there, through the same panel-press gesture a thread row uses; a click still opens it in place. `NOTRECODE_SCREENSHOTS=1`
 * writes `artifacts/polish/pp1-drag/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' = 'visible') =>
  Effect.promise(() => locator.first().waitFor({ state, timeout: 30_000 }))
const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))

/** A pointer drag with intermediate moves, so the layout sees a press, a drag past its threshold and a release. */
const drag = (page: Page, from: Locator, to: { readonly x: number; readonly y: number }) =>
  Effect.promise(async () => {
    await from.scrollIntoViewIfNeeded()
    const box = await from.boundingBox()
    if (box === null) throw new Error('the dragged tile is not drawn')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 8, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 12 })
    await page.mouse.up()
  })

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })

const openLauncher = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-new-tab]').first().click())
    yield* wait(page.locator('[data-wb-center] [data-launcher-view="processes"]:visible'))
  })

/** Whether the launcher's search holds the focus once two frames have run, so a focus the layout moves after drawing counts. */
const searchKeepsFocus = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      () =>
        new Promise<boolean>(resolve =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(document.activeElement?.hasAttribute('data-launcher-search') ?? false))),
        ),
    ),
  )

describe('the launcher tiles drag onto a layout zone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'drops a view where the tile is released, and a click still opens it in that tab',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `polish/pp1-drag/${name}`)
          yield* ready(page)
          yield* openLauncher(page)
          // The search takes the keys as the tab opens (owner round 34 item 8): typing filters at once.
          assert.strictEqual(yield* searchKeepsFocus(page), true, 'the new tab focuses its search')
          // Ask 0s0c5y1k: a second new tab keeps its search focused (the cached launcher focused it before the layout
          // moved the focus to the tab), and a view picked from it focuses its own search.
          yield* openLauncher(page)
          assert.strictEqual(yield* searchKeepsFocus(page), true, '0s0c5y1k: a second new tab focuses its search too')
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-launcher-view="discover"]:visible').first().click())
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.activeElement?.matches('#discover input[type="search"]') ?? false, undefined, { timeout: 10_000 }),
          )
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'Discover' }).first().locator('[data-wb-close]').click())
          yield* wait(page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'Discover' }), 'detached')
          yield* wait(page.locator('[data-wb-center] [data-launcher-view="processes"]:visible'))

          // Dropped on the centre: Processes opens there as a tab of that group, and the launcher stays usable.
          yield* drag(page, page.locator('[data-launcher-view="processes"]'), yield* centerOf(page, '[data-wb-center]'))
          yield* wait(page.locator('[data-wb-center] #processes-panel'))
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'New tab' }).count()),
            1,
            'the launcher keeps its tab beside the dropped view',
          )
          yield* shoot('desktop-launcher-drop.png')

          // A phone has no drop targets: the same launcher shows at 390 px, one panel at a time.
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]', { hasText: 'New tab' }).first().click())
          yield* wait(page.locator('[data-launcher]'))
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* wait(page.locator('#phone-nav'))
          yield* wait(page.locator('[data-launcher-view="discover"]'))
          yield* paths.shoot(page, 'polish/pp1-drag/phone-launcher-tiles.png')

          // The click path stays: picking a tile opens the view in the launcher's own place.
          yield* Effect.promise(() => page.locator('[data-launcher-view="discover"]').click())
          yield* wait(page.locator('#discover'))
          // A phone lists its open panels on its Search screen: the launcher is no longer among them.
          yield* Effect.promise(() => page.locator('#phone-nav-search').click())
          yield* wait(page.locator('#search-screen [data-wb-phone-more-sheet]'))
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#search-screen [data-wb-tab-list-item]', { hasText: 'New tab' }).count()),
            0,
            'the launcher tab is gone',
          )
          yield* paths.shoot(page, 'polish/pp1-drag/phone-view-open.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium, a pointer drag and a resize to the phone breakpoint.
      180_000,
    )
  })
})
