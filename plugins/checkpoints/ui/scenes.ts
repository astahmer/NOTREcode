import { defineScenes } from '@notrecode/ui-scenes/contracts'
import type { Checkpoint, CheckpointDiffResult } from '../src/contracts.ts'

/**
 * The Checkpoints panel's scenes (`plugins/checkpoints/src/ui/checkpoints.ts`, plans/sandbox.md chunk A): no
 * rewind point on the thread, the read still in flight, a read that failed, and three checkpoints — one per kind a
 * checkpoint covers — with what changed since the oldest. A scene answers `checkpoints.list` and `checkpoints.diff` with
 * the outputs they send, so the browser showcase, the screenshot runner and the scene test all render the same rows
 * through the real panel.
 *
 * The panel reads its thread from the island's `threadId` param; the viewer answers with this declaration's one thread
 * (`t1`, `apps/web/sandbox/islands.ts`), and every row is that thread's. The populated scene opens the diff since the
 * oldest row with the row's own Diff. A rewind is a write the panel confirms first through the page's dialog, which the
 * viewer does not draw, so no scene presses it: the confirmation is proven by `checkpoints.effect.test.ts`.
 *
 * A moment in a capture never moves: the fixtures were written against one fixed clock. `checkpoints-loading` declares no
 * fixture on purpose — its read never settles, which is what the loading scene shows. `checkpoints-phone` draws the
 * populated scene at 390 px.
 */

const now = 1_766_000_000_000
const hour = 3_600_000

/** A row the panel draws: its moment, its seq, and what it covers, with everything it does not say left at its default. */
const checkpoint = (input: {
  readonly id: string
  readonly messageSeq: number
  readonly kind: Checkpoint['kind']
  readonly createdAt: number
  readonly label?: string
  readonly repos?: Checkpoint['repos']
  readonly fileCount?: number
  readonly byteCount?: number
  readonly truncated?: boolean
}): Checkpoint => ({
  id: input.id,
  threadId: 't1',
  messageSeq: input.messageSeq,
  runId: `run_${input.id}`,
  kind: input.kind,
  project: input.kind === 'blobs' ? null : 'notrecode',
  workspacePath: input.kind === 'blobs' ? null : '/home/someone/dev/notrecode',
  jjOperationId: input.kind === 'jj' ? 'op_9f2c1a' : null,
  jjChangeId: input.kind === 'jj' ? 'kqzvwxyz1234567890abcdef' : null,
  jjCommitId: input.kind === 'jj' ? '3c1d2e3f4a5b6c7d8e9f0a1b2c3d4e5f6a7b8c9d' : null,
  repos: input.repos ?? [],
  fileCount: input.fileCount ?? 0,
  byteCount: input.byteCount ?? 0,
  truncated: input.truncated ?? false,
  label: input.label ?? null,
  createdAt: input.createdAt,
})

const rows: ReadonlyArray<Checkpoint> = [
  checkpoint({ id: 'ck_0003', messageSeq: 21, kind: 'jj', createdAt: now - hour }),
  checkpoint({
    id: 'ck_0002',
    messageSeq: 14,
    kind: 'repos',
    createdAt: now - 2 * hour,
    label: 'before the rename',
    repos: [
      {
        name: 'web',
        project: 'notrecode',
        workspacePath: '/home/someone/dev/notrecode/apps/web',
        vcs: 'jj',
        operationId: 'op_1f4d2b',
        changeId: 'qwerty1234567890',
        commitId: '1a2b3c4d5e6f7a8b9c0d',
      },
      {
        name: 'kernel',
        project: 'notrecode',
        workspacePath: '/home/someone/dev/notrecode/packages/kernel',
        vcs: 'git',
        operationId: null,
        changeId: 'zxcvbn0987654321',
        commitId: '9f8e7d6c5b4a3f2e1d0c',
      },
    ],
  }),
  checkpoint({
    id: 'ck_0001',
    messageSeq: 7,
    kind: 'blobs',
    createdAt: now - 3 * hour,
    label: 'files only',
    fileCount: 4,
    byteCount: 8192,
    truncated: true,
  }),
]

/** What changed since the oldest checkpoint: two files, the bounded patch, and the messages posted after it. */
const diff: CheckpointDiffResult = {
  checkpointId: 'ck_0001',
  threadId: 't1',
  messageSeq: 7,
  files: [
    { path: 'src/app.ts', change: 'modified', additions: 3, deletions: 1 },
    { path: 'src/lib/read.ts', change: 'added', additions: 8, deletions: 0 },
  ],
  truncated: false,
  patch: [
    'diff --git a/src/app.ts b/src/app.ts',
    '--- a/src/app.ts',
    '+++ b/src/app.ts',
    '@@ -1,3 +1,5 @@',
    ' const app = () => {',
    "-  return 'old'",
    "+  return 'new'",
    '+const read = (path: string) => path',
    ' }',
  ].join('\n'),
  patchTruncated: false,
  conversation: { newMessages: 2, latestSeq: 23, truncated: false },
}

const listed = (each: ReadonlyArray<Checkpoint>) => ({ ok: true as const, output: each })

export default defineScenes({
  plugin: 'checkpoints',
  scenes: [
    {
      id: 'checkpoints-empty',
      label: 'No rewind point on this thread yet',
      state: 'empty',
      viewport: 'desktop',
      fixtures: [{ operation: 'checkpoints.list', reply: listed([]) }],
    },
    { id: 'checkpoints-loading', label: "Reading the thread's checkpoints", state: 'loading', viewport: 'desktop', fixtures: [] },
    {
      id: 'checkpoints-error',
      label: 'The read failed',
      state: 'error',
      viewport: 'desktop',
      fixtures: [{ operation: 'checkpoints.list', reply: { ok: false, error: 'CheckpointStorageFailure: database is locked — check the SQLite file' } }],
    },
    {
      id: 'checkpoints-populated',
      label: 'Three rewind points — JJ metadata, member repositories, stored files — and the changes since the oldest',
      state: 'populated',
      viewport: 'desktop',
      fixtures: [
        { operation: 'checkpoints.list', reply: listed(rows) },
        { operation: 'checkpoints.diff', reply: { ok: true, output: diff } },
      ],
    },
    {
      id: 'checkpoints-phone',
      label: "The thread's checkpoints on a phone",
      state: 'phone',
      viewport: 'phone',
      fixtures: [
        { operation: 'checkpoints.list', reply: listed(rows) },
        { operation: 'checkpoints.diff', reply: { ok: true, output: diff } },
      ],
    },
  ],
})
