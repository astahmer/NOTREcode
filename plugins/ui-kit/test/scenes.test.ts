// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect, Schema } from 'effect'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import { KitCatalog } from '../src/contracts.ts'
import { KitMessage, KitNoDeps, kitUrl, LoadCatalog, LoadExamples } from '../src/ui/kit.ts'
import scenes from '../ui/scenes.ts'

/** The fixture `kit.catalog` answers in one scene, decoded as the panel receives it. */
const answer = (id: string) => {
  const reply = scenes.scenes.find(scene => scene.id === id)?.fixtures.find(fixture => fixture.operation === 'kit.catalog')?.reply
  if (reply === undefined || !reply.ok) throw new Error(`${id} answers no catalog`)
  return Schema.decodeUnknownSync(KitCatalog)(reply.output)
}

describe('the UI kit scenes', () => {
  it('declares the entry states, the opened items and a phone viewport', () => {
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/ui-kit/ui/scenes.ts', scenes }]), [
      'ui-kit-empty',
      'ui-kit-error',
      'ui-kit-loading',
      'ui-kit-phone',
      'ui-kit-populated',
      'ui-kit-populated-button',
      'ui-kit-populated-colors',
    ])
  })

  it.effect('the populated fixture is the real kit: the panel lists it and opens Button with its examples', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(KitNoDeps, {})
      s.resolve(kitUrl.reading, kitUrl.defaults)
        .resolve(LoadCatalog, KitMessage.Loaded({ catalog: answer('ui-kit-populated-button') }))
        .resolve(LoadExamples, KitMessage.ExamplesLoaded({ failures: [] }))
        .click(Locator.attr('data-kit-item', 'c:button'))
        .resolve(kitUrl.writing, undefined)
        .expect(Locator.attr('data-kit-example', 'button/disabled'))
        .toExist()
    }),
  )

  it.effect('the empty fixture draws the empty kit', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(KitNoDeps, {})
      s.resolve(kitUrl.reading, kitUrl.defaults)
        .resolve(LoadCatalog, KitMessage.Loaded({ catalog: answer('ui-kit-empty') }))
        .resolve(LoadExamples, KitMessage.ExamplesLoaded({ failures: [] }))
        .expect(Locator.attr('data-kit-empty'))
        .toExist()
    }),
  )
})
