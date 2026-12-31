import { assert, describe, it } from '@effect/vitest'
import { jj } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, FileSystem, Path, Schema } from 'effect'
import {
  desktop,
  fill,
  listOption,
  notreCli,
  openRowMenu,
  openSession,
  openStatus,
  openThreads,
  phone,
  platform,
  press,
  pressKey,
  seeText,
  seeVisible,
  type Viewport,
  waitStep,
} from '@notrecode/web-testing'
import { clickOn, door, isTouchTarget, makeProject, openOnPhone, openThreadId } from './fixtures/boxes.ts'

/**
 * The sizes and places of what a thread with work to land draws, whose content is checked in the test process
 * (`turn-land`, `thread-row-purge`, `dock-r33` and `context-column`): only a real browser lays them out. A width shows the
 * thread's context column or its one-line strip, never both, and a fact's label sits on its value's baseline, its icon
 * level with its words, also on a phone where the line of a fact that opens something is 44 px high; the facts of a card
 * are evenly spaced, and its main verb's icon has the ink of its button. A card's
 * places menu opens in the top layer, every row whole and on top: the card and the column clipped its left half while it
 * hung off the chevron in place. The Landing card is the one whose action still has places. On a phone the turn's Land and
 * the purge question are 44 px targets inside the screen. The other views' boxes are in `answer-boxes`, so two workers can
 * share them.
 */

const landScript = [{ text: ['Hi.'] }, { text: ['Done: the app is ready.'] }]

/** A card nobody opened stays on its one line, its facts and places with it: this opens it, unless the device kept it open. */
const openCard = (page: Page, card: string) =>
  Effect.gen(function* () {
    const head = page.locator(`${card} [data-part="context-card-head"]`)
    yield* waitStep({ page, step: `${card} is drawn`, locator: head, state: 'visible' })
    if ((yield* Effect.promise(() => head.getAttribute('aria-expanded'))) === 'false') yield* Effect.promise(() => head.click())
  })

const placesMenu = '[role="menu"][aria-label="Open Landing queue in"]'

/**
 * Each row of the places menu: whole inside the window, and what the page draws at its corners and centre is the row
 * itself (an ancestor that clips it, or a card drawn over it, answers something else there).
 */
const measureRows = (menu: string) => {
  const rows = [...document.querySelectorAll(`${menu} [role="menuitem"]`)]
  return rows.map(row => {
    const box = row.getBoundingClientRect()
    const inset = 3
    const points = [
      [box.left + inset, box.top + box.height / 2],
      [box.left + box.width / 2, box.top + box.height / 2],
      [box.right - inset, box.top + box.height / 2],
    ] as const
    return {
      label: row.textContent?.trim() ?? '',
      height: box.height,
      inside: box.width > 0 && box.left >= 0 && box.top >= 0 && box.right <= window.innerWidth && box.bottom <= window.innerHeight,
      covered: points.flatMap(([x, y]) => {
        const hit = document.elementFromPoint(x, y)
        return hit !== null && (hit === row || row.contains(hit))
          ? []
          : [
              `${Math.round(x)},${Math.round(y)} box ${JSON.stringify(box)}: ${document
                .elementsFromPoint(x, y)
                .slice(0, 5)
                .map(
                  each =>
                    `${each.tagName} ${[...each.attributes]
                      .map(a => `${a.name}=${a.value.slice(0, 40)}`)
                      .join(' ')
                      .slice(0, 200)} pe=${getComputedStyle(each).pointerEvents}`,
                )
                .join(' | ')}`,
            ]
      }),
    }
  })
}

/** The rows once the menu settled where it goes (it is placed a frame after it opens), or as they stand after 5 s. */
const placeRows = (page: Page) =>
  Effect.promise(async () => {
    // The same measure as an expression the page evaluates each frame: Playwright sends a function's source, not its closure.
    const settled = `((rows) => rows.length > 0 && rows.every(row => row.inside && row.covered.length === 0))((${measureRows.toString()})(${JSON.stringify(placesMenu)}))`
    await page.waitForFunction(settled, undefined, { timeout: 5_000 }).catch(() => undefined)
    return page.evaluate(measureRows, placesMenu)
  })

