import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversDetail, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, LeftoverDetail, Outcome } from '@notrecode/leftovers/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { Clock, Effect, type FileSystem, Option, type Path, type PlatformError, Result, Schema } from 'effect'
import type { GitCommandFailed, JjCommandFailed, Workspace } from './contracts.ts'
import { workspacesList } from './contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'

/**
 * Leftover kind `thread-output`: the archives and build folders an archived thread left in its workspace's `.tmp`, once
 * its work landed. The workspace itself stays (the `workspace` kind owns it), and so does everything else in `.tmp`:
 * reports, pictures, patches, logs, and any folder that holds a secret, a database or a repository. The rule names what
 * may go and keeps the rest, so a file it does not know is never deleted.
 */

const dayMillis = 86_400_000
const prefix = 'thread-output:'
const scratchFolder = '.tmp'

/** Entries one thread's `.tmp` may hold before the read stops: past it the row says so and nothing is removed. */
const entryLimit = 100_000

const archiveName = /\.(?:tar|tgz|tbz2?|txz|tzst|zip)$|\.tar\.(?:gz|zst|xz|bz2|br|lz4)$/iu

/** An archive named after what a person keeps is kept: nothing here opens an archive to look. */
const keptArchiveName = /patch|report|screen|shot|captur|evidence|proof|trace|backup|export|keep/iu

/** Names a build writes to. The name alone never decides: a topic folder may be called `build` too (`isBuild`). */
const buildName = /^(?:dist|build|out)(?:-.+)?$/u

const codeFile = /\.(?:[cm]?js|css|wasm)$/iu
const sourceFile = /\.(?:[cm]?[jt]s|css|wasm|map)$/iu

/** Reports, patches, logs and recordings: one of them inside a build-named folder keeps the whole folder. */
const keptFile = /\.(?:md|markdown|txt|log|jsonl|csv|tsv|pdf|patch|diff|har|mp4|webm|mov|cpuprofile|heapsnapshot|zip)$/iu
const pictureFile = /\.(?:png|jpe?g|webp|gif|avif)$/iu

/** Where a web build keeps the pictures it ships; a picture anywhere else is somebody's capture. */
const buildAssetFolders: ReadonlySet<string> = new Set(['icons', 'assets'])

/** Credentials, databases and repositories: the folder that holds one is kept whole, with everything below it. */
const protectedName =
  /^\.env|^\.alchemy$|^\.git$|^\.jj$|^secrets?$|secret|credential|^auth.*\.json$|^id_(?:rsa|ed25519)|\.(?:pem|key|p12|sqlite3?|db)(?:-wal|-shm)?$/iu

/** A bundled chunk named `secrets-panel.mjs` is code, not a secret. */
const isProtected = (name: string) => protectedName.test(name) && !sourceFile.test(name)

interface Deps {
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** How many revisions the workspace holds that auto-archive and `workspaces.remove` count as unlanded. */
  readonly unlanded: (workspace: Workspace) => Effect.Effect<number, JjCommandFailed | GitCommandFailed>
}

/** One archive or build folder: its path below the workspace (a folder ends in `/`) and what it holds. */
interface Output {
  readonly path: string
  readonly sizeBytes: number
}

class TooManyEntries extends Schema.TaggedError<TooManyEntries>()('TooManyEntries', { message: Schema.String, hint: Schema.String }) {}

