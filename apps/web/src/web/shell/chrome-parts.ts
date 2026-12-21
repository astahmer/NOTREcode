import { Subscription, UiSchema } from '@effect/ui'
import { Match, Schema, Stream } from 'effect'
import { editable } from './key-sequence.ts'

/**
 * The shell's small children as parts of the Effect UI root (`plans/30-effect-ui.md` §6): the Foldkit wrappers
 * whose view is already an Effect UI component keep their Model and Message here, with the same tags, because the
 * page's commands and the ui-control snapshot read and send them. A wrapper with no state keeps an empty Model.
 */

export const EmptyModel = Schema.Struct({})

const Params = Schema.Record(Schema.String, Schema.Json)

export const ConfigMessage = UiSchema.TaggedEnum({ Load: {} })
/** An island asks the shell to open the panel it names. */
export const IslandHostMessage = UiSchema.TaggedEnum({
  OpenPanel: { kind: Schema.String, params: Params, background: Schema.optionalKey(Schema.Boolean) },
  Loaded: {},
})
export type IslandHostMessage = typeof IslandHostMessage.Type

/** The Settings dialog: whether it is open; its id is the dialog element's. */
export const SettingsDialogModel = Schema.Struct({ id: Schema.String, isOpen: Schema.Boolean })
export type SettingsDialogModel = typeof SettingsDialogModel.Type
export const SettingsDialogMessage = UiSchema.TaggedEnum({ RequestedOpen: {}, RequestedClose: {} })
export type SettingsDialogMessage = typeof SettingsDialogMessage.Type

/**
 * The `?` sheet: open or not, and the id of the control that had the focus when `?` opened it (`''` for a command), which
 * gets the focus back as the sheet closes. Its list and component load on the first open.
 */
export const ShortcutsModel = Schema.Struct({ open: Schema.Boolean, from: Schema.String })
export type ShortcutsModel = typeof ShortcutsModel.Type
export const ShortcutsMessage = UiSchema.TaggedEnum({ Toggled: { from: Schema.String }, Opened: {}, Closed: {} })
export type ShortcutsMessage = typeof ShortcutsMessage.Type

const shortcutsUpdate = (model: ShortcutsModel, message: ShortcutsMessage): ShortcutsModel => {
  return Match.valueTags(message, {
    Toggled: (message): ShortcutsModel => ({ open: !model.open, from: model.open ? model.from : message.from }),
    Opened: (): ShortcutsModel => ({ open: true, from: model.open ? model.from : '' }),
    Closed: (): ShortcutsModel => ({ ...model, open: false }),
  })
}

/** `?` anywhere outside a field, and Escape while the sheet is open (also from its own search field). */
const shortcutsSubscriptions = <M>(model: ShortcutsModel, wrap: (message: ShortcutsMessage) => M): ReadonlyArray<Subscription.Subscription<M>> => [
  Subscription.make('shortcuts-keys', model.open, open =>
    Stream.fromEventListener<KeyboardEvent>(document, 'keydown').pipe(
      Stream.flatMap(event => {
        if (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey && !editable(event.target)) {
          event.preventDefault()
          return Stream.make(wrap(ShortcutsMessage.Toggled({ from: event.target instanceof HTMLElement ? event.target.id : '' })))
        }
        if (event.key === 'Escape' && open) {
          event.preventDefault()
          return Stream.make(wrap(ShortcutsMessage.Closed()))
        }
        return Stream.empty
      }),
    ),
  ),
]

/**
 * What an island asked the page to look like (`IslandEvents.LookAsked`, the active profile's): the theme the shell's
 * theme part repaints with and the layout preset it applies once per owner and preset; `null` fields ask nothing.
 */
export const PageLook = Schema.Struct({ owner: Schema.String, theme: Schema.NullOr(Schema.String), layout: Schema.NullOr(Schema.String) })
export type PageLook = typeof PageLook.Type

export class ChromeParts {
  static readonly lookInitial: PageLook = { owner: '', theme: null, layout: null }
  static readonly shortcutsUpdate = shortcutsUpdate
  static readonly shortcutsSubscriptions = shortcutsSubscriptions
}
