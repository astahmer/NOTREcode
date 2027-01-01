/**
 * The disk plugin's operations: what each root costs, what deleting it would really free, and the preview a person
 * confirms before anything is removed. Sizes are on-disk bytes; `shared` counts bytes another root still holds, so
 * `unique + shared` is the size and only `unique` (or a set whose every holder is selected) dies with a removal.
 */

import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

const Bytes = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
const Millis = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const DiskRole = Schema.Literals(['checkout', 'dependencies', 'scratch', 'artifacts'])
export type DiskRole = typeof DiskRole.Type

export const RoleBytes = Schema.Struct({
  checkout: Bytes.annotate({ description: 'The checkout itself: sources, history and anything unrecognised.' }),
  dependencies: Bytes.annotate({ description: 'Installed dependency trees (`node_modules`, `.venv`, `vendor`).' }),
  scratch: Bytes.annotate({ description: 'Scratch folders (`.tmp`, `tmp`).' }),
  artifacts: Bytes.annotate({ description: 'Build output, caches and logs (`dist`, `build`, `.next`, `coverage`, `target`).' }),
})
export type RoleBytes = typeof RoleBytes.Type

export const DiskRoot = Schema.Struct({
  id: Schema.String.annotate({ description: 'Stable id: the source, the kind and the real path.' }),
  path: Schema.String.annotate({ description: 'Absolute, real path of the folder measured.' }),
  label: Schema.String.annotate({ description: 'What a person calls it: a thread title, or the store’s name.' }),
  kind: Schema.Literals(['thread', 'store', 'artifacts', 'other']),
  source: Schema.Literals(['workspace', 'config', 'cache', 'artifact']),
  thread: Schema.optionalKey(Schema.String).annotate({ description: 'The thread this root belongs to, when it belongs to one.' }),
})
export type DiskRoot = typeof DiskRoot.Type

export const DiskThreadState = Schema.Literals(['running', 'idle', 'quiet', 'unknown'])
export type DiskThreadState = typeof DiskThreadState.Type

export const DiskThread = Schema.Struct({
  thread: Schema.String,
  title: Schema.String,
  rootId: Schema.String,
  path: Schema.String,
  state: DiskThreadState.annotate({
    description:
      '`running` a turn is executing, `idle` written recently, `quiet` not for a while, `unknown` nobody could tell. It never says that the folder can go.',
  }),
  checked: Schema.String.annotate({
    description: 'What was looked at, in words: the process in the folder or its last write. Commits and ignored files are not: `leftovers.list` reads those.',
  }),
  blocked: Schema.NullOr(Schema.String).annotate({
    description: 'What is using the folder now; null when nothing is, which does not mean that nothing would be lost.',
  }),
  sizeBytes: Bytes,
  allocatedBytes: Bytes,
  uniqueBytes: Bytes.annotate({ description: 'Bytes whose only holder is this root: what reclaiming this root alone frees.' }),
  sharedBytes: Bytes.annotate({ description: 'Bytes another root also holds; reclaiming this root alone frees none of them.' }),
  roles: RoleBytes,
  lastWriteAt: Schema.NullOr(Millis),
  complete: Schema.Boolean.annotate({
    description: 'False when the walk could not measure the whole workspace: its bytes are a floor and it is not reclaimed until measured.',
  }),
})
export type DiskThread = typeof DiskThread.Type

export const DiskStore = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  path: Schema.String,
  kind: Schema.Literals(['package-store', 'compile-cache', 'harness-cache']),
  sizeBytes: Bytes,
  reclaimableBytes: Schema.NullOr(Bytes).annotate({
    description: 'What the store’s owner says its own clean-up would free; null when the owner cannot answer.',
  }),
  owner: Schema.String.annotate({ description: 'The command that cleans it, in a person’s words.' }),
  hint: Schema.String,
})
export type DiskStore = typeof DiskStore.Type

