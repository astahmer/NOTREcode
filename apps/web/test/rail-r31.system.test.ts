import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, notreCli, openSession, platform, pressKey, runPageCommand, seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Rail round 31 (owner, 2026-12-05): the rail's icons as dense as DSH's and VS Code's activity bar, desktop and phone
 * screenshots of the rail and its Organize panel.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const railItems = '[data-wb-rail="left"] [data-wb-rail-group] > [data-wb-rail-item]'
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, width: box.width }
  })

/** Press, move past the threshold, hold over `to` until `shown` is attached, run `during`, release. */
const drag = <E, R>(
  page: Page,
  from: { readonly x: number; readonly y: number },
  to: { readonly x: number; readonly y: number },
  shown: string,
  during: Effect.Effect<void, E, R>,
) =>
  Effect.gen(function* () {
    yield* Effect.promise(async () => {
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(from.x + 8, from.y + 4, { steps: 4 })
      await page.mouse.move(to.x, to.y, { steps: 12 })
      await page.locator(shown).first().waitFor({ state: 'attached', timeout: 10_000 })
    })
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

/**
 * A crowded rail (owner, 2026-12-18): only its views scroll, the foot (Settings, Notifications…) stays in view, as VS
 * Code's activity bar keeps Accounts and Manage at its bottom while its view icons overflow.
 */
const railGeometry = (page: Page, side: 'left' | 'right') =>
  Effect.promise(() =>
    page.evaluate(side => {
      const items = document.querySelector(`[data-wb-rail="${side}"] [data-wb-rail-group]`)
      const foot = document.querySelector(`[data-wb-rail-foot-zone="${side}"]`)
      if (items === null || foot === null) return undefined
      return { items: items.getBoundingClientRect().height, foot: foot.getBoundingClientRect().toJSON(), viewport: window.innerHeight }
    }, side),
  )

const scrollToLastView = (page: Page, side: 'left' | 'right') =>
  Effect.promise(() =>
    page.evaluate(side => {
      const items = document.querySelectorAll(`[data-wb-rail="${side}"] [data-wb-rail-group] > *`)
      items[items.length - 1]?.scrollIntoView({ block: 'end' })
    }, side),
  )

const organize = (page: Page) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* fill(page, '#palette-input', 'Organize rail')
    const row = '#palette-list [role="option"]'
    yield* Effect.promise(() => page.locator(row, { hasText: 'Organize rail' }).first().waitFor({ state: 'visible', timeout: 30_000 }))
    yield* Effect.promise(() => page.locator(row, { hasText: 'Organize rail' }).first().click())
    yield* seeVisible(page, '[data-rail-organize="left"]', 30_000)
  })

/**
 * Organize rail with room for two columns (owner, 2026-12-18): the right rail's list sits beside the left one instead of
 * under it, as VS Code's Customize Layout sets its primary and secondary side bar side by side; a phone keeps one column.
 */
const organizeTops = (page: Page) =>
  Effect.gen(function* () {
    yield* runPageCommand({ page, command: 'page.rail.organize' })
    yield* seeVisible(page, '[data-rail-organize="right"]', 30_000)
    return yield* Effect.promise(() =>
      page.evaluate(() =>
        ['left', 'right'].map(side => Math.round(document.querySelector(`[data-rail-organize="${side}"]`)?.getBoundingClientRect().top ?? -1)),
      ),
    )
  })

