import * as NodeServices from '@effect/platform-node/NodeServices'
import { assert, describe, it } from '@effect/vitest'
import { Clock, ConfigProvider, Effect, Layer, Option, Schema } from 'effect'
import { presentation } from '../../../packages/cli-plugin/src/presentation.ts'
import { LkgData } from '../src/lkg/data.ts'
import { LkgStore, type LkgManifest } from '../src/lkg/store.ts'
import { runCliIn } from '@notrecode/cli-testing'
import { scratch } from '@notrecode/cli-testing/scratch'

const manifest = (id: string, promotedAt: string): LkgManifest => ({
  schemaVersion: 1,
  id,
  version: '0.0.1',
  hash: `${id}hash`,
  builtAt: promotedAt,
  promotedAt,
  source: null,
  node: 'node',
  entries: { node: 'dist/notre.mjs', bun: null },
  migrations: [{ plugin: 'threads', id: '0001' }],
  checks: [],
})

const Settings = Schema.fromJsonString(Schema.Struct({ autoFallback: Schema.Boolean, keep: Schema.Number, gateTests: Schema.Array(Schema.String) }))

describe('notre lkg (in-process)', () => {
  it.effect('status, list and rollback on an empty store say how to pin a build', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'status'] })
        assert.strictEqual(status.exitCode, 0, status.stderr)
        // An empty store is an empty result: what is missing, then the one command that fills it.
        assert.include(status.stdout, 'no build is pinned\nnext: notre lkg promote — builds this checkout and gates it first')
        assert.include(status.stdout, 'autoFallback off')
        const json = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'status', '--json'] })
        assert.include(json.stdout, '"current": null')
        const rollback = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'rollback'] })
        assert.strictEqual(rollback.exitCode, 4)
        assert.include(rollback.failure?.hint ?? '', '`notre lkg list`')
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('config writes autoFallback, keep and gateTests, and refuses an out-of-range keep', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const run = (...args: ReadonlyArray<string>) => runCliIn({ home: dirs.home, project: dirs.project, args })
        assert.strictEqual((yield* run('lkg', 'config', '--auto-fallback', 'on', '--keep', '2', '--gate-tests', 'apps/cli/test/contract.test.ts')).exitCode, 0)
        const read = yield* run('lkg', 'config', '--json')
        assert.deepStrictEqual(yield* Schema.decodeUnknownEffect(Settings)(read.stdout), {
          autoFallback: true,
          keep: 2,
          gateTests: ['apps/cli/test/contract.test.ts'],
        })
        const bad = yield* run('lkg', 'config', '--keep', '0')
        assert.strictEqual(bad.exitCode, 2)
        assert.include(bad.failure?.hint ?? '', 'between 1 and 100')
        const cleared = yield* run('lkg', 'config', '--gate-tests', '', '--json')
        assert.deepStrictEqual((yield* Schema.decodeUnknownEffect(Settings)(cleared.stdout)).gateTests, [])
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('status names how old the current build is and the one command that goes back to the previous one', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const paths = yield* LkgStore.paths().pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } }))))
        // Three days and an hour before the clock this run reads (`it.effect`'s, not the machine's), so the age it prints
        // is `3d ago` wherever and whenever the suite runs.
        const now = yield* Clock.currentTimeMillis
        const older = new Date(now - (3 * 86_400_000 + 3_600_000)).toISOString()
        const newer = new Date(Date.parse(older) + 60_000).toISOString()
        yield* Effect.forEach(
          [
            ['older', older],
            ['newer', newer],
          ] as const,
          ([id, at]) => LkgStore.writeManifest({ directory: `${paths.versions}/${id}`, manifest: manifest(id, at) }),
        )
        yield* LkgStore.setCurrent({ paths, id: 'newer' })
        const status = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'status'] })
        assert.strictEqual(status.exitCode, 0, status.stderr)
        // The age is the vocabulary's (`relativeAge`); the absolute stamp stays in `--json`, which is what a script reads.
        assert.match(status.stdout, /^current {4}newer · notre 0\.0\.1 · promoted 3d ago$/mu)
        assert.include((yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'status', '--json'] })).stdout, newer)
        // One command with its target: the previous build, not "work out which id to pass".
        assert.include(status.stdout, 'rollback   notre lkg rollback older')
        // Nothing a person reads runs past the 80 cells a pipe and a CI log are readable at.
        assert.deepStrictEqual(
          status.stdout
            .trimEnd()
            .split('\n')
            .filter(line => presentation.cellWidth(line) > 80),
          [],
        )

        // `lkg list`: the marker says which build the launcher runs, and each build's source gets its own line.
        const listed = yield* runCliIn({ home: dirs.home, project: dirs.project, args: ['lkg', 'list'] })
        assert.strictEqual(listed.exitCode, 0, listed.stderr)
        assert.include(listed.stdout, '* newer\n  notre 0.0.1 · promoted 3d ago · unknown (promoted with --from)')
        assert.include(listed.stdout, '  older\n  notre 0.0.1 · promoted 3d ago')
        assert.deepStrictEqual(
          listed.stdout
            .trimEnd()
            .split('\n')
            .filter(line => presentation.cellWidth(line) > 80),
          [],
        )
      }),
    ).pipe(Effect.provide(NodeServices.layer)),
  )

  it.effect('prune keeps the newest versions and always the current one', () =>
    Effect.scoped(
      Effect.gen(function* () {
        const dirs = yield* scratch
        const paths = yield* LkgStore.paths().pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: dirs.home } }))))
        const ids = ['a', 'b', 'c', 'd']
        yield* Effect.forEach(ids, (id, index) =>
          LkgStore.writeManifest({ directory: `${paths.versions}/${id}`, manifest: manifest(id, `2026-01-0${index + 1}T00:00:00.000Z`) }),
        )
        // `a` is the oldest but current (a rollback), so it stays; the newest other one fills the second slot.
        const removed = yield* LkgStore.prune({ paths, keep: 2, current: 'a' })
        assert.deepStrictEqual([...removed].sort(), ['b', 'c'])
        assert.deepStrictEqual(
          (yield* LkgStore.listVersions(paths)).map(version => version.id),
          ['d', 'a'],
        )
        assert.isTrue(Option.isSome(LkgStore.findVersion({ versions: yield* LkgStore.listVersions(paths), id: 'd' })))
      }),
    ).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer))),
  )

  it('a build is older than the data only for plugins it knows', () => {
    const known = [
      { plugin: 'threads', id: '0001' },
      { plugin: 'runs', id: '0001' },
    ]
    const data = [
      { plugin: 'threads', id: '0001' },
      { plugin: 'threads', id: '0002' },
      { plugin: 'brand-new-plugin', id: '0001' },
    ]
    assert.deepStrictEqual(LkgData.migrationsNewerThan({ data, known }), [{ plugin: 'threads', id: '0002' }])
    assert.deepStrictEqual(LkgData.dataWarning({ manifest: manifest('x', '2026-01-01T00:00:00.000Z'), data: known }), [])
    assert.include(LkgData.dataWarning({ manifest: manifest('x', '2026-01-01T00:00:00.000Z'), data }).join('\n'), 'threads/0002')
  })
})
