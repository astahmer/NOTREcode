import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import {
  fill,
  openMenu,
  openSession,
  openSettings,
  openThreads,
  platform,
  press,
  pressKey,
  seeAttached,
  seeText,
  seeVisible,
  type Viewport,
} from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'
import { openFolds } from '@notrecode/web-testing/folds'

/**
 * The keyboard walk past the first view ([plans/17](../../../plans/17-verification-debt.md) W12): the timeline of a real
 * conversation (its tool row opens on Enter), the Settings tab strip (Tab reaches it, ArrowDown moves its roving caret,
 * Escape gives focus back to the launcher), the board and its item sheet are each reachable with keys alone, and every
 * Tab stop on the way is drawn with its focus ring. `redesign.system.test.ts` walks the first view; this walk starts
 * once the thread has a tool row in its timeline.
 *
 * Closing the item sheet leaves focus on the body: the sheet's own control goes away with it and nothing hands focus
 * back to the card that opened it. The gap is asserted as it is (W12's focus-return half stays open) rather than
 * worked around here, because the fix belongs to the board, not to a test.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/**
 * One conversation per viewport: `match` keeps each pass on its own turns, so the second pass is not answered by the
 * first one's used-up script (`Say hi (phone)` never matches `Say hi (desktop)`).
 */
const turns = viewports.flatMap(viewport => {
  const match = `Say hi \\(${viewport.name}\\)`
  return [
    { match, text: ['Here is a helper.'] },
    { match, text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'hello' } }] },
    { match, text: ['Saved.'] },
  ]
})

const phone = (viewport: Viewport) => viewport.width < 768

/** One Tab stop: what it is, and the surface it sits in (`page`, `timeline`, `settings`, `board` or `sheet`). */
interface Stop {
  readonly name: string
  readonly where: string
  readonly shown: boolean
  readonly ringed: boolean
}

/**
 * Tabs through the page from wherever focus is, and reports every stop with the surface it belongs to. A stop that is
 * hidden or off-screen (a parked group that still takes focus) or without the ring (a 2 px outline on it or on its box)
 * is a problem the callers assert away. The dev-only Foldkit devtools panel ends the page's own Tab order.
 */
const tabWalk = (page: Page, limit: number, options: { readonly fromTop?: boolean } = {}) =>
  Effect.promise(async () => {
    // A walk "from the top" starts at the document's first Tab stop. Blurring is not enough: Chromium keeps the
    // sequential navigation point on the last focused element, so a marker at the top of the body moves it there.
    if (options.fromTop === true)
      await page.evaluate(() => {
        const marker = document.createElement('div')
        marker.tabIndex = -1
        marker.setAttribute('data-walk-from-top', '')
        document.body.prepend(marker)
        marker.focus()
      })
    const stops: Array<Stop> = []
    for (let step = 0; step < limit; step++) {
      await page.keyboard.press('Tab')
      const stop = await page.evaluate(() => {
        const element = document.activeElement
        if (element === null || element === document.body || element.closest('#foldkit-devtools') !== null) return null
        const style = getComputedStyle(element)
        const box = element.getBoundingClientRect()
        const label = element.id === '' ? (element.getAttribute('aria-label') ?? (element.textContent ?? '').trim().slice(0, 24)) : `#${element.id}`
        const hasRing = (candidate: Element) => {
          const own = getComputedStyle(candidate)
          return own.outlineStyle !== 'none' && Number.parseFloat(own.outlineWidth) > 0
        }
        // A field inside a box (the composer) may hand its ring to the box through :focus-within.
        // The draft hands its ring to the composer card that holds it (DSH's card: tray, draft and control row).
        const card = element.closest('[data-part="composer-card"]')
        const ringed = hasRing(element) || (element.parentElement !== null && hasRing(element.parentElement)) || (card !== null && hasRing(card))
        const shown =
          box.width > 0 &&
          box.height > 0 &&
          box.right > 0 &&
          box.bottom > 0 &&
          box.left < window.innerWidth &&
          box.top < window.innerHeight &&
          style.visibility !== 'hidden'
        const where =
          element.closest('#backlog-sheet') !== null
            ? 'sheet'
            : element.closest('#backlog') !== null
              ? 'board'
              : element.closest('#config') !== null
                ? 'settings'
                : element.closest('#messages') !== null
                  ? 'timeline'
                  : 'page'
        return { name: `${element.tagName.toLowerCase()} ${label}`, where, ringed, shown }
      })
      if (stop === null) break
      stops.push(stop)
    }
    if (options.fromTop === true) await page.evaluate(() => document.querySelector('[data-walk-from-top]')?.remove())
    const problems = stops.filter(stop => !stop.shown || !stop.ringed).map(stop => `${stop.name}: ${stop.shown ? 'no focus ring' : 'focused but not visible'}`)
    return { stops, problems }
  })

