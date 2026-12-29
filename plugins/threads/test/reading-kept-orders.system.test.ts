import { assert, describe, it } from '@effect/vitest'
import { Console, Effect, Schema } from 'effect'
import { platform } from '@notrecode/web-plugin/testing'
import { desktop, phone, unevenRows, frames, scrollTo, openedOn } from './reading-kept.ts'

/** The four longest cases of a jump, in a file of their own: each takes 25 to 50 s, and a queued run of one file ends after 10 min. */

describe('web: a message jumped to, while the thread changes around it', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    // The thread changes around a reader in any order: the page before, the page after, heights that come late (a picture, a
    // highlighted code block) and a new message. These orders differ most; each takes long (^prmslw4q), so not all 24 are here.
    // `follows`: whether the browser itself follows a row that grows (scroll anchoring). Safari before 27 does not.
    const readers = [
      { viewport: desktop, follows: true, on: 'a desktop', order: ['older', 'newer', 'late', 'new'] },
      { viewport: desktop, follows: true, on: 'a desktop', order: ['newer', 'older', 'new', 'late'] },
      { viewport: phone, follows: true, on: 'a phone', order: ['newer', 'late', 'older', 'new'] },
      { viewport: phone, follows: false, on: 'a phone without scroll anchoring', order: ['newer', 'older', 'late', 'new'] },
    ]
    for (const { viewport, follows, on, order } of readers)
      it.effect(
        `the message jumped to stays where it is while the thread changes around it, ${order.join(', ')}, on ${on}`,
        () =>
          Effect.gen(function* () {
            const own = 1000
            const layout = unevenRows(own)
            const { id, page, link, invoke, pageErrors } = yield* openedOn(viewport, layout)
            const send = (way: 'asc' | 'desc') =>
              Effect.sync(() => {
                const message = link.beside?.held.get(way)
                link.beside?.sent.add(way)
                if (message !== undefined) link.client?.send(message)
              })
            const wrong: Array<string> = []
            const anchoring = yield* Effect.promise(() =>
              page.evaluate(on => {
                const sheet = new CSSStyleSheet()
                if (!on) sheet.replaceSync('* { overflow-anchor: none !important }')
                document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
                const scroller = document.querySelector('[id^="thread-scroll"]')
                return scroller === null ? '' : getComputedStyle(scroller).overflowAnchor
              }, follows),
            )
            assert.strictEqual(anchoring, follows ? 'auto' : 'none')
            yield* frames(page, 10)
            yield* scrollTo(page, -4000)
            yield* Effect.promise(() => page.locator('[data-part="thread-own"]').waitFor({ state: 'visible' }))
            yield* Effect.promise(() => page.mouse.move(viewport.width / 2, viewport.height / 2))
            link.besideAsked.clear()
            const beside = { held: new Map<'asc' | 'desc', string | Buffer>(), sent: new Set<'asc' | 'desc'>() }
            link.beside = beside
            yield* Effect.promise(() =>
              page.evaluate(row => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                const places: Array<number> = []
                const reading = { places, grows: false, grown: 0 }
                const drawn = () => [...document.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
                const under = () => drawn().find(each => scroller !== null && each.getBoundingClientRect().top > scroller.getBoundingClientRect().bottom)
                const grow = (element: HTMLElement | undefined) => {
                  if (element === undefined) return
                  element.style.paddingBottom = '240px'
                  reading.grown += 1
                }
                Object.assign(globalThis, {
                  reading,
                  heightsCome: () => {
                    const above = drawn().filter(each => scroller !== null && each.getBoundingClientRect().bottom < scroller.getBoundingClientRect().top)
                    grow(above.at(-1))
                    grow(under())
                  },
                })
                // Rows are drawn one by one, and what draws one may read the layout: the browser then follows the rows
                // drawn so far, before the timeline has seen any of them.
                const list = document.querySelector('#messages')
                const insert = Node.prototype.insertBefore
                Node.prototype.insertBefore = function <T extends Node>(this: Node, node: T, before: Node | null) {
                  insert.call(this, node, before)
                  if (list?.contains(this) !== true) return node
                  if (reading.grows) {
                    reading.grows = false
                    grow(under())
                  }
                  list.getBoundingClientRect()
                  return node
                }
                const look = () => {
                  requestAnimationFrame(look)
                  const message = drawn().find(each => each.textContent?.includes(`${row}.`))
                  if (message !== undefined && scroller !== null)
                    reading.places.push(Math.round(message.getBoundingClientRect().top - scroller.getBoundingClientRect().top))
                }
                look()
                document.querySelector<HTMLElement>('[data-part="thread-own"]')?.click()
              }, `Row ${own}`),
            )
            yield* Effect.promise(() => page.waitForFunction('globalThis.reading.places.length > 10', undefined, { timeout: 20_000 }))
            for (let count = 0; count < 600 && beside.held.size < 2; count += 1) yield* frames(page, 1)
            assert.sameMembers([...beside.held.keys()], ['asc', 'desc'], `the pages on both sides were asked for: ${order.join(', ')}`)
            const place = Effect.promise(() => page.evaluate('globalThis.reading.places')).pipe(
              Effect.map(Schema.decodeUnknownSync(Schema.Array(Schema.Number))),
            )
            const places = yield* place
            let expected = places[0] ?? Number.NaN
            const check = Effect.fn('place checked')(function* (after: string) {
              const now = (yield* place).at(-1) ?? Number.NaN
              if (!(Math.abs(now - expected) <= 2)) wrong.push(`${order.join(', ')}: ${now - expected} px after ${after}`)
              // Each step is judged on its own.
              expected = now
            })
            yield* check('the jump')
            for (const happening of order) {
              if (happening === 'older') {
                // A turn's clock times come with the page before it, so rows under the reader grow in the same change.
                yield* Effect.promise(() => page.evaluate('globalThis.reading.grows = true'))
                yield* send('desc')
              }
              if (happening === 'newer') yield* send('asc')
              if (happening === 'late') yield* Effect.promise(() => page.evaluate('globalThis.heightsCome()'))
              if (happening === 'new') yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: 'One more.' }] })
              yield* frames(page, 8)
              yield* check(happening)
              yield* Effect.promise(() => page.mouse.wheel(0, -30))
              expected += 30
              yield* frames(page, 6)
              yield* check(`the scroll after ${happening}`)
            }
            const rowNumbers = () =>
              Effect.promise(() =>
                page.evaluate(() =>
                  [...document.querySelectorAll('#messages [data-message-id]')].map(row => Number(/Row (\d+)\./u.exec(row.textContent ?? '')?.[1] ?? 0)),
                ),
              )
            let earlierDrawn = false
            for (let count = 0; count < 600 && !earlierDrawn; count += 1) {
              yield* frames(page, 1)
              earlierDrawn = (yield* rowNumbers()).some(row => row > 0 && row < 998)
            }
            if (!earlierDrawn) wrong.push(`${order.join(', ')}: the page before never landed`)
            let laterDrawn = false
            for (let count = 0; count < 600 && !laterDrawn; count += 1) {
              yield* frames(page, 1)
              laterDrawn = (yield* rowNumbers()).some(row => row > 1003)
            }
            if (!laterDrawn) wrong.push(`${order.join(', ')}: the page after never landed`)
            // One row under the reader grew with the older page, and one above and one under when the late heights came:
            // fewer means a change landed outside its step, and the order was not the one named.
            const grown = yield* Effect.promise(() => page.evaluate('globalThis.reading.grown'))
            if (grown !== 3) wrong.push(`${order.join(', ')}: ${String(grown)} rows grew instead of 3`)
            yield* Console.log(`PROMISE ${on}, ${order.join(', ')}: ${JSON.stringify(wrong)}`)
            assert.deepStrictEqual(wrong, [], 'the text moves by what the reader scrolls, and by nothing else')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        120_000,
      )
  })
})