const assertPlaceRows = (page: Page, viewport: Viewport) =>
  Effect.gen(function* () {
    yield* waitStep({ page, step: 'the places menu opens', locator: page.locator(`${placesMenu} [role="menuitem"]`).last(), state: 'visible' })
    const rows = yield* placeRows(page)
    assert.isAtLeast(rows.length, 5, 'every place and the reset row')
    for (const row of rows) {
      assert.isTrue(row.inside, `${viewport.name}: "${row.label}" sits inside the window`)
      assert.deepStrictEqual(row.covered, [], `${viewport.name}: "${row.label}" is drawn whole, not clipped or covered`)
      if (viewport.touch === true) assert.isAtLeast(Math.round(row.height), 44, `${viewport.name}: "${row.label}" is a 44 px target`)
    }
  })

const visible = (page: Page, selector: string) =>
  Effect.promise(() => page.evaluate(query => [...document.querySelectorAll(query)].some(element => element.getClientRects().length > 0), selector))

/** How far each fact's value words sit below its label's baseline, in CSS pixels. */
const factBaselineGaps = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(query => {
      const baselineOf = (node: Element) => {
        const probe = document.createElement('span')
        probe.style.cssText = 'display:inline-block;width:0;height:0'
        node.append(probe)
        const at = probe.getBoundingClientRect().top
        probe.remove()
        return at
      }
      return [...document.querySelectorAll(`${query} [data-context-fact]`)].map(fact => {
        const label = fact.firstElementChild
        const words = fact.querySelector('[data-context-fact-value] > span:last-child')
        return label === null || words === null ? Number.NaN : baselineOf(words) - baselineOf(label)
      })
    }, selector),
  )

/** How far each fact's icon sits from the middle of its words, in CSS pixels: on a line that opens something as on any other. */
const factIconGaps = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(
      query =>
        [...document.querySelectorAll(`${query} [data-context-fact-value]`)].map(value => {
          const [icon, words] = [...value.children].map(child => child.getBoundingClientRect())
          return icon === undefined || words === undefined ? Number.POSITIVE_INFINITY : Math.abs(icon.top + icon.height / 2 - (words.top + words.height / 2))
        }),
      selector,
    ),
  )

const assertIconsLevel = (page: Page, selector: string, where: string) =>
  Effect.gen(function* () {
    const gaps = yield* factIconGaps(page, selector)
    assert.isAtLeast(gaps.length, 2, `${where}: the Changes card draws its facts`)
    assert.isTrue(
      gaps.every(gap => gap <= 2),
      `${where}: each icon is level with its words, px apart: ${gaps.join(', ')}`,
    )
  })

/** From the middle of one fact's words to the middle of the next one's, in CSS pixels. */
const factSteps = (page: Page, selector: string) =>
  Effect.promise(() =>
    page.evaluate(query => {
      const middles = [...document.querySelectorAll(`${query} [data-context-fact-value] > span:last-child`)].map(words => {
        const box = words.getBoundingClientRect()
        return box.top + box.height / 2
      })
      return middles.slice(1).map((middle, index) => middle - (middles[index] ?? 0))
    }, selector),
  )

const assertEvenSteps = (page: Page, selector: string, where: string) =>
  Effect.gen(function* () {
    const steps = yield* factSteps(page, selector)
    assert.isAtLeast(steps.length, 2, `${where}: the Changes card draws three facts or more`)
    assert.isAtMost(Math.max(...steps) - Math.min(...steps), 1, `${where}: the facts are evenly spaced, px apart: ${steps.join(', ')}`)
  })

