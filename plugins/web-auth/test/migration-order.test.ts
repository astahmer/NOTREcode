import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { migrate } from '@notrecode/storage'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Option, Path } from 'effect'
import { SqlClient } from 'effect/sql'
import { TestClock } from 'effect/testing'
import { migrationLedger, migrations } from '../src/store.ts'
import { webLogin, webRedeem } from '../src/contracts.ts'
import { webAuthPlugin } from '../src/plugin.ts'
import { WebSessions } from '../src/resolver.ts'

/**
 * Upstream's `005-web-devices` reached this fork after its own `006` and `007` had run on a live home. The runner
 * applies every id it has not recorded, whatever its place in the list, so such a home must still gain `device_days`
 * on its next boot, and a paired device must work there as on a fresh home.
 */

const owner = human('owner')

const columnsOf = (table: string) =>
  Effect.flatMap(Effect.service(SqlClient.SqlClient), sql =>
    Effect.map(sql<{ readonly name: string }>`SELECT name FROM pragma_table_info(${table})`, rows => rows.map(row => row.name)),
  )

const codeOf = (link: string): string => link.slice(link.indexOf('#login=') + '#login='.length)

describe('web-auth migrations', () => {
  it.effect('a database already at 006 and 007 without 005-web-devices gains device_days on the next boot', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const filename = path.join(yield* fs.makeTempDirectoryScoped(), 'web-auth.db')
      yield* TestClock.setTime(1_000_000)
      yield* Effect.gen(function* () {
        // The live home's ledger: every migration of this fork, upstream's device one missing.
        const live = migrations.filter(migration => migration.id !== '005-web-devices')
        assert.includeMembers(
          live.map(migration => migration.id),
          ['005-web-guest-joins', '006-web-guest-removal', '007-web-access-request-role'],
        )
        yield* migrate({ plugin: migrationLedger, migrations: live })
        assert.notInclude(yield* columnsOf('web_sessions'), 'device_days')

        const kernel = yield* makeKernel([webAuthPlugin({})])
        assert.includeMembers(yield* columnsOf('web_logins'), ['device_days', 'approval', 'sharer', 'thread'])
        assert.includeMembers(yield* columnsOf('web_sessions'), ['device_days', 'browser_hash', 'removed_at'])
        assert.includeMembers(yield* columnsOf('web_access_requests'), ['role', 'thread', 'ceiling'])

        // The added column carries a paired device: its session outlives the browser idle window.
        const minted = yield* kernel.invoke(webLogin, { origin: 'https://mac.tail0000.ts.net', device: true }).pipe(withInvocation(owner))
        const paired = yield* kernel.invoke(webRedeem, { code: codeOf(minted.link), address: '100.64.0.7', userAgent: 'phone-browser' })
        const credentials = yield* WebSessions.fromSql({ sql: yield* SqlClient.SqlClient })
        yield* TestClock.adjust('20 hours')
        assert.isTrue(Option.isSome(yield* credentials(paired.token)))
      }).pipe(Effect.provide(SqlitePlatform.node({ filename })))
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  )
})
