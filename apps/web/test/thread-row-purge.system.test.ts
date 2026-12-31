import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, notreCli, openRowMenu, openThreads, platform, seeText, seeVisible, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Purging from the Archived view on the real app (VISION §16.33's web half): an archived row's own menu offers Delete,
 * the confirmation names that row, says what goes with it and that there is no Undo, and `threads.delete` runs once for
 * that one id. Cancel leaves the list exactly as it was, a confirm removes exactly the chosen row, and a row restored
 * from another client between the two answers comes back skipped instead of taking a live thread with it.
 * A row other threads were forked from is asked about with both ways: keep the forks, which go on showing every message, or
 * delete them with it. Evidence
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

/** An archived thread's tab closes a moment after its row left, and the caret moves to a tab that stays: a menu opened before that shuts. */
const tabClosed = (page: Page, title: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      text =>
        document.activeElement?.matches('[data-wb-tab]') === true &&
        [...document.querySelectorAll('[data-wb-tab]')].every(tab => tab.textContent?.includes(text) !== true),
      title,
      { timeout: 5_000 },
    ),
  )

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
      'offers Delete on an archived row only, confirms it in place, and never takes a thread restored from elsewhere',
      () =>
        Effect.gen(function* () {
          const { paths, home, open, pageErrors } = yield* openLiveSession(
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
          yield* tabClosed(setup, 'Archived thread')
          yield* runItem(setup, 'Skipped thread', 'Archive')
          yield* gone(setup, 'Skipped thread')
          yield* tabClosed(setup, 'Skipped thread')

          // The same menu at 1280 px, where the list is docked beside the conversation.
          yield* filterTo(setup, 'archived')
          yield* seeText(setup, '#threads [data-thread]', 'Archived thread')
          yield* openMenuOf(setup, 'Archived thread')
          yield* Effect.promise(() => menuItem(setup, 'Delete…').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(setup, 'g2-thread-purge-desktop-01-menu.png')
          yield* Effect.promise(() => setup.keyboard.press('Escape'))
          yield* filterTo(setup, 'all')

          const page = yield* open(phone)
          yield* openThreads(page, phone)
          yield* ready(page)
          yield* seeVisible(page, '#thread-filters')

          // Only an archived row offers Delete: a live row's menu has no such item to press.
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')
          yield* openMenuOf(page, 'Kept thread')
          assert.strictEqual(yield* Effect.promise(() => menuItem(page, 'Delete…').count()), 0, 'a live thread offers no Delete')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* filterTo(page, 'archived')
          yield* seeText(page, '#threads [data-thread]', 'Archived thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'both archived rows are drawn')
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Delete…').waitFor({ state: 'visible', timeout: 5_000 }))
          yield* paths.shoot(page, 'g2-thread-purge-phone-01-menu.png')

          // The confirmation names the row it deletes, says what goes with it, and says there is no Undo. Its caret
          // starts on Cancel, never on the control that deletes.
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          const confirmText = yield* Effect.promise(() => page.locator('#page-dialog').innerText())
          assert.match(confirmText, /Archived thread/u, 'the confirmation names the row')
          assert.match(confirmText, /messages/u, 'it says what is deleted with the thread')
          assert.match(confirmText, /cannot be undone/u, 'it says there is no Undo')
          assert.strictEqual(yield* focusOnCancel(page), 'page-dialog-cancel', 'the caret starts on Cancel, not on the destructive control')
          yield* paths.shoot(page, 'g2-thread-purge-phone-02-confirm.png')

          // Cancel leaves both rows, and hands focus back to the row that asked.
          yield* Effect.promise(() => page.locator('#page-dialog-cancel').click())
          yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'Cancel leaves both archived rows')
          const archivedId = yield* Effect.promise(() => rowOf(page, 'Archived thread').getAttribute('data-thread'))
          yield* focusOn(page, archivedId ?? '')

          // Escape is a Cancel too: the question closes and nothing is purged.
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* Effect.promise(() => page.locator('#page-dialog').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 2, 'Escape leaves both archived rows')

          // Confirm runs `threads.delete` for that id alone: exactly that row goes, and nothing offers an Undo for it.
          yield* openMenuOf(page, 'Archived thread')
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          assert.strictEqual(yield* focusOnCancel(page), 'page-dialog-cancel', 'asked again in the same page, the caret starts on Cancel again')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* gone(page, 'Archived thread')
          yield* seeText(page, '#threads [data-thread]', 'Skipped thread')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 1, 'only the chosen row was purged')
          yield* seeText(page, '#toast', 'Deleted “Archived thread”')
          assert.strictEqual(yield* count(page, '#toast-undo'), 0, 'no Undo for a purge')
          yield* paths.shoot(page, 'g2-thread-purge-phone-03-purged.png')

          // The archived row was restored from another client between the two answers: confirming skips it, so a live
          // thread is never deleted, and the list says what happened instead of pretending it went.
          yield* openMenuOf(page, 'Skipped thread')
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          const skipped = yield* Effect.promise(() => rowOf(page, 'Skipped thread').getAttribute('data-thread'))
          yield* notreCli(home, ['ops', 'run', 'threads.unarchive', JSON.stringify({ thread: skipped })])
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* seeText(page, '#toast', 'Skipped thread')
          const skipText = yield* Effect.promise(() => page.locator('#toast').innerText())
          assert.match(skipText, /nothing was deleted/u, 'a skipped row is never reported as purged')
          yield* filterTo(page, 'all')
          yield* seeText(page, '#threads [data-thread]', 'Skipped thread')
          yield* seeText(page, '#threads [data-thread]', 'Kept thread')
          yield* paths.shoot(page, 'g2-thread-purge-phone-04-skipped.png')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )

    it.effect(
      'names the forks of the row, and keeps them or takes them along, as the person chooses',
      () =>
        Effect.gen(function* () {
          const { paths, home, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['The first answer.'] }]))
          const invoke = (operation: string, input: Readonly<Record<string, string>>) => notreCli(home, ['ops', 'run', operation, JSON.stringify(input)])
          const idOf = (page: Page, title: string) =>
            Effect.gen(function* () {
              const row = page.locator('#threads [data-thread]').filter({ has: page.getByText(title, { exact: true }) })
              const id = yield* Effect.promise(() => row.first().getAttribute('data-thread'))
              assert.isNotNull(id, `the row "${title}" names its thread`)

              return id
            })
          const page = yield* open(desktop)
          yield* ready(page)
          yield* thread(page, 'Plan the move', 'The first answer.')
          const source = yield* idOf(page, 'Plan the move')
          yield* invoke('threads.fork', { threadId: source })
          yield* seeText(page, '#threads [data-thread]', 'Plan the move (fork)')
          const fork = yield* idOf(page, 'Plan the move (fork)')
          yield* invoke('threads.rename', { thread: fork, title: 'Ask about the boxes' })
          yield* seeText(page, '#threads [data-thread]', 'Ask about the boxes')
          yield* invoke('threads.fork', { threadId: fork, linkKind: 'side-chat', title: 'Ask about the boxes (fork)' })
          // The source leaves from behind the fork's tab: archived in front, its tab takes the caret along and shuts an open menu.
          yield* Effect.promise(() => page.locator(`#threads [data-thread="${fork}"] button`).first().click())
          yield* seeText(page, '[data-wb-center] [data-wb-tab][aria-selected="true"]', 'Ask about the boxes')
          yield* invoke('threads.archive', { thread: source })
          yield* gone(page, 'Plan the move')
          yield* Effect.promise(() => page.locator('[data-wb-tab]').filter({ hasText: 'Plan the move' }).waitFor({ state: 'detached', timeout: 5_000 }))
          yield* filterTo(page, 'archived')
          yield* seeText(page, '#threads [data-thread]', 'Plan the move')

          yield* openMenuOf(page, 'Plan the move')
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          const asked = yield* Effect.promise(() => page.locator('#page-dialog').innerText())
          assert.match(asked, /2 threads were forked from it: “Ask about the boxes”, “Ask about the boxes \(fork\)” \(side chat\)/u)
          assert.strictEqual(yield* focusOnCancel(page), 'page-dialog-cancel', 'the caret starts on Cancel')
          yield* paths.shoot(page, 'g2-thread-purge-desktop-05-forks.png')
          yield* Effect.promise(() => page.locator('#page-dialog-confirm').click())
          yield* gone(page, 'Plan the move')
          yield* filterTo(page, 'all')
          yield* seeText(page, '#threads [data-thread]', 'Ask about the boxes')
          assert.strictEqual(yield* count(page, '#threads [data-thread]'), 1, 'a side chat has no row of its own')
          yield* Effect.promise(() => page.locator(`#threads [data-thread="${fork}"] button`).first().click())
          yield* seeText(page, '#messages', 'The first answer.')

          // Its own fork goes with it this time, on the phone.
          yield* invoke('threads.archive', { thread: fork })
          const small = yield* open(phone)
          yield* openThreads(small, phone)
          yield* ready(small)
          yield* seeVisible(small, '#thread-filters')
          yield* filterTo(small, 'archived')
          yield* seeText(small, '#threads [data-thread]', 'Ask about the boxes')
          yield* openMenuOf(small, 'Ask about the boxes')
          yield* Effect.promise(() => menuItem(small, 'Delete…').click())
          yield* seeVisible(small, '#page-dialog')
          yield* seeText(small, '#page-dialog-with-forks', 'Delete with 1 fork')
          yield* paths.shoot(small, 'g2-thread-purge-phone-05-forks.png')
          yield* Effect.promise(() => small.locator('#page-dialog-with-forks').click())
          yield* seeText(small, '#toast', 'and 1 fork for good')
          yield* filterTo(small, 'all')
          yield* Effect.promise(() => rowOf(small, 'Ask about the boxes').waitFor({ state: 'detached', timeout: 5_000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )

    it.effect(
      'says what the forks would lose while the agent loop is off',
      () =>
        Effect.gen(function* () {
          const { paths, invoke, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['The first answer.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* thread(page, 'Plan the move', 'The first answer.')
          const source = yield* Effect.promise(() => rowOf(page, 'Plan the move').getAttribute('data-thread'))
          yield* invoke('threads.fork', { threadId: source })
          yield* seeText(page, '#threads [data-thread]', 'Plan the move (fork)')
          yield* invoke('threads.archive', { thread: source })
          yield* invoke('plugins.disable', { id: 'agent-loop', withDependents: true })
          yield* filterTo(page, 'archived')
          yield* seeText(page, '#threads [data-thread]', 'Plan the move')

          yield* openMenuOf(page, 'Plan the move')
          yield* Effect.promise(() => menuItem(page, 'Delete…').click())
          yield* seeVisible(page, '#page-dialog')
          const asked = yield* Effect.promise(() => page.locator('#page-dialog').innerText())
          assert.match(asked, /Not copied to the forks that stay: the texts of files the messages mention/u)
          // The text itself: `innerText` depends on the styles, which the page drawn without a browser does not have.
          const body = yield* Effect.promise(() => page.locator('#page-dialog p').textContent())
          assert.include(body ?? '', '\n\nNot copied', 'the warning is a paragraph of its own')
          assert.match(asked, /run “notre plugins enable agent-loop” before you delete/u, 'it says how to keep them')
          yield* paths.shoot(page, 'g2-thread-purge-desktop-06-warning.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
