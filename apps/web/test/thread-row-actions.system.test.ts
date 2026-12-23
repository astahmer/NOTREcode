import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { listOption, openRowMenu, openSession, openThreads, platform, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * The thread list's row actions (plans/plugin-ui.md K, QA #6, #13, #14, #25): rename from the row (F2 or
 * the `⋯` menu, prefilled), Fork, Archive with a toast and Undo that closes the archived tab, a tab title that follows
 * a rename, and the open thread in the URL so a reload or a shared link reopens it. Project groups and the search box
 * that writes `q` are chunk N.
 */
const turns = [{ text: ['First answer.'] }, { text: ['Second answer.'] }, { text: ['Third answer.'] }]

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const rowOf = (page: Page, text: string) => page.locator('#threads [data-thread]').filter({ hasText: text }).first()

const send = (page: Page, text: string) =>
  Effect.promise(async () => {
    await page.locator('#message-draft').fill(text)
    await page.locator('#message-draft').press('Enter')
  })

/** A row's ⋯, pressed as a mouse does: over the row first, which shows its actions over its logo and age. */
const pressActions = (page: Page, text: string) =>
  Effect.promise(async () => {
    await rowOf(page, text).hover()
    await rowOf(page, text).locator('[data-row-actions]').click()
  })
const menuItem = (page: Page, name: string) => page.getByRole('menuitem', { name, exact: true })
const tabTitles = (page: Page) => Effect.promise(() => page.locator('[data-wb-tab]').allInnerTexts())

/** Waits until no tab carries `text`: a tab closes on the list's report, a moment after the row's own update. */
const closedTab = (page: Page, text: string) =>
  Effect.promise(() =>
    page.waitForFunction(needle => !Array.from(document.querySelectorAll('[data-wb-tab]')).some(tab => (tab.textContent ?? '').includes(needle)), text, {
      timeout: 5_000,
    }),
  )

