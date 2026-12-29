import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Console, Effect, Schema } from 'effect'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The place a reader holds while the page moves under it, on a 1280 px desktop and a 390 px phone:
 *
 * - A: a long message of the person's, folded to its first lines (`message-folded`, with a "Show all N lines" control).
 *   Pressing the control opens the text, and the thread is bottom-anchored (column-reverse), so the text the reader was on
 *   can be pushed up out of view. Three variants: the newest message of the thread (`end`), a long message in the middle of
 *   a thread scrolled into view (`middle`), and the newest message with the browser's scroll anchoring off, as Safari before
 *   27 runs it (`end-no-anchoring`). The control is not the thing measured: line 8 of the text is, read with a Range over
 *   its characters, before the press and after the text is open and at rest. Line 1 is printed too. Only a person's
 *   message folds; an agent's answer never has the control.
 * - B: a jump to the FIRST turn of a thread through the turn rail. The loading mark above the first rows (the
 *   `timeline-history-reserve` row, present only while earlier pages are left) can go away a few frames after the landing,
 *   and the turn would move up by the mark's height. The turn should stay where it landed. A recorder runs in the page
 *   before the click, frame by frame, so the landing is seen and not waited for; it keeps 30 frames after the turn has
 *   held still for six.
 *
 * Every case prints its numbers before it asserts, so a red one still shows them. Tops are in pixels, relative to the
 * thread's scroll pane.
 */

declare global {
  // The recorder's record, written by the page and read back by the test.
  var __turnRecord: unknown
}

const artifacts = `${import.meta.dirname}/../artifacts`

const human = { id: 'local', kind: 'human', installation: null }
const agent = { id: 'agent', kind: 'agent', installation: null }

const viewports = [{ name: 'desktop', width: 1280, height: 800 } satisfies Viewport, { name: 'phone', width: 390, height: 844, touch: true } satisfies Viewport]

/**
 * A thread of `turns` short question-and-answer pairs `gap` ms apart. When `last` is given, the person's newest message is
 * that text, with no answer after it. When `middle` is given, the person's message with that text comes before pair
 * `middle.pair`.
 */
const threadDocument = (
  id: string,
  now: number,
  {
    turns,
    gap,
    last,
    middle,
  }: { readonly turns: number; readonly gap: number; readonly last?: string; readonly middle?: { readonly pair: number; readonly text: string } },
) => {
  const start = now - turns * gap
  const entries: Array<{ readonly author: typeof human | typeof agent; readonly text: string; readonly at: number }> = []
  for (let turn = 0; turn < turns; turn += 1) {
    if (middle?.pair === turn) entries.push({ author: human, text: middle.text, at: start + turn * gap - 500 })
    entries.push({ author: human, text: `Question ${turn + 1}: a short question.`, at: start + turn * gap })
    entries.push({ author: agent, text: `Answer ${turn + 1}: a short answer.`, at: start + turn * gap + 1000 })
  }
  if (last !== undefined) entries.push({ author: human, text: last, at: now - 60_000 })
  const messages = entries.map(({ author, text, at }, index) => ({
    id: `${author.id}${index + 1}`,
    thread: id,
    seq: index + 1,
    parts: [{ _tag: 'Text', text }],
    author,
    onBehalfOf: null,
    correlationId: `${author.id}${index + 1}`,
    at,
  }))
  return {
    format: 'notrecode.threads.export',
    version: 1,
    exportedAt: now,
    thread: {
      id,
      title: id,
      project: null,
      createdBy: human,
      createdAt: start,
      updatedAt: now,
      archivedAt: null,
      forkedFrom: null,
      importedFrom: null,
    },
    messages,
  }
}

const foldedLines = 150

/** The long message: one paragraph per line, joined by a single newline, so the bubble folds to its first lines. */
const longText = Array.from({ length: foldedLines }, (_, line) => `Folded line ${line + 1} of the long answer.`).join('\n')

const Imported = Schema.Struct({ id: Schema.String })

