# @notrecode/checkpoints

Per-turn checkpoints and rewind of the **thread and the files together** (plan 11 G4, plan 14 H6). A turn records
where the thread stood — its newest message seq and the state of the folder it works in — so "undo the last two
turns" restores code and transcript as one reversible transition.

## What it provides

| Entry                          | Exports                                                                                                              |
| ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| `@notrecode/checkpoints`       | `checkpointsPlugin(options?)`, `CheckpointsOptions`, and the operation contracts below                               |
| `@notrecode/checkpoints` (ops) | `checkpoints.create`, `checkpoints.list`, `checkpoints.diff`, `checkpoints.rewind` (contracts in `src/contracts.ts`) |

The plugin defines its operations and needs these services in its setup (all from `NodeServices.layer` except SQLite):
`SqlClient.SqlClient` (its own tables), `FileSystem.FileSystem`, `Path.Path`, `ChildProcessSpawner` (the `jj` adapter). It
builds its own SHA-256 digest service, so a content address is stable across processes without another provider.

Load it with:

- `@notrecode/runs` — the turn seam is an `around` contribution on `runs.start` matched on kind `agent.turn`;
- `@notrecode/threads` — messages, and `threads.fork` for the thread half of a rewind;
- `@notrecode/tools-core` — the fallback `workspace.root` when a thread has no JJ workspace;
- `@notrecode/workspace` (optional but recommended) — makes the file half cheap and exact.

| Operation            | Kind     | Notes                                                                                                                                                                                                                           |
| -------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `checkpoints.create` | mutation | Manual save point: the newest message seq plus JJ metadata (one commit id per repository when the workspace spans several), or a content-addressed file snapshot. Reads the tree, so it says "runs only when the person asked". |
| `checkpoints.list`   | query    | A thread's checkpoints, newest first (`limit` 1–500, default 50).                                                                                                                                                               |
| `checkpoints.diff`   | query    | What changed since a checkpoint, a message or a turn: added/modified/removed files with `+`/`-` line counts, the bounded unified patch, plus how many messages arrived after its seq (capped at 500, `truncated` says so).      |
| `checkpoints.rewind` | mutation | `files` restores the workspace (every repository of a multi-repo workspace in one call), `conversation` forks the thread at the checkpoint's seq, or both in one transition. Requires `confirm: true`.                          |

Every failure is typed with a `hint`: `CheckpointDiffInvalid`, `CheckpointSinceUnavailable`, `CheckpointNotFound`,
`CheckpointNothingToRewind`, `CheckpointTreeTruncated`, `CheckpointWorkspaceUnavailable`, `CheckpointRepoFailed`,
`CheckpointIoFailure`, `CheckpointStorageFailure`, `CheckpointForkUnavailable`, `CheckpointForkFailed`. A destructive call
without `confirm: true` is rejected by the kernel as `InvalidInput` (the field is `Schema.Literal(true)`).

## Changes since a turn or a message

`checkpoints.diff` reads from one baseline. `checkpointId` is a checkpoint from `checkpoints.list`; `since` resolves one
instead:

1. `since.turn` is an `agent.turn` run id. A turn's checkpoint stores that run id, so the changes start exactly at the
   content the turn found (the `runId` `agent.run`/`runs.start` was given). A turn whose capture failed falls back to the
   newest checkpoint taken before the run started (`runs.get` gives the thread and start time); one with no checkpoint at
   or before it is refused.
2. `since.message` is a message id **plus `threadId`**. It resolves to the newest checkpoint whose `messageSeq` is at or
   before the message: the turn that message started, for a request posted before its turn.

No checkpoint at or before the reference is refused (`CheckpointSinceUnavailable`, with the recovery: run a turn, or pass
a checkpoint id); an unknown reference is refused the same way. The result carries the baseline it resolved
(`checkpointId`, `messageSeq`), the files with `additions`/`deletions` (null when the patch has no section for that file:
a binary file, a file too large to compare line by line, an untracked file of a git member, or a patch cut before it), the unified
`--git` patch, and `patchTruncated`. The patch is bounded by `maxBytes` (default 60 000, cut at a file boundary); the
jj/git runner itself keeps at most 64 KiB of output. A blob checkpoint compares the blobs it recorded against the files
now: added, modified and removed files with no-final-newline markers, binary files flagged with null counts and no text
hunks, reading only the stored blobs of changed files, and leaving a file too large to compare line by line (over 20 000 lines or
a middle comparison over 1 000 000 cells) out with `patchTruncated`.

