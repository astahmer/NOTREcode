import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, openRowMenu, openThreads, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { inBrowser, liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The thread list's Archived view on the real app: the filter the sidebar has always offered used to draw nothing,
 * because `threads.list` hides archived threads unless it is asked for them. It now asks, a row there offers Restore,
 * the menu that reaches it works from the keyboard, a reload comes back to the view the URL names, and the phone runs
 * the same Restore. Evidence lands as `artifacts/thread-list-archived-desktop-*.png`,
 * `artifacts/thread-list-archived-phone.png` and `artifacts/thread-list-archived-phone-restored.png` with
 * `NOTRECODE_SCREENSHOTS=1`.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const rowOf = (page: Page, text: string) => page.locator('#threads [data-thread]').filter({ hasText: text }).first()

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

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

/** A row's ⋯, pressed as a mouse does: over the row first, which shows its actions over its logo and age. */
const pressActions = (row: Locator) =>
  Effect.promise(async () => {
    await row.hover()
    await row.locator('[data-row-actions]').click()
  })

const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })

/**
 * What the browser itself says has the caret: the thread id the focused row control belongs to, which is how a focus
 * that moved is proven (`data-row-actions` carries the id).
 */
const focusedRow = (page: Page) => Effect.promise(() => page.evaluate(() => document.activeElement?.getAttribute('data-row-actions') ?? ''))

