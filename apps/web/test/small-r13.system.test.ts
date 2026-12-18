import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import {
  fill,
  openSession,
  openSettings,
  pairedTools,
  platform,
  press,
  seeText,
  seeVisible,
  settingsTab,
  type Viewport,
  webmcpBrowser,
} from '@notrecode/web-testing'

/**
 * Owner round 13, the lead's four small answers (R13-K): `web.fontSize` sizes the conversation only, with a live preview
 * in Settings › General (DSH's Font size row, a number with its px unit); a thread pane under 22rem folds the composer's
 * folder chip into ⋯ and draws the model chip's short name; the WebMCP bar's copy control is an icon whose tip says
 * Copied. Screenshots: `apps/web/artifacts/small-r13/` (`NOTRECODE_SCREENSHOTS=1`).
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
/** A pane under 22rem (352 px): the smallest phones, and a thread docked in a sidebar on a desk. */
const tight: Viewport = { name: 'tight', width: 340, height: 740, touch: true }

const fontSizeOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => getComputedStyle(element).fontSize),
  )

const shown = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().isVisible())

const prepare = (paths: { readonly artifacts: string }) =>
  globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1'
    ? Effect.flatMap(FileSystem.FileSystem, fs => fs.makeDirectory(`${paths.artifacts}/small-r13`, { recursive: true }))
    : Effect.void