const DiskScan = Schema.Struct({
  state: Schema.Literals(['idle', 'queued', 'running', 'done', 'partial', 'failed']),
  mode: Schema.Literals(['full', 'cached']),
  at: Schema.NullOr(Millis).annotate({ description: 'When the walk last finished.' }),
  startedAt: Schema.NullOr(Millis),
  elapsedMs: Schema.NullOr(Bytes),
  files: Bytes,
  dirs: Bytes,
  roots: Schema.Array(Schema.Struct({ rootId: Schema.String, at: Schema.NullOr(Millis) })).annotate({
    description: 'One per root: how old its numbers are. The header shows the oldest.',
  }),
  errors: Schema.Array(Schema.Struct({ path: Schema.String, reason: Schema.String })),
  truncated: Schema.Boolean.annotate({ description: 'True when a root stopped at its file budget; that root’s totals are a floor, not the whole tree.' }),
  accuracy: Schema.Literals(['exact', 'estimated']).annotate({
    description: '`estimated` when the volume shares bytes the walk cannot see (APFS or btrfs clones), so unique sizes are an upper bound.',
  }),
  uncertainty: Schema.NullOr(Schema.String).annotate({ description: 'What makes the numbers estimated, in one sentence, when they are.' }),
})

export const DiskLedgerRow = Schema.Struct({
  at: Millis,
  kind: Schema.String,
  items: Schema.Int,
  promisedBytes: Bytes,
  freedBytes: Bytes,
})
export type DiskLedgerRow = typeof DiskLedgerRow.Type

const VolumeShape = Schema.Struct({
  path: Schema.String,
  totalBytes: Bytes,
  availableBytes: Bytes,
  floorBytes: Bytes.annotate({ description: 'Free space below which the warning is raised.' }),
})

export const DiskUsage = Schema.Struct({
  volume: VolumeShape,
  threads: Schema.Array(DiskThread),
  stores: Schema.Array(DiskStore),
  unattributed: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      label: Schema.String,
      sizeBytes: Bytes,
      hint: Schema.String,
    }),
  ),
  gone: Schema.Array(Schema.Struct({ thread: Schema.String, title: Schema.String, path: Schema.String })).annotate({
    description: 'Thread workspaces whose folder is gone: records that cost nothing on disk, for Leftovers to remove.',
  }),
  scan: DiskScan,
  ledger: Schema.Array(DiskLedgerRow).annotate({ description: 'The last reclaims: what was promised and what was freed.' }),
  roots: Schema.Array(DiskRoot),
})
export type DiskUsage = typeof DiskUsage.Type

const ReclaimKind = Schema.Literals(['store-prune']).annotate({
  description: 'The shared store kind a reclaim acts on: `store-prune` is the pnpm package store.',
})

const DiskReceiptItem = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  kind: ReclaimKind,
  path: Schema.NullOr(Schema.String),
  sizeBytes: Bytes,
  uniqueBytes: Bytes.annotate({ description: 'Bytes that die with this one item.' }),
  setBytes: Bytes.annotate({ description: 'Bytes that die with the whole selection.' }),
  rebuild: Schema.NullOr(Schema.String).annotate({ description: 'What it costs to get this back, when it is regenerable.' }),
  permanent: Schema.Boolean.annotate({ description: 'True when the removal is permanent; false when it moves to the trash.' }),
})

const DiskSkipped = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  reason: Schema.Literals(['running', 'recent-write', 'unknown-owner', 'unintegrated', 'outside-root', 'not-found']),
  detail: Schema.String,
  action: Schema.NullOr(Schema.String).annotate({ description: 'The one thing that would unblock it, e.g. “reclaim at end of turn”.' }),
})

export const DiskReceipt = Schema.Struct({
  kind: ReclaimKind,
  items: Schema.Array(DiskReceiptItem),
  skipped: Schema.Array(DiskSkipped),
  uniqueBytes: Bytes,
  setBytes: Bytes,
  staysSharedBytes: Bytes.annotate({ description: 'Bytes the selection holds but something else still holds too; reclaiming it frees none of them.' }),
  expectedFreeBytes: Bytes.annotate({ description: 'What the person is told will be freed; the reclaim must carry it back unchanged.' }),
  permanent: Schema.Boolean,
  scannedAt: Schema.NullOr(Millis),
  stale: Schema.Boolean,
})
export type DiskReceipt = typeof DiskReceipt.Type

export const DiskReclaimResult = Schema.Struct({
  kind: ReclaimKind,
  removed: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, bytes: Bytes })),
  failed: Schema.Array(Schema.Struct({ id: Schema.String, label: Schema.String, reason: Schema.String, hint: Schema.String })),
  promisedBytes: Bytes,
  freedBytes: Bytes.annotate({ description: 'The measured change in free space at settle; the only number that is true.' }),
})
export type DiskReclaimResult = typeof DiskReclaimResult.Type

