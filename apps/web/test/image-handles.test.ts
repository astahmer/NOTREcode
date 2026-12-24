import { assert, describe, it } from '@effect/vitest'
import { ImageHandles, loadImage } from '@notrecode/threads/web/attachment-io'
import { attachmentReads } from '@notrecode/web-plugin/attachment-reads'
import { viewer } from '@notrecode/web-plugin/viewer'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { Effect } from 'effect'

/** A read handle's address says when it expires (`?token=<expiresAt>.<signature>`): past it, a fresh read replaces it. */
describe('a picture address past its read handle', () => {
  const address = (expiresAt: number) => `http://127.0.0.1:7340/artifacts/sha256%3Aab?token=${String(expiresAt)}.95b8545e`

  it('is expired once its token time passed, and not before', () => {
    assert.isTrue(ImageHandles.expired({ src: address(1000), now: 1000 }))
    assert.isFalse(ImageHandles.expired({ src: address(2000), now: 1000 }))
  })

  it('never calls a data URL or an address without a token expired, so a broken one is not read in a loop', () => {
    assert.isFalse(ImageHandles.expired({ src: 'data:image/png;base64,AA==', now: 9e15 }))
    assert.isFalse(ImageHandles.expired({ src: 'https://example.com/a.png', now: 9e15 }))
  })
})

describe('where a stored picture is drawn from', () => {
  it.effect('its address is asked once: the preview and the whole picture share it, and only a broken one is asked again', () =>
    Effect.gen(function* () {
      const { client } = yield* SceneKernel.make({ scene: 'image-address', fixtures: [] })
      const base = viewer.artifactBase
      const reads = attachmentReads.of()
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          viewer.artifactBase = base
          attachmentReads.provide(reads)
        }),
      )
      let asked = 0
      viewer.artifactBase = 'http://127.0.0.1:1'
      attachmentReads.provide({
        ...reads,
        get: (_client, { id }) =>
          Effect.sync(() => {
            asked += 1
            return {
              artifact: { size: 1, mediaType: 'image/png', name: null },
              handle: { path: `/artifacts/${id}?token=${asked}.a` },
              base64: null,
              thumbnail: null,
            }
          }),
      })
      const load = (size: 'thumbnail' | 'full', fresh = false) => loadImage(client, { uri: 'artifact:ab', threadId: 't1', size, fresh })
      assert.strictEqual(yield* load('thumbnail'), 'http://127.0.0.1:1/artifacts/ab?token=1.a&size=preview')
      assert.strictEqual(yield* load('full'), 'http://127.0.0.1:1/artifacts/ab?token=1.a')
      assert.strictEqual(asked, 1)
      assert.strictEqual(yield* load('full', true), 'http://127.0.0.1:1/artifacts/ab?token=2.a')
      assert.strictEqual(yield* load('thumbnail'), 'http://127.0.0.1:1/artifacts/ab?token=2.a&size=preview')
      assert.strictEqual(asked, 2)
    }),
  )
})
