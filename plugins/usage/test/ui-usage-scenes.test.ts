import { assert, describe, it } from '@effect/vitest'
import { SceneIndex } from '@notrecode/ui-scenes/discovery'
import scenes from '../ui/scenes.ts'

describe('Usage scenes', () => {
  it('declares the meter line states, its phone, the two long charts and the quota forecast, each named for the plugin that owns it', () => {
    assert.deepStrictEqual(
      scenes.scenes.map(each => `${each.id} ${each.state} ${each.viewport}`),
      [
        'usage-empty empty desktop',
        'usage-loading loading desktop',
        'usage-error error desktop',
        'usage-meter-populated populated desktop',
        'usage-meter-stats populated desktop',
        'usage-meter-tokens populated desktop',
        'usage-meter-phone phone phone',
        'usage-chart-month populated desktop',
        'usage-cache-card populated desktop',
        'usage-cache-card-phone phone phone',
        'usage-chart-year phone phone',
        'usage-forecast populated desktop',
        'usage-forecast-single populated desktop',
        'usage-forecast-phone phone phone',
      ],
    )
    assert.deepStrictEqual(SceneIndex.ids([{ file: 'plugins/usage/ui/scenes.ts', scenes }]), [
      'usage-cache-card',
      'usage-cache-card-phone',
      'usage-chart-month',
      'usage-chart-year',
      'usage-empty',
      'usage-error',
      'usage-forecast',
      'usage-forecast-phone',
      'usage-forecast-single',
      'usage-loading',
      'usage-meter-phone',
      'usage-meter-populated',
      'usage-meter-stats',
      'usage-meter-tokens',
    ])
  })
})
