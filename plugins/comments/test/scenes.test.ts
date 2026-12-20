import { assert, describe, it } from '@effect/vitest'
import { KernelClient } from '@notrecode/web-plugin/client'
import { ProfilePictures } from '@notrecode/web-plugin/profile-pictures'
import { Effect, Stream } from 'effect'
import { SceneIndex } from '../../../tooling/ui-scenes/discovery.ts'
import { SceneKernel } from '../../../tooling/ui-scenes/kernel.ts'
import { commentsWatch } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Comment's scenes (`plugins/comments/ui/scenes.ts`) answer its watch through its Schema. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Comment scenes', () => {
  it('declares the entry states plus a phone viewport and the Comment bar’s two, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/comments/ui/scenes.ts', scenes }]), [
      'comments-bar',
      'comments-bar-phone',
      'comments-empty',
      'comments-error',
      'comments-loading',
      'comments-phone',
      'comments-populated',
    ])
  })

  it.effect('the populated scene decodes as comments.watch: an open discussion with a reply and an @mention, one resolved', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('comments-populated')
      const [answer] = yield* Stream.runCollect(Stream.take(kernel.client.stream(commentsWatch, { thread: 't1' }), 1))
      assert.isTrue(answer?.canComment)
      assert.deepStrictEqual(
        answer?.comments.map(comment => [comment.id, comment.parent, comment.resolvedAt === null]),
        [
          ['c1', null, true],
          ['c2', 'c1', true],
          ['c3', null, false],
        ],
      )
      assert.include(answer?.comments[0]?.text ?? '', '@Sam')
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )

  it.effect('the discussions’ authors wear their pictures on a desktop and on a phone', () =>
    Effect.gen(function* () {
      for (const id of ['comments-populated', 'comments-phone']) {
        const kernel = kernelFor(id)
        const [answer] = yield* Stream.runCollect(Stream.take(kernel.client.stream(commentsWatch, { thread: 't1' }), 1))
        const authors = [...new Map((answer?.comments ?? []).map(comment => [comment.author.id, comment.author])).values()]
        const pictures = yield* ProfilePictures.faces(
          KernelClient.of(kernel.client),
          authors.map(author => ({ id: author.id, installation: null })),
        )
        assert.lengthOf(Object.keys(pictures), authors.length, id)
        assert.isAbove(authors.length, 1, id)
        assert.deepStrictEqual(kernel.refusedCalls(), [])
      }
    }),
  )
})
