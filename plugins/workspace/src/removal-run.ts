import { type InvokeError } from '@notrecode/kernel/errors'
import { type Kernel } from '@notrecode/kernel/kernel-service'
import { activity, runKind } from '@notrecode/runs/authoring'
import { Effect, Option, Schema } from 'effect'
import type { GitCommandFailed, JjCommandFailed } from './command-errors.ts'
import {
  RemovedFolder,
  type Workspace,
  type WorkspaceFolderChanged,
  type WorkspaceHasChanges,
  type WorkspaceHasIgnoredFiles,
  type WorkspaceInUse,
  type WorkspaceIoFailure,
  type WorkspaceMissingDirectory,
  type WorkspaceNotFound,
  type WorkspaceStorageFailure,
} from './contracts.ts'

/**
 * The kind a removal is journaled as. A person asking for a workspace to go is answered at once with this run's id: the
 * folder comes apart here, in the background, and a server that stops in the middle finishes it after the restart
 * (`runs.recover`) or says it could not.
 */
export const workspaceRemovalKind = 'workspace.remove'

/**
 * The states a removal run is still on its way in: what `runs.list` is asked for when the board and the list look for
 * removals, and what keeps a paused or parked removal reading as "being deleted" instead of as a workspace at rest.
 */
export const workspaceRemovalInFlight = ['queued', 'running', 'waitingApproval', 'waiting', 'paused'] as const

export const WorkspaceRemoval = Schema.Struct({
  thread: Schema.String,
  /** The workspace's name and folder, as the record had them: the run answers with what it removed. */
  name: Schema.String,
  path: Schema.String,
  /** The folder the person asked to delete, as it was then; `null` when there was none left to delete. */
  folder: Schema.NullOr(RemovedFolder),
  /** What the caller allowed: `force` discards unlanded work and ignored files, and only for a person. */
  force: Schema.Boolean,
  /** Whether a person asked. The run has no caller, so the answer the removal was given travels with it. */
  person: Schema.Boolean,
  /** When the person asked, epoch ms: what the folder held is checked again against it, before anything is forgotten. */
  askedAt: Schema.Number,
})
export type WorkspaceRemoval = typeof WorkspaceRemoval.Type

const WorkspaceRemovalDone = Schema.Struct({
  thread: Schema.String,
  name: Schema.String,
  path: Schema.String,
  /** Whether a folder was actually deleted; false when none was left, or when a new one stands there instead. */
  folderRemoved: Schema.Boolean,
})

/**
 * What the checks before a removal can refuse with: the same answers `workspaces.remove` gives a caller, because the run
 * makes the same checks — they read the folder as it is now, minutes after the person's answer.
 */
type RemovalRefused =
  | WorkspaceMissingDirectory
  | WorkspaceInUse
  | WorkspaceHasChanges
  | WorkspaceHasIgnoredFiles
  | WorkspaceStorageFailure
  | JjCommandFailed
  | GitCommandFailed

/** What the removal reads and does: the store, the version control it forgets, and the folder it deletes. */
export interface WorkspaceRemovalDeps {
  /** The record still on disk, or `None` when an earlier drive already dropped it. */
  readonly record: (thread: string) => Effect.Effect<Option.Option<Workspace>, WorkspaceStorageFailure>
  /**
   * Every check `workspaces.remove` makes, made again here on the record the run holds: whether the thread's runs or
   * another workspace hold it, what it still carries, and whether a turn started after the person answered, which `force`
   * does not cover.
   */
  readonly checks: (removal: WorkspaceRemoval, workspace: Workspace) => Effect.Effect<void, RemovalRefused, Kernel>
  /** Refuses when the folder at the recorded path is no longer the one the person asked to delete. */
  readonly unchanged: (removal: WorkspaceRemoval) => Effect.Effect<void, WorkspaceFolderChanged | WorkspaceIoFailure>
  /**
   * `workspaces.forget`, through the kernel: the workspace is forgotten in each of its repositories and the folder stays
   * where it is. Called as the operation it is, so a plugin that wraps that step sees the removal like any other caller.
   */
  readonly forget: (
    thread: string,
  ) => Effect.Effect<ReadonlyArray<string>, WorkspaceNotFound | WorkspaceStorageFailure | JjCommandFailed | GitCommandFailed | InvokeError, Kernel>
  /** Deletes the folder this removal set out to delete, and only that one. */
  readonly removeFiles: (removal: WorkspaceRemoval) => Effect.Effect<boolean, WorkspaceFolderChanged | WorkspaceIoFailure>
  /** Drops the record and its recipe slot; safe to repeat. */
  readonly dropRecord: (thread: string) => Effect.Effect<void, WorkspaceStorageFailure>
}

/**
 * The removal itself, as a durable run: it checks the folder is still the one the person asked to delete and still holds
 * nothing the person did not agree to lose — a file written between the answer and this step keeps the folder, because the
 * checks read it again — then forgets the workspace in its version control, deletes the folder through `rm` (the same call
 * the leftovers sweep deletes with), and drops the record last. Each step is its own activity, so the run's timeline says
 * "forget the workspace", "remove the files", "drop the record" while it goes, a restart continues at the step it stopped
 * in and never repeats a committed one, and a failure leaves the record in place: the workspace stays recorded, and asking
 * again removes it.
 */
export const workspaceRemovalRun = (deps: WorkspaceRemovalDeps) =>
  runKind({
    kind: workspaceRemovalKind,
    description: 'Removes one thread workspace: check it again, forget it in its version control, delete its folder, then drop its record.',
    input: WorkspaceRemoval,
    output: WorkspaceRemovalDone,
    startOperation: 'workspaces.remove',
    run: input =>
      Effect.gen(function* () {
        const record = yield* deps.record(input.thread)
        // A record an earlier drive already dropped has nothing left to forget: the folder is all that can remain.
        if (Option.isSome(record))
          yield* activity(
            'forget the workspace',
            // The folder first: a workspace deleted and made anew by hand is not this one, and forgetting its name would take
            // a record nobody asked to touch. Then the checks again, because the folder may have changed since the answer.
            () => deps.unchanged(input).pipe(Effect.andThen(deps.checks(input, record.value)), Effect.andThen(deps.forget(input.thread))),
            { output: Schema.Array(Schema.String), idempotencyKey: `forget:${input.thread}` },
          )
        const folderRemoved = yield* activity('remove the files', () => deps.removeFiles(input), {
          output: Schema.Boolean,
          idempotencyKey: `files:${input.thread}`,
        })
        yield* activity('drop the record', () => deps.dropRecord(input.thread), {
          output: Schema.Void,
          idempotencyKey: `record:${input.thread}`,
        })

        return { thread: input.thread, name: input.name, path: input.path, folderRemoved }
      }),
  })
