// @vitest-environment happy-dom
import { HtmlScene } from '@effect/ui/html/testing'
import { Locator } from '@effect/ui/testing'
import { assert, describe, it } from '@effect/vitest'
import { Effect } from 'effect'
import { IdPicker, IdPickerMessage, LoadPickedIds, type PickableIds, pickerOptions } from '@notrecode/web-plugin/id-picker-component'

/**
 * The settings picker behind a Schema that names an id (`x-kind`), with the capabilities that id must have (`x-requires`):
 * a model that cannot read images is offered after the ones that can and marked `can't read images`, the models that can
 * are offered as themselves, and an unset `vision.model` reads the model the installation would really run
 * (`models.recommend`), never a blind one.
 *
 * Red-first: before `x-requires`, `pickerOptions` had no order, note or default label, and the picker drew neither
 * `data-id-picker-note` nor `data-id-picker-default`, so every case here failed.
 */

/** The ids two providers list: a blind DeepSeek model first, then one that reads images. */
const ids = (defaults: Readonly<Record<string, string>> = {}): PickableIds => ({
  items: [
    { id: 'deepseek/deepseek-chat', label: 'deepseek/deepseek-chat', vision: false },
    { id: 'openai/gpt-5-mini', label: 'openai/gpt-5-mini', vision: true },
  ],
  headingOf: id => id.slice(0, id.indexOf('/')),
  headed: true,
  emptyLabel: 'No model',
  defaults,
})

const vision = ['vision'] as const

describe('the rows a picker offers for an id that must read images (x-requires)', () => {
  it.effect('a model that cannot read images is marked, unpickable, and offered after the ones that can', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        pickerOptions({ ids: ids({ vision: 'openai/gpt-5-mini' }), value: '', requires: vision, clearable: true }).map(option => [
          option.value,
          option.label,
          option.disabled ?? false,
          option.note ?? '',
        ]),
        [
          ['', 'Cheapest vision model: openai/gpt-5-mini', false, ''],
          ['openai/gpt-5-mini', 'gpt-5-mini', false, ''],
          ['deepseek/deepseek-chat', 'deepseek-chat', true, "can't read images"],
        ],
      )
    }),
  )

  it.effect('a picker that needs no capability keeps its own empty label and marks nothing', () =>
    Effect.sync(() => {
      assert.deepStrictEqual(
        pickerOptions({ ids: ids(), value: '', requires: [], clearable: true }).map(option => option.value),
        ['', 'deepseek/deepseek-chat', 'openai/gpt-5-mini'],
      )
      assert.isTrue(pickerOptions({ ids: ids(), value: '', requires: [], clearable: true }).every(option => option.disabled !== true))
    }),
  )

  it.effect('a value the list does not name yet keeps its own row, and a blind one that is chosen stays marked', () =>
    Effect.sync(() => {
      const rows = pickerOptions({ ids: ids(), value: 'anthropic/claude-x', requires: vision, clearable: true })
      assert.deepStrictEqual(rows[1], { value: 'anthropic/claude-x', label: 'claude-x' })
      // The blind model whose id is the current value is shown, so a hand-set id is never silently replaced, but it is not pickable again.
      assert.isTrue(pickerOptions({ ids: ids(), value: 'deepseek/deepseek-chat', requires: vision, clearable: false }).some(option => option.disabled === true))
    }),
  )
})

const props = (value = '') => ({
  id: 'setting-vision-model',
  label: 'vision.model',
  value,
  invalid: false,
  kind: 'model' as const,
  requires: vision,
  clearable: true,
})

/** What `LoadPickedIds` answers: the two models, and the default per capability. */
const picked = (defaults: Readonly<Record<string, string>> = {}) =>
  IdPickerMessage.PickedIds({
    picked: {
      models: [
        { id: 'deepseek/deepseek-chat', label: 'deepseek/deepseek-chat', vision: false },
        { id: 'openai/gpt-5-mini', label: 'openai/gpt-5-mini', vision: true },
      ],
      accounts: [],
      secrets: [],
      defaults,
    },
  })

describe('the settings picker for a model setting with a capability (x-requires)', () => {
  it.effect('an unset value reads the real default, the cheapest vision model, never a blind one', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(IdPicker, props())
      s.expectHas(LoadPickedIds)
        .resolve(LoadPickedIds, picked({ vision: 'openai/gpt-5-mini' }))
        .expect(Locator.attr('data-id-picker-default', 'setting-vision-model'))
        .toHaveText('Cheapest vision model: openai/gpt-5-mini')
    }),
  )

  it.effect('with no model that reads images, an unset value says so rather than naming one that cannot', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(IdPicker, props())
      s.expectHas(LoadPickedIds)
        .resolve(LoadPickedIds, picked())
        .expect(Locator.attr('data-id-picker-default', 'setting-vision-model'))
        .toHaveText('No vision model available')
    }),
  )

  it.effect('what the setting needs is readable on the picker, so a form passes its Schema on', () =>
    Effect.gen(function* () {
      const s = yield* HtmlScene.make(IdPicker, props())
      s.expectHas(LoadPickedIds).resolve(LoadPickedIds, picked()).expect(Locator.attr('data-id-picker-needs', 'vision')).toExist()
    }),
  )
})
