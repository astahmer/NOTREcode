import { assert, describe, it } from '@effect/vitest'
import { desktop, openThreads, phone, platform, servedSession, shootInto, type Viewport } from '@notrecode/web-plugin/testing'
import type { Page } from '@playwright/test'
import { Effect, Path, Schema } from 'effect'

/**
 * Multiplayer M32 (D91–D92) on the real app: Bea opens the Review thread's address on her phone, signed out. The sign-in
 * page asks her to join that thread with View picked; she asks. Sam at 1280 px reads "asks to view “Review”" in his
 * inbox and approves. Bea's page opens the one thread read-only ("View only", no composer, no comment bar), follows
 * Sam's next message live and shows in his watcher stack; a send with her session is refused by the server. Sam
 * removes her in Share and her page gives way to the sign-in screen.
 * `NOTRECODE_SCREENSHOTS=1` writes `plugins/invites/artifacts/access-request/{phone-01-ask,phone-02-waiting,desktop-03-inbox,phone-04-viewing,desktop-05-share}.webp`.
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
  Schema.Struct({ invites: Schema.Array(Schema.Struct({ id: Schema.String, role: Schema.String, target: Schema.String })) }),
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

/** What the page keeps under `notrecode.session`, of which this test sends the token. */
const KeptSession = Schema.fromJsonString(Schema.Struct({ token: Schema.optionalKey(Schema.String) }))

/** A send with the session this page holds, straight to the server: the refusal is the server's, not the page's. */
const sendWithPageSession = (page: Page, thread: string) =>
  Effect.gen(function* () {
    const kept = yield* Effect.promise(() => page.evaluate(() => globalThis.localStorage.getItem('notrecode.session') ?? '{}'))
    const token = (yield* Schema.decodeUnknownEffect(KeptSession)(kept)).token ?? ''
    const status = yield* Effect.promise(() =>
      page.evaluate(
        async ({ thread, token }) => {
          const response = await fetch('/invoke/messages.send', {
            method: 'POST',
            headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
            body: JSON.stringify({ thread, parts: [{ _tag: 'Text', text: 'let me write' }] }),
          })
          return response.status
        },
        { thread, token },
      ),
    )

    return { status, held: token !== '' }
  })

