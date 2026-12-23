import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Opening a new tab puts the caret in its search at once: the strip's `+` must not wait for the palette's lazy
 * command catalog (`shell-actions.ts`), which loads with the first palette open or command. A catalog that never
 * answers is the falsifier: the launcher still opens and focuses its search.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const focusedLauncherSearch = (page: import('@playwright/test').Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        () =>
          document.activeElement?.hasAttribute('data-launcher-search') === true &&
          document.activeElement.closest('[data-wb-body]')?.getAttribute('data-wb-body') ===
            document.querySelector('[data-wb-center] [data-wb-tab][aria-selected="true"]')?.getAttribute('data-wb-tab'),
        undefined,
        { timeout: 5_000 },
      )
      .then(
        () => true,
        () => false,
      ),
  )

describe('the new-tab focus', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens a new tab and focuses its search without the lazy command catalog',
      () =>
        Effect.gen(function* () {
          // The catalog is held back by its module path, which only the page Vite serves requests.
          const { open, pageErrors } = yield* openSession('[]', { page: 'vite' })
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').first().waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => page.route('**/shell-actions.ts*', route => route.abort()))
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-new-tab]').first().click())
          assert.isTrue(yield* focusedLauncherSearch(page), 'the first new tab focuses its search')
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-new-tab]').first().click())
          assert.isTrue(yield* focusedLauncherSearch(page), 'the next new tab focuses its search too')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      120_000,
    )
  })
})
