import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { webAuthPlugin, WebSessions, webLogin, webRedeem, webRevoke, webSessions } from '../src/index.ts'

const owner = human('owner')
const start = 1_000_000
const hour = 60 * 60 * 1000
const day = 24 * hour
const tailnetOrigin = 'https://mac.tail0000.ts.net'

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

const pair = (kernel: KernelShape) =>
  Effect.gen(function* () {
    const minted = yield* kernel.invoke(webLogin, { origin: tailnetOrigin, device: true }).pipe(withInvocation(owner))
    return yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser' })
  })

const scenario = (
  title: string,
  body: (kernel: KernelShape, credentials: Effect.Success<ReturnType<typeof WebSessions.fromSql>>) => Effect.Effect<void, unknown>,
) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(start)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin({})])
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
      const minted = yield* kernel.invoke(webLogin, { origin: tailnetOrigin }).pipe(withInvocation(owner))
      const browser = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7' })
      yield* TestClock.adjust('9 hours')
      assert.isTrue(Option.isNone(yield* credentials(browser.token)))
    }),
  )
})
