// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Checkpoint, CheckpointDiffResult, RewindResult } from '../src/contracts.ts'
import { Effect } from 'effect'
import { IslandEvents } from '@notrecode/web-plugin'
import { AskConfirm, CheckpointsMessage, CheckpointsNoDeps, LoadCheckpoints, LoadDiff, Rewind } from '../src/ui/checkpoints.ts'

/**
 * The Checkpoints panel (`plans/work/ui-parity.md` W1): one thread's rewind points from `checkpoints.list`, what changed since
 * one (`checkpoints.diff`), and "Rewind to here" (`checkpoints.rewind`) behind a confirmation that says exactly what it
 * restores and forks.
 */

const checkpoint = (id: string, over: Partial<Checkpoint> = {}): Checkpoint => ({
  id,
  threadId: 't1',
  messageSeq: 4,
  kind: 'jj',
  project: '/p/notrecode',
  workspacePath: '/p/notrecode-threads/thread-t1',
  jjOperationId: 'op-1',
  jjChangeId: 'k1abcdefghij',
  jjCommitId: 'c1abcdefghij',
  repos: [],
  fileCount: 0,
  byteCount: 0,
  truncated: false,
  label: null,
  runId: null,
  createdAt: 1_700_000_000_000,
  ...over,
})

const diff = (checkpointId: string, over: Partial<CheckpointDiffResult> = {}): CheckpointDiffResult => ({
  checkpointId,
  threadId: 't1',
  messageSeq: 4,
  files: [
    { path: 'apps/web/src/web/main.ts', change: 'modified', additions: 3, deletions: 1 },
    { path: 'apps/web/src/web/new.ts', change: 'added', additions: 12, deletions: 0 },
  ],
  patch: '',
  patchTruncated: false,
  truncated: false,
  conversation: { newMessages: 2, latestSeq: 6, truncated: false },
  ...over,
})

const rewind = (over: Partial<RewindResult> = {}): RewindResult => ({
  checkpointId: 'cp1',
  files: { threadId: 't1', kind: 'jj', workspacePath: '/p/notrecode-threads/thread-t1', restored: 2, removed: 1, conflicted: false, repos: [] },
  conversation: { sourceThreadId: 't1', threadId: 't2', messageSeq: 4 },
  ...over,
})

const button = (name: string) => HtmlLocator.role('button', { name })

const inCheckpoint = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-checkpoint', id), locator)

const loaded = (checkpoints: ReadonlyArray<Checkpoint>) => CheckpointsMessage.Loaded({ threadId: 't1', checkpoints: [...checkpoints] })

