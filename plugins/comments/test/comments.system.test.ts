import { assert, describe, it } from '@effect/vitest'
import { desktop, letGuestIn, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M7 on the real app (plans/work/multiplayer.md): people's comments on a message, between two browsers. One
 * real `notre serve`; the owner (Sam) at 1280 px and a commenter invitation (Lee) at 390 px on one thread. Lee comments on
 * Sam's message with `@Sam`; Sam's message shows the open comment without hover, his inbox lists the mention, he resolves
 * the discussion, and Lee's sheet reads "Resolved by Sam". Lee never gets a composer: a commenter does not send to the agent.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/comments/artifacts/{phone-01-commented,desktop-01-mention,desktop-02-resolved,phone-02-resolved}.png`.
 */

/** The page is signed in and live; a miss says what the page drew instead. */
const connected = (page: Page) =>
  Effect.promise(() =>
    page
      .locator('#connection[data-status="connected"]')
      .waitFor({ state: 'attached', timeout: 60_000 })
      .catch(async (cause: unknown) => {
        const drew = await page
          .locator('body')
          .innerText({ timeout: 1_000 })
          .catch(() => 'unreadable')
        throw new Error(
          `waiting for a connected page: ${cause instanceof Error ? cause.message.split('\n')[0] : String(cause)} — page drew: ${drew.slice(0, 600)}`,
        )
      }),
  )

const Created = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const MintedLink = Schema.fromJsonString(Schema.Struct({ link: Schema.String }))
const Inbox = Schema.fromJsonString(
  Schema.Struct({ items: Schema.Array(Schema.Struct({ kind: Schema.String, title: Schema.String, thread: Schema.NullOr(Schema.String) })) }),
)

const openThread = (page: Page, viewport: Viewport, title: string, threadId: string) =>
  Effect.gen(function* () {
    yield* openThreads(page, viewport)
    yield* Effect.promise(async () => {
      const row = page.locator('#threads li[data-thread]', { hasText: title })
      await row.waitFor({ state: 'attached', timeout: 30_000 })
      await row.locator('button').first().click()
      await page.locator(`[data-thread-panel="${threadId}"]`).waitFor({ state: 'attached', timeout: 30_000 })
    })
  })

describe('web: people’s comments on a message', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'a commenter comments with @Sam on her phone; Sam reads the count and the mention, resolves, and she reads Resolved by Sam',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession({
            plugins: { inbox: { config: { directory: [{ id: 'owner', kind: 'human', name: 'Sam' }] } } },
          })
          const owner = (operation: string, body: Schema.Json) => call('owner', operation, body)

          yield* owner('participants.set', { name: 'Sam' })
          const title = 'Retries'
          const thread = Schema.decodeUnknownSync(Created)(yield* owner('threads.create', { title })).id
          yield* owner('messages.send', { thread, parts: [{ _tag: 'Text', text: 'Use a queue for the retries, capped at three.' }] })
          const invitation = Schema.decodeUnknownSync(MintedLink)(yield* owner('invites.create', { thread, target: 'person', name: 'Lee', role: 'commenter' }))
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts') })

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          const lee = yield* open(phone, 'lee phone')
          yield* Effect.promise(() => lee.goto(invitation.link))
          // The named link binds to Lee's browser, which waits for Sam to compare the two words and let it in.
          yield* letGuestIn(lee, code => owner('invites.approve', { code }))
          yield* connected(lee)
          yield* openThread(lee, phone, title, thread)

          // Lee, a commenter: no composer, and Comment beside the message's time (always shown on a phone).
          const leeComment = lee.locator('[data-comments="open"]').first()
          yield* Effect.promise(() => leeComment.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => lee.locator('#message-draft').count()), 0, 'a commenter never gets the composer')
          assert.isAtLeast((yield* Effect.promise(() => leeComment.boundingBox()))?.height ?? 0, 44, 'Comment is a 44 px target on a phone')
          yield* Effect.promise(() => leeComment.click())
          const leeSheet = lee.locator('[data-comments="popover"]')
          yield* Effect.promise(() => leeSheet.waitFor({ state: 'visible' }))
          assert.include(yield* Effect.promise(() => leeSheet.locator('[data-comments-excerpt]').innerText()), 'Use a queue for the retries')
          yield* Effect.promise(() => lee.locator('[data-comments="field"]').fill('@Sam is a lock simpler here?'))
          yield* Effect.promise(() => lee.locator('[data-comments="field"]').press('Enter'))
          yield* Effect.promise(() =>
            leeSheet.locator('[data-comment-text]', { hasText: 'is a lock simpler here?' }).waitFor({ state: 'visible', timeout: 30_000 }),
          )
          // The sheet's entrance has settled before it is measured.
          yield* Effect.promise(() => leeSheet.evaluate(element => Promise.all(element.getAnimations().map(animation => animation.finished))))
          const sheetBox = yield* Effect.promise(() => leeSheet.boundingBox())
          assert.strictEqual(Math.round(sheetBox?.width ?? 0), phone.width, 'a sheet the phone’s width')
          yield* shoot(lee, 'phone-01-commented.png')

          // Sam: the open comment shows on his message without hover, and his inbox names Lee.
          const samCount = sam.locator('[data-comments="open"][data-open-count="1"]')
          yield* Effect.promise(() => samCount.waitFor({ state: 'visible', timeout: 30_000 }))
          const mention = 'Lee mentioned you in a comment'
          const inbox = Schema.decodeUnknownSync(Inbox)(yield* owner('inbox.list', { status: 'all' }))
          assert.deepInclude(
            inbox.items.map(item => ({ kind: item.kind, title: item.title, thread: item.thread })),
            { kind: 'mentioned', title: mention, thread },
            'the mention is in Sam’s inbox',
          )
          yield* Effect.promise(() => sam.locator('#open-notifications').click())
          yield* Effect.promise(() => sam.getByText(mention).first().waitFor({ state: 'visible', timeout: 30_000 }))
          yield* shoot(sam, 'desktop-01-mention.png')
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Sam resolves the discussion from the message's popover.
          yield* Effect.promise(() => samCount.click())
          const samPopover = sam.locator('[data-comments="popover"]')
          yield* Effect.promise(() => samPopover.waitFor({ state: 'visible' }))
          assert.include(
            yield* Effect.promise(() => samPopover.locator('[data-comment-author]').first().innerText()),
            'Lee',
            'the comment names Lee, never her id',
          )
          yield* Effect.promise(() => samPopover.locator('[data-discussion-resolve="resolve"]').click())
          yield* Effect.promise(() =>
            samPopover.locator('[data-discussion-resolved]', { hasText: 'Resolved by Sam' }).waitFor({ state: 'visible', timeout: 30_000 }),
          )
          yield* shoot(sam, 'desktop-02-resolved.png')

          // Lee's open sheet follows the same watch: resolved, and the count is gone from her message.
          yield* Effect.promise(() =>
            leeSheet.locator('[data-discussion-resolved]', { hasText: 'Resolved by Sam' }).waitFor({ state: 'visible', timeout: 30_000 }),
          )
          assert.strictEqual(yield* Effect.promise(() => lee.locator('[data-comments="open"][data-open-count]').count()), 0)
          yield* shoot(lee, 'phone-02-resolved.png')
          const overflow = yield* Effect.promise(() => lee.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth))
          assert.strictEqual(overflow, 0, 'the phone page does not scroll sideways')
          assert.deepStrictEqual(pageErrors, [], 'no page errors on either page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and two Chromium contexts.
      240_000,
    )
  })
})
