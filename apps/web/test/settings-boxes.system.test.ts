import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Exit, Schema } from 'effect'
import {
  DevSession,
  openSettings,
  pressKey,
  runPageCommand,
  SessionLayer,
  seeAttached,
  seeCount,
  seeVisible,
  settingsTab,
  type Viewport,
} from '@notrecode/web-testing'
import { areTouchTargets, boxOf, everyClaim, isSquareTarget } from './fixtures/boxes.ts'

/**
 * What Settings looks like once it is laid out: sizes, gaps, overlaps, fills and what a tap reaches. Everything else about
 * Settings is proved without a browser. One server and one browser for the file: each case opens its own page on an empty
 * home and leaves it as it found it; the last ones add a proposal and a Settings tab, which no case after them reads.
 * The lists a person orders by hand are dragged here too: a drag measures boxes and sends touch events, so it needs a browser.
 */

const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }
const viewports: ReadonlyArray<Viewport> = [{ name: 'desktop', width: 1280, height: 900 }, phone]

interface Box {
  readonly left: number
  readonly top: number
  readonly right: number
  readonly bottom: number
}

/** A control's box, and what a tap at its centre reaches: the topmost element there. */
const header = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate((query: string) => {
      const box = (element: Element) => {
        const rect = element.getBoundingClientRect()
        return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
      }
      const target = document.querySelector(query)
      if (target === null) return null
      const own = box(target)
      const hit = document.elementFromPoint((own.left + own.right) / 2, (own.top + own.bottom) / 2)
      return { box: own, reached: hit !== null && target.contains(hit) }
    }, selector),
  )

const closeBox = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const close = [...document.querySelectorAll('button')].find(button => button.getAttribute('aria-label') === 'Close settings')
      if (close === undefined) return null
      const rect = close.getBoundingClientRect()
      return { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }
    }),
  )

/** Waits for the section list's first row to be drawn: the list is a lazy child, so a shot taken on attach is blank. */
const seeSectionRow = (page: Page) =>
  Effect.promise(() => page.locator('#settings-sections-island [role="tab"]').first().waitFor({ state: 'visible', timeout: 30_000 }))

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom

/**
 * The dialog box a person and an assistive tool see: the `role="dialog"` popup's rectangle, and the rectangles of what it
 * must hold — its title and the section part the phone shows (the full-screen list, `#settings-sections-island`).
 */
const dialogBox = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const rect = (element: Element | null) => {
        if (element === null) return null
        const own = element.getBoundingClientRect()
        return { left: own.left, top: own.top, right: own.right, bottom: own.bottom, width: own.width, height: own.height }
      }
      return {
        dialog: rect(document.querySelector('[role="dialog"][aria-modal="true"]')),
        title: rect(document.querySelector('#settings-title')),
        shown: rect(document.querySelector('#settings-sections-island')),
      }
    }),
  )

/** Two frames of the page's own clock: the layout a tap caused is what the next measurement reads. */
const settle = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      () =>
        new Promise<void>(resolve => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve()))
        }),
    ),
  )

/** The kit draws a popup first and then places it in the top layer: its box and what covers it are read after that. */
const seePlaced = (page: Page, popup: string) =>
  Effect.promise(() =>
    page.waitForFunction(
      selector => {
        const positioner = document.querySelector(selector)?.closest('[popover]')

        return positioner instanceof HTMLElement && positioner.matches(':popover-open') && positioner.style.getPropertyValue('--anchor-width') !== ''
      },
      popup,
      { timeout: 10_000 },
    ),
  )

/** `inner` sits inside `outer`, allowing a pixel of rounding on each edge. */
const holds = (outer: Box, inner: Box) =>
  inner.left >= outer.left - 1 && inner.top >= outer.top - 1 && inner.right <= outer.right + 1 && inner.bottom <= outer.bottom + 1

/** The heading a person reads as a title, and the room above it: the previous group's last row is the neighbour. */
interface Heading {
  /** `getComputedStyle(h3).textTransform`: `none`, DSH's sentence-case heading. */
  readonly transform: string
  /** `getComputedStyle(h3).fontWeight`: `500`, DSH's medium heading. */
  readonly weight: string
  /** The heading's `color` and the first row's under it: muted against the row's own. */
  readonly color: string
  readonly rowColor: string
  /** The heading's `font-size` and the first row's under it, in px: the heading is no larger (`sm` over `md` rows, both 13 px on a wide screen). */
  readonly size: number
  readonly rowSize: number
  /** Pixels between the bottom of the previous group's last row and the top of this heading. */
  readonly gapAbove: number
}

const heading = (page: Page, title: string) =>
  Effect.promise(() =>
    page.evaluate((group: string) => {
      const own = document.querySelector(`[data-settings-group="${group}"]`)
      if (own === null) return null
      const drawn = own.querySelector('h3')
      if (drawn === null) return null
      const previous = own.previousElementSibling
      if (previous === null) return null
      const rows = previous.querySelectorAll('[role="tab"]')
      const last = rows[rows.length - 1]
      if (last === undefined) return null
      const row = own.querySelector('[role="tab"]')
      if (row === null) return null
      const style = getComputedStyle(drawn)
      const rowStyle = getComputedStyle(row)
      const measured: Heading = {
        transform: style.textTransform,
        weight: style.fontWeight,
        color: style.color,
        rowColor: rowStyle.color,
        size: Number.parseFloat(style.fontSize),
        rowSize: Number.parseFloat(rowStyle.fontSize),
        gapAbove: drawn.getBoundingClientRect().top - last.getBoundingClientRect().bottom,
      }
      return measured
    }, title),
  )

/** The origin switch's rows against the Filter sections field below it: none of its wrapped rows may run under the field. */
const switchClear = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const group = document.querySelector('[role="group"][aria-label="Which sections"]')
      const filter = document.querySelector('#settings-sections-filter')
      if (group === null || filter === null) return null
      const rows = [...group.querySelectorAll('[data-settings-origin-filter]')]
      const filterTop = filter.getBoundingClientRect().top
      return {
        groupBottom: group.getBoundingClientRect().bottom,
        rowsBottom: Math.max(...rows.map(row => row.getBoundingClientRect().bottom)),
        filterTop,
      }
    }),
  )

/** Every General row with a description: its words' width against its own. */
const widths = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() =>
      [...document.querySelectorAll('[data-settings-section-panel="general"] li[data-key]')].flatMap(row => {
        const words = row.querySelector('[data-setting-description]')
        if (words === null) return []
        return [{ key: row.getAttribute('data-key') ?? '', row: row.getBoundingClientRect().width, words: words.getBoundingClientRect().width }]
      }),
    ),
  )

const touchViewports: ReadonlyArray<Viewport> = [
  { name: 'touch-desktop', width: 1280, height: 800, touch: true },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const headerControls = ['#settings-expand', '#settings-as-tab', 'button[aria-label="Close settings"]']

const light: Viewport = { name: 'desktop-light', width: 1280, height: 800, colorScheme: 'light' }
const lightPhone: Viewport = { name: 'phone-light', width: 390, height: 844, colorScheme: 'light', touch: true }

/** The Settings dialog's section list, drawn. */
const settingsList = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openSettings(page, viewport)
    yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).waitFor({ state: 'visible', timeout: 30_000 }))
  })

/** The Plugins section of the Settings dialog, drawn: its first plugin switch is in the page. */
const pluginsSection = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* settingsList(page, viewport)
    yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).click())
    yield* Effect.promise(() => page.locator('#plugin-toggle-threads').waitFor({ state: 'visible', timeout: 30_000 }))
  })

