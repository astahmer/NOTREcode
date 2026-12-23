import { Codecs } from '@notrecode/kernel/codecs'
import { WireError } from '@notrecode/kernel/errors'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Workspace } from '@notrecode/tools-core/workspace'
import { ShellJobs, toolsCorePlugin } from '@notrecode/tools-core'
import { Effect, Exit, FileSystem, Layer, Option, Path, Schema, Scope } from 'effect'
import { Digest } from 'effect/crypto'
import type { FileEntry, StagedFile } from './protocol.ts'
import { type WorkspaceOperationResult, WorkspaceTransfer } from './workspace-transport.ts'

export interface WorkspaceWorkerOptions {
  /** The worker home: staged and active workspace roots live under `workspaces/`, never in a run directory. */
  readonly homeDirectory: string
}

/** A workspace root this worker holds: staged (uploaded, not executable) or active (the epoch work runs at). */
interface Held {
  readonly workspaceId: string
  readonly epoch: number
  readonly root: string
  readonly manifest: ReadonlyArray<FileEntry>
}

interface Staged extends Held {
  readonly chunks: ReadonlyArray<ReadonlyArray<FileEntry>>
  committed: boolean
}

interface Active extends Held {
  /** Closing it tears the workspace's own kernel down: its background jobs die with the epoch they belong to. */
  readonly close: Effect.Effect<void>
  readonly kernel: Effect.Success<ReturnType<typeof makeKernel>>
}

const unsafeId = /[^A-Za-z0-9._-]/u

/**
 * The worker's side of a placed workspace: an uploaded root per workspace and epoch, activated under one epoch at a
 * time, and the same operation implementations the home runs — file and shell tools resolved against the staged root,
 * not against the home's copy. It holds no home database and no identity: the epoch it was last activated at and the
 * files it was given are the whole of its state, and a restarted worker resumes from the files on disk.
 */
