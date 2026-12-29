import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Console, Effect, Option, Schema } from 'effect'
import { onCalls, openSession, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The thread list's end sentinel reads the pages after the first only while its end is really in view, until the person
 * scrolls: the page after the first is still read ahead two screens as before, nobody scrolling reads fewer pages than
 * all of them while the end is out of view, and a scroll puts the shared read-ahead back so the next page arrives.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }
const Created = Schema.Struct({ id: Schema.String })

/**
 * Records every call the page sends through its own WebSocket, in order, and can hold back the answers of `threads.facts`
 * from the third page on (`holdAfter`), so a test sees the page while its last page's facts have not arrived.
 */
interface Line {
  lists: number
  listAnswers: number
  readonly pending: Set<string>
  readonly operations: Map<string, string>
  readonly calls: Array<string>
  readonly waiters: Array<() => void>
  readonly held: Array<() => void>
  holdAfter: number | undefined
  sent: number
  answered: number
}
const newLine = (): Line => ({
  lists: 0,
  listAnswers: 0,
  pending: new Set(),
  operations: new Map(),
  calls: [],
  waiters: [],
  held: [],
  holdAfter: undefined,
  sent: 0,
  answered: 0,
})
const decodeCall = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ _tag: Schema.Literals(['Invoke', 'Stream']), id: Schema.String, operation: Schema.String })),
)
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Struct({ id: Schema.String })))

const throughLine = (page: Page, line: Line) =>
  Effect.promise(() =>
    page.routeWebSocket(
      () => true,
      ws => {
        if (ws.protocols().includes('vite-hmr')) {
          ws.connectToServer()
          return
        }
        const server = ws.connectToServer()
        onCalls(ws, message => {
          const call = Option.getOrUndefined(decodeCall(String(message)))
          if (call !== undefined && call._tag === 'Invoke') {
            line.pending.add(call.id)
            line.operations.set(call.id, call.operation)
            line.sent += 1
            line.calls.push(`${call.operation} ${String(message).slice(0, 200)}`)
            if (call.operation === 'threads.list') line.lists += 1
          }
          server.send(message)
        })
        const settleAnswer = (id: string | undefined, operation: string | undefined, message: string | Buffer) => {
          if (id !== undefined && line.pending.delete(id)) {
            line.answered += 1
            if (operation === 'threads.list') line.listAnswers += 1
          }
          ws.send(message)
          for (const waiter of line.waiters.splice(0)) waiter()
        }
        server.onMessage(message => {
          const id = Option.getOrUndefined(decodeAnswer(String(message)))?.id
          const operation = id === undefined ? undefined : line.operations.get(id)
          const holding = line.holdAfter !== undefined && line.listAnswers >= line.holdAfter
          if (id !== undefined && holding && operation === 'threads.facts') {
            line.held.push(() => settleAnswer(id, operation, message))
            return
          }
          settleAnswer(id, operation, message)
        })
      },
    ),
  )

/** The page's frames: `count` animation frames pass before the next check. */
const frames = (page: Page, count: number) =>
  page.evaluate(
    (total: number) =>
      new Promise<void>(resolve => {
        let left = total
        const step = () => {
          left -= 1
          if (left <= 0) resolve()
          else requestAnimationFrame(step)
        }
        requestAnimationFrame(step)
      }),
    count,
  )

/** Waits until every call answered and the page sent nothing for twelve frames: the list is drawn and quiet. */
const settle = (page: Page, line: Line) =>
  Effect.promise(async () => {
    await page.waitForFunction(
      () =>
        document.querySelector('#thread-list-island [data-part="list-checking"]') === null && document.querySelector('#thread-list [data-section]') !== null,
      undefined,
      { timeout: 90_000 },
    )
    for (;;) {
      while (line.pending.size > 0) await new Promise<void>(resolve => line.waiters.push(resolve))
      const sent = line.sent
      const answered = line.answered
      await frames(page, 12)
      if (line.pending.size === 0 && line.sent === sent && line.answered === answered) return
    }
  })

/** What the list shows now: the two end elements, the busy marks, the rows drawn. */
const stateOf = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(() => ({
      older: document.querySelector('#thread-list #threads-older') !== null,
      more: document.querySelector('#thread-list #threads-more') !== null,
      busy: document.querySelectorAll('[aria-busy="true"]').length,
      rows: document.querySelectorAll('#thread-list li[data-thread]').length,
      checking: document.querySelector('#thread-list-island [data-part="list-checking"]') !== null,
    })),
  )

/** Waits for the end sentinel: until the page's last facts have passed, the list shows "Show older" in its place. */
const sentinelMounted = (page: Page) =>
  Effect.promise(() =>
    page.waitForSelector('#thread-list #threads-more', { state: 'attached', timeout: 20_000 }).then(
      () => true,
      () => false,
    ),
  )

