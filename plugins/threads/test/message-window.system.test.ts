import { assert, describe, it } from '@effect/vitest'
import { Console, Effect, Schema } from 'effect'
import { openSession, platform, seeVisible, type Viewport } from '@notrecode/web-plugin/testing'
import { windowLimit } from '../src/ui/message-window.ts'

/**
 * A tab lets go of the messages far from the reader (`message-window.ts`), and the reader never notices: scrolling a long
 * thread to its first message and back, the row under their eyes moves by exactly what they scrolled, whatever is let go
 * or read again above and below it. What is drawn stays bounded all the way.
 */

const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844 },
]

/** The messages of the thread: five pages. The export travels as one process argument, which stops at 128 kB. */
const messages = 400
/** Between two messages: the thread spans five days, so a day's divider moves up with each older page of its day. */
const apart = 17 * 60_000

const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const

/** A tool call and its result: their rows measure themselves as they are drawn, in the middle of a page's draw. */
const called = (index: number) => [
  { _tag: 'ToolCall', callId: `call-${index}`, tool: 'fs.read', input: { path: `/src/module-${index}.ts` } },
  { _tag: 'ToolResult', callId: `call-${index}`, output: 'export const value = 1', isError: false },
]

/** A `threads.export` document whose rows have many different heights, so an estimated height would show as a jump. */
const exported = (now: number) => ({
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: now,
  thread: {
    id: 'window',
    title: 'A long week',
    project: null,
    createdBy: human,
    createdAt: now - messages * apart,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `w${index + 1}`,
    thread: 'window',
    seq: index + 1,
    parts: [{ _tag: 'Text', text: `Row ${index + 1}.${'\n\nmore'.repeat((index * 7) % 11)}` }, ...(index % 6 === 1 ? called(index) : [])],
    author: index % 2 === 0 ? human : agent,
    onBehalfOf: null,
    correlationId: `w${index + 1}`,
    at: now - (messages - index) * apart,
  })),
})

const Imported = Schema.Struct({ id: Schema.String })

interface Walk {
  /** The frames where the row under the reader's eyes moved by something else than their scroll, with by how much. */
  readonly jumps: ReadonlyArray<string>
  readonly mostDrawn: number
  /** How often pages were let go or read again below the reader. */
  readonly changes: number
  readonly steps: number
}

/** Scrolls to one end of the thread in steps a reader could make, following one row across every frame. */
const walk = (page: import('@playwright/test').Page, direction: -1 | 1) =>
  Effect.promise(() =>
    page.evaluate(async (direction): Promise<Walk> => {
      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
      const column = document.getElementById('messages')
      if (scroller === null || column === null) throw new Error('the timeline drew no scroll box')
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const later = () => document.querySelector('[data-part="timeline-later-reserve"]')?.getAttribute('data-later') ?? ''
      const rows = () => [...column.querySelectorAll<HTMLElement>('[data-message-id]')]
      const inPane = () => {
        const pane = scroller.getBoundingClientRect()
        return rows().find(row => row.getBoundingClientRect().bottom > pane.top + pane.height / 2)
      }
      const jumps: Array<string> = []
      let mostDrawn = 0
      let changes = 0
      let through = later()
      let steps = 0
      for (let still = 0; still < 40 && steps < 4_000; steps += 1) {
        const row = inPane()
        const top = row?.getBoundingClientRect().top ?? 0
        const before = scroller.scrollTop
        scroller.scrollTop += direction * 240
        const moved = scroller.scrollTop - before
        // A range of fractional height lets the box go one pixel past its end, and the timeline puts it back.
        still = Math.abs(moved) < 2 ? still + 1 : 0
        for (let index = 0; index < 2; index += 1) {
          await frame()
          const now = later()
          if (now !== through) changes += 1
          through = now
          mostDrawn = Math.max(mostDrawn, rows().length)
          if (row === undefined) continue
          if (!row.isConnected) {
            jumps.push(`step ${steps}: the row under the reader was let go`)
            break
          }
          const off = row.getBoundingClientRect().top - (top - moved)
          if (Math.abs(off) > 2) {
            jumps.push(`step ${steps}: ${row.dataset.messageId ?? ''} off by ${off.toFixed(1)}`)
            break
          }
        }
      }
      return { jumps, mostDrawn, changes, steps }
    }, direction),
  )

