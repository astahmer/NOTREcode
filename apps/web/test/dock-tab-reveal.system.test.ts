import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The shown tab stays in view (plans/work/w07-dock-tabs.md, from dshfiles PR 271's tab reveal): a strip narrower than
 * its tabs scrolls to the tab that was just shown, when the window narrows and when a saved layout comes back, and it
 * scrolls the strip alone — never the page or the panel under it. A phone draws no strip: `phone-nav.system.test.ts`
 * holds its bottom bar and Search screen.
 */
const desktop: Viewport = { name: 'desktop-light', width: 960, height: 800, colorScheme: 'light' }
const narrow: Viewport = { name: 'narrow-light', width: 800, height: 800, colorScheme: 'light' }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/** As many tabs as a group keeps open (`web.maxTabs`, 8 as shipped), which a 960 px window's strip cannot hold. */
const overflowing = 8

const openTabs = (page: Page) =>
  Effect.promise(async () => {
    for (let attempt = 0; attempt < overflowing; attempt += 1) {
      await page.locator('[data-wb-center] [data-wb-menu]').first().click()
      await page.locator('[data-wb-open-kind="thread"]').first().click()
    }
    await page.locator('[data-wb-center] [data-wb-tab][aria-selected="true"]').waitFor({ timeout: 0 })
  })

/**
 * The shown tab's box against its strip's, read in the page: `inside` is the claim, the two boxes are the numbers a
 * failure prints. `strip` is the main area's tab strip (the docks have their own).
 */
const measure = () => {
  const strip = document.querySelector('[data-wb-center] [data-wb-tabs]')
  const tab = strip?.querySelector('[data-wb-tab][aria-selected="true"]')
  if (strip === null || strip === undefined || tab === null || tab === undefined) return { inside: false, strip: null, tab: null }
  const bounds = strip.getBoundingClientRect()
  const box = tab.getBoundingClientRect()
  return {
    inside: box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5,
    strip: { left: bounds.left, right: bounds.right },
    tab: { id: tab.getAttribute('data-wb-tab'), left: box.left, right: box.right },
  }
}

/** The claim alone, for `waitForFunction` (which serializes the function: no free names). */
const isInside = () => {
  const strip = document.querySelector('[data-wb-center] [data-wb-tabs]')
  const tab = strip?.querySelector('[data-wb-tab][aria-selected="true"]')
  if (strip === null || strip === undefined || tab === null || tab === undefined) return false
  const bounds = strip.getBoundingClientRect()
  const box = tab.getBoundingClientRect()
  return box.left >= bounds.left - 0.5 && box.right <= bounds.right + 0.5
}

/** Waits on the drawn layout, not the clock: a reveal that never scrolls the strip fails here with its numbers. */
const seeInside = (page: Page) =>
  Effect.promise(async () => {
    await page.waitForFunction(isInside, undefined, { timeout: 10_000 }).catch(async () => {
      const seen = await page.evaluate(measure)
      assert.isTrue(seen.inside, `the shown tab is outside its strip: ${JSON.stringify(seen)}`)
    })
  })

/** The page itself and the panel body must not move while a tab is revealed. */
const seeStill = (page: Page) =>
  Effect.promise(async () => {
    const seen = await page.evaluate(() => ({
      page: window.scrollX + window.scrollY,
      body: [...document.querySelectorAll('[data-wb-body]')].map(body => body.scrollLeft + body.scrollTop),
    }))
    assert.strictEqual(seen.page, 0, 'the page did not scroll')
    assert.deepStrictEqual(
      seen.body.filter(offset => offset !== 0),
      [],
      'no panel body scrolled',
    )
  })

describe('dock tab reveal', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the shown tab inside its strip when the window narrows',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* openTabs(page)
          const tabs = page.locator('[data-wb-center] [data-wb-tab]')
          const count = yield* Effect.promise(() => tabs.count())
          assert.isAtLeast(count, overflowing, 'the strip holds the opened tabs')
          const strip = yield* Effect.promise(() =>
            page
              .locator('[data-wb-center] [data-wb-tabs]')
              .first()
              .evaluate(element => ({ tabs: element.scrollWidth, room: element.clientWidth })),
          )
          assert.isAbove(strip.tabs, strip.room, 'the tabs do not fit the strip, so there is something to reveal')
          // A tab near the far end of the strip, chosen with the pointer: the strip scrolls to reach it.
          yield* Effect.promise(() => tabs.nth(count - 2).click())
          yield* seeInside(page)
          yield* Effect.promise(() => page.setViewportSize({ width: narrow.width, height: narrow.height }))
          yield* seeInside(page)
          yield* seeStill(page)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium, and eight menu openings.
      120_000,
    )
  })
})
