import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * Settings' nav rows are panel sources (owner round 14, PP1): a row dragged onto the rail opens its section there, as the
 * row's "Keep in sidebar" does. The dialog closes when the press becomes a drag, so the layout's drop zones show through;
 * a phone starts no drag and keeps the row menu, its own way. `NOTRECODE_SCREENSHOTS=1` writes `artifacts/polish/pp1-drag/*.png`.
 */
const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' | 'hidden' = 'visible') =>
  Effect.promise(() => locator.first().waitFor({ state, timeout: 30_000 }))
const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))

const drag = (page: Page, from: Locator, to: { readonly x: number; readonly y: number }, closes = false) =>
  Effect.promise(async () => {
    const box = await from.boundingBox()
    if (box === null) throw new Error('the dragged row is not drawn')
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 8, { steps: 4 })
    // The dialog closes once the press is a drag; its exit runs before the drop zones are hittable.
    if (closes) {
      await page.locator('[data-settings-dialog]').waitFor({ state: 'hidden', timeout: 5_000 })
      // The dialog's exit has to finish before the rail takes a pointer at all.
      await page.waitForFunction(({ x, y }) => document.elementFromPoint(x, y)?.closest('[data-wb-dock-side]') !== null, to, { timeout: 5_000 })
    }
    await page.mouse.move(to.x, to.y, { steps: 12 })
    await page.mouse.up()
  })

const bottomOfRail = (page: Page) =>
  Effect.promise(async () => {
    const box = await page.locator('[data-wb-rail="left"]').boundingBox()
    if (box === null) throw new Error('the left rail is not drawn')
    return { x: box.x + box.width / 2, y: box.y + box.height - 16 }
  })

const openSettingsDialog = (page: Page, phone: boolean) =>
  Effect.gen(function* () {
    if (phone) {
      yield* Effect.promise(() => page.keyboard.press(`${modKey}+k`))
      yield* Effect.promise(() => page.locator('#palette-input').fill('open settings'))
      yield* wait(page.locator('#palette-list [role="option"]', { hasText: 'Open settings' }))
      yield* Effect.promise(() => page.locator('#palette-list [role="option"]', { hasText: 'Open settings' }).first().click())
    } else {
      yield* Effect.promise(() => page.locator('#open-settings').click())
    }
    yield* wait(page.locator('#settings-sections-island'))
    yield* wait(page.locator('[data-settings-section="general"]'))
  })

describe('a Settings nav row drags onto the rail', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens the section where the row lands, and a phone keeps the row menu',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
          yield* ready(page)
          yield* openSettingsDialog(page, false)
          yield* paths.shoot(page, 'polish/pp1-drag/desktop-settings-row.png')

          // Dragging the General row out of the dialog: the dialog makes way and the section lands on the rail.
          yield* drag(page, page.locator('[data-settings-section="general"]'), yield* bottomOfRail(page), true)
          yield* wait(page.locator('[data-wb-dock="left"] [data-settings-section-tab="general"]'))
          yield* wait(page.locator('[data-settings-dialog]'), 'hidden')
          yield* paths.shoot(page, 'polish/pp1-drag/desktop-settings-dropped.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())

          // A phone starts no drag: the dialog stays, and the row's ⋯ still carries Keep in sidebar.
          const small = yield* open(phone)
          yield* ready(small)
          yield* openSettingsDialog(small, true)
          const row = small.locator('[data-settings-section="general"]')
          yield* drag(small, row, { x: 195, y: 300 })
          assert.strictEqual(yield* Effect.promise(() => row.isVisible()), true, 'a phone keeps the row where it was')
          assert.strictEqual(yield* Effect.promise(() => small.locator('[data-wb-ghost]').count()), 0, 'a phone starts no drag')
          yield* Effect.promise(() => small.locator('[data-settings-more="general"]').click())
          yield* wait(small.locator('[data-settings-menu-item="keep"]'))
          yield* paths.shoot(small, 'polish/pp1-drag/phone-settings-menu.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on a phone')
          yield* Effect.promise(() => small.close())
        }),
      // Justified: one dev process per viewport, Chromium, a real pointer drag and a phone dialog.
      180_000,
    )

    it.effect(
      'a click on a row opens its section, and moving the mouse afterwards keeps Settings open',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
          yield* ready(page)
          yield* openSettingsDialog(page, false)
          const row = page.locator('[data-settings-section="plugin:mcp-servers"]')
          yield* wait(row)
          yield* Effect.promise(() => row.click())
          assert.strictEqual(yield* Effect.promise(() => page.getByRole('dialog').count()), 1, 'the click opens the section inside Settings')
          // The click's pointerup can land before the layout listens to the pointer: the press must still be over.
          yield* Effect.promise(() => page.mouse.move(900, 600, { steps: 8 }))
          yield* Effect.promise(() => page.mouse.move(200, 700, { steps: 8 }))
          assert.strictEqual(yield* Effect.promise(() => page.getByRole('dialog').count()), 1, 'Settings stays open')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-ghost]').count()), 0, 'no drag started')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process and Chromium.
      120_000,
    )
  })
})
