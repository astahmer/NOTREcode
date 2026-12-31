import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, Exit, FileSystem, Option, Path, Scope } from 'effect'
import { SqlClient } from 'effect/sql'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { webSignIn, webRedeem } from '../src/contracts.ts'

/**
 * A database that cannot answer (SQLITE_BUSY past the busy timeout on a loaded machine, a broken file) says nothing
 * about the session: the browser must not read it as signed out, or its page forgets a token that still holds.
 */

const alice = human('alice')

const databaseFile = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path

  return path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
})

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

const browserSession = (kernel: KernelShape) =>
  Effect.flatMap(kernel.invoke(webSignIn, { origin: 'http://localhost:3000' }).pipe(withInvocation(alice)), minted =>
    kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '203.0.113.9', userAgent: 'test-browser' }),
  )

const scenario = (title: string, body: (sql: SqlClient.SqlClient, kernel: KernelShape) => Effect.Effect<void, unknown, Scope.Scope | SqlClient.SqlClient>) =>
  it.effect(title, () =>
    Effect.gen(function* () {
      const filename = yield* databaseFile
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin()])
        yield* body(yield* SqlClient.SqlClient, kernel)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )

describe('web sessions while the database cannot answer', () => {
  scenario('a session whose last-seen write is refused still resolves, and its recheck still holds', (sql, kernel) =>
    Effect.gen(function* () {
      const credentials = yield* WebSessions.fromSql({ sql })
      const redeemed = yield* browserSession(kernel)
      yield* sql`CREATE TRIGGER locked BEFORE UPDATE ON web_sessions BEGIN SELECT RAISE(ABORT, 'database is locked'); END`

      const resolved = yield* credentials(redeemed.token)
      assert.isTrue(Option.isSome(resolved), 'a refused last-seen write is not a refused session')
      const recheck = Option.getOrThrow(resolved).recheck
      assert.isTrue(Exit.isSuccess(yield* Effect.exit(recheck ?? Effect.void)), 'the recheck keeps the connection')
    }),
  )

  scenario('a session whose row cannot be read is never answered as unknown, and its recheck never as revoked', (sql, kernel) =>
    Effect.gen(function* () {
      const credentials = yield* WebSessions.fromSql({ sql })
      const redeemed = yield* browserSession(kernel)
      const recheck = Option.getOrThrow(yield* credentials(redeemed.token)).recheck ?? Effect.void
      yield* sql`ALTER TABLE web_sessions RENAME TO web_sessions_unreadable`

      const resolved = yield* Effect.exit(credentials(redeemed.token))
      assert.isFalse(Exit.isSuccess(resolved) && Option.isNone(resolved.value), 'an unreadable row is not an unknown token')
      assert.isFalse(Exit.isSuccess(resolved) && Option.isSome(resolved.value), 'an unreadable row lets nobody in')
      const again = yield* Effect.exit(recheck)
      assert.isTrue(Exit.isFailure(again), 'the call does not run on a session nobody could read')
      assert.isFalse(
        Exit.isFailure(again) && Option.exists(Exit.findErrorOption(again), error => error._tag === 'Unauthenticated'),
        'the recheck never says the session was revoked',
      )
    }),
  )
})
