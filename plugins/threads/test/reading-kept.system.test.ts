import { assert, describe, it, vi } from '@effect/vitest'
import { Console, Effect, Fiber, Schedule } from 'effect'
import { fill, platform, press, seeAttached, seeVisible } from '@notrecode/web-plugin/testing'
import {
  desktop,
  phone,
  messages,
  missed,
  evenRows,
  seen,
  frames,
  scrollTo,
  openedOn,
  opened,
  reconnected,
  watched,
  looked,
  readingFarUp,
  intoGrey,
  greyGone,
  intoGreyBelow,
  greyGoneBelow,
  firstTurn,
  pressedNewest,
  thrown,
  scrolledTo,
  offsetOf,
} from './reading-kept.ts'

/**
 * Text on screen is never replaced by the grey rows that stand for messages not read yet, whatever happens to the
 * connection, and older messages arrive, or a line says why not and offers a retry (owner, 2026-12-24: "sometimes im
 * reading older messages and then i randomly get this", "still waiting to finally be able to see older messages").
 *
 * The page's own socket goes through a proxy: the test cuts it, holds back pages, has the server refuse them, or has it
 * answer as it does after a restart.
 */

describe('web: reading older messages', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the text on screen when the connection comes back after more than a page of new messages',
      () =>
        Effect.gen(function* () {
          const { id, page, link, invoke, pageErrors } = yield* opened
          yield* scrollTo(page, -4000)
          yield* frames(page, 20)
          const before = yield* seen(page)
          assert.isFalse(before.grey, 'the reader is among messages')
          yield* watched(page, before.rows)
          yield* reconnected(
            page,
            link,
            Effect.forEach(Array.from({ length: missed }), (_, index) =>
              invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Missed ${index + 1}` }] }),
            ),
          )
          const after = yield* seen(page)
          const watch = yield* looked(page)
          yield* Console.log(`reconnect: ${JSON.stringify({ watch, before, after })}`)
          assert.isAbove(watch.frames, 20)
          assert.strictEqual(watch.bare, 0, 'every row the reader saw was there in every frame')
          assert.isFalse(after.grey, 'no grey row')

          // The messages that came meanwhile are still ahead of the reader, down to the newest.
          yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
          yield* seeVisible(page, `#messages :text("Missed ${missed}")`, 20_000)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, imports the thread and sends the missed messages one by one.
      240_000,
    )

    it.effect(
      'keeps the text on screen when the server restarted and Stay is selected for a send',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors, invoke, id } = yield* openedOn(desktop, evenRows(0), true)
          const before = yield* readingFarUp(page)
          yield* watched(page, before.rows)
          link.restarted = true
          yield* reconnected(page, link, Effect.void)
          yield* frames(page, 60)
          const after = yield* seen(page)
          const watch = yield* looked(page)
          yield* Console.log(`restart: ${JSON.stringify({ hits: link.hits, watch, before, after })}`)
          assert.isAbove(link.hits, 0, 'the event watch was told of the restart')
          assert.isAbove(watch.frames, 20)
          assert.strictEqual(watch.bare, 0, 'every row the reader saw was there in every frame')
          assert.isFalse(after.grey, 'no grey row')
          yield* fill(page, '#message-draft', 'Continue after restart')
          yield* press(page, '#message-draft', 'Enter')
          yield* invoke('messages.list', { thread: id, order: 'desc', limit: 10 }).pipe(
            Effect.repeat({ schedule: Schedule.spaced('100 millis'), until: found => JSON.stringify(found).includes('Restart answer') }),
            Effect.timeout('30 seconds'),
          )
          yield* frames(page, 2)
          assert.deepStrictEqual((yield* seen(page)).rows, before.rows)
          assert.strictEqual((yield* looked(page)).bare, 0)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'keeps the text on screen when a setting changes and the server starts its streams again',
      () =>
        Effect.gen(function* () {
          const { page, link, invoke, pageErrors } = yield* opened
          const changed = Effect.fnUntraced(function* (how: string, days: number) {
            const before = yield* seen(page)
            assert.isFalse(before.grey, 'the reader is among messages')
            yield* watched(page, before.rows)
            link.snapshots = 0
            yield* invoke('config.set', { key: 'leftovers.autoReapAfterDays', value: days })
            yield* Effect.promise(() => vi.waitFor(() => assert.isAbove(link.snapshots, 0, 'the message stream began again'), { timeout: 20_000 }))
            yield* frames(page, 60)
            const after = yield* seen(page)
            const watch = yield* looked(page)
            yield* Console.log(`setting, ${how}: ${JSON.stringify({ snapshots: link.snapshots, watch, before, after })}`)
            assert.isAbove(watch.frames, 20)
            assert.strictEqual(watch.bare, 0, 'every row the reader saw was there in every frame')
            assert.isFalse(after.grey, 'no grey row')
          })
          yield* readingFarUp(page)
          yield* changed('scrolled up', 6)
          // The first turn of the thread, whose page is far from the newest one.
          yield* Effect.promise(() => firstTurn(page).dispatchEvent('click'))
          yield* Effect.promise(() => page.locator('#messages [data-message-id]').filter({ hasText: 'Row 1.' }).waitFor({ state: 'visible', timeout: 20_000 }))
          yield* frames(page, 60)
          yield* changed('after a jump', 5)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'opens on the same message when the page reloads itself onto a newer build',
      () =>
        Effect.gen(function* () {
          const { page, pageErrors } = yield* opened
          const before = yield* readingFarUp(page)
          const first = before.rows[0] ?? ''
          const offset = yield* offsetOf(page, first)
          // What every reload the page decides on runs first (`saveBeforeReload`).
          yield* Effect.promise(() => page.evaluate('globalThis.__notrecodeReloadSave()'))
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, '#messages [data-message-id] >> nth=0', 60_000)
          yield* seeVisible(page, `#messages [data-message-id]:has-text("${first}.")`, 20_000)
          yield* frames(page, 60)
          const after = yield* seen(page)
          const landed = yield* offsetOf(page, first)
          yield* Console.log(`reload: ${JSON.stringify({ before, offset, after, landed })}`)
          assert.deepStrictEqual(after.rows, before.rows, 'the same messages are in the pane')
          assert.isAtMost(Math.abs((landed ?? Number.POSITIVE_INFINITY) - (offset ?? 0)), 2, 'at the same height')
          assert.isFalse(after.grey, 'no grey row')

          yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
          yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )
    it.effect(
      'opens on the same message when the reader reloads the page',
      () =>
        Effect.gen(function* () {
          const { page, pageErrors } = yield* opened
          const before = yield* readingFarUp(page)
          const first = before.rows[0] ?? ''
          const offset = yield* offsetOf(page, first)
          yield* Effect.promise(() => page.reload())
          yield* seeVisible(page, '#messages [data-message-id] >> nth=0', 60_000)
          yield* seeVisible(page, `#messages [data-message-id]:has-text("${first}.")`, 20_000)
          yield* frames(page, 60)
          const after = yield* seen(page)
          const landed = yield* offsetOf(page, first)
          yield* Console.log(`reload by hand: ${JSON.stringify({ before, offset, after, landed })}`)
          assert.deepStrictEqual(after.rows, before.rows, 'the same messages are in the pane')
          assert.isAtMost(Math.abs((landed ?? Number.POSITIVE_INFINITY) - (offset ?? 0)), 2, 'at the same height')
          assert.isFalse(after.grey, 'no grey row')

          yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
          yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'reads a page again that the server restarted under',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          link.pages = 'hold'
          yield* intoGrey(page)
          yield* frames(page, 20)
          assert.isTrue((yield* seen(page)).grey, 'the reader waits for the page')
          link.restarted = true
          yield* reconnected(
            page,
            link,
            Effect.sync(() => {
              link.pages = 'pass'
            }),
          )
          yield* greyGone(page)
          assert.isAbove(link.hits, 0, 'the event watch was told of the restart')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'asks again by itself for a page whose answer was lost, up, down and at the newest message',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          const line = page.locator('[data-part="timeline-page-late"]')
          link.pages = 'lose one'
          yield* intoGrey(page)
          yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(link.lost, 1), { timeout: 5000 }))
          yield* greyGone(page)

          // The first turn's page is far from the newest one: the messages below it are read on the way down.
          link.pages = 'lose one'
          yield* Effect.promise(() => firstTurn(page).dispatchEvent('click'))
          yield* Effect.promise(() => page.locator('#messages [data-message-id]').filter({ hasText: 'Row 1.' }).waitFor({ state: 'visible', timeout: 20_000 }))
          // The page below is asked for as soon as the jump is over, before the reader reaches its space.
          yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(link.lost, 2), { timeout: 5000 }))
          yield* frames(page, 20)
          yield* intoGreyBelow(page)
          yield* greyGoneBelow(page)

          link.tail = true
          link.pages = 'lose one'
          yield* Effect.promise(() => page.locator('[id^="to-bottom"]').click())
          yield* Effect.promise(() => vi.waitFor(() => assert.strictEqual(link.lost, 3), { timeout: 5000 }))
          yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 30_000)
          yield* Effect.promise(() => line.waitFor({ state: 'detached', timeout: 20_000 }))
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'goes back to the newest message it holds at once while the server gives no answer, and on to the newest when it does',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          yield* Effect.promise(() => firstTurn(page).dispatchEvent('click'))
          yield* Effect.promise(() => page.locator('#messages [data-message-id]').filter({ hasText: 'Row 1.' }).waitFor({ state: 'visible', timeout: 20_000 }))
          yield* frames(page, 60)
          // As tall as the buttons that lie over the end of the messages on a phone.
          const covered = 52
          yield* Effect.promise(() =>
            page.locator('[id^="thread-scroll"]').evaluate((box: HTMLElement, px) => void (box.style.scrollPaddingBottom = `${px}px`), covered),
          )
          link.tail = true
          link.pages = 'hold'
          const count = yield* pressedNewest(page, 'at the last message held')
          const held = yield* seen(page)
          const inSight = yield* Effect.promise(() =>
            page.evaluate(() => {
              const pane = document.querySelector('[id^="thread-scroll"]')?.getBoundingClientRect()
              const space = document.querySelector('[data-part="timeline-later-reserve"]')?.getBoundingClientRect()
              return pane === undefined || space === undefined ? null : Math.round(pane.bottom - space.top)
            }),
          )
          yield* Console.log(`no answer: ${JSON.stringify({ frames: count, held, inSight })}`)
          assert.strictEqual(inSight, 72 + covered, 'the line on its way stands above what lies over the messages')
          assert.isAtMost(count ?? Number.POSITIVE_INFINITY, 10, 'the press moved the reader before any answer')
          assert.isNotEmpty(held.rows, 'to messages, not to grey rows')
          yield* seeVisible(page, '#messages :text("The newest messages are on their way.")', 5000)
          link.pages = 'pass'
          yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 30_000)
          assert.isFalse((yield* seen(page)).grey, 'no grey row')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'goes back to the newest message at once while the page is busy with live messages',
      () =>
        Effect.gen(function* () {
          const { id, page, invoke, pageErrors } = yield* opened
          yield* scrollTo(page, -4000)
          yield* frames(page, 20)
          // The page's own thread works four fifths of the time, as on a machine with many agents.
          yield* Effect.promise(() =>
            page.evaluate(() => {
              setInterval(() => {
                const until = performance.now() + 40
                while (performance.now() < until);
              }, 50)
            }),
          )
          // Messages arrive until the press got there, so it can only get there while they do.
          let sent = 0
          let arrived = false
          const sending = yield* Effect.forkScoped(
            Effect.gen(function* () {
              while (!arrived) {
                sent += 1
                yield* invoke('messages.send', { thread: id, parts: [{ _tag: 'Text', text: `Live ${sent}.` }] })
              }
            }),
          )
          yield* seeAttached(page, '#messages :text("Live 3.")')
          const count = yield* pressedNewest(page, 'at the end')
          arrived = true
          yield* Console.log(`busy: ${JSON.stringify({ frames: count, sent })}`)
          assert.isNotNull(count, 'the press moved the reader, whatever arrives meanwhile')
          yield* Fiber.join(sending)
          yield* seeVisible(page, `#messages :text("Live ${sent}.")`, 20_000)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'never shows a screen of only grey rows, however far the reader throws the scroll while the server gives no answer',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          link.pages = 'hold'
          const up = yield* thrown(page, 'up')
          link.pages = 'pass'
          yield* greyGone(page)

          // The first turn's page is far from the newest one: every message below it is still to be read.
          yield* Effect.promise(() => firstTurn(page).dispatchEvent('click'))
          yield* Effect.promise(() => page.locator('#messages [data-message-id]').filter({ hasText: 'Row 1.' }).waitFor({ state: 'visible', timeout: 20_000 }))
          yield* frames(page, 60)
          link.pages = 'hold'
          link.tail = true
          const down = yield* thrown(page, 'down')
          link.pages = 'pass'
          yield* greyGoneBelow(page)
          yield* Console.log(`frames with no message: ${JSON.stringify({ up, down })}`)
          assert.deepStrictEqual({ up, down }, { up: 0, down: 0 }, 'a message stays in view on every frame')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'scrolls back over every message read before, down and up again, while the server gives no answer',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          const far = messages - 480
          yield* scrolledTo(page, far, -1)
          yield* greyGone(page)
          link.pages = 'hold'
          const down = yield* scrolledTo(page, messages, 1)
          const up = yield* scrolledTo(page, far, -1)
          yield* Console.log(`over kept messages: ${JSON.stringify({ down, up })}`)
          assert.deepStrictEqual({ down: down.bare, up: up.bare }, { down: 0, up: 0 }, 'a message stays in view on every frame')
          assert.isAbove(down.letGo, 0, 'the newest messages were let go on the way up')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'says why older messages do not come, and reads them once they can be read, pressed or not',
      () =>
        Effect.gen(function* () {
          const { page, link, pageErrors } = yield* opened
          const line = page.locator('[data-part="timeline-page-late"]')
          for (const { trouble, press } of [
            { trouble: 'refuse', press: false },
            { trouble: 'hold', press: true },
          ] as const) {
            link.pages = trouble
            yield* intoGrey(page)
            yield* Effect.promise(() => line.waitFor({ state: 'visible', timeout: 30_000 }))
            yield* Console.log(`${trouble}: ${yield* Effect.promise(() => line.innerText())}`)
            link.pages = 'pass'
            if (press) yield* Effect.promise(() => line.getByRole('button', { name: 'Retry' }).click())
            yield* greyGone(page)
            yield* Effect.promise(() => line.waitFor({ state: 'detached', timeout: 20_000 }))
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'says it on a phone too, with a Retry a thumb can press',
      () =>
        Effect.gen(function* () {
          const { page, link, paths, pageErrors } = yield* openedOn(phone)
          const line = page.locator('[data-part="timeline-page-late"]')
          link.pages = 'refuse'
          yield* intoGrey(page)
          yield* Effect.promise(() => line.waitFor({ state: 'visible', timeout: 30_000 }))
          const sizes = yield* Effect.promise(() =>
            line.evaluate(line => {
              const button = line.querySelector('button')?.getBoundingClientRect()
              const own = line.getBoundingClientRect()
              return { width: button?.width ?? 0, height: button?.height ?? 0, left: own.left, right: own.right, screen: window.innerWidth }
            }),
          )
          yield* paths.shoot(page, 'reading-kept-phone-older-messages-late.png')
          assert.isAtLeast(sizes.height, 44, 'Retry is as tall as a thumb needs')
          assert.isAtLeast(sizes.width, 44, 'and as wide')
          assert.isTrue(sizes.left >= 0 && sizes.right <= sizes.screen, `the line fits the screen: ${JSON.stringify(sizes)}`)
          link.pages = 'pass'
          yield* Effect.promise(() => line.getByRole('button', { name: 'Retry' }).click())
          yield* greyGone(page)
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      240_000,
    )

    it.effect(
      'says why the messages of a thread do not come when it opens, and reads them once they can be read, pressed or not',
      () =>
        Effect.gen(function* () {
          const { page, link, paths, pageErrors } = yield* openedOn(phone)
          const line = page.locator('[id^="thread-watch-failed"]')
          for (const press of [true, false]) {
            link.watchRefused = true
            yield* Effect.promise(() => page.reload())
            yield* Effect.promise(() => line.waitFor({ state: 'visible', timeout: 30_000 }))
            const said = yield* Effect.promise(() => line.innerText())
            yield* Console.log(`watch refused: ${said}`)
            assert.include(said, 'Trying again by itself.')
            if (press) {
              const box = yield* Effect.promise(() => line.getByRole('button', { name: 'Retry' }).boundingBox())
              yield* paths.shoot(page, 'reading-kept-phone-messages-failed.png')
              assert.isAtLeast(box?.height ?? 0, 44, 'Retry is as tall as a thumb needs')
              assert.isAtLeast(box?.width ?? 0, 44, 'and as wide')
            }
            link.watchRefused = false
            if (press) yield* Effect.promise(() => line.getByRole('button', { name: 'Retry' }).click())
            // Without a press the page waits its own time before it asks again: 8 s after the first failure.
            yield* Effect.promise(() => line.waitFor({ state: 'detached', timeout: 30_000 }))
            yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 20_000)
          }
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, imports the thread and waits out one failed watch.
      240_000,
    )
  })
})
