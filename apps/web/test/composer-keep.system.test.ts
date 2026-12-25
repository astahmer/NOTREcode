import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { composerValue, desktop, fill, platform, press, seeAttached, seeText } from '@notrecode/web-testing'
import { liveTimeout } from '@notrecode/web-testing/live'
import { openLiveSession } from './fixtures/live-app.ts'

/**
 * Owner round 3, slice C4 (DSH's composer): a thread's unsent draft and its files survive a switch to another thread
 * and a reload; a file's tile opens the gallery on its image; and while a turn runs, Enter (and the seat) do what
 * `web.busyEnter` says, queue by default, steer when set. The dragged height, the kept scroll place, the rail that wraps
 * and the browser's file picker are `menu-boxes`'.
 */

/** A 1×1 PNG. */
const picture = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

const pastePictures = (page: Page, count: number) =>
  Effect.promise(() =>
    page.evaluate(
      ({ base64, names }) => {
        const bytes = Uint8Array.from(atob(base64), character => character.charCodeAt(0))
        const transfer = new DataTransfer()
        for (const name of names) transfer.items.add(new File([bytes], name, { type: 'image/png' }))
        const draft = document.querySelector<HTMLElement>('#message-draft')
        draft?.focus()
        draft?.dispatchEvent(new ClipboardEvent('paste', { clipboardData: transfer, bubbles: true, cancelable: true }))
      },
      { base64: picture, names: Array.from({ length: count }, (_, index) => `shot-${index + 1}.png`) },
    ),
  )

const tiles = (page: Page) => Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"]').count())
const draftOf = (page: Page) => Effect.promise(() => composerValue(page.locator('#message-draft')))
const seatLabel = (page: Page) => Effect.promise(() => page.locator('[data-part="composer-seat"] button').getAttribute('aria-label'))

/** Each attached picture writes its `@ImageN` token into the draft, so the kept words carry all twelve. */
const keptDraft = ['kept words', ...Array.from({ length: 12 }, (_, index) => `@Image${index + 1}`)].join(' ')
describe('web: the composer keeps its draft, keeps its files and follows web.busyEnter', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps a draft and its files across a thread switch and a reload, opens them, and seats Queue or Steer',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors, invoke } = yield* openLiveSession(
            JSON.stringify([{ text: ['Hi.'] }, { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }]),
          )
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'First')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          // A draft and twelve pasted pictures.
          yield* fill(page, '#message-draft', 'kept words')
          yield* pastePictures(page, 12)
          yield* Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"]').nth(11).waitFor())

          yield* paths.shoot(page, 'web-thread-ux/composer-strip-desktop.png')

          // A tile opens the gallery on its picture.
          yield* Effect.promise(() => page.getByRole('button', { name: 'Open Image 12, shot-12.png' }).click())
          yield* seeText(page, '[data-part="gallery-count"]', '12 of 12 · shot-12.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          // Another thread and back: the draft and the files are still there.
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* Effect.promise(() => page.waitForFunction(() => new URL(location.href).searchParams.get('thread') === null, null, { timeout: 10_000 }))
          assert.strictEqual(yield* draftOf(page), '', 'the New thread page has its own (empty) draft')
          yield* Effect.promise(() => page.locator(`#threads [data-thread="${thread}"] button`).first().click())
          yield* Effect.promise(() =>
            page.waitForFunction(expected => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value.trimEnd() === expected, keptDraft, {
              timeout: 10_000,
            }),
          )
          assert.strictEqual(yield* tiles(page), 12, 'the files came back with the draft')

          // A reload: the same.
          yield* Effect.promise(() => page.reload())
          yield* Effect.promise(() =>
            page.waitForFunction(expected => document.querySelector<HTMLTextAreaElement>('#message-draft')?.value.trimEnd() === expected, keptDraft, {
              timeout: 15_000,
            }),
          )
          assert.strictEqual(yield* tiles(page), 12, 'the files survive a reload')

          // Sent with its files: the kept draft empties with the field.
          yield* fill(page, '#message-draft', 'Write a note')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#approval', 'Demo write')

          // A turn is running: Enter queues by default, and the seat says so with DSH's queue icon.
          yield* fill(page, '#message-draft', 'after that')
          assert.strictEqual(yield* seatLabel(page), 'Queue for NOTREcode (Enter)')
          yield* paths.shoot(page, 'web-thread-ux/composer-queue-seat-desktop.png')
          // `web.busyEnter: steer`, written as Settings writes it: the open page follows the setting, and the seat steers.
          yield* invoke('config.set', { key: 'web.busyEnter', value: 'steer' })
          yield* seeAttached(page, '[data-part="composer-seat"] button[aria-label="Steer now (Enter)"]')
          assert.strictEqual(yield* Effect.promise(() => page.locator('#message-draft').getAttribute('placeholder')), 'Steer the turn now')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      liveTimeout,
    )
  })
})
