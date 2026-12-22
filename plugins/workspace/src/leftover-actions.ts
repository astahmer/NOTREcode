import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  type ActionResult,
  type HeldCommit,
  type IgnoredFile,
  type LeftoverDetail,
  leftoversAbandonWork,
  leftoversDetail,
  leftoversLandWork,
} from '@notrecode/leftovers/contracts'
import { Effect, type FileSystem, Option, type Path, Schema } from 'effect'
import type { Workspace } from './contracts.ts'
import { workspacesList } from './contracts.ts'
import { ignoredFilesIn } from './ignored-files.ts'
import type { Jj } from './jj.ts'
import { vcsAbandon, vcsBookmarkSet } from './vcs-contracts.ts'

/**
 * The work a leftover holds, as rows (owner round 84; `plugins/leftovers/README.md`): the changes a
 * thread workspace or a stray JJ workspace holds that nothing durable keeps, the ignored files a delete would destroy, and
 * the writes that decide it — land (integrate, or put a bookmark on a stray workspace's work), abandon (through
 * `vcs.abandon`, which `vcs.undo` brings back). Removal is the leftovers plugin's own reap, through `workspaces.remove`.
 *
 * It lives in this package because the facts are JJ's and this plugin owns them; `plugins/leftovers` fans out over the
 * seams and never encodes a JJ input itself.
 */

const field = '\u001f'

/** What a seam call carries: the ids, and the criteria the scan used. */
type SeamInput = { readonly ids: ReadonlyArray<string>; readonly olderThanDays?: number | undefined; readonly project?: string | undefined }

/** `workspace:<thread>`, `unlanded-thread:<thread>` or `jj-workspace:<project>|<name>`, the ids that hold commits. */
type Target = { readonly _tag: 'workspace'; readonly thread: string } | { readonly _tag: 'jj-workspace'; readonly project: string; readonly name: string }

const targetOf = (id: string): Target | undefined => {
  if (id.startsWith('workspace:')) return { _tag: 'workspace', thread: id.slice('workspace:'.length) }
  // A live thread auto-archive keeps for its unlanded work: the same thread workspace, so it lands and abandons alike.
  if (id.startsWith('unlanded-thread:')) return { _tag: 'workspace', thread: id.slice('unlanded-thread:'.length) }
  if (!id.startsWith('jj-workspace:')) return undefined
  const rest = id.slice('jj-workspace:'.length)
  const split = rest.indexOf('|')
  if (split === -1) return undefined
  return { _tag: 'jj-workspace', project: rest.slice(0, split), name: rest.slice(split + 1) }
}

const heldTemplate = `change_id.short(12) ++ "${field}" ++ commit_id.short(12) ++ "${field}" ++ description.first_line() ++ "${field}" ++ committer.timestamp() ++ "${field}" ++ diff.files().len() ++ "\\n"`

const parse = (output: string) =>
  output
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => line.split(field))

/** `jj` prints `2026-11-26 04:01:26.000 +01:00`; `Date.parse` wants `2026-11-26T04:01:26.000+01:00`. */
const epochOf = (stamp: string): number => {
  const parsed = Date.parse(stamp.trim().replace(' ', 'T').replace(' ', ''))
  return Number.isFinite(parsed) ? parsed : 0
}

/** The changes a workspace holds that no bookmark or other working copy reaches: the work that would be lost. */
const heldRevset = (name: string) => {
  const workingCopy = `"${name.replaceAll('\\', '\\\\').replaceAll('"', '\\"')}"@`
  return `(::${workingCopy} ~ ::(bookmarks() | remote_bookmarks() | (working_copies() ~ ${workingCopy}))) ~ empty()`
}

const nameOfWorkspace = (workspace: Workspace): string =>
  workspace.repos.length === 0 ? workspace.name : `${workspace.name}-${workspace.repos[0]?.name ?? ''}`

const workspaceOf = (workspaces: ReadonlyArray<Workspace>, thread: string) => workspaces.find(workspace => workspace.thread === thread)

const readsWorkspaces = Kernel.pipe(
  Effect.flatMap(kernel => kernel.invoke(workspacesList, {})),
  Effect.catch(() => Effect.succeed<ReadonlyArray<Workspace>>([])),
)

/**
 * One row per held change. Whether a bookmark already keeps it is a second read per change, so a folder with ten held
 * changes costs ten reads once, when its row opens — never on the list.
 */
