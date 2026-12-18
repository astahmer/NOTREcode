import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, openSettings, platform, type Viewport } from '@notrecode/web-testing'

/**
 * Settings › Plugins on a phone (QA 2026-11-29, mobile web at 390 px, finding 1): the switch that turns a plugin off is
 * the only control for it — the row's own button opens the plugin's details — and it measured 24 × 24 px in a 60 px row,
 * so a thumb hit it only by luck. It is the kit switch now: a 44 × 44 target under a finger around its 32 × 18 track
 * (DESIGN.md, Phone 2: `phoneTargets`; golden rule 5).
 *
 * The section list also drew a group heading and then a section with the same words ("Plugins" twice), which read as a
 * duplicated row. Since fa6801be4 (Settings like DSH's settings shell) every group draws its heading, the Plugins group
 * included, so the list names the group once the way DSH does: one Plugins row a person can pick, and a heading that is
 * `aria-hidden` decoration, never a second row.
 *
 * Red-first: before the change the phone's `#plugin-toggle-threads` measured 24 × 24, and a tap 2 px inside its corner
 * missed it; `[data-settings-group="Plugins"] h3` was drawn (and is again since fa6801be4, as `aria-hidden` decoration).
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

/** The Settings dialog's section list, drawn. */
const settingsList = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openSettings(page, viewport)
    yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).waitFor({ state: 'visible', timeout: 30_000 }))
  })

/** The Plugins section of the Settings dialog, drawn: its first plugin switch is in the page. */
const pluginsSection = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* settingsList(page, viewport)
    yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).click())
    yield* Effect.promise(() => page.locator('#plugin-toggle-threads').waitFor({ state: 'visible', timeout: 30_000 }))
  })

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, selector)
    return found ?? { width: 0, height: 0 }
  })

describe('the phone plugins list', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'gives each plugin switch a 44 px target, keeps the wide list as it was, and names the group once',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]))
          // A wide screen: the switch is a pointer target, no taller than the kit's 32 px row.
          const wide = yield* open(desktop)
          yield* ready(wide)
          yield* pluginsSection(wide, desktop)
          const wideSwitch = yield* box(wide, '#plugin-toggle-threads')
          assert.isAtMost(Math.round(wideSwitch.height), 32, 'a pointer keeps the 32 px switch')
          yield* paths.shoot(wide, 'phone-plugins-00-desktop.png')
          yield* Effect.promise(() => wide.close())

          const page = yield* open(phone)
          yield* ready(page)
          // One row reads "Plugins": the group's heading is decoration, hidden from the list a person or a reader walks.
          yield* settingsList(page, phone)
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-settings-group="Plugins"] h3').count()),
            1,
            'the Plugins group draws its DSH heading',
          )
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('[data-settings-group="Plugins"] h3[aria-hidden="true"]').count()),
            1,
            'the Plugins group’s heading is aria-hidden decoration, not a row',
          )
          assert.strictEqual(yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).count()), 1, 'one Plugins row')
          yield* paths.shoot(page, 'phone-plugins-01-list.png')
          yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).click())
          yield* Effect.promise(() => page.locator('#plugin-toggle-threads').waitFor({ state: 'visible', timeout: 30_000 }))
          const target = yield* box(page, '#plugin-toggle-threads')
          assert.isAtLeast(Math.round(target.width), 44, 'the switch is a 44 px target on a phone')
          assert.isAtLeast(Math.round(target.height), 44, 'the switch is a 44 px target on a phone')
          // The track keeps its size: the extra room is hit area, not a bigger control.
          const track = yield* box(page, '#plugin-toggle-threads > span')
          assert.isAtMost(Math.round(track.width), 32, 'the track itself stays 32 px')
          // The target is the whole box: a tap 4 px inside its corner toggles a plugin, which the old 24 px check would
          // have missed. `budgets` ships off, so the toggle has a direction to prove; `threads` is the built-in this measures.
          yield* Effect.promise(async () => {
            const toggle = page.locator('#plugin-toggle-budgets')
            const before = await page.locator('#plugin-toggle-budgets').getAttribute('aria-label')
            await toggle.click({ position: { x: 4, y: 4 } })
            await page.waitForFunction(
              (previous: string) => document.querySelector('#plugin-toggle-budgets')?.getAttribute('aria-label') !== previous,
              before ?? '',
              { timeout: 30_000 },
            )
            await toggle.click({ position: { x: 4, y: 4 } })
            await page.waitForFunction(
              (previous: string) => document.querySelector('#plugin-toggle-budgets')?.getAttribute('aria-label') === previous,
              before ?? '',
              { timeout: 30_000 },
            )
          })
          yield* paths.shoot(page, 'phone-plugins-02-phone.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium, two viewports and two Settings visits.
      90_000,
    )
  })
})
