import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { Effect, FileSystem, Path, Schedule, Schema } from 'effect'
import { fill, openSession, platform, press, seeAttached, seeText, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * The turn rail's hover card opens over the catch-up bar: hovering a mark near the pane's foot keeps the card above the
 * "Since you left … New J ×" row instead of showing it under the bar's left part, and the card stays inside the window.
 */

/** Short, so the bar over a tall draft reaches the marks, which the rail draws in the middle of its height. */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 640 }

const long = (title: string) => [title, ...Array.from({ length: 18 }, (_, line) => `${title}, line ${String(line + 1)}.`)].join('\n\n')

const script = JSON.stringify([
  { text: [long('First answer')] },
  { text: [long('Second answer')] },
  { text: [long('Third answer')] },
  { text: [long('Fourth answer')] },
])

const Seen = Schema.Struct({ seq: Schema.Number })

describe('web: the turn rail card over the catch-up bar', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a hovered mark card draws above the catch-up bar and inside the window',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const fs = yield* FileSystem.FileSystem
          const project = path.resolve(import.meta.dirname, '..')
          yield* fs.makeDirectory(path.join(project, 'artifacts', 'turn-rail-catch-up'), { recursive: true })
          const { open, openAt, pageErrors, paths } = yield* openSession(script, {
            devArgs: ['--project', project],
            artifacts: path.join(project, 'artifacts'),
          })
          const first = yield* open(desktop)
          yield* fill(first, '#message-draft', 'First question')
          yield* press(first, '#message-draft', 'Enter')
          yield* seeText(first, '#messages', 'First answer, line 18.')
          // The new thread's id lands in the address once its first turn opened it.
          yield* Effect.promise(() => first.waitForFunction(() => new URL(location.href).searchParams.get('thread') !== null, undefined, { timeout: 10_000 }))
          const server = yield* Effect.promise(() => first.locator('meta[name="notrecode-server"]').getAttribute('content'))
          const token = yield* Effect.promise(() => first.locator('meta[name="notrecode-token"]').getAttribute('content'))
          const thread = new URL(first.url()).searchParams.get('thread') ?? ''
          assert.isNotNull(server, 'the page carries its transport URL')
          assert.isNotNull(token, 'the page carries its token')
          assert.notStrictEqual(thread, '', 'the page carries its thread id')
          const invoke = (operation: string, input: Schema.Json) => invokeOperation({ server, token, operation, input })
          const seen = invoke('threads.seen', { thread }).pipe(Effect.flatMap(body => Schema.decodeUnknownEffect(Schema.fromJsonString(Seen))(body)))
          yield* seen.pipe(Effect.repeat({ until: place => place.seq > 1, schedule: Schedule.spaced('100 millis') }), Effect.timeout('10 seconds'))
          yield* Effect.promise(() => first.close())

          yield* Effect.forEach(['Keep going', 'And once more', 'Wrap up'], text =>
            invoke('messages.send', { thread, parts: [{ _tag: 'Text', text }] }).pipe(Effect.andThen(invoke('agent.run', { threadId: thread, wait: true }))),
          )

          const back = yield* openAt(desktop, `/?panel=p1&view=thread&thread=${thread}`)
          yield* seeAttached(back, '[data-catch-up-phase="landed"]')
          yield* seeText(back, '[data-catch-up="recap"]', 'Since you left')
          yield* Effect.promise(() => back.locator('[data-turn-mark]').first().waitFor({ state: 'attached', timeout: 10_000 }))
          // A tall draft lifts the pane's foot (where the catch-up bar sticks) up to the rail, so a mark's card crosses it.
          yield* fill(back, '#message-draft', Array.from({ length: 20 }, (_, line) => `draft line ${String(line + 1)}`).join('\n'))
          yield* Effect.promise(() => back.locator('[data-catch-up="bar"]').waitFor({ state: 'visible', timeout: 5_000 }))

          // Hover the lowest mark whose card crosses the catch-up bar; the card's paint order is what the test reads.
          const overlapped = yield* Effect.promise(async () => {
            const marks = back.locator('[data-turn-mark]')
            const count = await marks.count()
            const info = async () => {
              const card = back.locator('[data-part="turn-card"]:visible').first()
              return card
                .evaluate(element => {
                  const box = element.getBoundingClientRect()
                  const bar = document.querySelector('[data-catch-up="bar"]')?.getBoundingClientRect()
                  const overlap =
                    bar === undefined
                      ? null
                      : {
                          left: Math.max(box.left, bar.left),
                          right: Math.min(box.right, bar.right),
                          top: Math.max(box.top, bar.top),
                          bottom: Math.min(box.bottom, bar.bottom),
                        }
                  return { box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom }, overlap }
                })
                .catch(() => null)
            }
            for (let index = count - 1; index >= 0; index -= 1) {
              await marks.nth(index).hover()
              await back
                .waitForFunction(
                  () => {
                    const cards = [...document.querySelectorAll('[data-part="turn-card"]')]
                    return cards.some(card => {
                      const style = getComputedStyle(card)
                      return style.visibility === 'visible' && Number(style.opacity) > 0.5 && card instanceof HTMLElement && card.style.top !== ''
                    })
                  },
                  undefined,
                  { timeout: 5_000 },
                )
                .catch(() => undefined)
              const found = await info()
              if (found !== null && found.overlap !== null && found.overlap.right > found.overlap.left && found.overlap.bottom > found.overlap.top)
                return { index, ...found }
            }
            return null
          })
          yield* paths.shoot(back, 'turn-rail-catch-up/desktop-hover.png')
          assert.isNotNull(overlapped, 'a hovered mark card crosses the catch-up bar')
          if (overlapped === null || overlapped.overlap === null) return

          const paint = yield* Effect.promise(() =>
            back.evaluate(() => {
              const bar = document.querySelector('[data-catch-up="bar"]')
              const card = [...document.querySelectorAll<HTMLElement>('[data-part="turn-card"]')].find(
                element => getComputedStyle(element).visibility === 'visible',
              )
              if (card === undefined || bar === null) return null
              const box = card.getBoundingClientRect()
              const barBox = bar.getBoundingClientRect()
              const x = (Math.max(box.left, barBox.left) + Math.min(box.right, barBox.right)) / 2
              const y = (Math.max(box.top, barBox.top) + Math.min(box.bottom, barBox.bottom)) / 2
              const before = card.style.pointerEvents
              card.style.pointerEvents = 'auto'
              const stack = document.elementsFromPoint(x, y)
              card.style.pointerEvents = before
              const cardAt = stack.findIndex(node => node === card || card.contains(node))
              const barAt = stack.findIndex(node => node === bar || bar.contains(node))
              return {
                cardAt,
                barAt,
                cardAboveBar: cardAt >= 0 && (barAt < 0 || cardAt < barAt),
                inWindow: box.left >= -0.5 && box.right <= window.innerWidth + 0.5 && box.top >= -0.5 && box.bottom <= window.innerHeight + 0.5,
                box: { left: box.left, right: box.right, top: box.top, bottom: box.bottom },
              }
            }),
          )
          assert.isNotNull(paint, 'the card and the catch-up bar are both drawn')
          if (paint === null) return
          assert.isTrue(paint.cardAboveBar, `the preview card draws above the catch-up bar (card at ${String(paint.cardAt)}, bar at ${String(paint.barAt)})`)
          assert.isTrue(paint.inWindow, `the preview card stays inside the window (${JSON.stringify(paint.box)})`)
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