const heldChanges = (jj: Jj, project: string, name: string) =>
  jj.text(['log', '--no-graph', '-r', heldRevset(name), '-T', heldTemplate], { cwd: project, ignoreWorkingCopy: true }).pipe(
    Effect.map(output => parse(output)),
    Effect.flatMap(rows =>
      Effect.forEach(
        rows,
        ([changeId = '', commitId = '', description = '', stamp = '', files = '0']): Effect.Effect<HeldCommit> => {
          const base = {
            changeId,
            commitId,
            description: description === '' ? '(no description)' : description,
            at: epochOf(stamp),
            filesChanged: Number.parseInt(files, 10) || 0,
            insertions: 0,
            deletions: 0,
          }
          return jj
            .text(['log', '--no-graph', '-r', `${changeId} & remote_bookmarks()`, '-T', 'bookmarks.len() ++ "\n"'], {
              cwd: project,
              ignoreWorkingCopy: true,
            })
            .pipe(
              Effect.map((remote): HeldCommit => ({ ...base, landed: 'durable-ref', pushed: remote.trim() !== '0' })),
              Effect.catch(() => Effect.succeed<HeldCommit>({ ...base, landed: 'no', pushed: false })),
            )
        },
        { concurrency: 2 },
      ),
    ),
    Effect.catch(() => Effect.succeed<ReadonlyArray<HeldCommit>>([])),
  )

/** The ignored files a folder holds, with a name-only hint when one looks like a secret. */
const ignoredOf = (deps: { readonly jj: Jj; readonly fs: FileSystem.FileSystem; readonly path: Path.Path }, root: string) =>
  ignoredFilesIn(deps, root).pipe(
    Effect.map((ignored): ReadonlyArray<IgnoredFile> =>
      ignored._tag === 'Checked'
        ? ignored.ignored.map(path => ({ path, sizeBytes: null, looksSecret: /(^|\/)\.env|\.pem$|\.key$|secret|credential/iu.test(path) }))
        : [],
    ),
    Effect.catch(() => Effect.succeed<ReadonlyArray<IgnoredFile>>([])),
  )

/** The bookmark a stray workspace's work lands on: stable per workspace, so landing twice does not fork it. */
const landTargetOf = (name: string) => `leftovers/${name.replace(/[^a-zA-Z0-9._-]+/gu, '-')}`

const EnqueuedIntegration = Schema.Struct({
  id: Schema.String,
  status: Schema.String,
  note: Schema.NullOr(Schema.String),
})
const EnqueuedLanding = Schema.Struct({ integration: Schema.NullOr(EnqueuedIntegration) })
const decodeEnqueuedLanding = Schema.decodeUnknownEffect(EnqueuedLanding)

const message = (error: unknown) => (error instanceof Error ? error.message : String(error))

/** The detail of one id: a thread workspace's, or a stray JJ workspace's; a doubt is a word, never an empty list. */

const detailOfOne = Effect.fn('leftover detail one')(function* (
  deps: { readonly jj: Jj; readonly fs: FileSystem.FileSystem; readonly path: Path.Path },
  workspaces: ReadonlyArray<Workspace>,
  id: string,
) {
  const target = targetOf(id)
  if (target === undefined)
    return {
      id,
      path: null,
      target: null,
      commits: [],
      files: [],
      inUse: null,
      sizeBytes: null,
      error: 'This kind holds no commits.',
    } satisfies LeftoverDetail
  if (target._tag === 'workspace') {
    const workspace = workspaceOf(workspaces, target.thread)
    if (workspace === undefined)
      return {
        id,
        path: null,
        target: null,
        commits: [],
        files: [],
        inUse: null,
        sizeBytes: null,
        error: 'Its thread workspace is no longer recorded, so there is nothing left to read.',
      } satisfies LeftoverDetail
    const commits = yield* heldChanges(deps.jj, workspace.project, nameOfWorkspace(workspace))
    const files = yield* ignoredOf(deps, workspace.path)
    return {
      id,
      path: workspace.path,
      target: null,
      commits: [...commits],
      files: [...files],
      inUse: null,
      sizeBytes: null,
      error: null,
    } satisfies LeftoverDetail
  }
  const commits = yield* heldChanges(deps.jj, target.project, target.name)
  const files = yield* ignoredOf(deps, target.project)

  return {
    id,
    path: target.project,
    target: commits.length === 0 ? null : landTargetOf(target.name),
    commits: [...commits],
    files: [...files],
    inUse: null,
    sizeBytes: null,
    error: null,
  } satisfies LeftoverDetail
})

const resultsFor = (id: string, results: ReadonlyArray<ActionResult>): ActionResult =>
  results.find(result => !result.done) ?? { id, done: true, message: results[0]?.message ?? 'Done.' }

/**
 * The three seams this package answers for the kinds that hold commits, as one namespace so the bag of helpers a file
 * otherwise exports stays one contract.
 */
export class WorkspaceLeftovers {
  /** `leftovers.detail`: the commits, the files and the bookmark a row would land on. */
  static readonly detail = (deps: { readonly jj: Jj; readonly fs: FileSystem.FileSystem; readonly path: Path.Path }) => {
    const run = (input: SeamInput) =>
      Effect.gen(function* () {
        const workspaces = yield* readsWorkspaces
        return yield* Effect.forEach(input.ids, id => detailOfOne(deps, workspaces, id), { concurrency: 2 })
      })
    return [whenLoaded(contribute(leftoversDetail).impl({ name: 'workspace', match: { keys: ['workspace', 'unlanded-thread', 'jj-workspace'] }, run }))]
  }

