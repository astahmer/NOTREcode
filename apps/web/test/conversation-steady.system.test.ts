import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'
import { everyClaim } from './fixtures/boxes.ts'

/**
 * A short thread's place, and the box a reload's rows land in (R13-L, `load-steady.system`): the conversation's column
 * is as tall as its scroller from the first frame, so a turn arriving later fills it instead of pushing what is already
 * drawn upward, and a short conversation keeps the foot it has always had — above the composer, never scrolled by the
 * 32/52 px row the jump buttons need. The empty page keeps its composer on that foot too.
 *
 * Two new threads, two turns and an empty page per viewport: a scene of its own beside `timeline.system`, which draws
 * Markdown, tools and mails.
 */
const viewports: ReadonlyArray<Viewport> = [
  { name: 'desktop', width: 1280, height: 800 },
  { name: 'phone', width: 390, height: 844, touch: true },
]

/**
 * The resting status row is the foot of the timeline. While a turn is running the status is inside
 * the working row instead, so the timeline's last child can be the hidden reserve for later messages.
 */
const answer = '#messages > [data-turn="agent"][data-message-id]'
const lane = '#messages > [data-part="thread-lane"]'

const conversationBoxes = (page: Page) =>
  Effect.promise(() =>
    page.evaluate(
      ({ answer, lane }) => {
        const box = (element: Element | null | undefined) => {
          const rect = element?.getBoundingClientRect()
          return rect === undefined ? null : { top: Math.round(rect.top), bottom: Math.round(rect.bottom), height: Math.round(rect.height) }
        }
        const scroll = document.querySelector('#thread-scroll')
        return {
          scroll: box(scroll),
          scrollerHeight: scroll === null ? -1 : scroll.clientHeight,
          column: box(scroll?.querySelector(':scope > div')),
          newest: box([...document.querySelectorAll(answer)].at(-1)),
          foot: box(document.querySelector(lane)),
          composer: box(document.querySelector('[data-part="composer-card"]')),
          scrollable: scroll === null ? -1 : scroll.scrollHeight - scroll.clientHeight,
        }
      },
      { answer, lane },
    ),
  )

const afterAnswer = (page: Page, text: string) =>
  Effect.gen(function* () {
    yield* seeText(page, answer, text)
    yield* seeAttached(page, lane)

    return yield* conversationBoxes(page)
  })

describe('web: a short conversation and the empty page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'fills its scroller from the first frame, keeps a short conversation at the foot above the composer, and does not scroll it by the row the jump buttons need',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(
            JSON.stringify(viewports.flatMap(() => [{ text: ['First answer.'] }, { text: ['Second answer.'] }])),
          )
          const claims: Record<string, Effect.Effect<unknown>> = {}
          for (const viewport of viewports) {
            const page = yield* open(viewport)
            const shoot = (name: string) => paths.shoot(page, `timeline-short-${viewport.name}-${name}.png`)
            yield* fill(page, '#message-draft', `Short thread (${viewport.name})`)
            yield* press(page, '#message-draft', 'Enter')
            const short = yield* afterAnswer(page, 'First answer.')
            yield* shoot('01-short')
            // One more turn: the box the rows arrive in must be the one already drawn.
            yield* fill(page, '#message-draft', 'And one more')
            yield* press(page, '#message-draft', 'Enter')
            const grew = yield* afterAnswer(page, 'Second answer.')
            yield* shoot('02-second')
            // The empty page keeps the composer where a thread keeps it. A new thread from the palette, which draws on
            // both widths (a phone's New is its bar's, inside the Threads view this page has left).
            yield* Effect.promise(() => page.keyboard.press('ControlOrMeta+k'))
            if (viewport.touch === true) yield* fill(page, '#palette-input', 'new thread')
            yield* Effect.promise(() => page.locator('#palette-list [data-value="action:thread.new"]').click({ timeout: 20_000 }))
            yield* seeAttached(page, '[data-thread-empty="true"]')
            const empty = yield* conversationBoxes(page)
            yield* shoot('03-empty')
            yield* Effect.promise(() => page.close())

            const at = `${viewport.name} ${JSON.stringify({ short, grew, empty })}`
            claims[`the column fills the scroller from the first frame (${viewport.name})`] = Effect.sync(() =>
              assert.strictEqual(short.column?.height, short.scrollerHeight, at),
            )
            claims[`a turn arriving later leaves the column where it was (${viewport.name})`] = Effect.sync(() => {
              assert.strictEqual(grew.column?.top, short.column?.top, at)
              assert.strictEqual(grew.column?.height, short.column?.height, at)
            })
            claims[`a short conversation sits at the foot, above the composer (${viewport.name})`] = Effect.sync(() => {
              assert.isAbove(short.newest?.height ?? 0, 0, at)
              assert.isAbove(grew.newest?.height ?? 0, 0, at)
              const gap = (short.scroll?.bottom ?? 0) - (short.foot?.bottom ?? Number.NaN)
              assert.isAtLeast(gap, 16, at)
              assert.isAtMost(gap, 64, at)
            })
            claims[`the jump buttons' row does not make a short conversation scroll (${viewport.name})`] = Effect.sync(() =>
              assert.strictEqual(short.scrollable, 0, at),
            )
            // The empty page places its checklist and composer by design (`data-thread-empty`), so its own place is the
            // claim: the composer still holds the scroller's foot, and the 32/52 px row does not make it scroll.
            claims[`the empty page keeps its composer on the scroller's foot (${viewport.name})`] = Effect.sync(() => {
              assert.isNotNull(empty.composer, at)
              assert.strictEqual(empty.composer?.top, empty.scroll?.bottom, at)
              assert.strictEqual(empty.scrollable, 0, at)
            })
          }
          yield* everyClaim(claims)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Boots the dev server and Chromium, then two threads, two turns and an empty page per viewport.
      120_000,
    )
  })
})
