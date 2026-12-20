import type { HostShape } from '@notrecode/host'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import { Clock, Effect, type FileSystem, Option, type Path, Stream } from 'effect'
import { type Leftover, leftoverFailure, type LeftoverOwner, type Outcome, type OwnedRecord, type OwnerState } from './contracts.ts'
import { leftoversOwnerGone } from './contracts.ts'
import type { Owners } from './owners.ts'

/**
 * The `owned` kind: what a starter recorded in the ledger, listed once the thread, run, test or person that owns it is
 * gone. Removal is the only place this package ends a process or deletes a folder itself, so each record carries the proof
 * it takes: a pid is signalled only while the live command line still equals the one recorded at start, and a folder is
 * deleted only while it holds the marker file the starter wrote inside it. Every doubt is a refusal naming the record, and
 * never a guess (executor rule 10).
 *
 * The services come from the plugin's setup rather than from each call: an operation implementation may only reach
 * `Kernel`, so a missing `Host`, spawner or filesystem is a refusal with a recovery path, not a defect at call time.
 */

const dayMillis = 86_400_000
const stopGraceMs = 2_000

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/** What the ledger needs to list and remove an owned record, resolved once when the plugin loads. */
export interface OwnedDeps {
  readonly owners: Owners
  readonly home: string
  readonly host: Option.Option<HostShape>
  readonly spawner: Option.Option<Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>>
  readonly fs: Option.Option<FileSystem.FileSystem>
  readonly path: Option.Option<Path.Path>
}

const missing = (what: string) => ({
  removed: false,
  message: `this installation cannot ${what}: provide Host, ChildProcessSpawner, FileSystem and Path (NodeServices.layer) to the kernel, then retry.`,
})

/** How the preview names an owner: the thread it serves, else the pid that started it, else the participant. */
const ownerLabel = (owner: LeftoverOwner): string => {
  if (owner.thread !== null) return `thread ${owner.thread}`
  if (owner.pid !== null) return `pid ${owner.pid}${owner.test ? ' (a test run)' : ''}`
  if (owner.by === null) return 'an unknown owner'
  return `${owner.by.kind} ${owner.by.id}`
}

/** One record's owner: `unknown` whenever no plugin answers, so a doubt keeps the row out of the preview and removal. */
const ownerStateOf = (owner: LeftoverOwner): Effect.Effect<OwnerState, InvokeError, Kernel> =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(leftoversOwnerGone, owner)),
    Effect.catchTag('ResolutionError', (error): Effect.Effect<OwnerState> =>
      Effect.succeed({ state: 'unknown', reason: `no plugin can tell whether ${ownerLabel(owner)} is gone: ${error.message}`, since: null }),
    ),
    Effect.catch((error): Effect.Effect<OwnerState> => Effect.succeed({ state: 'unknown', reason: leftoverFailure(error).message, since: null })),
  )

/** Where the thing runs, when the record names a worker or an epoch: a move's leftovers are on the machine that moved. */
const whereOf = (record: OwnedRecord): string =>
  record.worker === null && record.epoch === null ? '' : ` on worker ${record.worker ?? 'unnamed'}, epoch ${record.epoch ?? 'unnamed'}`

/** Why the preview calls a record blocked: nothing removal could prove it started. */
const unprovedBlocker = 'This record has neither a pid nor a marked folder: it cannot prove what to remove. Delete the leftover yourself.'

/** The kinds the ledger cannot release by pid or marker: each needs the plugin that owns it (a ref, a trigger, an inbox). */
const releasedByOwner: ReadonlySet<OwnedRecord['kind']> = new Set(['bookmark', 'remote-branch', 'trigger', 'notification'])

/** Why a record is kept, or null when its own proof lets removal act. */
const blockerOf = (record: OwnedRecord): string | null => {
  if (releasedByOwner.has(record.kind))
    return `No plugin releases a ${record.kind} yet: release it yourself (a remote branch only once its commits are on trunk, a notification by archiving it).`
  return hasRemovalProof(record) ? null : unprovedBlocker
}

/**
 * The one proof test the preview, its explanation and removal share: a pid together with the command line recorded at
 * start (the pid is signalled only while the live line still equals it), or a folder together with the marker naming
 * the record. A pid without its command line proves nothing, so such a record is listed and never claimed removable.
 */
const hasRemovalProof = (record: {
  readonly pid: number | null
  readonly command: string | null
  readonly path: string | null
  readonly marker: string | null
}): boolean => (record.pid !== null && record.command !== null) || (record.pid === null && record.path !== null && record.marker !== null)

/** What removal would do, said in the item's own line so the preview explains itself without a second read. */
const removalOf = (record: OwnedRecord): string => {
  if (!hasRemovalProof(record)) return 'removing is refused: no recorded command line or marked folder proves what to remove'
  if (record.pid !== null && record.command !== null)
    return `removing stops pid ${record.pid} once its whole command line still equals the one recorded at start`
  return `removing deletes ${record.path} once its marker ${record.marker} still names this record`
}

