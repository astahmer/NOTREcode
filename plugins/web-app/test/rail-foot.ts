import { Effect } from 'effect'
import type { Page } from '@playwright/test'
import type { Viewport } from '@notrecode/web-plugin/testing'

export const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
export const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
export const tip = '[data-shell-tip]'

/** The foot's items in the order they draw, with the ids their wrappers carry (`data-ui-item`). */
export const footItems = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('[data-rail-foot] [data-ui-region="shell.rail-foot"] > [data-ui-item]')
      .evaluateAll(nodes => nodes.map(node => node.getAttribute('data-ui-item'))),
  )

/**
 * Hovers a foot control and reads the tip it shows. The foot sits at the rail's bottom, so the status bar arriving under
 * the page lifts it by a row, and a resting pointer then rests on the control below: the hover is taken again, as a
 * person's would, until the tip names a control the pointer still sits on.
 */
export const tipOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await page.mouse.move(640, 400)
      await page.locator(tip).waitFor({ state: 'hidden', timeout: 5_000 })
      await page.locator(selector).hover()
      await page.locator(tip).waitFor({ state: 'visible', timeout: 5_000 })
      const named = await page.locator(selector).evaluate(element => element.matches(':hover'))
      if (named) return page.locator(tip).textContent()
    }
    return page.locator(tip).textContent()
  })

/** Every session compiles its own dev server cold: on a loaded fleet host the first load took past the 60 s default. */
export const coldLoad = { navigationTimeout: 120_000 }