const box = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const found = await page.locator(selector).first().boundingBox()
    assert.isNotNull(found, selector)
    return found ?? { x: 0, y: 0, width: 0, height: 0 }
  })

/** The two switches over the plugin list keep their own height, with the tag chips on a row under them (owner round 28). */
const filtersKeepTheirHeight = (page: Page, limit: number) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator('#plugin-tags button').first().waitFor({ timeout: 30_000 }))
    const origin = yield* box(page, '#plugin-segments [aria-label="Where plugins come from"]')
    const status = yield* box(page, '#plugin-segments [aria-label="Plugin status"]')
    const tags = yield* box(page, '#plugin-tags')
    assert.isAtMost(Math.round(origin.height), limit, 'the origin switch keeps its own height')
    assert.isAtMost(Math.round(status.height), limit, 'the status switch keeps its own height')
    assert.isAtLeast(Math.round(tags.y), Math.round(Math.max(origin.y + origin.height, status.y + status.height)), 'the tags sit under the switches')
  })

/** General drawn, its settings counted. */
const general = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openSettings(page, viewport)
    yield* settingsTab(page, 'General')
    yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
  })

type Drawn = Effect.Success<ReturnType<typeof boxOf>>

/** A control is drawn whole when its box stays inside the box that holds it: none clipped by a scroll container. */
const isInside = (inner: Drawn, outer: Drawn, label: string) => {
  assert.isAtLeast(inner.x, outer.x - 1, `${label} starts inside the dialog, from the left`)
  assert.isAtMost(inner.x + inner.width, outer.x + outer.width + 1, `${label} ends inside the dialog, on the right`)
  assert.isAtLeast(inner.y, outer.y - 1, `${label} starts inside the dialog, from the top`)
  assert.isAtMost(inner.y + inner.height, outer.y + outer.height + 1, `${label} ends inside the dialog, at the bottom`)
}

/** The list's own island: the dialog's sections and a Settings tab's carry the same ids, and the island holds one. */
const list = '#settings-sections-island'

/** A row and its ⋯ as drawn: the row's `tab` box and its wrapper's box, the list's scroll, the popup's box. */
interface MenuBoxes {
  readonly tab: string
  readonly row: string
  readonly scrollTop: number
  readonly scrollHeight: number
  readonly menu: string
  /** A point inside the popup lands on the popup, not on something drawn over it (`false`: clipped or covered). */
  readonly menuOnScreen: boolean
  /** What that point lands on, so a red names what covers the popup. */
  readonly menuHit: string
}

const menuBoxes = (page: Page, section: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ list: root, value }) => {
        const box = (element: Element | null) => {
          if (element === null) return ''
          const rect = element.getBoundingClientRect()
          return [rect.x, rect.y, rect.width, rect.height].map(each => each.toFixed(1)).join(',')
        }
        const tab = document.querySelector(`${root} [data-settings-section="${value}"]`)
        const row = tab?.parentElement ?? null
        // The list's own scroll box: the nearest ancestor that scrolls.
        let scroller: Element | null = tab?.parentElement ?? null
        while (scroller !== null && !['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement
        const menu = document.querySelector(`${root} [data-settings-menu="${value}"]`)
        const at = menu?.getBoundingClientRect()
        const hit = at === undefined ? null : document.elementFromPoint(at.left + 8, at.top + 8)
        const measured: MenuBoxes = {
          tab: box(tab),
          row: box(row),
          scrollTop: scroller?.scrollTop ?? -1,
          scrollHeight: scroller?.scrollHeight ?? -1,
          menu: box(menu),
          menuOnScreen: hit !== null && menu !== null && (hit === menu || menu.contains(hit)),
          menuHit: hit === null ? 'nothing' : hit.outerHTML.slice(0, 300),
        }
        return measured
      },
      { list, value: section },
    ),
  )

/** The Settings tab in the layout, which the dialog's `Open as tab` opens. */
const tabPanel = '[data-settings-panel]'

const topOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .evaluate(element => element.getBoundingClientRect().top),
  )

/** A panel opened on a phone: no wider than the screen, and each of its `controls` a 44 px target. */
const fitsPhone = (options: { readonly page: Page; readonly panel: string; readonly controls: string; readonly count: number }) =>
  Effect.gen(function* () {
    const width = yield* Effect.promise(() => options.page.locator(options.panel).evaluate(element => element.getBoundingClientRect().width))
    assert.isAtMost(width, phone.width, `${options.panel} fits the phone`)
    const heights = yield* Effect.promise(() =>
      options.page.locator(options.controls).evaluateAll(elements => elements.map(element => element.getBoundingClientRect().height)),
    )
    assert.lengthOf(heights, options.count, options.controls)
    for (const height of heights) assert.isAtLeast(height, 44, `${options.controls} is a 44 px target`)
  })

const Created = Schema.Struct({ id: Schema.String })
const Proposals = Schema.Struct({ proposals: Schema.Array(Schema.Struct({ id: Schema.String })) })

/** The sizes the Settings drags are measured at, and the two lists a person orders by hand. */
const dragDesktop: Viewport = { name: 'desktop', width: 1280, height: 860, colorScheme: 'light' }
const dragPhone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }

/** The three actions the setting holds, in the order the list draws them. */
const bound = ['new-thread', 'search', 'inbox']
/** The order the first action lands in, below the second one. */
const swapped = ['search', 'new-thread', 'inbox']

const gripOf = (id: string) => `[data-quick-action-grip="${id}"]`
const rowOf = (id: string) => `[data-quick-action-row="${id}"]`

/** The title models the setting holds, in the order the list draws them, and the order the first one lands in. */
const titles = [
  { model: 'codex/gpt-6-sol', account: null, effort: null },
  { model: 'claude-code/opus', account: null, effort: null },
  { model: 'codex/small', account: null, effort: null },
]
/** The order the first title model lands in, after the last one. */
const titlesReordered = ['claude-code/opus', 'codex/small', 'codex/gpt-6-sol']
/** Settings › Plugins › Generated titles, its model list, and one row of it. */
const titlesSection = '[aria-label="Settings sections"] [data-settings-section="config:thread-titles"]'
const titlesControl = '[data-key="thread-titles.model"] [data-title-model-control="thread-titles.model"]'
const titleGripOf = (index: number) => `[data-title-model-grip="${String(index)}"]`
const titleRowOf = (index: number) => `[data-title-model-row="${String(index)}"]`
/**
 * A picture the title setting owns, in its plugin's artifacts: this file's session writes into `apps/web/artifacts`, and a
 * plugin's picture belongs with the plugin whose screen it shows.
 */
const titlePicture = (name: string) => `../../../plugins/thread-titles/artifacts/${name}`

/** A point on the page, and an element's box, as the browser reports them. */
interface Point {
  readonly x: number
  readonly y: number
}

/** A finger: press, move, release. */
interface Finger {
  readonly down: (at: Point) => Promise<void>
  readonly move: (at: Point) => Promise<void>
  readonly up: () => Promise<void>
}

/** The point at `across` and `down` of an element's box: `0.5, 0.5` is its middle. */
const pointIn = (page: Page, selector: string, across: number, down: number) =>
  Effect.map(boxOf(page, selector), box => ({ x: box.x + box.width * across, y: box.y + box.height * down }))

/** A finger, through Chromium's own touch events: the only way to send a touch *drag* (`apps/web/test/touch-dock.system.test.ts`). */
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
        await cdp.detach()
      },
    }
  })

