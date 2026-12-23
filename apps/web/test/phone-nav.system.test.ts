import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport, composerValue } from '@notrecode/web-testing'

/**
 * A phone finds its way with a bottom bar, as Slack's, Linear's and GitHub's phone apps do
 * (research/mobile-nav-2026-12-15.md): Threads, Inbox, New, Search and More, five fixed slots whatever the plugins
 * add. The desktop's strip of open panels and its status bar are not drawn on a phone: More opens a sheet with the open
 * panels, every view, the app's controls and the status items.
 *
 * Red-first: before the change a phone drew no `#phone-nav`, a strip of tabs (`[data-wb-switcher]`) across its top and
 * the status bar along its bottom, and most views were only reachable from the strip's unlabelled `+`. This test also
 * holds what the switcher's tests held: every open panel closes, and every view has a way back.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone = { width: 390, height: 844 }
const title = 'Phone nav thread'

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
const visible = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().isVisible())

describe('the phone bottom bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reaches threads, a new thread, search and every view, with no desktop chrome',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          assert.isFalse(yield* visible(page, '#phone-nav'), 'a wide screen draws no bottom bar')
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill(title)
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').filter({ visible: true }).first().waitFor({ timeout: 30_000 })
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
            await page.locator('#phone-nav').waitFor({ state: 'visible', timeout: 10_000 })
          })
          // Fixed slots in one order, each a 44 px target at least; no tab strip, no status bar under the bar.
          const items = yield* Effect.promise(() =>
            page
              .locator('#phone-nav [data-phone-nav-item]')
              .evaluateAll(nodes => nodes.map(node => ({ label: node.textContent?.trim() ?? '', height: Math.round(node.getBoundingClientRect().height) }))),
          )
          assert.deepStrictEqual(
            items.map(item => item.label).filter(label => label !== 'Inbox'),
            ['Threads', 'Search', 'More'],
          )
          for (const item of items) assert.isAtLeast(item.height, 44, `${item.label} is a 44 px target`)
          assert.isFalse(yield* visible(page, '[data-wb-switcher]'), 'no strip of open panels on a phone')
          assert.isFalse(yield* visible(page, '#page-statusbar'), 'no status bar along the bottom of a phone')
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

          // More: the views and the app's controls on one sheet (a lone open panel is not listed); a view picked opens and the sheet goes.
          yield* Effect.promise(async () => {
            await page.locator('#open-sidebar').click()
            await page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 })
            await page.locator('#sidebar [data-wb-rail-row]:visible').first().waitFor({ state: 'visible', timeout: 10_000 })
            await page.locator('#sidebar #open-settings').waitFor({ state: 'attached', timeout: 10_000 })
            await page.locator('#sidebar [data-statusbar]').waitFor({ state: 'attached', timeout: 10_000 })
          })
          assert.strictEqual(yield* Effect.promise(() => page.locator('#open-sidebar').getAttribute('aria-expanded')), 'true')
          yield* paths.shoot(page, 'phone-nav-02-more.png')
          const view = page.locator('#sidebar [data-wb-rail-row]:visible').first()
          const viewTitle = (yield* Effect.promise(() => view.textContent()))?.trim() ?? ''
          yield* Effect.promise(async () => {
            await view.click()
            await page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 })
          })
          const shown = yield* Effect.promise(() => page.locator('[data-wb-body]').first().getAttribute('aria-label'))
          assert.strictEqual(shown, viewTitle, 'the view picked on the sheet is the one shown')
          // The thread and Settings as a page (as a wide screen's Ctrl-click leaves them): the sheet lists both, and each
          // closes from there, as the strip's × closed it.
          yield* Effect.promise(async () => {
            await page.locator('#open-sidebar').click()
            await page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 })
            await page.locator('#sidebar #open-settings').click({ modifiers: ['ControlOrMeta'] })
            await page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 })
            await page.locator('#open-sidebar').click()
            const item = page.locator('#sidebar [data-wb-tab-list-item]', { hasText: title })
            await item.waitFor({ state: 'visible', timeout: 10_000 })
            const panel = await item.getAttribute('data-wb-tab-list-item')
            await page.locator(`#sidebar [data-wb-switch-close="${panel}"]`).click()
            await page.locator(`#sidebar [data-wb-tab-list-item="${panel}"]`).waitFor({ state: 'detached', timeout: 5_000 })
            await page.locator('#sidebar [aria-label="Close"]').first().click()
            await page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 })
          })

          // New: a round button over the bar wherever no thread is shown, as on Settings.
          assert.isTrue(yield* visible(page, '#phone-nav-new'), 'New floats over the bar on a view')
          assert.isFalse(yield* visible(page, '#phone-nav-new[data-phone-nav-item]'), 'New is no slot of the bar')
          // An empty new-thread page; while its composer has the caret, the bar steps aside for the keyboard.
          yield* Effect.promise(() => page.locator('#phone-nav-new').click())
          const draft = yield* Effect.promise(() => composerValue(page.locator('#message-draft')))
          assert.strictEqual(draft, '', 'the new-thread page is empty')
          yield* Effect.promise(() => page.locator('#message-draft').focus())
          yield* Effect.promise(() => page.locator('#phone-nav').waitFor({ state: 'hidden', timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('#message-draft').blur())
          yield* Effect.promise(() => page.locator('#phone-nav').waitFor({ state: 'visible', timeout: 5_000 }))

          // Quick actions: hold the corner button to fan out the bound actions, pick Search, and a tap repeats it.
          yield* Effect.promise(async () => {
            await page.locator('#phone-nav-threads').click()
            await page.locator('#thread-list li', { hasText: title }).first().waitFor({ state: 'visible', timeout: 10_000 })
            const button = await page.locator('#phone-nav-new').boundingBox()
            if (button === null) throw new Error('the corner button has no box')
            await page.mouse.move(button.x + button.width / 2, button.y + button.height / 2)
            await page.mouse.down()
            await page.locator('#phone-quick-menu').waitFor({ state: 'visible', timeout: 5_000 })
          })
          yield* paths.shoot(page, 'phone-quick-00-open.png')
          yield* Effect.promise(async () => {
            const bubble = await page.locator('#phone-quick-search').boundingBox()
            if (bubble === null) throw new Error('the Search bubble has no box')
            await page.mouse.move(bubble.x + bubble.width / 2, bubble.y + bubble.height / 2)
            await page.mouse.up()
            await page.locator('#palette-list').waitFor({ state: 'visible', timeout: 5_000 })
            await page.keyboard.press('Escape')
            await page.locator('#palette-list').waitFor({ state: 'hidden', timeout: 5_000 })
            await page.locator('#phone-nav-new').click()
            await page.locator('#palette-list').waitFor({ state: 'visible', timeout: 5_000 })
          })
          assert.strictEqual(yield* Effect.promise(() => page.locator('#phone-nav-new').getAttribute('data-quick-last')), 'search')
          yield* Effect.promise(async () => {
            await page.keyboard.press('Escape')
            await page.locator('#palette-list').waitFor({ state: 'hidden', timeout: 5_000 })
          })

          // Search: the palette, which searches threads, views and commands in one field.
          yield* Effect.promise(async () => {
            await page.locator('#phone-nav-search').click()
            await page.locator('#palette-list').waitFor({ state: 'visible', timeout: 5_000 })
          })
          yield* paths.shoot(page, 'phone-nav-03-search.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and one turn.
      90_000,
    )
  })
})
