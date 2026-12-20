import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { threadsGet } from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { Array, Clock, Effect, type FileSystem, Option, type Path } from 'effect'
import type { Workspace } from './contracts.ts'
import { workspacesList, workspacesRemove, workspacesStatus } from './contracts.ts'
import type { Jj } from './jj.ts'
import { jjUnpushed } from './vcs-jj.ts'

const dayMillis = 86_400_000

type Criteria = { readonly olderThanDays: number; readonly project: string | null }

type Deps = { readonly jj: Jj; readonly fs: FileSystem.FileSystem; readonly path: Path.Path }

/**
 * Whether the workspace's checkout is still on disk: the folder with its `.jj` or `.git`. A folder deleted, or recreated
 * empty by a tool writing scratch files into it, leaves a record that points nowhere (`workspaces.status` fails it with
 * `WorkspaceMissingDirectory`, the same test).
 */
const checkoutPresent = (deps: Deps, workspace: Workspace) =>
  deps.fs
    .exists(workspace.vcs === 'multi' ? workspace.path : deps.path.join(workspace.path, workspace.vcs === 'jj' ? '.jj' : '.git'))
    .pipe(Effect.orElseSucceed(() => false))

/**
 * One recorded workspace and the thread it belongs to: `Some` with the thread, or `None` when the thread record is gone
 * (purged). A missing threads plugin fails the scan instead of calling every workspace an orphan.
 */
const threadOf = (workspace: Workspace) =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(threadsGet, { thread: workspace.thread })),
    Effect.map(Option.some),
    Effect.catchTag('ThreadNotFound', () => Effect.succeed(Option.none())),
  )

/**
 * The workspace side of the leftovers seam: a recorded thread workspace whose checkout is gone (a record that points
 * nowhere, at any age), whose thread is archived past the grace period, or whose thread record no longer exists. Removal
 * goes through `workspaces.remove` without `force`, so a workspace that still holds unintegrated changes is refused with
 * that refusal as the outcome; a record whose checkout is gone is forgotten with `force`: no checkout, so no work to lose.
 */
const scan = (deps: Deps) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const kernel = yield* Kernel
    const query: { readonly project?: string } = criteria.project === null ? {} : { project: criteria.project }
    const workspaces = yield* kernel.invoke(workspacesList, query)
    const found = yield* Effect.forEach(
      workspaces,
      workspace =>
        Effect.gen(function* () {
          const thread = yield* threadOf(workspace)
          if (!(yield* checkoutPresent(deps, workspace))) {
            const forgotten: Leftover = {
              id: `workspace:${workspace.thread}`,
              kind: 'workspace',
              title: Option.isSome(thread) ? thread.value.title : `thread workspace ${workspace.name}`,
              detail: `its checkout at ${workspace.path} is gone; forgetting drops the record and any scratch left in that folder`,
              since: workspace.createdAt,
              removable: true,
              blocker: null,
              owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
              ownerGone: Option.isNone(thread) || thread.value.archivedAt !== null,
              project: workspace.project,
              path: workspace.path,
              gone: true,
            }
            return forgotten
          }
          if (Option.isNone(thread))
            return {
              id: `workspace:${workspace.thread}`,
              kind: 'workspace',
              title: `thread workspace ${workspace.name}`,
              detail: `its thread ${workspace.thread} no longer exists; removing forgets the workspace and deletes ${workspace.path}`,
              since: null,
              removable: true,
              blocker: null,
              owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
              ownerGone: true,
              project: workspace.project,
              path: workspace.path,
              commits: yield* unlandedOf(deps, workspace),
            }
          const archivedAt = thread.value.archivedAt
          if (archivedAt === null || archivedAt > cutoff) return undefined

          return {
            id: `workspace:${workspace.thread}`,
            kind: 'workspace',
            title: `thread workspace ${workspace.name}`,
            detail: `its thread ${workspace.thread} was archived on ${new Date(archivedAt).toISOString()}; removing forgets the workspace and deletes ${workspace.path}`,
            since: archivedAt,
            removable: true,
            blocker: null,
            owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
            ownerGone: true,
            project: workspace.project,
            path: workspace.path,
            commits: yield* unlandedOf(deps, workspace),
          }
        }),
      { concurrency: 4 },
    )

    return found.filter((item): item is Leftover => item !== undefined)
  }).pipe(Effect.withSpan('leftovers scan workspaces'), Effect.mapError(leftoverFailure))

const reap = (deps: Deps) => (input: { readonly ids: ReadonlyArray<string> } & Criteria) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const fresh = yield* scan(deps)(input)
    const byId = new Map(fresh.map(item => [item.id, item]))
    return yield* Effect.forEach(
      input.ids,
      (id): Effect.Effect<Outcome> => {
        const item = byId.get(id)
        if (item === undefined || !item.removable) return Effect.succeed({ id, removed: false, message: 'Not a current leftover: run leftovers.list again.' })
        const thread = id.slice('workspace:'.length)
        if (item.gone === true)
          return kernel.invoke(workspacesRemove, { thread, confirm: true, force: true }).pipe(
            Effect.map((): Outcome => ({ id, removed: true, message: 'Record forgotten; its checkout was already gone.' })),
            Effect.catch((error): Effect.Effect<Outcome> =>
              Effect.succeed({ id, removed: false, message: `Forgetting the workspace failed: ${leftoverFailure(error).message}` }),
            ),
          )
        return kernel.invoke(workspacesRemove, { thread, confirm: true }).pipe(
          Effect.map((): Outcome => ({ id, removed: true, message: 'Workspace forgotten and its folder deleted.' })),
          Effect.catchTag('WorkspaceHasChanges', (error): Effect.Effect<Outcome> =>
            Effect.succeed({
              id,
              removed: false,
              message: `Unintegrated changes: ${error.changed.join('; ')}. Land or abandon them first.`,
            }),
          ),
          Effect.catch((error): Effect.Effect<Outcome> =>
            Effect.succeed({ id, removed: false, message: `Removing the workspace failed: ${leftoverFailure(error).message}` }),
          ),
        )
      },
      { concurrency: 2 },
    )
  }).pipe(Effect.withSpan('leftovers reap workspaces'), Effect.mapError(leftoverFailure))

