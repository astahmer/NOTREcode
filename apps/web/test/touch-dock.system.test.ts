import { assert, describe, it } from '@effect/vitest'
import type { Locator, Page } from '@playwright/test'
import { Effect } from 'effect'
import { centerGroup, openSession, platform, type Shoot, type Viewport } from '@notrecode/web-testing'

/**
 * A finger on the dock (plans/17 WB3, WB9): the layout's gesture machine reads pointer events, so a touch press that
 * travels past its 4 px threshold drags a tab — split a group at its edge, dock the tab on the rail, take a rail item
 * back into the main area — exactly as the mouse does (`shell-docks.system.test.ts`). Chromium is driven with
 * `Input.dispatchTouchEvent`, the only way to send a touch *drag* (Playwright's `touchscreen` taps alone), at a tablet
 * (a rail) and a phone (one panel, no rail) size.
 *
 * The dock's tabs, rail items and splitters declare `touch-action: none`, so the layout's pointer machine owns the
 * gesture instead of Blink panning the strip and cancelling the pointer. Before that declaration, measured 2026-11-29:
 * `pointerdown touch 600,22` → `pointermove touch 647,67` → `pointercancel touch 0,0`, one move and then nothing, so
 * the layout's `GestureCancelled` dropped the press and the group did not split; the two drag cases were
 * `it.effect.fails` until it landed. A touch *tap* worked all along, and the two tests that claim it stayed plain
 * `it.effect`.
 *
 * The layout is read through the page's own state — the `data-wb-*` attributes and counts the view publishes — never
 * through pixel geometry, so a restyle cannot make this pass or fail. It doubles as the parity oracle for f1's native
 * dock: the same fingers must land on the same layout.
 */
const tablet: Viewport = { name: 'tablet-touch', width: 1024, height: 768, colorScheme: 'light', touch: true }
const phone: Viewport = { name: 'phone-touch', width: 390, height: 844, colorScheme: 'dark', touch: true }

interface Point {
  readonly x: number
  readonly y: number
}

/** A finger: press, move, release, in page coordinates. */
interface Finger {
  readonly down: (at: Point) => Promise<void>
  readonly move: (at: Point) => Promise<void>
  readonly up: () => Promise<void>
}

const wait = (locator: Locator, state: 'visible' | 'attached' | 'detached' = 'visible') => Effect.promise(() => locator.waitFor({ state, timeout: 0 }))
const ready = (page: Page) => wait(page.locator('#thread-view [data-wb-root]:not([data-wb-loading])'))
const count = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).count())
const saved = (page: Page) => wait(page.locator('[data-wb-root][data-wb-saved="true"]'), 'attached')

/**
 * Two animation frames: the layout takes its `pointermove` subscription when it handles the press, so the first moves a
 * finger sends in the same task would land before the listener exists. A frame is the signal, not a wait for time.
 */
const frame = (page: Page) =>
  Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

const finger = (page: Page) =>
  Effect.promise(async (): Promise<Finger> => {
    const cdp = await page.context().newCDPSession(page)
    // One point travels: Chromium turns each step into a `pointerType: 'touch'` pointer event on the element below it.
    const points = (at: Point) => [{ x: Math.round(at.x), y: Math.round(at.y), id: 0, radiusX: 8, radiusY: 8, force: 1 }]
    return {
      down: async at => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points(at) })
      },
      move: async at => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: points(at) })
      },
      up: async () => {
        await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] })
      },
    }
  })

/** A finger drag from one point to another; `during` runs once every move landed and before the release. */
const touchDrag = (page: Page, from: Point, to: Point, during: ReturnType<Shoot> = Effect.void) =>
  Effect.gen(function* () {
    const hand = yield* finger(page)
    yield* Effect.promise(() => hand.down(from))
    yield* frame(page)
    const steps = 8
    for (let step = 1; step <= steps; step += 1) {
      yield* Effect.promise(() => hand.move({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }))
    }
    yield* frame(page)
    yield* during
    yield* Effect.promise(() => hand.up())
  })

/**
 * Whether a selector is attached within `timeout`. A finger's release is committed and drawn a frame or two after the
 * browser sends it, so a read taken straight from `touchEnd` would race the render.
 */
const attachedWithin = (page: Page, selector: string, nth = 0, timeout = 5_000) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .nth(nth)
      .waitFor({ state: 'attached', timeout })
      .then(
        () => true,
        () => false,
      ),
  )

/** A point at a fraction of an element's box (`0.5, 0.5` is its centre). */
const pointIn = (page: Page, selector: string, fx = 0.5, fy = 0.5, nth = 0) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).nth(nth).boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width * fx, y: box.y + box.height * fy }
  })