describe('thread row actions and the archive toast', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'renames from the row, forks, archives with Undo, and keeps the tab title and the URL in step',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(turns))
          const desktop = viewports[0]
          const phone = viewports[1]
          if (desktop === undefined || phone === undefined) return
          const page = yield* open(desktop)
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

          // One thread, so the list has a row to act on.
          yield* send(page, 'Sidebar one')
          yield* seeText(page, '#messages', 'First answer.')
          yield* seeAttached(page, '#threads [data-thread]')

          // F2 on the focused row: the row's own input opens, prefilled, and Enter renames. QA #6: no typed UUID.
          const rowHeight = () =>
            Effect.promise(() =>
              page
                .locator('#threads [data-thread]')
                .first()
                .evaluate(row => row.getBoundingClientRect().height),
            )
          const before = yield* rowHeight()
          yield* Effect.promise(() => rowOf(page, 'Sidebar one').locator('button[id^="select-"]').focus())
          yield* Effect.promise(() => rowOf(page, 'Sidebar one').locator('button[id^="select-"]').press('F2'))
          const rename = page.locator('#threads input[aria-label^="Rename "]')
          yield* Effect.promise(() => rename.waitFor({ timeout: 0 }))
          assert.strictEqual(yield* Effect.promise(() => rename.inputValue()), 'Sidebar one', 'the input starts from the current title')
          yield* paths.shoot(page, 'thread-actions-desktop-00-renaming.png')
          // Finder's and VS Code's rename: the row keeps its height and its glyph, and the whole title is selected.
          assert.strictEqual(yield* rowHeight(), before, 'the row does not grow while it is renamed')
          assert.isTrue(
            yield* Effect.promise(() =>
              rename.evaluate(field => field instanceof HTMLInputElement && field.selectionStart === 0 && field.selectionEnd === field.value.length),
            ),
            'the title starts selected, so typing replaces it',
          )
          yield* Effect.promise(() => rename.fill('Renamed from the row'))
          yield* Effect.promise(() => rename.press('Enter'))
          yield* seeText(page, '#threads', 'Renamed from the row')
          yield* seeText(page, '[data-wb-tab]', 'Renamed from the row')
          // QA #14: the open tab follows the rename too (it kept the old title).
          assert.include((yield* tabTitles(page)).join('\n'), 'Renamed from the row')
          yield* paths.shoot(page, 'thread-actions-desktop-01-renamed.png')

          // QA #25: the open thread and its panel reach the URL on the layout's first save.
          yield* Effect.promise(() =>
            page.waitForFunction(() => new URLSearchParams(globalThis.location.search).get('thread') !== null, undefined, { timeout: 0 }),
          )
          const sharedUrl = page.url()
          const threadId = new URL(sharedUrl).searchParams.get('thread') ?? ''
          assert.isNotEmpty(threadId, `the URL names the open thread: ${sharedUrl}`)
          assert.isNotEmpty(new URL(sharedUrl).searchParams.get('panel') ?? '', 'and the panel it is open in')

          // A reload reopens the same thread, from the URL over the restored layout.
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
          yield* seeText(page, '[data-wb-tab]', 'Renamed from the row')

          // The row menu: Rename is prefilled again, Fork makes a thread, Open to the side is offered.
          yield* pressActions(page, 'Renamed from the row')
          yield* Effect.promise(() => menuItem(page, 'Rename').click())
          const menuRename = page.locator('#threads input[aria-label^="Rename "]')
          yield* Effect.promise(() => menuRename.waitFor({ timeout: 0 }))
          assert.strictEqual(yield* Effect.promise(() => menuRename.inputValue()), 'Renamed from the row', 'the menu renames from the current title')
          yield* Effect.promise(() => menuRename.press('Escape'))
          yield* pressActions(page, 'Renamed from the row')
          yield* Effect.promise(() => menuItem(page, 'Show in thread panel').waitFor({ timeout: 0 }))
          yield* Effect.promise(() =>
            menuItem(page, 'More')
              .click()
              .then(() => menuItem(page, 'Fork').click()),
          )
          yield* seeText(page, '#threads', '(fork)')
          yield* seeText(page, '[data-wb-tab]', '(fork)')
          yield* paths.shoot(page, 'thread-actions-desktop-02-forked.png')

          // Archive: a toast with Undo, and the archived thread's tab closes (QA #13).
          yield* pressActions(page, '(fork)')
          yield* Effect.promise(() =>
            menuItem(page, 'More')
              .click()
              .then(() => menuItem(page, 'Archive').click()),
          )
          yield* seeText(page, '#toast', 'Archived')
          yield* seeAttached(page, '#toast-undo')
          // The tab closes on the list's own report (`ArchivedThread`), one update after the toast: wait for it
          // rather than read the tabs in the same tick.
          yield* closedTab(page, '(fork)')
          assert.notInclude(yield* Effect.promise(() => page.locator('#threads').innerText()), '(fork)', 'nor a row')
          yield* paths.shoot(page, 'thread-actions-desktop-03-toast.png')

          // Undo: threads.unarchive brings the row back and clears the toast.
          yield* Effect.promise(() => page.locator('#toast-undo').click())
          yield* seeText(page, '#threads', '(fork)')
          yield* Effect.promise(() => page.locator('#toast').filter({ hasText: 'Archived' }).waitFor({ state: 'detached' }))

          // A shared link opens the same thread in a fresh browser context: no saved layout, so the URL alone does it.
          const shared = yield* Effect.promise(async () => {
            const browser = page.context().browser()
            if (browser === null) throw new Error('the test browser is gone')
            return browser.newPage({ viewport: { width: desktop.width, height: desktop.height }, reducedMotion: 'reduce' })
          })
          yield* Effect.promise(() => shared.goto(sharedUrl))
          yield* Effect.promise(() => shared.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
          yield* seeText(shared, '[data-wb-tab]', 'Renamed from the row')
          assert.strictEqual(new URL(shared.url()).searchParams.get('thread'), threadId, 'the shared page keeps the thread in its URL')

          // Phone: no `⋯` on the row; a finger held on it opens the same menu, and the toast shows there too.
          const mobile = yield* open(phone)
          yield* openThreads(mobile, phone)
          yield* Effect.promise(() => mobile.locator('#threads [data-thread]').first().waitFor({ state: 'attached', timeout: 0 }))
          const phoneRow = mobile.locator('#threads [data-thread]').filter({ hasText: 'Renamed from the row' }).first()
          assert.isFalse(yield* Effect.promise(() => phoneRow.locator('[data-row-actions] > span').isVisible()), 'no ⋯ drawn on a phone row')
          yield* openRowMenu(mobile, phoneRow)
          yield* Effect.promise(() => mobile.getByRole('menuitem', { name: 'Rename', exact: true }).click())
          yield* Effect.promise(() => mobile.locator('#threads input[aria-label^="Rename "]').waitFor({ timeout: 0 }))
          yield* paths.shoot(mobile, 'thread-actions-phone-00-renaming.png')
          yield* Effect.promise(() => mobile.locator('#threads input[aria-label^="Rename "]').press('Escape'))
          yield* openRowMenu(mobile, phoneRow)
          yield* Effect.promise(() => mobile.getByRole('menuitem', { name: 'More', exact: true }).click())
          yield* Effect.promise(() => mobile.getByRole('menuitem', { name: 'Archive', exact: true }).waitFor({ timeout: 0 }))
          yield* paths.shoot(mobile, 'thread-actions-phone-01-menu.png')
          yield* Effect.promise(() => mobile.getByRole('menuitem', { name: 'Archive', exact: true }).click())
          yield* seeText(mobile, '#toast', 'Archived')
          yield* paths.shoot(mobile, 'thread-actions-phone-02-toast.png')
          yield* Effect.promise(() => mobile.locator('#toast-undo').click())
          yield* seeText(mobile, '#threads', 'Renamed from the row')

          yield* Effect.promise(() => shared.close())
          yield* Effect.promise(() => mobile.close())
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and Chromium, two pages, scripted turns and a reload.
      120_000,
    )
  })
})

