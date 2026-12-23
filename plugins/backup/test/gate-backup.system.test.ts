import { assert, describe, it } from '@effect/vitest'
import { captureProcess } from '@notrecode/kernel/bounded-output'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { SqlitePlatform } from '@notrecode/storage-sqlite'
import { Effect, Fiber, FileSystem, Path } from 'effect'
import { ChildProcessSpawner } from 'effect/process'
import { InstallationBackup } from '../src/backup.ts'
import { Gate, type GateAttempt, recordName } from '../src/gate-backup.ts'
import { platform } from './harness.ts'

/**
 * The gate backup is the one backup a server kills by restarting: it runs in a child that outlives the server, and the
 * next server joins it. These cases are cross-process — a real detached child, a real `ps`, a real dead pid — so they
 * spawn one; the decisions themselves are `gate-backup.test.ts`.
 */

/** Bytes of plugin files in the home: enough that the child is still archiving when a server goes away mid-backup. */
const bulkMb = 48

const mebibyte = 1024 * 1024

const gateHome = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-gate-system-' })
  const dataDir = path.join(home, 'data')
  yield* fs.makeDirectory(dataDir, { recursive: true })
  const sqlite = path.join(dataDir, 'notrecode.sqlite')
  const gate = path.join(home, 'backups', 'gate')
  const record = path.join(gate, recordName)
  // Pseudo-random bytes: gzip does its full work, so the child is busy long enough to be interrupted on purpose.
  let state = 12_345
  const bulk = new Uint8Array(bulkMb * mebibyte)
  for (let index = 0; index < bulk.length; index += 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) | 0
    bulk[index] = (state >>> 16) & 0xff
  }
  yield* fs.makeDirectory(path.join(home, 'plugins', 'bulk'), { recursive: true })
  yield* fs.writeFile(path.join(home, 'plugins', 'bulk', 'bundle.js'), bulk)

  return { home, dataDir, sqlite, gate, record }
})

const leftoversOf = (fs: FileSystem.FileSystem, gate: string) =>
  Effect.map(fs.readDirectory(gate).pipe(Effect.orElseSucceed(() => [])), names =>
    names.filter(name => name.startsWith('notrecode-backup-') || name.startsWith('.notrecode-backup-')),
  )

/** The attempt the running child has claimed, once its own record replaces the server's claim. */
const runningAttempt = (record: string) =>
  Gate.readState(record).pipe(
    Effect.repeat({ until: state => state?.attempt?.phase === 'running' }),
    Effect.flatMap(state =>
      state?.attempt === undefined ? Effect.die(`the gate's record at ${record} never showed a running attempt`) : Effect.succeed(state.attempt),
    ),
  )

