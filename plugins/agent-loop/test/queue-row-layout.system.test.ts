import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { fill, openQueue, openSession, openStatus, platform, press, seeText, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The owner's round: pressing a queued row's words moved them. A mouse press focuses the text (`stackReadable` gives it
 * `tabindex="0"`), and the stack's unfold rule answered every focus: `order: 1` threw the text behind the row's icons and
 * the row wrapped, so the row changed shape under the pointer, both ways, and the whole stack under it jumped.
 *
 * What a person gets instead, measured on the row's own boxes:
 *
 * 1. a mouse press on a row's text moves nothing: same row height, same x and y for the text, the grip and every icon,
 *    whether the text is short or cut (the tip it shows while cut stays as it was);
 * 2. a keyboard's focus (`:focus-visible`) and a finger's tap (`hover: none`) still read a CUT text in place: the text
 *    keeps its column between the grip and the icons, its first line and every control stay exactly where they were,
 *    further lines appear under the first, and at most 8 of them before it scrolls inside itself (a message longer than
 *    that stops at 8 lines and keeps the rest inside itself);
 * 3. a text that fits on one line changes nothing at all but its focus ring.
 *
 * The goal row draws the same `stackText` inside the stack's other line (`stackRow.line`), so it is checked the same way.
 * `NOTRECODE_SCREENSHOTS=1` writes `queue-row/{desktop,phone}-0*.png`.
 */

type Page = Parameters<typeof seeText>[0]

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const phone: Viewport = { name: 'phone', width: 390, height: 844, touch: true }

const script = JSON.stringify([{ text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }, { text: ['Saved.'] }])

const short = 'alpha'
/** Cut to one line on a wide window and on a phone, and several lines once it unfolds. */
const cut =
  'read the whole queue backwards and forwards, name every message that waits, say which one runs next and why, then keep the composer’s words exactly as they were'
/** Longer than the 8 lines the unfold shows on a wide window: the rest scrolls inside the text. */
const huge = Array.from({ length: 12 }, (_, index) => `Line ${index + 1} of a queued message that outruns the eight lines the row shows in place.`).join(' ')
const longGoal =
  'Ship the release notes and the changelog for 0.4: every plugin that changed since 0.3, the migration notes for the renamed settings, and a checked link for each landed change'

interface Box {
  readonly x: number
  readonly y: number
  readonly w: number
  readonly h: number
}

interface Part extends Box {
  readonly name: string
}

interface Geometry {
  readonly row: Box
  readonly text: Box
  /** How many line boxes the text draws: 1 while folded, more once it is read in place. */
  readonly lines: number
  /** The text draws more than its box holds, so it scrolls inside itself: a text longer than the 8 line cap. */
  readonly scrolls: boolean
  readonly cut: boolean
  readonly controls: ReadonlyArray<Part>
  readonly tip: { readonly words: string; readonly when: string }
  readonly focused: boolean
  readonly focusVisible: boolean
}

/**
 * One row's boxes: its whole box, its text's, and each control it draws. `row` and `text` are the row's own selectors, so
 * the same helper reads a queued row (the grip and its icon buttons) and the goal row (its fold, dot and rounds).
 */
const geometry = (page: Page, row: string, textSelector: string) =>
  Effect.promise(() =>
    page.evaluate(
      ({ row, textSelector }): Geometry => {
        const target = document.querySelector(row)
        const words = document.querySelector(textSelector)
        if (target === null || words === null) throw new Error(`no ${row} with ${textSelector}`)
        const round = (value: number) => Math.round(value * 10) / 10
        const box = (element: Element) => {
          const rect = element.getBoundingClientRect()
          return { x: round(rect.x), y: round(rect.y), w: round(rect.width), h: round(rect.height) }
        }
        const named = (element: Element) => {
          for (const attribute of ['data-queue-action', 'data-goal-action', 'data-goal-part']) {
            const value = element.getAttribute(attribute)
            if (value !== null) return value
          }
          return element.hasAttribute('data-queue-grip') ? 'grip' : 'dot'
        }
        const controls = [
          ...target.querySelectorAll('[data-queue-grip], [data-queue-action], [data-goal-action="fold"], [data-goal-dot], [data-goal-part="rounds"]'),
        ]
          .filter(element => element.closest('[data-queued], [data-goal-row]') === target && element.getClientRects().length > 0)
          .map(element => ({ name: named(element), ...box(element) }))
        const lineHeight = Number.parseFloat(getComputedStyle(words).lineHeight)
        return {
          row: box(target),
          text: box(words),
          lines: Math.round(box(words).h / lineHeight),
          scrolls: words.scrollHeight > words.clientHeight + 1,
          cut: words.scrollWidth > words.clientWidth + 1,
          controls,
          tip: { words: words.getAttribute('data-tip') ?? '', when: words.getAttribute('data-tip-when') ?? '' },
          focused: document.activeElement === words,
          focusVisible: words.matches(':focus-visible'),
        }
      },
      { row, textSelector },
    ),
  )

const moved = (before: ReadonlyArray<Part>, after: ReadonlyArray<Part>) =>
  before
    .map((part, index) => ({ part, next: after[index] }))
    .filter(({ part, next }) => next === undefined || part.x !== next.x || part.y !== next.y || part.w !== next.w || part.h !== next.h)
    .map(({ part, next }) => `${part.name} ${JSON.stringify(part)} -> ${JSON.stringify(next)}`)

/** Where a part sits inside its row: an unfold keeps every one of these, whatever the page does around it. */
const inside = (row: Box, part: Box) => {
  // The boxes hold tenths of a pixel; their difference in floats is 6.000000000000014 for one row and 6 for another.
  const tenths = (value: number) => Math.round(value * 10) / 10

  return { dx: tenths(part.x - row.x), dy: tenths(part.y - row.y), w: part.w }
}

const shifted = (before: Geometry, after: Geometry) =>
  before.controls
    .map((part, index) => ({ part, next: after.controls[index] }))
    .filter(({ part, next }) => next === undefined || JSON.stringify(inside(before.row, part)) !== JSON.stringify(inside(after.row, next)))
    .map(
      ({ part, next }) =>
        `${part.name} ${JSON.stringify(inside(before.row, part))} -> ${JSON.stringify(next === undefined ? undefined : inside(after.row, next))}`,
    )

/** A press a person makes with a mouse: the row's box, the text's box and every control's stay exactly as they were. */
const still = (label: string, before: Geometry, after: Geometry) => {
  assert.deepStrictEqual(after.row, before.row, `${label}: the row keeps its box`)
  assert.deepStrictEqual(after.text, before.text, `${label}: the text keeps its box`)
  assert.deepStrictEqual(moved(before.controls, after.controls), [], `${label}: the grip and every icon keep their box`)
  assert.deepStrictEqual(after.tip, before.tip, `${label}: the tip it reads while cut stays as it was`)
}

/** A focus that changes nothing: the row's own shape, and every part's place in it, stay as they were. */
const unchanged = (label: string, before: Geometry, after: Geometry) => {
  assert.strictEqual(after.row.h, before.row.h, `${label}: the row keeps its height`)
  assert.deepStrictEqual(inside(before.row, before.text), inside(after.row, after.text), `${label}: the text keeps its column and its first line`)
  assert.deepStrictEqual(shifted(before, after), [], `${label}: the grip and every icon keep their place in the row`)
  assert.deepStrictEqual(after.tip, before.tip, `${label}: the tip stays as it was`)
}

/**
 * Reading a cut text in place: the text keeps its column and its first line inside the row, every control keeps its place
 * in the row, and the row grows under it. The row itself may move on the page (a keyboard's focus scrolls the stack above
 * the composer to keep the text in view), which is what the row's own offsets are read against.
 */
const unfoldedInPlace = (label: string, before: Geometry, after: Geometry) => {
  assert.deepStrictEqual(inside(before.row, before.text), inside(after.row, after.text), `${label}: the text keeps its column and its first line`)
  assert.deepStrictEqual(shifted(before, after), [], `${label}: the grip and every icon keep their place in the row`)
  assert.isAbove(after.row.h, before.row.h, `${label}: the row grows taller`)
  assert.isAbove(after.lines, 1, `${label}: further lines appear under the first`)
  assert.isAtMost(after.lines, 8, `${label}: at most 8 lines, then it scrolls inside itself`)
}

/** The rows' own ids, top first: what both Playwright and the page can address the same way. */
const queuedIds = (page: Page) =>
  Effect.promise(() => page.evaluate(() => [...document.querySelectorAll('[data-queued]')].map(row => row.getAttribute('data-queued') ?? '')))

const queueing = (page: Page, messages: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    yield* fill(page, '#message-draft', 'Write a note')
    yield* press(page, '#message-draft', 'Enter')
    yield* seeText(page, '#approval', 'Demo write')
    yield* openStatus(page)
    for (const message of messages) {
      yield* fill(page, '#message-draft', message)
      yield* press(page, '#message-draft', 'Enter')
    }
    yield* openQueue(page)
    yield* seeText(page, '[data-part="queue-header"]', `${messages.length} queued`)
    // The rows the page drew at the press are its own pending ones: the stored queue's own rows take their place.
    yield* Effect.promise(() =>
      page.waitForFunction(
        count => document.querySelectorAll('[data-queued]').length === count && document.querySelectorAll('[data-queue-pending]').length === 0,
        messages.length,
        { timeout: 10_000 },
      ),
    )
  })

