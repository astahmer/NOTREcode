import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { composerValue, desktop, phone, platform } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * A phone finds its way with a bottom bar, as Slack's, Linear's and GitHub's phone apps do
 * (research/mobile-nav-2026-12-15.md): Threads, Inbox, New, Search and More, with the places plugins declare between
 * them (PRs). The desktop's strip of open panels and its status bar are not drawn on a phone: More opens a sheet with the open
 * panels, every view, the app's controls and the status items.
 *
 * Red-first: before the change a phone drew no `#phone-nav`, a strip of tabs (`[data-wb-switcher]`) across its top and
 * the status bar along its bottom, and most views were only reachable from the strip's unlabelled `+`. This test also
 * holds what the switcher's tests held: every open panel closes, and every view has a way back. That the desktop's strip
 * and status bar are not drawn, the bar's 44 px slots, that it steps aside for the keyboard and the corner button's held
 * fan are `menu-boxes`'.
 */
const title = 'Phone nav thread'

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
const visible = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().isVisible())

describe('the phone bottom bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reaches threads, a new thread, search and every view, with no desktop chrome',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill(title)
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
            await page.locator('#phone-nav').waitFor({ state: 'visible', timeout: 10_000 })
          })
          // The places in their declared order.
          const slots = yield* Effect.promise(() => page.locator('#phone-nav [data-phone-nav-item]').allInnerTexts())
          assert.deepStrictEqual(
            slots.map(label => label.trim()).filter(label => label !== 'Inbox'),
            ['Threads', 'Projects', 'PRs', 'Search'],
          )
          yield* paths.shoot(page, 'phone-nav-00-thread.png')

          // Threads: the list, marked as the current place; a row opens its thread.
          yield* Effect.promise(() => page.locator('#phone-nav-threads').click())
          const row = page.locator('#thread-list li', { hasText: title }).first()
          yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator('#phone-nav-threads').getAttribute('aria-current')), 'page')
          yield* paths.shoot(page, 'phone-nav-01-threads.png')
          yield* Effect.promise(async () => {
            await row.getByText(title).first().click()
            await page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 10_000 })
          })

          // Search: the views and the app's controls on one screen (a lone open panel is not listed); a view picked opens and the screen goes.
          yield* Effect.promise(async () => {
            await page.locator('#phone-nav-search').click()
            await page.locator('#search-screen').waitFor({ timeout: 5_000 })
            await page.locator('#search-screen [data-wb-tile]:visible').first().waitFor({ state: 'visible', timeout: 10_000 })
            await page.locator('#search-screen #open-settings').waitFor({ state: 'attached', timeout: 10_000 })
            await page.locator('#search-screen [data-statusbar]').waitFor({ state: 'attached', timeout: 10_000 })
          })
          assert.strictEqual(yield* Effect.promise(() => page.locator('#phone-nav-search').getAttribute('aria-current')), 'page')
          yield* paths.shoot(page, 'phone-nav-02-search.png')
          // Usage is no place of the bar: it is a tile of the screen.
          const view = page.locator('#search-screen [data-wb-tile]:visible', { hasText: 'Usage' }).first()
          const viewTitle = (yield* Effect.promise(() => view.textContent()))?.trim() ?? ''
          assert.strictEqual(viewTitle, 'Usage')
          yield* Effect.promise(async () => {
            await view.click()
            await page.locator('body:not(:has(#search-screen))').waitFor({ timeout: 5_000 })
          })
          const shown = yield* Effect.promise(() => page.locator('[data-wb-body]').first().getAttribute('aria-label'))
          assert.strictEqual(shown, viewTitle, 'the view picked on the screen is the one shown')
          // The thread and Settings as a page (as a wide screen's Ctrl-click leaves them): the screen's open pages list both, and each
          // closes from there, as the strip's × closed it.
          yield* Effect.promise(async () => {
            await page.locator('#phone-nav-search').click()
            await page.locator('#search-screen').waitFor({ timeout: 5_000 })
            await page.locator('#search-screen #open-settings').click({ modifiers: ['ControlOrMeta'] })
            await page.locator('body:not(:has(#search-screen))').waitFor({ timeout: 5_000 })
            await page.locator('#phone-nav-search').click()
            await page.locator('#search-screen [data-wb-open-fold] > summary').click()
            const item = page.locator('#search-screen [data-wb-tab-list-item]', { hasText: title })
            await item.waitFor({ state: 'visible', timeout: 10_000 })
            const panel = await item.getAttribute('data-wb-tab-list-item')
            await page.locator(`#search-screen [data-wb-switch-close="${panel}"]`).click()
            await page.locator(`#search-screen [data-wb-tab-list-item="${panel}"]`).waitFor({ state: 'detached', timeout: 5_000 })
            await page.locator('#phone-nav-search').first().click()
            await page.locator('body:not(:has(#search-screen))').waitFor({ timeout: 5_000 })
          })

          // New: a round button over the lists and views, never over Settings (still shown here), whose fields and buttons it
          // would cover.
          assert.isFalse(yield* visible(page, '#phone-nav-new'), 'New stays off Settings')
          yield* Effect.promise(async () => {
            await page.locator('#open-sidebar').click()
            await page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 })
            await page.locator('#sidebar [data-wb-rail-row]:visible', { hasText: 'Usage' }).click()
            await page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 })
            await page.locator('#phone-nav-new').waitFor({ state: 'visible', timeout: 5_000 })
          })
          assert.isTrue(yield* visible(page, '#phone-nav-new'), 'New floats over the bar on a view')
          assert.isFalse(yield* visible(page, '#phone-nav-new[data-phone-nav-item]'), 'New is no slot of the bar')
          // An empty new-thread page.
          yield* Effect.promise(() => page.locator('#phone-nav-new').click())
          const draft = yield* Effect.promise(() => composerValue(page.locator('#message-draft')))
          assert.strictEqual(draft, '', 'the new-thread page is empty')
          // New puts the caret in the message box once the page is drawn; the bar stays while no keyboard is up. Put the
          // caret down first, as a tap elsewhere does (`menu-boxes` holds that the keyboard hides it).
          yield* Effect.promise(async () => {
            await page.waitForFunction(() => document.querySelector('#message-draft')?.contains(document.activeElement) === true, undefined, {
              timeout: 10_000,
            })
            await page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined))
          })
          // Search: one field for threads, views and commands, over every view as a tile.
          yield* Effect.promise(async () => {
            await page.locator('#phone-nav-search').click()
            await page.locator('#search-screen [data-wb-tile]').first().waitFor({ state: 'visible', timeout: 5_000 })
          })
          yield* paths.shoot(page, 'phone-nav-03-search.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      liveTimeout,
    )

    it.effect(
      'unset web.searchOpensIn: a 390 px phone opens #search-screen with tiles, a 1280 px page opens #palette with list rows and no tile',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors } = yield* openLiveSession(JSON.stringify([{ text: ['Done.'] }]))
          const wide = yield* open(desktop)
          yield* ready(wide)
          yield* Effect.promise(async () => {
            await wide.keyboard.press(globalThis.process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
            await wide.locator('#palette[role="dialog"]').waitFor({ state: 'visible', timeout: 10_000 })
            await wide.locator('#palette-list [role="option"]').first().waitFor({ state: 'visible', timeout: 10_000 })
            assert.isAtLeast(await wide.locator('#palette-list [role="option"]').count(), 1, 'a wide page lists rows')
            assert.strictEqual(await wide.locator('#palette [data-wb-tile]').count(), 0, 'a wide page draws no tile')
            assert.strictEqual(await wide.locator('#search-screen').count(), 0, 'no Search screen at desktop width')
          })
          const small = yield* open(phone)
          yield* Effect.promise(async () => {
            await small.locator('#phone-nav').waitFor({ state: 'visible', timeout: 10_000 })
            await small.locator('#phone-nav-search').click()
            await small.locator('#search-screen, #palette').first().waitFor({ state: 'visible', timeout: 10_000 })
            assert.isTrue(await small.locator('#search-screen').isVisible(), 'a phone opens the Search screen with the setting unset')
            await small.locator('#search-screen [data-wb-tile]').first().waitFor({ state: 'visible', timeout: 10_000 })
          })
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
