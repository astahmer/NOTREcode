import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openThreads, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A row's actions page opened from inside the palette (`ask00072`, Raycast's action panel): with a result highlighted,
 * Mod+. opens it on that result's curated actions — the ones the row menus use — and the footer names the key. The arrows
 * move in it, typing filters it, and Escape goes back to the results with the same query and the same row, so a person
 * who peeks at the actions never loses their place. A command row's own actions show it holds exactly one. The phone's
 * own ways in are in `row-actions.system.test.ts` (a held list row) and the sheet's footer button.
 *
 * Pictures land under `apps/web/artifacts/palette-actions/` with `NOTRECODE_SCREENSHOTS=1`.
 */
const desktopLight: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const desktopDark: Viewport = { name: 'desktop-dark', width: 1280, height: 800, colorScheme: 'dark' }
const phoneLight: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }
const phoneDark: Viewport = { name: 'phone-dark', width: 390, height: 844, colorScheme: 'dark', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const wait = (page: Page, selector: string, state: 'visible' | 'attached' | 'detached' = 'visible') =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state, timeout: 10_000 })
      .catch((error: unknown) => Promise.reject(new Error(`${selector} never got ${state}: ${String(error)}`))),
  )

const press = (page: Page, key: string) => Effect.promise(() => page.keyboard.press(key))