describe('rail round 31', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'draws dense rail icons; a view whose plugin is gone leaves the rail and Organize rail offers Remove',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, home } = yield* openSession('[]', { env: { NOTRECODE_WEB_ENABLE: 'tracing' } })
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeVisible(page, `${railItems}[data-tip="Usage"]`, 30_000)
          const heights = yield* Effect.promise(() => page.locator(railItems).evaluateAll(items => items.map(item => item.getBoundingClientRect().height)))
          // VS Code's activity bar keeps 48 px icon-only items; DSH's labelled rail is denser than our first 48 px with a label.
          assert.isAtMost(Math.max(...heights), 42, `rail items ${heights.join(', ')} px tall`)
          yield* paths.shoot(page, 'rail-r31/desktop-01-rail.png')

          const wide = yield* open({ name: 'wide', width: 1440, height: 900 })
          const [left, right] = yield* organizeTops(wide)
          assert.strictEqual(right, left, 'Organize rail starts both rails on the same line when both fit')
          yield* paths.shoot(wide, 'rail-organize-columns/desktop.png')
          const phone = yield* open({ name: 'phone', width: 390, height: 844, touch: true })
          const [phoneLeft, phoneRight] = yield* organizeTops(phone)
          assert.isAbove(phoneRight ?? 0, phoneLeft ?? 0, 'a phone stacks them')

          const short = yield* open({ name: 'short', width: 1280, height: 360 })
          yield* seeVisible(short, '[data-wb-rail-foot-zone="left"]', 30_000)
          for (const side of ['left', 'right'] as const) {
            const before = yield* railGeometry(short, side)
            if (before === undefined) continue
            assert.isAbove(before.items + before.foot.height, before.viewport, `${side}: the views overflow the rail`)
            assert.isAtMost(before.foot.bottom, before.viewport, `${side}: the foot is in view`)
            yield* scrollToLastView(short, side)
            const after = yield* railGeometry(short, side)
            assert.deepStrictEqual(after?.foot, before.foot, `${side}: scrolling the views leaves the foot where it was`)
          }
          yield* paths.shoot(short, 'rail-foot-pinned/short.png')

          // Traces' plugin turned off: its view leaves the rail; Organize rail greys it with the reason and a Remove.
          yield* notreCli(home, ['plugins', 'disable', 'tracing'])
          yield* seeGone(page, `${railItems}[data-tip="Traces"]`)
          yield* organize(page)
          const gone = '[data-rail-organize="left"] [data-rail-row][data-unavailable]'
          yield* seeVisible(page, gone, 30_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${gone} [role="switch"]`).getAttribute('aria-checked')), 'false')
          assert.isTrue(yield* Effect.promise(() => page.locator(`${gone} [role="switch"]`).isDisabled()))
          assert.isTrue(yield* Effect.promise(() => page.locator('[data-rail-reset="left"]').isDisabled()), 'nothing to reset yet')
          yield* paths.shoot(page, 'rail-r31/desktop-02-organize-unavailable.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, gone, 30_000)
          yield* paths.shoot(page, 'rail-r31/phone-01-organize-unavailable.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          yield* Effect.promise(() => page.locator(`${gone} [data-rail-remove]`).click())
          yield* seeGone(page, gone)

          // A folder of VCS graph and Usage, opened: dragging VCS graph past Usage inside it keeps it open and reorders.
          yield* drag(
            page,
            yield* centerOf(page, `${railItems}[data-tip="Usage"]`),
            yield* centerOf(page, `${railItems}[data-tip="VCS"]`),
            `${railItems}[data-fold-target="true"]`,
            Effect.void,
          )
          const tile = '[data-wb-rail="left"] [data-wb-rail-folder]'
          yield* seeVisible(page, tile, 10_000)
          yield* Effect.promise(() => page.locator(tile).click())
          const popover = '[data-wb-folder-popover]'
          const views = `${popover} [data-wb-folder-view]`
          yield* seeVisible(page, `${views} >> nth=1`, 30_000)
          const order = () => Effect.promise(() => page.locator(views).evaluateAll(items => items.map(item => item.textContent?.trim() ?? '')))
          assert.deepStrictEqual(yield* order(), ['VCS', 'Usage'])
          const last = yield* centerOf(page, `${views} >> nth=1`)
          yield* drag(
            page,
            yield* centerOf(page, `${views} >> nth=0`),
            { x: last.x + last.width / 2 - 4, y: last.y },
            `${views}[data-insert="after"]`,
            Effect.gen(function* () {
              yield* seeVisible(page, popover)
              yield* paths.shoot(page, 'rail-r31/desktop-03-folder-reorder-drag.png')
            }),
          )
          yield* Effect.promise(() =>
            page.waitForFunction(selector => document.querySelector(selector)?.textContent?.trim() === 'Usage', `${popover} [data-wb-folder-view]`, {
              timeout: 10_000,
            }),
          )
          yield* seeVisible(page, popover)
          assert.deepStrictEqual(yield* order(), ['Usage', 'VCS'])
          yield* paths.shoot(page, 'rail-r31/desktop-04-folder-reordered.png')

          // Its own icon and name (Arc's and Notion's icon picker): the tile wears the icon instead of the preview.
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-icon="book"]`).click())
          yield* seeVisible(page, `${tile} [data-wb-folder-glyph="book"]`, 10_000)
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-name]`).fill('Insights'))
          yield* Effect.promise(() => page.locator(`${popover} [data-wb-folder-name]`).press('Enter'))
          yield* seeVisible(page, `${tile}[data-tip^="Insights"]`, 10_000)
          yield* paths.shoot(page, 'rail-r31/desktop-05-folder-icon.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          // A phone draws no rail: its sheet lists the folder with its icon and name.
          yield* seeVisible(page, '#open-sidebar', 30_000)
          yield* Effect.promise(() => page.locator('#open-sidebar').click())
          yield* seeAttached(page, '[data-sidebar="open"]')
          yield* seeVisible(page, '#sidebar [data-wb-rail-section-head] [data-wb-folder-glyph="book"]', 30_000)
          yield* Effect.promise(() => page.locator('#sidebar [data-wb-rail-section-head]').click())
          yield* paths.shoot(page, 'rail-r31/phone-02-sheet-folder-icon.png')
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))

          // The rail's two sections (VS Code's activity bar foot): Threads dragged down into the foot stays there, under
          // the +; the theme switch dragged up from the foot joins the top section.
          yield* pressKey(page, 'Escape')
          const footZone = '[data-wb-rail-foot-zone="left"]'
          const footBox = yield* Effect.promise(async () => {
            const box = await page.locator(footZone).boundingBox()
            if (box === null) throw new Error('the rail foot is not drawn')
            return { x: box.x + box.width / 2, y: box.y + 40 }
          })
          yield* drag(page, yield* centerOf(page, `${railItems}[data-tip="Threads"]`), footBox, `${footZone}[data-target="true"]`, Effect.void)
          yield* seeVisible(page, `${footZone} [data-wb-rail-item][data-tip="Threads"]`, 10_000)
          yield* seeGone(page, `${railItems}[data-tip="Threads"]`)
          yield* Effect.promise(() =>
            page
              .locator(`${footZone} [data-ui-item="core:theme"] > *`)
              .first()
              .dragTo(page.locator('[data-wb-rail="left"] [data-wb-rail-group]'), { targetPosition: { x: 20, y: 4 } }),
          )
          yield* seeVisible(page, '[data-wb-rail-top-zone="left"] [data-ui-item="core:theme"]', 10_000)
          yield* paths.shoot(page, 'rail-r31/desktop-06-rail-sections.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* Effect.promise(() => page.locator('#open-sidebar').click())
          yield* seeVisible(page, '[data-ui-region="shell.rail-foot"] [data-ui-item="core:theme"]', 10_000)
          yield* paths.shoot(page, 'rail-r31/phone-03-menu-keeps-launchers.png')

          // Organize rail lists the foot's views last, under their own Bottom group (VS Code's Accounts and Manage).
          yield* pressKey(page, 'Escape')
          yield* Effect.promise(() => page.setViewportSize({ width: 1280, height: 800 }))
          yield* organize(page)
          const bottom = '[data-rail-organize="left"] [data-rail-section="foot"]'
          yield* seeVisible(page, `${bottom} [data-rail-row]`, 30_000)
          assert.deepStrictEqual(
            yield* Effect.promise(() => page.locator(`${bottom} [data-rail-row]`).evaluateAll(rows => rows.map(row => row.getAttribute('aria-label')))),
            ['Threads'],
          )
          yield* paths.shoot(page, 'rail-r31/desktop-07-organize-bottom.png')
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, `${bottom} [data-rail-row]`, 30_000)
          yield* Effect.promise(() => page.evaluate(selector => document.querySelector(selector)?.scrollIntoView({ block: 'center' }), bottom))
          yield* paths.shoot(page, 'rail-r31/phone-04-organize-bottom.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium.
      180_000,
    )
  })
})
