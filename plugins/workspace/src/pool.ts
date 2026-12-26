import { Clock, Effect, Exit, type FileSystem, Option, type Path, Semaphore } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { checkout } from './checkout.ts'
import { FolderProcesses } from './folder-processes.ts'
import { FolderRemoval } from './folder-removal.ts'
import type { Jj } from './jj.ts'
import type { PooledFolder, PoolStore } from './pool-store.ts'

/** Below this much free space nothing is made ahead. */
const minFreeBytes = 8 * 1024 ** 3
/** A folder this old is made anew once main moved: the further main is, the longer the move takes. */
const maxAgeMs = 2 * 24 * 3_600_000
/** A making or a hand-over that takes longer than this was killed: a setup command alone may take ten minutes. */
const abandonedMs = 3_600_000

interface Failure {
  readonly message: string
}

/** What the pool asks of its host. Each answer that fails stops the pool, never the thread that waits for a workspace. */
export interface PoolDeps {
  readonly jj: Jj
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly store: PoolStore
  /** How many folders the project keeps waiting; 0 is off. */
  readonly size: (project: string) => Effect.Effect<number, Failure>
  /** The commit a new workspace of the project starts from. */
  readonly base: (project: string) => Effect.Effect<string, Failure>
  /** The folder that holds the project's workspaces. */
  readonly directory: (project: string) => string
  /** The project's own setup, in a folder made ahead (`thread` null) and again when a thread gets it. */
  readonly prepare: (folder: Pick<PooledFolder, 'name' | 'project' | 'path' | 'thread'>) => Effect.Effect<void, Failure>
  readonly freeBytes: (path: string) => Effect.Effect<number, Failure>
  /** Whether a landing check runs on this machine. */
  readonly isLanding: Effect.Effect<boolean, Failure>
  /** Whether a thread's workspace record names this folder. */
  readonly isThreadFolder: (path: string) => Effect.Effect<boolean, Failure>
}

/** What a refill did, and why it stopped short of the size: too little free space, or a landing check. */
interface Refilled {
  readonly made: number
  readonly removed: number
  readonly held: 'space' | 'landing' | null
}

/**
 * Workspace folders made before a thread needs one. The record decides everything: a folder is handed out only when it is
 * `ready` there, and only the folders it names are ever removed. What cannot be judged stays on disk and leaves the
 * record, so `leftovers.list` shows it to a person.
 */
