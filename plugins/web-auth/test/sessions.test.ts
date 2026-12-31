import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { contribute } from '@notrecode/kernel/contribution'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { webExtend, webSignIn, webPublicOrigin, webRedeem, webRevoke, webSessions } from '../src/contracts.ts'

/** Alice is the person who mints a login link; the browser redeems it, so its session answers as her. */
const alice = human('alice')
const start = 1_000_000
const invalidHintMarker = 'notre web sign-in'
const localOrigin = 'http://localhost:3000'
const day = 24 * 60 * 60 * 1000

/** The one session this installation holds, by the id `web.sessions` lists: an extension names it. */
const soleSessionId = (kernel: KernelShape) =>
  kernel.invoke(webSessions, {}).pipe(
    withInvocation(alice),
    Effect.map(listed => listed.sessions[0]?.id ?? ''),
  )

const extend = (kernel: KernelShape, id: string, days: number) => kernel.invoke(webExtend, { id, days }).pipe(withInvocation(alice))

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

interface LoginInput {
  readonly origin?: string
  readonly ttlSeconds?: number
  readonly sessionDays?: number
}

const login = (kernel: KernelShape, input: LoginInput = {}) => kernel.invoke(webSignIn, { origin: localOrigin, ...input }).pipe(withInvocation(alice))

/** A login with no origin input: the plugin falls back to the address the host reported (or fails). */
const loginWithoutOrigin = (kernel: KernelShape) => kernel.invoke(webSignIn, {}).pipe(withInvocation(alice))

const redeem = (kernel: KernelShape, code: string, address = '203.0.113.9') => kernel.invoke(webRedeem, { code, address, userAgent: 'test-browser' })

interface Harness {
  readonly kernel: KernelShape
  readonly credentials: Effect.Success<ReturnType<typeof WebSessions.fromSql>>
  readonly sql: SqlClient.SqlClient
}