  /** `leftovers.landWork`: integrate a thread workspace, or bookmark a stray workspace's held changes. */
  static readonly land = (deps: { readonly jj: Jj }) => {
    const run = (input: SeamInput) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const workspaces = yield* readsWorkspaces
        return yield* Effect.forEach(
          input.ids,
          (id): Effect.Effect<ActionResult> =>
            Effect.gen(function* () {
              const target = targetOf(id)
              if (target === undefined) return { id, done: false, message: 'This kind holds no commit to land.' }
              const workspace = target._tag === 'workspace' ? workspaceOf(workspaces, target.thread) : undefined
              if (target._tag === 'workspace' && workspace === undefined) return { id, done: false, message: 'Its thread workspace is no longer recorded.' }
              if (workspace !== undefined) {
                if (Option.isNone(yield* Effect.option(kernel.operation('landing.enqueue'))))
                  return { id, done: false, message: 'Landing failed: the landing queue is not loaded; enable integration-queue to land a workspace.' }
                const answer = yield* Effect.result(kernel.invokeEncoded('landing.enqueue', { source: 'thread', thread: workspace.thread }))
                if (answer._tag === 'Failure')
                  return { id, done: false, message: `Landing failed: landing.enqueue failed (${answer.failure._tag}); read the workspace again, then retry.` }
                const decoded = yield* Effect.result(decodeEnqueuedLanding(answer.success))
                if (decoded._tag === 'Failure' || decoded.success.integration === null)
                  return { id, done: false, message: 'Landing failed: landing.enqueue answered no integration entry; read the workspace again, then retry.' }
                const entry = decoded.success.integration
                return {
                  id,
                  done: true,
                  message: `Queued for landing as integration ${entry.id.slice(0, 8)} (${entry.status})${entry.note === null ? '' : `: ${entry.note}`}.`,
                }
              }
              if (target._tag !== 'jj-workspace') return { id, done: false, message: 'Nothing to land.' }
              const commits = yield* heldChanges(deps.jj, target.project, target.name)
              if (commits.length === 0) return { id, done: false, message: 'It holds no change to land.' }
              const name = landTargetOf(target.name)
              const results = yield* Effect.forEach(
                commits,
                commit =>
                  kernel.invoke(vcsBookmarkSet, { root: target.project, name, revision: commit.changeId }).pipe(
                    Effect.map((): ActionResult => ({ id, done: true, message: `Bookmarked as ${name}.` })),
                    Effect.catch(error => Effect.succeed({ id, done: false, message: `Creating ${name} failed: ${message(error)}` })),
                  ),
                { concurrency: 1 },
              )

              return resultsFor(id, results)
            }),
          { concurrency: 2 },
        )
      })
    return [whenLoaded(contribute(leftoversLandWork).impl({ name: 'workspace', match: { keys: ['workspace', 'unlanded-thread', 'jj-workspace'] }, run }))]
  }

  /** `leftovers.abandonWork`: each held change leaves the history through `vcs.abandon`, which `vcs.undo` brings back. */
  static readonly abandon = (deps: { readonly jj: Jj }) => {
    const run = (input: SeamInput) =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const workspaces = yield* readsWorkspaces
        return yield* Effect.forEach(
          input.ids,
          (id): Effect.Effect<ActionResult> => {
            const target = targetOf(id)
            if (target === undefined) return Effect.succeed({ id, done: false, message: 'This kind holds no commit to abandon.' })
            const workspace = target._tag === 'workspace' ? workspaceOf(workspaces, target.thread) : undefined
            if (target._tag === 'workspace' && workspace === undefined)
              return Effect.succeed({ id, done: false, message: 'Its thread workspace is no longer recorded.' })
            const project = workspace?.project ?? (target._tag === 'jj-workspace' ? target.project : '')
            const root = workspace?.path ?? project
            const name = workspace === undefined ? (target._tag === 'jj-workspace' ? target.name : '') : nameOfWorkspace(workspace)
            return heldChanges(deps.jj, project, name).pipe(
              Effect.flatMap(commits =>
                commits.length === 0
                  ? Effect.succeed<ReadonlyArray<ActionResult>>([{ id, done: false, message: 'It holds no change to abandon.' }])
                  : Effect.forEach(
                      commits,
                      commit =>
                        kernel.invoke(vcsAbandon, { root, revision: commit.changeId, confirm: true }).pipe(
                          Effect.map((): ActionResult => ({ id, done: true, message: '' })),
                          Effect.catch(error => Effect.succeed({ id, done: false, message: `Abandoning ${commit.changeId} failed: ${message(error)}` })),
                        ),
                      { concurrency: 1 },
                    ),
              ),
              Effect.map(results => resultsFor(id, results)),
            )
          },
          { concurrency: 2 },
        )
      })
    return [whenLoaded(contribute(leftoversAbandonWork).impl({ name: 'workspace', match: { keys: ['workspace', 'unlanded-thread', 'jj-workspace'] }, run }))]
  }
}
