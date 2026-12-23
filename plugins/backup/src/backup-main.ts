/**
 * One gate backup, in a child the server starts under `nice -n 19` and lets go of: it outlives the server that started
 * it, so a restart lands on a backup that is still running instead of killing it and starting over.
 *
 * The child owns its attempt (`gate-backup.ts`): its first act names its pid and its two working copies in the gate's
 * record, so the next server joins it; a failure is written there for the next reader; a success removes it, and the
 * archive plus its `.verified.json` record are what the next `installation.recentBackup` trusts. A child killed outright
 * leaves the record and its copies behind, which the next server reaps only because the record proves the owner dead.
 * Every write keeps the record's cut, so a child that dies still doubles the wait the cuts before it earned.
 *
 * It opens the live database read-only: `VACUUM INTO` writes its own file and needs no write access to the source, and a
 * backup has no business holding a write lock on a server's database.
 *
 *   node --no-warnings backup-main.ts <home> <dataDir> <sqlite> <archive> <gate> <record> [level]
 *   notre __backup <same arguments>            (a shipped bundle, re-entering itself)
 */
import * as NodeRuntime from '@effect/platform-node/NodeRuntime'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { SqlitePlatform } from '@notrecode/storage-sqlite/platform-sqlite'
import { Clock, Effect, Path, Stdio } from 'effect'
import { InstallationBackup } from './backup.ts'
import { Child } from './child-command.ts'
import { Gate, type GateAttempt } from './gate-backup.ts'

const program = Effect.gen(function* () {
  const path = yield* Path.Path
  const [home = '', dataDir = '', sqlite = '', archive = '', gate = '', record = '', level = ''] = Child.args({
    args: yield* (yield* Stdio.Stdio).args,
    entry: Child.backup,
  })
  const token = WallClock.randomId().slice(0, 8)
  // Both working copies sit beside the archives, so a kill leaves them where the next server looks for them, and the
  // record names them before they exist: a leftover no record names can never be mistaken for one an attempt owns.
  const scratch = path.join(gate, `notrecode-backup-${process.pid}-${token}`)
  const stage = path.join(gate, `.notrecode-backup-${process.pid}-${token}`)
  const startedAt = yield* Clock.currentTimeMillis
  const attempt: GateAttempt = { phase: 'running', pid: process.pid, startedAt, archive, scratch: [scratch, stage] }
  yield* Gate.writeAttempt(record, attempt)
  const written = yield* InstallationBackup.backup({
    home,
    dataDir,
    sqlite,
    input: { out: archive },
    paths: { scratch, stage },
    ...(level === '' ? {} : { level: Number(level) }),
  }).pipe(
    Effect.provide(SqlitePlatform.node({ filename: sqlite, readonly: true })),
    Effect.tapError(error =>
      Gate.writeAttempt(record, {
        ...attempt,
        phase: 'failed',
        message: error.message,
        hint: 'hint' in error ? error.hint : 'Run `notre backup create` to see the failure.',
      }),
    ),
  )
  // The archive and its record are on disk, and the attempt is over: the next gate asks for a new one, never this one.
  yield* Gate.removeState(record)

  return written
})

/** Runs this child in the process it is the entry of. Exported, so a bundle re-enters it as `notre __backup`. */
export const runBackupChild = () => NodeRuntime.runMain(program.pipe(Effect.provide(NodeServices.layer)))

// A source checkout runs this file (`child-command.ts`); a bundle loads it as an entry and calls `runBackupChild` itself.
if (globalThis.process?.argv[1]?.endsWith('backup-main.ts') === true) runBackupChild()
