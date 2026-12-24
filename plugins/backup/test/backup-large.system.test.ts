import { assert, describe, it } from '@effect/vitest'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { Effect, FileSystem, Path, Schema, Stream } from 'effect'
import { environment, scratch } from './harness.ts'

/** The report is the child's last line: a slow host logs a storage warning on stdout before it. */
const lastLine = (stdout: string) => stdout.trimEnd().split('\n').at(-1) ?? ''

/** The fixture backs up or previews in its own process, so the heap cap is the child's, not this file's. */
const fixture = new URL('./fixtures/backup-child.ts', import.meta.url).pathname

/** One home of hundreds of MB: a single file far larger than the heap the child is allowed. */
const bulkBytes = 256 * 1024 * 1024

/**
 * What the operation itself may cost, measured against the child's own footprint before it starts: a buffered backup
 * holds the 256 MB file, then a tar of it, then the gzip output — a buffer lives outside V8's old space, so RSS is the
 * only bound that notices (it read 1.7 GB before the archive was streamed, on 2026-11-30). A streamed one adds less
 * than the file it reads.
 */
const maxGrowth = 200 * 1024 * 1024

const Action = Schema.Literals(['add', 'change', 'unchanged'])

const BackupReport = Schema.Struct({
  command: Schema.String,
  bytes: Schema.Int,
  sha256: Schema.String,
  files: Schema.Int,
  database: Schema.Struct({ bytes: Schema.Int, migrations: Schema.Int }),
  booted: Schema.Int,
  rss: Schema.Int,
})

const PreviewReport = Schema.Struct({
  command: Schema.String,
  fresh: Schema.Boolean,
  verified: Schema.Boolean,
  files: Schema.Array(Schema.Struct({ path: Schema.String, action: Action })),
  booted: Schema.Int,
  rss: Schema.Int,
})

const bounded = (held: { readonly booted: number; readonly rss: number }, what: string) => {
  const growth = held.rss - held.booted
  assert.isBelow(growth, maxGrowth, `${what} streams the 256 MB file instead of holding it (grew ${Math.round(growth / 1e6)} MB)`)
}

/**
 * A child with 128 MB of old space, half of the 256 MB file under `plugins/`. Starting the runtime alone needs between 96 and
 * 112 MB (cachyos, 2026-12-24; under 80 MB on 2026-12-13), so a cap of 96 stopped the child before it reached the backup.
 * The cap refuses a backup that keeps the file on the JavaScript heap. A `Buffer` lives outside that heap: `maxGrowth` refuses
 * it, because reading the 256 MB file whole under this cap grows the process by 268 MB (cachyos, 2026-12-24).
 */
const run = (options: { readonly args: ReadonlyArray<string> }) =>
  Effect.scoped(
    Effect.gen(function* () {
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const path = yield* Path.Path
      const handle = yield* spawner.spawn(
        ChildProcess.make(process.execPath, ['--max-old-space-size=128', fixture, ...options.args], {
          cwd: path.join(import.meta.dirname, '..'),
          extendEnv: true,
          stdout: 'pipe',
          stderr: 'pipe',
        }),
      )
      const [stdout, stderr, code] = yield* Effect.all(
        [Stream.mkString(Stream.decodeText(handle.stdout)), Stream.mkString(Stream.decodeText(handle.stderr)), handle.exitCode],
        { concurrency: 3 },
      )

      return { stdout, stderr, code: Number(code) }
    }),
  )

const home = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const dirs = yield* scratch
  yield* dirs.writeJson(dirs.installationFile, { secrets: { openai: 'MY_OPENAI_KEY' }, approvals: { mode: 'ask' } })
  const bulk = path.join(dirs.home, 'plugins', 'bulk', 'huge.bin')
  yield* fs.makeDirectory(path.dirname(bulk), { recursive: true })
  // A sparse file: the size is what a streamed backup has to survive, and the test pays no disk for it.
  yield* fs.writeFileString(bulk, '')
  yield* fs.truncate(bulk, bulkBytes)

  return { ...dirs, bulk, archive: path.join(dirs.home, '..', 'out', 'large.tar.gz'), target: path.join(dirs.home, '..', 'restored') }
})

describe('backing up a home larger than the heap', () => {
  it.live(
    'writes the archive and previews its restore in a child capped at 128 MB',
    () =>
      Effect.gen(function* () {
        const dirs = yield* home

        const written = yield* run({ args: ['backup', dirs.home, dirs.archive] })
        assert.strictEqual(written.code, 0, `the backup exits 0 under a 128 MB heap:\n${written.stderr}`)
        const report = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(BackupReport))(lastLine(written.stdout))
        assert.isAtLeast(report.files, 2, 'the config and the 256 MB file')
        assert.match(report.sha256, /^[0-9a-f]{64}$/, 'the archive is hashed while it is written')
        assert.isAbove(report.bytes, 0)
        bounded(report, 'the backup')

        const preview = yield* run({ args: ['preview', dirs.home, dirs.archive, dirs.target] })
        assert.strictEqual(preview.code, 0, `the dry run exits 0 under a 128 MB heap:\n${preview.stderr}`)
        const plan = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(PreviewReport))(lastLine(preview.stdout))
        assert.isTrue(plan.verified, 'every entry is verified against the manifest while the archive is read')
        bounded(plan, 'the dry run')
        // The plan resolves the target home (`/private/var` for a macOS temporary directory), so match the tail.
        const huge = plan.files.find(file => file.path.endsWith('/plugins/bulk/huge.bin'))
        assert.isDefined(huge, 'the dry run lists the 256 MB file')
        assert.strictEqual(huge?.action, 'add')
      }).pipe(Effect.scoped, Effect.provide(environment({}))),
    // Two children, each starting the runtime and moving 256 MB through gzip and SHA-256. One child alone on cachyos,
    // 2026-12-24: 20 s at a load of 15 to 18, 30 s at 37, 104 s at 42. The heap cap does not decide it (21 s with 1024 MB,
    // 20 s with 128 MB), the other work on the host does; 120 s ended the test there. 300 s is two slow children and a third.
    300_000,
  )
})