The CLI is generated from the contract: `notre checkpoints diff <thread> --since-message <message>`, or
`--since-turn <run>`, adds `--max-bytes` and `--json`. The recorded session is
[checkpoints-diff.txt](../../plugins/checkpoints/artifacts/checkpoints-diff.txt).

## Use

```ts
import { makeKernel } from '@notrecode/kernel/kernel'
import { runsPlugin } from '@notrecode/runs'
import { threadsPlugin } from '@notrecode/threads'
import { SqlitePlatform } from '@notrecode/storage/platform-sqlite'
import { toolsCorePlugin } from '@notrecode/tools-core'
import { workspacePlugin } from '@notrecode/workspace'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { checkpointsPlugin, checkpointsList, checkpointsRewind } from '@notrecode/checkpoints'
import { Effect, Layer } from 'effect'

const kernel = Effect.gen(function* () {
  const k = yield* makeKernel([runsPlugin(), threadsPlugin, workspacePlugin(), toolsCorePlugin(), checkpointsPlugin()])
  const [latest] = yield* k.invoke(checkpointsList, { threadId })
  return yield* k.invoke(checkpointsRewind, {
    checkpointId: latest.id,
    files: true,
    conversation: true,
    confirm: true,
  })
}).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, SqlitePlatform.node({ filename: 'notre.db' })), Effect.scoped))
```

`options`: `eachTurn` (default `true`; manual checkpoints still work with `runs` off or `eachTurn: false`),
`forkOperationId` (default `threads.fork`), `blobs.{maxFiles,maxFileBytes,maxTotalBytes,ignore}` (fallback snapshot
bounds), `jj.{command,environment,timeoutMs}`, `retention.maxPerThread` (default 100: the insert that goes past it drops
the thread's oldest checkpoints, their file lists and the blobs no other checkpoint uses, in the same transaction;
`test/retention.test.ts`).

## How a checkpoint is taken

1. **Seam.** An `around` contribution on `runs.start`, acting only when `kind === 'agent.turn'`, runs before the run body
   starts: the same call @notrecode/agent-loop's `follow` loop makes for every turn. A joined run (`agent.run` returning an
   already-active turn) starts nothing new and correctly records nothing.
2. **Message seq and turn id.** The thread's newest message seq, read with `messages.list { order: 'desc', limit: 1 }`. A
   thread rewind forks the thread at exactly that seq. When the caller named the run id (`runs.start { runId }`, as
   `agent.run` does), the checkpoint stores it too, so `checkpoints.diff { since: { turn } }` can start from that turn.
3. **Workspace.**
   - **Single JJ workspace** (`workspaces.get` returns one with no member repositories): record `jj op log -n1
     --no-graph -T id`, the working-copy change id and the working-copy **commit id**. JJ keeps every version, so the
     commit id is an exact, immutable content reference; nothing is copied.
   - **Several repositories, or a git worktree** (`Workspace.vcs` is `multi`, or the member is git): a `repos` checkpoint
     records one entry per member repository (`name`, `project`, `workspacePath`, `vcs`) with its JJ operation/change/commit
     ids or its git commit hash. Nothing is copied; one row holds the list as JSON.
   - **Otherwise**: content-addressed snapshot of the files under `workspace.root` (default ignores: `.jj`, `.git`,
     `node_modules`, symlinks skipped). Each file is SHA-256 hashed and its bytes stored once per hash in
     `checkpoint_blobs`; `checkpoint_files` keeps the path list. A limit (files, per-file bytes, total bytes) marks the
     checkpoint `truncated` rather than silently dropping entries.
