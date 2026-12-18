import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { DevSession, paletteRow, pressKey, seeAttached, SessionLayer, seeVisible, type Viewport } from '@notrecode/web-testing'

/**
 * Views that scrolled the wrong element (owner round 12, r12-img7 and r12-img9): on a short window a panel's list or a
 * popover's list scrolls itself, inside its column, and never the page or the whole panel around a fixed header.
 */
const short: Viewport = { name: 'desktop', width: 1280, height: 560, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 640, colorScheme: 'light', touch: true }

/** The page itself never scrolls: every overflow belongs to a column inside it. */
const pageScrolls = (page: Page) => Effect.promise(() => page.evaluate(() => (document.scrollingElement?.scrollHeight ?? 0) - globalThis.innerHeight > 1))

/** Scrolls the element at `selector` and reports whether it moved and whether `still` stayed where it was on screen. */
const scrollsAlone = (page: Page, selector: string, still: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ selector, still }) => {
        const list = document.querySelector(selector)
        const fixed = document.querySelector(still)
        if (list === null || fixed === null) return { moved: false, stayed: false, reason: `missing ${list === null ? selector : still}` }
        const before = fixed.getBoundingClientRect().top
        list.scrollTop = 200
        const moved = list.scrollTop > 0
        const stayed = Math.abs(fixed.getBoundingClientRect().top - before) < 1
        list.scrollTop = 0
        return { moved, stayed, reason: '' }
      },
      { selector, still },
    ),
  )

describe('columns that scroll themselves', () => {
  // One dev process and Chromium for the file: both tests open fresh pages on an empty home and change nothing the other reads.
  it.layer(SessionLayer({ script: '[]' }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'the rail + lists every view in a list that scrolls between its search and its foot, on a short window and a phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* DevSession
          for (const viewport of [short, phone]) {
            const page = yield* open(viewport)
            yield* seeAttached(page, '#connection[data-status="connected"]')
            // A phone lists the views on its More sheet, which scrolls as one column.
            const onPhone = viewport.name === 'phone'
            const plus = onPhone ? '#open-sidebar' : '[data-wb-rail="left"] [data-wb-rail-add="left"]'
            yield* seeVisible(page, plus, 30_000)
            yield* Effect.promise(() => page.locator(plus).click())
            const popover = onPhone ? '#sidebar' : '[data-wb-rail-add-popover="left"]'
            yield* seeVisible(page, `${popover} [data-wb-rail-add-kind] >> nth=0`, 30_000)
            // Plugin views register as their plugins load: the list grows past the old cap of eight.
            yield* Effect.promise(() =>
              page.waitForFunction(selector => document.querySelectorAll(selector).length > 8, `${popover} [data-wb-rail-add-kind]`, { timeout: 20_000 }),
            )
            const box = yield* Effect.promise(() => page.locator(popover).boundingBox())
            assert.isAtMost((box?.y ?? 0) + (box?.height ?? 0), viewport.height + 1, 'the popover ends inside the window')
            // The phone's sheet scrolls whole, its search with it: only the desktop's search stays put.
            const scrolled = yield* scrollsAlone(page, onPhone ? popover : `${popover} [role="menu"]`, `${popover} [data-wb-rail-add-search]`)
            assert.isTrue(scrolled.moved, `the list scrolls ${scrolled.reason}`)
            if (!onPhone) assert.isTrue(scrolled.stayed, 'the search stays put while the list scrolls')
            if (onPhone) yield* Effect.promise(() => page.locator(`${popover} [data-wb-rail-organize]`).scrollIntoViewIfNeeded())
            yield* seeVisible(page, `${popover} [data-wb-rail-organize]`)
            assert.isFalse(yield* pageScrolls(page), 'the page does not scroll')
            yield* paths.shoot(page, `messages-chrome/rail-add-${viewport.name}-01-scrolls.png`)
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: Chromium at two viewports.
      90_000,
    )

    it.effect(
      'panels keep the page still on a short window, and the Agent toolkit keeps its filters while its tool list scrolls',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* DevSession
          const page = yield* open(short)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          for (const [value, title] of [
            ['action:panel.open:ai-accounts', 'AI accounts'],
            ['action:panel.open:agents', 'Agents'],
            ['action:panel.open:launcher', 'New tab'],
            ['action:rail.organize', 'Organize rail'],
            ['action:panel.open:agent-toolkit', 'Agent toolkit'],
          ] as const) {
            yield* paletteRow({ page, query: title, value })
            yield* seeVisible(page, '[data-wb-group] [data-wb-body] >> nth=0')
            assert.isFalse(yield* pageScrolls(page), `${title}: the page does not scroll`)
          }
          yield* seeVisible(page, '[data-toolkit-filters] [data-toolkit-search]', 20_000)
          yield* seeVisible(page, '[data-agent-toolkit] [data-toolkit-tab] >> nth=0', 20_000)
          // The tool list arrives after the tabs: wait until it overflows the body before scrolling it.
          yield* Effect.promise(() =>
            page.waitForFunction(
              () => {
                const scroller = document.querySelector('[data-toolkit-filters]')?.closest('[data-wb-body]')
                return scroller !== null && scroller !== undefined && scroller.scrollHeight > scroller.clientHeight + 400
              },
              undefined,
              { timeout: 20_000 },
            ),
          )
          const pinned = yield* Effect.promise(() =>
            page.evaluate(() => {
              const filters = document.querySelector('[data-toolkit-filters]')
              const scroller = filters?.closest('[data-wb-body]')
              if (filters === null || filters === undefined || scroller === null || scroller === undefined) return { scrolled: false, pinned: false }
              scroller.scrollTop = 400
              const top = scroller.getBoundingClientRect().top
              const at = filters.getBoundingClientRect().top
              return { scrolled: scroller.scrollTop > 0, pinned: Math.abs(at - top) < 2 }
            }),
          )
          assert.isTrue(pinned.scrolled, 'the tool list overflows the short window and scrolls')
          assert.isTrue(pinned.pinned, 'the filters stay at the top of the panel while the list scrolls under them')
          yield* paths.shoot(page, 'messages-chrome/toolkit-desktop-01-filters-stay.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: five panels opened from the palette.
      90_000,
    )
  })
})
