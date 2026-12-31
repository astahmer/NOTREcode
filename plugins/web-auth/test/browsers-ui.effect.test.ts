// @vitest-environment happy-dom
import { Component } from '@effect/ui'
import { HtmlLocator, HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import type { TransportClient } from '@notrecode/transport/client'
import { webOrigins, webRevoke, webSessions, WebSession } from '../src/contracts.ts'
import { Effect, Layer, Option, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import {
  AskRemovePasskey,
  AskSignOut,
  CurrentSession,
  LoadSessions,
  RemovePasskey,
  SessionsMessage,
  SessionsNoDeps,
  RevokeSession,
  SavePasskey,
  SignInElsewhere,
} from '../src/ui/browsers.ts'

/**
 * Settings › Signed-in browsers (plans/17-verification-debt.md RL4): the page shows the browser session it signed in with and
 * ends it through `web.revoke`, behind a confirmation. The id is the one the login link's redeem answered, so the view
 * ends this device and never another one; the app's own session watch then reloads into the sign-in screen, because the
 * transport refuses a revoked session on its next call.
 */

const start = 1_750_000_000_000
const day = 24 * 60 * 60 * 1000

/** This page's own session: the id the redeem answered, and the row `web.sessions` returns for it. */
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

/** Another browser signed in with its own link: listed, and signed out from here by its own row. */
const other = session({ id: 'Zt7Qq0m2n4p6r8s0u2w4Y', userAgent: 'Mozilla/5.0 (Macintosh) Firefox/128.0', address: '198.51.100.7' })

const action = (name: string) => Locator.attr('data-sessions-action', name)

/** What the fake connection answers, by operation: the two reads and the one write this view makes. */
interface Answers {
  readonly sessions: { readonly sessions: ReadonlyArray<WebSession> }
  readonly revoked: WebSession
}

/**
 * The page's connection, as a stand-in: it records each call and answers from `answers` through the contract's own
 * output Schema, so a fixture that drifted from `web.revoke` fails here instead of rendering a shape no server sends.
 */
const connection = (answers: Answers) => {
  const calls: Array<{ readonly operation: string; readonly input: unknown }> = []
  const answerFor = (operation: string) =>
    operation === webSessions.id ? answers.sessions : operation === webOrigins.id ? { origins: [], enable: [] } : answers.revoked
  const answerOf = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>): Effect.Effect<O> =>
    Schema.decodeUnknownEffect(operation.output)(answerFor(operation.id)).pipe(
      Effect.mapError(error => new Error(`${operation.id} answered a shape its contract does not read: ${error.message}`)),
      Effect.orDie,
    )
  const client: TransportClient = {
    participant: { id: 'alice', kind: 'human' },
    invoke: (operation, input) => {
      calls.push({ operation: operation.id, input })
      return answerOf(operation)
    },
    invokeById: (operation, input) => {
      calls.push({ operation, input })
      return Schema.decodeUnknownEffect(webSessions.output)(answers.sessions).pipe(Effect.orDie)
    },
    stream: () => Stream.empty,
    generations: Stream.empty,
    status: Stream.empty,
    nextAttempt: Stream.empty,
    retryNow: Effect.void,
    protocol: Effect.succeed(2),
    backlog: Effect.succeed({ streams: 0, queued: 0 }),
  }
  return { client, calls }
}

describe('Settings › Signed-in browsers', () => {
  it.effect("the page's own id is what the revoke carries, and the view then says it is signed out", () =>
    Effect.gen(function* () {
      const answered = connection({ sessions: { sessions: [session(), other] }, revoked: session({ revokedAt: start }) })
      const component = SessionsNoDeps.pipe(
        // The page dialog's yes, answered at once: this case is about the id the revoke carries.
        Component.provide([
          LoadSessions.layer,
          RevokeSession.layer,
          SignInElsewhere.layer,
          SavePasskey.layer,
          RemovePasskey.layer,
          AskSignOut.toLayer(Effect.succeed(({ id }) => Effect.succeed(SessionsMessage.SignOut({ id })))),
          AskRemovePasskey.toLayer(Effect.succeed(() => Effect.succeed(SessionsMessage.Cancelled()))),
        ]),
        Component.provide(Layer.succeed(CurrentSession, { id: Option.some(current) })),
      )
      const play = yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, answered.client))
      yield* play.expect(Locator.attr('data-session', current)).toExist()
      yield* play.click(action('sign-out'))
      yield* play.expect(Locator.text('This device is signed out')).toExist()
      assert.deepStrictEqual(
        answered.calls.filter(call => call.operation === webRevoke.id),
        [{ operation: webRevoke.id, input: { id: current, confirm: true } }],
        'one revoke, for the session this page signed in with',
      )
    }),
  )

  it.effect('only signing this device out forgets what the page kept, and its question counts the unsaved changes on shared panels', () =>
    Effect.gen(function* () {
      const answered = connection({ sessions: { sessions: [session(), other] }, revoked: session({ revokedAt: start }) })
      let forgotten = 0
      const client: TransportClient = {
        ...answered.client,
        forget: Effect.sync(() => {
          forgotten += 1
        }),
      }
      const component = SessionsNoDeps.pipe(
        Component.provide([
          LoadSessions.layer,
          RevokeSession.layer,
          SignInElsewhere.layer,
          SavePasskey.layer,
          RemovePasskey.layer,
          AskSignOut.toLayer(Effect.succeed(({ id }) => Effect.succeed(SessionsMessage.SignOut({ id })))),
          AskRemovePasskey.toLayer(Effect.succeed(() => Effect.succeed(SessionsMessage.Cancelled()))),
        ]),
        Component.provide(Layer.succeed(CurrentSession, { id: Option.some(current) })),
      )
      const play = yield* HtmlPlay.make(component, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, client))
      yield* play.expect(Locator.attr('data-session', other.id)).toExist()
      yield* play.click(action('sign-out-other'))
      yield* play.expect(Locator.attr('data-session', other.id)).toBeAbsent()
      assert.strictEqual(forgotten, 0, 'another device signed out leaves this page as it is')
      yield* play.click(action('sign-out'))
      yield* play.expect(Locator.text('This device is signed out')).toExist()
      assert.strictEqual(forgotten, 1)
      assert.deepStrictEqual(AskSignOut.body(0), ['It will need a new link to sign in again: run ', { code: 'notre web sign-in' }, ' on the server.'])
      assert.deepStrictEqual(AskSignOut.body(2), [
        'It will need a new link to sign in again: run ',
        { code: 'notre web sign-in' },
        ' on the server. 2 changes on shared panels in this tab are not saved yet. Signing out deletes them.',
      ])
      assert.deepStrictEqual(AskSignOut.body(1), [
        'It will need a new link to sign in again: run ',
        { code: 'notre web sign-in' },
        ' on the server. 1 change on shared panels in this tab is not saved yet. Signing out deletes it.',
      ])
    }),
  )

  it.effect('the view names this device, ends it behind a confirmation, then says it is signed out', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), other], current, elsewhere: [] }))
      s.expect(Locator.attr('data-session', current)).toExist()
      s.expect(Locator.text('This device')).toExist()
      s.expect(Locator.attr('data-session', other.id)).toExist()
      s.expect(action('sign-out')).toHaveText('Sign out this device')

      // The confirmation is the human step: one click on the panel never ends a signed-in session.
      s.click(action('sign-out'))
      // Asked in the page dialog: nothing runs before the person's yes.
      s.expectExact(AskSignOut.make({ id: current, name: 'this device' }))
      s.resolve(AskSignOut, SessionsMessage.SignOut({ id: current }))
      s.expectHas(RevokeSession.make({ id: current }))
      s.resolve(RevokeSession, SessionsMessage.SignedOut({ id: current }))
      s.expect(Locator.text('This device is signed out')).toExist()
      s.expect(action('sign-out')).toBeAbsent()
    }),
  )

  it.effect('another row is signed out by its own button, named, behind a confirmation, and this device stays signed in', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), other], current, elsewhere: [] }))
      s.expect(Locator.text('Firefox on Mac')).toExist()

      s.click(action('sign-out-other'))
      s.expectExact(AskSignOut.make({ id: other.id, name: 'Firefox on Mac' }))
      s.resolve(AskSignOut, SessionsMessage.SignOut({ id: other.id }))
      s.expectHas(RevokeSession.make({ id: other.id }))
      s.resolve(RevokeSession, SessionsMessage.SignedOut({ id: other.id }))
      s.expect(Locator.attr('data-session', other.id)).toBeAbsent()
      s.expect(Locator.attr('data-session', current)).toExist()
      s.expect(Locator.text('This device is signed out')).toBeAbsent()
      s.expect(action('sign-out')).toHaveText('Sign out this device')
    }),
  )

  it.effect('a paired device carries its sign-in to the server’s other origins; a plain browser session is not offered it', () =>
    Effect.gen(function* () {
      const tailnet = 'https://mac.tail0000.ts.net'
      const elsewhere = [{ reach: 'tailnet' as const, origin: tailnet }]
      const plain = yield* HtmlScene.make(SessionsNoDeps, {})
      plain.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session()], current, elsewhere }))
      plain.expect(action('sign-in-elsewhere')).toBeAbsent()

      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session({ paired: true })], current, elsewhere }))
      s.expect(action('sign-in-elsewhere')).toHaveText('Sign in on Tailscale')
      s.click(action('sign-in-elsewhere'))
      s.expectExact(SignInElsewhere.make({ origin: tailnet }))
      s.resolve(SignInElsewhere, SessionsMessage.Cancelled())
    }),
  )

  it.effect('a page that signed in without a link has no session to end, and says so instead of guessing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [], current: null, elsewhere: [] }))
      s.expect(Locator.text('This page did not sign in with a sign-in link, so it holds no browser session to end.')).toExist()
      s.expect(action('sign-out')).toBeAbsent()
    }),
  )

  it.effect('a refused revoke shows the server’s reason and its recovery path, and keeps the button', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session()], current, elsewhere: [] }))
      s.click(action('sign-out'))
      s.resolve(AskSignOut, SessionsMessage.SignOut({ id: current }))
      s.expectHas(RevokeSession.make({ id: current }))
      s.resolve(
        RevokeSession,
        SessionsMessage.Failed({ message: 'this page may not end browser sessions; sign in as the owner, or end it with `notre web revoke <id>`.' }),
      )
      s.expect(HtmlLocator.role('alert')).toHaveText('this page may not end browser sessions; sign in as the owner, or end it with `notre web revoke <id>`.')
      s.expect(action('sign-out')).toExist()
    }),
  )

  it.effect('a device with a passkey says so and when it last recovered, and loses the passkey alone behind a confirmation', () =>
    Effect.gen(function* () {
      const phone = session({ id: other.id, paired: true, passkey: { savedAt: start, lastRecoveredAt: start + day, synced: true } })
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), phone], current, elsewhere: [] }))
      s.expect(Locator.text('synced passkey, recovered 2025-06-16 15:06')).toExist()

      s.click(action('remove-passkey'))
      s.expectExact(AskRemovePasskey.make({ id: phone.id, name: 'Safari on iPhone' }))
      s.resolve(AskRemovePasskey, SessionsMessage.RemovePasskey({ id: phone.id }))
      s.expectHas(RemovePasskey.make({ id: phone.id }))
      s.resolve(RemovePasskey, SessionsMessage.PasskeyChanged())
      s.expectHas(LoadSessions.make())
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session(), session({ id: phone.id, paired: true })], current, elsewhere: [] }))
      s.expect(action('remove-passkey')).toBeAbsent()
      s.expect(Locator.attr('data-session', phone.id)).toExist()
    }),
  )
})
