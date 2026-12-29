import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { platform, pressKey, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Focus panel (VISION §10.23): one panel alone, no docks, no tab strips, and the layout untouched behind it, so leaving
 * puts back exactly what was there. Ctrl+Alt+Z on a keyboard, the palette row on a phone (no group menu there), and
 * the corner button or Escape to leave. What the composer hides there is a style rule, which this page does not read:
 * `plugins/threads/test/focus-composer.system.test.ts` proves it in a browser and takes the pictures.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone = { width: 390, height: 844 }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/** The palette from the keyboard: a phone has no rail buttons for it. */
const runPaletteAction = (page: Page, label: string) =>
  Effect.promise(async () => {
    await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
    await page.fill('#palette-input', label)
    await page.locator('#palette-list', { hasText: label }).waitFor()
    await page.press('#palette-input', 'Enter')
  })

describe('focus panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'shows the focused panel alone on a desktop and a phone, and restores the layout on leaving',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          const page = yield* open(desktop)
          yield* ready(page)
          const tabs = yield* count(page, '[data-wb-tab]')
          const docks = yield* count(page, '[data-wb-dock]')
          assert.isAtLeast(tabs, 2, 'the default layout has tabs')
          assert.isAtLeast(docks, 1, 'the default layout has a sidebar')

          // Keyboard: the focused panel alone, its composer still there, no sidebars and no tab strips.
          yield* pressKey(page, 'Control+Alt+z')
          yield* Effect.promise(() => page.locator('[data-wb-root][data-wb-focus]').waitFor({ timeout: 5000 }))
          assert.strictEqual(yield* count(page, '[data-wb-dock]'), 0, 'no sidebar in focus panel')
          assert.strictEqual(yield* count(page, '[data-wb-tab]'), 0, 'no tab strips in focus panel')
          yield* Effect.promise(() => page.locator('#message-draft').waitFor())

          // The corner button leaves (Escape in the composer is the composer's), and the layout comes back as it was.
          yield* Effect.promise(() => page.locator('[data-wb-focus-exit]').click())
          yield* Effect.promise(() => page.locator('[data-wb-focus]').waitFor({ state: 'detached', timeout: 5000 }))
          assert.strictEqual(yield* count(page, '[data-wb-tab]'), tabs, 'the tab strips are back')
          assert.strictEqual(yield* count(page, '[data-wb-dock]'), docks, 'the sidebar is back')

          // A phone: the palette row, since the group menus are the desktop's.
          yield* Effect.promise(() => page.setViewportSize(phone))
          yield* Effect.promise(() => page.locator('[data-wb-root][data-phone]').waitFor())
          yield* runPaletteAction(page, 'Focus panel')
          yield* Effect.promise(() => page.locator('[data-wb-focus]').waitFor({ timeout: 5000 }))
          assert.isFalse(yield* Effect.promise(() => page.locator('#phone-nav').isVisible()), 'no bottom bar in focus panel')
          yield* Effect.promise(() => page.locator('[data-wb-focus-exit]').click())
          yield* Effect.promise(() => page.locator('[data-wb-focus]').waitFor({ state: 'detached', timeout: 5000 }))
          yield* Effect.promise(() => page.locator('#phone-nav').waitFor({ state: 'visible', timeout: 5000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      liveTimeout,
    )
  })
})