/** Tops (pixels, relative to the pane) of the wanted lines, whether each is inside the pane, and the control's top. */
interface Reading {
  readonly tops: ReadonlyArray<number | null>
  readonly inPane: ReadonlyArray<boolean>
  readonly control: number | null
}

/**
 * Waits until the tops of the wanted lines and of the control hold still for six frames, then reads them. Each line is
 * found as text inside the bubble of the message that holds the control: a Range over its characters gives its box.
 */
const reading = (page: Page, lines: ReadonlyArray<number>) =>
  Effect.promise(() =>
    page.evaluate(
      async (wanted: ReadonlyArray<number>): Promise<Reading> => {
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
        const read = (): Reading => {
          const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
          const control = scroller?.querySelector<HTMLElement>('[data-part="message-lines"]') ?? null
          const message = control?.closest<HTMLElement>('[data-message-id]') ?? null
          const bubble = message?.querySelector<HTMLElement>('[data-part="message-folded"], [data-part="message-text"]') ?? null
          if (scroller === null || control === null || bubble === null) {
            return { tops: wanted.map(() => null), inPane: wanted.map(() => false), control: null }
          }
          const pane = scroller.getBoundingClientRect()
          const place = (number: number): { top: number; inPane: boolean } | null => {
            const needle = `Folded line ${number} of the long answer.`
            const walker = document.createTreeWalker(bubble, NodeFilter.SHOW_TEXT)
            for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
              const text = node.textContent ?? ''
              const at = text.indexOf(needle)
              if (at >= 0) {
                const range = document.createRange()
                range.setStart(node, at)
                range.setEnd(node, at + needle.length)
                const box = range.getBoundingClientRect()
                return {
                  top: Math.round(box.top - pane.top),
                  inPane: box.top >= pane.top && box.bottom <= pane.bottom,
                }
              }
            }
            return null
          }
          const found = wanted.map(place)
          return {
            tops: found.map(each => each?.top ?? null),
            inPane: found.map(each => each?.inPane ?? false),
            control: Math.round(control.getBoundingClientRect().top - pane.top),
          }
        }
        let held = 0
        let previous = ''
        let out = read()
        for (let attempt = 0; attempt < 300; attempt += 1) {
          await frame()
          out = read()
          const key = JSON.stringify(out)
          held = key === previous ? held + 1 : 0
          previous = key
          if (held >= 6) break
        }
        return out
      },
      [...lines],
    ),
  )

/** What the recorder saw in one frame: the turn's top in the pane (null while it is absent) and the history marks. */
interface Frame {
  readonly top: number | null
  readonly inPane: boolean
  readonly marks: number
}

/**
 * Starts a recorder in the page: one `Frame` per animation frame, until 30 frames have passed since the turn held still for
 * six frames with no history mark, or until 600 frames have passed.
 */
const startRecorder = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const frames: Array<Frame> = []
      const record = { frames, done: false, timedOut: false }
      globalThis.__turnRecord = record
      const sample = (): Frame => {
        const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
        if (scroller === null) return { top: null, inPane: false, marks: -1 }
        const turn = [...scroller.querySelectorAll<HTMLElement>('[data-turn="user"]')].find(each => each.textContent?.includes('Question 1:'))
        const top = turn === undefined ? null : Math.round(turn.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
        return {
          top,
          inPane: top !== null && top >= 0 && top < scroller.clientHeight,
          marks: scroller.querySelectorAll('[data-part="timeline-history-reserve"]').length,
        }
      }
      let still = 0
      let previous: number | null = null
      let settledAt = -1
      const step = () => {
        const frame = sample()
        frames.push(frame)
        still = frame.top !== null && frame.top === previous && frame.marks === 0 ? still + 1 : 0
        previous = frame.top
        if (still >= 6 && settledAt < 0) settledAt = frames.length
        if (settledAt >= 0 && frames.length >= settledAt + 30) record.done = true
        else if (frames.length >= 600) {
          record.done = true
          record.timedOut = true
        } else requestAnimationFrame(step)
      }
      requestAnimationFrame(step)
    }),
  )