/**
 * Whether the gesture is a drag: the ghost follows the finger and the group draws its drop target. The moves are drawn
 * once the layout's first gesture has loaded its drop-target reading, so the read waits for the target the last move
 * points at.
 */
const dragging = (page: Page) =>
  Effect.gen(function* () {
    const overlay = '[data-wb-center] [data-wb-overlay="right"]'
    yield* attachedWithin(page, overlay)

    return { ghost: (yield* count(page, '[data-wb-ghost]')) > 0, overlay: yield* count(page, overlay) }
  })

/**
 * Threads and the plugins' rail views (`PanelKind.rail`) make up the rail: tracing is off by default, so these sessions
 * turn it on. The plugins offer theirs in no fixed order, so the rail is complete once every one of them is drawn.
 */
const railViews = { env: { NOTRECODE_WEB_ENABLE: 'tracing' } }
const railTips = ['Threads', 'VCS', 'Usage', 'Triggers', 'Traces', 'Skills', 'Improve', 'Memory', 'Storage']
const railComplete = (page: Page) =>
  Effect.forEach(railTips, tip => wait(page.locator(`[data-wb-rail="left"] [data-wb-rail-item][data-tip="${tip}"]`)), { discard: true })

describe('touch pointers on the dock', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a touch tap on the rail shows the sidebar and collapses it again, and no tap drags a tab',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), railViews)
          const page = yield* open(tablet)
          yield* ready(page)
          yield* railComplete(page)
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), railTips.length, 'Threads and the rail views')
          assert.strictEqual(yield* count(page, centerGroup), 1, 'one group in the main area')
          yield* paths.shoot(page, 'touch-dock-tablet-01-rail.png')

          // A tap on the shown rail item collapses its sidebar, the rail itself staying.
          yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item][aria-selected="true"]').tap())
          yield* wait(page.locator('[data-wb-dock="left"]'), 'detached')
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), railTips.length, 'a collapsed sidebar keeps its rail')
          // A tap on another one shows it again.
          yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item]').first().tap())
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))

          // A tap on a tab presses and releases inside the 4 px threshold: the tab stays where it is.
          const before = yield* count(page, centerGroup)
          yield* Effect.promise(() => page.locator('[data-wb-center] [data-wb-tab]').first().tap())
          assert.strictEqual(yield* count(page, centerGroup), before, 'a tap never drags a tab')
          yield* saved(page)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process (≈20 s to READY on a loaded machine) and Chromium, three taps.
      120_000,
    )

    // The declaration this case measures is on the tab, rail item and splitter styles (see this file's header): a
    // finger's press travels and the group splits, where a panning browser sent `pointercancel` after one move.
    it.effect(
      'a touch drag splits the main group at its right edge (plans/17 WB3)',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), railViews)
          const page = yield* open(tablet)
          yield* ready(page)
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))

          // A second tab to drag: the group menu's kind chooser, tapped with a finger.
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().tap())
          yield* Effect.promise(() => page.locator('[data-wb-open-kind="thread"]').first().tap())
          yield* wait(page.locator('[data-wb-center] [data-wb-tab]').nth(1))
          assert.strictEqual(yield* count(page, centerGroup), 1, 'a second tab, still one group')

          // The finger drags the second tab to the group's right quarter, where a drop splits instead of merging. The
          // group reaches the window's edge, where a drag draws the empty right dock's 60 px drop strip: 0.85 stays clear.
          const from = yield* pointIn(page, '[data-wb-center] [data-wb-tab]', 0.5, 0.5, 1)
          const to = yield* pointIn(page, centerGroup, 0.85, 0.5)
          const midDrag = { ghost: false, overlay: 0 }
          yield* touchDrag(
            page,
            from,
            to,
            Effect.gen(function* () {
              Object.assign(midDrag, yield* dragging(page))
              yield* paths.shoot(page, 'touch-dock-tablet-02-dragging.png')
            }),
          )

          assert.isTrue(midDrag.ghost, 'the ghost follows the finger: the press became a drag')
          assert.strictEqual(midDrag.overlay, 1, 'the group drew the edge it would split at')
          assert.isTrue(yield* attachedWithin(page, centerGroup, 1), 'the finger split the group into two')
          assert.strictEqual(yield* count(page, centerGroup), 2, 'two groups in the main area')
          assert.strictEqual(yield* count(page, '[data-wb-center] [data-wb-tab]'), 2, 'one tab each')
          assert.strictEqual(yield* count(page, '[data-wb-center] [data-wb-branch][data-orientation="row"]'), 1, 'the split is a row')
          yield* paths.shoot(page, 'touch-dock-tablet-03-split.png')

          // The arrangement is the kernel's, per device: a reload draws the split again.
          yield* saved(page)
          yield* Effect.promise(() => page.reload())
          yield* ready(page)
          yield* wait(page.locator(centerGroup).nth(1))
          assert.strictEqual(yield* count(page, centerGroup), 2, 'the split came back from the kernel')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium, a touch drag and a reload.
      180_000,
    )

    // The same declaration on the rail item: a tab travels onto the rail and back into the main area.
    it.effect(
      'a touch drag docks a tab on the rail and takes a rail item back (plans/17 WB9)',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), railViews)
          const page = yield* open(tablet)
          yield* ready(page)
          yield* railComplete(page)
          // The sidebar's thread list mounts after the rail: a press that lands while it mounts never becomes a drag
          // (measured 2026-12-02: no ghost, the tab stays), so the finger waits for it like the other cases here.
          yield* wait(page.locator('[data-wb-dock="left"] #thread-search'))
          assert.strictEqual(yield* count(page, '[data-wb-center] [data-wb-tab]'), 1, 'one tab in the main area')

          // A second tab, so the main area keeps one while the finger docks the other.
          yield* Effect.promise(() => page.locator(`${centerGroup} [data-wb-menu]`).first().tap())
          yield* Effect.promise(() => page.locator('[data-wb-open-kind="thread"]').first().tap())
          yield* wait(page.locator('[data-wb-center] [data-wb-tab]').nth(1))

          // Dock: the first tab onto the rail's list, at the second item's lower edge (the drop inserts it after that item,
          // clear of its middle band, which folds). A crowded rail's foot overlaps the list's own end, so not there.
          const tab = yield* pointIn(page, '[data-wb-center] [data-wb-tab]', 0.5, 0.5, 0)
          const railPlace = yield* pointIn(page, '[data-wb-rail="left"] [data-wb-rail-item]', 0.5, 0.9, 1)
          yield* touchDrag(page, tab, railPlace, paths.shoot(page, 'touch-dock-tablet-04-docking.png'))
          assert.isTrue(yield* attachedWithin(page, '[data-wb-rail="left"] [data-wb-rail-item]', 4), 'the finger docked the tab')
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), railTips.length + 1, 'the tab is a rail item')
          assert.strictEqual(yield* count(page, '[data-wb-center] [data-wb-tab]'), 1, 'the main area kept its other tab')
          yield* paths.shoot(page, 'touch-dock-tablet-05-docked.png')

          // Undock: the rail item the finger just added travels back into the main area.
          const railItem = yield* pointIn(page, '[data-wb-rail="left"] [data-wb-rail-item][data-tip="New thread"]', 0.5, 0.5)
          const main = yield* pointIn(page, '[data-wb-center]', 0.5, 0.6)
          yield* touchDrag(page, railItem, main)
          assert.isTrue(yield* attachedWithin(page, '[data-wb-center] [data-wb-tab]', 1), 'the finger undocked the rail item')
          assert.strictEqual(yield* count(page, '[data-wb-center] [data-wb-tab]'), 2, 'the rail item is a tab again')
          assert.strictEqual(yield* count(page, '[data-wb-rail="left"] [data-wb-rail-item]'), railTips.length, 'the rail is back to its views')
          yield* saved(page)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process, Chromium and two touch drags.
      180_000,
    )

    it.effect(
      'a phone keeps one panel through a touch tap and a touch drag, and draws no rail',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify([]), railViews)
          const page = yield* open(phone)
          yield* ready(page)
          assert.strictEqual(yield* count(page, '[data-wb-rail]'), 0, 'a phone draws no rail')
          const shown = () => Effect.promise(() => page.locator('[data-wb-body]').first().getAttribute('data-wb-body'))

          // A tap on the bottom bar's Threads shows the list, one panel at a time (no switcher row on a phone).
          yield* Effect.promise(() => page.locator('#phone-nav-threads').tap())
          yield* wait(page.locator('#thread-search'))
          const list = yield* shown()
          assert.strictEqual(yield* count(page, '[data-wb-body]'), 1, 'one panel')
          yield* paths.shoot(page, 'touch-dock-phone-01-threads.png')

          // A finger drag across the bottom bar splits nothing and docks nothing.
          const from = yield* pointIn(page, '#phone-nav-threads')
          const to = yield* pointIn(page, '#phone-nav-search')
          yield* touchDrag(page, from, to)
          assert.strictEqual(yield* count(page, '[data-wb-body]'), 1, 'still one panel')
          assert.strictEqual(yield* count(page, '[data-wb-rail]'), 0, 'still no rail')
          assert.strictEqual(yield* shown(), list, 'the same panel is shown')
          yield* paths.shoot(page, 'touch-dock-phone-02-after-drag.png')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
          yield* Effect.promise(() => page.close())
        }),
      // Justified: one dev process (≈50 s to READY on a loaded machine) and Chromium.
      120_000,
    )
  })
})