/** The revisions above its base a workspace has not landed: what its `threads.archiveHolds` hold counts. */
const unlandedOf = (deps: Deps, workspace: Workspace) =>
  Kernel.pipe(
    Effect.flatMap(kernel => kernel.invoke(workspacesStatus, { thread: workspace.thread })),
    Effect.map(status => status.revisions.filter(revision => !revision.empty)),
    // A pushed revision outlives the copy, as `workspaces.remove` counts it.
    Effect.flatMap(revisions => (workspace.vcs === 'jj' ? jjUnpushed(deps.jj, { cwd: workspace.path, revisions }) : Effect.succeed(revisions))),
    Effect.map(revisions => revisions.length),
    // A folder that is gone holds nothing to land; the `workspace` kind lists it once its thread is archived.
    Effect.catchTag('WorkspaceMissingDirectory', () => Effect.succeed(0)),
  )

/** The threads among `threads` the list draws under Done without a mark: the threads plugin's own `settled` fact. */
const settledOf = (threads: ReadonlyArray<string>) =>
  Kernel.pipe(
    Effect.flatMap(kernel => Effect.forEach(Array.chunksOf(threads, 100), chunk => kernel.invoke(threadsFacts, { threads: chunk }))),
    Effect.map(batches => new Set(batches.flatMap(batch => batch.facts.filter(fact => fact.settled).map(fact => fact.thread)))),
  )

/**
 * The threads auto-archive keeps because their workspace holds unlanded revisions: a live thread that settled (no write
 * for `threads.settleAfterHours`, never a pinned one) whose workspace still holds work above its base. The settle delay
 * is its grace, so `olderThanDays` does not apply. Never removable: land or abandon the work (the same `leftovers.land` /
 * `leftovers.abandon` a thread copy takes), and the sweep archives the thread on its own.
 */
const scanUnlanded = (deps: Deps) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const query: { readonly project?: string } = criteria.project === null ? {} : { project: criteria.project }
    const workspaces = yield* kernel.invoke(workspacesList, query)
    const settled = yield* settledOf(workspaces.map(workspace => workspace.thread))
    const found = yield* Effect.forEach(
      workspaces,
      workspace =>
        Effect.gen(function* () {
          if (!settled.has(workspace.thread)) return undefined
          const thread = yield* threadOf(workspace)
          if (Option.isNone(thread) || thread.value.archivedAt !== null) return undefined
          const commits = yield* unlandedOf(deps, workspace)
          if (commits === 0) return undefined
          const revisions = commits === 1 ? '1 unlanded revision' : `${String(commits)} unlanded revisions`
          const blocker = `It holds ${revisions}, so auto-archive keeps the thread: land or abandon them, and it archives on its own.`

          return {
            id: `unlanded-thread:${workspace.thread}`,
            kind: 'unlanded-thread',
            title: thread.value.title,
            detail: `settled, no write since ${new Date(thread.value.updatedAt).toISOString()}; its workspace ${workspace.path} holds ${revisions}`,
            since: thread.value.updatedAt,
            removable: false,
            blocker,
            blockers: [
              { message: blocker, action: 'land' },
              { message: blocker, action: 'abandon' },
            ],
            owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
            ownerGone: false,
            project: workspace.project,
            path: workspace.path,
            commits,
          } satisfies Leftover
        }),
      { concurrency: 4 },
    )

    return found.filter((item): item is NonNullable<typeof item> => item !== undefined)
  }).pipe(Effect.withSpan('leftovers scan unlanded threads'), Effect.mapError(leftoverFailure))

/** Nothing of kind `unlanded-thread` is removed here: its work lands or is abandoned, then the thread archives itself. */
const reapUnlanded = (input: { readonly ids: ReadonlyArray<string> }) =>
  Effect.succeed(
    input.ids.map((id): Outcome => ({ id, removed: false, message: 'Its thread is still live: land or abandon its revisions, and auto-archive takes it.' })),
  )

/** Contributed by the workspace plugin under kinds `workspace` and `unlanded-thread`, only when leftovers is loaded too. */
export const workspaceLeftovers = (deps: Deps) => [
  whenLoaded(contribute(leftoversScan).impl({ name: 'workspace', match: { keys: ['workspace'] }, run: scan(deps) })),
  whenLoaded(contribute(leftoversReap).impl({ name: 'workspace', match: { keys: ['workspace'] }, run: reap(deps) })),
  whenLoaded(contribute(leftoversScan).impl({ name: 'workspace-unlanded', match: { keys: ['unlanded-thread'] }, run: scanUnlanded(deps) })),
  whenLoaded(contribute(leftoversReap).impl({ name: 'workspace-unlanded', match: { keys: ['unlanded-thread'] }, run: reapUnlanded })),
]
