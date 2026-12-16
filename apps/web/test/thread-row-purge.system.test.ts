import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, openSession, openThreads, platform, seeText, seeVisible, type Viewport, openRowMenu } from '@notrecode/web-testing'

/**
 * Purging from the Archived view on the real app (VISION §16.33's web half): an archived row's own menu offers Purge,
 * the confirmation names that row, says what goes with it and that there is no Undo, and `threads.purge` runs once for
 * that one id. Cancel leaves the list exactly as it was, a confirm removes exactly the chosen row, and a row restored
 * from another client between the two answers comes back skipped instead of taking a live thread with it. Evidence
 * lands as `artifacts/g2-thread-purge-desktop-*.png` and `artifacts/g2-thread-purge-phone-*.png` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const rowOf = (page: Page, text: string) => page.locator('#threads [data-thread]').filter({ hasText: text }).first()

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

/** One thread from the sidebar's own New thread button, named by its title in the list. */
const thread = (page: Page, title: string, answer: string) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
    yield* Effect.promise(() => page.locator('#message-draft').fill(title))
    yield* Effect.promise(() => page.locator('#message-draft').press('Enter'))
    yield* seeText(page, '#messages', answer)
    yield* seeText(page, '#threads [data-thread]', title)
  })

/** The list's own filter control, the one a person uses: a `change` on the select. */
const filterTo = (page: Page, value: 'all' | 'unread' | 'archived') => listOption(page, `filter:${value}`)

/** Waits until a row leaves the list it was drawn in. */
const gone = (page: Page, title: string) => Effect.promise(() => rowOf(page, title).waitFor({ state: 'detached', timeout: 5_000 }))

/** Opens one row's `⋯` menu at whatever the current filter draws. */
const openMenuOf = (page: Page, title: string) => openRowMenu(page, rowOf(page, title))

const runItem = (page: Page, title: string, name: string) =>
  Effect.gen(function* () {
    yield* openMenuOf(page, title)
    // DSH's menu keeps Archive under More ›.
    if (name === 'Archive') yield* Effect.promise(() => menuItem(page, 'More').click())
    yield* Effect.promise(() => menuItem(page, name).click())
  })

/**
 * Waits until one row's own control holds the caret: `data-row-actions` carries the thread id, and a focus command
 * lands on the frame after the view that asked for it, so the test waits for the fact instead of a moment.
 */
const focusOn = (page: Page, threadId: string) =>
  Effect.promise(() => page.waitForFunction(id => document.activeElement?.getAttribute('data-row-actions') === id, threadId, { timeout: 5_000 }))

/** Waits, the same way, until the purge question's Cancel holds the caret; the message names what failed. */
const focusOnCancel = (page: Page) =>
  Effect.promise(() =>
    page
      .waitForFunction(() => document.activeElement?.id === 'page-dialog-cancel', undefined, { timeout: 5_000 })
      .then(() => 'page-dialog-cancel')
      .catch(() => page.evaluate(() => document.activeElement?.getAttribute('id') ?? '')),
  )

