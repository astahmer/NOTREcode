import { Schema } from 'effect'
import { DockSide, PanelId } from './schema.ts'

/**
 * The rail's own edits, as data: what Organize rail, a folder's menu, a drop and an agent ask of a dock's rail. Each is
 * one page command (`rail.*`), so a click, a key and a tool call run the same edit. A folder is named by its id
 * (`f<n>`, `layout.docks.<side>.folders`); a view by its panel id.
 */
const FolderId = Schema.NonEmptyString

export const RailEdit = Schema.Union([
  /**
   * `panel` joins `onto` (a view or a folder) in a folder, as a drop on a rail item's centre does; with `index`, at that
   * place among the folder's views (a drop inside the open folder), which also reorders a view already in it.
   */
  Schema.TaggedStruct('Fold', { panel: PanelId, onto: Schema.NonEmptyString, index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))) }),
  /** A new folder, empty until views are dropped in (DSH's New sidebar folder), or holding `panels`. */
  Schema.TaggedStruct('CreateFolder', { side: DockSide, name: Schema.String, panels: Schema.optionalKey(Schema.Array(PanelId)) }),
  Schema.TaggedStruct('RenameFolder', { folder: FolderId, name: Schema.String }),
  /** The folder's tile wears `icon` (a name the host declares); omitted, it previews its views again. */
  Schema.TaggedStruct('SetFolderIcon', { folder: FolderId, icon: Schema.optionalKey(Schema.NonEmptyString) }),
  /** The folder goes; its views stay on the rail where it was. */
  Schema.TaggedStruct('DeleteFolder', { folder: FolderId }),
  Schema.TaggedStruct('RemoveFromFolder', { panel: PanelId }),
  /** A view or a folder (`item`) moves to `index` among the rail's items, hidden ones counted. */
  Schema.TaggedStruct('Reorder', { item: Schema.NonEmptyString, index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  Schema.TaggedStruct('SetHidden', { panel: PanelId, hidden: Schema.Boolean }),
  /**
   * `item` moves to the rail's `section`: a view (panel id) to the foot (under the +) or back to the top; a host's foot
   * launcher (`plugin:id`, on `side`) lifted to the top or put back. `index` is its place in that section.
   */
  Schema.TaggedStruct('SetSection', {
    item: Schema.NonEmptyString,
    section: Schema.Literals(['top', 'foot']),
    side: Schema.optionalKey(DockSide),
    index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  /** No folders, nothing hidden: the rail is the dock's tabs again. */
  Schema.TaggedStruct('Reset', { side: DockSide }),
])
export type RailEdit = typeof RailEdit.Type
