import { assert, describe, it } from '@effect/vitest'
import { Console, Effect, Path } from 'effect'
import { platform, shootInto } from '@notrecode/web-plugin/testing'
import { desktop, phone, narrow, evenRows, cardAbove, unevenRows, scrollTo, openedOn } from './reading-kept.ts'

/** A jump lands on the message at once and leaves it to the reader: what they scroll next moves the text by that and by nothing else. */

describe('web: a message jumped to', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    for (const viewport of [desktop, phone, narrow])
      it.effect(
        `one press goes to the own last message, far back, also when the server gives no answer at first, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const path = yield* Path.Path
            const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '../artifacts') })
            const own = 1001
            const { page, link, pageErrors } = yield* openedOn(viewport, evenRows(own))
            const going = page.locator('[data-part="thread-going"]')
            const button = page.locator('[data-part="thread-own"]')
            const row = page.locator('#messages [data-message-id]').filter({ hasText: `Row ${own}.` })
            yield* scrollTo(page, -4000)
            yield* Effect.promise(() => button.waitFor({ state: 'visible' }))
            yield* shoot(page, `own-last-${viewport.name}.webp`)
            // The page around a message is asked for without a cursor.
            link.tail = true
            link.only = '"around"'
            link.pages = 'hold'
            yield* Effect.promise(() => button.click())
            yield* Effect.promise(() => going.filter({ hasText: 'waiting for the server' }).waitFor({ state: 'visible', timeout: 20_000 }))
            yield* shoot(page, `own-last-waits-${viewport.name}.webp`)
            assert.isAtLeast(link.lost, 1, 'the ask got no answer')
            link.pages = 'pass'
            // Nobody presses again: the next ask is the page's own, 16 seconds after the one before.
            yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 40_000 }))
            yield* Effect.promise(() => going.waitFor({ state: 'detached' }))
            yield* shoot(page, `own-last-there-${viewport.name}.webp`)
            const around = yield* Effect.promise(() => page.locator('#messages').innerText())
            assert.include(around, `Row ${own - 1}.`, 'what led to it is there')
            assert.include(around, `Row ${own + 1}.`, 'and what followed')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        240_000,
      )

    for (const viewport of [desktop, phone])
      it.effect(
        `draws the message jumped to at its place from its first frame, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const own = 1000
            const { page, link, pageErrors } = yield* openedOn(viewport, unevenRows(own))
            yield* scrollTo(page, -4000)
            yield* Effect.promise(() => page.locator('[data-part="thread-own"]').waitFor({ state: 'visible' }))
            // The pages above and below stay away: only the jump itself moves the message.
            link.only = '"cursor"'
            link.pages = 'hold'
            const places = yield* Effect.promise(() =>
              page.evaluate(async row => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                const button = document.querySelector<HTMLElement>('[data-part="thread-own"]')
                if (scroller === null || button === null) throw new Error('the timeline drew no scroll box or no button')
                const places: Array<number> = []
                button.click()
                for (let frame = 0; frame < 1200 && places.length < 60; frame += 1) {
                  await new Promise(resolve => requestAnimationFrame(resolve))
                  const drawn = [...document.querySelectorAll('#messages [data-message-id]')].find(each => each.textContent?.includes(`${row}.`))
                  if (drawn !== undefined) places.push(Math.round(drawn.getBoundingClientRect().top - scroller.getBoundingClientRect().top))
                }
                return places
              }, `Row ${own}`),
            )
            const moves = places.filter((place, index) => index === 0 || place !== places[index - 1])
            const placed = places.findIndex(place => place !== places[0])
            yield* Console.log(`first frames of a jump, ${viewport.name}: ${JSON.stringify({ placed, moves })}`)
            assert.strictEqual(places.length, 60, 'the message was drawn')
            assert.strictEqual(moves.length, 1, 'the reader never sees it anywhere else')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        240_000,
      )

    for (const viewport of [desktop, phone])
      it.effect(
        `keeps a scroll made in the first frame of a jump, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const own = 1000
            const { page, link, pageErrors } = yield* openedOn(viewport, unevenRows(own))
            yield* scrollTo(page, -4000)
            yield* Effect.promise(() => page.locator('[data-part="thread-own"]').waitFor({ state: 'visible' }))
            link.only = '"cursor"'
            link.pages = 'hold'
            const { from, to } = yield* Effect.promise(() =>
              page.evaluate(async row => {
                const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                const button = document.querySelector<HTMLElement>('[data-part="thread-own"]')
                if (scroller === null || button === null) throw new Error('the timeline drew no scroll box or no button')
                const place = () => {
                  const drawn = [...document.querySelectorAll('#messages [data-message-id]')].find(each => each.textContent?.includes(`${row}.`))
                  return drawn === undefined ? undefined : Math.round(drawn.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
                }
                const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
                button.click()
                for (let count = 0; count < 1200 && place() === undefined; count += 1) await frame()
                const from = place()
                scroller.scrollTop -= 120
                for (let count = 0; count < 60; count += 1) await frame()
                return { from, to: place() }
              }, `Row ${own}`),
            )
            yield* Console.log(`a scroll in the first frame of a jump, ${viewport.name}: ${JSON.stringify({ from, to })}`)
            assert.isDefined(from, 'the message was drawn')
            assert.isAtMost(Math.abs((to ?? 0) - (from ?? 0) - 120), 2, 'the text moved by the 120 px of the scroll')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        240_000,
      )

    for (const viewport of [desktop, phone, narrow])
      it.effect(
        `keeps the message jumped to in place while the card above it learns that it is closed, on a ${viewport.name}`,
        () =>
          Effect.gen(function* () {
            const own = 1001
            const { page, pageErrors } = yield* openedOn(viewport, cardAbove(own))
            yield* scrollTo(page, -4000)
            yield* Effect.promise(() => page.locator('[data-part="thread-own"]').waitFor({ state: 'visible' }))
            const seen = yield* Effect.promise(() =>
              page.evaluate(
                async ({ target, above }) => {
                  const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
                  const button = document.querySelector<HTMLElement>('[data-part="thread-own"]')
                  if (scroller === null || button === null) throw new Error('the timeline drew no scroll box or no button')
                  const drawn = (said: string) => [...document.querySelectorAll('#messages [data-message-id]')].find(row => row.textContent?.includes(said))
                  const card = () => drawn(above)?.querySelector('[data-notreui-card-island]')
                  const closed = () => card()?.getAttribute('data-notreui-closed') === 'true'
                  /** The message's places before the card drew anything, and from then on. */
                  const before = new Set<number>()
                  const places = new Set<number>()
                  const heights = new Set<number>()
                  // Every change of the card, also two within one frame.
                  const watcher = new MutationObserver(() => {
                    const height = card()?.getBoundingClientRect().height ?? 0
                    if (height > 0) heights.add(Math.round(height))
                  })
                  watcher.observe(scroller, { childList: true, subtree: true, attributes: true, characterData: true })
                  button.click()
                  for (let frame = 0, after = 0; frame < 1200 && after < 10; frame += 1) {
                    await new Promise(resolve => requestAnimationFrame(resolve))
                    const top = drawn(target)?.getBoundingClientRect().top
                    const seenAt = heights.size === 0 ? before : places
                    if (top !== undefined) seenAt.add(Math.round(top - scroller.getBoundingClientRect().top))
                    if (closed() && card()?.getAttribute('aria-busy') === 'false') after += 1
                  }
                  watcher.disconnect()
                  return { closed: closed(), heights: [...heights], before: [...before], places: [...places] }
                },
                { target: `Row ${own}.`, above: `Row ${own - 1}.` },
              ),
            )
            yield* Console.log(`a card above a jump, ${viewport.name}: ${JSON.stringify(seen)}`)
            assert.isTrue(seen.closed, 'the card learned that it is closed')
            assert.lengthOf(seen.heights, 1, 'the card is as tall as it was first drawn')
            assert.isAtMost(Math.max(...seen.places) - Math.min(...seen.places), 2, 'the message stays where the jump put it')
            assert.deepStrictEqual(pageErrors, [], 'no page errors')
          }).pipe(Effect.scoped),
        240_000,
      )

    it.effect(
      'a turn of the wheel right after a jump moves the text by what it turned',
      () =>
        Effect.gen(function* () {
          const own = 1000
          const { page, link, pageErrors } = yield* openedOn(desktop, unevenRows(own))
          yield* scrollTo(page, -4000)
          yield* Effect.promise(() => page.locator('[data-part="thread-own"]').waitFor({ state: 'visible' }))
          // The pages above and below stay away: only the jump itself moves the message.
          link.only = '"cursor"'
          link.pages = 'hold'
          yield* Effect.promise(() => page.mouse.move(desktop.width / 2, desktop.height / 2))
          const watched = yield* Effect.promise(() =>
            page.evaluateHandle(async row => {
              const scroller = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
              const button = document.querySelector<HTMLElement>('[data-part="thread-own"]')
              if (scroller === null || button === null) throw new Error('the timeline drew no scroll box or no button')
              const place = () => {
                const drawn = [...document.querySelectorAll('#messages [data-message-id]')].find(each => each.textContent?.includes(`${row}.`))
                return drawn === undefined ? undefined : Math.round(drawn.getBoundingClientRect().top - scroller.getBoundingClientRect().top)
              }
              const frame = () => new Promise(resolve => requestAnimationFrame(resolve))
              const turned = new Promise<void>(resolve => scroller.addEventListener('wheel', () => resolve(), { once: true, passive: true }))
              button.click()
              const drawn: Array<number | undefined> = []
              // The first frame the message is not where it was drawn: it was put at its place, or a glide to it began.
              for (let count = 0; count < 1200; count += 1) {
                await frame()
                const at = place()
                if (at !== undefined) drawn.push(at)
                if (drawn.length === 20 || (drawn.length > 1 && drawn.at(-1) !== drawn[0])) break
              }
              const rest = async () => {
                await turned
                for (let count = 0; count < 60; count += 1) await frame()
                // From the last frame before the wheel: by the time its event is heard, the browser may have scrolled already.
                return { drawn, from: drawn.at(-1), to: place() }
              }
              return { rest: rest() }
            }, `Row ${own}`),
          )
          yield* Effect.promise(() => page.mouse.wheel(0, -120))
          const { drawn, from, to } = yield* Effect.promise(() => watched.evaluate(each => each.rest))
          yield* Console.log(`a turn of the wheel in a jump: ${JSON.stringify({ drawn, from, to })}`)
          assert.isDefined(from, 'the message was drawn when the wheel turned')
          assert.isAtMost(Math.abs((to ?? 0) - (from ?? 0) - 120), 2, 'the text moved by the 120 px of the wheel')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )
  })
})
