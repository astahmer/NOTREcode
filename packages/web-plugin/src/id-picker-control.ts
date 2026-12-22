import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams, type IslandModule } from './island.ts'
import { SettingRequirement } from '@notrecode/runtime-contracts/settings'
import { Effect, Option, Schema } from 'effect'
import type { KernelClient } from './client.ts'
import { IdKinds, type IdKind, IdPicker, LoadPickedIds } from './id-picker-component.ts'

/**
 * The shell's IdPicker as a `SettingControl`: the default control for a setting whose value names a model, an account or a
 * secret id (`x-kind`), registered in the `setting.control:<kind>` slot like a plugin's own. The settings form hands it
 * the field (`setting`, `label`, `value` as JSON text, `id`, `invalid`, `kind`, `requires`, `optional`) as
 * `IslandParams`, and a pick is the field's edit (`IslandEvents.SettingChanged`). A plugin replaces it with
 * `replace: settingControls.pickerId('model')`, and a kind whose list operation is gone leaves the field to its generic control.
 */

/** What the form hands a control: the slot params, as text, decoded once as the control opens. */
const ControlParams = Schema.Struct({
  /** The field's DOM id (`setting-x-model`). */
  id: Schema.String,
  /** The setting's key, dotted (`x.model`). */
  setting: Schema.String,
  label: Schema.String,
  /** The kind the form looked the control up by: an `x-kind` word, a format, or a shape. */
  kind: Schema.String,
  /** The field's value, already decoded from its JSON text. */
  value: Schema.Json,
  /** The capabilities the named id must have (`x-requires`), e.g. `vision`. */
  requires: Schema.Array(SettingRequirement),
  /** Whether the empty row is offered: only where the setting may be unset. */
  optional: Schema.Boolean,
  invalid: Schema.Boolean,
})
type ControlParams = typeof ControlParams.Type

const SettingControlMessage = UiSchema.TaggedEnum({
  /** The form's params arrived (read once, as the control opens). */
  ParamsRead: { params: ControlParams },
  /** The picker chose the field's next value: `null` takes it back out, to its default. */
  Chosen: { value: Schema.NullOr(Schema.String) },
})
type SettingControlMessage = typeof SettingControlMessage.Type

/** The JSON a param carries as text (`value`, `requires`); a missing or malformed one reads as `null`. */
const JsonText = Schema.fromJsonString(Schema.Json)
const jsonOf = (text: string | undefined): Schema.Json => Option.getOrElse(Schema.decodeUnknownOption(JsonText)(text ?? ''), () => null)

/** What the form handed, as the control reads it: a param the form cannot have left out reads empty. */
const noParams: ControlParams = { id: '', setting: '', label: '', kind: '', value: null, requires: [], optional: false, invalid: false }

/** The kind a picker can draw for: one the picker lists; any other kind is some other control's field. */
const pickerKindOf = (kind: string): IdKind | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(IdKinds)(kind))

/**
 * Reads the slot params the form handed this control: `IslandParams` is text, so the two structured ones (`value`,
 * `requires`) are decoded from their JSON and the picker's kind is narrowed to the three it lists.
 */
class LoadControlParams extends Command.Service<LoadControlParams>()('setting-control/LoadControlParams', {
  args: {},
  success: SettingControlMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = Option.getOrElse(yield* Effect.serviceOption(IslandParams), (): Readonly<Record<string, string>> => ({}))

      const requires = jsonOf(params['requires'])
      const read = {
        id: params['id'] ?? '',
        setting: params['setting'] ?? '',
        label: params['label'] ?? '',
        kind: params['kind'] ?? '',
        value: jsonOf(params['value']),
        requires: Array.isArray(requires) ? requires.flatMap(item => (Schema.is(SettingRequirement)(item) ? [item] : [])) : [],
        optional: params['optional'] === 'true',
        invalid: params['invalid'] === 'true',
      }
      const decoded = Option.getOrUndefined(Schema.decodeUnknownOption(ControlParams)(read))
      return () => Effect.succeed(SettingControlMessage.ParamsRead({ params: decoded ?? noParams }))
    }),
  )
}

/** The control's own component: no props (the form's params come as `IslandParams`), one event when a pick writes the field. */
const IdPickerControl = Html.component({
  name: 'IdPickerControl',
  model: Schema.NullOr(ControlParams),
  message: SettingControlMessage,
  events: IslandEvents,
})
  .make({
    init: $ => $.set(null).run(LoadControlParams.make({})),
    update: {
      ParamsRead: ($, { params }) => $.set(params),
      // A pick (or the empty row, `null`) is the field's own write: the form saves it, as any control's value.
      Chosen: ($, { value }) => $.emit(IslandEvents.SettingChanged({ value })),
    },
    view: (h, params) => {
      if (params === null || params.id === '') return h.span
      const kind = pickerKindOf(params.kind)
      if (kind === undefined) return h.span
      return IdPicker(h, {
        key: `setting-picker:${params.id}`,
        props: {
          id: params.id,
          label: params.label,
          value: typeof params.value === 'string' ? params.value : '',
          invalid: params.invalid,
          kind,
          requires: [...params.requires],
          clearable: params.optional,
        },
        onEmit: ({ value }) => SettingControlMessage.Chosen({ value }),
      })
    },
  })
  // The params reader belongs to one drawn field (`local`: per instance, with that field's `IslandParams`); the picker's
  // own list read is stateless and takes the page's connection.
  .pipe(Component.provide([LoadControlParams.layer, LoadPickedIds.layer], { local: true }))

/** The module the page registers for the shell's picker, in the shape every slot item's body has. */
export const idPickerControl: IslandModule<IslandEvents, KernelClient | IslandParams> = {
  component: IdPickerControl,
  events: IslandEvents,
}
