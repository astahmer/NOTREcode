import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, seeAttached, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Dogfood 2026-12-05 d-phone #11: at 390 px the composer's tools chip read "Al" (its "All tools" cut to two letters).
 * The chip now picks an agent. A phone draws its mark alone, a 44 px target with an accessible name and tip;
 * a desktop keeps the words. Screenshots of a thread under `apps/web/artifacts/composer-chips/`.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/** The chip's words: drawn whole, or not drawn at all (left to its label); never cut to a stub. */
const label = (page: Page) =>
  Effect.promise(() =>
    page.getByRole('button', { name: 'Agent for this thread: Agent', exact: true }).evaluate(chip => {
      const words = chip.querySelector('[data-part="tools-label"]')
      const box = words?.getBoundingClientRect()
      return {
        shown: box !== undefined && box.width > 1,
        // Words left to the label are moved out of the flow on purpose; words in the flow narrower than they are, cut.
        cut: words instanceof HTMLElement && getComputedStyle(words).position !== 'absolute' && words.scrollWidth > words.clientWidth + 1,
        width: chip.getBoundingClientRect().width,
        height: chip.getBoundingClientRect().height,
        tip: chip.getAttribute('data-tip'),
        text: words?.textContent,
      }
    }),
  )

describe('web: the composer chips on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the agent chip shows its name on a desktop and only its mark on a phone, never a cut stub',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { text: ['Done.'] }]))
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            // In a thread the row also holds the folder chip, as the dogfood's was.
            yield* Effect.promise(async () => {
              await page.locator('#message-draft').click()
              await page.keyboard.type(`chips at ${viewport.name}`)
              await page.getByRole('button', { name: 'Send', exact: true }).click()
              await page.locator('#messages').getByText('Done.', { exact: true }).waitFor({ timeout: 30_000 })
            })
            yield* seeAttached(page, '[data-thread-agent="default"] [data-thread-tools]:not([disabled])')
            // The row settles once the model chip names its model: the agent chip shares what is left.
            // The desktop reads `scripted/default`, a phone the short name alone.
            yield* seeText(page, '#model-chip', 'default')
            yield* seeAttached(page, 'button[data-meter="stats"]')
            yield* seeVisible(page, '[data-thread-tools] [data-agent-glyph]')
            yield* paths.shoot(page, `composer-chips/${viewport.name}.png`)
            const chip = yield* label(page)
            assert.isFalse(chip.cut, `${viewport.name}: the chip's words are not cut`)
            assert.strictEqual(chip.text, 'Agent')
            assert.strictEqual(chip.tip, 'Agent')
            if (viewport.name === 'phone') {
              assert.isFalse(chip.shown, 'a phone draws the agent mark alone')
              assert.isAtLeast(Math.round(Math.min(chip.width, chip.height)), 44, 'a 44 px target')
            } else assert.isTrue(chip.shown, 'a desktop shows the words')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // One dev process and two pages.
      90_000,
    )
  })
})