describe('the thread list archived view', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'archives a row, draws it in the Archived view with Restore, restores it from the keyboard and hands focus back',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['First answer.'] }, { text: ['Second answer.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* thread(page, 'Kept thread', 'First answer.')
          yield* thread(page, 'Archived thread', 'Second answer.')
          yield* paths.shoot(page, 'thread-list-archived-desktop-01-rows.png')

          // Archive the second row from its own menu, as a person does: the row leaves, one toast offers Undo.
          const archivedRow = rowOf(page, 'Archived thread')
          yield* pressActions(archivedRow)
          yield* Effect.promise(() =>
            menuItem(page, 'More')
              .click()
              .then(() => menuItem(page, 'Archive').click()),
          )
          yield* seeText(page, '#toast', 'Archived “Archived thread”')
          yield* Effect.promise(() => archivedRow.waitFor({ state: 'detached', timeout: 0 }))
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')

          // The foot counts it, and one press on it opens the Archived view: that page asks `threads.list` for archived threads.
          yield* seeText(page, '#thread-archived', 'Archived · 1')
          yield* Effect.promise(() => page.locator('#thread-archived').click())
          yield* Effect.promise(() => page.locator('#thread-filters[data-filter="archived"]').waitFor({ timeout: 5_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator('#thread-archived').getAttribute('aria-pressed')), 'true', 'the foot says the view is on')
          yield* seeText(page, '#threads [data-thread]', 'Archived thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 1, 'only archived rows are drawn')
          assert.strictEqual(yield* count(page, '#thread-select'), 0, 'no selection mode over archived rows')
          // An archived row offers Restore, the one action it can take, and no Archive it would refuse.
          const actions = rowOf(page, 'Archived thread').locator('[data-row-actions]')
          yield* pressActions(rowOf(page, 'Archived thread'))
          yield* Effect.promise(() => menuItem(page, 'Restore').waitFor({ state: 'visible', timeout: 5_000 }))
          // Plugins add their own entries (`MenuItem` on `thread.row`, code-viewer's Open changes in viewer): only the list's are named.
          const offered = yield* Effect.promise(() =>
            page.locator('#thread-row-menu [role="menuitem"]:visible').evaluateAll(items => items.map(item => item.getAttribute('data-row-menu-item'))),
          )
          for (const own of ['restore', 'purge', 'rename', 'side', 'copy-link', 'more'])
            assert.include(offered, own, 'Restore, Purge…, Rename, Show in thread panel, Copy thread link and More')
          for (const refused of ['archive', 'pin', 'unpin', 'done', 'undone', 'snooze'])
            assert.notInclude(offered, refused, 'an archived row has no marks and no Archive')
          // The menu floats against the row's `⋯`: placed once its anchor is measured, a frame after it opened. The picture waits for that.
          if (inBrowser)
            yield* Effect.promise(() =>
              page.waitForFunction(() => document.getElementById('thread-row-menu')?.parentElement?.style.getPropertyValue('--anchor-width') === '28px', null, {
                timeout: 5_000,
              }),
            )
          yield* paths.shoot(page, 'thread-list-archived-desktop-02-menu.png')

          // The filter is in the URL, so a reload comes back to the Archived view rather than to All: the control reads
          // `archived` again and the page asks `threads.list` for the archived threads without being asked twice.
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          assert.strictEqual(
            yield* Effect.promise(() => page.locator('#thread-filters').getAttribute('data-filter')),
            'archived',
            'the reloaded page keeps the filter the URL names',
          )
          yield* seeText(page, '#threads [data-thread]', 'Archived thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 1, 'the reloaded view draws the archived row, not All')
          yield* paths.shoot(page, 'thread-list-archived-desktop-02b-reloaded.png')
          yield* pressActions(rowOf(page, 'Archived thread'))
          yield* Effect.promise(() => menuItem(page, 'Restore').waitFor({ state: 'visible', timeout: 5_000 }))

          // The menu answers the keyboard: Escape closes it and hands focus back to the control that opened it.
          yield* Effect.promise(() => actions.focus())
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => menuItem(page, 'Restore').waitFor({ state: 'hidden', timeout: 5_000 }))
          assert.strictEqual(
            yield* focusedRow(page),
            yield* Effect.promise(() => archivedRow.getAttribute('data-thread')),
            'focus returns to the row that opened the menu',
          )

          // Restore from the keyboard: Enter opens the menu, Enter on Restore runs it once.
          yield* Effect.promise(() => actions.focus())
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          yield* Effect.promise(() => menuItem(page, 'Restore').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* Effect.promise(() => menuItem(page, 'Restore').focus())
          yield* Effect.promise(() => page.keyboard.press('Enter'))
          // The row leaves the Archived view because it is no longer archived, and is back under All.
          // The restore, the page read it starts and the facts and counts it refreshes: a loaded landing machine took over 5 s.
          yield* Effect.promise(() => rowOf(page, 'Archived thread').waitFor({ state: 'detached', timeout: 15_000 }))
          yield* filterTo(page, 'all')
          yield* seeText(page, '#threads [data-thread]', 'Archived thread')
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')
          yield* paths.shoot(page, 'thread-list-archived-desktop-03-restored.png')

          // One row archived again, so the phone sees the view with a row in it rather than an empty list.
          yield* pressActions(rowOf(page, 'Kept thread'))
          yield* Effect.promise(() =>
            menuItem(page, 'More')
              .click()
              .then(() => menuItem(page, 'Archive').click()),
          )
          yield* Effect.promise(() => rowOf(page, 'Kept thread').waitFor({ state: 'detached', timeout: 0 }))

          // The same view at 390 px: the filter is the way in, and Restore is on the row's own menu.
          const mobile = yield* open(phone)
          yield* openThreads(mobile, phone)
          yield* seeVisible(mobile, '#thread-filters')
          yield* filterTo(mobile, 'archived')
          yield* seeText(mobile, '#threads [data-thread]', 'Kept thread')
          yield* openRowMenu(mobile, rowOf(mobile, 'Kept thread'))
          yield* Effect.promise(() => menuItem(mobile, 'Restore').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(mobile, 'thread-list-archived-phone.png')

          // Restore is not only drawn at 390 px: one tap on it runs the same `threads.unarchive`, the row leaves the
          // Archived view, and it is back under All with the rest.
          yield* Effect.promise(() => menuItem(mobile, 'Restore').click())
          yield* Effect.promise(() => rowOf(mobile, 'Kept thread').waitFor({ state: 'detached', timeout: 5_000 }))
          yield* filterTo(mobile, 'all')
          yield* seeText(mobile, '#threads [data-thread]', 'Kept thread')
          yield* seeText(mobile, '#threads [data-thread]', 'Archived thread')
          yield* paths.shoot(mobile, 'thread-list-archived-phone-restored.png')

          yield* Effect.promise(() => mobile.close())
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
