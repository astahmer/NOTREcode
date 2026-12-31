// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator, Story } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import type { Checkpoint, CheckpointDiffResult } from '../src/contracts.ts'
import { Effect } from 'effect'
import { CheckpointsMessage, CheckpointsNoDeps, LoadCheckpoints, LoadDiff } from '../src/ui/checkpoints.ts'

/**
 * Two Diff buttons, one answer that comes back late: the panel shows the checkpoint a person clicked last, and a diff read
 * for another row never draws itself under the selected one. Request state belongs to the island instance, so two panels
 * keep their own selection.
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
  files: [{ path: `${checkpointId}.txt`, change: 'modified', additions: 1, deletions: 0 }],
  patch: '',
  patchTruncated: false,
  truncated: false,
  conversation: { newMessages: 1, latestSeq: 5, truncated: false },
  ...over,
})

const button = (name: string) => HtmlLocator.role('button', { name })

const inCheckpoint = (id: string, locator: Locator.Locator) => Locator.inside(Locator.attr('data-checkpoint', id), locator)

const loaded = (checkpoints: ReadonlyArray<Checkpoint>) => CheckpointsMessage.Loaded({ threadId: 't1', checkpoints: [...checkpoints] })

describe('Checkpoints diff race', () => {
  it.effect('story: an answer that lands after another Diff click settles nothing', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1'), checkpoint('cp2')]))
        .send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp1' }))
        .send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp2' }))
      assert.strictEqual(s.model.diffOf, 'cp2')
      assert.strictEqual(s.model.diffLoading, true)
      // cp1's read was cut by the second click; its message can still be delivered late.
      s.send(CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1', { patch: '+stale' }) }))
      assert.strictEqual(s.model.diffOf, 'cp2')
      assert.strictEqual(s.model.diff, null)
      assert.strictEqual(s.model.diffLoading, true)
      // The row clicked last settles on its own answer, and only that one.
      s.resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp2', diff: diff('cp2') }))
      assert.strictEqual(s.model.diff?.checkpointId, 'cp2')
      assert.strictEqual(s.model.diffLoading, false)
    }),
  )

  it.effect('story: a stale diff failure leaves the selected row reading', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1'), checkpoint('cp2')]))
        .send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp1' }))
        .send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp2' }))
        .send(CheckpointsMessage.DiffFailed({ checkpointId: 'cp1', message: 'CheckpointDiffFailure: unreadable tree' }))
      assert.strictEqual(s.model.error, '')
      assert.strictEqual(s.model.diffOf, 'cp2')
      assert.strictEqual(s.model.diffLoading, true)
      s.resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp2', diff: diff('cp2') }))
      assert.strictEqual(s.model.error, '')
      assert.strictEqual(s.model.diff?.checkpointId, 'cp2')
    }),
  )

  it.effect('story: the selected row keeps its own failure as the alert', () =>
    Effect.gen(function* () {
      const s = yield* Story.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1')]))
        .send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp1' }))
        .resolve(LoadDiff, CheckpointsMessage.DiffFailed({ checkpointId: 'cp1', message: 'CheckpointDiffFailure: unreadable tree' }))
      assert.strictEqual(s.model.error, 'CheckpointDiffFailure: unreadable tree')
      assert.strictEqual(s.model.diffLoading, false)
      assert.strictEqual(s.model.diff, null)
    }),
  )

  it.effect('scene: the row reading its diff says so, and a late patch from another row never draws under it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(CheckpointsNoDeps, {})
      s.resolve(LoadCheckpoints, loaded([checkpoint('cp1'), checkpoint('cp2')]))
        .click(inCheckpoint('cp2', button('Changes')))
        .expectExact(LoadDiff.make({ checkpointId: 'cp2' }))
        .expect(inCheckpoint('cp2', Locator.attr('data-checkpoint-diff-loading', 'cp2')))
        .toExist()
        .expect(Locator.text('Reading the changes…'))
        .toExist()
        .resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1', { patch: '+stale' }) }))
        .expect(Locator.attr('data-checkpoint-diff', 'cp1'))
        .toBeAbsent()
        .expect(Locator.text('+stale'))
        .toBeAbsent()
        .expect(Locator.attr('data-checkpoint-diff-loading'))
        .toHaveCount(1)
        .expect(inCheckpoint('cp2', Locator.attr('data-checkpoint-diff-loading', 'cp2')))
        .toExist()
    }),
  )

  it.effect('story: two islands keep their own selected checkpoint', () =>
    Effect.gen(function* () {
      const a = yield* Story.make(CheckpointsNoDeps, {})
      const b = yield* Story.make(CheckpointsNoDeps, {})
      a.resolve(LoadCheckpoints, loaded([checkpoint('cp1')])).send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp1' }))
      b.resolve(LoadCheckpoints, loaded([checkpoint('cp2')])).send(CheckpointsMessage.ClickedDiff({ checkpointId: 'cp2' }))
      assert.strictEqual(a.model.diffOf, 'cp1')
      assert.strictEqual(b.model.diffOf, 'cp2')
      a.resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp1', diff: diff('cp1') }))
      b.resolve(LoadDiff, CheckpointsMessage.LoadedDiff({ checkpointId: 'cp2', diff: diff('cp2') }))
      assert.strictEqual(a.model.diff?.checkpointId, 'cp1')
      assert.strictEqual(b.model.diff?.checkpointId, 'cp2')
      assert.strictEqual(a.model.diffLoading, false)
      assert.strictEqual(b.model.diffLoading, false)
    }),
  )
})
