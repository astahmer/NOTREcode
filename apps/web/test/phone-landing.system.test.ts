import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A phone that opens the app with no thread in the URL lands on the threads to resume beside the composer that starts a
 * new one (plans/09-decisions.md, Phone landing; dogfood a2 web #5): the list lived behind the menu with nothing saying
 * so, and an app full of threads looked empty. A wide screen keeps its page: the list is docked beside it already.
 *
 * Red-first: before the change the phone's new-thread page drew only the composer (and the setup card), so
 * `[data-landing-threads]` and its thread row never appeared.
 *
 * The landing is the threads to resume, not the sidebar: its sort and filter controls belong to the dock, so the compact
 * list leaves them out and keeps the search, the rows and the choice the URL carries (VISION §10.44).
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }
const title = 'Landing thread'

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

describe('the phone landing', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists the threads above the new-thread composer on a phone, and leaves the wide page as it was',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const wide = yield* open(desktop)
          yield* ready(wide)
          yield* Effect.promise(async () => {
            await wide.locator('#message-draft').fill(title)
            await wide.locator('#message-draft').press('Enter')
            await wide.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
            await wide.locator('#sidebar-new-thread').click()
            await wide.locator('[data-thread-empty="true"] #message-draft').waitFor()
          })
          const wideLanding = yield* Effect.promise(() => wide.locator('[data-landing-threads]').count())
          assert.strictEqual(wideLanding, 0, 'a wide new-thread page draws no list of its own: the dock holds it')
          // The dock's own list keeps both controls: the compact landing is the only list without them. The list is the
          // threads plugin's panel, drawn once the page has its plugins' UI.
          yield* Effect.promise(() => wide.locator('#thread-list-island[data-threads-panel] #thread-filters').waitFor())
          assert.strictEqual(yield* Effect.promise(() => wide.locator('#thread-filters').count()), 1, 'the wide sidebar keeps its View menu')
          assert.strictEqual(yield* Effect.promise(() => wide.locator('#add-project-trigger').count()), 1, 'the wide sidebar keeps Add project')
          yield* paths.shoot(wide, 'phone-landing-00-desktop.png')
          yield* Effect.promise(() => wide.close())

          // A phone opening the bare URL: a new browser profile, so no saved layout picks the page for it.
          const page = yield* open(phone)
          yield* ready(page)
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor())
          const landing = page.locator('[data-thread-empty="true"] [data-landing-threads]')
          const row = landing.locator('[data-thread]', { hasText: title }).first()
          yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#message-draft').waitFor({ state: 'visible' }))
          // The compact list keeps the search and the rows, and leaves the sidebar's sort and filter to the sidebar.
          assert.strictEqual(yield* Effect.promise(() => landing.locator('#thread-search').count()), 1, 'the landing keeps its search')
          assert.strictEqual(yield* Effect.promise(() => landing.locator('#thread-filters').count()), 0, 'the landing draws no View menu')
          assert.strictEqual(yield* Effect.promise(() => landing.locator('#add-project-trigger').count()), 0, 'the landing draws no Add project')
          const target = yield* Effect.promise(() => row.boundingBox())
          assert.isAtLeast(Math.round(target?.height ?? 0), 44, 'a thread row is a 44 px target')
          const sideways = yield* Effect.promise(() => page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
          assert.strictEqual(sideways, 0, 'the landing never pans sideways')
          yield* paths.shoot(page, 'phone-landing-01-landing.png')

          // Picking a row resumes that thread in the same tab.
          yield* Effect.promise(() => row.locator('[id^="select-"]').click())
          yield* Effect.promise(() => page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 10_000 }))
          yield* Effect.promise(() => page.getByText('Done.').filter({ visible: true }).first().waitFor())
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-landing-threads]').count()), 0, 'a shown thread draws no landing list')
          yield* paths.shoot(page, 'phone-landing-02-resumed.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium and one turn.
      120_000,
    )
  })
})
