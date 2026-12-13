import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * On a phone every tab can be closed and every panel has a way back (user feedback 2026-11-25 item 2): the switcher's
 * items have a 44 px close button, and a panel without the thread's own chrome (Usage) gets the drawer button before
 * the switcher, so the threads list and Settings stay reachable.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone = { width: 390, height: 844 }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, selector)
    return found ?? { width: 0, height: 0 }
  })

describe('phone tabs', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'closes a tab from the switcher and reaches the drawer from a Usage panel',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(async () => {
            // The usage plugin's kind registers with the page's plugin UI: its rail tab says it is there.
            await page.locator('[data-wb-rail="left"] [data-wb-rail-item][data-tip="Usage"]').waitFor({ timeout: 30_000 })
            await page.locator('[data-wb-group]:has([data-thread-panel]) [data-wb-menu]').first().click()
            await page.locator('[data-wb-open-kind="usage"]').first().click()
            await page.locator('[data-wb-tab]').nth(1).waitFor()
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
          })
          // Usage is the shown panel: the drawer button leads the switcher.
          yield* Effect.promise(() => page.locator('[data-wb-switch-close]').first().waitFor())
          const lead = page.locator('[data-wb-phone-lead] #open-sidebar')
          yield* Effect.promise(() => lead.waitFor())
          for (const selector of ['[data-wb-phone-lead] #open-sidebar', '[data-wb-switch-close]', '[data-wb-switch]']) {
            const size = yield* box(page, selector)
            assert.isAtLeast(Math.round(size.height), 44, `${selector} is a 44 px target`)
          }
          yield* paths.shoot(page, 'phone-tabs-01-usage.png')
          yield* Effect.promise(() => lead.click())
          yield* Effect.promise(() => page.locator('[data-sidebar="open"] #open-settings').waitFor())
          yield* paths.shoot(page, 'phone-tabs-02-drawer.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').waitFor())
          // Close Usage from its switcher item: its item goes away (the docks' Threads and Traces panels stay listed).
          yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'Usage' }).locator('xpath=..').locator('[data-wb-switch-close]').click())
          yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'Usage' }).waitFor({ state: 'detached' }))
          // The panel shown before (New thread) comes back: a thread's own header is the bar, the switcher folded to ⋯ and ×.
          yield* Effect.promise(() => page.locator('[data-wb-switch][aria-selected="true"]', { hasText: 'New thread' }).waitFor({ state: 'attached' }))
          yield* Effect.promise(() => page.locator('#message-draft').waitFor())
          yield* paths.shoot(page, 'phone-tabs-03-closed.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium.
      60_000,
    )

    it.effect(
      'goes back to the panel shown before on a phone, and closes every tab down to the empty main area',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), { env: { NOTRECODE_WEB_ENABLE: 'tracing' } })
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
          })
          // Traces is shown, then closed: the panel shown before it comes back (the main area's New thread). A thread's
          // header is the phone's one bar, so its switcher is More panels and the shown tab's ×.
          yield* Effect.promise(async () => {
            await page.locator('[data-wb-panels-more]').click()
            await page.locator('[data-wb-tab-list-item]', { hasText: 'Traces' }).click()
          })
          yield* Effect.promise(() => page.locator('[data-wb-switch][aria-selected="true"]', { hasText: 'Traces' }).waitFor())
          yield* Effect.promise(() => page.locator('[data-wb-switch]', { hasText: 'Traces' }).locator('xpath=..').locator('[data-wb-switch-close]').click())
          yield* Effect.promise(() => page.locator('[data-wb-switch][aria-selected="true"]', { hasText: 'New thread' }).waitFor({ state: 'attached' }))
          yield* paths.shoot(page, 'phone-tabs-05-back.png')
          // Every tab closes, the last one included; the main area then offers a new thread. Only the shown tab has its
          // × on a phone (dogfood 2026-12-04 #12), so each close shows the next tab and its ×.
          for (let attempt = 0; attempt < 8; attempt += 1) {
            const open = yield* Effect.promise(() => page.locator('[data-wb-switch]').count())
            if (open === 0) break
            yield* Effect.promise(async () => {
              await page.locator('[data-wb-switch-close]').first().click()
              await page.waitForFunction(count => document.querySelectorAll('[data-wb-switch]').length < count, open, { timeout: 10_000 })
            })
          }
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-switch]').count()), 0, 'every switcher item closed')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-body]').count()), 0, 'the layout is empty')
          const target = page.locator('#main-new-thread')
          yield* Effect.promise(() => target.waitFor())
          const size = yield* box(page, '#main-new-thread')
          assert.isAtLeast(Math.round(size.height), 36, '#main-new-thread is a large enough target')
          yield* paths.shoot(page, 'phone-tabs-04-all-closed.png')
          yield* Effect.promise(() => target.click())
          yield* Effect.promise(() => page.locator('#message-draft').waitFor())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium (the dev server alone boots in ~40 s on this machine).
      120_000,
    )
  })
})
