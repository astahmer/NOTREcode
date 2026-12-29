import type { Page } from '@playwright/test'
import { Effect } from 'effect'

/** The mirrored thread scene checks the model name beside the logo. */
export const showModelNames = (page: Page) =>
  Effect.promise(async () => {
    await page.evaluate(() => globalThis.localStorage.setItem('notrecode.thread-list.display', JSON.stringify({ modelNames: true })))
    await page.reload()
  })
