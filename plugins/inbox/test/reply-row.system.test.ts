import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, platform, servedSession } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Schema } from 'effect'

/**
 * Multiplayer M27 on the real app (plans/work/multiplayer.md, D82): Sam opened a discussion on the first message of a long
 * thread; Mate replies in it. Sam, on another thread, picks the reply's row in the bell: the thread opens with that first
 * message in view, not at its newest message.
 */

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))

/** Whether the message's row sits inside its thread's scroller, as the person sees it. */
const inView = (page: Page, messageId: string) =>
  Effect.promise(() =>
    page
      .waitForFunction(
        id => {
          const row = document.querySelector(`[data-message-id="${CSS.escape(id)}"]`)
          const scroller = row?.closest('[data-part="thread-scroll"]')
          if (row === null || row === undefined || scroller === null || scroller === undefined) return false
          const box = row.getBoundingClientRect()
          const pane = scroller.getBoundingClientRect()
          return box.top < pane.bottom && box.bottom > pane.top
        },
        messageId,
        { timeout: 20_000 },
      )
      .then(
        () => true,
        () => false,
      ),
  )

describe('web: a reply in a comment discussion', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sam picks the reply’s row in the bell: its thread opens on the message the discussion hangs on',
      () =>
        Effect.gen(function* () {
          const { call, loginLink, open, pageErrors } = yield* servedSession({ guests: ['mate'] })
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)
          yield* owner('participants.set', { name: 'Sam' })
          yield* call('mate', 'participants.set', { name: 'Mate' })

          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title: 'Retries' })).id
          const first = Schema.decodeUnknownSync(Created)(
            yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries, capped at three.' }] }),
          ).id
          // Enough later messages that a thread opened at its newest one has the first far out of view.
          const filler = Array.from({ length: 20 }, (_, line) => `Line ${String(line + 1)} of the notes.`).join('\n\n')
          for (let index = 0; index < 8; index++)
            yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: `Note ${String(index + 1)}\n\n${filler}` }] })
          const elsewhere = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title: 'Elsewhere' })).id
          yield* owner('messages.send', { thread: elsewhere, parts: [{ _tag: 'Text', text: 'Check the login page.' }] })

          const opened = Schema.decodeUnknownSync(Created)(yield* owner('comments.add', { thread, message: first, text: 'why not a lock?' })).id
          yield* call('mate', 'comments.add', { thread, message: first, text: 'a lock blocks the loop', replyTo: opened })

          const sam = yield* open(desktop, 'sam desktop')
          const link = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(link))
          yield* connected(sam)
          // Sam reads another thread when the reply lands.
          yield* openThreads(sam, desktop)
          yield* Effect.promise(async () => {
            const row = sam.locator('#threads li[data-thread]', { hasText: 'Elsewhere' })
            await row.waitFor({ state: 'attached', timeout: 30_000 })
            await row.locator('button').first().click()
            await sam.locator(`[data-thread-panel="${elsewhere}"]`).waitFor({ state: 'attached', timeout: 30_000 })
          })

          yield* Effect.promise(() => sam.locator('[data-rail-foot] #open-notifications').click())
          const row = sam.locator('[data-inbox-popover] [data-inbox-row]', { hasText: 'Mate replied to your comment' })
          yield* Effect.promise(() => row.first().waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => row.first().click())
          yield* Effect.promise(() => sam.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          assert.isTrue(yield* inView(sam, first), 'the message the discussion hangs on is in view')
          assert.deepStrictEqual(pageErrors, [], 'no page errors')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and one Chromium context.
      240_000,
    )
  })
})
