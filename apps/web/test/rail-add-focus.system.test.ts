import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { platform, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Dogfood 2026-12-05 d-phone #4: the phone's `+` sheet of views focused its search field, so the software keyboard rose
 * over the rows before the person chose to search. A phone opens the sheet the way the kit's Popover treats a touch
 * open (`openMethod`): the sheet takes the focus, not its field. A desktop keeps the search under the caret (Raycast).
 * Screenshots under `apps/web/artifacts/rail-add-focus/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const sheet = '[data-wb-rail-add-popover="left"]'

const focusIsSearch = (page: Page) => Effect.promise(() => page.evaluate(() => document.activeElement?.matches('[data-wb-rail-add-search]') === true))

const focusInSheet = (page: Page, scope: string) =>
  Effect.promise(() => page.evaluate(selector => document.querySelector(selector)?.contains(document.activeElement) === true, scope))

describe('web: the + sheet of views and the focus', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a phone focuses the sheet, not its search field; a desktop focuses the search',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))

          const small = yield* open(phone)
          // A phone's views are on its More sheet.
          yield* seeVisible(small, '#open-sidebar', 30_000)
          yield* Effect.promise(() => small.locator('#open-sidebar').tap())
          yield* seeVisible(small, '#sidebar [data-wb-rail-add-kind] >> nth=0', 30_000)
          yield* paths.shoot(small, 'rail-add-focus/phone.png')
          assert.isFalse(yield* focusIsSearch(small), 'the search field waits for a tap')
          assert.isTrue(yield* focusInSheet(small, '#sidebar'), 'the sheet holds the focus, so Escape and Tab start there')

          const wide = yield* open(desktop)
          yield* Effect.promise(() => wide.locator('[data-wb-rail-add="left"]').first().click())
          yield* seeVisible(wide, `${sheet} [data-wb-rail-add-kind] >> nth=0`, 30_000)
          yield* paths.shoot(wide, 'rail-add-focus/desktop.png')
          assert.isTrue(yield* focusIsSearch(wide), 'a desktop types into the search at once')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