/** A press at `from` carried to `to` in eight moves; `during` runs once the last move landed, before the release. */
const carry = <E, R>(page: Page, hand: Finger, from: Point, to: Point, during: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => hand.down(from))
    yield* settle(page)
    const steps = 8
    for (let step = 1; step <= steps; step += 1)
      yield* Effect.promise(() => hand.move({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }))
    yield* settle(page)
    yield* during
    yield* Effect.promise(() => hand.up())
  })

/**
 * A mouse press on `handle` carried to the point at `down` of `place`'s box, in eight moves: the handle's own hover
 * brings the row on screen and puts the pointer on it, so the place it goes is read after that.
 */
const mouseCarry = <E, R>(page: Page, handle: string, place: string, down: number, during: Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    yield* Effect.promise(() => page.locator(handle).first().hover())
    const at = yield* pointIn(page, place, 0.5, down)
    yield* Effect.promise(() => page.mouse.down())
    yield* settle(page)
    yield* Effect.promise(() => page.mouse.move(at.x, at.y, { steps: 8 }))
    yield* settle(page)
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

/** The bound actions, in the order the list draws them. */
const actionsOrderOf = (page: Page) =>
  Effect.promise(() => page.locator('[data-quick-action-row]').evaluateAll(rows => rows.map(row => row.getAttribute('data-quick-action-row') ?? '')))

/** Where a row's hairline starts and where its label does, both read from the row's own left edge. */
const hairlineOf = (page: Page, id: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const row = document.querySelector(selector)
      if (row === null) return null
      // The label, not the handle beside it: both name themselves with a tip.
      const label = row.querySelector('[data-tip]:not([data-quick-action-grip])')
      const box = row.getBoundingClientRect()
      return {
        line: Number.parseFloat(getComputedStyle(row, '::before').left),
        label: label === null ? -1 : Math.round(label.getBoundingClientRect().left - box.left),
      }
    }, rowOf(id)),
  )

/** What a row's hairline paints as: `none` while the drop line stands over it. */
const hairlineDisplay = (page: Page, id: string) =>
  Effect.promise(() =>
    page.evaluate(selector => {
      const row = document.querySelector(selector)
      return row === null ? null : getComputedStyle(row, '::before').display
    }, rowOf(id)),
  )

/** Whether a press at `at` reaches a handle of the list. */
const onHandle = (page: Page, at: Point) =>
  Effect.promise(() =>
    page.evaluate(({ x, y }) => {
      const hit = document.elementFromPoint(x, y)
      return hit !== null && hit.closest('[data-quick-action-grip]') !== null
    }, at),
  )

/** Settings › General, on the Phone topic that holds the quick actions. */
const openQuickActions = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openSettings(page, viewport)
    yield* settingsTab(page, 'General')
    yield* seeAttached(page, rowOf('new-thread'))
    yield* Effect.promise(() => page.locator('[data-quick-action-row]').first().scrollIntoViewIfNeeded())
  })

/** The title models, in the order the title setting draws them. */
const titlesOrderOf = (page: Page) =>
  Effect.promise(() => page.locator('[data-title-model-row]').evaluateAll(rows => rows.map(row => row.getAttribute('data-title-model-row-model') ?? '')))

/** Settings › Plugins › Generated titles, on the title model list's first row. */
const openTitleModels = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* openSettings(page, viewport)
    yield* seeAttached(page, titlesSection)
    yield* Effect.promise(() => page.locator(titlesSection).click())
    yield* seeAttached(page, titlesControl)
    yield* Effect.promise(() => page.locator(titleRowOf(0)).scrollIntoViewIfNeeded())
  })

