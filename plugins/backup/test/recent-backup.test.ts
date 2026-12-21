import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { human } from '@notrecode/kernel-test/invocation'
import { ensureRecentBackup } from '@notrecode/runtime-contracts/recent-backup'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Fiber, FileSystem, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { backupPlugin } from '../src/index.ts'
import { installationBackup, installationRecentBackup } from '../src/backup-contracts.ts'
import * as NodeFileSystem from '@effect/platform-node/NodeFileSystem'
import * as NodePath from '@effect/platform-node/NodePath'
import { Layer } from 'effect'

const local = withInvocation(human('local'))

describe('installation.recentBackup', () => {
  it.effect(
    'keeps the two newest gate backups, never removes a backup a person took, and trusts an archive its record still matches',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recent-backup-' })
        const dataDir = path.join(home, 'data')
        const sqlite = path.join(dataDir, 'notrecode.sqlite')
        yield* fs.makeDirectory(dataDir, { recursive: true })
        const gateDir = path.join(home, 'backups', 'gate')
        const gate = Effect.map(fs.readDirectory(gateDir).pipe(Effect.orElseSucceed(() => [])), names => names.toSorted())
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00Z'))
          const kernel = yield* makeKernel([backupPlugin({ home, dataDir, sqlite, expose: false })])
          const recent = kernel.invoke(installationRecentBackup, { maxAgeHours: 24 }).pipe(local)

          const manual = yield* kernel.invoke(installationBackup, {}).pipe(local)
          assert.deepInclude(yield* recent, { archive: manual.archive, taken: false })
          const taken: Array<string> = []
          for (const _ of [1, 2, 3]) {
            yield* TestClock.adjust('25 hours')
            const next = yield* recent
            assert.isTrue(next.taken)
            assert.strictEqual(path.dirname(next.archive), gateDir)
            taken.push(path.basename(next.archive))
          }
          assert.deepStrictEqual(
            yield* gate,
            taken.slice(1).flatMap(name => [name, `${name}.verified.json`]),
          )
          assert.isTrue(yield* fs.exists(manual.archive))

          // Same size, same mtime, other bytes: an archive whose record matches is not read again, so it is still the one,
          // for this plugin and for the next process alike.
          const newest = path.join(gateDir, taken[2] ?? '')
          const pinned = new Date(1_796_000_000_000)
          yield* fs.utimes(newest, pinned, pinned)
          assert.deepInclude(yield* recent, { archive: newest, taken: false })
          const size = Number((yield* fs.stat(newest)).size)
          yield* fs.writeFile(newest, new Uint8Array(size))
          yield* fs.utimes(newest, pinned, pinned)
          assert.deepInclude(yield* recent, { archive: newest, taken: false })

          const fresh = yield* makeKernel([backupPlugin({ home, dataDir, sqlite, expose: false })])
          const again = fresh.invoke(installationRecentBackup, { maxAgeHours: 24 }).pipe(local)
          assert.deepInclude(yield* again, { archive: newest, taken: false })

          // A changed mtime voids the record: the full check reads the damaged bytes and a new backup is taken, though
          // an hour old the archive would still do.
          yield* TestClock.adjust('1 hour')
          const moved = new Date(1_796_000_060_000)
          yield* fs.utimes(newest, moved, moved)
          const replaced = yield* again
          assert.isTrue(replaced.taken)
          assert.notStrictEqual(replaced.archive, newest)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
        // No spawner: the full check runs in process here; `recent-backup.system.test.ts` covers the niced child.
      }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
    // Five real backups: a VACUUM INTO, a tar.gz written and read back each time.
    60_000,
  )

  it.effect('two calls at once take one backup: the second waits for the first instead of starting its own', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recent-backup-' })
      const dataDir = path.join(home, 'data')
      const sqlite = path.join(dataDir, 'notrecode.sqlite')
      yield* fs.makeDirectory(dataDir, { recursive: true })
      const gateDir = path.join(home, 'backups', 'gate')
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00Z'))
        const kernel = yield* makeKernel([backupPlugin({ home, dataDir, sqlite, expose: false })])
        const recent = kernel.invoke(installationRecentBackup, { maxAgeHours: 24 }).pipe(local)
        const first = yield* Effect.forkChild(recent)
        // The gate directory appears once the first call has read the clock: a second backup now gets another name.
        yield* fs.exists(gateDir).pipe(Effect.repeat({ until: Boolean }))
        yield* TestClock.adjust('1 second')
        const second = yield* recent
        assert.deepStrictEqual(second, yield* Fiber.join(first))
        const archives = (yield* fs.readDirectory(gateDir)).filter(name => name.endsWith('.tar.gz'))
        assert.lengthOf(archives, 1)
      }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
    }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer))),
  )

  it.effect('a refused gate names why the backup could not be taken', () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recent-backup-' })
      const dataDir = path.join(home, 'data')
      const sqlite = path.join(dataDir, 'missing.sqlite')
      const kernel = yield* makeKernel([backupPlugin({ home, dataDir, sqlite, expose: false })])
      const refused = yield* ensureRecentBackup({ maxAgeHours: 24 }).pipe(Effect.provideService(Kernel, kernel), local, Effect.flip)
      assert.include(refused.message, `could not read ${sqlite}`)
    }).pipe(Effect.provide(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer, SqlitePlatform.node({ filename: ':memory:' })))),
  )
})