/** Reads one `.tmp`. Links are neither followed nor listed, and `node_modules` is skipped: its files are the store's. */
const makeReader = (deps: Deps, root: string) => {
  let entriesLeft = entryLimit

  const entriesOf = (relative: string) =>
    deps.fs.readDirectoryEntries(deps.path.join(root, relative)).pipe(
      Effect.tap(entries => {
        entriesLeft -= entries.length
        return entriesLeft < 0
          ? Effect.fail(
              new TooManyEntries({
                message: `${deps.path.join(root, scratchFolder)} holds more than ${String(entryLimit)} entries`,
                hint: 'Look through that folder by hand and delete what is not needed.',
              }),
            )
          : Effect.void
      }),
    )
  const sizeOf = (relative: string) => Effect.map(deps.fs.stat(deps.path.join(root, relative)), info => Number(info.size))

  type Build = { readonly sizeBytes: number; readonly code: boolean }
  type ReadError = PlatformError.PlatformError | TooManyEntries

  /** The size of a folder that holds only what a build writes, or `None` as soon as one entry is anything else. */
  const buildOf = (relative: string, inAssets: boolean): Effect.Effect<Option.Option<Build>, ReadError> =>
    Effect.gen(function* () {
      let sizeBytes = 0
      let code = false
      for (const entry of yield* entriesOf(relative)) {
        const at = `${relative}/${entry.name}`
        if (isProtected(entry.name)) return Option.none()
        if (entry.type === 'SymbolicLink') continue
        if (entry.type === 'Directory') {
          const inner = yield* buildOf(at, inAssets || buildAssetFolders.has(entry.name))
          if (Option.isNone(inner)) return Option.none()
          sizeBytes += inner.value.sizeBytes
          code ||= inner.value.code
          continue
        }
        if (entry.type !== 'File' || keptFile.test(entry.name) || (pictureFile.test(entry.name) && !inAssets)) return Option.none()
        code ||= codeFile.test(entry.name)
        sizeBytes += yield* sizeOf(at)
      }

      return Option.some({ sizeBytes, code })
    })

  const outputsIn = (relative: string): Effect.Effect<ReadonlyArray<Output>, ReadError> =>
    Effect.gen(function* () {
      const entries = yield* entriesOf(relative)
      if (entries.some(entry => isProtected(entry.name))) return []
      const found: Array<Output> = []
      for (const entry of entries) {
        const at = `${relative}/${entry.name}`
        if (entry.type === 'File' && archiveName.test(entry.name) && !keptArchiveName.test(entry.name)) {
          found.push({ path: at, sizeBytes: yield* sizeOf(at) })
        } else if (entry.type === 'Directory' && entry.name !== 'node_modules') {
          const build = buildName.test(entry.name) ? yield* buildOf(at, false) : Option.none()
          if (Option.isSome(build) && build.value.code) found.push({ path: `${at}/`, sizeBytes: build.value.sizeBytes })
          else found.push(...(yield* outputsIn(at)))
        }
      }

      return found
    })

  return Effect.gen(function* () {
    const top = yield* deps.fs.readDirectoryEntries(root)
    // A `.tmp` that is a link belongs to whatever it points at.
    if (!top.some(entry => entry.name === scratchFolder && entry.type === 'Directory')) return []
    return yield* outputsIn(scratchFolder)
  })
}

/** What the repository tracks below `.tmp`: a tracked file is work, whatever its name. */
const trackedOf = Effect.fn('thread output tracked')(function* (deps: Deps, workspace: Workspace) {
  // The folder of a `multi` workspace is no repository, so nothing tracks what sits beside its members.
  if (workspace.vcs === 'multi') return []
  const output =
    workspace.vcs === 'jj'
      ? yield* deps.jj.text(['file', 'list', '-r', '@', `root:${JSON.stringify(scratchFolder)}`], { cwd: workspace.path, ignoreWorkingCopy: true })
      : yield* deps.git.text(['ls-files', '--', scratchFolder], { cwd: workspace.path })

  return output.split('\n').filter(line => line.length > 0)
})

const outputsOf = Effect.fn('thread output read')(function* (deps: Deps, workspace: Workspace) {
  const outputs = yield* makeReader(deps, workspace.path)
  if (outputs.length === 0) return outputs
  const tracked = yield* trackedOf(deps, workspace)

  return outputs.filter(output => !tracked.some(file => file === output.path || file.startsWith(output.path)))
})

const sizeSum = (outputs: ReadonlyArray<Output>) => outputs.reduce((total, output) => total + output.sizeBytes, 0)

const describeOutputs = (outputs: ReadonlyArray<Output>) => {
  const largest = outputs.toSorted((a, b) => b.sizeBytes - a.sizeBytes || a.path.localeCompare(b.path)).slice(0, 3)
  const rest = outputs.length - largest.length
  return `${largest.map(output => output.path).join(', ')}${rest === 0 ? '' : ` and ${String(rest)} more`}`
}

interface Criteria {
  readonly olderThanDays: number
  readonly project: string | null
}

type Found = { readonly item: Leftover; readonly root: string; readonly outputs: ReadonlyArray<Output> }

