import { assert, describe, it } from '@effect/vitest'
import { Effect, FileSystem, Path } from 'effect'
import { fill, openSession, pickFolded, platform, press, seeAttached, seeText, seeVisible, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * The context ring beside Send opens its sheet on `@effect/ui-kit`'s Popover, the page's one popover system (the model
 * picker, the account cards, the menus): in the top layer above the ring, inside the window on a phone, closed by a press
 * outside or Escape, with the focus back on the ring after Escape — DSH's composer meter and Linear's popovers. A composer
 * under 42rem folds the ring into its ⋯ (a phone, and a 1280 px window whose context column is open), so there the sheet
 * opens from ⋯ and the focus comes back to ⋯; the desktop here is wide enough to draw the ring itself.
 * Screenshots under `apps/web/artifacts/context-popover/` with `NOTRECODE_SCREENSHOTS=1`.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1600, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

describe('web: the context ring’s popover', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'opens in the top layer inside the window, and closes on a press outside or Escape',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(JSON.stringify(viewports.map(() => ({ text: ['Done.'] }))))
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1') {
            const fs = yield* FileSystem.FileSystem
            const path = yield* Path.Path
            yield* fs.makeDirectory(path.join(paths.artifacts, 'context-popover'), { recursive: true })
          }
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const folded = viewport.touch === true
            const openSheet = folded ? pickFolded(page, 'page:context') : Effect.promise(() => page.locator('#context-meter').click())
            const opener = folded ? 'composer-more' : 'context-meter'
            yield* fill(page, '#message-draft', `Hello from ${viewport.name}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Done.')
            yield* seeVisible(page, `#${opener}`, 15_000)

            yield* openSheet
            yield* seeVisible(page, '#context-sheet', 10_000)
            const placed = yield* Effect.promise(() =>
              page.evaluate(() => {
                const sheet = document.getElementById('context-sheet')
                const box = sheet?.getBoundingClientRect()
                const ring = document.getElementById('context-meter')?.getBoundingClientRect()
                return {
                  gap: box === undefined || ring === undefined ? -1 : ring.top - box.bottom,
                  topLayer: sheet?.closest('dialog')?.matches(':modal, :popover-open, [open]') === true,
                  inside: box !== undefined && box.left >= 0 && box.right <= globalThis.innerWidth && box.top >= 0 && box.bottom <= globalThis.innerHeight,
                }
              }),
            )
            assert.isTrue(placed.topLayer, 'the sheet sits in the top layer, not inside the composer card')
            assert.isTrue(placed.inside, 'the sheet stays inside the window')
            // Owner 2026-12-11: the sheet hung off the composer card, far above the ring that opened it.
            assert.isAtLeast(placed.gap, 0, `the sheet opens above the ring (${viewport.name})`)
            assert.isAtMost(placed.gap, 16, `the sheet opens right above the ring, ${String(placed.gap)} px away (${viewport.name})`)
            yield* paths.shoot(page, `context-popover/${viewport.name}-01-open.png`)

            // A press outside closes it, as any popover.
            yield* Effect.promise(() => page.mouse.click(viewport.width / 2, viewport.height / 3))
            yield* waitStep({ page, step: `${viewport.name}: a press outside closes the sheet`, locator: page.locator('#context-sheet'), state: 'detached' })

            // Escape closes it and gives the focus back to the button that opened it.
            yield* openSheet
            yield* seeAttached(page, '#context-sheet')
            yield* Effect.promise(() => page.keyboard.press('Escape'))
            yield* waitStep({ page, step: `${viewport.name}: Escape closes the sheet`, locator: page.locator('#context-sheet'), state: 'detached' })
            yield* waitStep({ page, step: `${viewport.name}: the focus is back on #${opener}`, locator: page.locator(`#${opener}:focus`), state: 'attached' })
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a scripted turn per viewport.
      120_000,
    )
  })
})
