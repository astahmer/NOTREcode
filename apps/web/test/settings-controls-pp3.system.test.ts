import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, FileSystem } from 'effect'
import { fill, openSettings, pressKey, seeAttached, seeCount, seeGone, settingsTab, type Viewport } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { LiveSession, LiveSessionLayer } from './fixtures/live-app.ts'

/**
 * PP3 (owner round 14 image 5): Settings › MCP servers drew its choices as empty selects, its group fields as raw keys
 * and its lists of words as "None / Add". On the real app, a fresh home: Caller writes is a segmented control reading
 * Default, Surface's fields read as words, a pick saves and reads back, and a word typed in the servers whose read tools are exposed becomes a token.
 *
 * Owner round 36 (images 10–12), on the same home: a search folds a plugin that is off under its name with Enable, and a
 * wide screen's section column has a filter of its own. General's compact About is measured in `settings-boxes.system.test.ts`.
 * Its Phone › Quick actions list is ordered by hand too: a row's handle drags it, with a mouse and with a finger.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 900 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

const dir = 'polish/pp3'

const desktop: Viewport = { name: 'desktop', width: 1280, height: 860, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'dark', touch: true }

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

/** Two animation frames: the view a press redraws is read after the browser has drawn it. */
const frame = (page: Page) =>
  Effect.promise(() => page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())))))

/** An element's box on screen; one that is gone says which selector left. */
const boxOf = (page: Page, selector: string) =>
  Effect.promise(() =>
    page
      .locator(selector)
      .first()
      .boundingBox()
      .then(box => {
        if (box === null) throw new Error(`${selector} has no box on screen`)
        return box
      }),
  )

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
    yield* frame(page)
    const steps = 8
    for (let step = 1; step <= steps; step += 1)
      yield* Effect.promise(() => hand.move({ x: from.x + ((to.x - from.x) * step) / steps, y: from.y + ((to.y - from.y) * step) / steps }))
    yield* frame(page)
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
    yield* frame(page)
    yield* Effect.promise(() => page.mouse.move(at.x, at.y, { steps: 8 }))
    yield* frame(page)
    yield* during
    yield* Effect.promise(() => page.mouse.up())
  })

/** The bound actions, in the order the list draws them. */
const orderOf = (page: Page) =>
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