const scenario = (title: string, body: (harness: Harness) => Effect.Effect<void, unknown>, options: WebAuthPluginOptions = {}) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin(options)])
        const sql = yield* SqlClient.SqlClient
        const credentials = yield* WebSessions.fromSql({ sql })
        yield* body({ kernel, credentials, sql })
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('web app sessions', () => {
  it.effect('with no origin asked, a link follows the public origin: the setting, then a running public URL over it', () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      const publicUrl = 'https://box-a.tail0000.ts.net:8443'
      // What the tunnel plugin contributes while it runs.
      const tunnel = definePlugin({
        id: 'tunnel-fixture',
        version: '1.0.0',
        setup: Effect.succeed([contribute(webPublicOrigin).finalize({ name: 'tunnel', map: () => Effect.succeed({ origin: publicUrl }) })]),
      })
      yield* Effect.gen(function* () {
        const configured = yield* makeKernel([webAuthPlugin({ publicUrl: 'https://studio.example.com/' })])
        assert.deepStrictEqual(yield* configured.invoke(webPublicOrigin, {}), { origin: 'https://studio.example.com' })
        assert.isTrue((yield* loginWithoutOrigin(configured)).link.startsWith('https://studio.example.com/#login='))
        const tunnelled = yield* makeKernel([webAuthPlugin({ publicUrl: 'https://studio.example.com/' }), tunnel])
        assert.isTrue((yield* loginWithoutOrigin(tunnelled)).link.startsWith(`${publicUrl}/#login=`), 'a running public URL wins')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

  scenario('a login link redeems once, as the participant who minted it, and expires after ten minutes', ({ kernel }) =>
    Effect.gen(function* () {
      const minted = yield* login(kernel)
      assert.match(minted.link, /^http:\/\/localhost:3000\/#login=[A-Za-z0-9_-]{43}$/)
      assert.include(minted.qr, '█', 'the link comes with a terminal QR code')
      assert.strictEqual(minted.expiresAt, start + 600_000)

      const code = codeOf(minted.link)
      const redeemed = yield* redeem(kernel, code)
      assert.match(redeemed.token, /^mws_[A-Za-z0-9_-]{43}$/)
      assert.deepStrictEqual(redeemed.participant, { id: 'alice', kind: 'human' })
      assert.strictEqual(redeemed.expiresAt, start + 7 * 24 * 60 * 60 * 1000)

      const replayed = yield* Effect.flip(redeem(kernel, code))
      assert.strictEqual(replayed._tag, 'WebFailure')
      if (replayed._tag !== 'WebFailure') return
      assert.include(replayed.hint, invalidHintMarker)

      const later = yield* login(kernel)
      yield* TestClock.adjust('601 seconds')
      const expired = yield* Effect.flip(redeem(kernel, codeOf(later.link)))
      assert.strictEqual(expired._tag, 'WebFailure')
      if (expired._tag !== 'WebFailure') return
      assert.strictEqual(expired.message, replayed.message, 'unknown, used and expired codes are one message: no oracle')
      assert.strictEqual(expired.hint, replayed.hint)
    }),
  )

  scenario('the session lists without its token, and a revoke ends it on the next call', ({ kernel, credentials }) =>
    Effect.gen(function* () {
      const redeemed = yield* redeem(kernel, codeOf((yield* login(kernel)).link))
      const found = yield* credentials(redeemed.token)
      assert.isTrue(Option.isSome(found))
      const authenticated = Option.getOrThrow(found)
      assert.deepStrictEqual(authenticated.participant, { id: 'alice', kind: 'human' })
      assert.isTrue(Option.isNone(yield* credentials('mws_unknown')), 'an unknown token is no session')

      const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))
      assert.strictEqual(listed.sessions.length, 1)
      assert.strictEqual(listed.sessions[0]?.id.length, 22)
      assert.strictEqual(listed.sessions[0]?.userAgent, 'test-browser')
      assert.strictEqual(listed.sessions[0]?.address, '203.0.113.9')
      assert.notStrictEqual(listed.sessions[0]?.lastSeenAt, null, 'the resolver recorded the last use')
      assert.notInclude(JSON.stringify(listed), redeemed.token)
      assert.strictEqual(authenticated.login, listed.sessions[0]?.id, 'the credential names its login, so clients.revoke can end it')

      const revoked = yield* kernel.invoke(webRevoke, { id: listed.sessions[0]?.id ?? '', confirm: true }).pipe(withInvocation(alice))
      assert.strictEqual(revoked.revokedAt, start)
      assert.isTrue(Option.isNone(yield* credentials(redeemed.token)), 'a revoked session resolves to nothing')
      const recheck = authenticated.recheck
      if (recheck === undefined) throw new Error('a resolved session rechecks its row on every call')
      const refused = yield* Effect.flip(recheck)
      assert.strictEqual(refused._tag, 'Unauthenticated', 'a live connection rechecks and is refused on its next call')

      const ended = yield* Effect.flip(extend(kernel, listed.sessions[0]?.id ?? '', 7))
      assert.strictEqual(ended._tag, 'WebFailure', 'a revoked session cannot be extended back to life')

      const after = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(after.sessions, [], 'a revoked session is no longer listed by default')
      const all = yield* kernel.invoke(webSessions, { includeRevoked: true }).pipe(withInvocation(alice))
      assert.strictEqual(all.sessions.length, 1)
    }),
  )

  scenario('the redeem answers its own session id, which ends that session and no other', ({ kernel, credentials }) =>
    Effect.gen(function* () {
      const mine = yield* redeem(kernel, codeOf((yield* login(kernel)).link))
      assert.match(mine.sessionId, /^[A-Za-z0-9_-]{22}$/, 'the page learns which row is its own')
      const theirs = yield* redeem(kernel, codeOf((yield* login(kernel)).link))
      assert.notStrictEqual(theirs.sessionId, mine.sessionId, 'each browser gets its own id')
      assert.notInclude(mine.sessionId, 'mws_', 'the id is the row id, never the token')
      assert.notInclude(theirs.sessionId, theirs.token, 'nor is it built from one')

      const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))
      assert.deepStrictEqual(listed.sessions.map(session => session.id).sort(), [mine.sessionId, theirs.sessionId].sort())

      const revoked = yield* kernel.invoke(webRevoke, { id: mine.sessionId, confirm: true }).pipe(withInvocation(alice))
      assert.strictEqual(revoked.id, mine.sessionId)
      assert.isTrue(Option.isNone(yield* credentials(mine.token)), 'the page that asked ends')
      assert.isTrue(Option.isSome(yield* credentials(theirs.token)), 'the other browser keeps its session')
    }),
  )

  scenario('a session expires after sessionDays', ({ kernel, credentials }) =>
    Effect.gen(function* () {
      const redeemed = yield* redeem(kernel, codeOf((yield* login(kernel, { sessionDays: 1 })).link))
      assert.isTrue(Option.isSome(yield* credentials(redeemed.token)))
      yield* TestClock.adjust('2 days')
      assert.isTrue(Option.isNone(yield* credentials(redeemed.token)), 'a session past its expiry resolves to nothing')
    }),
  )

  scenario('an extension moves the expiry, and past sessionMaxDays it asks a person first', ({ kernel, credentials }) =>
    Effect.gen(function* () {
      const redeemed = yield* redeem(kernel, codeOf((yield* login(kernel, { sessionDays: 1 })).link))
      const id = yield* soleSessionId(kernel)

      const extended = yield* extend(kernel, id, 7)
      assert.strictEqual(extended.expiresAt, start + 7 * day, 'the expiry moved to a week from now')
      assert.isTrue(Option.isSome(yield* credentials(redeemed.token)), 'the same browser token still resolves, longer')
      assert.strictEqual((yield* kernel.invoke(webSessions, {}).pipe(withInvocation(alice))).sessions[0]?.expiresAt, start + 7 * day)

      yield* TestClock.adjust('3 days')
      const later = yield* extend(kernel, id, 1)
      assert.strictEqual(later.expiresAt, start + 7 * day, 'an extension never moves an expiry backwards')

      // The default ceiling is `sessionDays` (30 days) from creation: a longer life is the owner's decision, not an agent's.
      const asked = yield* Effect.flip(extend(kernel, id, 30))
      assert.strictEqual(asked._tag, 'ApprovalRequired', `got ${asked._tag}`)
      assert.include(asked._tag === 'ApprovalRequired' ? asked.reason : '', 'sessionMaxDays')
    }),
  )

  scenario(
    'a configured sessionMaxDays is the ceiling an extension may reach without an approval',
    ({ kernel }) =>
      Effect.gen(function* () {
        const redeemed = yield* redeem(kernel, codeOf((yield* login(kernel, { sessionDays: 1 })).link))
        const id = yield* soleSessionId(kernel)
        const extended = yield* extend(kernel, id, 90)
        assert.strictEqual(extended.expiresAt, start + 90 * day, 'a ceiling of 120 days allows 90 without asking')
        assert.strictEqual(redeemed.expiresAt, start + day)
      }),
    { sessionMaxDays: 120 },
  )

  scenario('a participant cannot extend another participant’s session', ({ kernel, sql }) =>
    Effect.gen(function* () {
      const bob = human('bob')
      const minted = yield* kernel.invoke(webSignIn, { origin: localOrigin, sessionDays: 1 }).pipe(withInvocation(bob))
      const bobs = yield* redeem(kernel, codeOf(minted.link))

      const refused = yield* Effect.flip(extend(kernel, bobs.sessionId, 7))
      assert.strictEqual(refused._tag, 'WebFailure', `got ${refused._tag}`)
      if (refused._tag !== 'WebFailure') return
      assert.include(refused.hint, 'notre web sessions')
      const rows = yield* sql<{ readonly expires_at: number }>`SELECT expires_at FROM web_sessions WHERE id = ${bobs.sessionId}`
      assert.strictEqual(rows[0]?.expires_at, start + day, 'bob’s session keeps its expiry')

      const own = yield* kernel.invoke(webExtend, { id: bobs.sessionId, days: 7 }).pipe(withInvocation(bob))
      assert.strictEqual(own.expiresAt, start + 7 * day, 'bob extends his own session')
    }),
  )

  scenario(
    'the installation owner may extend anyone’s session',
    ({ kernel }) =>
      Effect.gen(function* () {
        const minted = yield* kernel.invoke(webSignIn, { origin: localOrigin, sessionDays: 1 }).pipe(withInvocation(human('bob')))
        const bobs = yield* redeem(kernel, codeOf(minted.link))
        const extended = yield* extend(kernel, bobs.sessionId, 7)
        assert.strictEqual(extended.expiresAt, start + 7 * day)
      }),
    { owner: { participantId: 'alice' } },
  )

  scenario('an expired session cannot extend itself', ({ kernel, credentials, sql }) =>
    Effect.gen(function* () {
      const redeemed = yield* redeem(kernel, codeOf((yield* login(kernel, { sessionDays: 1 })).link))
      const id = yield* soleSessionId(kernel)
      yield* TestClock.adjust('2 days')
      assert.isTrue(Option.isNone(yield* credentials(redeemed.token)), 'the session is past its expiry')

      const refused = yield* Effect.flip(extend(kernel, id, 7))
      assert.strictEqual(refused._tag, 'WebFailure')
      if (refused._tag !== 'WebFailure') return
      assert.include(refused.hint, invalidHintMarker, 'the recovery path is a fresh sign-in link')
      const rows = yield* sql<{ readonly expires_at: number }>`SELECT expires_at FROM web_sessions WHERE id = ${id}`
      assert.strictEqual(rows[0]?.expires_at, start + day, 'nothing moved an ended session’s expiry')
    }),
  )

  scenario('the store holds only the SHA-256 of a code and of a session token', ({ kernel, sql }) =>
    Effect.gen(function* () {
      const minted = yield* login(kernel)
      const redeemed = yield* redeem(kernel, codeOf(minted.link))
      const logins = yield* sql<{ readonly code_hash: string }>`SELECT * FROM web_logins`
      const sessions = yield* sql<{ readonly token_hash: string }>`SELECT * FROM web_sessions`
      assert.match(logins[0]?.code_hash ?? '', /^[0-9a-f]{64}$/)
      assert.match(sessions[0]?.token_hash ?? '', /^[0-9a-f]{64}$/)
      const text = JSON.stringify([logins, sessions])
      assert.notInclude(text, codeOf(minted.link))
      assert.notInclude(text, redeemed.token)
      assert.notInclude(text, redeemed.token.slice('mws_'.length))
    }),
  )

  scenario('the twenty-first failed redeem from one address within a minute is rate limited, and another address is not', ({ kernel }) =>
    Effect.gen(function* () {
      for (let attempt = 1; attempt <= 20; attempt++) {
        const refused = yield* Effect.flip(redeem(kernel, `wrong-code-${String(attempt)}`, '198.51.100.7'))
        assert.strictEqual(refused._tag, 'WebFailure')
        if (refused._tag !== 'WebFailure') return
        assert.notInclude(refused.hint, '429', `attempt ${String(attempt)} is below the limit`)
      }
      const limited = yield* Effect.flip(redeem(kernel, 'wrong-code-21', '198.51.100.7'))
      assert.strictEqual(limited._tag, 'WebFailure')
      if (limited._tag !== 'WebFailure') return
      assert.include(limited.hint, '429', 'the rate limit says how long to wait')

      const other = yield* Effect.flip(redeem(kernel, 'wrong-code-1', '198.51.100.8'))
      assert.strictEqual(other._tag, 'WebFailure')
      if (other._tag !== 'WebFailure') return
      assert.notInclude(other.hint, '429', 'another address has its own window')

      yield* TestClock.adjust('61 seconds')
      const after = yield* Effect.flip(redeem(kernel, 'wrong-code-22', '198.51.100.7'))
      assert.strictEqual(after._tag, 'WebFailure')
      if (after._tag !== 'WebFailure') return
      assert.notInclude(after.hint, '429')
    }),
  )

  scenario('plain http is accepted for loopback and tailnet origins only, unless allowInsecureOrigins names it', ({ kernel }) =>
    Effect.gen(function* () {
      for (const origin of [
        'http://localhost:3000',
        'http://127.0.0.1:3000',
        'http://100.64.0.7:3000',
        'http://worker-a.tail1234.ts.net:3000',
        'https://worker-a.example.com',
      ]) {
        const minted = yield* login(kernel, { origin })
        assert.isTrue(minted.link.startsWith(`${origin}/#login=`), `${origin} is an acceptable origin`)
      }
      const refused = yield* Effect.flip(login(kernel, { origin: 'http://192.168.1.10:3000' }))
      assert.strictEqual(refused._tag, 'WebFailure')
      if (refused._tag !== 'WebFailure') return
      assert.include(refused.hint, 'allowInsecureOrigins')
      assert.include(refused.hint, 'https')
    }),
  )

  scenario(
    'an origin allowInsecureOrigins names mints a link, with the warning bar the page shows',
    ({ kernel }) =>
      Effect.gen(function* () {
        const minted = yield* login(kernel, { origin: 'http://192.168.1.10:3000' })
        assert.isTrue(minted.link.startsWith('http://192.168.1.10:3000/#login='))
        assert.isTrue(
          minted.warnings.some(warning => warning.includes('plain HTTP')),
          minted.warnings.join(' '),
        )
        // The page draws this one warning with its fix (Use Tailscale): it is named apart from the rest.
        assert.isDefined(minted.plainHttp)
        assert.include(minted.warnings, minted.plainHttp)
        const secure = yield* login(kernel, { origin: 'https://box-a.tail0000.ts.net' })
        assert.isUndefined(secure.plainHttp)
      }),
    { allowInsecureOrigins: ['192.168.1.10:3000'] },
  )

  scenario(
    'a wildcard bind address cannot mint a link, and a missing @ui exposure is named in the warnings',
    ({ kernel }) =>
      Effect.gen(function* () {
        const refused = yield* Effect.flip(loginWithoutOrigin(kernel))
        assert.strictEqual(refused._tag, 'WebFailure')
        if (refused._tag !== 'WebFailure') return
        assert.include(refused.hint, 'publicUrl')

        const minted = yield* login(kernel)
        assert.isTrue(
          minted.warnings.some(warning => warning.includes('notre config set server.expose')),
          'a server that does not expose @ui says the command that fixes it',
        )
      }),
    { server: Effect.succeed({ host: '0.0.0.0', port: 8080 }), exposure: Effect.succeed(['@default']) },
  )

  scenario(
    'LAN listening the owner turned on mints the terminal link for this machine, and a Wi-Fi origin with the warning bar',
    ({ kernel }) =>
      Effect.gen(function* () {
        const terminal = yield* loginWithoutOrigin(kernel)
        assert.isTrue(terminal.link.startsWith('http://127.0.0.1:8080/#login='))
        const phone = yield* login(kernel, { origin: 'http://192.168.1.44:8080' })
        assert.isTrue(phone.link.startsWith('http://192.168.1.44:8080/#login='))
        assert.isTrue(
          phone.warnings.some(warning => warning.includes('plain HTTP')),
          phone.warnings.join(' '),
        )
        const elsewhere = yield* Effect.flip(login(kernel, { origin: 'http://203.0.113.9:8080' }))
        assert.strictEqual(elsewhere._tag, 'WebFailure')
      }),
    { server: Effect.succeed({ host: '0.0.0.0', port: 8080, lan: { enabled: true, host: '0.0.0.0' } }) },
  )
})