describe('Settings, laid out', () => {
  // self-improve is off by default: the Improve case records friction, so the shared session turns it on.
  it.layer(SessionLayer({ script: '[]', env: { NOTRECODE_WEB_ENABLE: 'self-improve' } }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    describe('every section', () => {
      // The section list replaced a tab strip that hid 2 of 11 sections at 1280 px and 7 of 11 on a phone.
      it.effect.each([
        { name: 'every Settings section and its panel is whole inside the dialog', viewport: { name: 'desktop', width: 1280, height: 800 } satisfies Viewport },
        {
          name: 'on a phone every Settings section is whole inside the sheet, with 44 px rows and Back',
          viewport: phone,
        },
      ])(
        '$name',
        ({ viewport }: { readonly viewport: Viewport }) =>
          Effect.gen(function* () {
            const { open, pageErrors } = yield* DevSession
            const page = yield* open(viewport)
            const onPhone = viewport.touch === true
            yield* openSettings(page, viewport)
            const tabs = page.locator('[aria-label="Settings sections"] [role="tab"]')
            // The plugins' own sections arrive with the page's plugin UI.
            yield* Effect.promise(() => tabs.nth(8).waitFor({ timeout: 20_000 }))
            const sections = yield* Effect.promise(() =>
              tabs.evaluateAll(nodes =>
                nodes.map(node => ({ id: node.getAttribute('data-settings-section') ?? '', opensPage: node.querySelector('[data-settings-opens]') !== null })),
              ),
            )
            // Every section a view draws, and the first of the plugins' settings forms: the rest draw that same form.
            const firstForm = sections.findIndex(section => section.id.startsWith('config:'))
            const sheet = page.locator('[role="dialog"] [data-settings-expanded]')
            const frame = onPhone ? sheet : sheet.locator('..')
            // The dialog follows the shown section (a short body shrinks it), so it is measured beside each one.
            const inFrame = (selector: string, label: string) =>
              Effect.gen(function* () {
                const box = yield* boxOf(page, selector)
                const outer = yield* Effect.promise(() => frame.boundingBox())
                assert.isNotNull(outer, 'the dialog is drawn')
                isInside(box, outer, label)
              })
            const claims: Record<string, Exit.Exit<unknown>> = {}
            for (const [index, section] of sections.entries()) {
              if (section.id.startsWith('config:') && index !== firstForm) continue
              const row = `[aria-label="Settings sections"] [data-settings-section="${section.id}"]`
              yield* Effect.promise(() => page.locator(row).scrollIntoViewIfNeeded())
              claims[`${section.id} row`] = yield* Effect.exit(inFrame(row, `the ${section.id} row`))
              if (onPhone) claims[`${section.id} row, 44 px`] = yield* Effect.exit(areTouchTargets(page, row))
              if (section.opensPage) continue
              yield* Effect.promise(() => page.locator(row).click())
              claims[`${section.id} panel`] = yield* Effect.exit(
                inFrame(`#settings-section-panel[data-settings-section-panel="${section.id}"]`, `the ${section.id} panel`),
              )
              if (!onPhone) continue
              claims[`${section.id} Back`] = yield* Effect.exit(isSquareTarget(page, '#settings-section-back'))
              yield* Effect.promise(() => page.locator('#settings-section-back').click())
            }
            yield* everyClaim(claims)
            assert.deepStrictEqual(pageErrors, [])
            yield* Effect.promise(() => page.close())
          }),
        // Every section of Settings opened at two sizes.
        60_000,
      )
    })

    /**
     * Settings' header (`QA web 2026-11-29`, findings 1): the dialog's own close button is painted in the panel's corner by
     * the `Dialog` recipe (`position: absolute`), and the `Expand` / `Open as tab` row was right-aligned to the panel's
     * content edge underneath it. Measured on the running page at 1280 the close covered 14 px of `Open as tab`; at 390 it
     * covered 41 of its 44 px, so the control a person taps closed the dialog instead of moving Settings into the layout.
     *
     * The check is geometry, not a class name: the three controls must not overlap, and the one under the pointer must be the
     * one a person aimed at.
     */
    describe('header', () => {
      for (const viewport of viewports)
        it.effect(
          `keeps Expand, Open as tab and Close apart at ${viewport.width}px, and reaches the one aimed at`,
          () =>
            Effect.gen(function* () {
              const { open, pageErrors, paths } = yield* DevSession
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              yield* seeAttached(page, '#settings-as-tab')
              yield* seeSectionRow(page)
              yield* paths.shoot(page, `settings-${viewport.name}-01-dialog.png`)

              const expand = yield* header(page, '#settings-expand')
              const tab = yield* header(page, '#settings-as-tab')
              const close = yield* closeBox(page)
              assert.isNotNull(expand, 'Expand is drawn')
              assert.isNotNull(tab, 'Open as tab is drawn')
              assert.isNotNull(close, 'Close settings is drawn')
              if (expand === null || tab === null || close === null) return

              assert.isFalse(overlaps(tab.box, close), `Open as tab (${JSON.stringify(tab.box)}) does not sit under Close (${JSON.stringify(close)})`)
              assert.isFalse(overlaps(expand.box, close), 'Expand does not sit under Close')
              assert.isFalse(overlaps(expand.box, tab.box), 'Expand and Open as tab are side by side')
              assert.isTrue(tab.reached, 'a tap at the middle of Open as tab lands on Open as tab')
              assert.isTrue(expand.reached, 'a tap at the middle of Expand lands on Expand')
              assert.deepEqual(pageErrors, [])
              yield* Effect.promise(() => page.close())
            }),
          { timeout: 60_000 },
        )
    })

    /**
     * `QA web 2026-12-01`, finding 7: the phone sheet (`position: fixed`, `inset: 0`, `height: 100dvh`) was drawn from
     * the dialog's own padding box while the popup itself stayed a centred card, so the box a person and an assistive tool
     * read as the dialog measured 50 px tall at 390 and 1 270 px of content scrolled in a child. A dialog is the box that
     * holds its content: on a phone the popup is the full-screen sheet, and the sheet fills it.
     */
    describe('dialog box', () => {
      for (const viewport of viewports)
        it.effect(
          `holds its title and the shown part of Settings at ${viewport.width}px, and covers a phone's screen`,
          () =>
            Effect.gen(function* () {
              const { open, pageErrors, paths } = yield* DevSession
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              yield* seeAttached(page, '#settings-sections-island')
              // The list arrives with its rows: measuring before them would pass on a zero-height host.
              yield* seeVisible(page, '#settings-sections-island [role="tab"] >> nth=0')
              yield* paths.shoot(page, `settings-dialog-${viewport.name}.png`)

              const box = yield* dialogBox(page)
              assert.isNotNull(box.dialog, 'the dialog is drawn')
              assert.isNotNull(box.title, 'the title is drawn')
              assert.isNotNull(box.shown, 'the shown part of Settings is drawn')
              if (box.dialog === null || box.title === null || box.shown === null) return

              assert.isTrue(holds(box.dialog, box.title), `the dialog (${JSON.stringify(box.dialog)}) holds its title (${JSON.stringify(box.title)})`)
              assert.isTrue(holds(box.dialog, box.shown), `the dialog (${JSON.stringify(box.dialog)}) holds the shown part (${JSON.stringify(box.shown)})`)
              if (viewport.width >= 768) return
              assert.isAtMost(Math.abs(box.dialog.top), 1, `the dialog starts at the top of the screen, not at ${box.dialog.top}`)
              assert.isAtLeast(box.dialog.height, 800, `the dialog is the whole screen tall, not ${box.dialog.height}`)

              // Expand has nothing left to grow into on a phone: it stays the sheet, so the control never shrinks the
              // dialog a person is reading.
              yield* Effect.promise(() => page.locator('#settings-expand').click())
              yield* seeAttached(page, '[data-settings-expanded="true"]')
              yield* settle(page)
              const expanded = yield* dialogBox(page)
              assert.isNotNull(expanded.dialog, 'the expanded dialog is drawn')
              if (expanded.dialog === null) return
              assert.isAtMost(Math.abs(expanded.dialog.top), 1, `the expanded dialog starts at the top, not at ${expanded.dialog.top}`)
              assert.isAtMost(
                Math.abs(expanded.dialog.height - box.dialog.height),
                1,
                `Expand leaves the phone dialog the sheet it was (${expanded.dialog.height} px, not ${box.dialog.height})`,
              )
              yield* paths.shoot(page, `settings-dialog-${viewport.name}-expanded.png`)
              assert.deepEqual(pageErrors, [])
              yield* Effect.promise(() => page.close())
            }),
          { timeout: 60_000 },
        )
    })

    /** On a touch screen of any width the header's three controls fit a thumb. */
    describe('touch targets', () => {
      for (const viewport of touchViewports)
        it.effect(
          `Expand, Open as tab and Close are 44 px at ${viewport.name}`,
          () =>
            Effect.gen(function* () {
              const { open, pageErrors } = yield* DevSession
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              const small: Array<{ selector: string; width: number; height: number }> = []
              for (const selector of headerControls) {
                const box = yield* Effect.promise(() => page.locator(selector).first().boundingBox())
                assert.isNotNull(box, `${selector} is drawn`)
                if (box !== null && (box.width < 44 || box.height < 44)) small.push({ selector, width: box.width, height: box.height })
              }
              assert.deepStrictEqual(small, [], 'every Settings header control is a 44 px target')
              assert.deepStrictEqual(pageErrors, [])
              yield* Effect.promise(() => page.close())
            }),
          { timeout: 60_000 },
        )
    })

    /**
     * Settings' section list (`QA web 2026-12-01`, finding 8): a group heading is `aria-hidden` decoration over the rows, so
     * the only thing that makes it read as a heading is its shape. It differed from a row by `fg-subtle` and `xs` alone, and
     * the first row of the next group sat 4 px under the heading of the previous one: the list read as one flat column, and
     * a person could not tell "Agents & models" from the section under it.
     *
     * The check is what a person sees, not a class name. Since fa6801be4 rebuilt Settings like DSH's settings shell, a
     * heading is DSH's: sentence case (computed `text-transform` is `none`), medium weight (`font-weight` 500), muted and
     * no larger than the rows it names (its `color` and `font-size` against the row under it), and the space above a group is
     * wider than the gap between the rows inside it.
     */
    describe('section list', () => {
      for (const viewport of viewports)
        it.effect(
          `stands a group heading apart from the rows above it at ${viewport.width}px`,
          () =>
            Effect.gen(function* () {
              const { paths, open, pageErrors } = yield* DevSession
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              yield* seeAttached(page, '[data-settings-group="Agents & models"] h3')

              const agents = yield* heading(page, 'Agents & models')
              assert.isNotNull(agents, 'the Agents & models group draws a heading under the General group’s rows')
              if (agents === null) return

              // DSH's heading (fa6801be4, `groupTitle` in `plugins/config/src/ui/settings-sections-component.ts`): sentence case, medium, muted, sm.
              assert.strictEqual(agents.transform, 'none', 'the heading reads as DSH’s: sentence case')
              assert.strictEqual(agents.weight, '500', `the heading reads as DSH’s: medium (${agents.weight})`)
              assert.notStrictEqual(agents.color, agents.rowColor, `the heading is muted against its rows (${agents.color} on rows of ${agents.rowColor})`)
              assert.isAtMost(agents.size, agents.rowSize, `the heading is no larger than its rows (${agents.size}px against ${agents.rowSize}px)`)
              assert.isAtLeast(agents.gapAbove, 12, `a group starts at least 12 px under the previous group’s last row (${agents.gapAbove}px)`)

              const cleared = yield* switchClear(page)
              if (cleared !== null) {
                assert.isAtMost(
                  cleared.groupBottom,
                  cleared.filterTop + 1,
                  `the origin switch keeps the height its wrapped rows need before the filter field (${cleared.groupBottom}px against ${cleared.filterTop}px)`,
                )
                assert.isAtMost(
                  cleared.rowsBottom,
                  cleared.filterTop + 1,
                  `no All / NOTREcode / Plugins row runs under the Filter sections field (${cleared.rowsBottom}px against ${cleared.filterTop}px)`,
                )
              }

              yield* paths.shoot(page, `settings-nav-${viewport.name}.png`)
              assert.deepStrictEqual(pageErrors, [])
              yield* Effect.promise(() => page.close())
            }),
          60_000,
        )
    })

    /**
     * Settings rows give their words the row's width (owner, after r26): in the desktop dialog a 260 px control column left
     * the label and description a ~90 px column, a word or two per line. A row puts its control beside its words only when
     * the row has room for both, else under them, as VS Code's settings editor does. Screenshots under
     * `apps/web/artifacts/settings-row-width/` with `NOTRECODE_SCREENSHOTS=1`.
     */
    describe('rows', () => {
      it.effect(
        'a row keeps at least half its width for its label and description, at 1280 and 390',
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors } = yield* DevSession
            for (const viewport of viewports) {
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              yield* settingsTab(page, 'General')
              yield* seeAttached(page, '[data-settings-section-panel="general"] #config-count[aria-busy="false"]')
              yield* seeAttached(page, '[data-settings-section-panel="general"] li[data-key] [data-setting-description] >> nth=0')
              yield* Effect.promise(() => page.locator('[data-settings-section-panel="general"] li[data-key]').first().scrollIntoViewIfNeeded())
              yield* paths.shoot(page, `settings-row-width/${viewport.name}.png`)
              const rows = yield* widths(page)
              assert.isAbove(rows.length, 0, 'General draws rows with descriptions')
              for (const row of rows)
                assert.isAtLeast(Math.round(row.words), Math.round(row.row / 2), `${viewport.name} ${row.key}: words ${row.words} px of a ${row.row} px row`)
              yield* Effect.promise(() => page.close())
            }
            assert.deepStrictEqual(pageErrors, [])
          }),
        60_000,
      )
    })

    /**
     * Settings › Plugins on a phone (QA 2026-11-29, mobile web at 390 px, finding 1): the switch that turns a plugin off is
     * the only control for it — the row's own button opens the plugin's details — and it measured 24 × 24 px in a 60 px row,
     * so a thumb hit it only by luck. It is the kit switch now: a 44 × 44 target under a finger around its 32 × 18 track
     * (DESIGN.md, Phone 2: `phoneTargets`; golden rule 5).
     *
     * The section list also drew a group heading and then a section with the same words ("Plugins" twice), which read as a
     * duplicated row. Since fa6801be4 (Settings like DSH's settings shell) every group draws its heading, the Plugins group
     * included, so the list names the group once the way DSH does: one Plugins row a person can pick, and a heading that is
     * `aria-hidden` decoration, never a second row.
     *
     * Red-first: before the change the phone's `#plugin-toggle-threads` measured 24 × 24, and a tap 2 px inside its corner
     * missed it; `[data-settings-group="Plugins"] h3` was drawn (and is again since fa6801be4, as `aria-hidden` decoration).
     */
    describe('plugin switches', () => {
      it.effect(
        'gives each plugin switch a 44 px target, keeps the wide list as it was, names the group once, and keeps the filter switches compact over the tags',
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors } = yield* DevSession
            // A wide screen: the switch is a pointer target, no taller than the kit's 32 px row.
            const wide = yield* open(light)
            yield* pluginsSection(wide, light)
            yield* filtersKeepTheirHeight(wide, 40)
            const wideSwitch = yield* box(wide, '#plugin-toggle-threads')
            assert.isAtMost(Math.round(wideSwitch.height), 32, 'a pointer keeps the 32 px switch')
            yield* paths.shoot(wide, 'phone-plugins-00-desktop.png')
            yield* Effect.promise(() => wide.close())

            const page = yield* open(lightPhone)
            // One row reads "Plugins": the group's heading is decoration, hidden from the list a person or a reader walks.
            yield* settingsList(page, lightPhone)
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-settings-group="Plugins"] h3').count()),
              1,
              'the Plugins group draws its DSH heading',
            )
            assert.strictEqual(
              yield* Effect.promise(() => page.locator('[data-settings-group="Plugins"] h3[aria-hidden="true"]').count()),
              1,
              'the Plugins group’s heading is aria-hidden decoration, not a row',
            )
            assert.strictEqual(yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).count()), 1, 'one Plugins row')
            yield* paths.shoot(page, 'phone-plugins-01-list.png')
            yield* Effect.promise(() => page.getByRole('tab', { name: 'Plugins', exact: true }).click())
            yield* Effect.promise(() => page.locator('#plugin-toggle-threads').waitFor({ state: 'visible', timeout: 30_000 }))
            yield* filtersKeepTheirHeight(page, 52)
            const target = yield* box(page, '#plugin-toggle-threads')
            assert.isAtLeast(Math.round(target.width), 44, 'the switch is a 44 px target on a phone')
            assert.isAtLeast(Math.round(target.height), 44, 'the switch is a 44 px target on a phone')
            // The track keeps its size: the extra room is hit area, not a bigger control.
            const track = yield* box(page, '#plugin-toggle-threads > span')
            assert.isAtMost(Math.round(track.width), 32, 'the track itself stays 32 px')
            // The target is the whole box: a tap 4 px inside its corner toggles a plugin, which the old 24 px check would
            // have missed. `budgets` ships off, so the toggle has a direction to prove; `threads` is the built-in this measures.
            yield* Effect.promise(async () => {
              const toggle = page.locator('#plugin-toggle-budgets')
              const before = await page.locator('#plugin-toggle-budgets').getAttribute('aria-label')
              await toggle.click({ position: { x: 4, y: 4 } })
              await page.waitForFunction(
                (previous: string) => document.querySelector('#plugin-toggle-budgets')?.getAttribute('aria-label') !== previous,
                before ?? '',
                { timeout: 30_000 },
              )
              await toggle.click({ position: { x: 4, y: 4 } })
              await page.waitForFunction(
                (previous: string) => document.querySelector('#plugin-toggle-budgets')?.getAttribute('aria-label') === previous,
                before ?? '',
                { timeout: 30_000 },
              )
            })
            yield* paths.shoot(page, 'phone-plugins-02-phone.png')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
            yield* Effect.promise(() => page.close())
          }),
        60_000,
      )
    })

    describe('General', () => {
      it.effect(
        'its topics follow each other closely with About last, and a pressed Modified fills like the other toggles, on desktop and phone',
        () =>
          Effect.gen(function* () {
            const { open, pageErrors } = yield* DevSession
            for (const viewport of viewports) {
              const page = yield* open(viewport)
              yield* general(page, viewport)
              // One topic to the next is the column's own rhythm, not a 60 px hole (owner round 36, image 10), and About,
              // which nobody comes for, reads last.
              const topics = yield* Effect.promise(() =>
                page.evaluate(() =>
                  [...document.querySelectorAll('[data-settings-section-panel="general"] [data-general-topic]')].map(topic => {
                    const rect = topic.getBoundingClientRect()
                    return { title: topic.getAttribute('data-general-topic') ?? '', top: rect.top, bottom: rect.bottom }
                  }),
                ),
              )
              assert.strictEqual(topics.at(-1)?.title, 'About', `${viewport.name}: About reads last`)
              const own = topics.slice(0, -1)
              assert.isAbove(own.length, 2, `${viewport.name}: General draws its topics`)
              for (const [index, topic] of own.entries()) {
                const next = own[index + 1]
                if (next === undefined) continue
                const gap = next.top - topic.bottom
                assert.isAtLeast(gap, 0, `${viewport.name}: ${topic.title} runs under ${next.title}`)
                assert.isAtMost(gap, 32, `${viewport.name}: ${topic.title} to ${next.title} is ${gap}px`)
              }

              // Modified sits on the search's own surface until pressed, then takes the toggles' active fill (dogfood #16).
              const fills = () =>
                Effect.promise(() =>
                  page.evaluate(() => ({
                    search: getComputedStyle(document.querySelector('#config-search') ?? document.body).backgroundColor,
                    modified: getComputedStyle(document.querySelector('#config-modified') ?? document.body).backgroundColor,
                  })),
                )
              const resting = yield* fills()
              assert.strictEqual(resting.modified, resting.search, `${viewport.name}: unpressed Modified reads as part of the search row`)
              yield* Effect.promise(() => page.locator('#config-modified').click())
              yield* seeAttached(page, '#config-modified[aria-pressed="true"]')
              yield* Effect.promise(() => page.mouse.move(0, 0))
              // The same button stays across the press (owner round 13 item 12), so its fill eases in: wait for it to settle.
              yield* Effect.promise(() =>
                page.waitForFunction(
                  color => getComputedStyle(document.querySelector('#config-modified') ?? document.body).backgroundColor !== color,
                  resting.modified,
                  { timeout: 5_000 },
                ),
              )
              yield* Effect.promise(() => page.close())
            }
            assert.deepStrictEqual(pageErrors, [])
          }),
        60_000,
      )
    })

    /**
     * PP2 (owner round 14 image 3): opening a settings row's ⋯ moved the row a few px. The list drew the popup inside its
     * scrolling box, so the menu's own height joined what the list scrolls, every row shifted under the pointer, and at the
     * last rows the popup was cut off. A menu must not lay the list out: the row's box and the list's scrollable height are
     * the same before, while and after the menu opens, and a point inside the popup hits the popup.
     */
    describe('row menu', () => {
      for (const viewport of viewports)
        it.effect(
          `keeps the row's box and the list's scroll while its ⋯ menu opens and closes at ${viewport.width}px`,
          () =>
            Effect.gen(function* () {
              const { paths, open, pageErrors } = yield* DevSession
              const page = yield* open(viewport)
              yield* openSettings(page, viewport)
              yield* seeVisible(page, `${list} [data-settings-section="general"]`, 30_000)

              // The list's last row: the menu has no room under it, where a popup in the list's flow is clipped and grows it.
              const section = yield* Effect.promise(() =>
                page.evaluate(root => {
                  const rows = [...document.querySelectorAll(`${root} [data-settings-section]`)]
                  return rows.at(-1)?.getAttribute('data-settings-section') ?? ''
                }, list),
              )
              assert.notStrictEqual(section, '', 'the list draws its rows')
              const row = `${list} [data-settings-section="${section}"]`
              const more = `${list} [data-settings-more="${section}"]`
              const menu = `${list} [data-settings-menu="${section}"]`
              yield* Effect.promise(() => page.locator(row).scrollIntoViewIfNeeded())
              yield* Effect.promise(() => page.locator(row).hover())
              yield* settle(page)
              const before = yield* menuBoxes(page, section)

              yield* Effect.promise(() => page.locator(more).click())
              yield* seePlaced(page, menu)
              yield* settle(page)
              const opened = yield* menuBoxes(page, section)
              yield* paths.shoot(page, `polish/pp2-menu/settings-row-menu-${viewport.name}.png`)

              // A press outside the menu closes it: the layer over the page takes it, so it is a press on a point, not on an
              // element. The title is no row: since 7e698f402d0 a press on a phone's row also opens its section.
              const title = yield* Effect.promise(() => page.locator('#settings-title').boundingBox())
              assert.isNotNull(title, 'the title is drawn')
              if (title === null) return
              yield* Effect.promise(() => page.mouse.click(title.x + title.width / 2, title.y + title.height / 2))
              // The frame the menu lived in draws again: wait for the redrawn row, then read its box.
              yield* Effect.promise(async () => {
                await page.locator(menu).waitFor({ state: 'detached' })
                await page.locator(row).waitFor({ state: 'visible', timeout: 20_000 })
              })
              yield* settle(page)
              const after = yield* menuBoxes(page, section)

              assert.notStrictEqual(opened.menu, '', 'the menu is drawn while it is open')
              assert.isTrue(opened.menuOnScreen, `the popup is drawn where a person sees it (${opened.menu}), not under ${opened.menuHit}`)
              assert.strictEqual(opened.tab, before.tab, `the row stays put while its menu opens (${before.tab} → ${opened.tab})`)
              assert.strictEqual(opened.row, before.row, `the row's wrapper does not grow (${before.row} → ${opened.row})`)
              assert.strictEqual(
                opened.scrollHeight,
                before.scrollHeight,
                `the menu adds nothing to the list's scroll (${before.scrollHeight} → ${opened.scrollHeight})`,
              )
              assert.strictEqual(opened.scrollTop, before.scrollTop, 'opening the menu does not scroll the list')
              assert.strictEqual(after.tab, before.tab, `the row stays put after the menu closes (${before.tab} → ${after.tab})`)
              assert.strictEqual(after.row, before.row, `the row's wrapper keeps its box (${before.row} → ${after.row})`)
              assert.strictEqual(after.scrollHeight, before.scrollHeight, 'closing the menu leaves the list where it was')
              assert.deepStrictEqual(pageErrors, [])
              yield* Effect.promise(() => page.close())
            }),
          60_000,
        )
    })

    /**
     * Owner 2026-12-27: two Settings lists are put in order by hand, the phone's quick actions and the title models. Their
     * drags measure boxes and send touch events, so they live in the file that has a browser.
     */
    describe('lists put in order by hand', () => {
      it.effect(
        'Quick actions: a handle drags a bound action into another place, with a mouse and with a finger',
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors, invoke } = yield* DevSession
            yield* invoke('config.set', { key: 'web.quickActions', value: bound })

            const large = yield* open(dragDesktop)
            yield* openQuickActions(large, dragDesktop)
            assert.deepStrictEqual(yield* actionsOrderOf(large), bound, 'the setting holds the three actions in their order')
            // The hairline between rows still starts where the label does, with the handle and its gap in front of the mark.
            const desktopLine = yield* hairlineOf(large, 'search')
            assert.strictEqual(desktopLine?.line, desktopLine?.label, 'the hairline starts at the label')
            yield* paths.shoot(large, 'quick-actions-desktop.png')

            // A mouse carries the first action below the second: the line shows under that row, and Escape puts the press
            // down where it was — Settings stays open, and nothing is written.
            yield* mouseCarry(
              large,
              gripOf('new-thread'),
              rowOf('search'),
              0.75,
              Effect.gen(function* () {
                yield* seeAttached(large, `${rowOf('search')}[data-drop-edge="after"]`)
                yield* seeAttached(large, `${rowOf('new-thread')}[data-dragging]`)
                // The row after the line starts with a hairline of its own: it would paint over the line's lower pixel.
                assert.strictEqual(yield* hairlineDisplay(large, 'inbox'), 'none', 'the hairline under the line is hidden')
                yield* paths.shoot(large, 'quick-actions-drag-desktop.png')
                yield* pressKey(large, 'Escape')
              }),
            )
            yield* seeCount(large, '[data-quick-action-row][data-drop-edge], [data-quick-action-row][data-dragging]', 0)
            assert.notStrictEqual(yield* hairlineDisplay(large, 'inbox'), 'none', 'the hairline comes back with the line gone')
            assert.strictEqual(
              yield* Effect.promise(() => large.locator('[data-settings-dialog]').count()),
              1,
              'the drag took the Escape, so Settings stays open',
            )
            assert.deepStrictEqual(yield* actionsOrderOf(large), bound, 'the order is the one it was')

            // The same drag, let go: the first action lands second, and the setting is written.
            yield* mouseCarry(large, gripOf('new-thread'), rowOf('search'), 0.75, Effect.void)
            yield* seeAttached(large, `${rowOf('search')}:first-child`)
            assert.deepStrictEqual(yield* actionsOrderOf(large), swapped, 'the dragged action is second now')
            // Written, not only drawn: a reload reads the new order back.
            yield* Effect.promise(() => large.reload())
            yield* openQuickActions(large, dragDesktop)
            yield* seeAttached(large, `${rowOf('search')}:first-child`)
            assert.deepStrictEqual(yield* actionsOrderOf(large), swapped, 'the new order survives a reload')

            // The phone half starts from the stored order again: the desktop drag wrote the one above.
            yield* invoke('config.set', { key: 'web.quickActions', value: bound })
            const small = yield* open(dragPhone)
            yield* openQuickActions(small, dragPhone)
            assert.deepStrictEqual(yield* actionsOrderOf(small), bound, 'a phone draws the stored order too')
            // A phone's handle is wider, so the hairline starts further on, at the label all the same.
            const phoneLine = yield* hairlineOf(small, 'search')
            assert.strictEqual(phoneLine?.line, phoneLine?.label, 'the hairline starts at the label')
            yield* paths.shoot(small, 'quick-actions-phone.png')

            // The handle is a thumb's target, and it takes the thumb that lands a few pixels beside its box on either side.
            const grip = yield* boxOf(small, gripOf('new-thread'))
            assert.isAtLeast(grip.height, 44, 'a thumb hits the handle of a row')
            const middle = grip.y + grip.height / 2
            assert.isTrue(yield* onHandle(small, { x: grip.x - 5, y: middle }), 'the handle takes a thumb that lands short of it')
            assert.isTrue(yield* onHandle(small, { x: grip.x + grip.width + 5, y: middle }), 'the handle takes a thumb that lands just past it')

            // A finger on the label is not a drag: no row fades, and the order stays.
            const label = yield* pointIn(small, `${rowOf('new-thread')} [data-tip="New thread"]`, 0.5, 0.5)
            yield* carry(
              small,
              yield* finger(small),
              label,
              { x: label.x, y: label.y - 60 },
              Effect.gen(function* () {
                yield* seeCount(small, '[data-quick-action-row][data-dragging]', 0)
                assert.deepStrictEqual(yield* actionsOrderOf(small), bound, 'a finger on the label carries nothing')
              }),
            )
            assert.deepStrictEqual(yield* actionsOrderOf(small), bound, 'the order is still the one it was')

            // A finger on the handle, below the second row: the line shows there, and letting go writes the new order.
            yield* Effect.promise(() => small.locator(gripOf('new-thread')).scrollIntoViewIfNeeded())
            yield* carry(
              small,
              yield* finger(small),
              yield* pointIn(small, gripOf('new-thread'), 0.5, 0.5),
              yield* pointIn(small, rowOf('search'), 0.5, 0.75),
              Effect.gen(function* () {
                yield* seeAttached(small, `${rowOf('search')}[data-drop-edge="after"]`)
              }),
            )
            yield* seeAttached(small, `${rowOf('search')}:first-child`)
            assert.deepStrictEqual(yield* actionsOrderOf(small), swapped, 'a finger drags an action into another place too')

            assert.deepStrictEqual(pageErrors, [], 'no page or console error')

            yield* Effect.promise(() => large.close())
            yield* Effect.promise(() => small.close())
            // The home is the file's: the setting goes back to nothing, so whatever runs next reads its default.
            yield* invoke('config.unset', { key: 'web.quickActions' })
          }),
        60_000,
      )

      it.effect(
        'Title models: a grip drags a title model into another place, with a mouse and with a finger',
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors, invoke } = yield* DevSession
            yield* invoke('config.set', { key: 'thread-titles.model', value: titles })

            const large = yield* open(dragDesktop)
            yield* openTitleModels(large, dragDesktop)
            assert.deepStrictEqual(
              yield* titlesOrderOf(large),
              ['codex/gpt-6-sol', 'claude-code/opus', 'codex/small'],
              'the setting holds its three models in order',
            )
            // A mouse carries the first model below the last one: the line shows under that row.
            yield* mouseCarry(
              large,
              titleGripOf(0),
              titleRowOf(2),
              0.75,
              Effect.gen(function* () {
                yield* seeAttached(large, `${titleRowOf(2)}[data-drop-edge="after"]`)
                yield* seeAttached(large, `${titleRowOf(0)}[data-dragging]`)
                yield* paths.shoot(large, titlePicture('title-model-order-desktop.webp'))
              }),
            )
            yield* seeAttached(large, `${titleRowOf(2)}[data-title-model-row-model="codex/gpt-6-sol"]`)
            assert.deepStrictEqual(yield* titlesOrderOf(large), titlesReordered, 'the dragged model is last now')
            // Written, not only drawn: a reload reads the new order back.
            yield* Effect.promise(() => large.reload())
            yield* openTitleModels(large, dragDesktop)
            assert.deepStrictEqual(yield* titlesOrderOf(large), titlesReordered, 'the new order survives a reload')

            // The phone half starts from the stored order again: the desktop drag wrote the one above.
            yield* invoke('config.set', { key: 'thread-titles.model', value: titles })
            const small = yield* open(dragPhone)
            yield* openTitleModels(small, dragPhone)
            assert.deepStrictEqual(yield* titlesOrderOf(small), ['codex/gpt-6-sol', 'claude-code/opus', 'codex/small'], 'a phone draws the stored order too')

            // The grip is a thumb's target, and a finger on the row's name carries nothing.
            const grip = yield* boxOf(small, titleGripOf(0))
            assert.isAtLeast(grip.height, 44, 'a thumb hits the handle of a row')
            const name = yield* pointIn(small, `${titleRowOf(0)} [data-tip="codex/gpt-6-sol"]`, 0.5, 0.5)
            yield* carry(
              small,
              yield* finger(small),
              name,
              { x: name.x, y: name.y - 60 },
              Effect.gen(function* () {
                yield* seeCount(small, '[data-title-model-row][data-dragging]', 0)
                assert.deepStrictEqual(
                  yield* titlesOrderOf(small),
                  ['codex/gpt-6-sol', 'claude-code/opus', 'codex/small'],
                  'a finger on the name carries nothing',
                )
              }),
            )
            assert.deepStrictEqual(yield* titlesOrderOf(small), ['codex/gpt-6-sol', 'claude-code/opus', 'codex/small'], 'the order is still the one it was')

            // A finger on the grip, below the last row: the line shows there, and letting go writes the new order.
            yield* Effect.promise(() => small.locator(titleGripOf(0)).scrollIntoViewIfNeeded())
            yield* carry(
              small,
              yield* finger(small),
              yield* pointIn(small, titleGripOf(0), 0.5, 0.5),
              yield* pointIn(small, titleRowOf(2), 0.5, 0.75),
              Effect.gen(function* () {
                yield* seeAttached(small, `${titleRowOf(2)}[data-drop-edge="after"]`)
                yield* paths.shoot(small, titlePicture('title-model-order-phone.webp'))
              }),
            )
            yield* seeAttached(small, `${titleRowOf(2)}[data-title-model-row-model="codex/gpt-6-sol"]`)
            assert.deepStrictEqual(yield* titlesOrderOf(small), titlesReordered, 'a finger drags a title model into another place too')

            assert.deepStrictEqual(pageErrors, [], 'no page or console error')

            yield* Effect.promise(() => large.close())
            yield* Effect.promise(() => small.close())
            // The home is the file's: the setting goes back to nothing, so whatever runs next reads its default.
            yield* invoke('config.unset', { key: 'thread-titles.model' })
          }),
        60_000,
      )
    })

    /** Panels Settings opens elsewhere, on a phone. Their content and buttons are proved without a browser, next to each plugin. */
    describe('panels on a phone', () => {
      it.effect(
        'Triggers fits, its rows and an opened row’s switch are 44 px targets',
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, invoke } = yield* DevSession
            const created = yield* invoke('triggers.create', {
              name: 'nightly sweep',
              source: { type: 'timer', config: { after: '1h' } },
              action: { _tag: 'Invoke', operation: 'threads.list', input: {} },
            })
            const { id } = Schema.decodeUnknownSync(Created)(created)
            const page = yield* open(phone)
            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'triggers' } })
            yield* seeVisible(page, `[data-trigger-history="${id}"]`)
            yield* Effect.promise(() => page.locator(`[data-trigger-history="${id}"]`).click())
            yield* seeVisible(page, `[data-trigger-toggle="${id}"]`)
            yield* fitsPhone({ page, panel: '#triggers-panel', controls: `[data-trigger-history="${id}"], [data-trigger-toggle="${id}"]`, count: 2 })
            yield* Effect.promise(() => page.close())
            yield* invoke('triggers.remove', { id, confirm: true })
            assert.deepStrictEqual(pageErrors, [])
          }),
        60_000,
      )

      it.effect(
        'Improve fits, and Apply and Dismiss are 44 px targets',
        () =>
          Effect.gen(function* () {
            const { open, pageErrors, invoke } = yield* DevSession
            // Three events for one key: the default bar for a proposal.
            for (const _ of [1, 2, 3])
              yield* invoke('improve.record', {
                kind: 'failure',
                key: 'failure:shell.run:ToolFailed',
                excerpt: 'the build step failed again',
                operationId: 'shell.run',
              })
            yield* invoke('improve.review', {})
            const { proposals } = Schema.decodeUnknownSync(Proposals)(yield* invoke('improve.proposals', { status: 'open' }))
            const id = proposals[0]?.id ?? ''
            assert.notStrictEqual(id, '', 'the review raised a proposal')
            const page = yield* open(phone)
            yield* runPageCommand({ page, command: 'page.panel.open', input: { kind: 'improve' } })
            yield* seeVisible(page, `[data-proposal="${id}"] [data-proposal-action="dismiss"]`)
            yield* fitsPhone({ page, panel: '#improve-panel', controls: `[data-proposal="${id}"] [data-proposal-action]`, count: 2 })
            yield* Effect.promise(() => page.close())
            assert.deepStrictEqual(pageErrors, [])
          }),
        60_000,
      )
    })

    /**
     * Settings to DSH's (owner round 13 items 10, 11, 14), in its tab: a plugin's group folds from its whole head, each
     * heading's glyphs take their own tone, and the section's head and the list's switch stay put while their column scrolls.
     */
    describe('Settings tab', () => {
      it.effect(
        'a group folds from its whole head, heads stay while columns scroll, and each heading has its tone',
        () =>
          Effect.gen(function* () {
            const { paths, open, pageErrors } = yield* DevSession
            const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
            const page = yield* open(desktop)
            yield* openSettings(page, desktop)
            yield* Effect.promise(() => page.locator('#settings-as-tab').click())
            yield* seeVisible(page, `${tabPanel} [data-settings-section="general"]`, 20_000)
            yield* Effect.promise(() => page.locator(`${tabPanel} [data-settings-section="general"]`).click())

            const toggle = `${tabPanel} #config-group-runtime`
            yield* seeVisible(page, toggle, 20_000)
            const head = yield* Effect.promise(() =>
              page.locator(toggle).evaluate(button => ({
                button: button.getBoundingClientRect().width,
                group: button.closest('[data-plugin]')?.getBoundingClientRect().width ?? Number.POSITIVE_INFINITY,
              })),
            )
            assert.isAtLeast(head.button, head.group - 1, 'the whole head is the hit area')
            yield* Effect.promise(() => page.locator(toggle).click())
            yield* seeAttached(page, `${toggle}[aria-expanded="true"]`)

            // The head stays at the panel's top while the settings scroll under it.
            yield* Effect.promise(() => page.locator(`${tabPanel} #settings-section-panel`).evaluate(element => element.scrollBy(0, 800)))
            yield* Effect.promise(() =>
              page.waitForFunction(selector => (document.querySelector(selector)?.scrollTop ?? 0) > 200, `${tabPanel} #settings-section-panel`),
            )
            const panelTop = yield* topOf(page, `${tabPanel} #settings-section-panel`)
            assert.isAtMost(Math.abs((yield* topOf(page, `${tabPanel} [data-settings-head]`)) - panelTop), 1, 'the head sticks to the panel’s top')
            yield* seeVisible(page, `${tabPanel} #config-search`)
            yield* paths.shoot(page, 'settings-r13/settings-desktop-03-scrolled.png')

            // Each heading's glyphs take its own tone; the list scrolls under the fixed origin switch.
            const tones = yield* Effect.promise(() =>
              page.locator(`${tabPanel} [data-settings-group]`).evaluateAll(groups =>
                groups.map(group => {
                  const glyph = group.querySelector('[data-settings-section] [aria-hidden="true"]')
                  return glyph === null ? '' : getComputedStyle(glyph).backgroundColor
                }),
              ),
            )
            assert.isAbove(new Set(tones.filter(tone => tone !== '')).size, 2, `headings wear different tones: ${tones.join(', ')}`)
            const switchBefore = yield* topOf(page, `${tabPanel} [aria-label="Which sections"]`)
            const scrolled = yield* Effect.promise(() =>
              page.locator(`${tabPanel} [role="tablist"][aria-label="Settings sections"]`).evaluate(tabs => {
                tabs.parentElement?.scrollBy(0, 400)
                return tabs.parentElement?.scrollTop ?? 0
              }),
            )
            assert.isAbove(scrolled, 0, 'the list scrolled')
            assert.strictEqual(yield* topOf(page, `${tabPanel} [aria-label="Which sections"]`), switchBefore, 'the origin switch stays while the list scrolls')
            assert.deepStrictEqual(pageErrors, [])
            yield* Effect.promise(() => page.close())
          }),
        60_000,
      )
    })
  })
})
