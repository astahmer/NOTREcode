import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { CallerSession, type CallerSessionShape, withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { type WebAuthPluginOptions, webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { webSignIn, webRedeem, webRevoke, webSessions } from '../src/contracts.ts'

const owner = human('owner')
const start = 1_000_000
const hour = 60 * 60 * 1000
const day = 24 * hour
const tailnetOrigin = 'https://mac.tail0000.ts.net'

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

const pair = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const minted = yield* kernel.invoke(webSignIn, { origin: tailnetOrigin, device: true }).pipe(withInvocation(owner))
    return yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser' })
  })

/** The browser session a call arrives on, as the transport proves it: `login` is that session's `web.sessions` id. */
const arrivingOn = (login: string): CallerSessionShape => ({
  source: {},
  connection: undefined,
  check: () => Effect.succeed({ participant: owner.participant, scope: {}, owner: true, grant: undefined, login }),
})

/** A device link minted from the browser session `from` for another origin, opened there. */
const carry = (kernel: KernelShape, from: string) =>
  Effect.gen(function* () {
    const minted = yield* kernel
      .invoke(webSignIn, { origin: 'http://100.101.102.103:7340', device: true })
      .pipe(withInvocation(owner), Effect.provideService(CallerSession, arrivingOn(from)))
    return yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser' })
  })

