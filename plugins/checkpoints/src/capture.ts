import { type InvokeError } from '@notrecode/kernel/errors'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { messagesList, ThreadNotFound, ThreadsStorageFailure } from '@notrecode/threads/contracts'
import { orNoFolder, workspaceRoot } from '@notrecode/tools-core/contracts'
import { type WorkspaceRepo, workspacesGet, workspaceRepos } from '@notrecode/workspace/contracts'
import { Effect, Option } from 'effect'
import { type BlobDeps, captureTree } from './blobs.ts'
import {
  type Checkpoint,
  type CheckpointRepo,
  CheckpointIoFailure,
  type CheckpointRepoFailed,
  type CheckpointStorageFailure,
  CheckpointWorkspaceUnavailable,
} from './contracts.ts'
import type { Git } from './git.ts'
import type { Jj } from './jj.ts'
import type { CheckpointStore, StoredBlob, StoredFile } from './store.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

/** Every failure a capture can produce, in the order the operations declare them. */
export type CheckpointCaptureError =
  | CheckpointWorkspaceUnavailable
  | CheckpointRepoFailed
  | CheckpointIoFailure
  | CheckpointStorageFailure
  | ThreadNotFound
  | ThreadsStorageFailure
  | InvokeError

export interface RecorderDeps {
  readonly store: CheckpointStore
  readonly jj: Jj
  readonly git: Git
  readonly blobs: BlobDeps
}

export interface RecordInput {
  readonly threadId: string
  readonly label: string | undefined
  /** The `agent.turn` run whose start is being recorded; undefined for a manual checkpoint. */
  readonly runId?: string | undefined
}

/** Existence check with the plugin's error type: a raw `PlatformError` never leaks out of a checkpoint operation. */
const fileExists = (deps: Pick<BlobDeps, 'fs'>, absolute: string) =>
  deps.fs
    .exists(absolute)
    .pipe(Effect.mapError(cause => new CheckpointIoFailure({ path: absolute, message: cause.message, hint: 'Check that the path is readable, then retry.' })))

const missingWorkspace = (threadId: string) =>
  new CheckpointWorkspaceUnavailable({
    threadId,
    hint: 'The thread workspace folder is gone. Recreate it with `workspaces.create` or remove it with `workspaces.remove { force: true }`, then retry.',
  })

const noRoot = (threadId: string) =>
  new CheckpointWorkspaceUnavailable({
    threadId,
    hint: 'Load @notrecode/workspace (per-thread JJ workspaces) or @notrecode/tools-core (workspace.root) so a checkpoint has a folder to cover.',
  })

/** One repository's state: JJ metadata, or the commit a git working copy is at. */
const captureRepo = Effect.fn('capture repo')(function* (
  deps: Pick<RecorderDeps, 'jj' | 'git'>,
  repo: WorkspaceRepo,
): Effect.fn.Return<CheckpointRepo, CheckpointRepoFailed> {
  if (repo.vcs === 'git') {
    const state = yield* deps.git.state(repo.path)
    return {
      name: repo.name,
      project: repo.project,
      workspacePath: repo.path,
      vcs: 'git',
      operationId: null,
      changeId: state.changeId,
      commitId: state.commitId,
    }
  }
  const state = yield* deps.jj.state(repo.path)

  return {
    name: repo.name,
    project: repo.project,
    workspacePath: repo.path,
    vcs: 'jj',
    operationId: state.operationId,
    changeId: state.changeId,
    commitId: state.commitId,
  }
})

/** Content-addressed blob rows for one capture: a hash twice (same content in two files) stores once. */
const blobsOf = (files: ReadonlyArray<{ readonly hash: string; readonly bytes: Uint8Array }>): ReadonlyArray<StoredBlob> => {
  const byHash = new Map<string, Uint8Array>()
  for (const file of files) if (!byHash.has(file.hash)) byHash.set(file.hash, file.bytes)
  return [...byHash].map(([hash, bytes]) => ({ hash, bytes }))
}

/**
 * Records a checkpoint: the thread's newest message seq plus the state of the directory the thread works in. A thread
 * with a JJ workspace records JJ metadata only (JJ keeps the content); otherwise a bounded, content-addressed snapshot
 * of every file is stored, which a later rewind can write back.
 */