describe('web: asking to view one thread from the sign-in page', () => {
  it.layer(platform, { excludeTestServices: true })(it => {
    it.effect(
      'Bea asks to view; Sam approves from his inbox; she reads live, never writes, and Remove in Share ends her view',
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path
          // Presence is off in the shipped profile; on here so the owner sees who reads along.
          const { call, loginLink, open, pageErrors } = yield* servedSession({ plugins: { presence: { enabled: true, config: { heartbeatMillis: 1_000 } } } })
          const shoot = shootInto({ directory: path.resolve(import.meta.dirname, '..', 'artifacts', 'access-request') })

          yield* call('owner', 'participants.set', { name: 'Sam' })
          const title = 'Review'
          const thread = Schema.decodeUnknownSync(CreatedThread)(yield* call('owner', 'threads.create', { title })).id
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'The plan so far: retries capped at three.' }] })

          const sam = yield* open(desktop, 'sam desktop')
          const samLink = yield* loginLink('owner')
          yield* Effect.promise(() => sam.goto(samLink))
          yield* connected(sam)
          yield* openThread(sam, desktop, title, thread)

          // Bea opens the thread's own address signed out: the page asks for that thread, View picked.
          const bea = yield* open(phone, 'bea phone')
          yield* Effect.promise(() => bea.goto(`${new URL(samLink).origin}/?thread=${thread}`))
          yield* visible(bea, '#login-role')
          assert.strictEqual(yield* Effect.promise(() => bea.locator('#login h1').innerText()), 'Ask to join this thread')
          assert.strictEqual(yield* Effect.promise(() => bea.locator('[data-login-role="viewer"]').getAttribute('aria-checked')), 'true', 'View is the default')
          const pick = yield* Effect.promise(() => bea.locator('[data-login-role="viewer"]').boundingBox())
          assert.isAtLeast(pick?.height ?? 0, 44, 'a role row is a 44 px touch target on a phone')
          yield* Effect.promise(() => bea.fill('#login-name', 'Bea'))
          yield* shoot(bea, 'phone-01-ask.png')
          yield* Effect.promise(() => bea.locator('#login-request').click())
          yield* visible(bea, '#login-asked', 'You asked to view this thread.')
          const match = (yield* Effect.promise(() => bea.locator('#login-waiting [data-access-match]').getAttribute('data-access-match'))) ?? ''
          assert.match(match, /^[a-z]+-[a-z]+$/u, `two words: ${match}`)
          yield* shoot(bea, 'phone-02-waiting.png')

          // Sam's inbox names what she asks and which thread; Approve grants exactly that.
          yield* Effect.promise(() => sam.locator('#open-notifications:visible').click({ timeout: 15_000 }))
          yield* Effect.promise(() => sam.locator('[data-inbox-popover] [data-inbox-open-tab]').click({ timeout: 15_000 }))
          // The tab opens on For you (mentions and replies); a request to decide waits under Needs action.
          yield* Effect.promise(() => sam.locator('#notification-inbox [data-inbox-view="needs-action"]').click({ timeout: 15_000 }))
          const row = sam.locator('#notification-inbox li', { hasText: match })
          yield* Effect.promise(() => row.waitFor({ state: 'visible', timeout: 30_000 }))
          assert.include(yield* Effect.promise(() => row.innerText()), 'asks to view “Review”')
          yield* shoot(sam, 'desktop-03-inbox.png')
          const approve = row.getByRole('button', { name: 'Approve', exact: true })
          yield* Effect.promise(() => approve.click())
          yield* Effect.promise(() => approve.waitFor({ state: 'detached', timeout: 30_000 }))

          // Bea's page opens the one thread, read only.
          yield* connected(bea)
          yield* Effect.promise(() => bea.locator(`[data-thread-panel="${thread}"]`).waitFor({ state: 'attached', timeout: 30_000 }))
          yield* visible(bea, '[data-part="view-only"]', 'View only')
          yield* visible(bea, `[data-thread-panel="${thread}"]`, 'The plan so far: retries capped at three.')
          assert.strictEqual(yield* Effect.promise(() => bea.locator('#message-draft').count()), 0, 'a viewer never gets the composer')
          assert.strictEqual(yield* Effect.promise(() => bea.locator('[data-comment-bar="field"]').count()), 0, 'nor the comment bar')

          // Live: Sam's next message reaches her page, and she shows in his watcher stack on the thread.
          yield* openThread(sam, desktop, title, thread)
          yield* call('owner', 'messages.send', { thread, parts: [{ _tag: 'Text', text: 'Bea, the lock version is next.' }] })
          yield* visible(bea, `[data-thread-panel="${thread}"]`, 'Bea, the lock version is next.')
          yield* Effect.promise(() => sam.locator('[data-watcher^="guest:inv_"]').first().waitFor({ state: 'attached', timeout: 30_000 }))
          yield* shoot(bea, 'phone-04-viewing.png')

          // The server refuses a write with her session, whatever the page shows.
          const write = yield* sendWithPageSession(bea, thread)
          assert.isTrue(write.held, 'the page holds a session')
          assert.notStrictEqual(write.status, 200, 'a viewer’s send is refused')

          // Share lists her as View; Remove ends her live view.
          const [invite] = Schema.decodeUnknownSync(Invites)(yield* call('owner', 'invites.list', { thread })).invites
          assert.deepStrictEqual({ role: invite?.role, target: invite?.target }, { role: 'viewer', target: 'person' })
          const inviteId = invite?.id ?? ''
          yield* Effect.promise(() => sam.locator('[data-share="open"]').click())
          yield* visible(sam, `[data-share-invite="${inviteId}"]`, 'Bea')
          yield* shoot(sam, 'desktop-05-share.png')
          yield* Effect.promise(() => sam.locator(`[data-select-field="share-role-${inviteId}"]`).click())
          yield* Effect.promise(() => sam.locator(`[data-select-option="share-role-${inviteId}"][data-value="remove"]`).click())
          yield* Effect.promise(() => sam.locator('#page-dialog-confirm').click())
          yield* Effect.promise(() => bea.locator('#login').waitFor({ state: 'visible', timeout: 30_000 }))
          assert.strictEqual(yield* Effect.promise(() => bea.locator(`[data-thread-panel="${thread}"]`).count()), 0, 'the thread is closed to her')

          assert.deepStrictEqual(pageErrors, [], 'no page errors on any page')
        }).pipe(Effect.scoped),
      // A whole web build, a real `notre serve` and two Chromium contexts.
      300_000,
    )
  })
})
