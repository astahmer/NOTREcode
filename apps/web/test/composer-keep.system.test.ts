import { assert, describe, it } from '@effect/vitest'
import type { Page } from '@playwright/test'
import { Effect } from 'effect'
import { invokeOperation } from '@notrecode/kernel-test/child'
import { composerValue, fill, openSession, platform, press, seeText, type Viewport } from '@notrecode/web-testing'

/**
 * Owner round 3, slice C4 (DSH's composer): a thread's unsent draft and its files survive a switch to another thread
 * and a reload; the files sit in a rail of tiles that wraps and opens the gallery on an image; and while a
 * turn runs, Enter (and the seat) do what `web.busyEnter` says, queue by default, steer when set.
 */

const desktop: Viewport = { name: 'desktop', width: 1280, height: 800 }

/** A 1×1 PNG: twelve of them overflow the strip on a desktop card. */
const picture = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64')

const tiles = (page: Page) => Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"]').count())
const draftOf = (page: Page) => Effect.promise(() => composerValue(page.locator('#message-draft')))
const seatLabel = (page: Page) => Effect.promise(() => page.locator('[data-part="composer-seat"] button').getAttribute('aria-label'))

/** Each attached picture writes its `@ImageN` token into the draft, so the kept words carry all twelve. */
const keptDraft = ['kept words', ...Array.from({ length: 12 }, (_, index) => `@Image${index + 1}`)].join(' ')
const longDraft = Array.from({ length: 80 }, (_, index) => `line ${index + 1}`).join('\n')

const switchAwayAndBack = (page: Page) =>
  Effect.gen(function* () {
    const thread = new URL(page.url()).searchParams.get('thread') ?? ''
    yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
    yield* Effect.promise(() => page.waitForFunction(() => new URL(location.href).searchParams.get('thread') === null, null, { timeout: 10_000 }))
    yield* Effect.promise(() => page.locator(`#threads [data-thread="${thread}"]`).click())
  })

