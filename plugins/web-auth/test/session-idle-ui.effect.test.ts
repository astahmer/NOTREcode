// @vitest-environment happy-dom
import { HtmlPlay, HtmlScene } from '@effect/ui/html/testing'
import { Locator, TestHost } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { OperationDef, UnaryKind } from '@notrecode/kernel/operation'
import type { TransportClient } from '@notrecode/transport/client'
import { webSessions, WebSession } from '../src/contracts.ts'
import { Effect, Schema, Stream } from 'effect'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Session, LoadSession, SessionMessage, SessionNoDeps } from '../src/ui/sign-out-timer.ts'
import { LoadSessions, SessionsMessage, SessionsNoDeps } from '../src/ui/browsers.ts'

/**
 * The idle window (`plugins.builtin.web-auth.config.sessionIdleHours`) as a person reads it: Settings › Sign-out timer and
 * Settings › Signed-in browsers say a browser ends after N hours without a call, or at its absolute expiry, whichever comes first —
 * with the last activity the window counts from, and which row this device is. The window is never a separate answer:
 * `web.sessions` carries each row's `idleAt`, and the page reads the hours back from the gap between it and the last
 * call, so a session with no window configured still names only its date.
 */

const start = Date.UTC(2026, 10, 29, 9, 0)
const day = 24 * 60 * 60 * 1000
const hour = 60 * 60 * 1000
/** The same formatting the panels use: one moment, in UTC, whatever the reader's timezone. */
const moment = (at: number) => new Date(at).toISOString().slice(0, 16).replace('T', ' ')

/** This page's own session: the id the redeem answered, and the row `web.sessions` returns for it. */
const current = 'Bq3n0nS6h1m2m4z8Kk0Q'

const seen = start + 60_000

const session = (over: Partial<WebSession> = {}): WebSession => ({
  id: current,
  participant: { id: 'alice', kind: 'human' },
  createdAt: start,
  lastSeenAt: seen,
  expiresAt: start + 30 * day,
  revokedAt: null,
  userAgent: 'Mozilla/5.0 (iPhone) Safari/605.1',
  address: '203.0.113.9',
  paired: false,
  ...over,
})

/** The same list, on an installation that configured an eight-hour window: every lived row carries its `idleAt`. */
const idling = (over: Partial<WebSession> = {}): WebSession => session({ idleAt: seen + 8 * hour, ...over })

const loaded = (id: string, who: string, expiresAt: number, idleHours: number | null = null) =>
  SessionMessage.Loaded(idleHours === null ? { id, who, expiresAt } : { id, who, expiresAt, idle: { hours: idleHours, lastSeenAt: seen } })

/**
 * The page's connection, as a stand-in: `web.sessions` is the one operation these two sections read for the window, and
 * it answers through the contract's own output Schema, so a fixture that drifted from the shape a server sends fails here.
 */
const connection = (sessions: ReadonlyArray<WebSession>) => {
  const calls: Array<{ readonly operation: string }> = []
  const answerOf = <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>): Effect.Effect<O> =>
    Schema.decodeUnknownEffect(operation.output)({ sessions }).pipe(
      Effect.mapError(error => new Error(`${operation.id} answered a shape its contract does not read: ${error.message}`)),
      Effect.orDie,
    )
  const client: TransportClient = {
    participant: { id: 'alice', kind: 'human' },
    invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>) => {
      calls.push({ operation: operation.id })
      return answerOf(operation)
    },
    invokeById: (operation: string) => {
      calls.push({ operation })
      return Schema.decodeUnknownEffect(webSessions.output)({ sessions }).pipe(Effect.orDie)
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

describe('Settings › Sign-out timer on an installation with an idle window', () => {
  it.effect('the section reads the window from its own row, and says the earlier of the two endings', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, loaded(current, 'alice', start + 30 * day, 8))
      s.expect(
        Locator.text(`Signed in as alice. This browser signs out after 8 hours idle, or at ${moment(start + 30 * day)} UTC, whichever comes first.`),
      ).toExist()
      s.expect(Locator.text(`Last activity from this browser: ${moment(seen)} UTC.`)).toExist()
    }),
  )

  it.effect('an installation that configured no window leaves the date alone, and never claims hours it did not read', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionNoDeps, {})
      s.resolve(LoadSession, loaded(current, 'alice', start + 30 * day))
      s.expect(Locator.text(`Signed in as alice. This browser signs out at ${moment(start + 30 * day)} UTC.`))
        .toExist()
        .expect(Locator.text('idle', { exact: false }))
        .toBeAbsent()
    }),
  )

  it.effect('the command turns `web.sessions` into the hours and the last call this browser made', () =>
    Effect.gen(function* () {
      globalThis.localStorage?.setItem(
        'notrecode.session',
        JSON.stringify({ token: 'mws-token', sessionId: current, participant: { id: 'alice', kind: 'human' }, expiresAt: start + 30 * day }),
      )
      const answered = connection([idling()])
      const play = yield* HtmlPlay.make(Session, {}).pipe(Effect.provide(TestHost.layer()), Effect.provideService(KernelClient, answered.client))
      yield* play
        .expect(Locator.text(`Signed in as alice. This browser signs out after 8 hours idle, or at ${moment(start + 30 * day)} UTC, whichever comes first.`))
        .toExist()
      yield* play.expect(Locator.text(`Last activity from this browser: ${moment(seen)} UTC.`)).toExist()
      assert.deepStrictEqual(answered.calls, [{ operation: webSessions.id }], 'one read of the sessions list, for the row this browser signed in with')
      globalThis.localStorage?.clear()
    }),
  )
})

describe('Settings › Signed-in browsers on an installation with an idle window', () => {
  it.effect('each row says when idleness closes it, when it was last used, and which one this device is', () =>
    Effect.gen(function* () {
      const other = idling({ id: 'Zt7Qq0m2n4p6r8s0u2w4Y', lastSeenAt: seen + 5 * hour, idleAt: seen + 13 * hour })
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [idling(), other], current, elsewhere: [] }))
      s.expect(Locator.attr('data-session-self', 'true')).toExist()
      s.expect(Locator.text('This device')).toExist()
      s.expect(
        Locator.text(`203.0.113.9 · last activity ${moment(seen)} · ends after 8 hours idle, or at ${moment(start + 30 * day)} UTC, whichever comes first`),
      ).toExist()
      s.expect(
        Locator.text(
          `203.0.113.9 · last activity ${moment(seen + 5 * hour)} · ends after 8 hours idle, or at ${moment(start + 30 * day)} UTC, whichever comes first`,
        ),
      ).toExist()
    }),
  )

  it.effect('a row with no window configured says its date only, and a browser that never called says so', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(SessionsNoDeps, {})
      s.resolve(LoadSessions, SessionsMessage.Loaded({ sessions: [session({ lastSeenAt: null })], current, elsewhere: [] }))
      s.expect(Locator.text(`203.0.113.9 · no activity yet · ends at ${moment(start + 30 * day)} UTC`)).toExist()
    }),
  )
})
