import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, foldContextColumn, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Owner 2026-12-15: a thread tab's Copy › Copy thread ID and Copy thread link put nothing on the clipboard. A press on a
 * submenu's entry made the tab menu ask to close (`item-press`) before the submenu reported its pick, and the shell
 * unmounted the menu, so the pick never ran its page command.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const clipboard = (page: Page) => Effect.promise(() => page.evaluate(() => navigator.clipboard.readText()))

/**
 * The toast a copy ends with, bounded: the copy runs after the menu closed, and the first one loads its chunk
 * (`thread-tab-acts.ts`), which a dev server compiles on demand.
 */
const toldCopied = (page: Page, line: string) => Effect.promise(() => page.getByText(line).first().waitFor({ state: 'attached', timeout: 60_000 }))

const copyFromMenu = (page: Page, entry: 'copy:id' | 'copy:link') =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#thread-menu').click())
    const copy = page.locator('[data-tab-menu-item="copy"]')
    yield* Effect.promise(() => copy.waitFor())
    // The header chips this menu carries are in its first frame: one that came later pushed Copy down as it was pressed.
    const opened = yield* Effect.promise(() => copy.evaluate(node => node instanceof HTMLElement && node.offsetTop))
    yield* Effect.promise(() => copy.click())
    assert.strictEqual(
      yield* Effect.promise(() => copy.evaluate(node => node instanceof HTMLElement && node.offsetTop)),
      opened,
      'Copy stays where the menu opened it',
    )
    yield* Effect.promise(() => page.locator(`[data-tab-menu-item="${entry}"]`).click())
  })

describe("web: a thread tab's Copy › puts the thread on the clipboard", () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Copy thread ID and Copy thread link',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Hi.'] }]))
          const page = yield* open(desktop)
          // Chromium asks before a page writes the clipboard: localhost is a secure context, so granting it is the setup.
          yield* Effect.promise(() => page.context().grantPermissions(['clipboard-read', 'clipboard-write']))
          yield* foldContextColumn(page)
          yield* fill(page, '#message-draft', 'First')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')
          const threadId = yield* Effect.promise(() => page.evaluate(() => new URL(location.href).searchParams.get('thread') ?? ''))
          const origin = yield* Effect.promise(() => page.evaluate(() => location.origin))
          assert.notStrictEqual(threadId, '')
          yield* Effect.promise(() => page.evaluate(() => navigator.clipboard.writeText('before')))

          yield* copyFromMenu(page, 'copy:id')
          yield* toldCopied(page, 'Copied the thread ID.')
          assert.strictEqual(yield* clipboard(page), threadId, 'Copy thread ID puts the id on the clipboard')

          const link = `${origin}/?view=thread&thread=${threadId}`
          yield* copyFromMenu(page, 'copy:link')
          yield* toldCopied(page, 'Copied the thread link.')
          assert.strictEqual(yield* clipboard(page), link, 'Copy thread link puts the link on the clipboard')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-tab-menu]').count()), 0, 'the pick closes the menu')
          assert.deepStrictEqual(pageErrors, [])
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and two copies.
      120_000,
    )
  })
})
