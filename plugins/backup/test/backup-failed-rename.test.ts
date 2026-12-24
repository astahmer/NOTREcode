import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, FileSystem, Layer, Path, Schema } from 'effect'
import { BackupArchive } from '../src/backup-archive.ts'
import { BackupFailed } from '../src/backup-contracts.ts'
import { local, type ProfileOptions, type Runtime } from '@notrecode/runtime'
import { installationBackup } from '../src/backup-contracts.ts'
import { environment, platform, scratch } from './harness.ts'

const profile: ProfileOptions = { pluginLoad: 'off' }

/** One process lifetime on `home`, as an entry point runs it. */
const session = <A, E>(options: { readonly home: string; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))))

/** A home with a config, next to an empty destination directory, both under one scratch root. */
const fixture = Effect.gen(function* () {
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* dirs.writeJson(dirs.installationFile, { secrets: { openai: 'MY_OPENAI_KEY' }, approvals: { mode: 'ask' } })

  const destination = path.join(dirs.home, '..', 'destination')
  return { dirs, destination }
})

describe('installation backup staging', () => {
  it.live(
    'a refused rename fails typed, keeps the destination and leaves no staged copy beside it',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { dirs, destination } = yield* fixture
        const archive = path.join(destination, 'taken.tar.gz')
        // A directory at the archive path makes the final rename refuse for real (EISDIR on POSIX).
        yield* fs.makeDirectory(archive, { recursive: true })
        yield* fs.writeFileString(path.join(archive, 'kept.txt'), 'the destination is untouched')

        const failure = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationBackup, { out: archive })),
        }).pipe(Effect.flip)

        if (!Schema.is(BackupFailed)(failure)) assert.fail(`expected a typed BackupFailed, got ${String(failure)}`)
        assert.include(failure.message, 'could not write the archive')
        assert.deepStrictEqual(yield* fs.readFileString(path.join(archive, 'kept.txt')), 'the destination is untouched')
        assert.deepStrictEqual(
          [...(yield* fs.readDirectory(destination))].sort(),
          ['taken.tar.gz'],
          'the failed attempt leaves no .partial file or stage directory beside the destination',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Two runtime boots on a real SQLite file. 10 s was not enough on a loaded fleet host (landing gate, 2026-12-24).
    30_000,
  )

  it.live(
    'a successful backup renames into place with the digest it reported, beside whatever the destination already held',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { dirs, destination } = yield* fixture
        yield* fs.makeDirectory(destination, { recursive: true })
        yield* fs.writeFileString(path.join(destination, 'earlier.tar.gz'), 'an older backup')
        const archive = path.join(destination, 'parity.tar.gz')

        const written = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationBackup, { out: archive })),
        })

        assert.strictEqual(written.archive, archive)
        assert.isTrue(yield* fs.exists(archive), 'the archive landed at the requested path')
        assert.strictEqual(yield* BackupArchive.hash(fs.stream(archive)), written.sha256, "the digest is the final archive's")
        assert.strictEqual(Number((yield* fs.stat(archive)).size), written.bytes)
        assert.deepStrictEqual([...(yield* BackupArchive.open(archive)).ranges.keys()].slice(0, 2), ['manifest.json', 'database.sqlite'])
        assert.strictEqual(yield* fs.readFileString(path.join(destination, 'earlier.tar.gz')), 'an older backup')
        assert.deepStrictEqual(
          [...(yield* fs.readDirectory(destination))].sort(),
          ['earlier.tar.gz', 'parity.tar.gz', 'parity.tar.gz.verified.json'],
          'the staging directory is gone once the rename succeeded',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // A runtime boot on a real SQLite file, and the archive it writes. 10 s was not enough on a loaded fleet host (landing gate, 2026-12-24).
    30_000,
  )
})
