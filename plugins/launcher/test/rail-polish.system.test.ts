import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Rail polish (owner round 12): a rail icon's × hides it in one click; a ⌘-drag (Ctrl elsewhere) of an icon opens a
 * second panel of that view where it drops and leaves the icon on the rail; the rail's + is its compact list and a press
 * outside closes it; a phone's rail sheet lists the rail's folders as sections that open in place.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const railItem = (title: string) => `[data-wb-rail="left"] [data-wb-rail-item][data-tip="${title}"]`

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })

/** Press, move past the threshold, hold over the target until `shown` is drawn, run `during`, release. */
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
      await page.mouse.move(from.x + 8, from.y + 8, { steps: 4 })
      await page.mouse.move(to.x, to.y, { steps: 12 })
      await page.locator(shown).first().waitFor({ state: 'attached', timeout: 10_000 })
    })
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

describe('rail polish', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      "hides an icon from its menu, copies one with a ⌘-drag, closes the + on an outside press, and lists folders on a phone's sheet",
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'tracing' },
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeVisible(page, railItem('Usage'), 30_000)

          // The open icon's menu offers Collapse in its own group; a closed icon's has none (council 2026-12-13).
          yield* Effect.promise(() => page.locator(railItem('Threads')).click({ button: 'right' }))
          yield* seeVisible(page, '[data-tab-menu-item="rail:collapse"]')
          yield* paths.shoot(page, 'rail-polish/desktop-00-open-menu.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))
          yield* seeGone(page, '[data-tab-menu-item="rail:collapse"]')

          // The icon's own menu removes Usage from the rail (no hover × in the tile to catch a loose click).
          yield* Effect.promise(() => page.locator(railItem('Usage')).click({ button: 'right' }))
          yield* seeVisible(page, '[data-tab-menu-item="rail:hide"]')
          assert.strictEqual(yield* count(page, '[data-tab-menu-item="rail:collapse"]'), 0)
          yield* paths.shoot(page, 'rail-polish/desktop-01-hide.png')
          yield* Effect.promise(() => page.locator('[data-tab-menu-item="rail:hide"]').click())
          yield* seeGone(page, railItem('Usage'))
          yield* seeVisible(page, railItem('Traces'))

          // The rail +: its compact list beside it, no launcher in the sidebar; a press elsewhere closes it.
          const list = '[data-wb-rail-add-popover="left"]'
          yield* Effect.promise(() => page.locator('[data-wb-rail-add="left"]').click())
          yield* seeVisible(page, `${list} [data-wb-rail-add-kind] >> nth=0`, 30_000)
          assert.strictEqual(yield* count(page, railItem('New tab')), 0, 'no launcher squeezed into the sidebar')
          yield* paths.shoot(page, 'rail-polish/desktop-02-add-list.png')
          yield* Effect.promise(() => page.mouse.click(900, 500))
          yield* Effect.promise(() => page.locator(list).waitFor({ state: 'hidden', timeout: 10_000 }))
          // Processes (a plugin view) added from it, then ⌘-dragged onto the main area: a second Processes panel there,
          // the rail icon stays.
          yield* Effect.promise(() => page.locator('[data-wb-rail-add="left"]').click())
          yield* Effect.promise(() => page.locator(`${list} [data-wb-rail-add-kind="processes"]`).click())
          yield* seeVisible(page, railItem('Processes'), 10_000)
          const main = '[data-wb-center] [data-wb-group] [data-wb-body]'
          yield* drag(
            page,
            yield* centerOf(page, railItem('Processes')),
            yield* centerOf(page, main),
            '[data-wb-overlay]',
            Effect.gen(function* () {
              yield* Effect.promise(() => page.keyboard.down(modKey))
              yield* seeAttached(page, '[data-wb-root][data-copy] [data-wb-ghost-copy]')
              yield* paths.shoot(page, 'rail-polish/desktop-03-copy-drag.png')
            }),
          )
          yield* Effect.promise(() => page.keyboard.up(modKey))
          yield* seeVisible(page, '[data-wb-center] [data-wb-tab][data-tip="Processes"]', 10_000)
          yield* seeVisible(page, railItem('Processes'))
          assert.strictEqual(yield* count(page, '[data-wb-tab][data-tip="Processes"]'), 2, 'the rail icon and the new panel')
          yield* paths.shoot(page, 'rail-polish/desktop-04-copied.png')

          // Traces held over Threads' centre folds the two into a folder; a phone's sheet shows it as a section.
          // Adding a view scrolled the full rail to its end: back to the top, where both icons are on screen.
          yield* Effect.promise(() => page.locator(railItem('Threads')).scrollIntoViewIfNeeded())
          yield* drag(
            page,
            yield* centerOf(page, railItem('Traces')),
            yield* centerOf(page, railItem('Threads')),
            `${railItem('Threads')}[data-fold-target="true"]`,
            Effect.void,
          )
          yield* seeVisible(page, '[data-wb-rail="left"] [data-wb-rail-folder]', 10_000)
          yield* Effect.promise(() => page.setViewportSize({ width: 390, height: 844 }))
          yield* seeVisible(page, '#open-sidebar', 30_000)
          yield* Effect.promise(() => page.locator('#open-sidebar').click())
          const sheet = '#sidebar [data-wb-phone-more-sheet]'
          const section = `${sheet} [data-wb-rail-section]`
          yield* seeVisible(page, section, 30_000)
          assert.strictEqual(yield* count(page, `${section} [data-wb-rail-row]`), 2, 'the folder holds Threads and Traces')
          yield* Effect.promise(() => page.locator(`${section} [data-wb-rail-section-head]`).click())
          yield* seeVisible(page, `${section} [data-wb-rail-row] >> nth=1`)
          const rows = yield* Effect.promise(() =>
            page
              // The bottom bar holds Threads, so the sheet hides that row: only the rows a finger can reach count.
              .locator(`:is(${sheet} [data-wb-rail-row], ${sheet} [data-wb-rail-section-head]):visible`)
              .evaluateAll(items => items.map(item => item.getBoundingClientRect().height)),
          )
          assert.isAtLeast(Math.min(...rows), 44, '44 px rows on a phone')
          yield* paths.shoot(page, 'rail-polish/phone-01-folder-section.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, four drags and a viewport change.
      180_000,
    )
  })
})
