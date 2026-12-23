import { Schema } from 'effect'
import { type FileEntry, type WorkspaceRefusalReason, workspaceRefusalReasons } from './protocol.ts'

/**
 * A frame that was refused instead of run: a stale epoch, a chunk whose bytes do not hash to its manifest entry, an
 * operation off the workspace allowlist, a workspace assigned to another worker. Every refusal names the recovery path,
 * because the caller has no other way to tell a lost workspace from a slow one.
 */
export class WorkspaceRefusal extends Schema.TaggedError<WorkspaceRefusal>()('WorkspaceRefusal', {
  workspaceId: Schema.String,
  reason: Schema.Literals(workspaceRefusalReasons),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** What a workspace accepts, whatever a caller asks for. */
export interface TransferLimits {
  /** Refuse a workspace whose files add up to more than this, before the first chunk. Unset carries no cap. */
  readonly maxStagedBytes?: number | undefined
}

/** One workspace-dependent operation a placed workspace ran on a worker: the encoded output, or its own encoded error. */
export type WorkspaceOperationResult = { readonly _tag: 'Output'; readonly output: unknown } | { readonly _tag: 'Failed'; readonly error: unknown }

/** A `shell.run` input that asks for a background job. */
const BackgroundInput = Schema.Struct({ background: Schema.Literal(true) })
const isBackgroundInput = Schema.is(BackgroundInput)

const sizeLabel = (bytes: number) =>
  bytes < 1024 ? `${bytes} B` : bytes < 1024 * 1024 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`

/**
 * The workspace wire's shared half: what may run against a staged root, how a manifest is chunked, when an upload
 * resumes, and what a refusal says. Pure and identical on both sides, so the home cannot plan a transfer the worker
 * would read differently — every function here is one rule of the same contract.
 */
export class WorkspaceTransfer {
  /**
   * The operations a placed workspace may run on the worker that holds its root. Everything here resolves paths against
   * the staged root only, so the worker's own resolver applies exactly the checks the local one did: a path outside the
   * root is refused there. A path-dependent operation outside this list must never fall through to the home's copy of
   * the workspace, which is stale the moment work is placed elsewhere.
   */
  static readonly operations: ReadonlyArray<string> = [
    // The root itself, so a caller can read where this placement executes.
    'workspace.root',
    'fs.read',
    'fs.write',
    'fs.edit',
    'fs.glob',
    'fs.grep',
    'fs.mentions',
    'fs.list',
    'fs.readText',
    // Foreground commands only: a background job's id would name a job in the worker's kernel, not the caller's.
    'shell.run',
  ]

  static readonly defaultLimits: TransferLimits = {}

  static readonly refusal = (input: {
    readonly workspaceId: string
    readonly reason: WorkspaceRefusalReason
    readonly message: string
    readonly hint: string
  }) => new WorkspaceRefusal(input)

  /** True when `operation` may run against a staged root. */
  static readonly isOperation = (operation: string) => WorkspaceTransfer.operations.includes(operation)

  /**
   * A background job's id would name a job in the worker's own kernel, so a placed workspace runs foreground commands
   * only: the job would die with the placement and its id would mean nothing at the home.
   */
  static readonly isBackgroundShell = <Input>(operation: string, input: Input) => operation === 'shell.run' && isBackgroundInput(input)

  /**
   * The plan an upload follows: one chunk per file, in path order, so the index is the same on both sides however each
   * is configured, and a resumed transfer re-sends at most the file it stopped in.
   */
  static readonly chunkPlan = (manifest: ReadonlyArray<FileEntry>): ReadonlyArray<ReadonlyArray<FileEntry>> =>
    [...manifest].sort((left, right) => left.path.localeCompare(right.path)).map(entry => [entry])

  static readonly bytes = (manifest: ReadonlyArray<FileEntry>) => manifest.reduce((total, entry) => total + entry.size, 0)

  /**
   * The first chunk a worker does not fully hold, given the files it verified: staging resumes there. A chunk counts only
   * when every one of its files is present with the manifest's hash, so a half-written chunk is re-sent whole.
   */
  static readonly firstMissingChunk = (chunks: ReadonlyArray<ReadonlyArray<FileEntry>>, present: (entry: FileEntry) => boolean) => {
    for (const [index, chunk] of chunks.entries()) if (!chunk.every(entry => present(entry))) return index
    return chunks.length
  }

  /**
   * Refuses a workspace a worker has no budget for, before the first chunk: a staging root that fills the disk fails the
   * move halfway, after the source already parked its writers.
   */
  static readonly refuseOversize = (input: {
    readonly workspaceId: string
    readonly manifest: ReadonlyArray<FileEntry>
    readonly limits: TransferLimits
    readonly freeBytes?: number | undefined
  }) => {
    const total = WorkspaceTransfer.bytes(input.manifest)
    const cap = input.limits.maxStagedBytes
    if (cap !== undefined && total > cap)
      return WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'staging-incomplete',
        message: `the workspace is ${sizeLabel(total)}, over the ${sizeLabel(cap)} staging budget`,
        hint: 'Raise the staging budget this home sends a worker (fleet.workspace.maxStagedMb), or move less of the workspace.',
      })
    const free = input.freeBytes
    if (free !== undefined && total > free)
      return WorkspaceTransfer.refusal({
        workspaceId: input.workspaceId,
        reason: 'staging-incomplete',
        message: `the workspace is ${sizeLabel(total)} and the staging volume has ${sizeLabel(free)} free`,
        hint: 'Free space on the worker, or move the workspace to another worker (`notre fleet workers` shows their free disk).',
      })
    return undefined
  }
}