describe('web: owner round 13, the four small answers', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'web.fontSize sizes the timeline and the composer from a live Settings preview, and nothing else',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi, here is the answer.'] }]))
          yield* prepare(paths)
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'First')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi, here is the answer.')
          assert.strictEqual(yield* fontSizeOf(page, '#messages'), '14px', 'the default conversation size')
          const railBefore = yield* fontSizeOf(page, '#threads')

          yield* openSettings(page, desktop)
          const row = '[role="dialog"] li[data-key="web.fontSize"]'
          yield* seeVisible(page, row, 20_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${row} [data-setting-unit]`).innerText()), 'px', 'DSH’s unit inside the field')
          yield* Effect.promise(() => page.locator('#setting-web-fontSize').fill('17'))
          // Live: the sample follows the typed number before it is saved.
          assert.strictEqual(yield* fontSizeOf(page, `${row} [data-font-preview]`), '17px')
          yield* Effect.promise(() => page.mouse.move(0, 0))
          yield* Effect.promise(() => page.locator(`${row} [data-font-preview]`).scrollIntoViewIfNeeded())
          yield* paths.shoot(page, 'small-r13/font-size-desktop-01-settings.png')
          yield* press(page, '#setting-web-fontSize', 'Enter')
          yield* Effect.promise(() => page.locator(`${row}[data-modified="true"]`).waitFor({ timeout: 10_000 }))
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          yield* Effect.promise(() =>
            page.waitForFunction(() => getComputedStyle(document.querySelector('#messages') ?? document.body).fontSize === '17px', null, { timeout: 10_000 }),
          )
          assert.strictEqual(yield* fontSizeOf(page, '#message-draft'), '17px', 'the composer reads at the conversation’s size')
          assert.strictEqual(yield* fontSizeOf(page, '#threads'), railBefore, 'the rest of the page keeps its size')
          yield* paths.shoot(page, 'small-r13/font-size-desktop-02-thread.png')

          const small = yield* open(phone)
          yield* openSettings(small, phone)
          yield* settingsTab(small, 'General')
          yield* seeVisible(small, row, 20_000)
          yield* Effect.promise(() => small.locator(`${row} [data-font-preview]`).scrollIntoViewIfNeeded())
          assert.strictEqual(yield* fontSizeOf(small, `${row} [data-font-preview]`), '17px', 'every page follows the saved size')
          yield* paths.shoot(small, 'small-r13/font-size-phone-01-settings.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and one Chromium, a turn, a Settings save and a second page.
      120_000,
    )

    it.effect(
      'a new thread keeps its folder chip in the start bar at every width, and a pane under 22rem keeps the model chip’s icon with a short name',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          yield* prepare(paths)
          const wide = yield* open(desktop)
          yield* seeVisible(wide, '[data-project-chip]', 20_000)
          // A new thread's ⋯ with nothing in it is not drawn (owner, 2026-12-16).
          yield* Effect.promise(() => wide.locator('[data-project-chip]').first().waitFor({ state: 'visible', timeout: 20_000 }))
          assert.strictEqual(yield* Effect.promise(() => wide.locator('[id$="composer-more"]').count()), 0, 'no empty ⋯')

          for (const [viewport, name] of [
            [tight, 'tight'],
            [phone, 'phone'],
          ] as const) {
            const page = yield* open(viewport)
            yield* seeVisible(page, '[data-part="composer-bar"]', 20_000)
            yield* Effect.promise(() => page.locator('[data-project-chip]').first().waitFor({ state: 'attached', timeout: 20_000 }))
            const folded = !(yield* shown(page, '[data-project-chip]'))
            assert.isFalse(folded, `${name}: the start bar keeps the folder chip in sight`)
            // The model chip draws once the models load, after the folder chip: read it only once it is there.
            yield* Effect.promise(() => page.locator('[data-part="chip-short"]').first().waitFor({ state: 'attached', timeout: 20_000 }))
            const label = yield* Effect.promise(() => page.locator('[data-part="chip-short"]').first().isVisible())
            assert.strictEqual(label, viewport === tight, `${name}: the short name swaps in only under 22rem`)
            if (viewport === tight) {
              const short = yield* Effect.promise(() => page.locator('[data-part="chip-short"]').first().innerText())
              assert.isAtLeast(short.replace('…', '').length, 2, `the model chip keeps a name, not one letter (${short})`)
              const bar = yield* Effect.promise(() => page.locator('[data-part="composer-bar"]').first().boundingBox())
              assert.isAtMost(bar?.height ?? 0, 56, 'one row: Send stays beside the model')
            }
            yield* paths.shoot(page, `small-r13/composer-${name}-01-bar.png`)
            if (viewport !== tight) continue
            const short = yield* Effect.promise(() =>
              page
                .locator('[data-part="chip-short"]')
                .first()
                .evaluate(element => element.scrollWidth <= element.clientWidth),
            )
            assert.isTrue(short, 'the short name is drawn whole beside the plugins’ chips')
            yield* Effect.promise(() => page.locator('[data-part="start-bar-row"] [data-project-chip]').click())
            yield* seeVisible(page, '[data-project-picker="choose"]')
            yield* paths.shoot(page, `small-r13/composer-${name}-03-folder.png`)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and one Chromium, three viewports.
      120_000,
    )

    it.effect(
      'the WebMCP bar copies the pairing id from an icon whose tip says Copied',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', { browserArgs: webmcpBrowser })
          yield* prepare(paths)
          const page = yield* open(desktop)
          yield* pairedTools(page, desktop)
          const copy = page.locator('[data-webmcp-pairing] button[data-tip]').first()
          assert.strictEqual(yield* Effect.promise(() => copy.innerText()), '', 'icon-only: no words on the bar')
          assert.strictEqual(yield* Effect.promise(() => copy.getAttribute('aria-label')), 'Copy pairing id')
          yield* Effect.promise(() => copy.hover())
          yield* seeText(page, '[data-shell-tip]', 'Copy pairing id')
          yield* Effect.promise(() => copy.click())
          yield* seeText(page, '[data-shell-tip]', 'Copied')
          assert.strictEqual(yield* Effect.promise(() => copy.getAttribute('aria-label')), 'Copied')
          yield* paths.shoot(page, 'small-r13/webmcp-desktop-01-copied.png')

          const small = yield* open(phone)
          yield* pairedTools(small, phone)
          const tap = small.locator('[data-webmcp-pairing] button[data-tip]').first()
          yield* Effect.promise(() => tap.tap())
          yield* seeText(small, '[data-shell-tip]', 'Copied')
          yield* paths.shoot(small, 'small-r13/webmcp-phone-01-copied.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and one Chromium, two pairings.
      120_000,
    )
  })
})
