// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { reviewsGet, reviewsList } from '@notrecode/reviews/contracts'
import { ThreadDiff, reviewsThreadDiff } from '@notrecode/reviews/thread-diff'
import { fsReadImage } from '@notrecode/tools-core/contracts'
import { vcsResolveSource } from '@notrecode/workspace/vcs-source-contracts'
import { Effect, Exit, Option, Schema } from 'effect'
import scenes from '../ui/scenes.ts'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'

/**
 * The scene tooling against the real Review island's declaration: each fixture answers `reviews.threadDiff` and decodes
 * through that operation's own output Schema, a call the scene does not answer is refused with the kernel's failure, and
 * the error and empty states say what the panel shows. A renamed operation or a drifted shape fails here, not in a
 * capture nobody reads.
 */

const scene = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return found
}

const kernelFor = (id: string) => Effect.runSync(SceneKernel.make({ scene: id, fixtures: scene(id).fixtures }))

const diffInput: typeof reviewsThreadDiff.input.Type = { threadId: 'thread-review-scene' }

const failureOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>): E =>
  Option.getOrThrow(Exit.findErrorOption(Effect.runSync(Effect.exit(effect))))

const answerOf = <A, E extends { readonly message: string }>(effect: Effect.Effect<A, E>): A => {
  const exit = Effect.runSync(Effect.exit(effect))
  if (Exit.isFailure(exit)) throw new Error(`the scene refused a call it declares: ${failureOf(effect).message}`)
  return exit.value
}

describe('Review scenes', () => {
  it('declares the entry states plus a phone viewport, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'reviews-thread-diff-empty empty desktop',
        'reviews-thread-diff-loading loading desktop',
        'reviews-thread-diff-error error desktop',
        'reviews-thread-diff populated desktop',
        'reviews-thread-diff-phone phone phone',
        'reviews-changed-image populated desktop',
        'reviews-image-before-after populated desktop',
        'reviews-image-before-after-phone phone phone',
        'reviews-card populated desktop',
        'reviews-card-phone phone phone',
        'reviews-card-decided populated desktop',
      ],
    )
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/reviews/ui/scenes.ts', scenes }]), [
      'reviews-card',
      'reviews-card-decided',
      'reviews-card-phone',
      'reviews-changed-image',
      'reviews-image-before-after',
      'reviews-image-before-after-phone',
      'reviews-thread-diff',
      'reviews-thread-diff-empty',
      'reviews-thread-diff-error',
      'reviews-thread-diff-loading',
      'reviews-thread-diff-phone',
    ])
  })

  it('the populated scene decodes as reviews.threadDiff’s own output: the files and the totals', () => {
    const diff = answerOf(kernelFor('reviews-thread-diff').client.invoke(reviewsThreadDiff, diffInput))
    assert.deepStrictEqual(
      diff.files.map(file => `${file.path} ${file.status} +${file.additions} -${file.deletions}${file.binary ? ' binary' : ''}`),
      [
        'plugins/agent-loop/src/loop.ts modified +4 -3',
        'plugins/agent-loop/src/retry.ts added +8 -0',
        'plugins/agent-loop/test/loop.test.ts modified +6 -0',
        'plugins/reviews/src/legacy-tree.ts deleted +0 -3',
        'package.json modified +1 -1',
        'src/app.ts modified +3 -1',
        'src/lib/read.ts renamed +0 -0',
        'assets/logo.png added +0 -0 binary',
      ],
    )
    assert.deepStrictEqual(diff.stats, { files: 8, additions: 22, deletions: 8, binary: 1 })
    // The island reads the answer straight into its Loaded message: the same shape, by construction.
    assert.strictEqual(Schema.decodeUnknownSync(ThreadDiff)(diff).files.length, 8)
  })

  it('the image scene opens on the added image and answers fs.readImage with a PNG the panel draws', () => {
    const kernel = kernelFor('reviews-changed-image')
    const diff = answerOf(kernel.client.invoke(reviewsThreadDiff, diffInput))
    assert.strictEqual(diff.files[0]?.path, 'assets/logo.png')
    const image = answerOf(kernel.client.invoke(fsReadImage, { path: 'assets/logo.png', thread: 'thread-review-scene' }))
    assert.strictEqual(image.mediaType, 'image/png')
    assert.strictEqual(atob(image.base64).slice(1, 4), 'PNG')
  })

  it('the before and after scene answers each side its own picture: the base by its commit, the workspace without one', () => {
    const { client } = kernelFor('reviews-image-before-after')
    const { base } = answerOf(client.invoke(vcsResolveSource, { source: { _tag: 'ChangeSet', thread: 'thread-review-scene' } }))
    assert.isNotNull(base)
    const read = { path: 'assets/logo.png', thread: 'thread-review-scene' }
    const before = answerOf(client.invoke(fsReadImage, { ...read, revision: base.commitId }))
    const after = answerOf(client.invoke(fsReadImage, read))
    assert.isBelow(before.bytes, after.bytes)
    assert.strictEqual(atob(before.base64).length, before.bytes)
  })

  it('the card scenes answer reviews.list and reviews.get with a pending review and a decided one', () => {
    const pending = kernelFor('reviews-card')
    const [newest] = answerOf(pending.client.invoke(reviewsList, { threadId: 'thread-review-scene', limit: 1 }))
    assert.isDefined(newest)
    const review = answerOf(pending.client.invoke(reviewsGet, { reviewId: newest.id }))
    assert.strictEqual(review.status, 'pending')
    assert.deepStrictEqual(
      review.comments.map(comment => `${comment.file}:${comment.line} ${comment.delivered ? 'sent' : 'waiting'}`),
      ['src/app.ts:4 waiting'],
    )
    const decided = answerOf(kernelFor('reviews-card-decided').client.invoke(reviewsGet, { reviewId: 'review-scene' }))
    assert.strictEqual(`${decided.status} by ${decided.decidedBy ?? ''}`, 'accepted by ana')
  })

  it('the empty scene says which command creates the workspace instead of drawing an empty diff', () => {
    const diff = answerOf(kernelFor('reviews-thread-diff-empty').client.invoke(reviewsThreadDiff, diffInput))
    assert.strictEqual(diff.source, 'none')
    assert.deepStrictEqual(diff.files, [])
    assert.include(diff.note ?? '', 'notre workspaces create')
  })

  it('the error scene fails reviews.threadDiff with the message the panel shows, as the kernel’s own failure', () => {
    const kernel = kernelFor('reviews-thread-diff-error')
    assert.include(failureOf(kernel.client.invoke(reviewsThreadDiff, diffInput)).message, 'changes failed')
    assert.deepStrictEqual(kernel.refusedCalls(), [])
  })

  it('the loading scene answers nothing, and a call it does not declare is refused outside it', () => {
    const loading = kernelFor('reviews-thread-diff-loading')
    assert.include(
      failureOf(loading.client.invoke(reviewsThreadDiff, diffInput)).message,
      'reviews.threadDiff has no answer in scene reviews-thread-diff-loading',
    )
    assert.deepStrictEqual(
      loading.refusedCalls().map(refusal => refusal.operation),
      ['reviews.threadDiff'],
    )
  })
})
