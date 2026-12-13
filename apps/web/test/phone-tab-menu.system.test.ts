import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path } from 'effect'
import { notreCli, openSession, openThreads, platform, seeAttached, seeText, type Viewport, writeScreenshotReported } from '@notrecode/web-testing'

/**
 * A phone's tab switcher opens a tab's own menu on a long press, as iOS's and Android's tab switchers do (Safari's
 * long-pressed tab, Chrome Android's tab grid): the shell's tab menu, hung from the switcher item, and a thread tab's Edit
 * title renames it in place. The gesture is the page's (`row-press.ts`): a touch held 500 ms within 10 px; iOS reports no
 * context menu, so the pointer events are what the test sends.
 *
 * Evidence: `apps/web/artifacts/phone-tab-menu-*.png`, refreshed with `NOTRECODE_SCREENSHOTS=1`.
 */

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

/** A finger resting on `selector` until the hold opens `opens`, then lifting: the events a touch screen sends. */
const longPress = (page: Page, selector: string, opens: string) =>
  Effect.promise(async () => {
    const target = page.locator(selector).first()
    const box = await target.boundingBox()
    if (box === null) throw new Error(`${selector} has no box to press`)
    const at = { clientX: box.x + box.width / 2, clientY: box.y + box.height / 2, pointerType: 'touch', isPrimary: true, bubbles: true }
    // The pointer rests where the finger does: left where an earlier click put it, it could hover the menu that opens.
    await page.mouse.move(at.clientX, at.clientY)
    await target.dispatchEvent('pointerdown', at)
    // The hold opens the menu while the finger still rests, so the menu itself says the hold has passed.
    await page.locator(opens).waitFor({ state: 'attached', timeout: 10_000 })
    await target.dispatchEvent('pointerup', at)
    // The lift's click, as a touch screen sends it: the long press swallows it, so the tab is not also activated.
    await target.dispatchEvent('click', at)
  })

describe('web: the phone tab switcher’s long-press menu', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a long press opens the tab menu against the switcher item, and Edit title renames the thread in place',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const { open, pageErrors, home } = yield* openSession('[]')
          const created = yield* notreCli(home, ['threads', 'new', 'Release notes'])
          // A thread with a message is listed (an empty one folds under Empty drafts).
          yield* notreCli(home, ['threads', 'send', created.split('\n')[0]?.trim() ?? '', 'Draft the notes.'])
          const page = yield* open(phone)
          const shot = (name: string) =>
            Effect.gen(function* () {
              if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
              const directory = path.resolve(import.meta.dirname, '..', 'artifacts')
              yield* fs.makeDirectory(directory, { recursive: true })
              const bytes = yield* Effect.promise(() => page.screenshot({ animations: 'disabled', style: '#foldkit-devtools { display: none }' }))
              yield* writeScreenshotReported({ file: path.join(directory, name), bytes })
            })

          yield* openThreads(page, phone)
          yield* Effect.promise(() => page.locator('#threads li[data-thread]', { hasText: 'Release notes' }).first().click())
          const tab = '[data-wb-switch][aria-selected="true"]'
          yield* seeText(page, tab, 'Release notes')

          yield* longPress(page, tab, '#tab-menu')
          yield* seeAttached(page, '#tab-menu')
          assert.strictEqual(yield* Effect.promise(() => page.locator(tab).getAttribute('aria-expanded')), 'true', 'the item says its menu is open')
          yield* seeText(page, '#tab-menu', 'Edit title')
          yield* seeText(page, '#tab-menu', 'Close tab')
          yield* shot('phone-tab-menu-01-open.png')

          yield* Effect.promise(() => page.locator('#tab-menu [role="menuitem"]', { hasText: 'Edit title' }).click())
          const field = page.locator('[data-wb-switcher] input')
          yield* Effect.promise(() => field.waitFor({ timeout: 10_000 }))
          yield* shot('phone-tab-menu-02-rename.png')
          yield* Effect.promise(() => field.fill('Release notes for 0.4'))
          yield* Effect.promise(() => field.press('Enter'))
          yield* seeText(page, tab, 'Release notes for 0.4')
          yield* shot('phone-tab-menu-03-renamed.png')
          assert.deepStrictEqual(pageErrors, [])
        }),
      120_000,
    )
  })
})