export const makeRecorder = (deps: RecorderDeps) => {
  /** Records unconditionally; a manual save point is never deduplicated. */
  const record = (input: RecordInput, automatic = false): Effect.Effect<Checkpoint, CheckpointCaptureError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      // Newest message first: `messageSeq` is what the turn is about to answer, and where a rewind forks.
      const page = yield* kernel.invoke(messagesList, { thread: input.threadId, order: 'desc', limit: 1 })
      const messageSeq = page.messages[0]?.seq ?? 0
      const createdAt = WallClock.currentTimeMillis()
      const base = {
        id: WallClock.randomId(),
        threadId: input.threadId,
        messageSeq,
        runId: input.runId ?? null,
        label: input.label ?? null,
        createdAt,
      } as const
      const workspace = yield* Effect.option(kernel.invoke(workspacesGet, { thread: input.threadId }))

      if (Option.isSome(workspace)) {
        const recorded = workspace.value
        const path = recorded.path
        const exists = yield* fileExists(deps.blobs, path)
        if (!exists) return yield* missingWorkspace(input.threadId)
        const repos = workspaceRepos(recorded)
        // A single JJ workspace keeps the cheap JJ-only checkpoint (three columns, no rows). A project that spans
        // repositories, or a single git repository, records one commit id per repository so a rewind covers them all.
        if (recorded.vcs !== 'multi' && repos.every(repo => repo.vcs === 'jj')) {
          const state = yield* deps.jj.state(path)
          const checkpoint: Checkpoint = {
            ...base,
            kind: 'jj',
            repos: [],
            project: recorded.project,
            workspacePath: path,
            jjOperationId: state.operationId,
            jjChangeId: state.changeId,
            jjCommitId: state.commitId,
            fileCount: 0,
            byteCount: 0,
            truncated: false,
          }
          yield* deps.store.insert({ checkpoint, files: [], blobs: [] })
          return checkpoint
        }
        const states = yield* Effect.forEach(repos, repo => captureRepo(deps, repo), { concurrency: 1 })
        const checkpoint: Checkpoint = {
          ...base,
          kind: 'repos',
          repos: states,
          project: recorded.project,
          workspacePath: path,
          jjOperationId: null,
          jjChangeId: null,
          jjCommitId: null,
          fileCount: 0,
          byteCount: 0,
          truncated: false,
        }
        yield* deps.store.insert({ checkpoint, files: [], blobs: [] })
        return checkpoint
      }

      // A thread with no folder has none to cover: the refusal says so, never the server's. A plain chat is refused by
      // the threads plugin, and one a server recorded no folder for makes the root die.
      const caller = yield* CurrentInvocation
      const root = yield* kernel.invoke(workspaceRoot, {}).pipe(
        withInvocation({ ...caller, scope: { ...caller.scope, thread: input.threadId } }),
        Effect.mapError(error =>
          error._tag === 'OperationDenied' ? new CheckpointWorkspaceUnavailable({ threadId: input.threadId, hint: error.reason }) : noRoot(input.threadId),
        ),
        orNoFolder(() => Effect.fail(noRoot(input.threadId))),
      )
      const tree = yield* captureTree(deps.blobs, root.root, { requireComplete: automatic })
      const checkpoint: Checkpoint = {
        ...base,
        kind: 'blobs',
        repos: [],
        project: null,
        workspacePath: root.root,
        jjOperationId: null,
        jjChangeId: null,
        jjCommitId: null,
        fileCount: tree.files.length,
        byteCount: tree.byteCount,
        truncated: tree.truncated,
      }
      const files: ReadonlyArray<StoredFile> = tree.files.map(file => ({ path: file.path, hash: file.hash, size: file.size }))
      yield* deps.store.insert({ checkpoint, files, blobs: blobsOf(tree.files) })

      return checkpoint
    }).pipe(Effect.withSpan('checkpoint capture', { attributes: { 'thread.id': input.threadId } }))

  /** A turn's checkpoint: skipped when the thread already has one at its newest seq (a resumed turn adds nothing). */
  const recordAtTurnStart = (threadId: string, runId?: string): Effect.Effect<Option.Option<Checkpoint>, CheckpointCaptureError, Kernel> =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const page = yield* kernel.invoke(messagesList, { thread: threadId, order: 'desc', limit: 1 })
      const messageSeq = page.messages[0]?.seq ?? 0
      if (yield* deps.store.has(threadId, messageSeq)) return Option.none()

      return Option.some(yield* record({ threadId, label: undefined, runId }, true))
    })

  return { record, recordAtTurnStart }
}

export type Recorder = ReturnType<typeof makeRecorder>
