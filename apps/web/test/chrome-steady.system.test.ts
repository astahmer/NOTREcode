import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { fill, openSession, pageCaller, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * The shell's chrome holds still (owner round 13): the theme switch repaints without moving or dropping an element,
 * scrolling the timeline never takes the line under the composer away, a rail item's full name shows in the shell's
 * tooltip, and the conversation-width handle never slides under the sidebar. `NOTRECODE_SCREENSHOTS=1` writes
 * `apps/web/artifacts/chrome-r13/<step>.png`.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

const paragraph = 'A long answer, so the timeline has something to scroll past while the composer stays where it is. '
const words = ['one', 'two', 'three']
const turns = words.map(word => ({ text: [`Answer ${word}. ${paragraph.repeat(40)}`] }))

/** The chrome a person sees at rest: the rail, the tabs, the composer card and the line under it. */
const watched =
  '[data-wb-rail-item], [data-wb-tab], [data-part="composer-card"], [data-part="meter-line"], #theme-switch, #open-notifications, [data-agent-preset], [data-wb-body] > *'

/**
 * Every animation frame for `ms` after `act`, the boxes of the watched elements: an element that left the page, lost
 * its size or moved by a pixel is named with the frame it happened in.
 */
const framesDuring = (page: Page, act: Effect.Effect<void>, ms: number) =>
  Effect.gen(function* () {
    // The recording is a promise in the page, held by a handle while `act` runs, then awaited through it.
    const recording = yield* Effect.promise(() =>
      page.evaluateHandle(
        ({ selector, ms }) => {
          /** A readable name: the element's own marks, else its nearest marked ancestor's, and its first words. */
          const nameOf = (element: Element) => {
            const marked = element.closest('[id], [data-part], [data-wb-tab], [data-ui-item], [data-wb-body]') ?? element
            const marks = [...marked.attributes].filter(attribute => attribute.name === 'id' || attribute.name.startsWith('data-')).slice(0, 2)
            const words = (element.textContent ?? '').trim().replace(/\s+/gu, ' ').slice(0, 24)
            return `${element.localName} in ${marks.map(attribute => `${attribute.name}=${attribute.value}`).join(' ')} "${words}"`
          }
          const before = new Map([...document.querySelectorAll(selector)].map(element => [element, element.getBoundingClientRect()]))
          const changes: Array<string> = []
          return new Promise<ReadonlyArray<string>>(resolve => {
            const started = performance.now()
            const frame = () => {
              for (const [element, box] of before) {
                const name = nameOf(element)
                const after = element.isConnected ? element.getBoundingClientRect() : undefined
                if (after === undefined) changes.push(`${name} left the page`)
                else if ((after.width === 0 || after.height === 0) && box.width > 0 && box.height > 0) changes.push(`${name} lost its size`)
                else if (Math.abs(after.x - box.x) > 0.5 || Math.abs(after.y - box.y) > 0.5 || Math.abs(after.width - box.width) > 0.5)
                  changes.push(
                    `${name} moved ${Math.round(box.x)},${Math.round(box.y)} ${Math.round(box.width)} → ${Math.round(after.x)},${Math.round(after.y)} ${Math.round(after.width)}`,
                  )
              }
              if (performance.now() - started < ms) requestAnimationFrame(frame)
              else resolve([...new Set(changes)])
            }
            requestAnimationFrame(frame)
          })
        },
        { selector: watched, ms },
      ),
    )
    yield* act
    return yield* Effect.promise(() => recording.evaluate(changes => changes))
  })

const click = (page: Page, selector: string) => Effect.promise(() => page.locator(selector).click())

describe('web: the chrome holds still', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'the theme switch, a fast scroll, a rail tooltip and a wide column leave the chrome in place',
      () =>
        Effect.gen(function* () {
          const { paths, open, pageErrors } = yield* openSession(JSON.stringify(turns))
          const page = yield* open(desktop)
          const shoot = (name: string) => paths.shoot(page, `chrome-r13/${name}.png`)
          yield* seeAttached(page, '#thread-view [data-wb-root]:not([data-wb-loading])')
          for (const word of words) {
            yield* fill(page, '#message-draft', `Message ${word}`)
            yield* press(page, '#message-draft', 'Enter')
            yield* seeText(page, '#messages', `Answer ${word}.`)
          }
          yield* seeText(page, '[data-part="meter-line"]', '3 turns')

          // The theme switch repaints the tokens; nothing the person sees moves or blinks out on the way.
          const themed = yield* framesDuring(page, click(page, '#theme-switch'), 1_500)
          assert.deepStrictEqual(themed, [], 'the theme switch moves or drops nothing')
          const again = yield* framesDuring(page, click(page, '#theme-switch'), 1_500)
          assert.deepStrictEqual(again, [], 'nor does the next one')
          yield* shoot('01-theme-switched')

          // A served theme write is a new kernel generation, as any live setting or plugin change is: the plugins' slot
          // items (the bell, the composer's tool chip) keep their mounted islands through it instead of drawing again.
          const request = yield* pageCaller(page)
          const swapped = yield* framesDuring(
            page,
            request('plugins.enable', { id: 'federation-discovery' }).pipe(
              Effect.tap(reply => Effect.sync(() => assert.isTrue(reply.ok, 'federation-discovery turns on'))),
            ),
            3_000,
          )
          assert.deepStrictEqual(swapped, [], 'a generation swap keeps the plugin islands mounted')

          // A fast scroll up and back: the line under the composer stays drawn, with its figures, the whole way.
          const scrolled = yield* framesDuring(
            page,
            Effect.promise(async () => {
              const scroller = page.locator('#thread-scroll')
              for (const top of [-400, -1200, -2400, -800, 0, -1600, 0]) {
                await scroller.evaluate((element, to) => element.scrollTo({ top: to }), top)
                await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)))
              }
            }),
            1_200,
          )
          assert.deepStrictEqual(
            scrolled.filter(change => change.includes('meter-line') || change.includes('composer-card')),
            [],
            'scrolling keeps the composer and its line in place',
          )
          yield* seeText(page, '[data-part="meter-line"]', '3 turns')

          // A rail item's full name, in the shell's tooltip (the label under the icon truncates).
          const item = page.locator('[data-wb-rail="left"] [data-wb-rail-item]').first()
          const name = yield* Effect.promise(() => item.getAttribute('data-tip'))
          assert.isString(name, 'a rail item names itself for the tooltip')
          yield* Effect.promise(() => item.hover())
          yield* seeText(page, '[data-shell-tip]', name ?? '')
          assert.isNull(yield* Effect.promise(() => item.getAttribute('title')), 'no native title doubles the tooltip')
          yield* shoot('02-rail-tooltip')

          // The width handle: widened past the pane, it stays inside the thread pane instead of under the sidebar.
          const handle = page.locator('#column-handle')
          yield* Effect.promise(() => handle.focus())
          for (let step = 0; step < 30; step++) yield* Effect.promise(() => page.keyboard.press('ArrowLeft'))
          const pane = yield* Effect.promise(() => page.locator('[data-thread-panel]').first().boundingBox())
          const line = yield* Effect.promise(() => handle.boundingBox())
          assert.isNotNull(pane)
          assert.isNotNull(line)
          if (pane !== null && line !== null) assert.isAtLeast(line.x, pane.x, 'the handle stays inside the thread pane')
          yield* shoot('03-wide-column')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // Justified: one dev process, three scripted turns and three 1.5 s frame recordings.
      180_000,
    )
  })
})
