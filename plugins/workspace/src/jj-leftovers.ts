import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Clock, Effect, type FileSystem, type Path, Result } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import type { Workspace } from './contracts.ts'
import { workspacesList, workspaceRepos } from './contracts.ts'
import { removeFolder } from './folder-removal.ts'
import { FolderProcesses } from './folder-processes.ts'
import { type FolderDeps, Ignored, type IgnoredFiles } from './ignored-files.ts'
import { commandText, type Jj } from './jj.ts'
import type { PoolStore } from './pool-store.ts'
import { jjContentReachedBase } from './vcs-jj.ts'

const dayMillis = 86_400_000

/** The field separator the `jj` templates here use: a path or a description may hold spaces, never this. */
const field = '\u001f'

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

/** What a scan found for one JJ workspace: the leftover to show, and what removal needs to act on it. */
interface StaleWorkspace {
  readonly leftover: Leftover
  readonly project: string
  readonly name: string
  readonly root: string
}

type ScanDeps = FolderDeps & { readonly jj: Jj; readonly pool: Pick<PoolStore, 'list'> }

/** The JJ workspace names a recorded thread workspace holds: one for a single repository, `<name>-<repo>` for several. */
const ownedNames = (workspaces: ReadonlyArray<Workspace>): ReadonlySet<string> => {
  const names = new Set<string>()
  for (const workspace of workspaces)
    for (const repo of workspaceRepos(workspace)) names.add(workspace.repos.length === 0 ? workspace.name : `${workspace.name}-${repo.name}`)
  return names
}

/**
 * The list template: name, root, the `@` change id and its commit time. Ported from
 * `tooling/agent-workspace/agent-workspace.ts` (`listTemplate`), which reads the same fields. `stringify` prints the
 * name as given: bare `name` prints it in revset syntax, quoted when it holds a space.
 */
const listTemplate = `stringify(name) ++ "${field}" ++ root ++ "${field}" ++ target.change_id().short(12) ++ "${field}" ++ target.committer().timestamp() ++ "\\n"`

/** The held-change template, ported from the same file (`heldTemplate`): change id, commit id and the description. */
const heldTemplate = `change_id.short(12) ++ "${field}" ++ commit_id.short(12) ++ "${field}" ++ description.first_line() ++ "\\n"`

/** A workspace's `@` as a revset, its name quoted. */
const workingCopyOf = (name: string) => `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"@`

/**
 * The commits that would become unreachable work if this workspace were forgotten, ported from the agent-workspace tool
 * (`heldChanges`): everything reachable from the workspace's `@` but not from a bookmark or another workspace's `@`, minus
 * empty commits. A fresh workspace holds none, which is what makes it removable.
 */
const heldRevset = (name: string) => {
  const workingCopy = workingCopyOf(name)
  return `(::${workingCopy} ~ ::(bookmarks() | remote_bookmarks() | (working_copies() ~ ${workingCopy}))) ~ empty()`
}

const parseLines = (output: string) =>
  output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => line.split(field))

/** `jj` prints `2026-11-26 04:01:26.000 +01:00`; `Date.parse` wants `2026-11-26T04:01:26.000+01:00`. */
const epochOf = (stamp: string): number | undefined => {
  const parsed = Date.parse(stamp.trim().replace(' ', 'T').replace(' ', ''))
  return Number.isFinite(parsed) ? parsed : undefined
}

interface JjWorkspaceEntry {
  readonly name: string
  readonly root: string
  readonly at: number | undefined
}

// Hand-made copies have no thread root in the Storage snapshot. Count regular files without following links.
const manualBytes = Effect.fn('workspace measure')(function* ({ fs, path }: FolderDeps, root: string) {
  const pending = [root]
  let bytes = 0
  while (pending.length > 0) {
    const current = pending.pop()
    if (current === undefined) break
    const info = yield* fs.lstat(current)
    if (info.type === 'File') bytes += Number(info.size)
    if (info.type === 'Directory') {
      for (const name of yield* fs.readDirectory(current)) pending.push(path.join(current, name))
    }
  }

  return bytes
})

