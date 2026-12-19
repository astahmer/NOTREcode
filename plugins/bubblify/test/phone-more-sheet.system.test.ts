import { assert, describe, it } from '@effect/vitest'
import { notreCli, openSession, phone, platform, runPageCommand, seeVisible } from '@notrecode/web-testing'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'

/**
 * The phone's More sheet (views-and-projects VP23), on 390 px: a project chosen in it closes it, and it opens on its top,
 * where the bubbles are, from the project chip and from the bottom bar's More alike, whatever scroll it was left on.
 * Red-first: the sheet stayed open over the page just filtered, and came back scrolled where it was left.
 */
const sheetTop = (page: Page) => Effect.promise(() => page.locator('#sidebar').evaluate(node => Math.round(node.scrollTop)))
const sheetOpen = (page: Page) => Effect.promise(() => page.locator('[data-sidebar]').first().getAttribute('data-sidebar'))

describe('web: the phone More sheet', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'closes on a project press and opens on its top, from the chip and from More, on 390 px',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, home } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const project = path.join(home, '..', 'app')
          yield* fs.makeDirectory(project, { recursive: true })
          yield* notreCli(home, ['projects', 'add', project])
          yield* notreCli(home, ['plugins', 'enable', 'bubblify'])

          const page = yield* open(phone)
          yield* runPageCommand({ page, command: 'page.layout.projectscope', input: { on: true } })
          yield* seeVisible(page, '[data-scope-chip=""]', 30_000)

          // From the chip: scroll the sheet to its end, close it, open it again from the chip: on its top.
          yield* Effect.promise(() => page.locator('[data-scope-chip]').click())
          yield* seeVisible(page, `#sidebar [data-project-bubble="${project}"]`, 20_000)
          yield* Effect.promise(() => page.locator('#sidebar').evaluate(node => node.scrollTo({ top: node.scrollHeight })))
          assert.isAbove(yield* sheetTop(page), 0, 'the sheet scrolls (the test is only meaningful when it does)')
          yield* Effect.promise(() => page.screenshot({ path: path.join('/tmp/vp23-shots', 'phone-more-sheet-scrolled.png') }))
          yield* Effect.promise(() => page.locator('#sidebar button[aria-label="Close"]').click())
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').first().waitFor({ state: 'attached' }))

          yield* Effect.promise(() => page.locator('[data-scope-chip]').click())
          yield* seeVisible(page, `#sidebar [data-project-bubble="${project}"]`, 20_000)
          assert.strictEqual(yield* sheetTop(page), 0, 'opened from the chip: on its top')
          yield* Effect.promise(() => page.screenshot({ path: path.join('/tmp/vp23-shots', 'phone-more-sheet-top.png') }))

          // A bubble's long press (its context menu) chooses nothing: the sheet stays.
          yield* Effect.promise(() => page.locator(`#sidebar [data-project-bubble="${project}"]`).dispatchEvent('contextmenu'))
          assert.strictEqual(yield* sheetOpen(page), 'open', 'the bubble menu leaves the sheet open')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          // From More: scrolled again, closed, reopened by the bar's More: on its top.
          yield* Effect.promise(() => page.locator('#open-sidebar').click())
          yield* seeVisible(page, `#sidebar [data-project-bubble="${project}"]`, 20_000)
          yield* Effect.promise(() => page.locator('#sidebar').evaluate(node => node.scrollTo({ top: node.scrollHeight })))
          yield* Effect.promise(() => page.locator('#sidebar button[aria-label="Close"]').click())
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').first().waitFor({ state: 'attached' }))
          yield* Effect.promise(() => page.locator('#open-sidebar').click())
          yield* seeVisible(page, `#sidebar [data-project-bubble="${project}"]`, 20_000)
          assert.strictEqual(yield* sheetTop(page), 0, 'opened from More: on its top')

          // A project press scopes the page and puts the sheet away; All does too.
          yield* Effect.promise(() => page.locator(`#sidebar [data-project-bubble="${project}"]`).click())
          yield* seeVisible(page, `[data-scope-chip="${project}"]`, 20_000)
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').first().waitFor({ state: 'attached' }))
          yield* Effect.promise(() => page.screenshot({ path: path.join('/tmp/vp23-shots', 'phone-more-sheet-closed.png') }))
          yield* Effect.promise(() => page.locator('[data-scope-chip]').click())
          yield* Effect.promise(() => page.locator('#sidebar [data-project-bubble=""]').click())
          yield* seeVisible(page, '[data-scope-chip=""]', 20_000)
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').first().waitFor({ state: 'attached' }))
        }),
      300_000,
    )
  })
})