/** Whether a selector shows up within `timeout`, without failing the test when it does not: a gesture that opens nothing. */
const appeared = (page: Page, selector: string, timeout: number) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .waitFor({ state: 'visible', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

const focused = (page: Page, id: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(expected => document.activeElement?.id === expected, id, { timeout: 10_000 })
      .catch(async () =>
        Promise.reject(
          new Error(`#${id} never took the focus (${await page.evaluate(() => document.activeElement?.id || document.activeElement?.tagName || 'none')})`),
        ),
      ),
  )

const optionKeys = (page: Page) =>
  Effect.promise(() => page.locator('#palette-list [role="option"]').evaluateAll(rows => rows.map(row => row.getAttribute('data-value') ?? '')))

const optionLabels = (page: Page) =>
  Effect.promise(() => page.locator('#palette-list [role="option"]').evaluateAll(rows => rows.map(row => (row.textContent ?? '').trim())))

const activeKey = (page: Page) => Effect.promise(() => page.locator('#palette-list [role="option"][data-active="true"]').first().getAttribute('data-value'))

const fieldValue = (page: Page) => Effect.promise(() => page.locator('#palette-input').inputValue())

const placeholderOf = (page: Page) => Effect.promise(() => page.locator('#palette-input').getAttribute('placeholder'))

const footerText = (page: Page) => Effect.promise(() => page.locator('#palette-footer').textContent())

/** Moves the highlight down until `key` holds it: the arrows are the only way (a press runs the row). */
const moveTo = (page: Page, key: string, limit = 14) =>
  Effect.gen(function* () {
    for (let step = 0; step < limit; step += 1) {
      if ((yield* activeKey(page)) === key) return
      yield* press(page, 'ArrowDown')
    }
    assert.strictEqual(yield* activeKey(page), key, `the highlight never reached ${key}`)
  })

const newThread = (page: Page, title: string, reply: string) =>
  Effect.gen(function* () {
    yield* ready(page)
    yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
    yield* Effect.promise(() => page.locator('#message-draft').fill(title))
    yield* press(page, 'Enter')
    yield* seeText(page, '#messages', reply)
  })

describe('a palette result’s actions', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'open with the key on the highlighted result, move, filter, and Escape back to the same query and row, in both schemes',
      () =>
        Effect.gen(function* () {
          const { paths, open, invoke, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }]))
          // The plain list, whose resting rows and phone sheet the holds below press.
          yield* invoke('config.set', { key: 'web.searchOpensIn', value: 'palette' })
          const page = yield* open(desktopLight)
          yield* newThread(page, 'Ship the login fix', 'First answer.')
          const threadId =
            (yield* Effect.promise(() =>
              page.locator('#threads [data-thread]').filter({ hasText: 'Ship the login fix' }).first().getAttribute('data-thread'),
            )) ?? ''
          assert.notStrictEqual(threadId, '')
          yield* newThread(page, 'Write the release notes', 'Second answer.')
          // The result's row, as a person finds it: the palette's own search, not a focused list row.
          yield* Effect.promise(() => page.locator('#sidebar-palette').click())
          yield* seeAttached(page, '#palette-input')
          yield* Effect.promise(() => page.locator('#palette-input').fill('login'))
          yield* wait(page, `[data-value="scope:threads.threads:${threadId}"]`)
          const openedFrom = yield* activeKey(page)
          assert.strictEqual(openedFrom, `scope:threads.threads:${threadId}`)
          // The footer names the key before it is pressed.
          assert.include(yield* footerText(page), 'Actions')

          yield* focused(page, 'palette-input')
          yield* press(page, 'ControlOrMeta+Period')
          yield* wait(page, '#palette-object')
          // The kind's curated actions, each read as its verb, the one that takes the thread away last.
          assert.deepStrictEqual(yield* optionLabels(page), ['Fork', 'Rename', 'Generate title', 'Export', 'Set project', 'Diff', 'Pin to the top', 'Archive'])
          assert.isTrue((yield* optionKeys(page)).every(key => key.startsWith('object:threads.') || key === 'row-action:palette.pin'))
          // Its footer says what its two keys do: Enter runs the action under the highlight, Escape goes back.
          const pageFooter = yield* footerText(page)
          assert.include(pageFooter, 'EnterRun')
          assert.include(pageFooter, 'EscBack')
          yield* paths.shoot(page, 'palette-actions/desktop-light-01-actions.png')

          // The arrows move in it.
          yield* focused(page, 'palette-input')
          yield* press(page, 'ArrowDown')
          assert.strictEqual(yield* activeKey(page), 'object:threads.rename')
          // Typing filters it to what the words name.
          yield* Effect.promise(() => page.locator('#palette-input').fill(''))
          yield* Effect.promise(() => page.keyboard.type('fork'))
          yield* wait(page, '[data-value="object:threads.fork"]')
          assert.deepStrictEqual(yield* optionLabels(page), ['Fork'])
          yield* paths.shoot(page, 'palette-actions/desktop-light-02-typed.png')

          // Escape goes back to the results with the same query and the same row.
          yield* press(page, 'Escape')
          yield* wait(page, '#palette-object', 'detached')
          yield* wait(page, `[data-value="scope:threads.threads:${threadId}"]`)
          assert.strictEqual(yield* fieldValue(page), 'login')
          assert.strictEqual(yield* activeKey(page), openedFrom)

          // A command row offers one action, and its page lists that one.
          yield* Effect.promise(() => page.locator('#palette-input').fill(''))
          yield* Effect.promise(() => page.keyboard.type('new thread'))
          yield* wait(page, '[data-value="action:thread.new"]')
          yield* moveTo(page, 'action:thread.new')
          yield* press(page, 'ControlOrMeta+Period')
          yield* wait(page, '#palette-row-actions-head')
          yield* wait(page, '[data-value="row-action:quickactions.add"]')
          assert.deepStrictEqual(yield* optionKeys(page), ['row-action:quickactions.add', 'row-action:palette.pin'])
          // The page holds one row's actions, so its field asks for them and not for the whole palette's list.
          assert.strictEqual(yield* placeholderOf(page), 'Search actions…')
          // A command's page ends as a thread's does, in the same words: Enter runs its one action, Escape goes back.
          assert.strictEqual(yield* footerText(page), pageFooter, 'a command row’s page keeps a thread page’s footer')
          yield* paths.shoot(page, 'palette-actions/desktop-light-03-one-action.png')
          yield* press(page, 'Escape')
          yield* wait(page, '#palette-row-actions-head', 'detached')
          yield* Effect.promise(() => page.close())

          // The same screen in the dark scheme: the page tokens, not a second palette.
          const dark = yield* open(desktopDark)
          yield* Effect.promise(() => dark.locator(`#threads [data-thread="${threadId}"]`).click())
          yield* Effect.promise(() => dark.locator('#sidebar-palette').click())
          yield* seeAttached(dark, '#palette-input')
          yield* Effect.promise(() => dark.locator('#palette-input').fill('login'))
          yield* wait(dark, `[data-value="scope:threads.threads:${threadId}"]`)
          yield* press(dark, 'ControlOrMeta+Period')
          yield* wait(dark, '#palette-object')
          assert.deepStrictEqual(yield* optionLabels(dark), ['Fork', 'Rename', 'Generate title', 'Export', 'Set project', 'Diff', 'Pin to the top', 'Archive'])
          yield* paths.shoot(dark, 'palette-actions/desktop-dark-01-actions.png')
          yield* Effect.promise(() => dark.close())

          // A phone has no Mod+.: a finger held on a row opens that row's actions, the hold a list row already gives, so
          // any result can be reached and not only the one the sheet starts on.
          const small = yield* open(phoneLight)
          yield* openThreads(small, phoneLight)
          yield* Effect.promise(() => small.locator('#phone-nav-search').click())
          yield* wait(small, '#palette-actions')
          const keys = yield* optionKeys(small)
          // The titles the two top results stand for, read off the thread list's own rows.
          const titleOfRow = (index: number) =>
            Effect.promise(async () => {
              const id = (keys[index] ?? '').split(':').pop() ?? ''
              return (await small.locator(`#threads [data-thread="${id}"] [data-part="row-title"]`).first().textContent())?.trim() ?? ''
            })
          const secondLabel = yield* titleOfRow(1)
          const firstLabel = yield* titleOfRow(0)
          assert.notStrictEqual(secondLabel, '')
          assert.notStrictEqual(secondLabel, firstLabel)
          const second = small.locator('#palette-list [role="option"]').nth(1)
          const hold = { clientX: 120, clientY: 320, pointerType: 'touch', bubbles: true, isPrimary: true }

          // A scroll that starts on the row opens nothing: the finger travels past the slop before the hold.
          yield* Effect.promise(() => second.dispatchEvent('pointerdown', hold))
          yield* Effect.promise(() => second.dispatchEvent('pointermove', { ...hold, clientX: 120, clientY: 260 }))
          assert.isFalse(yield* appeared(small, '#palette-object', 1_500), 'a scroll is not a hold')
          yield* Effect.promise(() => second.dispatchEvent('pointerup', hold))

          // The sheet's footer button still opens the first row's actions (the hold swallows the click that follows it,
          // a second, so the button's cell comes first).
          yield* Effect.promise(() => small.locator('#palette-actions').click())
          yield* wait(small, '#palette-object')
          assert.include(yield* Effect.promise(() => small.locator('#palette-object').innerText()), firstLabel)
          yield* paths.shoot(small, 'palette-actions/phone-light-01-footer-actions.png')
          yield* Effect.promise(() => small.locator('#palette-sheet-back').click())
          yield* wait(small, '#palette-object', 'detached')

          // A command row's page on the sheet ends as a thread's does: the same Cancel and Back, and Back returns to the
          // results with the query still there.
          yield* Effect.promise(() => small.locator('#palette-input').fill('new thread'))
          yield* wait(small, '[data-value="action:thread.new"]')
          yield* Effect.promise(() => small.locator('#palette-actions').click())
          yield* wait(small, '#palette-row-actions-head')
          yield* wait(small, '#palette-sheet-back')
          yield* Effect.promise(() => small.locator('#palette-sheet-back').click())
          yield* wait(small, '#palette-row-actions-head', 'detached')
          assert.strictEqual(yield* fieldValue(small), 'new thread')
          yield* Effect.promise(() => small.locator('#palette-input').fill(''))
          yield* wait(small, '#palette-list [role="option"]')

          // Resting on the second row does, and the lift does not also run it: the sheet still shows that row's actions.
          yield* Effect.promise(() => second.dispatchEvent('pointerdown', hold))
          yield* wait(small, '#palette-object')
          const shown = yield* Effect.promise(() => small.locator('#palette-object').innerText())
          assert.include(shown, secondLabel, 'the actions of the row under the finger')
          const objectKeys = yield* optionKeys(small)
          assert.isTrue(
            objectKeys.every(key => key.startsWith('object:') || key === 'row-action:palette.pin'),
            'its curated actions and its pin, not the list',
          )
          assert.include(objectKeys, 'row-action:palette.pin', 'a held row can be pinned, as from its Actions button')
          yield* paths.shoot(small, 'palette-actions/phone-light-02-held-row.png')
          // The lift lands on the sheet (the row it started on is gone), and ends the press without running anything.
          yield* Effect.promise(() => small.locator('#palette').dispatchEvent('pointerup', hold))
          assert.isTrue(yield* Effect.promise(() => small.locator('#palette').isVisible()), 'the hold did not also run the row')
          yield* Effect.promise(() => small.close())

          // The same hold in the dark scheme.
          const smallDark = yield* open(phoneDark)
          yield* openThreads(smallDark, phoneDark)
          yield* Effect.promise(() => smallDark.locator('#phone-nav-search').click())
          yield* wait(smallDark, '#palette-actions')
          const darkSecond = smallDark.locator('#palette-list [role="option"]').nth(1)
          yield* Effect.promise(() => darkSecond.dispatchEvent('pointerdown', hold))
          yield* wait(smallDark, '#palette-object')
          yield* paths.shoot(smallDark, 'palette-actions/phone-dark-01-held-row.png')
          yield* Effect.promise(() => smallDark.locator('#palette').dispatchEvent('pointerup', hold))
          yield* Effect.promise(() => smallDark.close())

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