export const workspaceListing = Effect.fn('workspace listing')(function* (deps: FolderDeps, entry: JjWorkspaceEntry, cutoff: number, mode: 'list' | 'reap') {
  const stale = (entry.at !== undefined && entry.at <= cutoff) || !(yield* deps.fs.exists(entry.root).pipe(Effect.orElseSucceed(() => true)))
  if (mode === 'list' && !entry.name.startsWith('agent-') && !entry.name.startsWith('thread-')) {
    return { displayOnly: !stale, sizeBytes: yield* manualBytes(deps, entry.root).pipe(Effect.orElseSucceed(() => null)) }
  }

  return stale ? { displayOnly: false, sizeBytes: null } : null
})

/**
 * One project's `jj workspace list`, minus the repository's own `default` working copy: forgetting that one would delete
 * the checkout the person uses. A path that is not a JJ repository (a folder of them, a `.code-workspace` file) has none.
 */
export const jjWorkspacesIn = (jj: Jj, project: string) =>
  jj.text(['workspace', 'list', '-T', listTemplate], { cwd: project, ignoreWorkingCopy: true }).pipe(
    Effect.map(output =>
      parseLines(output)
        .map(([name = '', root = '', _changeId = '', stamp = '']): JjWorkspaceEntry => ({ name, root, at: epochOf(stamp) }))
        .filter(entry => entry.name !== 'default' && entry.name.length > 0),
    ),
    Effect.catchTag('JjCommandFailed', () => Effect.succeed<ReadonlyArray<JjWorkspaceEntry>>([])),
  )

/** The changes a forgotten workspace would leave unreachable (see `heldRevset`). */
const heldOf = (jj: Jj, project: string, name: string) =>
  jj
    .text(['log', '--no-graph', '-r', heldRevset(name), '-T', heldTemplate], { cwd: project, ignoreWorkingCopy: true })
    .pipe(
      Effect.map(output => parseLines(output).map(([changeId = '', _commitId = '', description = '']) => `${changeId} ${description || '(no description)'}`)),
    )

/** What a scan could establish about one workspace, or why it could not: any doubt keeps the folder. */
type Inspection =
  | {
      readonly _tag: 'Read'
      readonly present: boolean
      readonly held: ReadonlyArray<string>
      readonly ignored: ReadonlyArray<string>
      /** The files that do not count because the same bytes lie elsewhere, and where; absent when there is none. */
      readonly saved?: Leftover['saved']
    }
  | { readonly _tag: 'Doubt'; readonly reason: string }

const idOf = (project: string, name: string) => `jj-workspace:${project}|${name}`

/** No folder left, no file to lose there. */
const nothingIgnored: IgnoredFiles = { _tag: 'Checked', ignored: [] }

/**
 * Reads what removing a workspace would lose. Its file list records the folder on its way in: `jj log`
 * from the project does not see an edit the other working copy has not recorded yet, and would call it empty. The ignored
 * files are the ones that snapshot never records and `jj log` never sees: deleting the folder would still lose them.
 */
const inspect = Effect.fn('workspace inspect')(function* (deps: FolderDeps & { readonly jj: Jj }, project: string, entry: JjWorkspaceEntry) {
  const present = yield* Effect.result(deps.fs.exists(entry.root))
  if (Result.isFailure(present))
    return { _tag: 'Doubt', reason: `Could not check whether ${entry.root} exists: ${present.failure.message}` } satisfies Inspection
  // The file list below is this scan's one snapshotting read: it records the edits the folder holds before comparing
  // them, so a separate `jj status` (or `jj util snapshot`) would only be a second process.
  const ignored = present.success ? yield* Ignored.inFolder(deps, entry.root, { origin: { id: idOf(project, entry.name), project } }) : nothingIgnored
  if (ignored._tag === 'Doubt') return { _tag: 'Doubt', reason: ignored.reason } satisfies Inspection
  const held = yield* Effect.result(heldOf(deps.jj, project, entry.name))

  if (Result.isFailure(held))
    return {
      _tag: 'Doubt',
      reason: `Could not read what ${entry.name} holds: ${commandText(held.failure)}. Fix that \`jj log\` error in ${project}, then run leftovers.list again.`,
    } satisfies Inspection
  // The land queue rewrites what it lands, so held commits whose content trunk already carries are landed work. A read
  // that fails proves nothing: the commits stay held.
  const landed =
    held.success.length > 0 &&
    (yield* jjContentReachedBase(deps.jj, { cwd: project, base: 'trunk()', tip: workingCopyOf(entry.name), ignoreWorkingCopy: true }).pipe(
      Effect.orElseSucceed(() => false),
    ))

  return {
    _tag: 'Read',
    present: present.success,
    held: landed ? [] : held.success,
    ignored: ignored.ignored,
    ...Ignored.savedFact(ignored),
  } satisfies Inspection
})