describe('Settings of a fresh home', () => {
  it.layer(LiveSessionLayer({ script: '[]' }), { excludeTestServices: true, timeout: '90 seconds' })(it => {
    it.effect(
      'a search folds a plugin that is off, and a wide section column filters, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* LiveSession
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'General')
            yield* seeAttached(page, '#general-about')
            yield* paths.shoot(page, `settings-r36-${viewport.name}-01-general.png`)

            yield* fill(page, '#config-search', 'secret vaults')
            yield* seeAttached(page, '[data-plugin-off="secret-vaults"]')
            assert.strictEqual(yield* Effect.promise(() => page.locator('[data-plugin="secret-vaults"] li[data-key]').count()), 0)
            yield* paths.shoot(page, `settings-r36-${viewport.name}-02-search-off.png`)
            yield* fill(page, '#config-search', '')

            if (viewport.name === 'phone') {
              // A phone keeps the one search above the list: a second field over it would repeat it.
              yield* Effect.promise(() => page.locator('#settings-section-back').click())
              yield* seeAttached(page, '#settings-sections-island [data-settings-section="plugin:usage"]')
              assert.strictEqual(yield* Effect.promise(() => page.locator('#settings-sections-filter').count()), 0)
            } else {
              yield* fill(page, '#settings-sections-filter', 'usag')
              yield* seeAttached(page, '#settings-sections-island [data-settings-section="plugin:usage"]')
              yield* seeGone(page, '#settings-sections-island [data-settings-section="general"]')
              assert.isAtMost(yield* Effect.promise(() => page.locator('[data-settings-section]').count()), 3)
            }
            yield* paths.shoot(page, `settings-r36-${viewport.name}-03-section-filter.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )

    it.effect(
      'MCP servers: segmented choices, named fields and a token list save on the real app, on desktop and phone',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* LiveSession
          if (globalThis.process?.env.NOTRECODE_SCREENSHOTS === '1')
            yield* (yield* FileSystem.FileSystem).makeDirectory(`${paths.artifacts}/${dir}`, { recursive: true })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            yield* openSettings(page, viewport)
            yield* settingsTab(page, 'MCP servers')
            const dialog = page.getByRole('dialog')
            const writes = dialog.locator('[data-key="mcp.callerWrites"]')
            yield* Effect.promise(() => writes.waitFor({ timeout: 30_000 }))
            // Never an empty ▾: an unset choice of two is a segmented control with Default pressed.
            assert.deepStrictEqual(yield* Effect.promise(() => writes.locator('[data-setting-option]').allTextContents()), ['Default', 'Ask', 'Guards'])
            assert.strictEqual(yield* Effect.promise(() => writes.getByRole('button', { name: 'Default' }).getAttribute('aria-pressed')), 'true')

            yield* Effect.promise(() => writes.scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-00-caller-writes.png`)

            const surface = dialog.locator('[data-key="mcp.surface"]')
            yield* Effect.promise(() => surface.scrollIntoViewIfNeeded())
            assert.strictEqual(yield* Effect.promise(() => surface.locator('label[data-tip="maxTools"]').innerText()), 'Max tools')
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-01.png`)

            // A pick saves the whole setting and the form reads it back.
            // Four choices with Progressive among them would wrap as segments: Mode is a select that reads Default.
            const mode = surface.locator('[data-select-field="setting-mcp-surface--mode"]')
            yield* Effect.promise(() => mode.click())
            yield* Effect.promise(() => page.locator('[data-select-option="setting-mcp-surface--mode"][data-value="flat"]').click())
            yield* Effect.promise(() => mode.filter({ hasText: 'Flat' }).waitFor({ timeout: 10_000 }))

            // A list with no known values takes typed words: Enter makes one a token and empties the field.
            const word = `server-${viewport.name}`
            const list = dialog.locator('[data-key="mcp.exposeReadToolsFrom"]')
            const entry = list.locator('input')
            yield* Effect.promise(() => entry.fill(word))
            yield* Effect.promise(() => entry.press('Enter'))
            yield* Effect.promise(() => list.locator(`[data-setting-token="${word}"]`).waitFor({ timeout: 10_000 }))
            assert.strictEqual(yield* Effect.promise(() => entry.inputValue()), '')
            yield* Effect.promise(() => surface.scrollIntoViewIfNeeded())
            yield* paths.shoot(page, `${dir}/settings-mcp-controls-${viewport.name}-02-edited.png`)
            yield* Effect.promise(() => page.close())
          }
          assert.deepStrictEqual(pageErrors, [])
        }),
      liveTimeout,
    )

    it.effect(
      'Quick actions: a handle drags a bound action into another place, with a mouse and with a finger',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* LiveSession
          yield* invoke('config.set', { key: 'web.quickActions', value: bound })

          const large = yield* open(desktop)
          yield* openQuickActions(large, desktop)
          assert.deepStrictEqual(yield* orderOf(large), bound, 'the setting holds the three actions in their order')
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
          assert.deepStrictEqual(yield* orderOf(large), bound, 'the order is the one it was')

          // The same drag, let go: the first action lands second, and the setting is written.
          yield* mouseCarry(large, gripOf('new-thread'), rowOf('search'), 0.75, Effect.void)
          yield* seeAttached(large, `${rowOf('search')}:first-child`)
          assert.deepStrictEqual(yield* orderOf(large), swapped, 'the dragged action is second now')
          // Written, not only drawn: a reload reads the new order back.
          yield* Effect.promise(() => large.reload())
          yield* openQuickActions(large, desktop)
          yield* seeAttached(large, `${rowOf('search')}:first-child`)
          assert.deepStrictEqual(yield* orderOf(large), swapped, 'the new order survives a reload')

          // The phone half starts from the stored order again: the desktop drag wrote the one above.
          yield* invoke('config.set', { key: 'web.quickActions', value: bound })
          const small = yield* open(phone)
          yield* openQuickActions(small, phone)
          assert.deepStrictEqual(yield* orderOf(small), bound, 'a phone draws the stored order too')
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
              assert.deepStrictEqual(yield* orderOf(small), bound, 'a finger on the label carries nothing')
            }),
          )
          assert.deepStrictEqual(yield* orderOf(small), bound, 'the order is still the one it was')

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
          assert.deepStrictEqual(yield* orderOf(small), swapped, 'a finger drags an action into another place too')

          assert.deepStrictEqual(pageErrors, [], 'no page or console error')

          yield* Effect.promise(() => large.close())
          yield* Effect.promise(() => small.close())
          // The home is the file's: the setting goes back to nothing, so whatever runs next reads its default.
          yield* invoke('config.unset', { key: 'web.quickActions' })
        }),
      liveTimeout,
    )

    // Owner 2026-12-27: the title models read in order, so a person puts them in that order by dragging a row, as the
    // agent editor's models are.
    it.effect(
      'Title models: a grip drags a title model into another place, with a mouse and with a finger',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors, invoke } = yield* LiveSession
          yield* invoke('config.set', { key: 'thread-titles.model', value: titles })

          const large = yield* open(desktop)
          yield* openTitleModels(large, desktop)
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
          yield* openTitleModels(large, desktop)
          assert.deepStrictEqual(yield* titlesOrderOf(large), titlesReordered, 'the new order survives a reload')

          // The phone half starts from the stored order again: the desktop drag wrote the one above.
          yield* invoke('config.set', { key: 'thread-titles.model', value: titles })
          const small = yield* open(phone)
          yield* openTitleModels(small, phone)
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
      liveTimeout,
    )
  })
})
