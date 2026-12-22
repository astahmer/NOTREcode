// @vitest-environment happy-dom
import { assert, describe, it } from '@effect/vitest'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { Effect, Layer } from 'effect'
import { SceneKernel } from '@notrecode/web-testing/scenes/kernel'
import { mountIsland } from '../src/web/effect-ui/island.ts'
import { KernelClient } from '../src/web/kernel-client.ts'
import { idPickerControl } from '@notrecode/web-plugin/id-picker-control'
import { appeared } from './fixtures/appeared.ts'

/**
 * The shell's IdPicker as the default `SettingControl` (`id-picker-control.ts`): the form hands it the field as
 * `IslandParams` (`id`, `setting`, `label`, `value` as JSON text, `kind`, `requires`, `optional`, `invalid`), and it draws
 * the picker for that field, with the value it names already chosen and the capabilities it declared.
 */

/** What the settings form hands the shell's control for `x.model` (a value, and a model that must read images). */
const params = {
  id: 'setting-x-model',
  setting: 'x.model',
  label: 'x.model',
  kind: 'model',
  value: JSON.stringify('deepseek/deepseek-chat'),
  requires: JSON.stringify(['vision']),
  optional: 'false',
  invalid: 'false',
}

/** Two models `models.list` answers with: the value's own, and one that reads images. */
const models = [
  { id: 'deepseek/deepseek-chat', provider: 'deepseek', available: true, price: null, vision: false },
  { id: 'openai/gpt-5-mini', provider: 'openai', available: true, price: null, vision: true },
]

describe('the shell picker as a setting control', () => {
  it.effect('draws the picker the form describes: its field, its value and the capabilities it declares', () =>
    Effect.gen(function* () {
      const scene = yield* SceneKernel.make({ scene: 'setting-picker-control', fixtures: [{ operation: 'models.list', reply: { ok: true, output: models } }] })
      const element = yield* Effect.acquireRelease(
        Effect.sync(() => document.body.appendChild(document.createElement('div'))),
        created => Effect.sync(() => created.remove()),
      )
      const events: Array<typeof IslandEvents.Type> = []
      yield* mountIsland({
        component: idPickerControl.component,
        events: IslandEvents,
        props: {},
        element,
        layer: Layer.merge(Layer.succeed(KernelClient, KernelClient.of(scene.client)), Layer.succeed(IslandParams, IslandParams.of(params))),
        onEvent: event => events.push(event),
      })
      // The form's field id and kind name the trigger, so a screen reader hears the setting and a test finds the field.
      const trigger = yield* appeared(element, '[data-id-picker="setting-x-model|model"]', /deepseek-chat/u)
      assert.strictEqual(trigger.getAttribute('aria-label'), 'x.model')
      // What the Schema declared (`x-requires`) reaches the picker: it orders and marks the rows by it.
      assert.isNotNull(element.querySelector('[data-id-picker-needs="vision"]'))
      assert.deepStrictEqual(events, [])
    }).pipe(Effect.scoped),
  )
})