/** The main verb beside the title is its icon alone: at rest, under the mouse, focused and in both themes it has the button's own ink, in its middle. */
const assertMainVerbInk = (page: Page, selector: string, where: string) =>
  Effect.gen(function* () {
    const button = page.locator(`${selector} [data-part="context-card-head-actions"] [data-context-action][data-primary]`)
    yield* waitStep({ page, step: `${where}: the main verb is drawn`, locator: button, state: 'visible' })
    const offCentre = yield* Effect.promise(() =>
      button.evaluate(element => {
        const own = element.getBoundingClientRect()
        const icon = element.querySelector('[aria-hidden="true"]')?.getBoundingClientRect()
        return icon === undefined ? Number.POSITIVE_INFINITY : Math.abs(icon.left + icon.width / 2 - (own.left + own.width / 2))
      }),
    )
    assert.isAtMost(offCentre, 1, `${where}: the icon sits in the middle of its button`)
    const inks = () =>
      button.evaluate(element => {
        const icon = element.querySelector('[aria-hidden="true"]')
        const own = getComputedStyle(element)
        return { icon: icon === null ? 'no icon' : getComputedStyle(icon).color, ink: own.color, fill: own.backgroundColor }
      })
    for (const colorScheme of ['light', 'dark'] as const) {
      yield* Effect.promise(() => page.emulateMedia({ colorScheme }))
      for (const state of ['rest', 'hover', 'focus'] as const) {
        if (state === 'hover') yield* Effect.promise(() => button.hover())
        if (state === 'focus') yield* Effect.promise(() => button.focus())
        const drawn = yield* Effect.promise(inks)
        assert.strictEqual(drawn.icon, drawn.ink, `${where}, ${colorScheme}, ${state}: the icon has the button's ink`)
        assert.notStrictEqual(drawn.ink, drawn.fill, `${where}, ${colorScheme}, ${state}: the ink is not the fill`)
      }
      yield* Effect.promise(() => button.blur())
      yield* Effect.promise(() => page.mouse.move(0, 0))
    }
    yield* Effect.promise(() => page.emulateMedia({ colorScheme: null }))
  })

