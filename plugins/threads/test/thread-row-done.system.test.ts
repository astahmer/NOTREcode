import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, openThreads, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Users reported no difference between Earlier and Done (user report 2026-12-21): Earlier holds finished and done
 * threads alike (owner 2026-12-11), told apart by their check, yet a finished thread wore the same green check as a
 * done one, so it read as done and marking one done changed nothing on screen. The check now means done alone: a
 * finished row wears a hollow ring, and a done row's title is a step quieter. Earlier then lists its done rows under a
 * light grey Done sub-category that folds (owner 2026-12-22).
 */
const desktop: Viewport = { name: 'desktop', width: 1280, height: 800, colorScheme: 'light' }

const Created = Schema.Struct({ id: Schema.String })

/** One thread with one message, so it is a finished row and not a draft, through the app's own operations. */
const seed = (page: Page, title: string) =>
  Effect.gen(function* () {
    const server = yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))
    const token = yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))
    assert.isNotNull(server, 'the page carries its transport URL')
    assert.isNotNull(token, 'the page carries its token')
    const call = (operation: string, input: Schema.Json) => invokeOperation({ server: server ?? '', token: token ?? '', operation, input })
    const created = yield* call('threads.create', { title }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Created))))
    yield* call('messages.send', { thread: created.id, parts: [{ _tag: 'Text', text: title }] })

    return { id: created.id, call }
  })

/** The computed colour of a row's title: what the eye tells two rows apart by. */
const titleColourOf = (page: Page, threadId: string) =>
  Effect.promise(() =>
    page
      .locator(`#thread-list [data-thread="${threadId}"] [data-part="row-title"]`)
      .first()
      .evaluate(element => getComputedStyle(element).color),
  )

describe('a done thread under Earlier', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'wears the check alone under a Done sub-category headed like Earlier, a finished one a ring, and its title is quieter',
      () =>
        Effect.gen(function* () {
          const { open } = yield* openSession('[]')
          const page = yield* open(desktop)
          const finished = yield* seed(page, 'Finished row')
          const done = yield* seed(page, 'Done row')
          yield* done.call('threads.mark', { thread: done.id, done: true })
          yield* Effect.promise(() => page.reload())
          yield* openThreads(page, desktop)
          const glyph = (id: string) => page.locator(`#thread-list [data-section="earlier"] [data-thread="${id}"] [data-part="row-glyph"]`)
          yield* Effect.promise(() => glyph(done.id).and(page.locator('[data-state="done"]')).waitFor({ timeout: 30_000 }))
          yield* Effect.promise(() => glyph(finished.id).and(page.locator('[data-state="idle"]')).waitFor({ timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => glyph(done.id).getAttribute('data-mark')), '✓', 'a done row wears the check')
          assert.strictEqual(yield* Effect.promise(() => glyph(finished.id).getAttribute('data-mark')), '', 'a finished row wears no check')
          const ring = yield* Effect.promise(() => glyph(finished.id).evaluate(element => getComputedStyle(element, '::before').borderTopStyle))
          assert.strictEqual(ring, 'solid', 'a finished row wears a hollow ring')
          assert.notStrictEqual(yield* titleColourOf(page, done.id), yield* titleColourOf(page, finished.id), 'the titles differ')

          // Earlier's Done sub-category (owner 2026-12-22): a header drawn like Pinned and Earlier, between the finished rows and the done ones.
          const earlier = page.locator('#thread-list [data-section="earlier"]')
          const header = earlier.locator('[data-subsection="done"] > button')
          const row = (id: string) => earlier.locator(`[data-thread="${id}"]`).first()
          const top = (locator: typeof header) => Effect.promise(() => locator.boundingBox().then(box => box?.y ?? Number.NaN))
          assert.include(yield* Effect.promise(() => header.innerText()), 'Done', 'the sub-category is named Done')
          const [finishedTop, headerTop, doneTop] = [yield* top(row(finished.id)), yield* top(header), yield* top(row(done.id))]
          assert.isTrue(finishedTop < headerTop && headerTop < doneTop, 'finished rows, then the Done header, then the done rows')
          const lookOf = (locator: typeof header) =>
            Effect.promise(() =>
              locator.evaluate(element => {
                const title = getComputedStyle(element.querySelector('span') ?? element)
                return {
                  weight: title.fontWeight,
                  size: title.fontSize,
                  colour: title.color,
                  left: Math.round(element.querySelector('span')?.getBoundingClientRect().left ?? 0),
                }
              }),
            )
          assert.deepStrictEqual(yield* lookOf(header), yield* lookOf(page.locator('#section-earlier')), 'the Done header looks like the Earlier header')
          yield* Effect.promise(() => header.click())
          yield* Effect.promise(() => row(done.id).waitFor({ state: 'detached', timeout: 10_000 }))
          assert.strictEqual(yield* Effect.promise(() => header.getAttribute('aria-expanded')), 'false', 'its header folds the done rows')
          assert.isTrue(yield* Effect.promise(() => row(finished.id).isVisible()), 'the finished rows stay')
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