describe('thread list project groups and search', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'groups threads under a collapsible project header and keeps the search in the URL',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify(turns))
          const desktop = viewports[0]
          if (desktop === undefined) return
          const page = yield* open(desktop)
          // The project headers are the list's other grouping (DSH's state sections are the default).
          yield* listOption(page, 'group:project')
          yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
          yield* send(page, 'Grouped alpha')
          yield* seeText(page, '#messages', 'First answer.')

          // QA C: a web thread carries `project: null`, so one "No project" group heads it; the plan reports that
          // rather than fixing the create path here.
          yield* seeText(page, '#project-none', 'No project')
          const rows = page.locator('#project-rows-none [data-thread]')
          const before = yield* Effect.promise(() => rows.count())
          assert.isAtLeast(before, 1)

          // Folding the header hides its rows and flips aria-expanded, without touching any other group.
          const header = page.locator('#project-none')
          yield* Effect.promise(() => header.click())
          yield* Effect.promise(() => rows.first().waitFor({ state: 'detached', timeout: 0 }))
          assert.strictEqual(yield* Effect.promise(() => header.getAttribute('aria-expanded')), 'false')
          assert.strictEqual(yield* Effect.promise(() => rows.count()), 0, 'a folded group draws no row')
          yield* paths.shoot(page, 'thread-groups-desktop-01-folded.png')
          yield* Effect.promise(() => header.click())
          yield* seeAttached(page, '#project-rows-none [data-thread]')

          // The search box calls threads.search and writes `p.threads.q`, so a reload keeps the filter.
          yield* Effect.promise(() => page.locator('#thread-search').fill('Grouped'))
          yield* Effect.promise(() => page.locator('#thread-search').waitFor({ timeout: 0 }))
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector<HTMLInputElement>('#thread-search')?.value === 'Grouped', undefined, {
              timeout: 0,
            }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(() => new URLSearchParams(globalThis.location.search).get('p.threads.q') === 'Grouped', undefined, { timeout: 0 }),
          )
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 0 }))
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector<HTMLInputElement>('#thread-search')?.value === 'Grouped', undefined, {
              timeout: 0,
            }),
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('#thread-search').inputValue()), 'Grouped', 'the search survives a reload')
          yield* Effect.promise(() => page.locator('#thread-search').fill(''))
          yield* Effect.promise(() =>
            page.waitForFunction(() => new URLSearchParams(globalThis.location.search).get('p.threads.q') === null, undefined, { timeout: 0 }),
          )
          yield* paths.shoot(page, 'thread-groups-desktop-02-list.png')
          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      liveTimeout,
    )
  })
})