describe('web: the boxes of a thread with work to land', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'facts sit on their baseline, a places menu shows whole, and a phone gets 44 px answers inside the screen',
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* makeProject
          const { open, home, pageErrors } = yield* openSession(JSON.stringify(landScript), {
            devArgs: ['--project', project],
            env: { NOTRECODE_WEB_ENABLE: 'integration-queue', NOTRECODE_WEB_OWNER: '1' },
          })
          // The queue holds what this test asks it to land: the Landing card stays, and nothing runs.
          yield* notreCli(home, ['config', 'set', 'integration-queue.paused', 'true'])
          const page = yield* open(desktop)
          const call = yield* door(page)

          // A thread with two revisions to land.
          yield* fill(page, '#message-draft', 'Make the app ready')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')
          const landing = yield* openThreadId(page)
          const workspace = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ path: Schema.String })))(
            yield* call('workspaces.create', { thread: landing, project }),
          )
          yield* fs.writeFileString(path.join(workspace.path, 'app.ts'), 'export const ready = true\n')
          yield* jj({ args: ['describe', '-m', 'feat: the app is ready'], cwd: workspace.path })
          // Named, the card draws a fact of words alone (Branch) above two that open something.
          yield* jj({ args: ['bookmark', 'create', 'app-ready', '-r', '@'], cwd: workspace.path })
          yield* jj({ args: ['new'], cwd: workspace.path })
          yield* fs.writeFileString(path.join(workspace.path, 'notes.md'), '# Notes\n')
          yield* fill(page, '#message-draft', 'Ship it')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Done: the app is ready.')

          const contextOf = (part: string) => `[data-thread-panel="${landing}"] [data-part="${part}"]`
          const changes = `${contextOf('context-column')} [data-context-card="workspace.changes"]`
          yield* openCard(page, changes)
          yield* waitStep({ page, step: 'the Changes card draws its facts', locator: page.locator(`${changes} [data-context-fact]`).first(), state: 'visible' })
          const gaps = yield* factBaselineGaps(page, changes)
          assert.isAbove(gaps.length, 0, 'the Changes card draws its facts')
          for (const gap of gaps) assert.isBelow(Math.abs(gap), 0.05, 'a fact’s label sits on its value’s baseline')
          yield* assertIconsLevel(page, changes, 'desktop')
          yield* assertEvenSteps(page, changes, 'desktop')
          yield* assertMainVerbInk(page, changes, 'desktop')
          assert.isFalse(yield* visible(page, `${contextOf('context-strip')} button`), 'no strip beside the column')

          const small = yield* open(phone)
          yield* openOnPhone(small, landing)
          const offer = '[data-part="turn-footer"] [data-turn-land="offer"]'
          yield* seeText(small, `${offer} [data-turn-land-summary]`, '2 revisions to land into main')
          yield* isTouchTarget(small, `${offer} [data-turn-land-button]`, 'Land')
          yield* isTouchTarget(small, `${offer} [data-turn-land-summary]`, 'the list toggle')
          yield* openStatus(small)
          assert.isTrue(yield* visible(small, `${contextOf('context-strip')} button`), 'the strip shows in Status')
          assert.isFalse(yield* visible(small, contextOf('context-column')), 'no column on a phone')

          // Queued, the thread gets its Landing card: its places menu shows whole from the phone's sheet and from the column.
          yield* call('landing.enqueue', { source: 'thread', thread: landing })
          const landingCard = '[data-context-card="integration-queue.landing"]'
          const places = `${landingCard} [data-context-place="queue"]`
          yield* clickOn(small, `[data-thread-panel="${landing}"] [data-context-strip]`)
          yield* openCard(small, `[data-part="context-sheet"] ${landingCard}`)
          yield* clickOn(small, `[data-part="context-sheet"] ${places}`)
          yield* assertPlaceRows(small, phone)
          yield* pressKey(small, 'Escape')
          yield* waitStep({ page: small, step: 'the places menu closes', locator: small.locator(placesMenu), state: 'detached' })
          const sheetChanges = '[data-part="context-sheet"] [data-context-card="workspace.changes"]'
          yield* openCard(small, sheetChanges)
          yield* waitStep({
            page: small,
            step: 'the sheet draws the facts',
            locator: small.locator(`${sheetChanges} [data-context-fact]`).first(),
            state: 'visible',
          })
          yield* assertIconsLevel(small, sheetChanges, 'phone')
          yield* assertEvenSteps(small, sheetChanges, 'phone')
          yield* assertMainVerbInk(small, sheetChanges, 'phone')
          yield* clickOn(small, '[data-part="context-sheet-close"]')

          yield* openThreads(page, desktop)
          yield* clickOn(page, `#threads li[data-thread="${landing}"] button`)
          yield* openCard(page, `${contextOf('context-column')} ${landingCard}`)
          yield* clickOn(page, `${contextOf('context-column')} ${places}`)
          yield* assertPlaceRows(page, desktop)
          yield* pressKey(page, 'Escape')

          // An archived thread's purge question is a sheet inside the 390 px screen.
          yield* call('threads.archive', { thread: landing })
          yield* openThreads(small, phone)
          yield* listOption(small, 'filter:archived')
          yield* openRowMenu(small, small.locator(`#threads [data-thread="${landing}"]`))
          yield* Effect.promise(() => small.getByRole('menuitem', { name: 'Delete…', exact: true }).click())
          yield* seeVisible(small, '#page-dialog')
          const right = yield* Effect.promise(() =>
            small.locator('#page-dialog').evaluate(dialog => dialog.parentElement?.getBoundingClientRect().right ?? Number.POSITIVE_INFINITY),
          )
          assert.isAtMost(Math.round(right), 390, 'the sheet fits the phone')
          yield* isTouchTarget(small, '#page-dialog-cancel', 'Cancel')
          yield* isTouchTarget(small, '#page-dialog-confirm', 'Delete for good')
          yield* clickOn(small, '#page-dialog-cancel')

          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }),
      // One thread at two sizes in one real browser session, with two turns and a workspace.
      180_000,
    )
  })
})
