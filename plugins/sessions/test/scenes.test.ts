import { assert, describe, it } from '@effect/vitest'
import { Effect, Stream } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { SceneKernel } from '@notrecode/ui-scenes/kernel'
import { sessionsDshWatch } from '../src/contracts.ts'
import scenes from '../ui/scenes.ts'

/** The DSH group's scenes (`plugins/sessions/ui/scenes.ts`) answer its watch through its Schema. */
describe('the DSH group scenes', () => {
  it('declares the empty, loading, error, populated and phone states', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/sessions/ui/scenes.ts', scenes }]), [
      'sessions-dsh-empty',
      'sessions-dsh-error',
      'sessions-dsh-loading',
      'sessions-dsh-phone',
      'sessions-dsh-populated',
    ])
  })

  it.effect('the populated scene decodes as sessions.dshWatch: newest first, the first one working', () =>
    Effect.gen(function* () {
      const found = scenes.scenes.find(each => each.id === 'sessions-dsh-populated')
      assert.isDefined(found)
      const kernel = Effect.runSync(SceneKernel.make({ scene: 'sessions-dsh-populated', fixtures: found?.fixtures ?? [] }))
      const [answer] = yield* Stream.runCollect(Stream.take(kernel.client.stream(sessionsDshWatch, {}), 1))
      assert.deepStrictEqual(
        answer?.sessions.map(row => [row.thread, row.working]),
        [
          ['dsh:session-1', true],
          ['dsh:session-2', false],
          ['dsh:session-3', false],
        ],
      )
      assert.deepStrictEqual(kernel.refusedCalls(), [])
    }),
  )
})