describe('web: a queued row’s text under the pointer and the keyboard', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a mouse press on a queued row moves nothing, and a keyboard’s focus unfolds a cut one in place',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const { open, paths, pageErrors } = yield* openSession(script, { artifacts: path.join(project, 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'queue-row'), { recursive: true })
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `queue-row/desktop-${name}.png`)

          // A turn held on the approval leaves the queue where a person can queue into it.
          yield* queueing(page, [short, cut, huge])
          const ids = yield* queuedIds(page)
          assert.strictEqual(ids.length, 3, 'every message is queued')
          const shortRow = `[data-queued="${ids[0] ?? ''}"]`
          const cutRow = `[data-queued="${ids[1] ?? ''}"]`
          const hugeRow = `[data-queued="${ids[2] ?? ''}"]`
          const shortWords = `${shortRow} [data-tip-when]`
          const cutWords = `${cutRow} [data-tip-when]`
          const hugeWords = `${hugeRow} [data-tip-when]`

          // (a) A short text under a mouse press: it takes the focus, and nothing moves.
          const shortBefore = yield* geometry(page, shortRow, shortWords)
          assert.isFalse(shortBefore.cut, 'the short text fits its line')
          yield* shoot('01-before-press')
          yield* Effect.promise(() => page.locator(shortWords).click())
          const shortPressed = yield* geometry(page, shortRow, shortWords)
          yield* shoot('02-after-press')
          assert.isTrue(shortPressed.focused, 'the press focuses the words, which is what used to unfold them')
          assert.isFalse(shortPressed.focusVisible, 'a mouse press is not `:focus-visible`')
          still('a short text pressed with a mouse', shortBefore, shortPressed)

          // (b) A cut text under a mouse press: the same, and the tip it shows stays the whole of it.
          const cutBefore = yield* geometry(page, cutRow, cutWords)
          assert.isTrue(cutBefore.cut, 'the row cuts the long text to one line')
          yield* Effect.promise(() => page.locator(cutWords).click())
          const cutPressed = yield* geometry(page, cutRow, cutWords)
          yield* shoot('03-cut-after-press')
          assert.isTrue(cutPressed.focused, 'the press focuses the cut words too')
          assert.isFalse(cutPressed.focusVisible, 'a mouse press is not `:focus-visible`')
          still('a cut text pressed with a mouse', cutBefore, cutPressed)

          // (c) A keyboard's focus on the cut text: it unfolds in its own column, out of the controls' way.
          // A key first gives the page keyboard modality, so the focus below is `:focus-visible`.
          yield* Effect.promise(() => page.keyboard.press('Tab'))
          yield* Effect.promise(() => page.locator(cutWords).focus())
          const unfolded = yield* geometry(page, cutRow, cutWords)
          yield* shoot('04-cut-keyboard')
          assert.isTrue(unfolded.focused, 'the text takes the keyboard’s focus')
          assert.isTrue(unfolded.focusVisible, 'a keyboard’s focus is `:focus-visible`')
          unfoldedInPlace('a cut text under the keyboard', cutBefore, unfolded)

          // A text that fits on one line changes nothing at all but its focus ring.
          const shortFolded = yield* geometry(page, shortRow, shortWords)
          yield* Effect.promise(() => page.locator(shortWords).focus())
          const shortFocused = yield* geometry(page, shortRow, shortWords)
          assert.isTrue(shortFocused.focusVisible, 'a keyboard’s focus is `:focus-visible` on the short text too')
          unchanged('a short text under the keyboard', shortFolded, shortFocused)

          // The goal row folds (owner, 2026-12-25): a mouse press anywhere on it opens it, the next one gives the row its shape back.
          const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
          const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
          const thread = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().getAttribute('data-thread-panel'))
          assert.isNotNull(server, 'the page carries its transport URL')
          assert.isNotNull(token, 'the page carries its token')
          assert.isNotNull(thread, 'the panel names its thread')
          yield* invokeOperation({
            server,
            token,
            operation: 'goals.create',
            input: { threadId: thread, objective: longGoal, maxRounds: 5, start: false },
          }).pipe(Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))(body)))
          yield* seeVisible(page, '[data-goal-row]', 10_000)
          const goal = '[data-goal-row]'
          const objective = '[data-goal-row] [data-goal-part="objective"]'
          const goalBefore = yield* geometry(page, goal, objective)
          assert.isTrue(goalBefore.cut, 'the goal row cuts its objective to one line')
          yield* Effect.promise(() => page.locator(objective).click())
          yield* seeVisible(page, `${goal} [data-goal-part="body"]`, 10_000)
          yield* shoot('05-goal-pressed')
          yield* Effect.promise(() => page.locator(`${goal} [data-banner-title]`).click())
          yield* Effect.promise(() => page.locator(`${goal} [data-goal-part="body"]`).waitFor({ state: 'hidden', timeout: 10_000 }))
          unchanged('the goal row opened and folded with a mouse', goalBefore, yield* geometry(page, goal, objective))
          yield* Effect.promise(() => page.keyboard.press('Tab'))
          yield* Effect.promise(() => page.locator(objective).focus())
          const goalUnfolded = yield* geometry(page, goal, objective)
          yield* shoot('06-goal-keyboard')
          assert.isTrue(goalUnfolded.focusVisible, 'a keyboard’s focus is `:focus-visible` on the goal too')
          unfoldedInPlace('the goal row under the keyboard', goalBefore, goalUnfolded)

          // A text longer than the cap: 8 lines in place, and the rest scrolls inside the text, its first line still on its y.
          const hugeBefore = yield* geometry(page, hugeRow, hugeWords)
          yield* Effect.promise(() => page.locator(hugeWords).focus())
          const hugeFocused = yield* geometry(page, hugeRow, hugeWords)
          yield* shoot('07-long-keyboard')
          assert.isTrue(hugeFocused.focusVisible, 'a keyboard’s focus is `:focus-visible` on the long text too')
          assert.strictEqual(hugeFocused.lines, 8, 'the long text stops at 8 lines')
          assert.isTrue(hugeFocused.scrolls, 'the rest scrolls inside the text')
          unfoldedInPlace('a text longer than the cap', hugeBefore, hugeFocused)

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium, a held turn, three queued rows, a goal row and the presses they take.
      150_000,
    )

    it.effect(
      'a tap at 390 px unfolds a cut queued row in place, under its own first line',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          const { open, paths, pageErrors } = yield* openSession(script, { artifacts: path.join(project, 'artifacts') })
          yield* fs.makeDirectory(path.join(paths.artifacts, 'queue-row'), { recursive: true })
          const page = yield* open(phone)
          const shoot = (name: string) => paths.shoot(page, `queue-row/phone-${name}.png`)
          yield* queueing(page, [cut])
          const ids = yield* queuedIds(page)
          const cutRow = `[data-queued="${ids[0] ?? ''}"]`
          const cutWords = `${cutRow} [data-tip-when]`

          const before = yield* geometry(page, cutRow, cutWords)
          assert.isTrue(before.cut, 'the row cuts the long text to one line on a phone')
          yield* shoot('07-before-tap')
          yield* Effect.promise(() => page.locator(cutWords).tap())
          const tapped = yield* geometry(page, cutRow, cutWords)
          yield* shoot('08-after-tap')
          assert.isTrue(tapped.focused, 'a tap focuses the words')
          unfoldedInPlace('a cut text tapped on a phone', before, tapped)
          // The approval card under it pushes Status up: it scrolls instead of growing over the thread's header.
          const over = yield* Effect.promise(() =>
            page.evaluate(() => {
              const status = document.querySelector('[data-part="thread-status"][data-open]')
              const conversation = status?.closest('[data-part="conversation"]')
              if (status === null || conversation === null || conversation === undefined) return Number.NaN
              return conversation.getBoundingClientRect().top - status.getBoundingClientRect().top
            }),
          )
          assert.isAtMost(over, 0, `the open Status stays under the thread's header (${over} px over it)`)

          yield* Effect.promise(() => page.close())
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process and Chromium at 390 px, a held turn and one tap.
      120_000,
    )
  })
})
