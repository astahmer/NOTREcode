import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { notreCli, openSession, platform, type Viewport, waitStep } from '@notrecode/web-testing'

/**
 * A phone's thread header keeps its title and its model chip readable, and a failed turn's line keeps its own space
 * above the composer card (QA 2026-11-28 item 4): the title truncated to a stub, the chip collapsed to a sliver.
 *
 * Red-first, measured on main at 390 px: the title was 96 px wide, the chip 44 px with a 6 px label inside it, and the
 * controls sat above the title rather than under it (chip y 57, title y 140). After the fix the title spans the first
 * row and the controls get the second. The failure-line gap is a guard rather than the reproduction: this scenario
 * measured 115 px on main, and the collision needs a long wrapped reason with nothing above it.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone = { width: 390, height: 844 }

const ready = (page: Page) => waitStep({ page, step: 'the thread layout loaded', locator: page.locator('#thread-view [data-wb-root]:not([data-wb-loading])') })

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, `${selector} is drawn`)
    return found ?? { x: 0, y: 0, width: 0, height: 0 }
  })

const type = (page: Page, text: string) =>
  Effect.promise(async () => {
    await page.locator('#message-draft').fill(text)
    await page.locator('#message-draft').press('Enter')
  })

describe('the thread header on a phone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the title and the model chip readable, and gives a failed run its own row',
      () =>
        Effect.gen(function* () {
          // One scripted answer, then a provider failure: the second turn ends the run failed, with its reason drawn.
          const { paths, open, pageErrors, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }, { fail: 'server' }]))
          // Presence is off in the shipped profile (fdd717fa76f6); its chip is the action a phone header keeps pinned.
          yield* notreCli(home, ['plugins', 'enable', 'presence'])
          const page = yield* open(desktop)
          yield* ready(page)
          yield* type(page, 'A second thread with a title long enough to truncate')
          yield* Effect.promise(() => page.locator('[data-thread-panel]:not([data-thread-panel=""])').first().waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 }))
          yield* paths.shoot(page, 'thread-header-01-desktop.png')
          yield* Effect.promise(async () => {
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
          })
          // A phone's header folds the plugins' actions into the thread's ⋯; only a pinned one (who is watching) stays.
          yield* waitStep({
            page,
            step: 'the thread header actions slot',
            locator: page.locator('header [data-wb-slot="thread.header.actions"]:not(:has([data-wb-body-loading]))').first(),
            state: 'attached',
          })
          // Settled: the account's mark drawn, and presence answered without the finished turn's agent (presence announces
          // the run's end, so the chip drops it within a second).
          for (const settled of ['header button[data-route-sheet-trigger]', 'header [data-presence="alone"]'])
            yield* waitStep({ page, step: `the header settled (${settled})`, locator: page.locator(settled), state: 'attached' })
          // Row one is the drawer button and the title: the title reads, and it is not a 90 px stub beside the controls.
          const title = yield* box(page, '#thread-title')
          // 160, not 200: Share and the account chip stay pinned on a phone (owner's call); the icon-only Share took it from 119 to 174 px.
          assert.isAtLeast(Math.round(title.width), 160, 'the phone title has the width to read')
          // Row two is the panel's controls: the model chip keeps a name in it instead of collapsing to a sliver.
          const chip = yield* box(page, '#model-chip')
          assert.isAtLeast(Math.round(chip.width), 88, 'the model chip keeps its label on a phone')
          const label = yield* box(page, '#model-chip [data-part="chip-label"]')
          assert.isAtLeast(Math.round(label.width), 40, 'the model name is drawn inside the chip')
          assert.isAtLeast(Math.round(chip.y), Math.round(title.y + title.height), 'the controls sit under the title, not beside it')
          yield* paths.shoot(page, 'thread-header-02-phone.png')

          // The usage ⓘ left the row (its 28 px are the name's): the composer's ⋯ carries the same toggle, and it turns the
          // meter line on over the card, so nothing a phone could do before is gone.
          yield* Effect.promise(() => page.locator('#composer-more').click())
          yield* Effect.promise(() => page.locator('[data-more-entry="page:usage"]').waitFor({ state: 'visible', timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('[data-more-entry="page:usage"]').click())
          yield* Effect.promise(() => page.locator('[data-part="meter-line"]').waitFor({ state: 'visible', timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('#composer-more').click())
          yield* Effect.promise(() => page.locator('[data-more-entry="page:usage"]').waitFor({ state: 'visible', timeout: 10_000 }))
          yield* Effect.promise(() => page.locator('[data-more-entry="page:usage"]').click())
          yield* Effect.promise(() => page.locator('[data-part="meter-line"]').waitFor({ state: 'hidden', timeout: 10_000 }))

          yield* type(page, 'A second message')
          yield* Effect.promise(() => page.locator('#run-reason').waitFor({ timeout: 30_000 }))
          const reason = yield* box(page, '#run-reason')
          const card = yield* box(page, '[data-part="composer-card"]')
          assert.isAtLeast(Math.round(card.y - (reason.y + reason.height)), 12, 'the failure line has its own row above the composer card')
          yield* paths.shoot(page, 'thread-header-03-phone-failed.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and two turns.
      90_000,
    )
  })
})