export class DiskFailure extends Schema.TaggedError<DiskFailure>()('DiskFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export class DiskReclaimRefused extends Schema.TaggedError<DiskReclaimRefused>()('DiskReclaimRefused', {
  reason: Schema.Literals(['no-confirm', 'stale-preview', 'expected-bytes', 'live', 'not-found', 'outside-root', 'failed']),
  message: Schema.String,
  hint: Schema.String,
}) {}

const DiskConfig = Schema.Struct({
  compileCacheBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Byte budget for inactive build caches after the Leftovers grace period.',
  }),
  commandCacheBytes: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Byte budget for cached CLI commands. Only vanished projects qualify.',
  }),
  cacheDays: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))).annotate({
    description: 'Expire eligible caches after this many days, subject to the Leftovers grace period.',
  }),
  roots: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: Schema.NonEmptyString.annotate({ description: 'Absolute path of the folder to measure.' }),
        label: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'What to call it; the folder name by default.' }),
        kind: Schema.optionalKey(Schema.Literals(['thread', 'store', 'artifacts', 'other'])),
      }),
    ),
  ).annotate({
    description: 'Extra folders to measure (one `path`, optional `label` and `kind` each), beside each thread’s workspace and the caches notrecode knows.',
  }),
  floorBytes: Schema.optionalKey(Bytes).annotate({ description: 'Free space below which `disk.lowSpace` is raised. Default 15 GiB.' }),
  percentFloor: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 50 }))).annotate({
    description: 'Free space percentage below which the warning is raised. Default 5.',
  }),
  warn: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Publish a notification when free space crosses the floor. Default on.' }),
  scan: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Walk the roots in the background while somebody reads. Default on.' }),
  staleAfterMs: Schema.optionalKey(Bytes).annotate({ description: 'Show the snapshot as out of date after this long. Default 10 minutes.' }),
  liveWriteMs: Schema.optionalKey(Bytes).annotate({ description: 'A root written this recently counts as live. Default 10 minutes.' }),
  maxFiles: Schema.optionalKey(Bytes).annotate({
    description: 'Stop measuring one root after this many files and mark that root incomplete; every other root keeps its own budget. Default 2 000 000.',
  }),
  includeCaches: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Measure the shared caches notrecode knows (the pnpm store, the compile cache). Default on.',
  }),
})
export type DiskConfig = typeof DiskConfig.Type

export const diskUsage = defineOperation({
  id: 'disk.usage',
  kind: 'query',
  description:
    'What the disk holds for this installation: the volume’s free space and floor, each thread’s workspace with its size, unique bytes, shared bytes, role breakdown and whether it is in use, the shared caches notrecode knows, anything nobody claims, the last reclaims and how old the numbers are. Read-only.',
  input: Schema.Struct({}),
  output: DiskUsage,
  error: DiskFailure,
})

export const diskScan = defineOperation({
  id: 'disk.scan',
  kind: 'mutation',
  description:
    'Starts a walk of the configured roots and returns at once; the numbers arrive when it finishes and `disk.usage` serves the previous snapshot until then. Runs only when the person asked for fresh numbers.',
  input: Schema.Struct({}),
  output: Schema.Struct({ state: Schema.Literals(['idle', 'queued', 'running', 'done', 'partial', 'failed']), startedAt: Millis }),
  error: DiskFailure,
})

/** One path's bytes from the last snapshot: `null` when Storage did not measure it, never 0 for "not measured". */
export const DiskSize = Schema.Struct({
  path: Schema.String,
  sizeBytes: Schema.NullOr(Bytes),
  uniqueBytes: Schema.NullOr(Bytes),
  measuredAt: Schema.NullOr(Millis).annotate({ description: 'When the walk that measured it finished; null when nothing has been walked yet.' }),
  estimated: Schema.Boolean,
})
export type DiskSize = typeof DiskSize.Type

/**
 * The seam another panel reads a folder's bytes from, batched by path so a list of twenty leftovers is one call. It
 * answers only from the last walk (with its age and whether clones make it an estimate); a path Storage does not measure
 * answers `null`, so the caller can draw "?" instead of a wrong 0 (golden rule 19).
 */
export const diskSizes = defineOperation({
  id: 'disk.sizes',
  kind: 'query',
  seam: true,
  description:
    'Internal seam: the bytes of the named real paths from the last walk, with its age and whether they are estimated. A path that was not measured answers null, never 0.',
  input: Schema.Struct({ paths: Schema.Array(Schema.NonEmptyString) }),
  output: Schema.Struct({ sizes: Schema.Array(DiskSize) }),
  error: DiskFailure,
})

