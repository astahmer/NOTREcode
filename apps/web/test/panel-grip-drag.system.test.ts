import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, platform, type Viewport } from '@notrecode/web-testing'

/**
 * A panel header's grip (owner round 14, PP1): a 6-dot handle at the header's left starts the same drag a tab starts, so a
 * panel moves by its header with the same drop zones, and a ⌘-drag copies it. A phone draws no grip: its menu path stays.
 * `NOTRECODE_SCREENSHOTS=1` writes `artifacts/polish/pp1-drag/*.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1440, height: 900, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' = 'visible') =>
  Effect.promise(() => locator.first().waitFor({ state, timeout: 30_000 }))
const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))
const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())

/** The launcher opens Discover in the focused main group: its panel page is the one the grip sits on. */
const openDiscover = (page: Page) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-new-tab]').first().click())
    yield* wait(page.locator('[data-launcher-view="discover"]'))
    yield* Effect.promise(() => page.locator('[data-launcher-view="discover"]').click())
    yield* wait(page.locator('[data-wb-center] #discover'))
  })

/** A pointer drag with intermediate moves, so the layout sees a press, a drag past its threshold and a release. */
const drag = (page: Page, from: Locator, to: { readonly x: number; readonly y: number }, modifier = '') =>
  Effect.promise(async () => {
    const box = await from.boundingBox()
    if (box === null) throw new Error('the dragged grip is not drawn')
    if (modifier !== '') await page.keyboard.down(modifier)
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.down()
    await page.mouse.move(box.x + box.width / 2 + 12, box.y + box.height / 2 + 8, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 12 })
    await page.mouse.up()
    if (modifier !== '') await page.keyboard.up(modifier)
  })

const bottomOfRail = (page: Page) =>
  Effect.promise(async () => {
    const rail = page.locator('[data-wb-rail="left"]')
    const box = await rail.boundingBox()
    if (box === null) throw new Error('the left rail is not drawn')
    return { x: box.x + box.width / 2, y: box.y + box.height - 16 }
  })

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2 }
  })

describe('a panel header grip starts the tab drag', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'drags a panel by its header into the sidebar and back, copies it with ⌘, and draws no grip on a phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]')
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `polish/pp1-drag/${name}`)
          yield* ready(page)
          yield* openDiscover(page)

          // The grip appears at the header's left on hover, and pressing it starts the tab gesture.
          const header = page.locator('[data-wb-center] [data-panel-header]').first()
          yield* wait(page.locator('[data-wb-center] [data-grip]'))
          yield* Effect.promise(() => header.hover())
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => Number(getComputedStyle(document.querySelector('[data-wb-center] [data-grip]') ?? document.body).opacity) > 0.9,
              undefined,
              { timeout: 5_000 },
            ),
          )
          yield* shoot('desktop-header-grip.png')

          // The column's width handle runs down the same inset, below the header: it still resizes the page.
          const handle = page.locator('[data-wb-center] [data-part="column-handle"][data-drag="ready"]')
          yield* wait(handle)
          const widthNow = () => handle.getAttribute('aria-valuenow').then(Number)
          const before = yield* Effect.promise(widthNow)
          yield* Effect.promise(async () => {
            const box = await handle.boundingBox()
            if (box === null) throw new Error('the width handle is not drawn')
            for (const y of [box.y + 4, box.y + box.height - 4]) {
              const part = await page.evaluate(([x, top]) => document.elementFromPoint(x, top)?.closest('[data-part]')?.getAttribute('data-part'), [
                box.x + box.width / 2,
                y,
              ] as const)
              if (part !== 'column-handle') throw new Error(`the width handle is covered at ${y}: ${part}`)
            }
            await page.mouse.move(box.x + box.width / 2, box.y + box.height - 4)
            await page.mouse.down()
            await page.mouse.move(box.x + box.width / 2 + 80, box.y + box.height - 4, { steps: 4 })
            await page.mouse.up()
          })
          assert.isBelow(yield* Effect.promise(widthNow), before, 'the page is narrower after a drag at the foot of its edge')
          yield* Effect.promise(() => handle.dblclick())

          // Scrolled, the header stays at the top and its grip is still the thing under the pointer.
          const under = yield* Effect.promise(() =>
            page
              .locator('[data-wb-center] [data-grip]')
              .first()
              .evaluate(async grip => {
                const body = grip.closest('[data-wb-body]')
                const content = grip.closest('header')?.parentElement ?? null
                if (body === null || content === null) return 'the grip sits on no panel page'
                // A fresh home's Discover fits its pane: taller here, so there is something to scroll.
                content.style.minHeight = `${body.clientHeight + 400}px`
                const scrolled = new Promise(resolve => body.addEventListener('scroll', resolve, { once: true }))
                body.scrollTop = 120
                await scrolled
                const box = grip.getBoundingClientRect()
                const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
                body.scrollTop = 0
                content.style.minHeight = ''
                return hit !== null && grip.contains(hit) ? 'grip' : (hit?.outerHTML.slice(0, 120) ?? 'nothing')
              }),
          )
          assert.strictEqual(under, 'grip')

          // Onto the rail: the same drop target a tab uses, so the panel becomes a rail item.
          yield* drag(page, page.locator('[data-wb-center] [data-grip]').first(), yield* bottomOfRail(page))
          yield* wait(page.locator('[data-wb-dock="left"] #discover'))
          assert.strictEqual(yield* count(page, '[data-wb-center] #discover'), 0, 'the panel left the main area')
          yield* shoot('desktop-docked-grip.png')

          // And back by the docked panel's own header grip.
          yield* drag(page, page.locator('[data-wb-dock="left"] [data-wb-dock-handle]').first(), yield* centerOf(page, '[data-wb-center]'))
          yield* wait(page.locator('[data-wb-center] #discover'))

          // ⌘-drag from the grip copies, as it does from a tab.
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-panel-header]').first().hover())
          yield* drag(page, page.locator('[data-wb-center] [data-grip]').first(), yield* centerOf(page, '[data-wb-center]'), modKey)
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => [...document.querySelectorAll('[data-wb-center] [data-wb-tab]')].filter(tab => (tab.textContent ?? '').includes('Discover')).length === 2,
              undefined,
              { timeout: 30_000 },
            ),
          )
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())

          // A phone draws no grip: one panel at a time, and the switch list is how it moves between views.
          const small = yield* open(phone)
          yield* ready(small)
          const combo = modKey === 'Meta' ? 'Meta+k' : 'Control+k'
          yield* Effect.promise(() => small.keyboard.press(combo))
          yield* wait(small.locator('#palette-input'))
          yield* Effect.promise(() => small.fill('#palette-input', 'Open Discover'))
          const row = small.locator('#palette-list [role="option"]', { hasText: 'Open Discover' })
          yield* wait(row)
          yield* Effect.promise(() => row.first().click())
          yield* wait(small.locator('#discover'))
          assert.strictEqual(
            yield* Effect.promise(() =>
              small
                .locator('[data-grip]')
                .first()
                .evaluate(node => getComputedStyle(node).display),
            ),
            'none',
            'a phone draws no header grip',
          )
          yield* paths.shoot(small, 'polish/pp1-drag/phone-no-grip.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on a phone')
          yield* Effect.promise(() => small.close())
        }),
      // Justified: one dev process per viewport, Chromium, real pointer drags and one reload-free session each.
      240_000,
    )
  })
})