describe('Checkpoints on Effect UI', () => {
  it.effect('scene: with no thread open it says where checkpoints come from', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, CheckpointsMessage.Loaded({ threadId: '', checkpoints: [] }))
        .expect(Locator.text('Open a thread to see its checkpoints'))
        .toExist()
    }),
  )

  it.effect('scene: a failed read shows why as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, CheckpointsMessage.Failed({ message: 'Disconnected: retry' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('Disconnected: retry')
        .expect(Locator.text('No checkpoint yet'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a checkpoint names its moment, its seq and what it covers', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1'), checkpoint('cp2', { kind: 'blobs', jjChangeId: null, fileCount: 3, byteCount: 128 })]))
        .expect(inCheckpoint('cp1', Locator.text('2023-11-14 22:13')))
        .toExist()
        .expect(inCheckpoint('cp1', Locator.text('JJ k1abcdefghij')))
        .toExist()
        .expect(inCheckpoint('cp1', Locator.text('seq 4')))
        .toExist()
        .expect(inCheckpoint('cp2', Locator.text('3 file(s), 128 B')))
        .toExist()
    }),
  )

  it.effect('scene: Diff lists the files it would restore and the messages after it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Changes')))
        .expectExact(LoadDiff.make({ checkpointId: 'cp1' }))
        .resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1') }))
        .expect(Locator.attr('data-checkpoint-diff', 'cp1'))
        .toExist()
        .expect(Locator.text('apps/web/src/web/new.ts'))
        .toExist()
        .expect(Locator.text('2 message(s) after seq 4 (latest 6).'))
        .toExist()
    }),
  )

  it.effect('scene: Diff shows the patch since the checkpoint, and its cut is its own note', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      const patch = ['diff --git a/panel.txt b/panel.txt', '--- a/panel.txt', '+++ b/panel.txt', '@@ -1 +1,2 @@', ' hello', '+world'].join('\n')
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Changes')))
        .resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1', { patch, patchTruncated: true }) }))
        .expect(Locator.attr('data-checkpoint-patch', ''))
        .toExist()
        .expect(Locator.text('@@ -1 +1,2 @@'))
        .toExist()
        .expect(Locator.text('+world'))
        .toExist()
        .expect(Locator.attr('data-checkpoint-patch-truncated', ''))
        .toHaveText('The patch stops at a file boundary: open the workspace for the rest.')
        .expect(Locator.text('apps/web/src/web/main.ts'))
        .toExist()
        .expect(Locator.text('No file changed since this checkpoint.'))
        .toBeAbsent()
    }),
  )

  it.effect('scene: a diff with no patch keeps its file list and claims nothing about the change', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Changes')))
        .resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1') }))
        .expect(Locator.text('apps/web/src/web/new.ts'))
        .toExist()
        .expect(Locator.attr('data-checkpoint-patch', ''))
        .toBeAbsent()
        .expect(Locator.attr('data-checkpoint-patch-truncated', ''))
        .toBeAbsent()
    }),
  )

  it.effect('scene: Rewind asks first, then restores, forks and opens the fork', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Rewind to here')))
        .expectExact(
          AskConfirm.make({
            title: 'Rewind to this checkpoint?',
            body: 'The files are restored and the thread continues in a fork; messages after this checkpoint stay in this thread.',
            confirmLabel: 'Rewind',
            danger: true,
          }),
        )
        .resolve(AskConfirm, CheckpointsMessage.Confirmed())
        .expectExact(Rewind.make({ checkpointId: 'cp1' }))
        .resolve(Rewind, CheckpointsMessage.Rewound({ result: rewind() }))
        .expect(Locator.text('Files restored in /p/notrecode-threads/thread-t1: 2 restored, 1 removed.'))
        .toExist()
        .expect(Locator.text('Thread forked at seq 4: continue in thread t2.'))
        .toExist()
        .emitted(IslandEvents.OpenPanel({ kind: 'thread', params: { threadId: 't2' } }))
        .expectExact(LoadCheckpoints)
        .resolve(LoadCheckpoints, loaded([]))
    }),
  )

  it.effect('scene: Cancel keeps the checkpoint and runs nothing', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Rewind to here')))
        .resolve(AskConfirm, CheckpointsMessage.Cancelled())
        .expectNone()
    }),
  )

  it.effect('scene: a failed rewind keeps the list and shows its hint as an alert', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .click(inCheckpoint('cp1', button('Rewind to here')))
        .resolve(AskConfirm, CheckpointsMessage.Confirmed())
        .resolve(Rewind, CheckpointsMessage.Failed({ message: 'CheckpointTreeTruncated: it never recorded every file — take a manual checkpoint instead' }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText('CheckpointTreeTruncated: it never recorded every file — take a manual checkpoint instead')
        .expect(inCheckpoint('cp1', button('Changes')))
        .toExist()
    }),
  )

  it.effect('story: the pending rewind is the Model, not the DOM, and a confirmed one runs busy', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
      s.send(CheckpointsMessage.ClickedRewind({ checkpointId: 'cp1' }))
      assert.strictEqual(s.model.pending, 'cp1')
      s.resolve(AskConfirm, CheckpointsMessage.Cancelled())
      assert.strictEqual(s.model.pending, null)
      s.send(CheckpointsMessage.ClickedRewind({ checkpointId: 'cp1' }))
      s.resolve(AskConfirm, CheckpointsMessage.Confirmed())
      assert.strictEqual(s.model.busy, true)
      assert.strictEqual(s.model.pending, null)
      // A rewind without a conversation half opens no panel: the event belongs to the fork, not the files. The story's
      // own end check proves it, failing on any event left unacknowledged.
      s.resolve(Rewind, CheckpointsMessage.Rewound({ result: rewind({ conversation: null }) })).resolve(LoadCheckpoints, loaded([]))
      assert.strictEqual(s.model.busy, false)
    }),
  )
})
