import { Schema } from 'effect'
import { DropTarget, Panel } from './schema.ts'

/**
 * The layout messages a plugin's part sends the shell's layout (`settings-sections-part.ts`): open a panel, close one
 * tab, or start dragging a panel source in from outside the layout. The plugin holds no dependency on the docklayout
 * plugin (G4, G6): the shapes match the layout's own `LayoutMessage` members, and the shell's layout narrows them to its
 * message union.
 */

/** A panel dragged in from outside the layout: what a drop opens, as `OpenedPanel` would. */
export const PanelSource = Schema.Struct({ kind: Panel.fields.kind, params: Panel.fields.params, title: Panel.fields.title })
export type PanelSource = typeof PanelSource.Type

/** Open a panel kind in the layout (`background` keeps the current tab active and the focus where it is). */
const OpenedPanel = Schema.TaggedStruct('OpenedPanel', {
  kind: Schema.String,
  params: Schema.Record(Schema.String, Schema.Json),
  title: Schema.optionalKey(Schema.String),
  to: Schema.optionalKey(DropTarget),
  background: Schema.optionalKey(Schema.Boolean),
})

/** A panel pressed outside the layout: past the drag threshold it drags over the layout's drop targets. */
const PressedSource = Schema.TaggedStruct('PressedSource', { source: PanelSource, x: Schema.Number, y: Schema.Number })

/** Close one tab. */
const ClosedTab = Schema.TaggedStruct('ClosedTab', { panel: Schema.String })

export const LayoutAction = Schema.Union([OpenedPanel, PressedSource, ClosedTab])
export type LayoutAction = typeof LayoutAction.Type
