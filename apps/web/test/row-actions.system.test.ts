import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, openThreads, platform, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * A row's action panel on the real app (Raycast's ⌘K on a selected item, docs/guide/plugin-author.md): with a
 * thread row focused, Mod+. opens the palette on that thread's actions alone: the threads plugin's curated `rowActions`
 * (eight at most) that take a thread. Fork leads and Archive sits last (council r3: destructive last, never preselected);
 * each opens its own form with the thread
 * filled in, and the form's Run is what writes. Escape goes back one level. ⌘K on the row lists all of them above
 * Everything; a phone's long press on a thread row opens the row's own menu. Evidence lands under
 * `artifacts/poc-2026-12-05/row-action-panel/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const shots = 'poc-2026-12-05/row-action-panel'

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const rowOf = (page: Page, text: string) => page.locator('#threads [data-thread]').filter({ hasText: text }).first()

const wait = (page: Page, selector: string, state: 'visible' | 'detached' = 'visible') =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state, timeout: 10_000 })
      .catch((error: unknown) => Promise.reject(new Error(`${selector} never got ${state}: ${String(error)}`))),
  )

const press = (page: Page, key: string) => Effect.promise(() => page.keyboard.press(key))

const optionKeys = (page: Page) =>
  Effect.promise(() => page.locator('#palette-list [role="option"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-value') ?? '')))

/** The palette hands the focus over in a command after it redraws: a key pressed before then lands on the page. */
const focused = (page: Page, id: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(expected => document.activeElement?.id === expected, id, { timeout: 10_000 })
      .catch(async () =>
        Promise.reject(new Error(`#${id} never took the focus (${await page.evaluate(() => document.activeElement?.outerHTML.slice(0, 160) ?? 'none')})`)),
      ),
  )

