import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Option, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'
import { webExtend, webSignIn, webRedeem } from '../src/contracts.ts'
import { resolveWebAuthOptions, WebAuthOptions } from '../src/settings.ts'

describe('web app session defaults', () => {
  it.effect('ends idle sessions and holds extensions beyond seven days', () =>
    Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(WebAuthOptions)({})
      const settings = resolveWebAuthOptions(decoded)
      assert.strictEqual(settings.sessionDays, 7)
      assert.strictEqual(settings.sessionMaxDays, 7)
      assert.strictEqual(settings.sessionIdleHours, 8)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-app.db')
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        const kernel = yield* makeKernel([webAuthPlugin()])
        const sql = yield* SqlClient.SqlClient
        const credentials = yield* WebSessions.fromSql({ sql, idleHours: decoded.sessionIdleHours })
        const alice = human('alice')
        const minted = yield* kernel.invoke(webSignIn, { origin: 'http://localhost:3000' }).pipe(withInvocation(alice))
        const code = minted.link.split('#login=')[1] ?? ''
        const session = yield* kernel.invoke(webRedeem, { code, address: '203.0.113.9', userAgent: 'test-browser' })
        const held = yield* Effect.flip(kernel.invoke(webExtend, { id: session.sessionId, days: 8 }).pipe(withInvocation(alice)))
        assert.strictEqual(held._tag, 'ApprovalRequired')
        yield* TestClock.adjust('481 minutes')
        assert.isTrue(Option.isNone(yield* credentials(session.token)))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
