import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { leftoverFailure, leftoversReap, leftoversScan } from '@notrecode/leftovers/contracts'
import type { Leftover, Outcome } from '@notrecode/leftovers/contracts'
import { messagesList, threadsGet } from '@notrecode/threads/contracts'
import type { Thread } from '@notrecode/threads/contracts'
import { threadsFacts } from '@notrecode/threads/facts'
import { Array, Clock, Effect, type FileSystem, Option, type Path } from 'effect'
import type { GitCommandFailed, JjCommandFailed, Workspace } from './contracts.ts'
import { workspacesList, workspacesRemove } from './contracts.ts'
import type { Git } from './git.ts'
import { Ignored } from './ignored-files.ts'
import type { Jj } from './jj.ts'

const dayMillis = 86_400_000

/** An archived thread keeps its workspace this long whatever its age, so an archive made by mistake can be undone. */
const undoArchiveMillis = 24 * 3_600_000

type Criteria = { readonly olderThanDays: number; readonly project: string | null; readonly thread?: string | null | undefined }

type Deps = {
  readonly jj: Jj
  readonly git: Git
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  /** How many revisions the workspace holds that auto-archive and `workspaces.remove` count as unlanded. */
  readonly unlanded: (workspace: Workspace) => Effect.Effect<number, JjCommandFailed | GitCommandFailed>
}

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

/** When the thread's newest message was posted; a thread nobody wrote in counts from its creation. */
const lastMessageAt = Effect.fn('workspace last-message')(function* (thread: Thread) {
  const kernel = yield* Kernel
  const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: 1, view: 'text' })

  return page.messages[0]?.at ?? thread.createdAt
})

/**
 * Whether an archived thread is past the grace period, counted from its last message and not only from its archive:
 * auto-archive already waited `threads.archiveAfterDays` of silence, so counting again from the archive date kept a
 * finished workspace for the sum of both delays. A thread archived while still fresh waits out the rest of its grace.
 */
const pastGrace = (input: { readonly thread: Thread; readonly archivedAt: number; readonly now: number; readonly cutoff: number }) => {
  if (input.archivedAt <= input.cutoff) return Effect.succeed(true)
  if (input.archivedAt > input.now - undoArchiveMillis) return Effect.succeed(false)

  // Messages nobody can read are a doubt, and a doubt keeps the workspace until the archive date alone is old enough.
  return lastMessageAt(input.thread).pipe(
    Effect.map(at => at <= input.cutoff),
    Effect.orElseSucceed(() => false),
  )
}

/**
 * The workspace side of the leftovers seam: a recorded thread workspace whose checkout is gone (a record that points
 * nowhere, at any age), whose thread is archived past the grace period, or whose thread record no longer exists. Removal
 * goes through `workspaces.remove` without `force`, so a workspace that still holds unintegrated changes is refused with
 * that refusal as the outcome, and one that holds ignored files is listed with a blocker: no commit carries them, so the
 * folder's deletion would be their end. A record whose checkout is gone is forgotten with `force`: no checkout, so no work to lose.
 */