/**
 * The seam that answers whether a folder is safe to remove, judged once for every panel: a running process's cwd inside
 * it or a write inside the window means in use; no snapshot means unknown; anything else is idle. Fail closed.
 */
export const diskLiveness = defineOperation({
  id: 'disk.liveness',
  kind: 'query',
  seam: true,
  description:
    'Internal seam: whether a folder is in use by a running process or a recent write, idle, or unknown. Fail closed: anything it cannot judge answers unknown.',
  input: Schema.Struct({ path: Schema.NonEmptyString }),
  output: Schema.Struct({
    state: Schema.Literals(['in-use', 'idle', 'unknown']),
    by: Schema.NullOr(Schema.String),
    pid: Schema.NullOr(Schema.Int),
  }),
  error: DiskFailure,
})

export const diskPreview = defineOperation({
  id: 'disk.preview',
  kind: 'query',
  description:
    'The receipt for a shared-store prune: the store, the bytes its own prune would free, what a later install re-downloads, and the free bytes the person is shown. Read-only.',
  input: Schema.Struct({
    kind: ReclaimKind,
    ids: Schema.Array(Schema.NonEmptyString).annotate({ description: 'The shared store ids to prune, as `disk.usage` lists them.' }),
  }),
  output: DiskReceipt,
  error: DiskFailure,
})

export const diskReclaim = defineOperation({
  id: 'disk.reclaim',
  kind: 'mutation',
  personOnly: {
    optIn: 'confirm',
    step: 'prune it: `notre disk reclaim --id <store> --yes`, or press Reclaim in the Storage panel',
    undo: 'the packages a project needs are fetched again by its next install',
  },
  description:
    'Prunes the shared package store that a fresh `disk.preview` listed, through pnpm’s own prune: never more than the receipt named, never a workspace (Leftovers owns removing those). Needs `confirm: true` and the preview’s `expectedFreeBytes`; refusal returns a new preview and changes nothing. Only a person may run it, or the owner’s own agent in full access (the owner is told). Runs only when the person asked.',
  input: Schema.Struct({
    kind: ReclaimKind,
    ids: Schema.Array(Schema.NonEmptyString).annotate({
      description: 'The shared store ids to prune, exactly as a fresh `disk.preview` listed them.',
    }),
    expectedFreeBytes: Bytes.annotate({ description: 'The `expectedFreeBytes` of the preview the person saw.' }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: this deletes files.' }),
  }),
  output: DiskReclaimResult,
  error: DiskReclaimRefused,
})

export const diskHeadroom = defineOperation({
  id: 'disk.headroom',
  kind: 'query',
  description:
    'Whether this installation can fit a heavy install or build now: the free bytes against the floor, the bytes the thread copies holding no work would free, and the one reclaim that would make room. The pre-flight a build can ask before it fills the disk. Read-only.',
  input: Schema.Struct({ needBytes: Bytes.annotate({ description: 'How much space the next step needs.' }) }),
  output: Schema.Struct({
    fits: Schema.Boolean,
    availableBytes: Bytes,
    floorBytes: Bytes,
    reclaimableBytes: Bytes.annotate({ description: 'What removing the thread copies Leftovers calls quiet would free.' }),
    suggestion: Schema.NullOr(Schema.String).annotate({ description: 'The one reclaim that would make room, when one would.' }),
  }),
  error: DiskFailure,
})

export const diskRoots = defineOperation({
  id: 'disk.roots',
  kind: 'query',
  seam: true,
  description:
    'Internal seam: the roots this installation measures, contributed by the plugins that own them (thread workspaces, artifacts, caches) plus the configured ones. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Struct({ roots: Schema.Array(DiskRoot) }),
})

export const diskRootAssign = defineOperation({
  id: 'disk.rootAssign',
  kind: 'mutation',
  asksAs: 'adds a folder to the disk figures',
  description:
    'Adds one folder to what `disk.usage` measures, with its label and kind, so the next walk attributes it. A settings change, not a deletion. Runs only when the person asked.',
  input: Schema.Struct({
    path: Schema.NonEmptyString.annotate({ description: 'Absolute path of the folder to measure on the next walk.' }),
    label: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'What to call the folder; the folder name by default.' }),
    kind: Schema.optionalKey(Schema.Literals(['thread', 'store', 'artifacts', 'other'])).annotate({
      description: 'How to group it in `notre disk`: `thread` is a workspace, `store` a shared cache, `artifacts` build output.',
    }),
  }),
  output: Schema.Struct({ root: DiskRoot }),
  error: DiskFailure,
})