export const makePool = Effect.fn('workspace pool make')(function* (deps: PoolDeps) {
  const { jj, fs, path, spawner, store } = deps
  const oneRefill = yield* Semaphore.make(1)

  /** Untouched: an empty change right on `commit`. This read records the folder's files first. */
  const isClean = (folder: string, commit: string) =>
    jj
      .text(['log', '--no-graph', '-r', '@', '-T', 'if(empty, "empty", "changed") ++ " " ++ parents.map(|c| c.commit_id()).join(" ")'], { cwd: folder })
      .pipe(Effect.map(state => state === `empty ${commit}`))

  /** Deletes a folder this process made or claimed, with jj's record of it. */
  const erase = (folder: Pick<PooledFolder, 'name' | 'project' | 'path'>) =>
    Effect.gen(function* () {
      yield* jj.text(['workspace', 'forget', folder.name], { cwd: folder.project, ignoreWorkingCopy: true }).pipe(Effect.ignore)
      yield* FolderRemoval.remove({ fs, spawner }, folder.path)
      yield* store.forget(folder.name)
    }).pipe(Effect.uninterruptible)

  /** Removes a claimed folder when nothing would be lost with it, and says whether it did. */
  const eraseClean = (folder: Pick<PooledFolder, 'name' | 'project' | 'path'>, commit: string) =>
    Effect.gen(function* () {
      if (yield* fs.exists(folder.path)) {
        // Somebody works in it: the record keeps it, and a later refill asks again.
        const holders = yield* FolderProcesses.workingIn({ fs, spawner }, folder.path)
        if (holders.length > 0) return false
        if (!(yield* isClean(folder.path, commit).pipe(Effect.orElseSucceed(() => false)))) {
          yield* Effect.logWarning('workspace pool: a waiting folder has changes or cannot be read, so it stays; see `notre leftovers list`', {
            folder: folder.path,
          })
          yield* store.forget(folder.name)
          return false
        }
      }
      yield* erase(folder)

      return true
    })

  /** Clears what is too much, too old or was left by a killed process, and counts the folders removed. */
  const tidy = Effect.fn('workspace pool tidy')(function* (project: string, input: { readonly size: number; readonly base: string | null }) {
    const now = yield* Clock.currentTimeMillis
    const folders = (yield* store.list()).filter(folder => folder.project === project)
    const isOld = (folder: PooledFolder) => now - folder.createdAt > maxAgeMs && input.base !== null && folder.commit !== input.base
    const kept = folders
      .filter(folder => folder.state === 'ready' && !isOld(folder))
      .toReversed()
      .slice(0, input.size)
    let removed = 0
    for (const folder of folders) {
      const since = folder.state === 'taken' ? (folder.takenAt ?? folder.createdAt) : folder.createdAt
      if (folder.state === 'ready' ? kept.includes(folder) : now - since <= abandonedMs) continue
      if (folder.state === 'taken' && (yield* deps.isThreadFolder(folder.path))) {
        yield* store.forget(folder.name)
        continue
      }
      if (!(yield* store.claim(folder, now))) continue
      if (yield* eraseClean(folder, folder.commit)) removed += 1
    }

    return removed
  })

  /** Makes one folder; false when the project has enough. Whatever stops it, no half-made folder stays. */
  const makeOne = Effect.fn('workspace pool folder')(function* (project: string, input: { readonly size: number; readonly base: string }) {
    const name = `thread-pool-${globalThis.crypto.randomUUID().slice(0, 8)}`
    const directory = deps.directory(project)
    const folder = { name, project, path: path.join(directory, name), commit: input.base, createdAt: yield* Clock.currentTimeMillis }

    return yield* Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        if (Option.isNone(yield* store.begin(folder, input.size))) return false
        yield* restore(
          Effect.gen(function* () {
            yield* fs.makeDirectory(directory, { recursive: true })
            yield* checkout({ jj, spawner, project, directory: folder.path, name, revision: input.base })
            yield* deps.prepare({ ...folder, thread: null })
            if (!(yield* isClean(folder.path, input.base)))
              return yield* Effect.fail({
                message: `The new workspace is not clean after its setup, so it cannot wait for a thread. Make the setup commands of ${project} write only ignored files.`,
              })
          }),
        ).pipe(Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : erase(folder).pipe(Effect.ignore))))

        return yield* store.ready(name)
      }),
    )
  })

  const heldBy = (directory: string) =>
    Effect.gen(function* () {
      if (yield* deps.isLanding) return 'landing' as const
      // Not every project has the folder yet; its parent is on the same disk.
      const measured = (yield* fs.exists(directory)) ? directory : path.dirname(directory)
      const free = yield* deps.freeBytes(measured).pipe(Effect.orElseSucceed(() => 0))

      return free < minFreeBytes ? ('space' as const) : null
    })

  return {
    /** Brings the project's waiting folders to its size, one at a time. Size 0 removes the clean ones. */
    refill: Effect.fn('workspace pool refill')(function* (project: string) {
      const size = yield* deps.size(project)
      const base = size === 0 ? null : yield* deps.base(project)
      const removed = yield* tidy(project, { size, base })
      let made = 0
      let held: Refilled['held'] = null
      while (base !== null && made < size) {
        const waiting = (yield* store.list()).filter(folder => folder.project === project && folder.state !== 'taken').length
        if (waiting >= size) break
        held = yield* heldBy(deps.directory(project))
        if (held !== null || !(yield* makeOne(project, { size, base }))) break
        made += 1
      }

      return { made, removed, held } satisfies Refilled
    }, oneRefill.withPermit),

    /**
     * A waiting folder for this thread, on the wanted commit and set up for it. None on any doubt: the caller then makes
     * a workspace as if there were no pool. The caller forgets the record (`settled`) once the thread's own one exists.
     */
    take: Effect.fn('workspace pool take')(
      function* (input: { readonly project: string; readonly thread: string; readonly revision: string }) {
        if ((yield* deps.size(input.project)) === 0) return Option.none<PooledFolder>()
        const taken = yield* store.take({ project: input.project, thread: input.thread, at: yield* Clock.currentTimeMillis })
        if (Option.isNone(taken)) return taken
        const folder = taken.value
        const handOver = Effect.gen(function* () {
          if (!(yield* isClean(folder.path, folder.commit))) return false
          yield* jj.text(['new', input.revision], { cwd: folder.path })
          yield* deps.prepare(folder)
          return yield* isClean(folder.path, input.revision)
        })
        const usable = yield* handOver.pipe(
          Effect.catch(error =>
            Effect.logWarning('workspace pool: a waiting folder could not be used, so the workspace is made anew', {
              folder: folder.path,
              error: error.message,
            }).pipe(Effect.as(false)),
          ),
        )
        if (usable) return taken
        // It stands on its own commit or on the wanted one, whichever step failed.
        const at = (yield* isClean(folder.path, input.revision).pipe(Effect.orElseSucceed(() => false))) ? input.revision : folder.commit
        yield* eraseClean(folder, at)

        return Option.none<PooledFolder>()
      },
      (effect, input) =>
        effect.pipe(
          Effect.catch(error =>
            Effect.logWarning('workspace pool: no folder was handed out', { project: input.project, error: error.message }).pipe(
              Effect.as(Option.none<PooledFolder>()),
            ),
          ),
        ),
    ),

    /** The thread's own record names the folder now. */
    settled: (name: string) => store.forget(name),
  }
})