const Recorded = Schema.Struct({
  frames: Schema.Array(Schema.Struct({ top: Schema.NullOr(Schema.Number), inPane: Schema.Boolean, marks: Schema.Number })),
  done: Schema.Boolean,
  timedOut: Schema.Boolean,
})

/** The recorder's record, decoded from the page: a missing record fails the decode instead of reading as empty. */
const recorded = (page: Page) =>
  Effect.promise(() => page.evaluate(() => globalThis.__turnRecord)).pipe(Effect.map(value => Schema.decodeUnknownSync(Recorded)(value)))

/** The thread's scroll offset: 0 at the newest message, negative as the reader goes up. */
const scrollTop = (page: Page) => Effect.promise(() => page.evaluate(() => document.querySelector<HTMLElement>('[id^="thread-scroll"]')?.scrollTop ?? null))

/** Browser scroll anchoring off, as Safari before 27 runs the page (the same setup as `reading-kept`). */
const anchoringOff = (page: Page) =>
  Effect.promise(() =>
    page.addInitScript(() => {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync('* { overflow-anchor: none !important }')
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    }),
  ).pipe(Effect.andThen(Effect.promise(() => page.reload())))

describe('web: the reading place while a thread moves', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of viewports) {
      for (const variant of [
        { name: 'end', middle: false, noAnchoring: false },
        { name: 'middle', middle: true, noAnchoring: false },
        { name: 'end-no-anchoring', middle: false, noAnchoring: true },
      ]) {
        it.effect(
          `${viewport.name} ${variant.name}: pressing "Show all" on a long message of yours keeps line 8 of its folded text in place`,
          () =>
            Effect.gen(function* () {
              const { openAt, invoke, paths } = yield* openSession('[]', { artifacts })
              const id = `reading-folded-${variant.name}-${viewport.name}`
              const document = threadDocument(id, Date.UTC(2026, 11, 28, 9, 30), {
                turns: 20,
                gap: 60_000,
                ...(variant.middle ? { middle: { pair: 10, text: longText } } : { last: longText }),
              })
              const imported = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document, asNew: true }))
              yield* Console.log(`A ${variant.name} ${viewport.name}: thread imported`)
              const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`)
              yield* seeVisible(page, '[data-part="message-lines"]', 20_000)
              if (variant.noAnchoring) {
                yield* anchoringOff(page)
                yield* seeVisible(page, '[data-part="message-lines"]', 20_000)
              }
              if (variant.middle) yield* Effect.promise(() => page.locator('[data-part="message-lines"]').scrollIntoViewIfNeeded())
              yield* Console.log(`A ${variant.name} ${viewport.name}: page open and text visible`)

              const before = yield* reading(page, [1, 8])
              const scrollBefore = yield* scrollTop(page)
              yield* Console.log(
                `A ${variant.name} ${viewport.name}: folded: line 1 at ${before.tops[0]}, line 8 at ${before.tops[1]} (line 8 inside the pane: ${before.inPane[1]}), control at ${before.control}, scrollTop ${scrollBefore}`,
              )
              assert.isNotNull(before.tops[1], `A ${variant.name} ${viewport.name}: line 8 is not in the folded text`)
              assert.isTrue(before.inPane[1], `A ${variant.name} ${viewport.name}: line 8 is not inside the pane before the press (top ${before.tops[1]})`)
              yield* paths.shoot(page, `reading-place/${variant.name}-${viewport.name}-folded.png`)

              yield* Effect.promise(() => page.locator('[data-part="message-lines"]').click())
              yield* seeVisible(page, '[data-part="message-lines"]:has-text("Show less")', 20_000)
              yield* Console.log(`A ${variant.name} ${viewport.name}: pressed`)
              const after = yield* reading(page, [1, 8])
              const scrollAfter = yield* scrollTop(page)
              yield* Console.log(
                `A ${variant.name} ${viewport.name}: open: line 1 at ${after.tops[0]}, line 8 at ${after.tops[1]} (line 8 inside the pane: ${after.inPane[1]}), control at ${after.control}, scrollTop ${scrollAfter}`,
              )
              yield* paths.shoot(page, `reading-place/${variant.name}-${viewport.name}-open.png`)
              assert.isNotNull(after.tops[1], `A ${variant.name} ${viewport.name}: line 8 is gone once the text is open`)
              assert.isAtMost(
                Math.abs((after.tops[1] ?? 0) - (before.tops[1] ?? 0)),
                1,
                `A ${variant.name} ${viewport.name}: line 8 moved ${Math.abs((after.tops[1] ?? 0) - (before.tops[1] ?? 0))} px (folded ${before.tops[1]}, open ${after.tops[1]})`,
              )
            }),
          // Each case starts its own server and browser page; the waits inside stay bounded one by one (20 s each).
          120_000,
        )
      }

      it.effect(
        `${viewport.name}: a jump to the first turn keeps the turn where it landed once the loading mark goes`,
        () =>
          Effect.gen(function* () {
            const { openAt, invoke } = yield* openSession('[]', { artifacts })
            const id = 'reading-first-turn'
            const imported = Schema.decodeUnknownSync(Imported)(
              yield* invoke('threads.import', {
                document: threadDocument(id, Date.UTC(2026, 11, 28, 9, 30), { turns: 200, gap: 12 * 60_000 }),
                asNew: true,
              }),
            )
            yield* Console.log(`B ${viewport.name}: thread imported`)
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`)
            yield* seeVisible(page, '#messages [data-turn="agent"]:has-text("Answer 200:")', 20_000)
            yield* seeVisible(page, '[data-part="turn-rail"] [data-turn-seq="1"]', 20_000)
            yield* Console.log(`B ${viewport.name}: page open and text visible`)

            yield* startRecorder(page)
            yield* Effect.promise(() => page.locator('[data-part="turn-rail"] [data-turn-seq="1"]').click())
            yield* Console.log(`B ${viewport.name}: clicked`)
            yield* Effect.promise(() =>
              page.waitForFunction(
                () => {
                  const record = globalThis.__turnRecord
                  return typeof record === 'object' && record !== null && 'done' in record && record.done === true
                },
                undefined,
                { timeout: 30_000 },
              ),
            )
            const { frames, timedOut } = yield* recorded(page)
            const landing = frames.findIndex((frame, index) => frame.inPane && frame.top !== null && frames[index + 1]?.top === frame.top)
            const at = landing >= 0 ? frames[landing] : undefined
            const end = frames.at(-1)
            yield* Console.log(
              `B ${viewport.name}: frames ${frames.length}; landing frame ${landing}; marks at landing ${at?.marks ?? 'none'}; top at landing ${at?.top ?? 'none'}; top at end ${end?.top ?? 'none'}; marks at end ${end?.marks ?? 'none'}; frames between ${landing >= 0 ? frames.length - 1 - landing : 'none'}`,
            )
            yield* Console.log(`B ${viewport.name}: marks per frame: ${frames.map(frame => frame.marks).join(' ')}`)
            if (timedOut) {
              assert.fail(`B ${viewport.name}: nothing measured: the recorder ran out (last frame: ${end?.marks ?? 'none'} marks, top ${end?.top ?? 'none'})`)
            }
            if (landing < 0 || at === undefined || at.top === null) {
              throw new Error(`B ${viewport.name}: the first turn never landed in the pane (${frames.length} frames)`)
            }
            if (end === undefined) throw new Error(`B ${viewport.name}: no last frame`)
            assert.strictEqual(end.marks, 0, `B ${viewport.name}: ${end.marks} loading marks still in the pane at the end`)
            // Every frame from the landing on: a null top (the turn gone) or a move of more than 1 px fails.
            const landedTop = at.top
            const moved = frames.slice(landing).findIndex(frame => frame.top === null || Math.abs(frame.top - landedTop) > 1)
            assert.strictEqual(
              moved,
              -1,
              moved === -1
                ? ''
                : `B ${viewport.name}: the first turn moved at frame ${landing + moved} (top ${frames[landing + moved]?.top ?? 'none'}, at the landing ${at.top})`,
            )
          }),
        // Each case starts its own server and browser page; the waits inside stay bounded one by one (20 s each).
        120_000,
      )
    }
  })
})