describe('a gate backup across a restart', () => {
  it.live(
    'the child outlives the server that started it, and the next server joins it instead of starting a second backup',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              spawner: { service: spawner, execPath: process.execPath },
              gate: { every: '2 millis', waitFor: '2 minutes' },
            })
          const waiting = yield* Effect.forkChild(ask())
          const attempt = yield* runningAttempt(dirs.record)
          assert.isFalse(yield* fs.exists(attempt.archive), 'the child had not finished when the server went away')
          // The restart: the server that was waiting for the child goes away, and the child does not.
          yield* Fiber.interrupt(waiting)
          assert.isTrue(yield* Gate.ownedBy(spawner)(attempt.pid), `the child ${attempt.pid} is still writing after its server went away`)
          assert.isTrue(yield* fs.exists(dirs.record), 'its record outlives the server too')

          // The next server joins it, and the archive it lands on is one a gate trusts.
          const joined = yield* ask()
          assert.strictEqual(joined.archive, attempt.archive)
          assert.isTrue(yield* fs.exists(`${joined.archive}.verified.json`))
          assert.isFalse(yield* fs.exists(dirs.record), 'a finished attempt leaves no record')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'and no working copy')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(platform)),
    // A real 48 MB archive in a child process, then a second server joining it.
    120_000,
  )

  it.live(
    'a bundle re-enters the entry with its hidden command: the child runs, `ps` proves it live, and one ask joins it',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          // A shipped bundle's shape: the entry is not beside the script, so the child is re-entered as `__backup` and has
          // to read its paths after that command name. The live installation runs exactly this, and no `.ts` beside its chunks.
          const script = path.join(dirs.home, 'notre-bundle.mjs')
          const entry = yield* path.fromFileUrl(new URL('../src/backup-main.ts', import.meta.url))
          yield* fs.writeFileString(script, `import { runBackupChild } from ${JSON.stringify(entry)}\nrunBackupChild()\n`)
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              spawner: { service: spawner, execPath: process.execPath, script },
              gate: { every: '2 millis', waitFor: '2 minutes' },
            })
          const waiting = yield* Effect.forkChild(ask())
          const attempt = yield* runningAttempt(dirs.record)
          // The record names the child's pid, and `ps` must prove that pid is the attempt: its command line carries the
          // hidden command. A build that named the child instead would show a title here and lose it.
          assert.isTrue(yield* Gate.ownedBy(spawner)(attempt.pid), `the hidden command proves pid ${attempt.pid} is the live attempt`)
          const joined = yield* Fiber.join(waiting)
          assert.strictEqual(joined.archive, attempt.archive)
          assert.isTrue(yield* fs.exists(`${joined.archive}.verified.json`))
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'the joined child leaves no working copy')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(platform)),
    120_000,
  )

  it.live(
    'a pid proven dead is reaped: its working copies go, its cut paces the next attempt, and no archive is touched',
    () =>
      Effect.gen(function* () {
        const dirs = yield* gateHome
        yield* Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem
          const path = yield* Path.Path
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
          yield* fs.makeDirectory(dirs.gate, { recursive: true })
          // A pid that certainly existed and certainly is gone: the shell that printed its own number has exited.
          const shell = yield* captureProcess({ command: 'sh', args: ['-c', 'echo $$'], timeout: '10 seconds', maxBytes: 1_024 })
          const deadPid = Number(shell.stdout.trim())
          assert.strictEqual(shell.exitCode, 0)
          assert.isFalse(yield* Gate.ownedBy(spawner)(deadPid), '`ps` proves the pid is no gate backup')
          const scratch = path.join(dirs.gate, `notrecode-backup-${deadPid}-dead`)
          const stage = path.join(dirs.gate, `.notrecode-backup-${deadPid}-dead`)
          yield* fs.makeDirectory(scratch, { recursive: true })
          yield* fs.makeDirectory(stage, { recursive: true })
          yield* fs.writeFileString(path.join(stage, 'archive.tar.gz'), 'half an archive')
          const kept = path.join(dirs.gate, 'notrecode-20261220T120000Z.tar.gz')
          yield* fs.writeFileString(kept, 'the last archive that finished')
          const attempt: GateAttempt = {
            phase: 'running',
            pid: deadPid,
            startedAt: 0,
            archive: path.join(dirs.gate, 'notrecode-20261222T125400Z.tar.gz'),
            scratch: [scratch, stage],
          }
          const attemptedAt = WallClock.currentTimeMillis()
          yield* Gate.writeState(dirs.record, { attempt })
          const ask = () =>
            InstallationBackup.recent({
              home: dirs.home,
              dataDir: dirs.dataDir,
              sqlite: dirs.sqlite,
              maxAgeMillis: 24 * 3_600_000,
              spawner: { service: spawner, execPath: process.execPath },
            })
          const refused = yield* ask().pipe(Effect.flip)
          assert.include(refused.message, 'cut once')
          assert.include(refused.message, 'next attempt is in 10 min')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [], 'the copies of a proven dead attempt are gone')
          assert.isTrue(yield* fs.exists(kept), 'a cut removes no archive')
          const cut = (yield* Gate.readState(dirs.record))?.cut
          assert.strictEqual(cut?.attempts, 1, 'one cut, so the next attempt waits ten minutes')
          assert.isAtLeast(cut?.at ?? 0, attemptedAt, 'the cut is dated when the dead owner was found')
          // Still inside the wait: the next ask starts nothing and says when an attempt may run.
          const again = yield* ask().pipe(Effect.flip)
          assert.include(again.message, 'next attempt is in')
          assert.deepStrictEqual(yield* leftoversOf(fs, dirs.gate), [])
          assert.isFalse(yield* fs.exists(attempt.archive), 'nothing was started')
        }).pipe(Effect.provide(SqlitePlatform.node({ filename: dirs.sqlite })))
      }).pipe(Effect.provide(platform)),
    60_000,
  )
})