export const makeWorkspaceWorker = Effect.fn('workspace worker start')(function* (options: WorkspaceWorkerOptions) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const digest = yield* Digest.Digest
  // Nothing creates it up front: the first staged file makes its own parents, under a workspace id this worker accepted.
  const workspaces = path.join(options.homeDirectory, 'workspaces')

  const staged = new Map<string, Staged>()
  const active = new Map<string, Active>()

  const hash = (content: Uint8Array) => digest.digestHex(Digest.sha256, content)

  /** Refuses an id or epoch that would escape the worker home, or that no frame can legitimately name. */
  const entryDirectory = (workspaceId: string, epoch: number) =>
    unsafeId.test(workspaceId) || !Number.isInteger(epoch) || epoch < 1 ? undefined : path.join(workspaces, workspaceId, String(epoch))

  const staleEpoch = (input: { readonly workspaceId: string; readonly epoch: number; readonly held: number }) =>
    WorkspaceTransfer.refusal({
      workspaceId: input.workspaceId,
      reason: 'stale-epoch',
      message: `${input.workspaceId} is held at epoch ${input.held}, not ${input.epoch}`,
      hint: 'A newer epoch owns this workspace: send the frame under the active epoch, or re-stage it. Nothing was changed.',
    })

  /**
   * A disk failure while staging or releasing. A full volume, a read-only home or a permission is an operator's problem,
   * so the coordinator gets a refusal with what to do about it rather than a defect that leaves the frame unanswered.
   */
  const diskFailure = (input: { readonly workspaceId: string; readonly what: string; readonly error: { readonly message: string } }) =>
    WorkspaceTransfer.refusal({
      workspaceId: input.workspaceId,
      reason: 'staging-incomplete',
      message: `${input.what}: ${input.error.message}`,
      hint: 'The worker could not write its workspace home: free space or fix permissions there, then resume the upload from the chunk this answered.',
    })

  const resolveInside = (root: string, relative: string) => {
    const joined = path.join(root, relative)
    const back = path.relative(root, joined)
    return back === '' || (!back.startsWith('..') && !path.isAbsolute(back)) ? joined : undefined
  }

  /** Files of the manifest already on disk with the manifest's hash: what a resumed upload does not re-send. */
  const verified = Effect.fn('workspace worker verified-files')(function* (root: string, manifest: ReadonlyArray<FileEntry>) {
    const present = new Set<string>()
    yield* Effect.forEach(
      manifest,
      entry =>
        Effect.gen(function* () {
          const target = resolveInside(root, entry.path)
          if (target === undefined) return
          const content = yield* Effect.option(fs.readFile(target))
          if (Option.isNone(content)) return
          if ((yield* hash(content.value)) === entry.hash) present.add(entry.path)
        }),
      { concurrency: 16, discard: true },
    )

    return present
  })

  /** The staging entry this frame names, or none: an entry at another epoch is held by a newer one and never used. */
  const held = (workspaceId: string, epoch: number): Option.Option<Staged> => {
    const entry = staged.get(workspaceId)
    return entry === undefined || entry.epoch !== epoch ? Option.none() : Option.some(entry)
  }

  /** Begins or resumes an upload: the answer is the first chunk this workspace does not hold yet. */
  const stageState = Effect.fn('workspace worker stage-state')(function* (input: {
    readonly workspaceId: string
    readonly epoch: number
    readonly manifest: ReadonlyArray<FileEntry>
  }) {
    const directory = entryDirectory(input.workspaceId, input.epoch)
    if (directory === undefined)
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'unknown-workspace',
        message: `${input.workspaceId} is not a workspace id a worker can stage`,
        hint: 'A workspace id is stable and only holds letters, digits, dots, dashes and underscores.',
      })
    const current = staged.get(input.workspaceId)
    if (current !== undefined && current.epoch > input.epoch)
      return yield* staleEpoch({ workspaceId: input.workspaceId, epoch: input.epoch, held: current.epoch })
    if (current !== undefined && current.epoch < input.epoch) yield* release(input.workspaceId)
    const chunks = WorkspaceTransfer.chunkPlan(input.manifest)
    const root = path.join(directory, 'root')
    yield* fs
      .makeDirectory(root, { recursive: true })
      .pipe(Effect.mapError(error => diskFailure({ workspaceId: input.workspaceId, what: `staging root ${root}`, error })))
    const next = staged.get(input.workspaceId)
    const present = next === undefined ? new Set<string>() : yield* verified(root, input.manifest)

    staged.set(input.workspaceId, { ...input, root, chunks, committed: next?.committed === true })
    return { nextChunk: WorkspaceTransfer.firstMissingChunk(chunks, entry => present.has(entry.path)), files: present.size }
  })

  /** Writes one verified chunk. Bytes that do not hash to the manifest entry write nothing at all. */
  const stageChunk = Effect.fn('workspace worker stage-chunk')(function* (input: {
    readonly workspaceId: string
    readonly epoch: number
    readonly index: number
    readonly files: ReadonlyArray<StagedFile>
  }) {
    const entry = yield* Option.match(held(input.workspaceId, input.epoch), {
      onNone: () =>
        staged.get(input.workspaceId) === undefined
          ? Effect.fail(
              WorkspaceTransfer.refusal({
                workspaceId: input.workspaceId,
                reason: 'not-staged',
                message: `no staged workspace ${input.workspaceId}`,
                hint: 'Send `StageWorkspace` for this workspace and epoch before its chunks.',
              }),
            )
          : Effect.fail(staleEpoch({ workspaceId: input.workspaceId, epoch: input.epoch, held: staged.get(input.workspaceId)?.epoch ?? 0 })),
      onSome: Effect.succeed,
    })
    const planned = entry.chunks[input.index]
    if (planned === undefined)
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'corrupt-chunk',
        message: `chunk ${input.index} is not part of this workspace's ${entry.chunks.length}-chunk upload`,
        hint: 'Re-send the manifest (`StageWorkspace`), which recomputes the chunks, then continue from the index it answers.',
      })
    const expected = new Map(planned.map(file => [file.path, file.hash]))
    const received = new Map(input.files.map(file => [file.path, file]))
    const corrupt = (message: string) =>
      WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'corrupt-chunk',
        message: `chunk ${input.index}: ${message}`,
        hint: 'Re-send that chunk: nothing of it was written, and the chunks already in place stay.',
      })
    if (received.size !== expected.size || [...expected].some(([file, hash]) => received.get(file)?.hash !== hash))
      return yield* corrupt('its files are not the ones the manifest plans for this index')
    for (const file of input.files) if ((yield* hash(file.content)) !== file.hash) return yield* corrupt(`${file.path} does not hash to ${file.hash}`)
    yield* Effect.forEach(
      input.files,
      file => {
        const target = resolveInside(entry.root, file.path)
        // A path the coordinator planned but that resolves outside the staged root is a corrupt manifest, not a defect.
        if (target === undefined)
          return Effect.fail(
            WorkspaceTransfer.refusal({
              workspaceId: input.workspaceId,
              reason: 'corrupt-chunk',
              message: `manifest path ${file.path} escapes the staged root`,
              hint: `Re-send the manifest (\`StageWorkspace\`) with workspace-relative paths: no leading /, no .. segment. Nothing of chunk ${input.index} was written past the root.`,
            }),
          )
        return fs.makeDirectory(path.dirname(target), { recursive: true }).pipe(
          Effect.andThen(fs.writeFile(target, file.content)),
          Effect.mapError(error => diskFailure({ workspaceId: input.workspaceId, what: `writing ${file.path}`, error })),
        )
      },
      { concurrency: 8, discard: true },
    )

    return { index: input.index }
  })

  const commit = Effect.fn('workspace worker stage-commit')(function* (input: { readonly workspaceId: string; readonly epoch: number }) {
    const entry = yield* Option.match(held(input.workspaceId, input.epoch), {
      onNone: () =>
        Effect.fail(
          WorkspaceTransfer.refusal({
            workspaceId: input.workspaceId,
            reason: 'not-staged',
            message: `no staged workspace ${input.workspaceId} at epoch ${input.epoch}`,
            hint: 'Send `StageWorkspace` first: a commit only completes an upload the worker already holds.',
          }),
        ),
      onSome: Effect.succeed,
    })
    const present = yield* verified(entry.root, entry.manifest)
    const next = WorkspaceTransfer.firstMissingChunk(entry.chunks, file => present.has(file.path))
    if (next < entry.chunks.length)
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'staging-incomplete',
        message: `${next} of ${entry.chunks.length} chunks are in place`,
        hint: `Resume at chunk ${next}: re-send the chunks from there, then commit again.`,
      })

    staged.set(input.workspaceId, { ...entry, committed: true })
    return { files: entry.manifest.length, bytes: WorkspaceTransfer.bytes(entry.manifest) }
  })

  /**
   * Makes this epoch the workspace's active root. The previous epoch's kernel closes first, so nothing it started can
   * write into a root a newer epoch already owns; nothing of the new root runs before this returns.
   */
  const activate = Effect.fn('workspace worker activate')(function* (input: { readonly workspaceId: string; readonly epoch: number }) {
    const entry = yield* Option.match(held(input.workspaceId, input.epoch), {
      onNone: () =>
        Effect.fail(
          WorkspaceTransfer.refusal({
            workspaceId: input.workspaceId,
            reason: 'not-staged',
            message: `no staged workspace ${input.workspaceId} at epoch ${input.epoch}`,
            hint: 'Stage and commit the workspace under this epoch before activating it.',
          }),
        ),
      onSome: Effect.succeed,
    })
    if (!entry.committed)
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'staging-incomplete',
        message: `${input.workspaceId} at epoch ${input.epoch} was never committed`,
        hint: 'Finish the upload (`StageCommit`), then activate.',
      })
    const previous = active.get(input.workspaceId)
    if (previous !== undefined && previous.epoch > input.epoch)
      return yield* staleEpoch({ workspaceId: input.workspaceId, epoch: input.epoch, held: previous.epoch })
    if (previous !== undefined && previous.epoch === input.epoch) return { root: entry.root, previousEpoch: null }
    if (previous !== undefined) {
      yield* previous.close
      active.delete(input.workspaceId)
    }
    const scope = yield* Scope.make()
    const built = yield* Effect.gen(function* () {
      // The workspace's own kernel: the same file and shell implementations the home runs, rooted at the staged copy.
      const services = yield* Layer.build(Layer.merge(Workspace.layer(entry.root), ShellJobs.layer))
      // A generation that refuses to build is a defect here: a workspace this worker accepted must execute.
      return yield* makeKernel([toolsCorePlugin()]).pipe(Effect.provide(services), Effect.orDie)
    }).pipe(
      // The services this worker already holds, so the caller only owes what it alone carries (a process spawner).
      Effect.provideService(Scope.Scope, scope),
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
      Effect.provideService(Digest.Digest, digest),
      Effect.orDie,
    )

    active.set(input.workspaceId, {
      ...entry,
      kernel: built,
      close: Scope.close(scope, Exit.void),
    })
    return { root: entry.root, previousEpoch: previous?.epoch ?? null }
  })

  /** Runs one allowlisted operation against the active root under the epoch the caller names. */
  const run = Effect.fn('workspace worker run-operation')(function* (input: {
    readonly workspaceId: string
    readonly epoch: number
    readonly operation: string
    readonly input: unknown
  }) {
    if (!WorkspaceTransfer.isOperation(input.operation) || WorkspaceTransfer.isBackgroundShell(input.operation, input.input))
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'unsupported-operation',
        message: `${input.operation} is not on the workspace allowlist`,
        hint: 'Only the file tools, `workspace.root` and foreground `shell.run` run against a staged root; move this work back to the home.',
      })
    const entry = active.get(input.workspaceId)
    if (entry === undefined)
      return yield* WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'not-active',
        message: `no active root for ${input.workspaceId}`,
        hint: 'Stage the workspace, commit it at this epoch, then activate it: a staged root never executes.',
      })
    if (entry.epoch !== input.epoch) return yield* staleEpoch({ workspaceId: input.workspaceId, epoch: input.epoch, held: entry.epoch })
    const result = yield* Effect.result(entry.kernel.invokeEncoded(input.operation, input.input))
    if (result._tag === 'Success') return { _tag: 'Output', output: result.success } satisfies WorkspaceOperationResult
    const encoded = yield* Schema.encodeUnknownEffect(Codecs.json(WireError))(result.failure).pipe(Effect.orDie)

    return { _tag: 'Failed', error: encoded } satisfies WorkspaceOperationResult
  })

  /** Drops a workspace's staged and active roots: the epoch's kernel goes first, then the files it ran on. */
  const release = Effect.fn('workspace worker release')(function* (workspaceId: string) {
    const entry = active.get(workspaceId)
    if (entry !== undefined) {
      yield* entry.close
      active.delete(workspaceId)
    }
    staged.delete(workspaceId)
    yield* fs
      .remove(path.join(workspaces, workspaceId), { recursive: true, force: true })
      .pipe(Effect.mapError(error => diskFailure({ workspaceId, what: `removing ${path.join(workspaces, workspaceId)}`, error })))
  })

  return {
    /** The root this workspace currently executes at, when it has one. */
    activeRoot: (workspaceId: string) => Option.map(Option.fromUndefinedOr(active.get(workspaceId)), entry => entry.root),
    stageState,
    stageChunk,
    commit,
    activate,
    run,
    release,
  }
})