describe('purge from an archived row', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'offers Purge on an archived row only, confirms it in place, and never takes a thread restored from elsewhere',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(
            JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }, { text: ['Third answer.'] }]),
          )
          // The rows are made where the list is docked beside the conversation; the phone then does the purging,
          // because a 390 px list is the narrowest place this menu has to fit.
          const setup = yield* open(desktop)
          yield* ready(setup)
          yield* thread(setup, 'Kept thread', 'First answer.')
          yield* thread(setup, 'Archived thread', 'Second answer.')
          yield* thread(setup, 'Skipped thread', 'Third answer.')
          yield* runItem(setup, 'Archived thread', 'Archive')
          yield* gone(setup, 'Archived thread')
          yield* runItem(setup, 'Skipped thread', 'Archive')
          yield* gone(setup, 'Skipped thread')

          // The same menu at 1280 px, where the list is docked beside the conversation.
          yield* filterTo(setup, 'archived')
          yield* seeText(setup, '#threads [data-thread]', 'Archived thread')
          yield* openMenuOf(setup, 'Archived thread')
          yield* Effect.promise(() => menuItem(setup, 'Purge…').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(setup, 'g2-thread-purge-desktop-01-menu.png')
          yield* Effect.promise(() => setup.keyboard.press('Escape'))
          yield* filterTo(setup, 'all')

          const page = yield* open(phone)
          yield* openThreads(page, phone)
          yield* ready(page)
          yield* seeVisible(page, '#thread-filters')

          // Only an archived row offers Purge: a live row's menu has no such item to press.
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')
          yield* openMenuOf(page, 'Kept thread')
          assert.strictEqual(yield* Effect.promise(() => menuItem(page, 'Purge…').count()), 0, 'a live thread offers no Purge')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* filterTo(page, 'archived')
          yield* seeText(page, '#threads [data-thread]', 'Archived thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'both archived rows are drawn')
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Purge…').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(page, 'g2-thread-purge-phone-01-menu.png')

          // The confirmation names the row it deletes, says what goes with it, and says there is no Undo. Its caret
          // starts on Cancel, never on the control that deletes.
          yield* Effect.promise(() => menuItem(page, 'Purge…').click())
          yield* seeVisible(page, '#page-dialog')
          const confirmText = yield* Effect.promise(() => page.locator('#page-dialog').innerText())
          assert.match(confirmText, /Archived thread/u, 'the confirmation names the row')
          assert.match(confirmText, /messages/u, 'it says what is deleted with the thread')
          assert.match(confirmText, /cannot be undone/u, 'it says there is no Undo')
          assert.strictEqual(yield* focusOnCancel(page), 'page-dialog-cancel', 'the caret starts on Cancel, not on the destructive control')
          // A phone's question is a bottom sheet inside the 390 px screen, its answers 44 px touch targets.
          const sheet = yield* Effect.promise(() =>
            page.evaluate(() => ({
              right: document.querySelector('#page-dialog')?.parentElement?.getBoundingClientRect().right ?? 0,
              heights: [...document.querySelectorAll('#page-dialog button')].map(button => button.getBoundingClientRect().height),
            })),
          )
          assert.isAtMost(Math.round(sheet.right), 390, 'the sheet fits the phone')
          for (const height of sheet.heights) assert.isAtLeast(Math.round(height), 44, 'each answer is a 44 px target')
          yield* paths.shoot(page, 'g2-thread-purge-phone-02-confirm.png')

          // Cancel leaves both rows, and hands focus back to the row that asked.
          yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
          yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'Cancel leaves both archived rows')
          const archivedId = yield* Effect.promise(() => rowOf(page, 'Archived thread').getAttribute('data-thread'))
          yield* focusOn(page, archivedId ?? '')

          // Escape is a Cancel too: the question closes and nothing is purged.
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Purge…').click())
          yield* seeVisible(page, '#page-dialog')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'Escape leaves both archived rows')

          // Confirm runs `threads.purge` for that id alone: exactly that row goes, and nothing offers an Undo for it.
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Purge…').click())
          yield* seeVisible(page, '#page-dialog')
          assert.strictEqual(yield* focusOnCancel(page), 'page-dialog-cancel', 'asked again in the same page, the caret starts on Cancel again')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* gone(page, 'Archived thread')
          yield* seeText(page, '#threads [data-thread]', 'Skipped thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 1, 'only the chosen row was purged')
          yield* seeText(page, '#toast', 'Purged “Archived thread”')
          assert.strictEqual(yield* count(page, '#toast-undo'), 0, 'no Undo for a purge')
          assert.strictEqual(yield* count(page, '#batch-undo'), 0, 'and no batch Undo either')
          yield* paths.shoot(page, 'g2-thread-purge-phone-03-purged.png')

          // The archived row was restored from another client between the two answers: confirming skips it, so a live
          // thread is never deleted, and the list says what happened instead of pretending it went.
          yield* openMenuOf(page, 'Skipped thread')
          yield* Effect.promise(() => menuItem(page, 'Purge…').click())
          yield* seeVisible(page, '#page-dialog')
          yield* filterTo(setup, 'archived')
          yield* seeText(setup, '#threads [data-thread]', 'Skipped thread')
          yield* runItem(setup, 'Skipped thread', 'Restore')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* seeText(page, '#toast', 'Skipped thread')
          const skipText = yield* Effect.promise(() => page.locator('#toast').innerText())
          assert.match(skipText, /nothing was deleted/u, 'a skipped row is never reported as purged')
          yield* filterTo(page, 'all')
          yield* seeText(page, '#threads [data-thread]', 'Skipped thread')
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')
          yield* paths.shoot(page, 'g2-thread-purge-phone-04-skipped.png')

          yield* Effect.promise(() => page.close())
          yield* Effect.promise(() => setup.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process, Chromium, three scripted turns and two clients at two viewports.
      240_000,
    )
  })
})