const scan = (deps: Deps) => (criteria: Criteria) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis
    const cutoff = now - criteria.olderThanDays * dayMillis
    const kernel = yield* Kernel
    const query: { readonly project?: string } = criteria.project === null ? {} : { project: criteria.project }
    const only = criteria.thread ?? null
    const workspaces = (yield* kernel.invoke(workspacesList, query)).filter(workspace => only === null || workspace.thread === only)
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
              owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
              ownerGone: true,
              project: workspace.project,
              path: workspace.path,
              ...(yield* folderRemovalOf(deps, workspace)),
            }
          const archivedAt = thread.value.archivedAt
          // Asked for one thread, its workspace is listed at any age, open or not.
          if (only === null && (archivedAt === null || !(yield* pastGrace({ thread: thread.value, archivedAt, now, cutoff })))) return undefined

          return {
            id: `workspace:${workspace.thread}`,
            kind: 'workspace',
            title: only === null ? `thread workspace ${workspace.name}` : 'This thread’s workspace',
            detail: `${archivedAt === null ? 'its thread is still open' : `its thread ${workspace.thread} was archived on ${new Date(archivedAt).toISOString()}`}; removing forgets the workspace and deletes ${workspace.path}`,
            since: archivedAt,
            owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
            ownerGone: archivedAt !== null,
            project: workspace.project,
            path: workspace.path,
            ...(archivedAt === null ? yield* openRemovalOf(deps, workspace) : yield* folderRemovalOf(deps, workspace)),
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
        if (item === undefined || !item.removable)
          return Effect.succeed({ id, removed: false, message: item?.blocker ?? 'Not a current leftover: run leftovers.list again.' })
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
  // A folder that is gone holds nothing to land; the `workspace` kind lists it once its thread is archived.
  Effect.flatMap(checkoutPresent(deps, workspace), present => (present ? deps.unlanded(workspace) : Effect.succeed(0)))

type Removal = Pick<Leftover, 'removable' | 'blocker' | 'commits'>

/**
 * Whether a present copy may be removed. Revisions nobody can read (a folder jj forgot) block that copy alone: failing
 * the scan instead hid every other leftover, and the automatic sweep then removed nothing.
 */
const removalOf = (deps: Deps, workspace: Workspace) =>
  unlandedOf(deps, workspace).pipe(
    Effect.map((commits): Removal => ({ removable: true, blocker: null, commits })),
    Effect.catch((error): Effect.Effect<Removal> =>
      Effect.succeed({
        removable: false,
        blocker: `Its revisions could not be read (${leftoverFailure(error).message}), so unlanded work cannot be ruled out: look at ${workspace.path}, then remove it with \`workspaces.remove\` and \`force: true\`.`,
      }),
    ),
  )

/**
 * Whether deleting a present copy's folder loses something: its unlanded revisions, then the files no commit carries (an
 * agent's `.tmp` notes, a copied `.env`). The file list comes first because it records the folder's edits on its way in,
 * so the revisions counted after it include them. A folder nobody could settle is a blocker with the reason. A `recorded`
 * reading takes no snapshot; it only informs, never clears a folder for deletion.
 */
const folderRemovalOf = Effect.fn('workspace folder-removal')(function* (deps: Deps, workspace: Workspace, reading: { readonly recorded?: boolean } = {}) {
  const files = yield* Ignored.inWorkspace(deps, workspace, reading)
  const removal = yield* removalOf(deps, workspace)
  if (removal.blocker !== null) return removal
  if (files._tag === 'Doubt') return { ...removal, removable: false, blocker: files.reason, blockers: [{ message: files.reason, action: null }] }
  if (files.ignored.length === 0) return { ...removal, ignoredFiles: 0 }

  return { ...removal, removable: false, ...Ignored.blocker(files.ignored), ignoredFiles: files.ignored.length, brief: Ignored.named(files.ignored) }
})

/**
 * The workspace of a thread that is still open, listed because someone asked for that one thread: never removable, so a
 * thread reopened between the review and the removal keeps its folder. `keptAfter` is what would keep it once archived.
 * The Clean-up card reads this again every 30 s beside a working agent, so it takes no snapshot of the working copy.
 */
const openRemovalOf = (deps: Deps, workspace: Workspace) =>
  folderRemovalOf(deps, workspace, { recorded: true }).pipe(
    Effect.map(removal => ({
      ...removal,
      removable: false,
      blocker: `Its thread ${workspace.thread} is still open: archive it first.`,
      keptAfter: removal.blocker,
    })),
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
    // One thread's own list already holds its workspace row with the same revisions.
    if ((criteria.thread ?? null) !== null) return []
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
          const removal = yield* removalOf(deps, workspace)
          if (removal.blocker !== null)
            return {
              id: `unlanded-thread:${workspace.thread}`,
              kind: 'unlanded-thread',
              title: thread.value.title,
              detail: `settled, no write since ${new Date(thread.value.updatedAt).toISOString()}; the revisions in its workspace ${workspace.path} are unknown`,
              since: thread.value.updatedAt,
              removable: false,
              blocker: removal.blocker,
              owner: { thread: workspace.thread, by: null, test: false, pid: null, since: workspace.createdAt },
              ownerGone: false,
              project: workspace.project,
              path: workspace.path,
            } satisfies Leftover
          const commits = removal.commits ?? 0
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
