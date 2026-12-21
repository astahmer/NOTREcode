import { assert, describe, it } from '@effect/vitest'
import { withInvocation } from '@notrecode/kernel/invocation'
import { makeKernel } from '@notrecode/kernel/kernel'
import { human } from '@notrecode/kernel-test/invocation'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, FileSystem, Path } from 'effect'
import { TestClock } from 'effect/testing'
import { backupPlugin } from '../src/index.ts'
import { installationRecentBackup } from '../src/backup-contracts.ts'
import { platform } from './harness.ts'

const local = withInvocation(human('local'))

describe('installation.recentBackup with a spawner', () => {
  it.effect(
    'rechecks an archive whose stat changed in a niced child: intact bytes keep it, damaged bytes replace it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-recent-backup-' })
        const dataDir = path.join(home, 'data')
        const sqlite = path.join(dataDir, 'notrecode.sqlite')
        yield* fs.makeDirectory(dataDir, { recursive: true })
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(Date.parse('2026-12-01T00:00:00Z'))
          const kernel = yield* makeKernel([backupPlugin({ home, dataDir, sqlite, expose: false })])
          const recent = kernel.invoke(installationRecentBackup, { maxAgeHours: 24 }).pipe(local)
          const first = yield* recent
          assert.isTrue(first.taken)
          const record = `${first.archive}.verified.json`
          const recorded = yield* fs.readFileString(record)

          const touched = new Date(1_796_000_000_000)
          yield* fs.utimes(first.archive, touched, touched)
          assert.deepInclude(yield* recent, { archive: first.archive, taken: false })
          assert.notStrictEqual(yield* fs.readFileString(record), recorded, 'the record follows the new mtime once the bytes check out')

          const size = Number((yield* fs.stat(first.archive)).size)
          yield* fs.writeFile(first.archive, new Uint8Array(size))
          const damaged = new Date(1_796_000_060_000)
          yield* fs.utimes(first.archive, damaged, damaged)
          yield* TestClock.adjust('1 hour')
          const replaced = yield* recent
          assert.isTrue(replaced.taken)
          assert.notStrictEqual(replaced.archive, first.archive)
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: sqlite })))
      }).pipe(Effect.provide(platform)),
    // Two real backups and two full checks, each in a child process.
    60_000,
  )
})
