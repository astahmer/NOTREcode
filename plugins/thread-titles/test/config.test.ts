import { assert, describe, it } from '@effect/vitest'
import { SettingShape } from '@notrecode/web-plugin/settings-form/shape'
import { Schema } from 'effect'
import { ThreadTitlesConfig, titlesAutomatically } from '../src/config.ts'

describe('the Generated titles settings', () => {
  it('offers the three Automatic choices in plain words, defaulting to when a model is chosen, and shows the output default', () => {
    const document = Schema.decodeUnknownSync(Schema.Json)(JSON.parse(JSON.stringify(Schema.toJsonSchemaDocument(ThreadTitlesConfig).schema)))
    const shape = SettingShape.of(document)
    assert.strictEqual(shape.kind, 'object')
    if (shape.kind !== 'object') return
    const automatic = shape.fields.find(field => field.name === 'automatic')
    assert.isDefined(automatic)
    assert.strictEqual(automatic?.default, 'model')
    assert.strictEqual(automatic?.shape.kind, 'enum')
    if (automatic?.shape.kind === 'enum')
      assert.deepStrictEqual(automatic.shape, {
        kind: 'enum',
        options: ['model', 'always', 'asked'],
        titles: { model: 'When a title model is chosen', always: 'Always', asked: 'Only when asked' },
      })
    const model = shape.fields.find(field => field.name === 'model')
    assert.isDefined(model)
    assert.strictEqual(
      model?.description,
      'The model that writes thread titles, with its account and reasoning effort. Generate title needs one; Automatic below says when new threads use it.',
    )
    const maxOutputTokens = shape.fields.find(field => field.name === 'maxOutputTokens')
    assert.strictEqual(maxOutputTokens?.default, 200)
    assert.strictEqual(maxOutputTokens?.shape.kind, 'number')
    if (maxOutputTokens?.shape.kind === 'number') assert.strictEqual(maxOutputTokens.shape.maximum, 4_000)
  })

  it('titles automatically for when-model with a model, always, and never for only-when-asked', () => {
    const model = { model: 'scripted/titler', account: null, effort: null }
    assert.isFalse(titlesAutomatically({}))
    assert.isTrue(titlesAutomatically({ model }))
    assert.isFalse(titlesAutomatically({ automatic: 'model' }))
    assert.isTrue(titlesAutomatically({ automatic: 'model', model }))
    assert.isTrue(titlesAutomatically({ automatic: 'always' }))
    assert.isTrue(titlesAutomatically({ automatic: 'always', model }))
    assert.isFalse(titlesAutomatically({ automatic: 'asked' }))
    assert.isFalse(titlesAutomatically({ automatic: 'asked', model }))
  })
})
