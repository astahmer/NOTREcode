import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, seeAttached, seeGone, type Viewport, waitStep } from '@notrecode/web-plugin/testing'

/**
 * A side area stacks two groups (owner round 7, item 1): a main tab dragged with real mouse events onto the lower half
 * of the left sidebar takes that half, the Threads list keeps the upper one, the splitter between them moves and is
 * saved with the layout, and closing the lower panel gives the sidebar back to the list.
 */
const desktop: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }

const ready = (page: Page) => Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const bounds = await page.locator(selector).first().boundingBox()
    if (bounds === null) throw new Error(`${selector} is not drawn`)
    return bounds
  })

const panes = (page: Page) => Effect.promise(() => page.locator('[data-wb-dock="left"]').count())
const splitAt = (page: Page) => Effect.promise(async () => Number(await page.locator('[data-wb-dock-stack-splitter="left"]').getAttribute('aria-valuenow')))

const top = '[data-wb-dock="left"][data-wb-dock-pane="top"]'
const bottom = '[data-wb-dock="left"][data-wb-dock-pane="bottom"]'

describe('stacked sidebar groups', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "a main tab dropped on the sidebar's lower half takes it, the splitter moves and is saved, and closing it restores the list",
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const page = yield* open(desktop)
          yield* ready(page)
          yield* seeAttached(page, `${top} #thread-search`)
          assert.strictEqual(yield* panes(page), 1, 'the sidebar starts as one group')

          // A second New thread tab, so the main area keeps one when the shown tab leaves for the sidebar.
          yield* Effect.promise(async () => {
            await page.locator('[data-wb-center] [data-wb-menu]').first().click()
            await page.locator('[data-wb-open-kind="thread"]').first().click()
          })
          yield* waitStep({ page, step: 'see two main tabs', locator: page.locator('[data-wb-center] [data-wb-tab]').nth(1) })

          // Drag the shown main tab with real mouse events onto the lower third of the Threads sidebar.
          const tab = yield* box(page, '[data-wb-center] [data-wb-tab][aria-selected="true"]')
          const sidebar = yield* box(page, top)
          yield* Effect.promise(async () => {
            await page.mouse.move(tab.x + tab.width / 2, tab.y + tab.height / 2)
            await page.mouse.down()
            await page.mouse.move(tab.x + tab.width / 2 + 12, tab.y + tab.height / 2, { steps: 3 })
            await page.mouse.move(sidebar.x + sidebar.width / 2, sidebar.y + sidebar.height * 0.85, { steps: 16 })
          })
          yield* seeAttached(page, `${top} [data-wb-overlay="bottom"]`)
          yield* paths.shoot(page, 'dock-stack/desktop-light-01-tab-over-sidebar-bottom.png')
          yield* Effect.promise(() => page.mouse.up())

          yield* seeAttached(page, `${bottom} [data-wb-body]`)
          assert.strictEqual(yield* panes(page), 2, 'the sidebar holds two groups')
          yield* seeAttached(page, `${top} #thread-search`)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${bottom} #thread-search`).count()), 0, 'the Threads list stays above')
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]').count()), 1, 'the tab left the main area')
          yield* seeAttached(page, '[data-wb-rail="left"] [data-wb-rail-divider]')
          const upper = yield* box(page, top)
          const lower = yield* box(page, bottom)
          assert.isAbove(lower.y, upper.y, 'the dropped tab is below the list')
          assert.approximately(upper.height, lower.height, 4, 'the two groups share the height')
          assert.strictEqual(yield* splitAt(page), 50)
          yield* paths.shoot(page, 'dock-stack/desktop-light-02-dropped-bottom-half.png')

          // The splitter between them, dragged up: the list gets smaller and the split is saved with the layout.
          const splitter = yield* box(page, '[data-wb-dock-stack-splitter="left"]')
          yield* Effect.promise(async () => {
            await page.mouse.move(splitter.x + splitter.width / 2, splitter.y + splitter.height / 2)
            await page.mouse.down()
            await page.mouse.move(splitter.x + splitter.width / 2, splitter.y - 120, { steps: 8 })
            await page.mouse.up()
          })
          const moved = yield* splitAt(page)
          assert.isBelow(moved, 40, 'the top group got smaller')
          assert.isBelow((yield* box(page, top)).height, upper.height - 100, 'the list is shorter')
          yield* seeAttached(page, '[data-wb-root][data-wb-saved="true"]')
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* seeAttached(page, `${bottom} [data-wb-body]`)
          assert.strictEqual(yield* splitAt(page), moved, 'the split came back with the saved layout')
          yield* paths.shoot(page, 'dock-stack/desktop-light-03-splitter-moved.png')

          // A phone shows one panel at a time: the stacked sidebar's two groups are two more of its panels.
          const small = yield* open(phone)
          yield* Effect.promise(() => small.locator('[data-wb-root][data-phone]').waitFor({ timeout: 0 }))
          assert.strictEqual(yield* Effect.promise(() => small.locator('[data-wb-dock-stack]').count()), 0, 'a phone draws no sidebar')
          yield* paths.shoot(small, 'dock-stack/phone-01-unchanged.png')
          yield* Effect.promise(() => small.close())

          // Closing the lower group's panel gives the whole sidebar back to the list.
          yield* Effect.promise(async () => {
            await page.locator(`${bottom} [data-wb-menu]`).click()
            await page.locator(`${bottom} [data-wb-action="closeTab"]`).click()
          })
          yield* seeGone(page, bottom)
          yield* seeGone(page, '[data-wb-dock-stack-splitter="left"]')
          yield* seeGone(page, '[data-wb-rail-divider]')
          assert.strictEqual(yield* panes(page), 1, 'the sidebar is one group again')
          const whole = yield* box(page, top)
          const stack = yield* box(page, '[data-wb-dock-stack="left"]')
          assert.approximately(whole.height, stack.height, 1, 'the list fills the sidebar')
          yield* paths.shoot(page, 'dock-stack/desktop-light-04-closed-whole-again.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium and a reload.
      120_000,
    )
  })
})
