import { assert, describe, it } from '@effect/vitest'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { threadsCreate, threadsList } from '@notrecode/threads/contracts'
import { Effect, Exit, FileSystem, Layer, Path, Schema, Stream } from 'effect'
import { local, type ProfileOptions, type Runtime } from '@notrecode/runtime'
import { onlyBuiltins } from '@notrecode/runtime/testing'
import { BackupArchive } from '../src/backup-archive.ts'
import { ArchiveInvalid } from '../src/backup-archive-error.ts'
import { BackupManifest, installationBackup, installationRestore, installationRestorePreview } from '../src/backup-contracts.ts'
import { environment, platform, scratch } from './harness.ts'

// Only what these cases call: a boot of every built-in imports the whole distribution first.
const booted = onlyBuiltins(['threads', 'backup'])
const profile: ProfileOptions = { pluginLoad: 'off', builtins: booted.entries }

/** One process lifetime on `home`, as an entry point runs it. */
const session = <A, E>(options: { readonly home: string; readonly use: Effect.Effect<A, E, Kernel | Runtime> }) =>
  options.use.pipe(Effect.provide(local(profile).pipe(Layer.provide(environment({ NOTRECODE_HOME: options.home })))), booted.named)

const titles = Effect.gen(function* () {
  const kernel = yield* Kernel

  return (yield* kernel.invoke(threadsList, {})).threads.map(thread => thread.title).sort()
})

/**
 * A home with a thread, a secret reference, a lockfile, trust state, a team join's record, an installed plugin's files
 * and a user profile.
 */
const seeded = Effect.gen(function* () {
  const dirs = yield* scratch
  const path = yield* Path.Path
  yield* dirs.writeJson(dirs.installationFile, { secrets: { openai: 'MY_OPENAI_KEY' }, approvals: { mode: 'ask' } })
  yield* dirs.writeJson(path.join(dirs.home, 'plugins.lock.json'), { version: 1, plugins: {} })
  yield* dirs.writeJson(path.join(dirs.home, 'trust.json'), { projects: {} })
  yield* dirs.writeJson(path.join(dirs.home, 'sharing-joined.json'), { joined: ['federation', 'team'] })
  yield* dirs.writeJson(path.join(dirs.home, 'sharing-recognised.json'), { database: 'data/notrecode.sqlite', on: false })
  yield* dirs.writeText(path.join(dirs.home, 'plugins', 'greeter', 'plugin.json'), '{"id":"greeter"}')
  yield* dirs.writeJson(path.join(dirs.home, 'profiles', 'work.json'), { format: 'notrecode.profile', version: 1, name: 'work' })
  yield* dirs.writeText(path.join(dirs.home, 'plugins', 'greeter', 'node_modules', 'dep', 'index.js'), 'export {}')
  yield* dirs.writeText(path.join(dirs.home, 'artifacts', 'blob.txt'), 'large attachment')
  yield* dirs.writeText(path.join(dirs.home, 'data', 'archive', 'usage', '2026-10-05.zst'), 'archived usage rows')
  yield* dirs.writeText(path.join(dirs.home, 'ai-accounts', 'profiles', 'claude', '.credentials.json'), '{"token":"never copied"}')

  return dirs
})

const encoder = new TextEncoder()

/** The sha256 of a file on disk, so a test can prove a refused restore left it alone. */
const hashOf = (fs: FileSystem.FileSystem, file: string) => BackupArchive.hash(fs.stream(file))

/** The refusal, or a failure that names what came instead: a plan must not pass as a refusal. */
const refusalOf = (error: unknown) =>
  error instanceof ArchiveInvalid ? Effect.succeed(error) : Effect.fail(new Error(`expected ArchiveInvalid, got: ${String(error)}`))

/**
 * A `.tar.gz` whose manifest claims `sourceHome` and whose restored config is `config`. Every checksum it declares is
 * correct, so the only thing that can be wrong with it is where the config says the data lives.
 */