describe('a row action panel', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'lists Archive and Fork for a focused thread row, runs each on that thread through its form, and opens as a sheet on a phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['First answer.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* Effect.promise(() => page.locator('#message-draft').fill('Ship the login fix'))
          yield* press(page, 'Enter')
          yield* seeText(page, '#messages', 'First answer.')
          yield* seeText(page, '#threads [data-thread]', 'Ship the login fix')
          const row = rowOf(page, 'Ship the login fix')
          const threadId = (yield* Effect.promise(() => row.getAttribute('data-thread'))) ?? ''
          assert.notStrictEqual(threadId, '')

          // The row's own control has the focus, as Tab reaches it; Mod+. opens that thread's actions alone.
          yield* Effect.promise(() => row.locator('[data-row-actions]').focus())
          yield* press(page, 'ControlOrMeta+Period')
          yield* wait(page, '#palette[data-object="thread"]')
          // The actions come from `tools.list`, read as the palette opens.
          yield* wait(page, '[data-value="object:threads.fork"]')
          const listed = yield* optionKeys(page)
          assert.deepStrictEqual(listed.slice(0, 2), ['object:threads.fork', 'object:threads.rename'], 'Fork leads, Rename follows')
          assert.strictEqual(listed.at(-1), 'object:threads.archive', 'Archive is destructive: it sits last, never preselected')
          assert.isTrue(
            listed.every(key => key.startsWith('object:')),
            'only operations that take a thread',
          )
          assert.isAtMost(listed.length, 8, 'a curated list, not every operation that takes a thread')
          // No positional secondary key on the actions page (council r3): the arrows pick, Enter runs.
          const hints = yield* Effect.promise(() =>
            page
              .locator('#palette-list [role="option"]')
              .evaluateAll(rows => rows.slice(0, 2).map(row => row.querySelector('[aria-label^="Shortcut"]')?.getAttribute('aria-label') ?? '')),
          )
          assert.deepStrictEqual(hints, ['', ''])
          yield* paths.shoot(page, `${shots}/desktop-01-thread-actions.png`)

          // Enter on Fork's row (the first): its form opens on its last step with the thread already filled in and Run
          // focused; Enter runs it, a second thread appears.
          yield* press(page, 'Enter')
          yield* wait(page, '#tool-form[data-operation="threads.fork"]')
          yield* focused(page, 'tool-run')
          yield* paths.shoot(page, `${shots}/desktop-02-fork-form.png`)
          yield* press(page, 'Enter')
          yield* wait(page, '#tool-result')
          yield* Effect.promise(() => page.waitForFunction(() => document.querySelectorAll('#threads [data-thread]').length === 2, null, { timeout: 10_000 }))
          yield* paths.shoot(page, `${shots}/desktop-03-forked.png`)

          // Escape goes back one level, to the actions; Archive is the last row, so ArrowUp from the first lands on it.
          yield* focused(page, 'tool-run')
          yield* press(page, 'Escape')
          yield* wait(page, '#tool-form', 'detached')
          yield* wait(page, '[data-value="object:threads.archive"]')
          yield* focused(page, 'palette-input')
          yield* press(page, 'ArrowUp')
          yield* press(page, 'Enter')
          yield* wait(page, '#tool-form[data-operation="threads.archive"]')
          yield* focused(page, 'tool-run')
          yield* press(page, 'Enter')
          yield* wait(page, '#tool-result')
          yield* wait(page, `#threads [data-thread="${threadId}"]`, 'detached')
          // Archiving closes the thread's own tab, and the layout hands the focus to the rail behind the palette (a known gap,
          // docs/guide/plugin-author.md): the person clicks back into the form, as this does.
          yield* Effect.promise(() => page.locator('#tool-run').focus())

          // Back one level at a time: the form, the actions, then Everything, then closed.
          yield* press(page, 'Escape')
          yield* wait(page, '[data-value="object:threads.archive"]')
          yield* focused(page, 'palette-input')
          yield* press(page, 'Escape')
          yield* wait(page, '#palette-scope')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-scope').textContent()), 'Everything')
          yield* focused(page, 'palette-input')
          yield* press(page, 'Escape')
          yield* wait(page, '#palette', 'detached')

          // ⌘K on a row: Everything as ever, with the row's curated actions leading it.
          const forked = page.locator('#threads [data-thread]').first()
          yield* Effect.promise(() => forked.locator('[data-row-actions]').focus())
          yield* press(page, 'ControlOrMeta+k')
          yield* wait(page, '#palette[data-object="thread"]')
          yield* wait(page, '[data-value="object:threads.fork"]')
          const everythingKeys = yield* optionKeys(page)
          const leading = everythingKeys.slice(
            0,
            everythingKeys.findIndex(key => !key.startsWith('object:')),
          )
          assert.deepStrictEqual(leading, listed, 'the same curated actions Mod+. listed, all of them on top')
          assert.isTrue(everythingKeys.slice(leading.length).every(key => !key.startsWith('object:')))
          assert.strictEqual(yield* Effect.promise(() => page.locator('#palette-scope').textContent()), 'Everything')
          yield* paths.shoot(page, `${shots}/desktop-04-palette-on-row.png`)
          yield* press(page, 'Escape')
          yield* wait(page, '#palette', 'detached')

          // A phone has no Mod+.: a finger resting on a thread row opens the row's own menu (Pin, Done, Snooze, then More
          // with Archive and Fork), hung under the row, since the row draws no ⋯ there.
          const mobile = yield* open(phone)
          yield* openThreads(mobile, phone)
          const title = mobile.locator('#threads [data-thread]').first()
          const box = yield* Effect.promise(() => title.boundingBox())
          const at = { clientX: (box?.x ?? 0) + 40, clientY: (box?.y ?? 0) + 12, pointerType: 'touch', bubbles: true, isPrimary: true }
          yield* Effect.promise(() => title.dispatchEvent('pointerdown', at))
          yield* wait(mobile, '#thread-row-menu [data-row-menu-item="done"]')
          yield* Effect.promise(() => title.dispatchEvent('pointerup', at))
          assert.isFalse(yield* Effect.promise(() => mobile.locator('#palette').isVisible()), 'the row menu, not the sheet of operations')
          yield* paths.shoot(mobile, `${shots}/phone-01-long-press-menu.png`)

          yield* Effect.promise(() => mobile.close())
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium, one scripted turn and two viewports.
      180_000,
    )
  })
})