describe('web: the composer keeps its draft, strips its files and follows web.busyEnter', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'keeps a draft and its files across a thread switch and a reload, wraps and opens them, and seats Queue or Steer',
      () =>
        Effect.gen(function* () {
          const { open, paths, pageErrors } = yield* openSession(
            JSON.stringify([{ text: ['Hi.'] }, { text: ['Writing.'], toolCalls: [{ name: 'demo_write', params: { text: 'note' } }] }]),
          )
          const page = yield* open(desktop)
          yield* fill(page, '#message-draft', 'First')
          yield* press(page, '#message-draft', 'Enter')
          yield* seeText(page, '#messages', 'Hi.')

          // The height handle sits on the card's top edge, the one with the focus ring (owner, 2026-12-18).
          const handleOwner = yield* Effect.promise(() =>
            page.locator('[data-part="composer-resize"]').evaluate(handle => handle.parentElement?.getAttribute('data-part') ?? ''),
          )
          assert.strictEqual(handleOwner, 'composer-card')

          // Dragged up, the field grows although its draft is one line; a double-click gives the height back to the draft.
          yield* fill(page, '#message-draft', 'short')
          const fieldHeight = Effect.promise(() => page.locator('[data-part="composer-editor"]').evaluate(field => field.getBoundingClientRect().height))
          const handle = page.locator('[data-part="composer-resize"][data-drag="ready"]')
          const shortHeight = yield* fieldHeight
          const edge = yield* Effect.promise(() => handle.boundingBox())
          assert.isNotNull(edge)
          if (edge === null) return
          const [x, y] = [edge.x + edge.width / 2, edge.y + edge.height / 2]
          yield* Effect.promise(async () => {
            await page.mouse.move(x, y)
            await page.mouse.down()
            await page.mouse.move(x, y - 100)
            await page.mouse.up()
          })
          assert.strictEqual(yield* fieldHeight, shortHeight + 100, 'a short draft takes the dragged height')
          yield* Effect.promise(() => handle.dblclick())
          assert.strictEqual(yield* fieldHeight, shortHeight, 'a double-click resets it')

          // A long draft comes back scrolled where it was after another thread and back (owner, 2026-12-18).
          yield* fill(page, '#message-draft', longDraft)
          const scrolled = yield* Effect.promise(() =>
            page.locator('#message-draft').evaluate(field => {
              field.scrollTop = Math.floor((field.scrollHeight - field.clientHeight) / 2)
              field.dispatchEvent(new Event('scroll'))
              return field.scrollTop
            }),
          )
          assert.isAbove(scrolled, 0, 'the draft overflows the field')
          yield* switchAwayAndBack(page)
          yield* Effect.promise(() =>
            page.waitForFunction(expected => document.querySelector<HTMLElement>('#message-draft')?.scrollTop === expected, scrolled, { timeout: 10_000 }),
          )

          // A draft and twelve pictures, through the `+` menu's File.
          yield* fill(page, '#message-draft', 'kept words')
          const chooser = page.waitForEvent('filechooser')
          yield* Effect.promise(() => page.locator('#attach').click())
          yield* Effect.promise(() => page.locator('[data-mention="command"]', { hasText: '/file' }).click())
          yield* Effect.promise(async () =>
            (await chooser).setFiles(Array.from({ length: 12 }, (_, index) => ({ name: `shot-${index + 1}.png`, mimeType: 'image/png', buffer: picture }))),
          )
          yield* Effect.promise(() => page.locator('#attachment-tray [data-part="pending-file"]').nth(11).waitFor())

          // DSH's rail wraps instead of scrolling, so every picture stays in view and Tab reaches it.
          const clipped = yield* Effect.promise(() =>
            page.locator('#attachment-tray ul').evaluate(list => list.scrollWidth > list.clientWidth || list.scrollHeight > list.clientHeight),
          )
          assert.isFalse(clipped, 'the rail shows all twelve pictures')
          yield* paths.shoot(page, 'web-thread-ux/composer-strip-desktop.png')

          // A tile opens the gallery on its picture.
          yield* Effect.promise(() => page.getByRole('button', { name: 'Open Image 12, shot-12.png' }).click())
          yield* seeText(page, '[data-part="gallery-count"]', 'Image 12 of 12 · shot-12.png')
          yield* Effect.promise(() => page.keyboard.press('Escape'))

          // Another thread and back: the draft and the files are still there.
          const thread = new URL(page.url()).searchParams.get('thread') ?? ''
          yield* Effect.promise(() => page.locator('#sidebar-new-thread').click())
          yield* Effect.promise(() => page.waitForFunction(() => new URL(location.href).searchParams.get('thread') === null, null, { timeout: 10_000 }))
          assert.strictEqual(yield* draftOf(page), '', 'the New thread page has its own (empty) draft')
          yield* Effect.promise(() => page.locator(`#threads [data-thread="${thread}"]`).click())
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
          const server = (yield* Effect.promise(() => page.locator('meta[name="notrecode-server"]').getAttribute('content'))) ?? ''
          const token = (yield* Effect.promise(() => page.locator('meta[name="notrecode-token"]').getAttribute('content'))) ?? ''
          yield* invokeOperation({ server, token, operation: 'config.set', input: { key: 'web.busyEnter', value: 'steer' } })
          yield* Effect.promise(() =>
            page.waitForFunction(() => document.querySelector('[data-part="composer-seat"] button')?.getAttribute('aria-label') === 'Steer now (Enter)', null, {
              timeout: 15_000,
            }),
          )
          assert.strictEqual(yield* Effect.promise(() => page.locator('#message-draft').getAttribute('placeholder')), 'Steer the turn now')
          assert.deepStrictEqual(pageErrors, [])
        }).pipe(Effect.scoped),
      // Justified: one dev process, Chromium, two scripted turns, a reload and a config write.
      120_000,
    )
  })
})