4. **Dedupe.** A checkpoint already recorded at that thread seq is reused: a resumed turn records nothing new.
5. **Never breaks the turn.** A capture failure (missing folder, `jj` error, unreadable file) is logged as a warning
   and the turn continues. A safety net that fails the thing it protects is worse than none.

## How a rewind works

- **files, JJ checkpoint:** `jj restore --from <commit>` in the recorded workspace, then verify with
  `jj diff --from <commit> --to @` (empty means exact) and report whether the working copy is conflicted. `restored`
  counts modified/deleted files that came back, `removed` counts files that appeared after the checkpoint.
  Deliberately **not** `jj op restore`: that is repository-wide and would also revert other threads' workspaces.
- **files, repos checkpoint:** each member repository is restored in order — `jj restore --from <commit>` with the same
  verification as a single JJ checkpoint, or `git reset --hard <commit>` plus `git clean -fdq` for a git worktree — and the
  result reports `restored`, `removed` and `conflicted` per repository, summed at the top. A repository whose restore
  leaves differences fails with `CheckpointRepoFailed` naming them; the ones already restored stay restored, so a retry
  after fixing the repository is safe.
- **files, blob checkpoint:** writes the recorded blobs back and removes files that appeared after the checkpoint, so
  the tree equals the checkpoint. A `truncated` checkpoint is **refused** (`CheckpointTreeTruncated`): restoring it
  would delete files it never recorded.
- **thread:** resolves `threads.fork` by id at runtime and calls it with `{ threadId, atSeq: messageSeq }`, so the
  fork holds the messages up to the checkpoint and the source thread keeps all of its history. Without a plugin
  contributing it the operation fails with `CheckpointForkUnavailable` and a hint (the message says which id is missing).
- **both:** one `checkpoints.rewind` call with `files: true, conversation: true` performs the joint transition.
- **Confirm.** Nothing is touched unless `confirm: true`; `files` and `conversation` both default to `false`, and asking
  for neither is `CheckpointNothingToRewind`.

## Design decisions

1. **JJ metadata, not file copies.** The operation id names the repository state, the change id names the revision, and
   the commit id is the exact content `jj restore` needs. JJ's own store is the blob store, so a checkpoint costs three
   cheap commands instead of a tree walk.
2. **A fallback that refuses to be lossy.** Content-addressed blobs keep the plugin usable without JJ; the byte limits
   are explicit, a truncated capture is recorded as such, and a rewind of one is refused rather than deleting files it
   never saw.
3. **Thread rewind is a fork, never a delete.** Messages are append-only in `@notrecode/threads`; a rewind creates
   the new thread the person continues on and leaves the abandoned branch intact.
4. **Dedupe by (thread, seq).** The turn boundary and an explicit `checkpoints.create` share the same key, so a resume
   or a retried `runs.start` never doubles a row.
5. **A capture failure is a warning.** The `around` contributor catches its own failures; the run's control flow (and
   any `ApprovalRequired`/`RunSuspended` from the turn) is untouched.
6. **One checkpoint covers the project, not the first repository.** A workspace that spans repositories stores one commit
   id per member and restores all of them in one `checkpoints.rewind`, the same way `workspaces.integrate` lands all of
   them in one call. A single JJ workspace keeps the original three-column, zero-row checkpoint.
7. **Storage.** Own tables (`checkpoints`, `checkpoint_files`, `checkpoint_blobs`) through
   `@notrecode/storage`'s `migrate`, so the plugin runs wherever the SQLite entry point does; the checkpoint insert,
   its file list and its blobs land in one transaction.

## Tests

`pnpm exec vitest run plugins/checkpoints`

- `test/blobs.test.ts` — real temporary trees: content addressing (identical content hashed once), `.jj`/`.git`/
  `node_modules` ignored, restore puts content back / removes files added later / is a no-op when unchanged, per-file and
  total byte limits mark the capture truncated.
