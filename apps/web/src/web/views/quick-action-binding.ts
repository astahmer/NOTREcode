import { pageCommandId } from '@notrecode/web-plugin/palette-command'
import { fieldsOf } from '@notrecode/runtime-contracts/schema-fields'
import { Option, Schema, SchemaRepresentation } from 'effect'
import type { ShellAction } from '../shell-actions.ts'
import { maxQuickActions } from '../shell/quick-actions.ts'
import type { PaletteRowAction } from './palette.ts'

/**
 * Which palette command rows can be bound to a phone quick action (Raycast's "Add to Favorites" in a row's action
 * panel): an action whose input asks no required field, so the corner button can run it with `{}`. The JSON Schema
 * `fieldsOf` reads is the same one the CLI's flags and the palette's forms derive, cached per action input.
 */

const bindableByInput = new WeakMap<Schema.Top, boolean>()

export class QuickActionBinding {
  /** Whether a shell action's input asks nothing: every field is optional, so a quick action runs it with `{}`. */
  static readonly bindableInputOf = (input: Schema.Top): boolean => {
    const known = bindableByInput.get(input)
    if (known !== undefined) return known
    const document = SchemaRepresentation.toJsonSchemaDocument(SchemaRepresentation.toRepresentation(Schema.toCodecJson(input).ast))
    const definitions = Object.keys(document.definitions).length === 0 ? {} : { $defs: document.definitions }
    const schema = Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)({ ...document.schema, ...definitions }), () => undefined)
    const bindable = schema !== undefined && fieldsOf(schema).every(field => !field.required)
    bindableByInput.set(input, bindable)
    return bindable
  }

  /**
   * Whether a palette command row names a command the corner button can run: its input asks nothing, and it has a
   * command id of its own (the generated `island.*` rows bind to `panel.open` with the kind filled in, which a quick
   * action's bare id would lose), and it is not one of the quick actions' own commands (a fan bubble that opens the
   * fan, or adds to it, goes nowhere).
   */
  static readonly actionOf = (action: Pick<ShellAction, 'name' | 'input'>): boolean =>
    !action.name.startsWith('island.') && !action.name.startsWith('quickactions.') && QuickActionBinding.bindableInputOf(action.input)

  /** The "Add to quick actions" row action a bindable palette command row offers on its actions page. */
  static readonly addToQuickActions = (actionName: string, bound?: number): PaletteRowAction => ({
    key: 'quickactions.add',
    label: 'Add to quick actions',
    icon: 'plus',
    ...(bound === undefined ? {} : { hint: `${bound} of ${maxQuickActions}` }),
    command: { id: pageCommandId('quickactions.add'), input: { command: pageCommandId(actionName) } },
  })
}
