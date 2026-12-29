import { assert, describe, it } from '@effect/vitest'
import { webkit, type Page } from '@playwright/test'
import { Effect, FileSystem, Schema } from 'effect'
import { openSession, platform, seeVisible } from '@notrecode/web-plugin/testing'

/**
 * A reader halfway up a long thread types a message of several lines in Safari: each line the message box gains takes
 * a line from the pane, and the text they read stays where it was. WebKit keeps it there by its own scroll anchoring,
 * as long as the top reserve, which refills to the smaller pane in the same frame, does not switch anchoring off around
 * its write (it did, and the text climbed a line at a time: 2026-12-29).
 */

const messages = 200
const human = { id: 'local', kind: 'human', installation: null } as const
const agent = { id: 'agent', kind: 'agent', installation: null } as const
const words = 'The answer goes on with words that wrap over the line. '.repeat(6)

const exported = (now: number) => ({
  format: 'notrecode.threads.export',
  version: 1,
  exportedAt: now,
  thread: {
    id: 'typing',
    title: 'A long thread to type a message under',
    project: null,
    createdBy: human,
    createdAt: now - messages * 60_000,
    updatedAt: now,
    archivedAt: null,
    forkedFrom: null,
    importedFrom: null,
  },
  messages: Array.from({ length: messages }, (_, index) => ({
    id: `t${index + 1}`,
    thread: 'typing',
    seq: index + 1,
    parts: [{ _tag: 'Text', text: `Row ${index + 1}.\n\n${words}\n\n${words}` }],
    author: agent,
    onBehalfOf: null,
    correlationId: `t${index + 1}`,
    at: now - (messages - index) * 60_000,
  })),
})

const WithId = Schema.Struct({ id: Schema.String })
const Place = Schema.Struct({ id: Schema.String, top: Schema.Number, scrollTop: Schema.Number, draft: Schema.Number })

/**
 * Waits until the timeline and the message box hold still for 30 frames, then reads the row nearest the middle of the
 * pane: its id, its top on screen, the scroll offset and the message box's height.
 */
const restingPlace = (page: Page, id?: string) =>
  Effect.promise(() =>
    page.evaluate(
      (wanted: string | undefined) =>
        new Promise<unknown>(resolve => {
          const box = document.querySelector<HTMLElement>('[id^="thread-scroll"]')
          const draft = document.querySelector<HTMLElement>('#message-draft')
          if (box === null || draft === null) return resolve({ id: '', top: 0, scrollTop: 0, draft: 0 })
          const pane = box.getBoundingClientRect()
          const rows = [...box.querySelectorAll<HTMLElement>('#messages [data-message-id]')]
          const middle = pane.top + pane.height / 2
          const row =
            (wanted === undefined ? undefined : rows.find(each => each.dataset['messageId'] === wanted)) ??
            rows.find(each => {
              const { top, bottom } = each.getBoundingClientRect()
              return top <= middle && bottom >= middle
            })
          const read = () => ({
            id: row?.dataset['messageId'] ?? '',
            top: Math.round(row?.getBoundingClientRect().top ?? 0),
            scrollTop: Math.round(box.scrollTop),
            draft: Math.round(draft.getBoundingClientRect().height),
          })
          let last = JSON.stringify(read())
          let still = 0
          const frame = () => {
            const now = JSON.stringify(read())
            still = now === last ? still + 1 : 0
            last = now
            if (still >= 30) resolve(read())
            else requestAnimationFrame(frame)
          }
          requestAnimationFrame(frame)
        }),
      id,
    ),
  ).pipe(Effect.flatMap(Schema.decodeUnknownEffect(Place)))

/**
 * A host without Playwright's WebKit build cannot launch the engine: the suite skips there and its name says the
 * install step, as `apps/web/test/webkit-composer.system.test.ts` does.
 */
const webkitInstalled = await Effect.runPromise(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem
    if (!(yield* fs.exists(webkit.executablePath()))) return false
    if (process.env['GITHUB_ACTIONS'] !== undefined) return true
    const browser = yield* Effect.tryPromise(() => webkit.launch())
    yield* Effect.promise(() => browser.close())

    return true
  }).pipe(
    Effect.orElseSucceed(() => false),
    Effect.provide(platform),
  ),
)

describe.skipIf(!webkitInstalled)('WebKit: typing a long message (skipped when missing: pnpm exec playwright install --with-deps webkit)', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps the text the reader reads still while the message box grows',
      () =>
        Effect.gen(function* () {
          const { openAt, invoke } = yield* openSession('[]')
          const { id } = Schema.decodeUnknownSync(WithId)(yield* invoke('threads.import', { document: exported(Date.UTC(2026, 11, 29, 10)), asNew: true }))
          const path = `/?panel=p1&view=thread&thread=${encodeURIComponent(id)}`
          // The session's own page, in Chromium, only serves the origin: the reader here is WebKit.
          const first = yield* openAt({ name: 'desktop', width: 1280, height: 800 }, path)
          const origin = new URL(first.url()).origin
          yield* Effect.promise(() => first.close())
          const browser = yield* Effect.acquireRelease(
            Effect.promise(() => webkit.launch()),
            each => Effect.promise(() => each.close()),
          )
          const page = yield* Effect.promise(() => browser.newPage({ viewport: { width: 1280, height: 800 }, reducedMotion: 'reduce' }))
          yield* Effect.promise(() => page.goto(`${origin}${path}`, { timeout: 90_000 }))
          yield* seeVisible(page, `#messages [data-message-id]:has-text("Row ${messages}.")`, 60_000)
          // Halfway up the drawn page, far from the newest message, where the view no longer follows the end.
          yield* Effect.promise(() => page.locator('[id^="thread-scroll"]').first().hover())
          for (let turn = 0; turn < 30; turn += 1) yield* Effect.promise(() => page.mouse.wheel(0, -100))
          yield* Effect.promise(() => page.locator('#message-draft').first().click())
          const before = yield* restingPlace(page)
          assert.notStrictEqual(before.id, '', 'a row stands in the middle of the pane')
          assert.isBelow(before.scrollTop, -1000, 'the reader is away from the newest message')

          for (let line = 0; line < 4; line += 1) {
            yield* Effect.promise(() => page.keyboard.type(`line ${line}`))
            yield* Effect.promise(() => page.keyboard.press('Shift+Enter'))
          }
          const after = yield* restingPlace(page, before.id)

          assert.isAbove(after.draft, before.draft + 40, 'the message box grew by several lines')
          assert.strictEqual(after.top, before.top, `the row ${before.id} stayed where the reader read it`)
        }).pipe(Effect.scoped),
      180_000,
    )
  })
})
