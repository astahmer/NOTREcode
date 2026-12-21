import { assert, describe, it } from '@effect/vitest'
import { invokeOperation } from '@notrecode/kernel-test/child'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'
import { openSession, openThreads, platform, type Viewport } from '@notrecode/web-plugin/testing'

/**
 * Users reported no difference between Earlier and Done (user report 2026-12-21): Earlier holds finished and done
 * threads alike (owner 2026-12-11), told apart by their check, yet a finished thread wore the same green check as a
 * done one, so it read as done and marking one done changed nothing on screen. The check now means done alone: a
 * finished row wears a hollow ring, and a done row's title is a step quieter.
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
      'wears the check alone, a finished one a ring, and its title is quieter',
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
        }).pipe(Effect.scoped),
      120_000,
    )
  })
})