const archiveFrom = (
  fileSystem: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  options: { readonly name: string; readonly sourceHome: string; readonly config: typeof Schema.Json.Type },
) =>
  Effect.gen(function* () {
    const { fs, path } = fileSystem
    const dirs = yield* scratch
    const database = encoder.encode('database bytes')
    const config = encoder.encode(JSON.stringify(options.config))
    const manifest = {
      format: 'notrecode-backup',
      version: 1,
      createdAt: 1_700_000_000_000,
      source: { home: options.sourceHome, dataDir: `${options.sourceHome}/data`, sqlite: `${options.sourceHome}/data/notrecode.sqlite` },
      database: { bytes: database.length, sha256: yield* BackupArchive.hash(Stream.make(database)), migrations: [] },
      files: [{ path: 'home/config.json', bytes: config.length, sha256: yield* BackupArchive.hash(Stream.make(config)) }],
      artifacts: false,
      skipped: [],
      excluded: [],
    } satisfies BackupManifest
    const archive = path.join(dirs.home, '..', options.name)
    yield* fs.makeDirectory(path.dirname(archive), { recursive: true })
    yield* BackupArchive.write({
      target: archive,
      mtime: 1,
      entries: [
        { path: 'manifest.json', bytes: encoder.encode(`${JSON.stringify(manifest)}\n`) },
        { path: 'database.sqlite', bytes: database },
        { path: 'home/config.json', bytes: config },
      ],
    })

    return archive
  })

/** A home whose config names absolute `dataDir` and `sqlite` paths inside it, as a hand-edited config leaves it. */
const absoluteHome = Effect.gen(function* () {
  const path = yield* Path.Path
  const dirs = yield* scratch
  const store = path.join(dirs.home, 'store')
  const sqlite = path.join(store, 'notrecode.sqlite')
  yield* dirs.writeJson(dirs.installationFile, { secrets: { openai: 'MY_OPENAI_KEY' }, dataDir: store, sqlite })

  return { dirs, store, sqlite }
})