/** The records the ledger holds whose owner is gone, as leftovers of kind `owned`. */
export const ownedScan = (deps: { readonly owners: Owners }) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const thread = criteria.thread ?? null
    const records = (yield* deps.owners.list).filter(record => thread === null || record.owner.thread === thread)
    const judged = yield* Effect.forEach(records, record => Effect.map(ownerStateOf(record.owner), state => ({ record, state })), { concurrency: 8 })

    // A thread's cleanup lists every row it owns at any age; a row whose owner is not gone is listed blocked, never removed.
    return judged
      .filter(({ record, state }) => (thread === null ? state.state === 'gone' && record.startedAt <= cutoff : true))
      .map(({ record, state }): Leftover => {
        const gone = state.state === 'gone'
        const blocker = gone
          ? blockerOf(record)
          : `Thread ${thread} is not gone (${state.reason}): archive it first; nothing of an open or unreadable thread is released.`
        return {
          id: record.id,
          kind: 'owned',
          title: record.title,
          detail: gone
            ? `${record.detail} — started by ${ownerLabel(record.owner)}${whereOf(record)}, which is gone (${state.reason}); ${removalOf(record)}`
            : `${record.detail} — started by ${ownerLabel(record.owner)}${whereOf(record)}`,
          owner: record.owner,
          ownerGone: gone,
          since: record.startedAt,
          path: record.path,
          removable: blocker === null,
          blocker,
        }
      })
  }).pipe(Effect.withSpan('leftovers scan owned'), Effect.mapError(leftoverFailure))

/** The command line the operating system reports for `pid`, or `None` when it no longer runs (or cannot be read). */
const liveCommand = Effect.fn('leftovers owned live command')(function* (spawner: Effect.Success<typeof ChildProcessSpawner.ChildProcessSpawner>, pid: number) {
  const output = yield* Effect.scoped(
    Effect.gen(function* () {
      // `-ww` keeps the whole argv on one line: a narrow `ps` truncates it, and a truncated line is exactly the partial
      // evidence this match refuses. The line is compared as reported, never rebuilt from arguments.
      const handle = yield* spawner.spawn(
        ChildProcess.make('ps', ['-p', String(pid), '-ww', '-o', 'command='], { stdin: 'ignore', forceKillAfter: '2 seconds' }),
      )
      const [code, text] = yield* Effect.all([handle.exitCode, Stream.mkString(Stream.decodeText(handle.stdout))], { concurrency: 'unbounded' })

      return { code: Number(code), text: (text ?? '').trim() }
    }),
  ).pipe(Effect.option)

  if (Option.isNone(output)) return Option.none<string>()
  if (output.value.code !== 0 || output.value.text === '') return Option.none<string>()
  return Option.some(output.value.text)
})

/**
 * Stops one pid this record started, and proves it is gone before answering `removed: true`. The proof is the whole
 * command line the record captured at start, compared to the whole live line after both lose only their leading and
 * trailing whitespace: a line the live one merely contains (a shorter witness), or that merely contains the live one (a
 * longer one), proves nothing about which process holds the pid, so it is refused. Refusals name the pid and the record,
 * never the argv they read: a command line can carry a path or a secret.
 */
const stopRecordedPid = (deps: OwnedDeps, record: { readonly id: string; readonly pid: number; readonly command: string }) => {
  if (Option.isNone(deps.host)) return Effect.succeed(missing(`stop pid ${record.pid}`))
  if (Option.isNone(deps.spawner)) return Effect.succeed(missing(`read the command line of pid ${record.pid}`))
  const host = deps.host.value
  const spawner = deps.spawner.value
  return Effect.gen(function* () {
    if (!(yield* host.isAlive(record.pid))) return { removed: true, message: `Pid ${record.pid} already exited.` }
    const live = yield* liveCommand(spawner, record.pid)
    if (Option.isNone(live))
      return {
        removed: false,
        message: `Pid ${record.pid} is alive but its command line cannot be read, so this record cannot prove it started it. Nothing was signalled.`,
      }
    if (live.value !== record.command.trim())
      return {
        removed: false,
        message: `Pid ${record.pid} no longer runs exactly the command line ${record.id} recorded at start for it: the pid was reused, so nothing was signalled. Stop it yourself if it is still yours.`,
      }
    yield* host.signalGroup({ pid: record.pid, signal: 'SIGTERM' })
    const deadline = (yield* Clock.currentTimeMillis) + stopGraceMs
    const wait = (): Effect.Effect<boolean> =>
      Effect.gen(function* () {
        if (!(yield* host.isAlive(record.pid))) return true
        if ((yield* Clock.currentTimeMillis) >= deadline) return false
        yield* Effect.sleep('50 millis')
        return yield* wait()
      })
    if (!(yield* wait())) yield* host.signalGroup({ pid: record.pid, signal: 'SIGKILL' })
    yield* Effect.sleep('50 millis')
    if (yield* host.isAlive(record.pid)) return { removed: false, message: `Pid ${record.pid} ignored SIGTERM and SIGKILL; stop it yourself.` }

    return { removed: true, message: 'Stopped.' }
  }).pipe(
    Effect.catch((error): Effect.Effect<{ removed: boolean; message: string }> =>
      Effect.succeed({ removed: false, message: `Stopping pid ${record.pid} failed: ${leftoverFailure(error).message}` }),
    ),
  )
}

