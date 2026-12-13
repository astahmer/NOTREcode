import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * The shown tab stays in view (plans/work/w07-dock-tabs.md, from dshfiles PR 271's tab reveal): a strip narrower than
 * its tabs scrolls to the tab that was just shown, when the window narrows and when a saved layout comes back, and it
 * scrolls the strip alone — never the page or the panel under it. On a phone the switcher is the strip: one tab stop,
 * Arrow/Home/End choosing a panel, and closing the shown one going back to the panel shown before it.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const narrow: Viewport = { name: 'narrow-light', width: 900, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/**
 * The rail's plugin views (Usage and the VCS graph here; Traces needs tracing, which this session leaves off) arrive
 * after boot. A phone's switcher draws nothing while one panel is shown, so closing before they arrive would leave no
 * switcher item to go back to; wait for the rail to be complete, as the touch dock's phone check does.
 */
const railOffered = (page: Page) =>
  Effect.promise(async () => {
    for (const title of ['Usage', 'VCS']) await page.locator('[data-wb-switch]', { hasText: title }).waitFor({ timeout: 0 })
  })

/** More than a strip holds: eleven New thread tabs beside the one the default layout opens. */
const overflowing = 11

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
          // A tab near the far end of the strip, chosen with the pointer: the strip scrolls to reach it.
          yield* Effect.promise(() => tabs.nth(count - 2).click())
          yield* seeInside(page)
          yield* Effect.promise(() => page.setViewportSize({ width: narrow.width, height: narrow.height }))
          yield* seeInside(page)
          yield* seeStill(page)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium, and eleven menu openings.
      120_000,
    )

    it.effect(
      'drives the phone switcher with one tab stop and the arrow keys, and closing goes back',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(phone)
          yield* ready(page)
          yield* Effect.promise(() => page.locator('[data-wb-switch]').first().waitFor({ timeout: 0 }))
          yield* railOffered(page)
          // One tab stop: only the shown panel's item is in the tab order, and it is the selected one.
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelectorAll('[data-wb-switch][tabindex="0"]').length === 1, undefined, { timeout: 10_000 }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => {
                const stops = [...document.querySelectorAll('[data-wb-switch][tabindex="0"]')]
                return stops.length === 1 && stops[0]?.getAttribute('aria-selected') === 'true'
              },
              undefined,
              { timeout: 10_000 },
            ),
          )
          const shown = () =>
            page.evaluate(() => {
              const items = [...document.querySelectorAll('[data-wb-switch]')]
              const active = document.activeElement
              return {
                selected: items.findIndex(item => item.getAttribute('aria-selected') === 'true'),
                selectedId: items.find(item => item.getAttribute('aria-selected') === 'true')?.getAttribute('data-wb-switch') ?? null,
                total: items.length,
                focused: active?.getAttribute('data-wb-switch') ?? null,
              }
            })
          const before = yield* Effect.promise(shown)
          assert.isAtLeast(before.total, 2, 'the switcher lists the open panels')
          /** Presses a key on the focused item and waits until the switcher shows `index` with the keyboard on it. */
          const press = (key: string, index: number) =>
            Effect.gen(function* () {
              yield* Effect.promise(() => page.keyboard.press(key))
              yield* Effect.promise(() =>
                page.waitForFunction(
                  wanted => {
                    const items = [...document.querySelectorAll('[data-wb-switch]')]
                    const active = document.activeElement
                    return (
                      items.findIndex(item => item.getAttribute('aria-selected') === 'true') === wanted &&
                      active !== null &&
                      active.hasAttribute('data-wb-switch') &&
                      active.getAttribute('aria-selected') === 'true'
                    )
                  },
                  index,
                  { timeout: 10_000 },
                ),
              )
            })
          // The keyboard lands on the phone's own items, not on a desktop tab id that is not drawn here: Home, then one
          // step right, then the ends.
          yield* Effect.promise(() => page.locator('[data-wb-switch][tabindex="0"]').focus())
          yield* press('Home', 0)
          yield* press('ArrowRight', 1)
          yield* press('End', before.total - 1)
          yield* press('ArrowLeft', before.total - 2)
          // Closing the shown panel returns to the one shown before it, with the keyboard on that item.
          const closing = yield* Effect.promise(shown)
          yield* Effect.promise(() => page.locator('[data-wb-switch]').nth(closing.selected).locator('xpath=..').locator('[data-wb-switch-close]').click())
          yield* Effect.promise(() =>
            page.waitForFunction(
              closed => {
                const shown = [...document.querySelectorAll('[data-wb-switch]')].find(item => item.getAttribute('aria-selected') === 'true')
                const active = document.activeElement
                return shown !== undefined && shown.getAttribute('data-wb-switch') !== closed && active !== null && active === shown
              },
              closing.selectedId,
              { timeout: 10_000 },
            ),
          )
          const after = yield* Effect.promise(shown)
          assert.notStrictEqual(after.selectedId, closing.selectedId, 'another panel is shown')
          assert.strictEqual(after.focused, after.selectedId, 'the keyboard is on the shown phone switcher item')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium.
      120_000,
    )
  })
})
