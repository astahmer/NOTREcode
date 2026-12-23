import { describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSettings, platform, seeAttached, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Settings › Appearance's theme picker and the palette's quick pick, at a desk and on a phone: Light | Dark | System as
 * one segmented control, the themes as small cards under Still and Animated with the theme the pointer is over drawn in
 * the pane beside the list, and `Change theme…` previewing a theme on the whole page as the arrows move, at 1280 and
 * 390 px, until Escape puts the page back (owner round 41).
 *
 * `NOTRECODE_SCREENSHOTS=1` writes `apps/web/artifacts/theme-picker/<step>.png`.
 */

const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const scheme = (page: Page) => Effect.promise(() => page.evaluate(() => document.documentElement.dataset['scheme']))

/**
 * Change theme… from the palette, then one arrow from the light or dark theme the page has to the other one: the page
 * paints it under the open quick pick, and nothing is saved yet. Returns the scheme the page had.
 */
const previewOther = (page: Page) =>
  Effect.gen(function* () {
    const had = yield* scheme(page)
    yield* Effect.promise(() => page.keyboard.press(`${modKey}+k`))
    yield* Effect.promise(async () => {
      await page.locator('#palette-input').fill('theme')
      await page.locator('[data-value="action:theme.choose:page:pick"]').click({ timeout: 20_000 })
    })
    yield* seeAttached(page, '[data-value="action:theme.choose:theme:koi-pond"]')
    // The rows open on the theme the page has, Light then Dark: the arrow moves only once that row is active.
    const active = (name: string) => page.locator('#palette-list [role="option"][aria-selected="true"]', { hasText: `Theme: ${name}` })
    yield* Effect.promise(() => active(had ?? '').waitFor({ timeout: 10_000 }))
    yield* Effect.promise(() => page.keyboard.press(had === 'dark' ? 'ArrowUp' : 'ArrowDown'))
    const other = had === 'dark' ? 'light' : 'dark'
    yield* Effect.promise(() => active(other).waitFor({ timeout: 10_000 }))
    yield* Effect.promise(() => page.waitForFunction(want => document.documentElement.dataset['scheme'] === want, other, { timeout: 10_000 }))

    return had ?? ''
  })

/** However the quick pick closes without a choice, the page goes back to the theme it had. */
const closeRestores = (page: Page, had: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.keyboard.press('Escape'))
    yield* Effect.promise(() => page.waitForFunction(want => document.documentElement.dataset['scheme'] === want, had, { timeout: 10_000 }))
  })

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

describe('web: the theme picker', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the picker at 1280 and the palette quick pick beside it',
      () =>
        Effect.gen(function* () {
          const { paths, open } = yield* openLiveSession('[]')
          const page = yield* open(desktop)
          yield* openSettings(page, desktop)
          yield* settingsTab(page, 'General')
          // The Settings dialog scopes the picker: the rail's theme switch carries `data-theme-mode` too.
          const dialog = page.getByRole('dialog')
          // The segmented control and the list, with the chosen theme in the pane beside it.
          yield* seeAttached(page, '[data-theme-pane]')
          yield* paths.shoot(page, 'theme-picker/01-appearance-desktop.png')
          // The pointer over a moving theme: the pane follows it, and the page keeps the theme it has.
          yield* Effect.promise(() => dialog.locator('[data-theme-name="koi-pond"]').hover())
          yield* Effect.promise(() => dialog.locator('[data-theme-pane="koi-pond"]').waitFor({ state: 'attached', timeout: 10_000 }))
          yield* paths.shoot(page, 'theme-picker/02-hover-preview-desktop.png')
          // The quick pick over the page: Change theme… opens it, and the arrows preview the theme they move to.
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          const had = yield* previewOther(page)
          yield* paths.shoot(page, 'theme-picker/03-quick-pick-desktop.png')
          yield* closeRestores(page, had)
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'the picker at 390 px',
      () =>
        Effect.gen(function* () {
          const { paths, open } = yield* openLiveSession('[]')
          const small = yield* open(phone)
          yield* openSettings(small, phone)
          yield* settingsTab(small, 'General')
          // The pane comes first on a phone: there is nothing to hover, so it shows the theme the page has.
          yield* seeAttached(small, '[data-theme-pane]')
          yield* seeAttached(small, '[data-theme-group="still"]')
          yield* paths.shoot(small, 'theme-picker/04-appearance-phone.png')
          // The same quick pick on a phone: the page behind the sheet paints the theme the arrows are on.
          yield* Effect.promise(() => small.keyboard.press('Escape'))
          const had = yield* previewOther(small)
          yield* paths.shoot(small, 'theme-picker/05-quick-pick-phone.png')
          yield* closeRestores(small, had)
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
