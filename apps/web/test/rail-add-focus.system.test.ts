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
      'Notifications, Workstreams and Agents reopen on the left rail without duplicates after resize and reload',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession('[]')
          const page = yield* open(desktop)
          const dock = '[data-wb-dock="left"]'
          const rail = '[data-wb-rail="left"] [data-wb-rail-item]'
          const views = [
            { kind: 'notification-inbox', title: 'Notifications' },
            { kind: 'workstream.work', title: 'Workstreams' },
            { kind: 'agents', title: 'Agents' },
          ]
          const added = yield* Effect.forEach(views, ({ kind, title }) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => page.locator('[data-wb-rail-add="left"]').first().click())
              yield* Effect.promise(() => page.locator(`${sheet} [data-wb-rail-add-kind="${kind}"]`).click())
              const tab = `${rail}[data-tip="${title}"]`
              yield* seeVisible(page, `${tab}[aria-selected="true"]`)
              const id = yield* Effect.promise(() => page.locator(tab).getAttribute('data-wb-rail-item'))
              assert.isOk(id, title)
              // A dock body carries its panel id, not its kind (only a centre group body carries data-wb-kind).
              const body = `${dock} [data-wb-body="${id}"]`
              yield* seeVisible(page, body)

              return { tab, body, id, title }
            }),
          )

          yield* Effect.promise(() => page.locator(`${rail}[aria-selected="true"]`).click())
          yield* Effect.promise(() => page.locator(dock).waitFor({ state: 'detached' }))
          yield* Effect.promise(() => page.setViewportSize({ width: 1024, height: 768 }))
          for (const { tab } of added) yield* seeVisible(page, tab)
          yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-saved="true"]').waitFor({ state: 'attached' }))
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, `${rail}[data-tip="Agents"]`, 30_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator(dock).count()), 0, 'the saved sidebar stays collapsed')
          for (const { tab, body, id, title } of added) {
            yield* seeVisible(page, tab)
            assert.strictEqual(yield* Effect.promise(() => page.locator(tab).count()), 1, title)
            yield* Effect.promise(() => page.locator(tab).click())
            yield* seeVisible(page, `${tab}[aria-selected="true"]`)
            yield* seeVisible(page, body)
            assert.strictEqual(yield* Effect.promise(() => page.locator(body).getAttribute('data-wb-body')), id, title)
            assert.strictEqual(yield* Effect.promise(() => page.locator(tab).count()), 1, title)
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'a phone focuses the sheet, not its search field; a desktop focuses the search',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))

          const small = yield* open(phone)
          // A phone's views are its Search screen's tiles.
          yield* seeVisible(small, '#phone-nav-search', 30_000)
          yield* Effect.promise(() => small.locator('#phone-nav-search').tap())
          yield* seeVisible(small, '#search-screen [data-wb-tile] >> nth=0', 30_000)
          yield* paths.shoot(small, 'rail-add-focus/phone.png')
          assert.isFalse(yield* focusIsSearch(small), 'the search field waits for a tap')
          assert.isTrue(yield* focusInSheet(small, '#search-screen'), 'the screen holds the focus, so Escape and Tab start there')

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
