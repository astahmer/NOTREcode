// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { WebSession } from '../src/contracts.ts'
import { Effect } from 'effect'
import { AskSignOut, LoadSessions, SessionsMessage, SessionsNoDeps, RevokeSession } from '../src/ui/browsers.ts'

/**
 * Settings › Signed-in browsers (work order H4): the row this page signed in with leaves the visible list the moment
 * `web.revoke` answers, before the app's own session watch swaps in the sign-in screen. Other browsers stay, and an
 * older `web.sessions` answer that still lists the ended row never brings it back.
 */

const start = 1_750_000_000_000
const day = 24 * 60 * 60 * 1000

/** This page's own session: the fictional id the redeem answered, and the row `web.sessions` returns for it. */
const current = 'Bq3n0nS6h1m2m4z8Kk0Q'

const session = (over: Partial<WebSession> = {}): WebSession => ({
  id: current,
  participant: { id: 'alice', kind: 'human' },
  createdAt: start,
  lastSeenAt: start + 60_000,
  expiresAt: start + 30 * day,
  revokedAt: null,
  userAgent: 'Mozilla/5.0 (iPhone) Safari/605.1',
  address: '203.0.113.9',
  paired: false,
  ...over,
})

/** Another browser signed in with its own link: listed before and after this device signs out. */
const other = session({ id: 'Zt7Qq0m2n4p6r8s0u2w4Y', userAgent: 'Mozilla/5.0 (Macintosh) Firefox/128.0', address: '198.51.100.7' })

const action = (name: string) => Locator.attr('data-sessions-action', name)

describe('Settings › Signed-in browsers: the ended device leaves the list at once', () => {
  it.effect('scene: the signed-out row is gone, the other browser stays, and the success copy is the only status', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), other], current, elsewhere: [] }))
      s.expect(Locator.attr('data-session', current)).toExist()
      s.expect(Locator.attr('data-session-self', 'true')).toExist()

      s.click(action('sign-out'))
      s.resolve(AskSignOut, SessionsMessage.SignOut({ id: current }))
      s.expectHas(RevokeSession.make({ id: current }))
      s.resolve(RevokeSession, SessionsMessage.SignedOut({ id: current }))

      // The row is gone before the outer page's sign-in check runs, so nothing on the panel still says "This device".
      s.expect(Locator.attr('data-session', current)).toBeAbsent()
      s.expect(Locator.attr('data-session-self', 'true')).toBeAbsent()
      s.expect(Locator.attr('data-session', other.id)).toExist()
      s.expect(Locator.text('This device is signed out')).toExist()
      s.expect(action('sign-out')).toBeAbsent()
    }),
  )

  it.effect('story: an older load result that still lists the ended row does not bring it back', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), other], current, elsewhere: [] }))
      s.send(SessionsMessage.SignedOut({ id: current }))
      assert.deepStrictEqual(
        s.model.sessions.map(row => row.id),
        [other.id],
        'the ended row leaves the list the moment the revoke answers',
      )

      // `web.sessions` may have been asked before the revoke landed: its answer still holds the row.
      s.send(SessionsMessage.Loaded({ sessions: [session(), other], current, elsewhere: [] }))
      assert.deepStrictEqual(
        s.model.sessions.map(row => row.id),
        [other.id],
        'a stale answer never resurrects the ended row',
      )
    }),
  )
})