describe('web: the thread list reads further pages only while its end is in view', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'reads one page ahead at a start, then only while its end is in view, and reads ahead again after a scroll',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, invoke } = yield* openSession('[]')
          // 200 threads, every fifth pinned: Pinned keeps rows drawn while the largest section, Earlier, is folded.
          for (let index = 0; index < 200; index += 1) {
            const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: `Thread ${String(index).padStart(3, '0')}` }))
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Message ${String(index)}` }] })
            if (index % 5 === 0) yield* invoke('threads.mark', { thread: id, pinned: true })
          }
          const page = yield* open(desktop)
          const origin = new URL(page.url()).origin
          const line = newLine()
          yield* throughLine(page, line)
          // The folds are stored as the page stores them, at the document start of the cold load so nothing before it counts.
          const folds = JSON.stringify({ collapsed: ['section:earlier'], expandedParents: [] })
          yield* Effect.promise(() =>
            page.addInitScript((stored: string) => {
              localStorage.clear()
              localStorage.setItem('notrecode.thread-list.folds', stored)
            }, folds),
          )
          yield* Effect.promise(() => page.goto(`${origin}/`, { timeout: 60_000 }))
          yield* settle(page, line)
          // The page reads its last page's facts after the settle: the end sentinel comes once they pass, so wait for it
          // by the page's own state instead of reading the counts in between.
          const more = yield* sentinelMounted(page)
          const count = line.lists
          const rows = yield* Effect.promise(() => page.locator('#thread-list li[data-thread]').count())
          const state = yield* stateOf(page)
          const report = `state ${JSON.stringify(state)}; calls in order: ${line.calls.join(' | ')}`
          yield* Console.log(`read-ahead cold start: ${report}`)
          // 200 threads make 7 pages of 30; at this start the rule allows the first page, the page after it read ahead two
          // screens, and the one more page read while the end was in view, beside the shell's own setup check.
          assert.isAtMost(
            count,
            4,
            `at most 4 threads.list calls: the shell's setup check (limit 1), the first page, the page after it read ahead two screens, and the one more page read while the end was in view; got ${String(count)} calls and ${String(rows)} rows; ${report}`,
          )
          assert.isTrue(more, `the end sentinel is mounted under the rows read: calls=${String(count)} rows=${String(rows)}; ${report}`)
          const end = yield* Effect.promise(() =>
            page.evaluate(
              () =>
                new Promise<{ inView: boolean }>(resolve => {
                  const sentinel = document.querySelector('#thread-list #threads-more')
                  if (sentinel === null) {
                    resolve({ inView: false })
                    return
                  }
                  let box: Element | null = null
                  for (let parent = sentinel.parentElement; parent !== null; parent = parent.parentElement) {
                    const overflow = getComputedStyle(parent).overflowY
                    if (overflow === 'auto' || overflow === 'scroll') {
                      box = parent
                      break
                    }
                  }
                  const observer = new IntersectionObserver(
                    entries => {
                      observer.disconnect()
                      resolve({ inView: entries.some(entry => entry.isIntersecting) })
                    },
                    { root: box, rootMargin: '0px' },
                  )
                  observer.observe(sentinel)
                }),
            ),
          )
          assert.isFalse(end.inView, `the end of the list is not in view at the cold start; ${report}`)
          // Scrolling the list to its end puts the read-ahead back: the next page arrives.
          yield* Effect.promise(() => page.locator('#thread-list #threads-more').evaluate(sentinel => sentinel.scrollIntoView({ block: 'end' })))
          yield* Effect.promise(() =>
            page.waitForFunction(before => document.querySelectorAll('#thread-list li[data-thread]').length > before, rows, { timeout: 20_000 }),
          )
          assert.isAbove(line.lists, count, 'scrolling the list read the next page')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, 200 threads seeded through the operations, and one cold page load.
      240_000,
    )

    it.effect(
      'the end sentinel comes once the facts answer of the third page passes, with the facts answers held back until then',
      () =>
        Effect.gen(function* () {
          const { open, pageErrors, invoke } = yield* openSession('[]')
          for (let index = 0; index < 200; index += 1) {
            const { id } = yield* Schema.decodeUnknownEffect(Created)(yield* invoke('threads.create', { title: `Thread ${String(index).padStart(3, '0')}` }))
            yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Message ${String(index)}` }] })
            if (index % 5 === 0) yield* invoke('threads.mark', { thread: id, pinned: true })
          }
          const page = yield* open(desktop)
          const origin = new URL(page.url()).origin
          const line = newLine()
          line.holdAfter = 3
          yield* throughLine(page, line)
          const folds = JSON.stringify({ collapsed: ['section:earlier'], expandedParents: [] })
          yield* Effect.promise(() =>
            page.addInitScript((stored: string) => {
              localStorage.clear()
              localStorage.setItem('notrecode.thread-list.folds', stored)
            }, folds),
          )
          yield* Effect.promise(() => page.goto(`${origin}/`, { timeout: 60_000 }))
          // Wait for the third page's answer and every answer still pending except the held facts reads, then for the page to be quiet.
          yield* Effect.promise(async () => {
            while (!(line.listAnswers >= 3 && line.held.length > 0 && line.pending.size === line.held.length))
              await new Promise<void>(resolve => line.waiters.push(resolve))
          })
          yield* Effect.promise(() => frames(page, 12))
          const before = yield* stateOf(page)
          const heldCount = line.held.length
          // Release the held answers: the list gets the facts of its rows, and the end sentinel must come if the list is right.
          line.holdAfter = undefined
          for (const deliver of line.held.splice(0)) deliver()
          const more = yield* sentinelMounted(page)
          const after = yield* stateOf(page)
          const report = `held facts answers ${String(heldCount)}; before ${JSON.stringify(before)}; after ${JSON.stringify(after)}; calls in order: ${line.calls.join(' | ')}`
          yield* Console.log(`held third page: ${report}`)
          assert.isTrue(more, `after the held facts answers passed, #threads-more comes: ${report}`)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
