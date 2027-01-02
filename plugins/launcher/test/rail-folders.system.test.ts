import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, platform, pressKey, seeAttached, seeGone, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Rail folders (owner round 11): a rail icon dropped on another's centre makes a folder (iOS), named after its first view
 * and renamed in place; it opens as a popover of its views, and a view dragged back onto the rail leaves it, which
 * dissolves the folder at one view. Organize rail hides and shows a view; the rail's + opens a compact list of views
 * (a sheet on a phone) whose pick lands on the rail.
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }
const phone: Viewport = { name: 'phone', width: 390, height: 844, colorScheme: 'light', touch: true }
const modKey = globalThis.process?.platform === 'darwin' ? 'Meta' : 'Control'

const railItem = (title: string) => `[data-wb-rail="left"] [data-wb-rail-item][data-tip="${title}"]`

const centerOf = (page: Page, selector: string) =>
  Effect.promise(async () => {
    const box = await page.locator(selector).first().boundingBox()
    if (box === null) throw new Error(`${selector} is not drawn`)
    return { x: box.x + box.width / 2, y: box.y + box.height / 2, top: box.y }
  })

/**
 * A pointer drag as a person does it: press, move in steps past the drag threshold, hold over the target until the page
 * shows where the drop lands (`shown`), release.
 */
const drag = (page: Page, from: { readonly x: number; readonly y: number }, to: { readonly x: number; readonly y: number }, shown: string) =>
  Effect.promise(async () => {
    await page.mouse.move(from.x, from.y)
    await page.mouse.down()
    await page.mouse.move(from.x + 8, from.y + 8, { steps: 4 })
    await page.mouse.move(to.x, to.y, { steps: 12 })
    await page.locator(shown).first().waitFor({ state: 'attached', timeout: 10_000 })
    await page.mouse.up()
  })

/** Runs a palette row found by typing `query` (rows listed only for a query, as Organize rail's). */
const runPalette = (page: Page, query: string, value: string) =>
  Effect.gen(function* () {
    yield* pressKey(page, `${modKey}+k`)
    yield* seeVisible(page, '#palette-input', 20_000)
    yield* fill(page, '#palette-input', query)
    const row = `#palette-list [data-value="${value}"]`
    yield* seeVisible(page, row, 20_000)
    yield* Effect.promise(() => page.locator(row).first().click())
  })