const scenario = (
  title: string,
  body: (kernel: KernelShape, credentials: Effect.Success<ReturnType<typeof WebSessions.fromSql>>) => Effect.Effect<void, unknown>,
  options: WebAuthPluginOptions = {},
) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin(options)])
        const credentials = yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient })
        yield* body(kernel, credentials)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('paired device', () => {
  scenario('a paired phone left in a pocket overnight is still signed in', (kernel, credentials) =>
    Effect.gen(function* () {
      const paired = yield* pair(kernel)
      assert.isTrue(Option.isSome(yield* credentials(paired.token)))
      yield* TestClock.adjust('20 hours')
      assert.isTrue(Option.isSome(yield* credentials(paired.token)), 'a paired device has no idle window of hours')
    }),
  )

  scenario('a paired phone used now and then stays signed in past the browser-session maximum', (kernel, credentials) =>
    Effect.gen(function* () {
      const paired = yield* pair(kernel)
      for (let week = 0; week < 20; week++) {
        yield* TestClock.adjust('6 days')
        assert.isTrue(Option.isSome(yield* credentials(paired.token)), `still paired in week ${String(week + 1)}`)
      }
      const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))
      const row = listed.sessions.find(session => session.id === paired.sessionId)
      assert.isTrue(row?.paired, 'the list marks it as a paired device')
      assert.isUndefined(row?.idleAt, 'a paired device shows no idle deadline')
      assert.isTrue((row?.expiresAt ?? 0) > start + 120 * day + 80 * day, 'each use slides the expiry forward')
    }),
  )

  scenario('a paired phone unused for longer than its lifetime is refused, and a revoke ends it at once', (kernel, credentials) =>
    Effect.gen(function* () {
      const forgotten = yield* pair(kernel)
      yield* TestClock.adjust('91 days')
      assert.isTrue(Option.isNone(yield* credentials(forgotten.token)), 'ninety days without a use ends the pairing')

      const revoked = yield* pair(kernel)
      yield* kernel.invoke(webRevoke, { id: revoked.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.isTrue(Option.isNone(yield* credentials(revoked.token)), 'a revoked device is refused on its next call')
    }),
  )

  scenario('a plain login link still makes an ordinary browser session with the idle window', (kernel, credentials) =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: tailnetOrigin }).pipe(withInvocation(owner))
      const browser = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7' })
      yield* TestClock.adjust('9 hours')
      assert.isTrue(Option.isNone(yield* credentials(browser.token)))
    }),
  )

  scenario('a sign-in a paired phone carried to another origin ends with the phone, whichever of the two is revoked', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* pair(kernel)
      const carried = yield* carry(kernel, phone.sessionId)
      yield* kernel.invoke(webRevoke, { id: phone.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.isTrue(Option.isNone(yield* credentials(carried.token)), 'revoking the phone ends what it carried')

      const again = yield* pair(kernel)
      const carriedAgain = yield* carry(kernel, again.sessionId)
      yield* kernel.invoke(webRevoke, { id: carriedAgain.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.isTrue(Option.isNone(yield* credentials(again.token)), 'revoking the carried sign-in ends the phone too')
    }),
  )

  scenario('a token signed in on one origin is refused on another', (kernel, credentials) =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: tailnetOrigin, device: true }).pipe(withInvocation(owner))
      const phone = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', host: 'mac.tail0000.ts.net' })
      assert.isTrue(Option.isSome(yield* credentials(phone.token, { host: 'MAC.tail0000.ts.net' })), 'the origin it signed in on')
      assert.isTrue(Option.isNone(yield* credentials(phone.token, { host: '192.168.1.44:7340' })), 'a token copied to another origin')
    }),
  )

  scenario('a code presented on a host it was not minted for matches nothing and stays usable on its own origin', kernel =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: tailnetOrigin, device: true }).pipe(withInvocation(owner))
      const rebound = yield* Effect.exit(kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.9', host: 'rebound.example:7340' }))
      assert.isTrue(rebound._tag === 'Failure', 'a page that rebinds its own name to this server cannot redeem')
      const phone = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', host: 'mac.tail0000.ts.net' })
      assert.isString(phone.token, 'the refused attempt did not spend the code')
    }),
  )

  scenario('carrying a paired phone to the same origin twice keeps one sign-in there', (kernel, credentials) =>
    Effect.gen(function* () {
      const phone = yield* pair(kernel)
      const first = yield* carry(kernel, phone.sessionId)
      const second = yield* carry(kernel, phone.sessionId)
      assert.isTrue(Option.isNone(yield* credentials(first.token)), 'the earlier carry to that origin ends')
      assert.isTrue(Option.isSome(yield* credentials(second.token)), 'the latest carry holds')
      assert.isTrue(Option.isSome(yield* credentials(phone.token)), 'the phone itself stays paired')
    }),
  )

  scenario('a desktop browser that pairs a phone is not signed out with it', (kernel, credentials) =>
    Effect.gen(function* () {
      const minted = yield* kernel.invoke(webSignIn, { origin: tailnetOrigin }).pipe(withInvocation(owner))
      const desktop = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.2' })
      const phone = yield* carry(kernel, desktop.sessionId)
      yield* kernel.invoke(webRevoke, { id: phone.sessionId, confirm: true }).pipe(withInvocation(owner))
      assert.isTrue(Option.isSome(yield* credentials(desktop.token)), 'a lost phone never takes the desktop with it')
    }),
  )

  scenario(
    'a phone paired over plain-HTTP Wi-Fi gets an ordinary browser session and a warning, never a 90-day credential in the clear',
    (kernel, credentials) =>
      Effect.gen(function* () {
        const minted = yield* kernel.invoke(webSignIn, { origin: 'http://192.168.1.44:7340', device: true }).pipe(withInvocation(owner))
        assert.isTrue(
          minted.warnings.some(warning => warning.includes('not paired')),
          'the pair screen says why this phone will still sign out',
        )
        const phone = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '192.168.1.60' })
        yield* TestClock.adjust('9 hours')
        assert.isTrue(Option.isNone(yield* credentials(phone.token)), 'a token sent in the clear keeps the idle window')
      }),
    { allowInsecureOrigins: ['192.168.1.44:7340'] },
  )

  it.effect('lowering deviceDays shortens the phones already paired, not only the next ones', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(start)
      const { unused, used } = yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin({})])
        const unused = yield* pair(kernel)
        const used = yield* pair(kernel)

        return { unused, used }
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))

      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin({ deviceDays: 7 })])
        const credentials = yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient, deviceDays: 7 })
        yield* TestClock.adjust('3 days')
        assert.isTrue(Option.isSome(yield* credentials(used.token)))
        yield* TestClock.adjust('5 days')
        assert.isTrue(Option.isNone(yield* credentials(unused.token)), 'eight days unused is past the lowered seven')
        assert.isTrue(Option.isSome(yield* credentials(used.token)), 'a phone used three days ago still holds')

        const listed = yield* kernel.invoke(webSessions, {}).pipe(withInvocation(owner))
        const row = listed.sessions.find(session => session.id === used.sessionId)
        assert.isTrue((row?.expiresAt ?? Infinity) <= start + 8 * day + 7 * day, 'the listed end follows the lowered lifetime')
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
