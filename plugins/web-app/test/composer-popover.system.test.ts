import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, seeAttached, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The composer's agent and model picker hangs from its own chip (owner 2026-12-19, over round 12's card anchor): it opens
 * upward, right-aligned to the chip, stays inside the window and is not clipped by the thread pane, however little room
 * the pane leaves above the card. A phone keeps its bottom sheet. Screenshots under `apps/web/artifacts/ai-accounts-add/` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */

/** A laptop window with little room above the composer: the picker's 520 px do not fit there. */
const short: Viewport = { name: 'desktop', width: 1040, height: 568 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const mentionMenu = '[role="listbox"][aria-label="Mentions and commands"]'

const box = (page: Page, selector: string) =>
  Effect.promise(() => page.locator(selector).first().boundingBox()).pipe(
    Effect.flatMap(found => (found === null ? Effect.die(new Error(`${selector} is not drawn`)) : Effect.succeed(found))),
  )

/** Whether the picker itself is what a person sees at a point, not a pane drawn over it or clipping it. */
const pickerAt = (page: Page, x: number, y: number) =>
  Effect.promise(() => page.evaluate(([px, py]) => document.elementFromPoint(px ?? 0, py ?? 0)?.closest('#model-picker') !== null, [x, y]))

const openPicker = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#model-chip').click())
    yield* seeAttached(page, '#model-picker')
    yield* Effect.promise(() => page.locator('#picker-list [data-value]').first().waitFor({ state: 'visible', timeout: 15_000 }))
  })

describe('web: the composer picker hangs from its chip', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens upward from the chip inside the window, unclipped and off the composer, on a short desktop; a phone keeps its sheet',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, paths } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]), {
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })

          const page = yield* open(short)
          yield* openPicker(page)
          const picker = yield* box(page, '#model-picker')
          const chip = yield* box(page, '#model-chip')
          const card = yield* box(page, '[data-part="composer-card"]')
          assert.isAtLeast(picker.y, 0, `the picker starts inside the window (${picker.y})`)
          assert.isAtMost(picker.x + picker.width, short.width, 'the picker ends inside the window')
          assert.isAtMost(picker.y + picker.height, chip.y, `the picker opens above its chip (${picker.y + picker.height} > ${chip.y})`)
          assert.isAbove(picker.y + picker.height, card.y, 'the picker hangs from the chip, not from the top of the composer card')
          assert.isAtMost(Math.abs(picker.x + picker.width - (chip.x + chip.width)), 1, 'the picker is right-aligned to its chip')
          // Nothing clips or covers it: its top corners and the search are the picker itself.
          for (const [x, y] of [
            [picker.x + 6, picker.y + 6],
            [picker.x + picker.width - 6, picker.y + 6],
            [picker.x + picker.width / 2, picker.y + picker.height - 6],
          ] as const)
            assert.isTrue(yield* pickerAt(page, x, y), `the picker is visible at ${Math.round(x)},${Math.round(y)}`)
          yield* paths.shoot(page, 'ai-accounts-add/picker-desktop-01-anchored.png')

          // The `+` menu hangs from its `+` the same way, not from the top of the composer card.
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#model-picker').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('[data-context-island="plus"] button').click())
          yield* Effect.promise(() => page.locator(`${mentionMenu} [data-mention]`).first().waitFor({ state: 'visible', timeout: 15_000 }))
          const plus = yield* box(page, '[data-context-island="plus"] button')
          const menu = yield* box(page, mentionMenu)
          assert.isAtMost(menu.y + menu.height, plus.y, `the + menu opens above its button (${menu.y + menu.height} > ${plus.y})`)
          assert.isAbove(menu.y + menu.height, card.y, 'the + menu hangs from its button, not from the top of the composer card')

          const small = yield* open(phone)
          yield* openPicker(small)
          const sheet = yield* box(small, '#model-picker')
          assert.strictEqual(Math.round(sheet.x), 0, 'the sheet starts at the left edge')
          assert.strictEqual(Math.round(sheet.width), phone.width, 'the sheet spans the width')
          assert.isAtMost(Math.abs(sheet.y + sheet.height - phone.height), 1, `the sheet sits on the bottom edge (${sheet.y + sheet.height})`)
          assert.isTrue(yield* pickerAt(small, sheet.x + sheet.width / 2, sheet.y + 8), 'the sheet is drawn over the page')
          yield* paths.shoot(small, 'ai-accounts-add/picker-phone-01-sheet.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, two viewports.
      90_000,
    )
  })
})