/** The rows, each with the paths it stands for; `only` narrows the read to the rows an action or a preview names. */
const find = Effect.fn('thread output find')(function* (deps: Deps, criteria: Criteria, only?: ReadonlySet<string>) {
  const kernel = yield* Kernel
  const cutoff = (yield* Clock.currentTimeMillis) - criteria.olderThanDays * dayMillis
  const workspaces = yield* kernel.invoke(workspacesList, criteria.project === null ? {} : { project: criteria.project })
  const found = yield* Effect.forEach(
    workspaces.filter(workspace => only === undefined || only.has(`${prefix}${workspace.thread}`)),
    workspace =>
      Effect.gen(function* () {
        const thread = yield* kernel.invoke(threadsGet, { thread: workspace.thread }).pipe(
          Effect.map(Option.some),
          Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
        )
        // A purged thread's whole workspace is a leftover already, and a checkout that is gone holds nothing.
        if (Option.isNone(thread) || thread.value.archivedAt === null || thread.value.archivedAt > cutoff) return undefined
        if (!(yield* deps.fs.exists(workspace.path).pipe(Effect.orElseSucceed(() => false)))) return undefined
        const row = {
          id: `${prefix}${workspace.thread}`,
          kind: 'thread-output',
          title: thread.value.title,
          since: thread.value.archivedAt,
          owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
          ownerGone: true,
          project: workspace.project,
          path: workspace.path,
        }
        const read = yield* Effect.result(outputsOf(deps, workspace))
        if (Result.isFailure(read))
          return {
            item: {
              ...row,
              detail: `the archives and build folders in ${deps.path.join(workspace.path, scratchFolder)} are unknown`,
              removable: false,
              blocker: `Its ${scratchFolder} could not be read (${leftoverFailure(read.failure).message}), so nothing there is removed: look through that folder by hand.`,
            },
            root: workspace.path,
            outputs: [],
          } satisfies Found
        const outputs = read.success
        if (outputs.length === 0) return undefined
        // Unlanded or unreadable work is the `workspace` kind's row to explain; until it lands, its output stays too.
        if ((yield* deps.unlanded(workspace).pipe(Effect.orElseSucceed(() => 1))) > 0) return undefined

        return {
          item: {
            ...row,
            detail: `its work landed and it was archived on ${new Date(thread.value.archivedAt).toISOString()}; removing deletes ${describeOutputs(outputs)} and keeps the rest of ${deps.path.join(workspace.path, scratchFolder)}`,
            removable: true,
            blocker: null,
            sizeBytes: sizeSum(outputs),
          },
          root: workspace.path,
          outputs,
        } satisfies Found
      }),
    { concurrency: 2 },
  )

  return found.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
})

const scan = (deps: Deps) => (criteria: Criteria) =>
  find(deps, criteria).pipe(
    Effect.map(found => found.map((entry): Leftover => entry.item)),
    Effect.withSpan('leftovers scan thread output'),
    Effect.mapError(leftoverFailure),
  )

const reap = (deps: Deps) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const byId = new Map((yield* find(deps, input, new Set(input.ids))).map(entry => [entry.item.id, entry]))

    return yield* Effect.forEach(input.ids, id =>
      Effect.gen(function* () {
        const entry = byId.get(id)
        if (entry === undefined || !entry.item.removable)
          return { id, removed: false, message: 'Not a current leftover: run leftovers.list again.' } satisfies Outcome
        const results = yield* Effect.forEach(entry.outputs, output =>
          deps.fs.remove(deps.path.join(entry.root, output.path), { recursive: true }).pipe(
            Effect.result,
            Effect.map(result => ({ output, result })),
          ),
        )
        const failed = results.flatMap(({ output, result }) => (Result.isFailure(result) ? [`${output.path}: ${result.failure.message}`] : []))
        const removed = `${String(results.length - failed.length)} of ${String(results.length)} archives and build folders deleted`

        return (
          failed.length === 0
            ? { id, removed: true, message: `${removed}; the rest of ${scratchFolder} stays.` }
            : { id, removed: false, message: `${removed}. Could not delete ${failed.join('; ')}. Fix that, then remove it again.` }
        ) satisfies Outcome
      }),
    )
  }).pipe(Effect.withSpan('leftovers reap thread output', { attributes: { count: input.ids.length } }), Effect.mapError(leftoverFailure))

/** Every path a removal would delete, which is the preview a person or an agent reads before one. */
const detail =
  (deps: Deps) => (input: { readonly ids: ReadonlyArray<string>; readonly olderThanDays?: number | undefined; readonly project?: string | undefined }) =>
    find(deps, { olderThanDays: input.olderThanDays ?? 0, project: input.project ?? null }, new Set(input.ids)).pipe(
      Effect.result,
      Effect.map(read => {
        const byId = new Map((Result.isSuccess(read) ? read.success : []).map(entry => [entry.item.id, entry]))
        const missing = Result.isSuccess(read)
          ? 'Not a current leftover: run leftovers.list again.'
          : `Its workspace could not be read: ${leftoverFailure(read.failure).message}`

        return input.ids.map((id): LeftoverDetail => {
          const entry = byId.get(id)
          return {
            id,
            path: entry?.root ?? null,
            target: null,
            commits: [],
            files: (entry?.outputs ?? []).map(output => ({ path: output.path, sizeBytes: output.sizeBytes, looksSecret: false })),
            inUse: null,
            sizeBytes: entry === undefined ? null : sizeSum(entry.outputs),
            error: entry === undefined ? missing : entry.item.blocker,
          }
        })
      }),
    )

/** Contributed by the workspace plugin under kind `thread-output`, only when leftovers is loaded too. */
export const threadOutputLeftovers = (deps: Deps) => [
  whenLoaded(contribute(leftoversScan).impl({ name: 'thread-output', match: { keys: ['thread-output'] }, run: scan(deps) })),
  whenLoaded(contribute(leftoversReap).impl({ name: 'thread-output', match: { keys: ['thread-output'] }, run: reap(deps) })),
  whenLoaded(contribute(leftoversDetail).impl({ name: 'thread-output', match: { keys: ['thread-output'] }, run: detail(deps) })),
]
