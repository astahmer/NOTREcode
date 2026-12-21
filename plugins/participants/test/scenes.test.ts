import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { participantsAvatar, participantsGet, participantsList } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** Settings › You's scenes (`plugins/participants/ui/scenes.ts`) answer its reads through their Schemas. */
const kernelFor = (id: string) => {
  const found = scenes.scenes.find(each => each.id === id)
  assert.isDefined(found, `scene ${id} is declared`)
  return Effect.runSync(SceneKernel.make({ scene: id, fixtures: found.fixtures }))
}

describe('the Profile scenes', () => {
  it('declares the entry states plus a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/participants/ui/scenes.ts', scenes }]), [
      'participants-empty',
      'participants-error',
      'participants-loading',
      'participants-phone',
      'participants-populated',
    ])
  })

  it.effect('the populated scene decodes: your own profile with a picture, and five others, one nicknamed', () =>
    Effect.gen(function* () {
      const kernel = kernelFor('participants-populated')
      const me = yield* kernel.client.invoke(participantsGet, {})
      assert.strictEqual(me.source, 'custom')
      const picture = yield* kernel.client.invoke(participantsAvatar, { hash: me.avatar?.hash ?? '' })
      assert.strictEqual(picture.mediaType, 'image/png')
      const listed = yield* kernel.client.invoke(participantsList, {})
      assert.strictEqual(listed.profiles.filter(profile => profile.nickname !== null).length, 1)
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