describe('installation backup and restore', () => {
  it.live(
    'restores a backup into a fresh home, where the next command sees the same threads and config',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* seeded
        const archive = path.join(dirs.home, '..', 'out', 'backup.tar.gz')
        const written = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsCreate, { title: 'kept across homes' })
            return yield* kernel.invoke(installationBackup, { out: archive })
          }),
        })
        assert.strictEqual(written.archive, archive)
        assert.isTrue(written.database.migrations > 0, 'the snapshot carries the migrations table')
        assert.isFalse(written.artifacts)
        assert.match(written.sha256, /^[0-9a-f]{64}$/)

        const opened = yield* BackupArchive.open(archive)
        const paths = [...opened.ranges.keys()]
        assert.deepStrictEqual(paths.slice(0, 2), ['manifest.json', 'database.sqlite'])
        assert.includeMembers(paths, [
          'home/config.json',
          'home/plugins.lock.json',
          'home/trust.json',
          // Multiplayer M64 (D154): what a team join turned on left config.json for this file; without it a restored
          // home's way back to solo would keep federation and the team plugin on as if the person had chosen them.
          'home/sharing-joined.json',
          // PR #82 review 2, point 2: whether the home shares is decided once and kept here; a restore that dropped it
          // would decide again from the restored rows, and a home its owner kept solo could come back shared.
          'home/sharing-recognised.json',
          'home/plugins/greeter/plugin.json',
          // Blind council 2026-12-06 #14: the user's profiles were left out of the backup.
          'home/profiles/work.json',
          'data/archive/usage/2026-10-05.zst',
        ])
        assert.isFalse(
          paths.some(each => each.includes('node_modules') || each.includes('ai-accounts') || each.startsWith('home/artifacts')),
          `dependencies, CLI logins and (by default) artifacts stay out: ${paths.join(', ')}`,
        )
        const manifestBytes = yield* opened.bytesOf('manifest.json')
        const manifest = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BackupManifest))(new TextDecoder().decode(manifestBytes))
        assert.deepInclude(manifest, { format: 'notrecode-backup', version: 1 })

        const fresh = path.join(dirs.home, '..', 'fresh')
        const preview = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestorePreview, { archive, home: fresh })),
        })
        assert.deepInclude(preview, { fresh: true, verified: true, applied: false, home: fresh })
        assert.deepStrictEqual(preview.database, {
          target: path.join(fresh, 'data', 'notrecode.sqlite'),
          action: 'add',
          migrations: written.database.migrations,
          atRestart: false,
        })
        assert.isTrue(preview.files.every(file => file.action === 'add'))
        assert.isFalse(yield* fs.exists(fresh), 'a preview writes nothing')

        const restored = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestore, { archive, home: fresh, confirm: true })),
        })
        assert.isTrue(restored.applied)

        assert.deepStrictEqual(yield* session({ home: fresh, use: titles }), ['kept across homes'])
        const config = yield* fs.readFileString(path.join(fresh, 'config.json'))
        assert.include(config, 'MY_OPENAI_KEY', 'the secret reference (an env var name) is restored')
        assert.isFalse(yield* fs.exists(path.join(fresh, 'ai-accounts')))
        assert.isTrue(yield* fs.exists(path.join(fresh, 'profiles', 'work.json')), 'the user profile is restored')
        assert.strictEqual(
          yield* fs.readFileString(path.join(fresh, 'data', 'archive', 'usage', '2026-10-05.zst')),
          'archived usage rows',
          'the cold segments of pruned rows are restored',
        )

        const again = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestorePreview, { archive, home: fresh })),
        })
        assert.deepInclude(again, { fresh: false })
        assert.isTrue(
          again.files.every(file => file.action === 'unchanged'),
          'a second restore changes no file',
        )
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home);
    // over 10 s on a loaded fleet shard.
    30_000,
  )

  it.live(
    'artifacts are included on request',
    () =>
      Effect.gen(function* () {
        const path = yield* Path.Path
        const dirs = yield* seeded
        const archive = path.join(dirs.home, '..', 'with-artifacts.tar.gz')
        yield* session({ home: dirs.home, use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationBackup, { out: archive, artifacts: true })) })
        const paths = [...(yield* BackupArchive.open(archive)).ranges.keys()]
        assert.include(paths, 'home/artifacts/blob.txt')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'restoring over the open database stages it; the next start swaps it in',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* seeded
        const archive = path.join(dirs.home, '..', 'live.tar.gz')
        const plan = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsCreate, { title: 'before the backup' })
            yield* kernel.invoke(installationBackup, { out: archive })
            yield* kernel.invoke(threadsCreate, { title: 'after the backup' })
            return yield* kernel.invoke(installationRestore, { archive, confirm: true })
          }),
        })
        assert.deepInclude(plan.database, { action: 'change', atRestart: true })
        assert.isTrue(yield* fs.exists(`${plan.database.target}.restore`))
        assert.deepStrictEqual(yield* session({ home: dirs.home, use: titles }), ['before the backup'])
        assert.isFalse(yield* fs.exists(`${plan.database.target}.restore`))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'a start while another process holds the database leaves the staged restore for later and keeps the replaced file',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* seeded
        const archive = path.join(dirs.home, '..', 'held.tar.gz')
        const { plan, whileHeld } = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsCreate, { title: 'before the backup' })
            yield* kernel.invoke(installationBackup, { out: archive })
            yield* kernel.invoke(threadsCreate, { title: 'after the backup' })
            const plan = yield* kernel.invoke(installationRestore, { archive, confirm: true })

            return { plan, whileHeld: yield* session({ home: dirs.home, use: titles }) }
          }),
        })
        assert.deepStrictEqual(whileHeld, ['after the backup', 'before the backup'], 'a second start does not swap the file under the first')
        assert.isTrue(yield* fs.exists(`${plan.database.target}.restore`))
        assert.deepStrictEqual(yield* session({ home: dirs.home, use: titles }), ['before the backup'])
        assert.isTrue(yield* fs.exists(`${plan.database.target}.pre-restore`), 'the replaced database is kept')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots. A start that waits for the other process's lock (15 s, the driver's retry) runs over this.
    10_000,
  )

  it.live(
    'a changed archive is refused before anything is written',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* seeded
        const archive = path.join(dirs.home, '..', 'original.tar.gz')
        const tampered = path.join(dirs.home, '..', 'tampered.tar.gz')
        yield* session({ home: dirs.home, use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationBackup, { out: archive })) })
        const opened = yield* BackupArchive.open(archive)
        const entries = yield* Effect.forEach([...opened.ranges.keys()], entryPath =>
          Effect.map(opened.bytesOf(entryPath), bytes => ({ path: entryPath, bytes })),
        )
        const edited = entries.map(entry => (entry.path === 'home/config.json' ? { ...entry, bytes: new TextEncoder().encode('{"secrets":{}}') } : entry))
        yield* BackupArchive.write({ target: tampered, entries: edited, mtime: 0 })
        const target = path.join(dirs.home, '..', 'never')
        const exit = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestore, { archive: tampered, home: target, confirm: true })),
        }).pipe(Effect.exit)
        assert.isTrue(Exit.isFailure(exit))
        assert.include(String(exit), 'checksums do not match for 1 entry: home/config.json')
        assert.isFalse(yield* fs.exists(target))
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'a foreign archive cannot restore into source paths',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { dirs, sqlite } = yield* absoluteHome
        const archive = path.join(dirs.home, '..', 'absolute.tar.gz')
        const other = path.join(dirs.home, '..', 'other')
        const refusal = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsCreate, { title: 'lives at an absolute path' })
            yield* kernel.invoke(installationBackup, { out: archive })
            // The source database moved on after the backup: a restore of this archive into another home would write
            // over the installation that is still using it, at the absolute path its own config names.
            yield* kernel.invoke(threadsCreate, { title: 'after the backup' })
            const before = yield* hashOf(fs, sqlite)
            const planned = yield* refusalOf(yield* Effect.flip(kernel.invoke(installationRestorePreview, { archive, home: other })))
            const applied = yield* refusalOf(yield* Effect.flip(kernel.invoke(installationRestore, { archive, home: other, confirm: true })))
            assert.include(applied.message, planned.message, 'the applied restore is refused for the same reason')
            assert.strictEqual(yield* hashOf(fs, sqlite), before, 'the source database is untouched')

            return planned
          }),
        })
        assert.include(refusal.message, sqlite, 'the refusal names the source path it refused')
        assert.include(refusal.message, other, 'the refusal names the home it would have restored into')
        assert.include(refusal.hint, 'relative')
        assert.isFalse(yield* fs.exists(other), 'nothing is written into the destination home')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'a foreign archive cannot reach a prefix sibling or climb out of the destination',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const other = path.join(dirs.home, '..', 'other')
        // A prefix sibling shares a string prefix with the home (`/tmp/x/other` and `/tmp/x/other-sibling`) without being
        // inside it, and `..` climbs out of it; both are refused, and so is the data directory that holds the database.
        const cases = [
          { name: 'sibling.tar.gz', config: { sqlite: `${other}-sibling/notrecode.sqlite` }, refused: `${other}-sibling/notrecode.sqlite` },
          { name: 'climbing.tar.gz', config: { dataDir: `${other}/../elsewhere` }, refused: path.join(path.dirname(other), 'elsewhere') },
          { name: 'data.tar.gz', config: { dataDir: `${other}-sibling/data`, sqlite: 'notrecode.sqlite' }, refused: `${other}-sibling` },
        ]
        const archives = yield* Effect.forEach(cases, each =>
          Effect.map(archiveFrom({ fs, path }, { name: each.name, sourceHome: path.join(dirs.home, '..', 'source'), config: each.config }), archive => ({
            ...each,
            archive,
          })),
        )
        yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            for (const each of archives) {
              const refusal = yield* refusalOf(yield* Effect.flip(kernel.invoke(installationRestorePreview, { archive: each.archive, home: other })))
              assert.include(refusal.message, each.refused, 'the refusal names the path it refused')
              assert.isNotEmpty(refusal.hint)
            }
          }),
        })
        assert.isFalse(yield* fs.exists(other), 'nothing is written into the destination home')
        assert.isFalse(yield* fs.exists(`${other}-sibling`), 'and nothing beside it')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'the home that wrote the archive still restores its own absolute paths',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const { dirs, sqlite } = yield* absoluteHome
        const archive = path.join(dirs.home, '..', 'own.tar.gz')
        const plan = yield* session({
          home: dirs.home,
          use: Effect.gen(function* () {
            const kernel = yield* Kernel
            yield* kernel.invoke(threadsCreate, { title: 'before the backup' })
            yield* kernel.invoke(installationBackup, { out: archive })
            yield* kernel.invoke(threadsCreate, { title: 'after the backup' })
            const preview = yield* kernel.invoke(installationRestorePreview, { archive, home: dirs.home })
            assert.deepInclude(preview.database, { target: sqlite, action: 'change', atRestart: true })
            return yield* kernel.invoke(installationRestore, { archive, home: dirs.home, confirm: true })
          }),
        })
        assert.isTrue(plan.applied)
        assert.isTrue(yield* fs.exists(`${sqlite}.restore`), 'the database is staged beside the open one')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'a portable archive names no absolute path, so it restores into another home',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const other = path.join(dirs.home, '..', 'other')
        const archive = yield* archiveFrom({ fs, path }, { name: 'portable.tar.gz', sourceHome: path.join(dirs.home, '..', 'source'), config: { secrets: {} } })
        const preview = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestorePreview, { archive, home: other })),
        })
        assert.deepInclude(preview, { fresh: true, verified: true, applied: false, home: other })
        assert.deepInclude(preview.database, { target: path.join(other, 'data', 'notrecode.sqlite'), action: 'add' })
        assert.isFalse(yield* fs.exists(other), 'a preview writes nothing')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (backup, preview, restore, the restored home).
    10_000,
  )

  it.live(
    'an archive without the kept sharing answer removes the target’s, so the restored database is recognised on its own (PR #82 review 2, finding 3)',
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem
        const path = yield* Path.Path
        const dirs = yield* scratch
        const other = path.join(dirs.home, '..', 'other')
        const kept = path.join(other, 'sharing-recognised.json')
        // The target home decided solo for its own database; an older build's archive carries no answer for its own.
        yield* fs.makeDirectory(other, { recursive: true })
        yield* fs.writeFileString(kept, JSON.stringify({ database: 'data/notrecode.sqlite', on: false }))
        const archive = yield* archiveFrom({ fs, path }, { name: 'older.tar.gz', sourceHome: path.join(dirs.home, '..', 'source'), config: { secrets: {} } })
        const preview = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestorePreview, { archive, home: other })),
        })
        assert.deepInclude(preview.files, { path: kept, action: 'remove' })
        assert.isTrue(yield* fs.exists(kept), 'a preview writes nothing')
        const restored = yield* session({
          home: dirs.home,
          use: Effect.flatMap(Kernel, kernel => kernel.invoke(installationRestore, { archive, home: other, confirm: true })),
        })
        assert.deepInclude(restored.files, { path: kept, action: 'remove' })
        assert.isFalse(yield* fs.exists(kept), 'the next boot recognises the restored database, not the one it replaced')
      }).pipe(Effect.scoped, Effect.provide(platform)),
    // Several runtime boots on real SQLite files (preview, restore).
    10_000,
  )
})
