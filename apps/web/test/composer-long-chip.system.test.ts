import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { openSession, platform, seeAttached, seeText, seeVisible } from '@notrecode/web-testing'

/**
 * QA rerun 2026-12-12 N3: at 1280 with the context column open, the chip `Codex (existing login) gpt-6.3-astra · Low`
 * kept its whole width while the composer's start group shrank under it: `+` was clipped and the folder chip became a
 * sliver. The model chip gives way (its account first), never the controls before it. In a narrow bar the folder and
 * auto-retry chips are folded into ⋯ (hidden, still laid out), so the wide window is where they must stay whole.
 */
describe('web: a long model chip in the composer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'truncates the chip, not the + button or the folder chip, in a narrow pane and a wide one',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          // The QA's pane: about 560 px of composer beside the sidebar and the context column.
          const page = yield* open({ name: 'desktop', width: 860, height: 800 })
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').click()
            await page.keyboard.type('long chip')
            await page.getByRole('button', { name: 'Send', exact: true }).click()
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
          })
          yield* seeText(page, '#model-chip', 'scripted')
          yield* seeAttached(page, '#thread-folder')
          yield* seeAttached(page, '[id^="meter-stats-"]')
          for (const width of [860, 1920]) {
            yield* Effect.promise(() => page.setViewportSize({ width, height: 800 }))
            if (width === 1920) yield* seeVisible(page, '#thread-folder')
            const layout = yield* Effect.promise(() =>
              page.evaluate(() => {
                const chip = document.querySelector('#model-chip')
                const label = chip?.querySelector('[data-part="chip-label"]')
                if (!(chip instanceof HTMLElement) || !(label instanceof HTMLElement)) return null
                // As long as the QA's account and model together: the chip must cut it, not push the controls out.
                label.textContent = 'Codex (existing login) gpt-6.3-astra-preview-2026-12'
                const start = document.querySelector('[data-part="composer-bar"] > div:first-child')
                if (!(start instanceof HTMLElement)) return null
                const bounds = start.getBoundingClientRect()
                const controls = [...start.querySelectorAll('button')].filter(button => button.checkVisibility({ visibilityProperty: true }))
                return {
                  controls: controls.length,
                  startScrolls: start.scrollWidth > start.clientWidth + 1,
                  clipped: controls
                    .filter(button => {
                      const box = button.getBoundingClientRect()
                      return box.left < bounds.left - 1 || box.right > bounds.right + 1 || button.scrollWidth > button.clientWidth + 1
                    })
                    .map(button => button.getAttribute('aria-label') ?? button.id ?? button.textContent ?? ''),
                  chipCut: label.scrollWidth > label.clientWidth + 1,
                }
              }),
            )
            yield* paths.shoot(page, `composer-long-chip/desktop-${width}.png`)
            assert.isNotNull(layout, 'the composer bar and the model chip are drawn')
            if (layout === null) return
            assert.isAtLeast(layout.controls, 1, 'the bar draws controls before the chip')
            assert.deepStrictEqual(layout.clipped, [], 'no control before the chip is clipped or squeezed')
            assert.isFalse(layout.startScrolls, 'the start group keeps its controls in view')
            assert.isTrue(layout.chipCut, 'the chip truncates its label instead')
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One dev process, one page.
      90_000,
    )
  })
})
