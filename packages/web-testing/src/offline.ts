import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/**
 * Takes the page's browser context offline and ends once its service workers are refused by the network too. Playwright's
 * `setOffline` returns before the switch reaches a worker's own requests, so a reload right after it could still get the
 * page from the server instead of the copy the worker keeps.
 */
export const goOffline = (page: Page): Effect.Effect<void> =>
  Effect.promise(async () => {
    const context = page.context()
    await context.setOffline(true)
    for (const worker of context.serviceWorkers())
      await worker.evaluate(async () => {
        const answers = () =>
          fetch('/', { cache: 'no-store' }).then(
            () => true,
            () => false,
          )
        while (await answers());
      })
  })