/**
 * Deletes one folder this record started, and only while its marker still names the record and the process group it
 * recorded as running inside (a scratch dev server) is gone.
 */
const removeRecordedPath = (
  deps: OwnedDeps,
  record: { readonly id: string; readonly path: string; readonly marker: string; readonly processGroup: number | null },
) => {
  if (Option.isNone(deps.fs) || Option.isNone(deps.path)) return Effect.succeed(missing(`delete ${record.path}`))
  if (record.processGroup !== null && Option.isNone(deps.host)) return Effect.succeed(missing(`check process group ${record.processGroup}`))
  const fs = deps.fs.value
  const path = deps.path.value
  return Effect.gen(function* () {
    const root = path.resolve(record.path)
    if (record.processGroup !== null && Option.isSome(deps.host) && (yield* deps.host.value.isGroupAlive(record.processGroup)))
      return {
        removed: false,
        message: `Process group ${record.processGroup} still runs inside ${root}: stop it first (a scratch instance's \`down\`). Nothing was deleted.`,
      }
    const exists = yield* fs.exists(root)
    if (!exists) return { removed: true, message: `Already gone: ${root} did not exist.` }
    const marker = yield* fs.readFileString(record.marker).pipe(
      Effect.map(Option.some),
      Effect.catch(() => Effect.succeed(Option.none<string>())),
    )
    if (Option.isNone(marker) || marker.value.trim() !== record.id)
      return {
        removed: false,
        message: `${root} does not carry the marker this record wrote (${record.marker}), so it is not proven to be this record's own folder. Nothing was deleted.`,
      }
    yield* fs.remove(root, { recursive: true })
    const gone = !(yield* fs.exists(root).pipe(Effect.orElseSucceed(() => true)))

    return gone ? { removed: true, message: 'Deleted.' } : { removed: false, message: `${root} still exists after the delete; check its permissions.` }
  }).pipe(
    Effect.catch((error): Effect.Effect<{ removed: boolean; message: string }> =>
      Effect.succeed({ removed: false, message: `Deleting ${record.path} failed: ${leftoverFailure(error).message}` }),
    ),
  )
}

/** Removes only the ids a fresh scan still lists as removable, and only once the record's own proof holds. */
export const ownedReap = (deps: OwnedDeps) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const fresh = yield* ownedScan(deps)(input)
    const listed = new Set(fresh.filter(item => item.removable).map(item => item.id))
    return yield* Effect.forEach(
      input.ids,
      id =>
        Effect.gen(function* () {
          if (!listed.has(id))
            return {
              id,
              removed: false,
              message: 'Not a current leftover: run leftovers.list again (a record whose owner is gone is listed after the grace period).',
            }
          const records = yield* deps.owners.list
          const record = records.find(entry => entry.id === id)
          if (record === undefined) return { id, removed: false, message: 'The ledger no longer holds this record: nothing was removed.' }
          const state = yield* ownerStateOf(record.owner)
          if (state.state !== 'gone') return { id, removed: false, message: `The owner is ${state.state} (${state.reason}): nothing was removed.` }
          const proof =
            record.pid !== null && record.command !== null
              ? yield* stopRecordedPid(deps, { id: record.id, pid: record.pid, command: record.command })
              : record.pid === null && record.path !== null && record.marker !== null
                ? yield* removeRecordedPath(deps, { id: record.id, path: record.path, marker: record.marker, processGroup: record.processGroup })
                : {
                    removed: false,
                    message: 'This record has neither a pid nor a marked folder: it cannot prove what to remove. Delete the leftover yourself.',
                  }
          if (!proof.removed) return { id, removed: false, message: proof.message }
          yield* deps.owners.forget(id).pipe(Effect.ignore)

          return { id, removed: true, message: proof.message }
        }).pipe(Effect.catch((error): Effect.Effect<Outcome> => Effect.succeed({ id, removed: false, message: leftoverFailure(error).message }))),
      { concurrency: 2 },
    )
  }).pipe(Effect.withSpan('leftovers reap owned'), Effect.mapError(leftoverFailure))
