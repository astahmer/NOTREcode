// @vitest-environment happy-dom
import { HtmlLocator, HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Checkpoint, CheckpointDiffResult, checkpointsDiff, checkpointsList } from '../src/contracts.ts'
import { failureOf, mountIsland, sceneKernelFor, SceneKernel } from '@notrecode/web-testing/scene'
import { Effect, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { AskConfirm, CheckpointsMessage, CheckpointsNoDeps, LoadCheckpoints, LoadDiff, Rewind } from '../src/ui/checkpoints.ts'

/**
 * The Checkpoints panel from its scenes (`plugins/checkpoints/ui/scenes.ts`, plans/sandbox.md chunk A): the thread's rewind
 * points and what changed since one, decoded through `checkpoints.list` and `checkpoints.diff`'s own Schemas by the
 * scene's fake kernel, and mounted — the real panel, given the scene's answer, as `apps/web/sandbox/mount.ts` draws it for
 * the browser showcase and the screenshot runner.
 *
 * The panel reads its thread from the island's `threadId` param, which the viewer answers with the scene's one thread, so
 * this test provides that thread too. The three kinds a checkpoint covers — JJ metadata, member repositories and stored
 * files — are each a row the panel draws, and one Diff is a button that draws the patch; a scene answers the reads it
 * declares and nothing more.
 */

const kernelFor = (id: string) => sceneKernelFor({ scenes, id })

/** The thread every scene draws: the one `apps/web/sandbox/islands.ts` hands the panel as its param. */
const threadId = 't1'

/** The panel as the viewer mounts it: the real island, its fake kernel and the thread its param names. */
const checkpointsOn = (kernel: SceneKernel) =>
  mountIsland({ component: CheckpointsNoDeps, layers: [LoadCheckpoints.layer, LoadDiff.layer, Rewind.layer], kernel, params: { threadId } })

/** The checkpoint one row's Diff reads: the oldest, the one the scene declares a diff for. */
const checkpointId = 'ck_0001'

const listInput: typeof checkpointsList.input.Type = { threadId }
const diffInput = { checkpointId }

/** The rows a scene shows, decoded through the operation's own Schema: a drifted fixture fails here, not in a capture. */
const rowsOf = (scene: string): ReadonlyArray<Checkpoint> =>
  Schema.decodeUnknownSync(Schema.Array(Checkpoint))(Effect.runSync(kernelFor(scene).client.invoke(checkpointsList, listInput)))

const diffOf = (scene: string): CheckpointDiffResult =>
  Schema.decodeUnknownSync(CheckpointDiffResult)(Effect.runSync(kernelFor(scene).client.invoke(checkpointsDiff, diffInput)))

/** `checkpoints.list`'s answer to the message the panel draws it from, as its own `LoadCheckpoints` layer does. */
const loaded = (scene: string) => CheckpointsMessage.Loaded({ threadId, checkpoints: [...rowsOf(scene)] })

/** `checkpoints.diff`'s answer to the message one row's Diff draws, as its own `LoadDiff` layer does. */
const loadedDiff = (scene: string) => CheckpointsMessage.LoadedDiff({ checkpointId, diff: diffOf(scene) })

describe('the Checkpoints panel from its scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'checkpoints-empty empty desktop',
        'checkpoints-loading loading desktop',
        'checkpoints-error error desktop',
        'checkpoints-populated populated desktop',
        'checkpoints-phone phone phone',
      ],
    )
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/checkpoints/ui/scenes.ts', scenes }]), [
      'checkpoints-empty',
      'checkpoints-error',
      'checkpoints-loading',
      'checkpoints-phone',
      'checkpoints-populated',
    ])
  })

  it('the populated scene is three rewind points, one per kind a checkpoint covers, newest first', () => {
    const rows = rowsOf('checkpoints-populated')
    assert.deepStrictEqual(
      rows.map(row => `${row.id} ${row.threadId} ${row.kind} seq ${row.messageSeq} ${row.label ?? 'unlabelled'}`),
      ['ck_0003 t1 jj seq 21 unlabelled', 'ck_0002 t1 repos seq 14 before the rename', 'ck_0001 t1 blobs seq 7 files only'],
    )
    assert.deepStrictEqual(
      rows.map(row => `${row.repos.length} repo(s) ${row.fileCount} file(s) ${row.byteCount} B${row.truncated ? ' truncated' : ''}`),
      ['0 repo(s) 0 file(s) 0 B', '2 repo(s) 0 file(s) 0 B', '0 repo(s) 4 file(s) 8192 B truncated'],
    )
  })

  it.effect('the populated scene mounts the panel: three rows, each covering its own kind, each offering a rewind', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(checkpointsOn(kernelFor('checkpoints-populated')), {})
      s.resolve(LoadCheckpoints, loaded('checkpoints-populated'))
        .expect(Locator.attr('data-checkpoint'))
        .toHaveCount(3)
        .expect(Locator.text('seq 21'))
        .toExist()
        .expect(Locator.text('before the rename'))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-checkpoint', 'ck_0002'), Locator.text('2 repositories')))
        .toExist()
        .expect(Locator.inside(Locator.attr('data-checkpoint', 'ck_0001'), Locator.text('4 file(s), 8192 B, truncated')))
        .toExist()
        // Every row offers the two actions: the diff it draws here, and the rewind it confirms first.
        .expect(Locator.attr('data-checkpoint-action', 'diff'))
        .toHaveCount(3)
        .expect(Locator.attr('data-checkpoint-action', 'rewind'))
        .toHaveCount(3)
        .expect(Locator.inside(Locator.attr('data-checkpoint', 'ck_0003'), Locator.attr('data-checkpoint-action', 'rewind')))
        .toHaveText('Rewind to here')
    }),
  )

  it.effect('the populated scene mounts one row’s Diff as the files, the bounded patch and the messages after it', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(checkpointsOn(kernelFor('checkpoints-populated')), {})
      s.resolve(LoadCheckpoints, loaded('checkpoints-populated'))
        .click(Locator.inside(Locator.attr('data-checkpoint', 'ck_0001'), Locator.attr('data-checkpoint-action', 'diff')))
        .expectExact(LoadDiff.make(diffInput))
        .resolve(LoadDiff, loadedDiff('checkpoints-populated'))
        .expect(Locator.attr('data-checkpoint-diff', 'ck_0001'))
        .toExist()
        .expect(Locator.text('src/lib/read.ts'))
        .toExist()
        .expect(Locator.attr('data-checkpoint-patch'))
        .toHaveText(/\+const read = \(path: string\) => path/u)
        .expect(Locator.text('2 message(s) after seq 7 (latest 23).'))
        .toExist()
    }),
  )

  it.effect('a row’s Rewind asks first: nothing is restored before the confirmation that names the checkpoint', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(checkpointsOn(kernelFor('checkpoints-populated')), {})
      s.resolve(LoadCheckpoints, loaded('checkpoints-populated'))
        .click(Locator.inside(Locator.attr('data-checkpoint', 'ck_0003'), Locator.attr('data-checkpoint-action', 'rewind')))
        .expectHas(
          AskConfirm.make({
            title: 'Rewind to this checkpoint?',
            body: 'The files are restored and the thread continues in a fork; messages after this checkpoint stay in this thread.',
            confirmLabel: 'Rewind',
            danger: true,
          }),
        )
        .resolve(AskConfirm, CheckpointsMessage.Cancelled())
    }),
  )

  it.effect('the empty scene mounts the panel as its one empty line: no rewind point on this thread yet', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(checkpointsOn(kernelFor('checkpoints-empty')), {})
      s.resolve(LoadCheckpoints, loaded('checkpoints-empty'))
        .expect(Locator.attr('data-checkpoints-empty'))
        .toHaveText('No checkpoint yet: one is recorded at the start of every agent turn.')
        .expect(Locator.attr('data-checkpoint'))
        .toHaveCount(0)
    }),
  )

  it.effect('the error scene mounts the failure as an alert, and no empty state claims there is none', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(checkpointsOn(kernelFor('checkpoints-error')), {})
      const failure = failureOf(kernelFor('checkpoints-error').client.invoke(checkpointsList, listInput))
      s.resolve(LoadCheckpoints, CheckpointsMessage.Failed({ message: SceneKernel.textOf(failure) }))
        .expect(HtmlLocator.role('alert'))
        .toHaveText(/CheckpointStorageFailure: database is locked/u)
        .expect(Locator.attr('data-checkpoints-empty'))
        .toBeAbsent()
        .expect(Locator.attr('data-checkpoint'))
        .toHaveCount(0)
    }),
  )

  it('the diff the panel draws is the files, the bounded patch and the messages after the checkpoint', () => {
    const diff = diffOf('checkpoints-populated')
    assert.deepStrictEqual(
      diff.files.map(file => `${file.path} ${file.change} +${file.additions} -${file.deletions}`),
      ['src/app.ts modified +3 -1', 'src/lib/read.ts added +8 -0'],
    )
    assert.include(diff.patch, '+const read = (path: string) => path')
    assert.isFalse(diff.patchTruncated)
    assert.deepStrictEqual(diff.conversation, { newMessages: 2, latestSeq: 23, truncated: false })
  })

  it('the empty scene answers no rewind point, which is the panel’s one empty line', () => {
    assert.deepStrictEqual(rowsOf('checkpoints-empty'), [])
  })

  it('the error scene fails checkpoints.list with the message the panel shows, as the kernel’s own failure', () => {
    const kernel = kernelFor('checkpoints-error')
    assert.include(failureOf(kernel.client.invoke(checkpointsList, listInput)).message, 'database is locked')
    assert.deepStrictEqual(kernel.refusedCalls(), [])
  })

  it('the loading scene answers nothing, and a rewind is refused outside the scene that declares it', () => {
    const loading = kernelFor('checkpoints-loading')
    assert.include(failureOf(loading.client.invoke(checkpointsList, listInput)).message, 'checkpoints.list has no answer in scene checkpoints-loading')
    assert.deepStrictEqual(
      loading.refusedCalls().map(refusal => refusal.operation),
      ['checkpoints.list'],
    )
    // The populated scene shows the diff button's answer and the list: a rewind is a write it never fakes.
    const populated = kernelFor('checkpoints-populated')
    assert.deepStrictEqual(rowsOf('checkpoints-populated').length, 3)
    assert.include(
      failureOf(populated.client.invokeById('checkpoints.rewind', { checkpointId: 'ck_0001', confirm: true })).message,
      'checkpoints.rewind has no answer in scene checkpoints-populated',
    )
  })
})