/** Where focus sits, as `tag#id`, for the assertions that a key moved it. */
const focused = (page: Page) =>
  Effect.promise(() => page.evaluate(() => `${document.activeElement?.tagName.toLowerCase() ?? 'none'}#${document.activeElement?.id ?? ''}`))

/** The section value of the Settings tab the tablist's roving focus has reached, or '' when focus left the strip. */
const focusedSection = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() =>
      document.activeElement?.closest('[role="tablist"]') === null ? '' : (document.activeElement?.getAttribute('data-settings-section') ?? ''),
    ),
  )

/** The focused control once focus is (`on: true`) or is no longer (`on: false`) on the element with this id; bounded. */
const focusedOnceIt = (page: Page, options: { readonly id: string; readonly on: boolean }) =>
  Effect.promise(() =>
    page
      .waitForFunction(({ id, on }) => (document.activeElement?.id === id) === on, options, { timeout: 5_000 })
      .then(
        () => undefined,
        () => undefined,
      ),
  ).pipe(Effect.andThen(focused(page)))

const focus = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).first().focus())

const Created = Schema.Struct({ id: Schema.String })

describe('web keyboard: the timeline, Settings tabs, the board and its sheet', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'walks every surface with keys alone, rings every stop, moves the Settings tablist and gives focus back',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(turns), { env: { NOTRECODE_WEB_ENABLE: 'backlog' } })
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `keyboard-${viewport.name}-${name}.png`)
            const problems: Array<string> = []

            // The conversation is typed, sent and approved with keys: Enter posts the draft, and the demo tool's guard
            // asks for the approval that Enter on the focused Allow once answers.
            // A phone shows one panel at a time: the walk starts its own thread from the Threads list's New.
            if (phone(viewport))
              yield* Effect.promise(async () => {
                await page.locator('#phone-nav-threads').click()
                await page.locator('#phone-nav-new').click()
              })
            yield* seeVisible(page, '#message-draft', 15_000)
            yield* fill(page, '#message-draft', `Say hi (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', 'Here is a helper.')
            // The answer can arrive before the turn ends: Enter on a running turn queues, so wait for it to end.
            yield* Effect.promise(() => page.locator('#interrupt').waitFor({ state: 'detached', timeout: 15_000 }))
            yield* fill(page, '#message-draft', 'Write a note')
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#approval', 'Demo write')
            yield* focus(page, '#approval button:has-text("Allow once")')
            yield* pressKey(page, 'Enter')
            yield* seeText(page, '#messages', 'Saved.')
            // The run ended: its settled tool calls fold under one "Worked for" row, opened to read them.
            yield* openFolds(page)
            yield* Effect.promise(() => page.locator('[data-part="tool-head"]', { hasText: 'Demo write' }).last().waitFor({ timeout: 0 }))

            // The timeline: Tab reaches the tool row inside the transcript, and Enter opens it.
            const timeline = yield* tabWalk(page, 80, { fromTop: true })
            problems.push(...timeline.problems.map(problem => `${viewport.name} walk: ${problem}`))
            assert.isTrue(
              timeline.stops.some(stop => stop.where === 'timeline'),
              `the walk reaches the timeline: ${timeline.stops.map(stop => `${stop.name}@${stop.where}`).join(' → ')}`,
            )
            assert.isTrue(
              timeline.stops.some(stop => stop.name.includes('#message-draft')),
              `and the composer after it: ${timeline.stops.map(stop => stop.name).join(' → ')}`,
            )
            yield* focus(page, '[data-part="tool-head"]')
            yield* pressKey(page, 'Enter')
            assert.strictEqual(
              yield* Effect.promise(() =>
                page
                  .waitForFunction(() => document.querySelector('[data-part="tool-head"]')?.getAttribute('aria-expanded') === 'true', undefined, {
                    timeout: 5_000,
                  })
                  .then(
                    () => 'open',
                    () => 'closed',
                  ),
              ),
              'open',
              'Enter on the tool row opens it',
            )
            yield* seeAttached(page, '[data-part="tool-body"]')
            yield* shoot('01-timeline')

            // Settings: Enter on the launcher moves focus into the dialog, ArrowDown walks the tablist's roving caret (its
            // rows are the tab stops), and Escape gives focus back to the launcher that opened the dialog.
            if (phone(viewport)) {
              // A phone keeps Settings in the Search screen's App group: the launcher is there, opened the way a person opens it.
              yield* openSettings(page, viewport)
            } else {
              yield* focus(page, '#open-settings')
              yield* pressKey(page, 'Enter')
            }
            // A wide screen opens the dialog on the General panel; a phone opens it on the section list.
            yield* seeVisible(page, phone(viewport) ? '[aria-label="Settings sections"]' : '#config', 15_000)
            assert.strictEqual(
              yield* Effect.promise(() =>
                page
                  .waitForFunction(() => document.activeElement?.closest('dialog, [role="dialog"]') !== null, undefined, { timeout: 3_000 })
                  .then(
                    () => 'inside',
                    () => `outside: ${document.activeElement?.tagName}#${document.activeElement?.id}`,
                  ),
              ),
              'inside',
              'focus moves into the Settings dialog',
            )
            // A wide screen hands the caret to the search a few frames after the open (FocusSettingsSearch), and the
            // strip sits before it: wait for that hand-off, then walk back. Tabbing forward raced it, and once the search
            // won, the walk ran on through the General panel's controls.
            if (!phone(viewport)) {
              yield* Effect.promise(() => page.waitForFunction(() => document.activeElement?.id === 'config-search', undefined, { timeout: 10_000 }))
            }
            let start = ''
            for (let step = 0; step < 15 && start === ''; step++) {
              yield* pressKey(page, phone(viewport) ? 'Tab' : 'Shift+Tab')
              start = yield* focusedSection(page)
            }
            assert.notStrictEqual(start, '', 'Tab reaches the Settings tab strip')
            // The tablist's roving caret answers the arrows on the wide screen; a phone's list is walked with Tab and
            // opened by its row, so the caret rule is asserted where a person reads the strip beside the panel.
            if (!phone(viewport)) {
              yield* pressKey(page, 'ArrowDown')
              // The caret moves on the strip's next draw: wait for it rather than read the frame the key landed in.
              yield* Effect.promise(() =>
                page
                  .waitForFunction(from => (document.activeElement?.getAttribute('data-settings-section') ?? from) !== from, start, { timeout: 3_000 })
                  .catch(() => undefined),
              )
              assert.notStrictEqual(yield* focusedSection(page), start, '↓ moves the caret to the next Settings section')
            }
            yield* shoot('02-settings')
            const settings = yield* tabWalk(page, 12)
            problems.push(...settings.problems.map(problem => `${viewport.name} settings: ${problem}`))
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('[aria-label="Settings sections"]').waitFor({ state: 'detached', timeout: 5_000 }))
            // A wide screen's launcher is in the rail behind the dialog, so Escape gives focus back to it; a phone's
            // launcher sits in the Search screen, which the dialog replaces.
            if (!phone(viewport)) assert.strictEqual(yield* focused(page), 'button#open-settings', 'Escape gives focus back to the Settings launcher')

            // The board: opened by Enter on its launcher, an item added with keys, and the sheet it opens reached by Tab.
            yield* openMenu(page, viewport)
            yield* focus(page, '#open-board')
            yield* pressKey(page, 'Enter')
            yield* seeVisible(page, '#backlog')
            // New, by key: Enter on it opens the composer with the caret in its draft, and Enter there adds the item.
            yield* focus(page, '#backlog-new')
            yield* pressKey(page, 'Enter')
            yield* fill(page, '#backlog-dump', `Keyboard item (${viewport.name})`)
            yield* press(page, '#backlog-dump', 'Enter')
            yield* seeAttached(page, `#backlog button[id^="backlog-card-"]:has-text("Keyboard item (${viewport.name})")`)
            const board = yield* tabWalk(page, 60)
            problems.push(...board.problems.map(problem => `${viewport.name} board: ${problem}`))
            assert.isTrue(
              board.stops.some(stop => stop.where === 'board'),
              `the walk reaches the board: ${board.stops.map(stop => `${stop.name}@${stop.where}`).join(' → ')}`,
            )
            yield* focus(page, `#backlog button[id^="backlog-card-"]:has-text("Keyboard item (${viewport.name})")`)
            yield* pressKey(page, 'Enter')
            yield* seeAttached(page, '#backlog-sheet')
            yield* shoot('03-board')
            // From the card Enter left focus on, Tab walks into the sheet: its own controls are reachable and ringed.
            const sheet = yield* tabWalk(page, 30)
            problems.push(...sheet.problems.map(problem => `${viewport.name} sheet: ${problem}`))
            assert.isTrue(
              sheet.stops.some(stop => stop.where === 'sheet'),
              `the walk reaches the item sheet: ${sheet.stops.map(stop => `${stop.name}@${stop.where}`).join(' → ')}`,
            )
            yield* seeAttached(page, '#backlog-sheet-close')
            // Escape on the sheet's own control closes the sheet; the board is a panel, so it stays until its tab closes.
            yield* focus(page, '#backlog-sheet-close')
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('#backlog-sheet').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* seeVisible(page, '#backlog', 5_000)
            // The sheet's own control is removed with the sheet, so focus lands on the body, or, when the shell's Escape
            // also closed the Search screen, on the bar's Search (`ClosedPalette` in shell-update.ts). Either way closing a
            // sheet does not hand focus back to the card that opened it (the half of W12 this bundle reports).
            assert.oneOf(yield* focused(page), ['body#', 'button#phone-nav-search'], 'closing the sheet leaves focus on the page, not on the card')
            yield* shoot('04-closed')

            assert.deepStrictEqual(problems, [], `every Tab stop is drawn with its ring at ${viewport.name}`)
            assert.deepStrictEqual(pageErrors, [], `no page errors at ${viewport.name}`)
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      // Boots the dev server (Vite + runtime) and Chromium, then two viewports, each walking four surfaces.
      120_000,
    )

    it.effect(
      'the thread list is one Tab stop (J/K, arrows, Enter into the composer); Alt+Up/Down step threads and / searches',
      () =>
        Effect.gen(function* () {
          const { invoke, open, paths, pageErrors } = yield* openLiveSession(JSON.stringify([]))
          // A thread nothing was sent in is an empty draft, folded away: pinned, each one is a row of its own.
          for (const title of ['alpha', 'beta', 'gamma']) {
            const thread = Schema.decodeUnknownSync(Created)(yield* invoke('threads.create', { title })).id
            yield* invoke('threads.mark', { thread, pinned: true })
          }
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            if (phone(viewport)) yield* openThreads(page, viewport)
            yield* seeVisible(page, '#threads button[id^="select-"][tabindex="0"]', 15_000)
            yield* Effect.promise(() => page.locator('#threads button[id^="select-"]').nth(2).waitFor({ timeout: 15_000 }))
            const stops = yield* Effect.promise(() => page.locator('#threads button[id^="select-"][tabindex="0"]').count())
            assert.strictEqual(stops, 1, `one row is the list's Tab stop at ${viewport.name}`)
            yield* focus(page, '#threads button[id^="select-"][tabindex="0"]')
            const first = yield* focused(page)
            const firstId = first.replace(/^button#/u, '')
            // A phone draws the newest row lowest (`web.newestAtBottom`), and the keys walk the rows as they are seen.
            const keys = phone(viewport) ? { arrow: 'ArrowUp', on: 'k', back: 'j' } : { arrow: 'ArrowDown', on: 'j', back: 'k' }
            yield* pressKey(page, keys.arrow)
            const second = yield* focusedOnceIt(page, { id: firstId, on: false })
            assert.notStrictEqual(second, first, `${keys.arrow} moves to the next row at ${viewport.name}`)
            assert.match(second, /^button#select-/, 'focus stays on a row')
            yield* paths.shoot(page, `web-keyboard/thread-list-roving-${viewport.name}.png`)
            yield* pressKey(page, keys.back)
            assert.strictEqual(yield* focusedOnceIt(page, { id: firstId, on: true }), first, `${keys.back.toUpperCase()} moves back at ${viewport.name}`)
            yield* pressKey(page, keys.on)
            yield* focusedOnceIt(page, { id: firstId, on: false })
            yield* pressKey(page, 'Enter')
            const landed = yield* Effect.promise(() =>
              page
                .waitForFunction(() => document.activeElement?.id === 'message-draft', undefined, { timeout: 5_000 })
                .then(
                  () => 'composer',
                  () => page.evaluate(() => `${document.activeElement?.tagName.toLowerCase() ?? 'none'}#${document.activeElement?.id ?? ''}`),
                ),
            )
            assert.strictEqual(landed, 'composer', `Enter on a row lands in the opened thread's composer at ${viewport.name}`)
            // Out of the composer (whose caret Alt+↑/↓ move), Alt+↓ shows the next thread in the list's order.
            const threadOf = () => Effect.promise(() => page.evaluate(() => new URLSearchParams(location.search).get('thread') ?? ''))
            const opened = yield* threadOf()
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            yield* pressKey(page, 'Alt+ArrowDown')
            const stepped = yield* Effect.promise(() =>
              page
                .waitForFunction(from => new URLSearchParams(location.search).get('thread') !== from, opened, { timeout: 5_000 })
                .then(
                  () => true,
                  () => false,
                ),
            )
            assert.isTrue(stepped, `Alt+ArrowDown opens the next thread at ${viewport.name}`)
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            yield* pressKey(page, 'Alt+ArrowUp')
            yield* Effect.promise(() =>
              page.waitForFunction(from => new URLSearchParams(location.search).get('thread') === from, opened, { timeout: 5_000 }).catch(() => undefined),
            )
            assert.strictEqual(yield* threadOf(), opened, `Alt+ArrowUp goes back at ${viewport.name}`)
            // Linear's `/`: the caret lands in the list's search (a phone brings its Threads view forward first).
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            yield* pressKey(page, '/')
            assert.strictEqual(
              yield* focusedOnceIt(page, { id: 'thread-search', on: true }),
              'input#thread-search',
              `/ focuses the thread search at ${viewport.name}`,
            )
            yield* paths.shoot(page, `web-keyboard/slash-search-${viewport.name}.png`)
            // S4: the palette prints each row's key, and the sheet lists the list's keys.
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            yield* pressKey(page, 'ControlOrMeta+k')
            // The phone's first result is a card with its own buttons, and prints no keys.
            yield* fill(page, '#palette-input', 'new thread')
            yield* seeAttached(page, phone(viewport) ? '[data-palette-card]' : '[data-row-keys="G N"]')
            yield* paths.shoot(page, `web-keyboard/palette-keys-${viewport.name}.png`)
            yield* pressKey(page, 'Escape')
            yield* Effect.promise(() => page.locator('#palette-input').waitFor({ state: 'detached', timeout: 5_000 }))
            yield* Effect.promise(() => page.evaluate(() => (document.activeElement instanceof HTMLElement ? document.activeElement.blur() : undefined)))
            yield* pressKey(page, '?')
            yield* seeVisible(page, '[data-shortcut-group="Thread list"]', 10_000)
            yield* paths.shoot(page, `web-keyboard/sheet-${viewport.name}.png`)
            assert.deepStrictEqual(pageErrors, [], `no page errors at ${viewport.name}`)
            yield* Effect.promise(() => page.close())
          }
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
