import { assert, describe, it } from '@effect/vitest'
import { Console, Effect, Schema } from 'effect'
import { platform, seeAttached } from '@notrecode/web-plugin/testing'
import { desktop, phone, evenRows, unevenRows, frames, scrollTo, aside, openedOn, ReadingGrowth, readingFarUp } from './reading-kept.ts'

/** Rows that grow, messages that come and pages that land move no text the reader is looking at. */

describe('web: the text being read stays where it is', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    /**
     * A height that comes while the reader scrolls must move their text by nothing: what they scrolled is the whole
     * move, wherever in the column the row that grew stands once the scroll has passed it.
     */
    for (const { grows, under } of [
      { grows: 'a row the reader scrolled past', under: false },
      { grows: 'a row under the reader', under: true },
    ])
      it.effect(
        `keeps the text at the scrolled place when ${grows} grows during the scroll, on a phone without scroll anchoring`,
        () =>
          Effect.gen(function* () {
            const { page, pageErrors } = yield* openedOn(phone, evenRows(0), false, false)
            const anchoring = yield* Effect.promise(() =>
              page.evaluate(() => {
                const scroller = document.querySelector('[id^="thread-scroll"]')
                return scroller === null ? '' : getComputedStyle(scroller).overflowAnchor
              }),
            )
            assert.strictEqual(anchoring, 'none')
            yield* scrollTo(page, -4000)
            yield* frames(page, 20)
            const plan = yield* Effect.promise(() =>
              page.evaluate(below => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                if (scroller === null) throw new Error('the timeline drew no scroll box')
                const pane = scroller.getBoundingClientRect()
                const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
                const middle = rows.find(row => {
                  const box = row.getBoundingClientRect()
                  return box.height > 0 && box.top <= pane.top + pane.height / 2 && box.bottom >= pane.top + pane.height / 2
                })
                if (middle === undefined) throw new Error('no row at the middle of the pane')
                const step = Math.ceil((middle.getBoundingClientRect().bottom - pane.top) / 4)
                const scrolled = step * 4
                const after = rows
                  .map(row => {
                    const box = row.getBoundingClientRect()
                    return { row, top: box.top - scrolled, bottom: box.bottom - scrolled }
                  })
                  .filter(each => each.bottom > pane.top + 40 && each.top < pane.bottom - 40)
                const seen = after.find(each => each.top >= pane.top + 40)?.row ?? after[0]?.row
                if (seen === undefined)
                  throw new Error(
                    `no row in the pane after the scroll: pane ${String(Math.round(pane.height))} px, scrolled ${String(scrolled)} px, ${String(rows.length)} rows`,
                  )
                // The row that grows: one the whole scroll leaves under the pane, or the one it leaves above it.
                const target = below
                  ? rows.find(row => {
                      const box = row.getBoundingClientRect()
                      return box.height > 0 && box.top - scrolled >= pane.bottom
                    })
                  : middle
                if (target === undefined)
                  throw new Error(`no row wholly under the pane: bottom ${String(Math.round(pane.bottom))} px, scrolled ${String(scrolled)} px`)
                const from = scroller.scrollTop
                const growth = { grown: false }
                const grow = () => {
                  if (growth.grown) return
                  // The scroll has to have moved, and a row the reader passed has to be out of sight before it grows.
                  if (scroller.scrollTop === from) return
                  if (!below && target.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top + 0.5) return
                  target.style.paddingBottom = '240px'
                  growth.grown = true
                }
                Object.assign(globalThis, { readingGrowth: growth })
                scroller.addEventListener('scroll', grow, { passive: true })
                return {
                  step,
                  readId: seen.getAttribute('data-message-id') ?? '',
                  readTop: Math.round(seen.getBoundingClientRect().top),
                }
              }, under),
            )
            yield* Effect.promise(() => page.mouse.move(phone.width / 2, phone.height / 2))
            const wrong: Array<string> = []
            yield* Effect.all(
              Array.from({ length: 4 }, () => Effect.promise(() => page.mouse.wheel(0, plan.step))),
              { concurrency: 'unbounded' },
            )
            yield* frames(page, 60)
            const growth = yield* Effect.promise(() => page.evaluate('globalThis.readingGrowth')).pipe(Effect.map(Schema.decodeUnknownSync(ReadingGrowth)))
            const landed = yield* Effect.promise(() =>
              page.evaluate(id => {
                const row = document.querySelector(`#messages [data-message-id="${CSS.escape(id)}"]`)
                return row === null ? null : Math.round(row.getBoundingClientRect().top)
              }, plan.readId),
            )
            const scrolled = plan.step * 4
            if (!growth.grown) wrong.push(`${grows} never grew while the scroll moved`)
            if (!(Math.abs((landed ?? Number.POSITIVE_INFINITY) - (plan.readTop - scrolled)) <= 2))
              wrong.push(`the row the reader sees moved ${String((landed ?? 0) - plan.readTop)} px instead of ${String(-scrolled)} px`)
            assert.deepStrictEqual(wrong, [], 'the text moves by what the reader scrolls, and by nothing else')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        120_000,
      )

    for (const viewport of [desktop, phone])
      it.effect(
        `keeps the text in place when a new message comes while the reader is scrolled up, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const { id, page, invoke, pageErrors } = yield* openedOn(viewport, unevenRows(1000))
            yield* Effect.promise(() => page.mouse.move(viewport.width / 2, viewport.height / 2))
            const wrong: Array<string> = []
            let come = 0
            for (const up of [600, 4000])
              for (const lines of [0, 40])
                for (const turning of [false, true]) {
                  come += 1
                  yield* scrollTo(page, -up)
                  yield* frames(page, 20)
                  const read = yield* Effect.promise(() =>
                    page.evaluateHandle(() => {
                      const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                      const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
                      const row = rows.find(each => scroller !== null && each.getBoundingClientRect().bottom > scroller.getBoundingClientRect().top + 100)
                      if (row === undefined) throw new Error('no row in the pane')
                      const from = row.getBoundingClientRect().top
                      return () => Math.round(row.getBoundingClientRect().top - from)
                    }),
                  )
                  const text = `New ${come}.${'\n\nmore'.repeat(lines)}`
                  yield* Effect.all(
                    [
                      invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text }] }),
                      turning ? Effect.promise(() => page.mouse.wheel(0, -30)) : Effect.void,
                    ],
                    { concurrency: 'unbounded' },
                  )
                  yield* seeAttached(page, `#messages [data-message-id]:has-text("New ${come}.")`)
                  yield* frames(page, 20)
                  const by = yield* Effect.promise(() => read.evaluate(moved => moved()))
                  const off = by - (turning ? 30 : 0)
                  const named = `${up} px up, ${lines === 0 ? 'one line' : 'taller than the pane'}${turning ? ', the wheel turning' : ''}`
                  yield* Console.log(`NEW ${viewport.name}, ${named}: ${off} px`)
                  if (Math.abs(off) > 2) wrong.push(`${named}: ${off} px`)
                }
            assert.deepStrictEqual(wrong, [], 'the text moves by what the reader scrolls, and by nothing else')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        120_000,
      )

    // The browser scrolls beside the page's own work. A turn it has made and the page has not drawn yet is read back against
    // the new height of the list, too far by all that rows drawn above in between are high.
    for (const viewport of [desktop, phone])
      it.effect(
        `a turn of the wheel the page has not drawn yet moves the text by what it turned when rows change, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const { page, pageErrors } = yield* openedOn(viewport, unevenRows(1000))
            yield* Effect.promise(() => page.mouse.move(viewport.width / 2, viewport.height / 2))
            const clock = yield* aside(page)
            // Answered once the browser has drawn, which it does while the page is held on the request.
            yield* Effect.promise(() =>
              page.route('**/browser-drew', async route => {
                await clock.evaluate(async () => {
                  for (let count = 0; count < 3; count += 1) await new Promise(resolve => requestAnimationFrame(resolve))
                })
                await route.fulfill({ body: '' })
              }),
            )
            yield* Effect.promise(() =>
              page.evaluate(() => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                const older = document.querySelector('[data-part="timeline-history-reserve"]')
                if (older === null || scroller === null) throw new Error('the timeline drew no scroll box')
                const drawn = () => [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
                const top = (element: Element | undefined) => element?.getBoundingClientRect().top ?? Number.NaN
                let read: HTMLElement | undefined
                let from = 0
                const changes = {
                  'an older page': () =>
                    older.after(
                      ...drawn()
                        .slice(0, 5)
                        .map(row => row.cloneNode(true)),
                    ),
                  'a row above grows': () => {
                    const late = document.createElement('div')
                    late.style.height = '120px'
                    drawn()
                      .findLast(each => each.getBoundingClientRect().bottom < top(scroller))
                      ?.append(late)
                  },
                  'a new message': () => {
                    const last = drawn().at(-1)
                    last?.after(last.cloneNode(true))
                  },
                }
                Object.assign(globalThis, {
                  readFrom: () => {
                    read = drawn().find(each => each.getBoundingClientRect().bottom > top(scroller) + 100)
                    from = top(read)
                  },
                  moved: () => Math.round(top(read) - from),
                  // Whether the change came before the page drew the turn.
                  change: (what: keyof typeof changes) => {
                    if (Math.abs(top(read) - from) > 1) return false
                    const held = new XMLHttpRequest()
                    held.open('GET', '/browser-drew', false)
                    held.send()
                    const height = scroller.scrollHeight
                    changes[what]()
                    if (scroller.scrollHeight === height) throw new Error(`the list is as high as before: ${what}`)
                    return true
                  },
                })
              }),
            )
            yield* scrollTo(page, -4000)
            const wrong: Array<string> = []
            for (const what of ['an older page', 'a row above grows', 'a new message'])
              for (const time of [1, 2, 3]) {
                let before = false
                for (let tries = 0; tries < 20 && !before; tries += 1) {
                  yield* frames(page, 20)
                  yield* Effect.promise(() => page.evaluate('readFrom()'))
                  yield* Effect.promise(() => page.mouse.wheel(0, -30))
                  before = (yield* Effect.promise(() => page.evaluate(`change(${JSON.stringify(what)})`))) === true
                }
                assert.isTrue(before, `the turn came before the change: ${what}`)
                yield* frames(page, 20)
                const by = Number(yield* Effect.promise(() => page.evaluate('moved()')))
                yield* Console.log(`TURN ${viewport.name}, ${what} ${String(time)}: ${String(by)} px`)
                if (!(Math.abs(by - 30) <= 2)) wrong.push(`${what} ${String(time)}: ${String(by)} px instead of 30`)
              }
            assert.deepStrictEqual(wrong, [], 'the text moves by what the reader scrolls, and by nothing else')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        120_000,
      )

    it.effect(
      'stays at the newest message when it grows in the change that lands an older page',
      () =>
        Effect.gen(function* () {
          const { page, pageErrors } = yield* openedOn(desktop)
          const { grown, top } = yield* Effect.promise(() =>
            page.evaluate(async () => {
              const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
              const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
              const [first, last] = [rows[0], rows.at(-1)]
              const older = document.querySelector('[data-part="timeline-history-reserve"]')
              if (scroller === null || first === undefined || last === undefined || older === null) throw new Error('no rows at the end')
              const from = last.offsetHeight
              last.style.paddingBottom = '300px'
              older.after(first.cloneNode(true))
              for (let count = 0; count < 5; count += 1) await new Promise(resolve => requestAnimationFrame(resolve))
              return { grown: last.offsetHeight - from, top: Math.round(scroller.scrollTop) }
            }),
          )
          assert.isAtLeast(grown, 250, 'the newest message grew')
          assert.strictEqual(top, 0, 'the pane still ends at the newest message')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      120_000,
    )

    for (const viewport of [desktop, phone])
      it.effect(
        `keeps the text in place when rows under it grow in the change that lands an older page, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const { page, pageErrors } = yield* openedOn(viewport)
            yield* readingFarUp(page)
            const moved = yield* Effect.promise(() =>
              page.evaluate(async () => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                const rows = [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
                const pane = scroller?.getBoundingClientRect()
                const first = rows[0]
                const under = rows.find(row => pane !== undefined && row.getBoundingClientRect().top > pane.bottom + 200)
                const read = rows.find(row => pane !== undefined && row.getBoundingClientRect().top > pane.top)
                const older = document.querySelector('[data-part="timeline-history-reserve"]')
                if (first === undefined || under === undefined || read === undefined || older === null) throw new Error('no rows around the reader')
                const from = read.getBoundingClientRect().top
                // One change, as when a turn's clock times are drawn while the page before it lands. The new row stands right
                // after the space for older messages: behind a line that is no message, it would not be the first row.
                under.style.paddingBottom = '300px'
                older.after(first.cloneNode(true))
                for (let count = 0; count < 5; count += 1) await new Promise(resolve => requestAnimationFrame(resolve))
                return { by: Math.round(read.getBoundingClientRect().top - from), grown: under.style.paddingBottom }
              }),
            )
            assert.strictEqual(moved.grown, '300px', 'the row under the reader grew')
            assert.isAtMost(Math.abs(moved.by), 2, `the text moved by ${String(moved.by)} px`)
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        120_000,
      )
  })
})
