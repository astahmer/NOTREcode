import { assert, describe, it } from '@effect/vitest'
import { expect, type Page } from '@playwright/test'
import { Effect } from 'effect'
import { openSession, openThreads, platform, seeAttached, seeText, type Viewport, openRowMenu } from '@notrecode/web-testing'

/**
 * The page's one toast (`#toast`, `shell-toast.ts`) never sits over a control, and leaves no box behind when there is
 * none. The shell draws it now, so a notice is read wherever the page is — the drawer's list included — and its two
 * placements keep clear of the footer: the window's bottom corner above the status bar on a desktop, the work area's last
 * row above the bottom bar on a phone (its clearance from the composer card and the send button is proved where the
 * composer is drawn, `plugins/host-open/test/top-bar-chips.system.test.ts`). The plugins are the guide's scratchpad
 * example: apps/web has no code for them.
 */
const turns = [{ text: ['First answer.'] }]

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const plugin = new URL('../../../docs/guide/hello-panel/src/plugin.ts', import.meta.url).pathname
const statusItem = '[data-wb-slot-item="scratchpad.status"] [data-scratchpad-status]'

/** A toast with any of this area is over the other box: a share, in px2. */
const overlap = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }) =>
  Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y))

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    if (found === null) throw new Error(`${selector} is not drawn`)
    return found
  })

/** Waits until no animation runs on the element: an entry's transform moves the box it is measured in. */
const settled = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.waitForFunction(target => (document.querySelector(target)?.getAnimations() ?? []).every(animation => animation.playState === 'finished'), selector, {
      timeout: 5_000,
    }),
  )

/** Archives the one thread from its row menu, which raises the toast with Undo. */
const archive = (page: Page) =>
  Effect.gen(function* () {
    yield* openRowMenu(page, page.locator('#threads [data-thread]').first())
    // DSH's menu keeps Archive under More ›.
    yield* Effect.promise(() => page.getByRole('menuitem', { name: 'More', exact: true }).click())
    yield* Effect.promise(() => page.getByRole('menuitem', { name: 'Archive', exact: true }).click())
    yield* seeText(page, '#toast', 'Archived')
    yield* seeAttached(page, '#toast-undo')
  })

describe('the page’s toast keeps clear of the controls', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'sits inside the list, over no control, and leaves nothing behind once dismissed',
      () =>
        Effect.gen(function* () {
          // The scripted model answers each page's own turn, one turn per page opened in the loop.
          const pages = JSON.stringify(viewports.flatMap(() => turns))
          const { open, pageErrors } = yield* openSession(pages, {
            env: { NOTRECODE_WEB_PLUGINS: plugin, NOTRECODE_WEB_ENABLE: 'members' },
          })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* Effect.promise(() => page.locator('#thread-view [data-wb-root]:not([data-wb-loading])').waitFor({ timeout: 0 }))
            yield* Effect.promise(() => page.fill('#message-draft', `Toast ${viewport.name}`))
            yield* Effect.promise(() => page.press('#message-draft', 'Enter'))
            yield* seeText(page, '#messages', 'First answer.')
            yield* openThreads(page, viewport)
            yield* Effect.promise(() => page.locator('#threads [data-thread]').first().waitFor({ timeout: 0 }))

            // Nothing archived: no toast in the DOM, so no invisible box takes the list's bottom corner.
            yield* Effect.promise(() => expect(page.locator('#toast')).toHaveCount(0))

            // A wide page's footer holds its status item at the list's last pixel; a phone keeps its status items on the
            // Search screen, so its toast clears the bottom bar instead.
            const phone = viewport.width < 768
            if (!phone) yield* seeAttached(page, statusItem)
            yield* archive(page)
            // The toast slides in with `rise` (a few pixels sideways), so its box is off until that entry finishes: the
            // assertion is about where the toast rests, not where the animation starts.
            yield* settled(page, '#toast')
            const footer = yield* box(page, phone ? '#phone-nav' : statusItem)
            const toast = yield* box(page, '#toast')
            assert.strictEqual(overlap(toast, footer), 0, `the toast is clear of ${phone ? 'the bottom bar' : 'the footer item'} at ${JSON.stringify(footer)}`)
            assert.strictEqual(toast.y + toast.height <= footer.y, true, `the toast ends at ${toast.y + toast.height}, above it at ${footer.y}`)
            assert.ok(toast.x >= 0, `the toast starts at ${toast.x}, inside the viewport`)
            assert.ok(toast.x + toast.width <= viewport.width, `the toast ends at ${toast.x + toast.width}, inside ${viewport.width}px`)
            assert.ok(toast.y >= 0, 'the toast starts inside the viewport')
            assert.ok(toast.y + toast.height <= viewport.height, `the toast ends at ${toast.y + toast.height}, inside ${viewport.height}px`)
            if (phone) {
              // The bar's own buttons answer a press while the toast shows: it sits in the row above them, covering none.
              assert.strictEqual(toast.y + toast.height <= footer.y, true, 'the toast ends above the bottom bar')
            }

            // The footer's control answers a click while the toast shows, and the toast's own Undo too.
            if (!phone) {
              yield* Effect.promise(() => page.locator(statusItem).click({ timeout: 5_000 }))
              yield* seeAttached(page, '[data-scratchpad-status="pinned"]')
            }
            yield* Effect.promise(() => page.locator('#toast-undo').click())
            yield* seeText(page, '#threads', `Toast ${viewport.name}`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // Justified: one dev process and Chromium, two pages, scripted turns and a few clicks.
      120_000,
    )
  })
})
