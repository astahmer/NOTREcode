import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { webExtend, webSignIn, webRedeem, webSessions } from '../src/contracts.ts'
import { resolveWebAuthOptions } from '../src/settings.ts'

/**
 * The idle window (VISION V284): a browser session that nobody used for `sessionIdleHours` is signed out, so a laptop
 * left on a train stops being a door. Unset, the window is the shipped default of 8 hours.
 */

/** Alice is the person who mints a login link; the browser redeems it, so its session answers as her. */
const alice = human('alice')
const start = 1_000_000
const localOrigin = 'http://localhost:3000'
const day = 24 * 60 * 60 * 1000
const hour = 60 * 60 * 1000

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
})

const codeOf = (link: string): string => {
  const marker = '#login='
  const at = link.indexOf(marker)
  return at === -1 ? '' : link.slice(at + marker.length)
}

const login = (kernel: KernelShape, sessionDays?: number) =>
  kernel.invoke(webSignIn, sessionDays === undefined ? { origin: localOrigin } : { origin: localOrigin, sessionDays }).pipe(withInvocation(alice))

const redeem = (kernel: KernelShape, code: string) => kernel.invoke(webRedeem, { code, address: '203.0.113.9', userAgent: 'test-browser' })

const listed = (kernel: KernelShape) => kernel.invoke(webSessions, {}).pipe(withInvocation(alice))

const extend = (kernel: KernelShape, id: string, days: number) => kernel.invoke(webExtend, { id, days }).pipe(withInvocation(alice))

interface Harness {
  readonly kernel: KernelShape
  readonly credentials: Effect.Success<ReturnType<typeof WebSessions.fromSql>>
}

const scenario = (title: string, body: (harness: Harness) => Effect.Effect<void, unknown>, options: WebAuthPluginOptions = {}) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin(options)])
        const sql = yield* SqlClient.SqlClient
        // The host wires the same idle window into the resolver the transport asks (`src/builtin.ts`).
        const credentials = yield* WebSessions.fromSql({ sql, idleHours: resolveWebAuthOptions(options).sessionIdleHours })
        yield* body({ kernel, credentials })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

const browserSession = (kernel: KernelShape, sessionDays?: number) => Effect.flatMap(login(kernel, sessionDays), minted => redeem(kernel, codeOf(minted.link)))

describe('web app idle sessions', () => {
  scenario(
    'a session idle past the window is refused, and stays listed with the moment it went idle',
    ({ kernel, credentials }) =>
      Effect.gen(function* () {
        const redeemed = yield* browserSession(kernel)
        const resolved = Option.getOrThrow(yield* credentials(redeemed.token))
        assert.strictEqual((yield* listed(kernel)).sessions[0]?.lastSeenAt, start, 'the resolver recorded the first call')

        yield* TestClock.adjust('481 minutes')
        assert.isTrue(Option.isNone(yield* credentials(redeemed.token)), 'a token idle past the window resolves to nothing')

        const recheck = resolved.recheck
        if (recheck === undefined) throw new Error('a resolved session rechecks its row on every call')
        const refused = yield* Effect.flip(recheck)
        assert.strictEqual(refused._tag, 'Unauthenticated', 'the connection the session opened is refused on its next call')
        const reason = refused._tag === 'Unauthenticated' ? refused.reason : ''
        assert.include(reason, 'signed out after 8 hours idle')
        assert.include(reason, 'notre web sign-in')

        const sessions = (yield* listed(kernel)).sessions
        assert.strictEqual(sessions.length, 1, 'an idle session stays listed until a sweep ends it')
        assert.strictEqual(sessions[0]?.revokedAt, null, 'nothing ended it yet')
        assert.strictEqual(sessions[0]?.lastSeenAt, start)
        assert.strictEqual(sessions[0]?.idleAt, start + 8 * hour, 'the list shows when it went idle')
      }),
    { sessionIdleHours: 8 },
  )

  scenario(
    'a session used inside the window keeps working, and each call moves its idle moment',
    ({ kernel, credentials }) =>
      Effect.gen(function* () {
        const redeemed = yield* browserSession(kernel)
        assert.isTrue(Option.isSome(yield* credentials(redeemed.token)))

        yield* TestClock.adjust('479 minutes')
        assert.isTrue(Option.isSome(yield* credentials(redeemed.token)), 'inside the window the session still resolves')

        const session = (yield* listed(kernel)).sessions[0]
        assert.strictEqual(session?.lastSeenAt, start + 479 * 60_000, 'the resolver bumped last seen')
        assert.strictEqual(session?.idleAt, start + 479 * 60_000 + 8 * hour)

        yield* TestClock.adjust('3 minutes')
        assert.isTrue(Option.isSome(yield* credentials(redeemed.token)), 'a used session never goes idle')
      }),
    { sessionIdleHours: 8 },
  )

  scenario(
    'a session nobody ever used goes idle from its creation',
    ({ kernel, credentials }) =>
      Effect.gen(function* () {
        const redeemed = yield* browserSession(kernel)
        yield* TestClock.adjust('481 minutes')
        assert.isTrue(Option.isNone(yield* credentials(redeemed.token)))
        assert.strictEqual((yield* listed(kernel)).sessions[0]?.idleAt, start + 8 * hour)
      }),
    { sessionIdleHours: 8 },
  )

  scenario('no configured idle window: the 8-hour default signs an untouched session out, and the list names when', ({ kernel, credentials }) =>
    Effect.gen(function* () {
      const redeemed = yield* browserSession(kernel)
      assert.strictEqual((yield* listed(kernel)).sessions[0]?.idleAt, start + 8 * hour, 'unset means the default window')
      yield* TestClock.adjust('481 minutes')
      assert.isTrue(Option.isNone(yield* credentials(redeemed.token)), 'past the default window the session is refused')
    }),
  )

  scenario(
    'web.extend still respects sessionMaxDays with an idle window configured',
    ({ kernel }) =>
      Effect.gen(function* () {
        const redeemed = yield* browserSession(kernel, 1)
        const extended = yield* extend(kernel, redeemed.sessionId, 7)
        assert.strictEqual(extended.expiresAt, start + 7 * day)

        yield* TestClock.adjust('3 days')
        const asked = yield* Effect.flip(extend(kernel, redeemed.sessionId, 30))
        assert.strictEqual(asked._tag, 'ApprovalRequired', `got ${asked._tag}`)
        assert.include(asked._tag === 'ApprovalRequired' ? asked.reason : '', 'sessionMaxDays')
      }),
    { sessionIdleHours: 8 },
  )
})
