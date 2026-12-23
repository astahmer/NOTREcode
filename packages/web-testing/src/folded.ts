import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/**
 * A narrow composer (a phone, a narrow pane) folds its context gauge and its usage line into its ⋯ menu: opens that
 * menu and picks one entry, the way a person there reaches them.
 */
export const pickFolded = Effect.fn('page folded meter pick')(function* (page: Page, entry: 'page:context' | 'page:usage') {
  yield* Effect.promise(async () => {
    await page.locator('#composer-more').click()
    await page.locator(`[data-more-entry="${entry}"]`).click()
  })
})