describe('rail folders', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'folds an icon dropped on another into a folder, renames and opens it, dissolves it when a view is dragged out; Organize hides a view; + adds one',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', {
            env: { NOTRECODE_WEB_ENABLE: 'tracing' },
            artifacts: new URL('../artifacts', import.meta.url).pathname,
          })
          const page = yield* open(desktop)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          yield* seeVisible(page, railItem('Usage'), 30_000)
          yield* seeVisible(page, railItem('Traces'))

          // Usage held over Traces' centre and released: a folder of the two, named after Traces (its first view).
          yield* drag(
            page,
            yield* centerOf(page, railItem('Usage')),
            yield* centerOf(page, railItem('Traces')),
            `${railItem('Traces')}[data-fold-target="true"]`,
          )
          const tile = '[data-wb-rail="left"] [data-wb-rail-folder]'
          yield* seeVisible(page, tile, 10_000)
          yield* seeGone(page, railItem('Usage'))
          assert.strictEqual(yield* Effect.promise(() => page.locator(`${tile} [data-wb-folder-label]`).innerText()), 'Traces')
          yield* paths.shoot(page, 'rail-folders/desktop-01-folder.png')

          // A double click opens it with its name field focused: type, Enter.
          yield* Effect.promise(() => page.locator(tile).dblclick())
          const name = '[data-wb-folder-popover] [data-wb-folder-name]'
          yield* seeVisible(page, name, 10_000)
          yield* Effect.promise(() => page.locator(name).fill('Readouts'))
          yield* pressKey(page, 'Enter')
          yield* Effect.promise(() => page.locator(`${tile} [data-wb-folder-label]`, { hasText: 'Readouts' }).waitFor({ timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-folder-popover] [data-wb-folder-view]').count()), 2)
          yield* paths.shoot(page, 'rail-folders/desktop-02-open.png')

          // Usage dragged out of the popover onto the rail, above Threads: it leaves, and a folder of one dissolves.
          const threads = yield* centerOf(page, railItem('Threads'))
          const usage = yield* centerOf(page, '[data-wb-folder-popover] [data-wb-folder-view]:nth-child(2)')
          yield* drag(page, usage, { x: threads.x, y: threads.top + 3 }, `${railItem('Threads')}[data-insert="before"]`)
          yield* seeGone(page, tile)
          yield* seeVisible(page, railItem('Usage'))
          yield* seeVisible(page, railItem('Traces'))

          // Organize rail (palette): Usage's switch hides it from the rail, and shows it again.
          yield* runPalette(page, 'Organize rail', 'action:rail.organize')
          const usageSwitch = '[data-rail-organize] [data-rail-show][aria-label="Show Usage on the rail"]'
          yield* seeVisible(page, usageSwitch, 30_000)
          yield* Effect.promise(() => page.locator(usageSwitch).click())
          yield* seeGone(page, railItem('Usage'))
          assert.strictEqual(yield* Effect.promise(() => page.locator(usageSwitch).getAttribute('aria-checked')), 'false')
          yield* paths.shoot(page, 'rail-folders/desktop-03-organize.png')
          yield* Effect.promise(() => page.locator(usageSwitch).click())
          yield* seeVisible(page, railItem('Usage'))

          // The rail +: a compact list beside it, not a new tab; a pick lands as the rail's last item.
          const before = yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item]').count())
          yield* Effect.promise(() => page.locator('[data-wb-rail-add="left"]').click())
          yield* seeVisible(page, '[data-wb-rail-add-popover="left"] [data-wb-rail-add-kind] >> nth=0', 30_000)
          yield* paths.shoot(page, 'rail-folders/desktop-04-add.png')
          yield* fill(page, '[data-wb-rail-add-search="left"]', 'sett')
          const pick = '[data-wb-rail-add-popover="left"] [data-wb-rail-add-kind="settings"]'
          yield* seeVisible(page, pick, 10_000)
          yield* Effect.promise(() => page.locator(pick).click())
          yield* seeVisible(page, railItem('Settings'), 10_000)
          assert.strictEqual(yield* Effect.promise(() => page.locator('[data-wb-rail="left"] [data-wb-rail-item]').count()), before + 1)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      180_000,
    )

    it.effect(
      'on a phone the + is a bottom sheet of 44 px rows, and Organize rail keeps 44 px rows',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession('[]', { artifacts: new URL('../artifacts', import.meta.url).pathname })
          const page = yield* open(phone)
          yield* seeAttached(page, '#connection[data-status="connected"]')
          // A phone's views are its Search screen's tiles.
          yield* seeVisible(page, '#phone-nav-search', 30_000)
          yield* Effect.promise(() => page.locator('#phone-nav-search').click())
          const sheet = '#search-screen'
          yield* seeVisible(page, `${sheet} [data-wb-tile] >> nth=0`, 30_000)
          const box = yield* Effect.promise(() => page.locator(sheet).boundingBox())
          assert.isNotNull(box)
          assert.strictEqual(Math.round(box?.width ?? 0), phone.width, 'full width')
          const bar = yield* Effect.promise(() => page.locator('#phone-nav').boundingBox())
          assert.approximately((box?.y ?? 0) + (box?.height ?? 0), bar?.y ?? 0, 1, 'down to the bottom bar')
          const rows = yield* Effect.promise(() =>
            page.locator(`${sheet} [data-wb-tile]:visible`).evaluateAll(items => items.map(item => item.getBoundingClientRect().height)),
          )
          assert.isAtLeast(Math.min(...rows), 44)
          yield* paths.shoot(page, 'rail-folders/phone-01-add.png')
          yield* pressKey(page, 'Escape')
          yield* runPalette(page, 'Organize rail', 'action:rail.organize')
          yield* seeVisible(page, '[data-rail-organize] [data-rail-row] >> nth=0', 30_000)
          const heights = yield* Effect.promise(() =>
            page.locator('[data-rail-organize] [data-rail-row]').evaluateAll(items => items.map(item => item.getBoundingClientRect().height)),
          )
          assert.isAtLeast(Math.min(...heights), 44)
          yield* paths.shoot(page, 'rail-folders/phone-02-organize.png')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})
