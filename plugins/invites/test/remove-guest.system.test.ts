import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer D86–D87 on the real app: Sam opens a thread to anyone with the link, Ana and Bo join through it on their
 * phones. Share lists each of them as a guest row; Sam removes Ana alone. Her page gives way to the sign-in screen, and
 * opening the same link again in her browser reads "You were removed from this thread"; Bo keeps the thread and the link
 * stays live. `NOTRECODE_SCREENSHOTS=1` writes
 * `plugins/invites/artifacts/remove-guest/{desktop-01-guests,phone-02-removed}.webp`.
 */

const connected = (page: Page) => Effect.promise(() => page.locator('#connection[data-status="connected"]').waitFor({ state: 'attached', timeout: 60_000 }))

const visible = (page: Page, selector: string, hasText?: string) =>
  Effect.promise(() =>
    page
      .locator(selector, hasText === undefined ? {} : { hasText })
      .first()
      .waitFor({ state: 'visible', timeout: 30_000 }),
  )

const CreatedThread = Schema.fromJsonString(Schema.Struct({ id: Schema.String }))
const Invites = Schema.fromJsonString(
  Schema.Struct({ invites: Schema.Array(Schema.Struct({ id: Schema.String, target: Schema.String, status: Schema.String })) }),
)
const KeptLink = Schema.fromJsonString(Schema.Struct({ link: Schema.NullOr(Schema.String) }))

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

describe('web: removing one guest of a link for anyone', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Sam removes Ana alone: her page signs out and the same link refuses her browser, Bo keeps the thread',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          const { call, loginLink, open, pageErrors } = yield* servedSession()
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'remove-guest') })

          yield* call('owner', 'participants.set', { name: 'Sam' })
          const title = 'Drop in'
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Anyone with the link can read along.' }] })

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // General access: anyone with the link.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-field="share-general"]').click())
          yield* Effect.promise(() => sam.locator('[data-select-option="share-general"][data-value="anyone"]').click())
          yield* visible(sam, '[data-share="general"][data-access="anyone"]')
          const listed = Schema.decodeUnknownSync(Invites)(yield* call('owner', 'invites.list', { thread }))
          const anyone = listed.invites.find(invite => invite.target === 'anyone' && invite.status === 'pending')
          assert.isDefined(anyone, 'a live link for anyone')
          const link = Schema.decodeUnknownSync(KeptLink)(yield* call('owner', 'invites.link', { id: anyone?.id ?? '' })).link ?? ''
          assert.match(link, /#login=/u)
          yield* Effect.promise(() => sam.keyboard.press('Escape'))

          // Ana, then Bo, join through it: Guest 1 and Guest 2.
          const ana = yield* open(phone, 'ana phone')
          yield* Effect.promise(() => ana.goto(link))
          yield* connected(ana)
          yield* Effect.promise(() => ana.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          const bo = yield* open(phone, 'bo phone')
          yield* Effect.promise(() => bo.goto(link))
          yield* connected(bo)
          yield* Effect.promise(() => bo.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          // Share lists both as guest rows; Sam removes Ana (Guest 1) after confirming.
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          const guests = sam.locator('[data-share-guest]')
          yield* Effect.promise(() => guests.nth(1).waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => guests.count()), 2, 'one row per guest of the link')
          yield* shoot(sam, 'desktop-01-guests.png')
          yield* Effect.promise(() => sam.locator('[data-share="remove-guest"][aria-label="Remove Guest 1"]').click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* visible(sam, '[data-share="notice"]', 'Removed Guest 1. The link still works for everyone else.')
          yield* Effect.promise(() => guests.nth(1).waitFor({ state: 'detached', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => guests.count()), 1, 'Bo is still listed')
          yield* visible(sam, '[data-share="general"][data-access="anyone"]')

          // Ana's session is over, and her browser cannot rejoin with the same link.
          yield* Effect.promise(() => ana.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          yield* Effect.promise(() => ana.goto(link))
          yield* visible(ana, '#login-error', 'You were removed from this thread')
          assert.strictEqual(yield* Effect.promise(() => ana.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread stays closed')
          yield* shoot(ana, 'phone-02-removed.png')

          // Bo still reads the thread, live.
          yield* Effect.promise(() => bo.reload())
          yield* connected(bo)
          yield* Effect.promise(() => bo.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and three Chromium contexts.
      300_000,
    )
  })
})