// Listing includes manual workspaces immediately. Reap still requires the original age or missing-folder check.
const scanStale = Effect.fn('stale scan')(function* (deps: ScanDeps, criteria: Criteria, mode: 'list' | 'reap') {
  const now = yield* Clock.currentTimeMillis
  const cutoff = now - criteria.olderThanDays * dayMillis
  const kernel = yield* Kernel
  const query: { readonly project?: string } = criteria.project === null ? {} : { project: criteria.project }
  const recorded = yield* kernel.invoke(workspacesList, query)
  // Folders made ahead of their thread have no thread record yet. An unreadable record fails the scan: then nothing is removed.
  const owned = new Set([...ownedNames(recorded), ...(yield* deps.pool.list()).map(folder => folder.name)])
  const projects = [...new Set(recorded.map(workspace => workspace.project))]
  const perProject = yield* Effect.forEach(
    projects,
    project => Effect.map(jjWorkspacesIn(deps.jj, project), entries => ({ project, entries: entries.filter(entry => !owned.has(entry.name)) })),
    { concurrency: 2 },
  )
  const candidates = perProject.flatMap(({ project, entries }) => entries.map(entry => ({ project, entry })))
  const rows = yield* Effect.forEach(
    candidates,
    ({ project, entry }): Effect.Effect<StaleWorkspace | null> =>
      Effect.gen(function* () {
        const listing = yield* workspaceListing(deps, entry, cutoff, mode)
        if (listing === null) return null
        const inspection: Inspection = listing.displayOnly
          ? { _tag: 'Doubt', reason: 'This workspace is within the grace period or its age is unknown. Check it again with olderThanDays set to 0.' }
          : yield* inspect(deps, project, entry)

        const base = { project, name: entry.name, root: entry.root }
        // A JJ workspace no thread record owns names no thread: its owner is the pid that made it (left unknown here).
        const ownership = { thread: null, by: null, test: false, pid: null, since: entry.at ?? 0 }
        const leftover = {
          sizeBytes: listing.sizeBytes,
          id: idOf(project, entry.name),
          kind: 'jj-workspace',
          title: entry.name,
          since: entry.at ?? null,
          owner: ownership,
          ownerGone: false,
          project,
          path: entry.root,
          commits: 0,
          ignoredFiles: 0,
        }
        if (inspection._tag === 'Doubt')
          return {
            ...base,
            leftover: {
              ...leftover,
              detail: entry.root,
              removable: false,
              blocker: inspection.reason,
              blockers: [{ message: inspection.reason, action: null }],
            },
          }
        const held = inspection.held
        const ignored = inspection.ignored
        const notes = [
          held.length === 0 ? null : `it still holds ${held.length} change(s) nothing else keeps: ${held.join('; ')}`,
          ignored.length === 0 ? null : `it holds ${ignored.length} ignored file(s) \`jj\` does not track: ${Ignored.named(ignored)}`,
        ].filter((note): note is string => note !== null)
        const detail =
          notes.length === 0
            ? `${entry.root}${inspection.present ? '' : ' (its folder is already gone)'}; removing removes the workspace and deletes the folder${Ignored.savedNote(inspection.saved)}`
            : `${entry.root}; ${notes.join(', and ')}`
        const blockers = [
          held.length === 0 ? null : 'Land those changes (integrate them onto a bookmark) or abandon them, then run leftovers.list again.',
          ignored.length === 0 ? null : Ignored.blocker(ignored).blocker,
        ].filter((blocker): blocker is string => blocker !== null)
        const blocker = blockers.length === 0 ? null : blockers.join(' ')
        return {
          ...base,
          leftover: {
            ...leftover,
            detail,
            removable: blocker === null,
            blocker,
            commits: held.length,
            ignoredFiles: ignored.length,
            ...(inspection.saved === undefined ? {} : { saved: inspection.saved }),
            blockers: [
              ...(held.length === 0
                ? []
                : [
                    {
                      message: `It holds ${TextKit.plural({ count: held.length, one: 'commit' })} nothing durable keeps: land ${held.length === 1 ? 'it' : 'them'} onto a bookmark, or abandon ${held.length === 1 ? 'it' : 'them'}.`,
                      action: 'land' as const,
                    },
                  ]),
              ...(ignored.length === 0 ? [] : Ignored.blocker(ignored).blockers),
            ],
          },
        }
      }),
    { concurrency: 2 },
  )

  return rows.filter(row => row !== null)
})

