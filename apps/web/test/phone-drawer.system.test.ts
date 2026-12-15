import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { composerValue, openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A phone's menu drawer holds what a phone user looks for there: the threads and a new thread, not only the app's own
 * controls behind a tab in the top strip (QA 2026-11-28 item 5). Its rows also share one alignment: `Pair WebMCP` drew
 * its label centred while every sibling started at the same left edge, because it alone was drawn without an icon and
 * without the row's width class.
 *
 * Red-first: before the change the drawer held no `#drawer-new-thread` and no thread row at all, and `Pair WebMCP` had
 * no icon and measured narrower than the rows around it.
 *
 * On a short screen (iPhone Safari with its toolbar, 2026-12-15; 390×380 here) the drawer's rows ran past its bottom: nothing scrolled,
 * and the status bar fixed over the open drawer's foot covered the last row (`Theme: Light`). The rows are also grouped
 * under the design's section headings (doop "NOTREcode — Mobile", frame "Drawer menu"). Red-first: before the change the
 * drawer had no section heading, and the last rows sat under the status bar or below the viewport.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone = { width: 390, height: 844 }
const shortPhone = { width: 390, height: 380 }
const title = 'Drawer thread'

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const drawerOpen = (page: Page) => Effect.promise(() => page.locator('[data-sidebar="open"]').waitFor({ timeout: 5_000 }))

describe('the phone menu drawer', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'holds the threads and New thread beside the app controls, and every row is one row',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill(title)
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').first().waitFor({ timeout: 30_000 })
          })
          // The app controls a wide screen shows in the rail foot, which the phone drawer mirrors.
          yield* paths.shoot(page, 'phone-drawer-00-desktop.png')
          yield* Effect.promise(async () => {
            await page.setViewportSize(phone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
          })
          yield* paths.shoot(page, 'phone-drawer-01-thread.png')
          yield* Effect.promise(() => page.locator('#open-sidebar').first().click())
          yield* drawerOpen(page)
          yield* Effect.promise(() => page.locator('#drawer-new-thread').waitFor({ state: 'visible', timeout: 10_000 }))
          // The list the Threads panel shows, in the drawer: the thread the person just started leads it.
          const row = page.locator('[data-drawer-row]', { hasText: title }).first()
          yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 10_000 }))
          // One alignment: the app's controls and the drawer's own rows start and end on the same lines.
          const rows = yield* Effect.promise(async () => {
            const found = await page
              .locator('[data-sidebar="open"] [data-drawer-row], [data-sidebar="open"] #open-settings, [data-sidebar="open"] #theme-switch')
              .evaluateAll(nodes =>
                nodes.map(node => ({
                  x: Math.round(node.getBoundingClientRect().x),
                  width: Math.round(node.getBoundingClientRect().width),
                  row: node.getAttribute('data-drawer-row') ?? '',
                })),
              )
            return found
          })
          assert.isAtLeast(rows.length, 4, 'New thread, the thread, Pair WebMCP and the app controls are all rows')
          const widths = new Set(rows.map(each => each.width))
          const lefts = new Set(rows.map(each => each.x))
          assert.strictEqual(widths.size, 1, `every drawer row is as wide as its neighbours: ${JSON.stringify(rows)}`)
          assert.strictEqual(lefts.size, 1, `every drawer row starts at the same edge: ${JSON.stringify(rows)}`)
          yield* paths.shoot(page, 'phone-drawer-02-menu.png')
          // Picking the thread opens it and puts the drawer away.
          yield* Effect.promise(() => row.click())
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 }))
          yield* Effect.promise(() => page.locator('#thread-title', { hasText: title }).first().waitFor({ timeout: 10_000 }))
          // New thread is a row of its own, and it also closes the drawer over the page it opens.
          yield* Effect.promise(() => page.locator('#open-sidebar').first().click())
          yield* drawerOpen(page)
          yield* Effect.promise(() => page.locator('#drawer-new-thread').click())
          yield* Effect.promise(() => page.locator('[data-sidebar="closed"]').waitFor({ timeout: 5_000 }))
          const draft = yield* Effect.promise(() => composerValue(page.locator('#message-draft')))
          assert.strictEqual(draft, '', 'the new-thread page is empty')
          yield* paths.shoot(page, 'phone-drawer-03-new-thread.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and one turn.
      60_000,
    )
    it.effect(
      'scrolls its sections between a fixed head and foot on a short phone, and every row comes into view uncovered',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([{ text: ['Done.'] }]))
          const page = yield* open(desktop)
          yield* ready(page)
          yield* Effect.promise(async () => {
            await page.locator('#message-draft').fill(title)
            await page.locator('#message-draft').press('Enter')
            await page.getByText('Done.').first().waitFor({ timeout: 30_000 })
            await page.setViewportSize(shortPhone)
            await page.locator('[data-wb-root][data-phone]').waitFor()
            await page.locator('#open-sidebar').first().click()
          })
          yield* drawerOpen(page)
          yield* Effect.promise(() => page.locator('[data-sidebar="open"] [data-drawer-row]', { hasText: title }).first().waitFor({ timeout: 10_000 }))
          // Every row, scrolled to, is inside the viewport and is what a finger at its centre touches: nothing covers it.
          const rows = yield* Effect.promise(() =>
            page.locator('#sidebar [data-drawer-row], #sidebar #open-settings, #sidebar #theme-switch').evaluateAll(nodes =>
              nodes.map(node => {
                node.scrollIntoView({ block: 'nearest' })
                const box = node.getBoundingClientRect()
                const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
                return {
                  row: node.getAttribute('data-drawer-row') ?? node.id,
                  bottom: Math.round(box.bottom),
                  touched: hit !== null && node.contains(hit),
                }
              }),
            ),
          )
          const viewport = shortPhone.height
          const unreachable = rows.filter(each => !each.touched || each.bottom > viewport)
          assert.isAtLeast(rows.length, 5, `the drawer's rows: ${JSON.stringify(rows)}`)
          assert.deepStrictEqual(unreachable, [], `every drawer row scrolls into view and nothing covers it: ${JSON.stringify(rows)}`)
          // The body is what scrolls, and on this screen it has more than it shows.
          const body = yield* Effect.promise(() =>
            page.locator('#sidebar [data-drawer-body]').evaluate(
              node => ({
                overflowY: getComputedStyle(node).overflowY,
                scrollHeight: node.scrollHeight,
                clientHeight: node.clientHeight,
              }),
              undefined,
              { timeout: 5_000 },
            ),
          )
          assert.strictEqual(body.overflowY, 'auto', 'the drawer body scrolls')
          assert.isAbove(body.scrollHeight, body.clientHeight, `a 380 px tall screen has more rows than room: ${JSON.stringify(body)}`)
          // The design's sections: Threads with its count; Projects and Panels only when a plugin fills them.
          const sections = yield* Effect.promise(() =>
            page.locator('#sidebar [data-drawer-section]').evaluateAll(nodes => nodes.map(node => node.getAttribute('data-drawer-section'))),
          )
          assert.strictEqual(sections[0], 'threads', `the drawer's sections: ${JSON.stringify(sections)}`)
          const threadsHeading = yield* Effect.promise(() => page.locator('#sidebar [data-drawer-section="threads"]').innerText())
          assert.match(threadsHeading, /Threads\s*1/, 'the Threads heading counts the threads')
          // Settings, the drawer's foot, sits above the status bar the open drawer shows.
          const foot = yield* Effect.promise(() =>
            page.evaluate(() => ({
              settings: Math.round(document.querySelector('#sidebar #open-settings')?.getBoundingClientRect().bottom ?? Number.NaN),
              bar: Math.round(document.querySelector('#page-statusbar')?.getBoundingClientRect().top ?? Number.POSITIVE_INFINITY),
            })),
          )
          assert.isAtMost(foot.settings, foot.bar, `Settings ends above the status bar: ${JSON.stringify(foot)}`)
          yield* Effect.promise(() => page.locator('#sidebar [data-drawer-body]').evaluate(node => node.scrollTo({ top: 0 })))
          yield* paths.shoot(page, 'phone-drawer-04-short-phone.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }).pipe(Effect.scoped),
      // One dev process, one Chromium page and one turn.
      60_000,
    )
  })
})
