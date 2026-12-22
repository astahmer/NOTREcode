import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { type DoctorFinding, type DoctorReport, installationDoctor } from '@notrecode/runtime-contracts/doctor'
import { Clock, Effect, type FileSystem, Option, type Path, Result } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { workspacesList } from './contracts.ts'
import type { Jj } from './jj.ts'

/**
 * A git that writes refs holds `packed-refs.lock` for milliseconds. One that crashed leaves it behind, and every `jj`
 * command in every workspace of that repository then fails. Two minutes is the lead's reaper threshold, which never
 * removed a live one; the scan's day-based grace period does not apply, since a day-old lock has blocked a day of work.
 */
const staleLockMillis = 2 * 60_000

type Deps = {
  readonly jj: Jj
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
}

type Criteria = { readonly project: string | null; readonly thread?: string | null | undefined }

/** One lock a scan found: the leftover to show, and the file a reap removes. */
interface LockEntry {
  readonly leftover: Leftover
  readonly lock: string
}

/** The pids `lsof` names as holding the file; none means nothing holds it. A missing `lsof` fails, and fails closed. */
const holdersOf = (deps: Deps, file: string) =>
  deps.spawner.string(ChildProcess.make('lsof', ['-t', file], { stdin: 'ignore' })).pipe(
    Effect.map(output =>
      output
        .split('\n')
        .map(line => line.trim())
        .filter(line => line.length > 0),
    ),
  )

/** The repository's git directory, as `jj git root` names it (colocated or not); a project that is not jj's has none. */
const gitDirOf = (deps: Deps, project: string) =>
  deps.jj.text(['git', 'root'], { cwd: project, ignoreWorkingCopy: true }).pipe(
    Effect.map(output => Option.some(output.trim()).pipe(Option.filter(dir => dir.length > 0))),
    Effect.orElseSucceed(() => Option.none<string>()),
  )

const inspectLock = Effect.fn('git lock inspect')(function* (deps: Deps, project: string, lock: string) {
  const info = yield* deps.fs.stat(lock).pipe(Effect.option)
  if (Option.isNone(info)) return Option.none<LockEntry>()
  const now = yield* Clock.currentTimeMillis
  const modified = Option.match(info.value.mtime, { onNone: () => now, onSome: date => date.getTime() })
  if (now - modified < staleLockMillis) return Option.none<LockEntry>()
  const holders = yield* Effect.result(holdersOf(deps, lock))
  const blocker = Result.isFailure(holders)
    ? `Could not check what holds ${lock} (lsof failed: ${holders.failure.message}); install lsof, then run leftovers.list again.`
    : holders.success.length > 0
      ? `Process ${holders.success.join(', ')} holds it: a git or jj is still writing refs. Wait for it to end, then run leftovers.list again.`
      : null
  const leftover: Leftover = {
    id: `git-lock:${lock}`,
    kind: 'git-lock',
    title: deps.path.basename(lock),
    detail: `${lock}; left by a crashed git or jj, it makes every jj command in this repository fail. Removing deletes the lock file.`,
    since: modified,
    removable: blocker === null,
    blocker,
    owner: null,
    ownerGone: false,
    project,
    path: lock,
  }

  return Option.some({ leftover, lock })
})

/** Every known project's stale `packed-refs.lock`, one entry per repository even when several projects share it. */
const scanLocks = Effect.fn('git lock scan')(function* (deps: Deps, criteria: Criteria) {
  // A lock belongs to the repository, never to a thread: a thread's own cleanup plan has none.
  if (criteria.thread !== undefined && criteria.thread !== null) return []
  const kernel = yield* Kernel
  const recorded = yield* kernel.invoke(workspacesList, criteria.project === null ? {} : { project: criteria.project })
  const projects = [...new Set(recorded.map(workspace => workspace.project))]
  const gitDirs = yield* Effect.forEach(projects, project => Effect.map(gitDirOf(deps, project), dir => ({ project, dir })), { concurrency: 2 })
  const byLock = new Map<string, string>()
  for (const { project, dir } of gitDirs) {
    if (Option.isNone(dir)) continue
    const lock = deps.path.join(dir.value, 'packed-refs.lock')
    if (!byLock.has(lock)) byLock.set(lock, project)
  }
  const found = yield* Effect.forEach([...byLock], ([lock, project]) => inspectLock(deps, project, lock), { concurrency: 2 })

  return found.flatMap(entry => (Option.isSome(entry) ? [entry.value] : []))
})

const lockFinding = (entries: ReadonlyArray<LockEntry>): DoctorFinding =>
  entries.length === 0
    ? { check: 'git-lock', status: 'ok', summary: 'no stale packed-refs.lock in a known repository', hint: null }
    : {
        check: 'git-lock',
        status: 'warn',
        summary: `stale ${entries.map(entry => entry.lock).join(', ')}: every jj command in that repository fails until it is gone`,
        hint: 'Run leftovers.list with the git-lock kind, then leftovers.remove the ids it shows as removable.',
      }

const withFinding = (report: DoctorReport, finding: DoctorFinding): DoctorReport => {
  const findings = [...report.findings, finding]
  const worst = findings.some(each => each.status === 'fail') ? 'fail' : findings.some(each => each.status === 'warn') ? 'warn' : 'ok'

  return { worst, findings }
}

/**
 * Leftovers of crashed git writers: a repository's `packed-refs.lock` older than two minutes that no process holds
 * (`lsof`). Reap re-reads it and deletes only that file, only while it is still stale and unheld.
 */
export const gitLockLeftovers = (deps: Deps) => {
  const scan = (criteria: Criteria) =>
    scanLocks(deps, criteria).pipe(
      Effect.map(entries => entries.map(entry => entry.leftover)),
      Effect.mapError(leftoverFailure),
    )

  const reap = (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
    Effect.gen(function* () {
      const fresh = yield* scanLocks(deps, input)
      const byId = new Map(fresh.map(entry => [entry.leftover.id, entry]))
      return yield* Effect.forEach(input.ids, (id): Effect.Effect<Outcome> => {
        const entry = byId.get(id)
        if (entry === undefined) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
        if (!entry.leftover.removable) return Effect.succeed({ id, removed: false, message: entry.leftover.blocker ?? 'Not removable.' })
        return deps.fs.remove(entry.lock).pipe(
          Effect.as<Outcome>({ id, removed: true, message: 'Stale lock removed.' }),
          Effect.catch((error): Effect.Effect<Outcome> => Effect.succeed({ id, removed: false, message: `Removing the lock failed: ${error.message}` })),
        )
      })
    }).pipe(Effect.mapError(leftoverFailure))

  return [
    whenLoaded(contribute(leftoversScan).impl({ name: 'workspace-git-lock', match: { keys: ['git-lock'] }, run: scan })),
    whenLoaded(contribute(leftoversReap).impl({ name: 'workspace-git-lock', match: { keys: ['git-lock'] }, run: reap })),
    // `notre doctor` names the lock; removing it stays a person-confirmed leftovers.remove.
    whenLoaded(
      contribute(installationDoctor).finalize({
        name: 'git-lock',
        map: report =>
          scanLocks(deps, { project: null }).pipe(
            Effect.map(lockFinding),
            Effect.catch(() =>
              Effect.succeed<DoctorFinding>({
                check: 'git-lock',
                status: 'skipped',
                summary: 'the known repositories could not be read',
                hint: 'Run leftovers.list with the git-lock kind to see the error.',
              }),
            ),
            Effect.map(finding => withFinding(report, finding)),
          ),
      }),
    ),
  ]
}
