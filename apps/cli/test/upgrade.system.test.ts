import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { servedBundle } from '@notrecode/cli-testing/served'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { Effect, FileSystem, Path, Schema } from 'effect'
import { SqlClient } from 'effect/sql'
import { version as cliVersion } from '../src/version.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { recordOutput } from '@notrecode/cli-testing/recording'

const root = new URL('../../../', import.meta.url)

const Check = Schema.fromJsonString(
  Schema.Struct({
    installation: Schema.Struct({ kind: Schema.String }),
    candidate: Schema.Struct({ pending: Schema.Array(Schema.Struct({ plugin: Schema.String, id: Schema.String })) }),
    downgrade: Schema.Boolean,
  }),
)

describe('notre upgrade (built bundle)', () => {
  it.live(
    'previews the migrations a build applies, promotes it through the LKG gate, and refuses a build older than the data',
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const project = yield* path.fromFileUrl(root)
          const tmp = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-upgrade-' })
          const home = path.join(tmp, 'home')
          const elsewhere = path.join(tmp, 'elsewhere')
          yield* fs.makeDirectory(elsewhere, { recursive: true })
          const dist = path.join(tmp, 'dist')
          yield* fs.copy(yield* servedBundle, dist)
          const notre = (...args: ReadonlyArray<string>) => runCliIn({ home, project: elsewhere, args, env: { NOTRECODE_LKG_ROOT: '', NOTRECODE_LKG_ID: '' } })
          assert.isTrue((yield* notre('threads', 'new', 'kept across the upgrade')).success)
          const sql = <A>(use: (client: SqlClient.SqlClient) => Effect.Effect<A, unknown>) =>
            Effect.flatMap(Effect.service(SqlClient.SqlClient), use).pipe(
              Effect.provide(SqlitePlatform.node({ filename: path.join(home, 'data', 'notrecode.sqlite') })),
            )

          // 1. The data misses one migration the build has: the check lists it as pending and changes nothing.
          const [last] = yield* sql(
            client => client<{ plugin: string; id: string }>`SELECT plugin, id FROM _migrations WHERE plugin = 'threads' ORDER BY id DESC LIMIT 1`,
          )
          assert.isDefined(last)
          yield* sql(client => client`DELETE FROM _migrations WHERE plugin = ${last?.plugin ?? ''} AND id = ${last?.id ?? ''}`)
          const check = yield* notre('upgrade', '--check', '--from', dist)
          assert.isTrue(check.success, `${check.output}${check.failure?.message ?? ''}`)
          assert.include(check.stdout, 'installed  source')
          assert.match(check.stdout, /^migrations \d+ pending \(each applied when its plugin first runs\): .*threads\//mu, check.output)
          assert.include(check.stdout, `threads/${last?.id}`)
          const checked = yield* Schema.decodeUnknownEffect(Check)(
            (yield* runCliIn({ home, project: elsewhere, args: ['upgrade', '--check', '--from', dist, '--json'] })).stdout,
          )
          assert.deepInclude(checked.candidate.pending, { plugin: 'threads', id: last?.id ?? '' })
          assert.isFalse(checked.downgrade)
          assert.isFalse(yield* fs.exists(path.join(home, 'lkg', 'current')), 'a check promotes nothing')
          yield* sql(client => client`INSERT INTO _migrations (plugin, id, applied_at) VALUES (${last?.plugin ?? ''}, ${last?.id ?? ''}, 0)`)

          // 2. Without --check the build goes through the LKG gate and becomes current.
          const applied = yield* notre('upgrade', '--from', dist)
          assert.isTrue(applied.success, `${applied.output}${applied.failure?.message ?? ''}`)
          assert.match(
            applied.stdout,
            new RegExp(`^promoted ${cliVersion}-[0-9a-f]{12} \\(notre ${cliVersion}\\) · boots ✓ {2}ops ✓ {2}storage ✓ {2}serve ✓ {2}migrations ✓$`, 'mu'),
          )
          assert.notInclude(applied.stderr, `threads/${last?.id}`, 'the migration is applied again, so it is no longer pending')

          // 3. Data from a newer build: the check says the upgrade would refuse, and the upgrade refuses.
          yield* sql(client => client`INSERT INTO _migrations (plugin, id, applied_at) VALUES ('threads', '9999-from-a-newer-build', 0)`)
          const older = yield* notre('upgrade', '--check', '--from', dist)
          assert.isTrue(older.success)
          assert.include(older.stdout, 'downgrade  the data has migrations this build does not know: threads/9999-from-a-newer-build')
          const refused = yield* notre('upgrade', '--from', dist)
          assert.isFalse(refused.success)
          assert.include(refused.failure?.message ?? '', 'refusing a build older than the data: threads/9999-from-a-newer-build')
          assert.include(refused.failure?.hint ?? '', 'notre lkg rollback')

          const show = (label: string, ran: typeof check) =>
            `$ ${label}\n${ran.output}${ran.failure === undefined ? '' : `error: ${ran.failure.message}\nhint: ${ran.failure.hint}\n`}[exit ${ran.exitCode}]\n`
          yield* recordOutput({
            directory: 'apps/cli/artifacts',
            name: 'upgrade',
            command: 'notre upgrade … (one session: check with a pending migration, promote through the LKG gate, refuse a build older than the data)',
            text: [
              '',
              show('notre upgrade --check --from <tmp>/dist   # the data misses one migration', check),
              show('notre upgrade --from <tmp>/dist', applied),
              show('notre upgrade --check --from <tmp>/dist   # the data has a migration from a newer build', older),
              show('notre upgrade --from <tmp>/dist', refused),
            ]
              .join('\n')
              .replaceAll(new RegExp(`${cliVersion}-[0-9a-f]{12}`, 'gu'), `${cliVersion}-<build>`)
              .replaceAll(/(gating |candidate )[0-9a-f]{12}/gu, '$1<hash>')
              .replaceAll(project.replace(/\/$/u, ''), '<checkout>'),
            replace: [[tmp, '<tmp>']],
          })
        }),
      ).pipe(Effect.provide(NodeServices.layer)),
    // One rolldown build, then the preview and the LKG gate run the bundle as ~12 Node processes.
    420_000,
  )
})