const drawn = (page: import('@playwright/test').Page) =>
  Effect.promise(() =>
    page.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
      const ids = rows.map(row => row.textContent.match(/Row (\d+)\./)?.[1] ?? '')
      const box = document.querySelector('[id^="thread-scroll"]')
      return {
        // The box counts up from its end: what the scroll range still holds under the last message drawn.
        below: (box?.getBoundingClientRect().bottom ?? Number.NaN) - (box?.scrollTop ?? 0) - (rows.at(-1)?.getBoundingClientRect().bottom ?? 0),
        count: ids.length,
        first: Number(ids[0]),
        last: Number(ids.at(-1)),
        top: box?.scrollTop ?? Number.NaN,
      }
    }),
  )

describe('web: a long thread scrolled through and back', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the reader’s row still while far pages are let go and read again, on a desktop and a phone',
      () =>
        Effect.gen(function* () {
          const { openAt, pageErrors, invoke } = yield* openSession('[]')
          const imported = Schema.decodeUnknownSync(Imported)(yield* invoke('threads.import', { document: exported(Date.UTC(2026, 11, 23, 9)), asNew: true }))
          const walked = Effect.fnUntraced(function* (viewport: Viewport) {
            const page = yield* openAt(viewport, `/?panel=p1&view=thread&thread=${encodeURIComponent(imported.id)}`)
            const newest = `#messages [data-message-id]:has-text("Row ${messages}.")`
            yield* seeVisible(page, newest, 20_000)

            // A press in the newest message leaves the focus there, and the pages between are let go all the same.
            const focused = yield* Effect.promise(() =>
              page.evaluate(() => {
                const button = [...document.querySelectorAll<HTMLElement>('#messages button')].at(-1)
                button?.focus({ preventScroll: true })
                return button !== undefined && document.activeElement === button
              }),
            )
            assert.isTrue(focused, 'a button of the newest message holds the focus')
            const up = yield* walk(page, -1)
            yield* Console.log(`${viewport.name} up: ${JSON.stringify({ ...up, jumps: up.jumps.slice(0, 5) })}`)
            assert.deepStrictEqual(up.jumps, [], `${viewport.name}: scrolling up`)
            assert.isAbove(up.changes, 0, 'pages below the reader were let go')
            assert.isAtMost(up.mostDrawn, windowLimit + 80)
            const oldest = yield* drawn(page)
            assert.strictEqual(oldest.first, 1, 'the first message is reached')
            // More than 100 messages are let go by now: the scroll bar still counts them.
            assert.isAbove(oldest.below, 4 * viewport.height, 'the space of the messages let go is kept')

            // A selection holds what it spans: Copy takes the same text after a read as before it.
            const selected = yield* Effect.promise(() =>
              page.evaluate(() => {
                const row = document.querySelector('#messages [data-message-id]')
                if (row !== null) getSelection()?.selectAllChildren(row)
                return getSelection()?.toString() ?? ''
              }),
            )
            assert.include(selected, 'Row 1.')
            yield* Effect.promise(() => page.evaluate(() => getSelection()?.removeAllRanges()))

            // The button skips the pages between: the newest message is in the pane at once.
            yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
            yield* seeVisible(page, newest, 20_000)
            assert.isAbove((yield* drawn(page)).top, -1)
            yield* walk(page, -1)
            const down = yield* walk(page, 1)
            yield* Console.log(`${viewport.name} down: ${JSON.stringify({ ...down, jumps: down.jumps.slice(0, 5) })}`)
            assert.deepStrictEqual(down.jumps, [], `${viewport.name}: scrolling back down`)
            assert.isAtMost(down.mostDrawn, windowLimit + 80)
            const back = yield* drawn(page)
            assert.strictEqual(back.last, messages, 'the newest message is reached')
            assert.isAbove(back.top, -1, 'and the box rests at its end')
            assert.isAtMost(back.top, 0, 'exactly: past it the browser stops following')

            return { name: viewport.name, page }
          })
          const pages = yield* Effect.forEach(viewports, walked, { concurrency: 'unbounded' })

          // Back at the end, the reader follows it again: a message arriving below stays in view.
          const text = Array.from({ length: 12 }, (_, line) => `Arrived, line ${line + 1}.`).join('\n\n')
          yield* invoke('messages.send', { thread: imported.id, parts: [{ _tag: 'Text', text }] })
          for (const { name, page } of pages) {
            yield* seeVisible(page, '#messages [data-message-id]:has-text("Arrived, line 1.")', 20_000)
            assert.isAbove((yield* drawn(page)).top, -1, `${name}: the box follows the end`)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium once, then walks a 400-message thread frame by frame, three times per viewport (side by side).
      240_000,
    )
  })
})