- `test/checkpoints.test.ts` — kernel with `runs`, `threads`, `tools-core`, a real `agent.turn` run kind and the plugin
  (blob fallback): a checkpoint per turn start at the newest message seq, manual `checkpoints.create`, `checkpoints.list`
  ordering and limit, `checkpoints.diff` files, patch and message counts, rewind requires
  confirm, nothing-to-rewind, unknown id, restore of the turn-start content, dedupe on a resumed turn,
  `CheckpointForkUnavailable`, and the truncated-checkpoint refusal.
- `test/blob-diff.test.ts` — `checkpoints.diff` of a blob checkpoint: added, modified and removed files with their
  unified patch and line counts, a file with no final newline, binary files with null counts and no text hunks, a
  `maxBytes` cut at a file boundary, and a very large file left out with `patchTruncated`.
- `test/checkpoints.system.test.ts` — a **real JJ repository and workspace** (`workspace` auto-provisioned): turn 1
  edits `work.txt`, turn 2 edits it again, `checkpoints.diff` reports it modified, rewind restores the turn-start content,
  the first checkpoint's rewind removes the file, and `conversation: true` creates a real fork through `threads.fork`
  with exactly the messages up to the checkpoint while the source thread keeps its history. **Diff since a turn or a
  message**: since turn 2 only turn 2's edit (`+1`/`-1`, the patch shows `-turn one`/`+turn two`), since turn 1 both
  (the file is added), a message resolves to the same checkpoints as the turn it started, a large file and
  `maxBytes: 1000` cut the patch with `patchTruncated`, and a message no checkpoint was taken at or before refuses with
  `CheckpointSinceUnavailable`. Next case: a broken `jj` command makes the capture fail as a warning without failing the
  turn (the run completes; no checkpoint is recorded). Last case: a **multi-repo workspace** (a folder of two JJ
  repositories and one git repository) records a `repos` checkpoint with one commit per repository, `checkpoints.diff`
  reports all of them with the repository name as the path prefix (a git member's untracked file has null counts and no
  patch section), and one `checkpoints.rewind { files }` restores all three (`restored`/`removed` per repository).
- `test/checkpoints-diff-cli.system.test.ts` — the generated `notre checkpoints diff` over two real scripted turns in a
  real JJ project (`NOTRECODE_SCREENSHOTS=1` records
  [checkpoints-diff.txt](../../plugins/checkpoints/artifacts/checkpoints-diff.txt)): `--since-message` and `--since-turn` show the
  second turn's `+1`/`-1` patch, and the first message reaches back to the first turn.

## Open

1. **`jj op restore` scoping.** The op log can undo the whole repository at once; there is no per-workspace variant, so a
   file rewind uses `jj restore --from <commit>`. Parent/`describe`/bookmark changes after the checkpoint are therefore
   not undone, only file content (which is what people mean by "undo the turn").
2. **Checkpoint lifetime.** The recorded commit id must still exist in the JJ repository. JJ's garbage collection after
   the op-log retention window could drop it; a much older checkpoint would then fail with `CheckpointRepoFailed`
   instead of restoring. Pinning checkpoints with a bookmark is possible but pollutes the repository, so it is not done.
3. **Fallback fidelity.** The blob snapshot keeps file content only: executable bits, symlinks, empty folders and
   files over the limits are not restored. That is why JJ workspaces are the recommended setup.
4. **No agent-loop end-to-end test here** because `@notrecode/models` (the scripted provider) is not one of this package's
   dependencies. The seam under test is the exact `runs.start { kind: 'agent.turn' }` call the native loop makes.
5. **No clean-up operation.** Checkpoints and blobs accumulate; there is no `checkpoints.remove`/retention policy yet
   (deleting blobs must respect sharing across checkpoints).
6. **Change caps.** `checkpoints.diff` reports at most 500 files and 500 messages per call; larger ranges are flagged
   `truncated` instead of paged.
7. **No UI/CLI surface.** The operations are the contract; a rewind button or `notre checkpoints` command is a separate
   slice (the web shell can call the same operations).
8. **Per-turn cost.** Each turn pays three `jj` commands plus two SQLite reads when JJ is available (a tree walk
   otherwise). `eachTurn: false` turns the automatic seam off and leaves manual checkpoints.