/**
 * Why a workspace the scan called removable stays after all, or null. A scan of many folders takes minutes, so each one is
 * read again right before it goes: a commit, a file or a process that came since keeps it.
 */
const keptSince = Effect.fn('workspace recheck')(function* (
  deps: ScanDeps & { readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] },
  entry: StaleWorkspace,
) {
  const now = yield* inspect(deps, entry.project, { name: entry.name, root: entry.root, at: undefined })
  if (now._tag === 'Doubt') return now.reason
  if (now.held.length > 0)
    return `It now holds ${TextKit.plural({ count: now.held.length, one: 'change' })} nothing else keeps: ${now.held.join('; ')}. Run leftovers.list again.`
  if (now.ignored.length > 0) return Ignored.blocker(now.ignored).blocker
  const holders = now.present ? yield* FolderProcesses.workingIn(deps, entry.root) : []

  return holders.length === 0 ? null : `Its folder is in use: ${holders.join('; ')}. End that first, then run leftovers.list again.`
})

/** Deletes a workspace folder only when it really is one: a path recorded by hand is forgotten, never deleted. */
const deleteFolder = Effect.fn('folder delete')(function* (
  deps: { readonly fs: FileSystem.FileSystem; readonly path: Path.Path; readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] },
  root: string,
) {
  const exists = yield* deps.fs.exists(root).pipe(Effect.orElseSucceed(() => false))
  if (!exists) return false
  const isWorkspace = yield* deps.fs.exists(deps.path.join(root, '.jj')).pipe(Effect.orElseSucceed(() => false))
  if (!isWorkspace) return false
  yield* removeFolder(deps, root)

  return true
})

/**
 * Leftovers of the JJ workspaces a project holds: the `agent-<name>` workspaces the agent-workspace tooling creates, once
 * their folder is gone or their `@` is older than the grace period, and any other workspace no thread record owns. Reap
 * runs `jj workspace forget`, then deletes the folder when it exists and holds a `.jj` directory.
 */
export const jjWorkspaceLeftovers = (deps: ScanDeps & { readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service'] }) => {
  // These copies belong to a repository, not to a recorded thread: a thread's own list has none.
  const scan = (criteria: Criteria) =>
    ((criteria.thread ?? null) === null ? scanStale(deps, criteria, 'list') : Effect.succeed([])).pipe(
      Effect.map(stale => stale.map(entry => entry.leftover)),
      Effect.mapError(leftoverFailure),
    )

  const reap = (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
    Effect.gen(function* () {
      const fresh = yield* scanStale(deps, input, 'reap')
      const byId = new Map(fresh.map(entry => [entry.leftover.id, entry]))
      return yield* Effect.forEach(
        input.ids,
        (id): Effect.Effect<Outcome> => {
          const entry = byId.get(id)
          if (entry === undefined) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
          if (!entry.leftover.removable)
            return Effect.succeed({ id, removed: false, message: entry.leftover.blocker ?? 'Not a current leftover: run leftovers.list again.' })
          return Effect.gen(function* () {
            const kept = yield* keptSince(deps, entry)
            if (kept !== null) return { id, removed: false, message: kept }
            yield* deps.jj.text(['workspace', 'forget', entry.name], { cwd: entry.project })
            const deleted = yield* deleteFolder(deps, entry.root)

            return { id, removed: true, message: deleted ? 'Workspace forgotten and its folder deleted.' : 'Workspace forgotten.' }
          }).pipe(
            Effect.catch((error): Effect.Effect<Outcome> =>
              Effect.succeed({ id, removed: false, message: `Removing the workspace failed: ${leftoverFailure(error).message}` }),
            ),
          )
        },
        { concurrency: 2 },
      )
    }).pipe(Effect.mapError(leftoverFailure))

  return [
    whenLoaded(contribute(leftoversScan).impl({ name: 'workspace', match: { keys: ['jj-workspace'] }, run: scan })),
    whenLoaded(contribute(leftoversReap).impl({ name: 'workspace', match: { keys: ['jj-workspace'] }, run: reap })),
  ]
}
