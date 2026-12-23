import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSettings, platform, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A settings row's ⋯ menu is the innermost layer Escape closes: the press opens the menu with the focus on its ⋯, so
 * Escape there closed the whole Settings dialog instead of the menu (found while fixing PP2). Escape must take one layer
 * at a time — the menu first and the focus back to its ⋯, the dialog on the next press — as any popup over a dialog does.
 * The menu is the kit's (`@effect/ui-kit` Menu, one popover system with the page's other menus): the focus enters it and
 * the arrows move through its items, as in DSH's, Linear's and VS Code's menus.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The list's own island: the dialog's sections and a Settings tab's carry the same ids, and the island holds one. */
const panel = '#settings-sections-island'

/** What the page shows: the dialog, the row's menu, and what holds the focus. */
const state = (page: Page, section: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ value }) => {
        const focused = document.activeElement
        return {
          // The Settings dialog itself: other `<dialog>`s on the page are the rail's and the composer's menus.
          dialog: document.querySelectorAll('[role="dialog"]:has(#settings-title)').length,
          menu: document.querySelectorAll(`[data-settings-menu="${value}"]`).length,
          focus: focused?.getAttribute('data-settings-more') ?? focused?.id ?? focused?.tagName ?? '',
          focusOnMore: focused?.getAttribute('data-settings-more') === value,
          focusInMenu: focused?.closest(`[data-settings-menu="${value}"]`) !== null && focused?.closest(`[data-settings-menu="${value}"]`) !== undefined,
          highlighted: document.querySelector(`[data-settings-menu="${value}"] [data-highlighted]`)?.getAttribute('data-settings-menu-item') ?? '',
        }
      },
      { value: section },
    ),
  )

describe('Settings row menu over the Settings dialog', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of viewports)
      it.effect(
        `closes the menu first and the dialog second at ${viewport.width}px`,
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, paths } = yield* openLiveSession('[]')
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* seeVisible(page, `${panel} [data-settings-section="general"]`, 30_000)

            const section = 'general'
            const row = `${panel} [data-settings-section="${section}"]`
            const more = `${panel} [data-settings-more="${section}"]`
            const menu = `${panel} [data-settings-menu="${section}"]`
            yield* Effect.promise(() => page.locator(row).hover())
            yield* Effect.promise(() => page.locator(more).click())
            yield* seeVisible(page, menu)
            yield* Effect.promise(() => page.waitForFunction(selector => document.activeElement?.closest(selector) !== null, menu, { timeout: 10_000 }))
            const opened = yield* state(page, section)
            assert.isTrue(opened.focusInMenu, `the open menu holds the focus (${opened.focus})`)
            yield* Effect.promise(() => page.keyboard.press('ArrowDown'))
            yield* Effect.promise(() => page.locator(`${menu} [data-highlighted]`).waitFor({ timeout: 10_000 }))
            assert.strictEqual((yield* state(page, section)).highlighted, 'keep', 'the arrow highlights the menu’s first item')
            yield* paths.shoot(page, `settings-menu/${viewport.name}-01-row-menu.png`)

            // The first Escape: the menu closes, the dialog stays, and the focus lands back on the ⋯.
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            // Either answer is a signal: the menu closes, or (before the fix) the dialog under it does.
            yield* Effect.promise(() =>
              page.waitForFunction(
                ({ menu: selector, dialog }) => document.querySelector(selector) === null || document.querySelector(dialog) === null,
                { menu, dialog: '[role="dialog"]:has(#settings-title)' },
                { timeout: 20_000 },
              ),
            )
            // The kit hands the focus back as the menu's close settles, a frame after the menu leaves.
            yield* Effect.promise(() =>
              page.waitForFunction(selector => document.activeElement?.matches(selector) === true, more, { timeout: 5_000 }).catch(() => undefined),
            )
            const closed = yield* state(page, section)
            assert.strictEqual(closed.menu, 0, 'the menu is gone')
            assert.strictEqual(closed.dialog, 1, 'the dialog stays open on the menu’s Escape')
            assert.isTrue(closed.focusOnMore, `the focus goes back to the row's ⋯ (${closed.focus})`)

            // The second Escape: nothing is open over the dialog now, so it closes as before.
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* Effect.promise(async () => {
              await page.locator('[role="dialog"]:has(#settings-title)').waitFor({ state: 'detached', timeout: 20_000 })
            })
            assert.deepStrictEqual(pageErrors, [])
          }).pipe(Effect.scoped),
        liveTimeout,
      )
  })
})
