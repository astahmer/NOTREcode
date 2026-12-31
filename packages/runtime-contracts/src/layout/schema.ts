import { Schema } from 'effect'

/**
 * The panel layout as plain data: a split tree whose leaves are tab groups, groups floating over it, the focused
 * group and an optional maximized group. Every invariant the operations rely on is a check of `Layout`, so a decoded
 * layout is a valid one and an invalid tree cannot enter the Model, storage or a preset.
 */

export const PanelId = Schema.NonEmptyString
export type PanelId = typeof PanelId.Type

export const GroupId = Schema.NonEmptyString
export type GroupId = typeof GroupId.Type

/** A registered panel kind's id (`thread`, `backlog`, `notes`, `my-plugin.graph`). */
const KindId = Schema.NonEmptyString
type KindId = typeof KindId.Type

/** One panel instance: its kind and the params that make it this instance (a thread id…). */
export const Panel = Schema.Struct({
  id: PanelId,
  kind: KindId,
  params: Schema.Record(Schema.String, Schema.Json),
  /** A title the instance carries (a thread's title); omitted means the kind's title. */
  title: Schema.optionalKey(Schema.String),
  /** A pinned tab sits before the unpinned ones of its strip, and Close other tabs / Close tabs to the right keep it. */
  pinned: Schema.optionalKey(Schema.Boolean),
  /** A preview tab (`preview: true`, VS Code's italic tab): the next single click replaces its content; persists with the layout. */
  preview: Schema.optionalKey(Schema.Boolean),
  /**
   * A second instance made on purpose (a ⌘- or Ctrl-drag, VS Code's split of one editor into two groups): it never stands
   * for its kind, so opening the kind again shows the first one and a restore keeps both.
   */
  copy: Schema.optionalKey(Schema.Boolean),
})
export type Panel = typeof Panel.Type

export const Group = Schema.Struct({
  id: GroupId,
  panels: Schema.NonEmptyArray(PanelId),
  active: PanelId,
})
export type Group = typeof Group.Type

/** `row` lays children out left to right, `column` top to bottom (dockview's horizontal / vertical orientation). */
export const Orientation = Schema.Literals(['row', 'column'])
export type Orientation = typeof Orientation.Type

interface Leaf {
  readonly _tag: 'Leaf'
  readonly group: GroupId
}

export interface Branch {
  readonly _tag: 'Branch'
  readonly orientation: Orientation
  readonly children: ReadonlyArray<Child>
}

/** A branch child and its share of the branch: fractions of one branch sum to 1. */
export interface Child {
  readonly size: number
  readonly node: SplitNode
}

export type SplitNode = Leaf | Branch

const Leaf: Schema.Codec<Leaf> = Schema.TaggedStruct('Leaf', { group: GroupId })

const Fraction = Schema.Number.check(Schema.isGreaterThan(0), Schema.isLessThanOrEqualTo(1))

export const Child: Schema.Codec<Child> = Schema.Struct({
  size: Fraction,
  node: Schema.suspend((): Schema.Codec<SplitNode> => SplitNode),
})

export const Branch: Schema.Codec<Branch> = Schema.TaggedStruct('Branch', {
  orientation: Orientation,
  children: Schema.Array(Child),
})

export const SplitNode: Schema.Codec<SplitNode> = Schema.Union([Leaf, Branch])

/** A rectangle in fractions of the layout, so a floating group keeps its place when the window resizes. */
export const Rect = Schema.Struct({
  x: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  y: Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 1 })),
  width: Schema.Number.check(Schema.isBetween({ minimum: 0.05, maximum: 1 })),
  height: Schema.Number.check(Schema.isBetween({ minimum: 0.05, maximum: 1 })),
})
export type Rect = typeof Rect.Type

const Floating = Schema.Struct({ group: GroupId, rect: Rect })
type Floating = typeof Floating.Type

export const Edge = Schema.Literals(['left', 'right', 'top', 'bottom'])
export type Edge = typeof Edge.Type

/** A side area beside the split tree: an icon rail and the list beside it (dshfiles' double sidebar). */
export const DockSide = Schema.Literals(['left', 'right'])
export type DockSide = typeof DockSide.Type

/**
 * The narrowest and widest a dock's list is stored at, in pixels (a dock keeps pixels: a sidebar is not a share of the
 * window). The maximum only bounds a stored value; a drag stops earlier, at half the room between the two sidebars
 * (`PointerMoved.dockReach`).
 */
export const dockWidthBounds = { minimum: 180, maximum: 4096 } as const

/**
 * A folder of rail items (an iOS home-screen folder): its tile sits where its first member sits in the dock's tab order
 * and opens a popover of its members. `panels` are tabs of the dock's group; a folder made empty on purpose (New
 * folder) waits at the rail's end for views to be dropped in.
 */
/** The smallest and largest share of a dock's height its top group takes while two groups are stacked. */
export const dockSplitBounds = { minimum: 0.15, maximum: 0.85 } as const

/** A dock's top or bottom half: where a drop stacks a second group (`DockEdge`). */
export const DockEdge = Schema.Literals(['top', 'bottom'])
export type DockEdge = typeof DockEdge.Type

/** A second group stacked above or below a dock's group, the two sharing the dock's height (DSH's frame-layout split sidebar). */
export const DockStack = Schema.Struct({
  group: GroupId,
  /** The half the stacked group takes. */
  edge: DockEdge,
  /** The top group's share of the dock's height. */
  split: Schema.Number.check(Schema.isBetween(dockSplitBounds)),
})
export type DockStack = typeof DockStack.Type

export const RailFolder = Schema.Struct({
  id: Schema.NonEmptyString,
  name: Schema.String,
  panels: Schema.Array(PanelId),
  /** The icon its tile wears, one of those the host declares (`folderIcons`); omitted, the tile previews its views. */
  icon: Schema.optionalKey(Schema.NonEmptyString),
})
export type RailFolder = typeof RailFolder.Type

export const Dock = Schema.Struct({
  /** The tab group the dock shows (its tabs are the rail); `null` while nothing is docked there. */
  group: Schema.NullOr(GroupId),
  /** The list is hidden and only the rail shows. */
  collapsed: Schema.Boolean,
  width: Schema.Number.check(Schema.isBetween(dockWidthBounds)),
  /** The rail's folders; omitted means none. */
  folders: Schema.optionalKey(Schema.Array(RailFolder)),
  /** Tabs of the dock's group the rail does not draw (Organize rail's show / hide); omitted means none. */
  hidden: Schema.optionalKey(Schema.Array(PanelId)),
  /** Tabs of the dock's group drawn in the rail's foot, under its + (VS Code's Accounts and Manage), in order; omitted means none. */
  foot: Schema.optionalKey(Schema.Array(PanelId)),
  /**
   * The host's foot items (`plugin:id`, a launcher of the rail's foot) drawn in the rail's top section instead, in order:
   * the layout keeps the place, the host draws them (`LayoutViewInputs.railTop`); omitted means none.
   */
  lifted: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** A second group sharing the dock's height; omitted means the dock shows one group. Its rail items have no folders. */
  stack: Schema.optionalKey(DockStack),
  /**
   * `false`: the dock draws no rail, only its list (t3code's thread sidebar), and nothing while folded; its toggle, a
   * key or the palette brings it back. Omitted means the rail shows.
   */
  rail: Schema.optionalKey(Schema.Boolean),
  /**
   * `false`: the dock's list draws no group header (title, grip, menu): its panel is the whole column, as t3code's thread
   * sidebar; the area's top bar keeps the hide button. Omitted means the header shows.
   */
  header: Schema.optionalKey(Schema.Boolean),
})
export type Dock = typeof Dock.Type

export const Docks = Schema.Struct({ left: Dock, right: Dock })
export type Docks = typeof Docks.Type

export const emptyDocks: Docks = {
  left: { group: null, collapsed: false, width: 264 },
  right: { group: null, collapsed: false, width: 320 },
}

/** The lowest and highest the bottom dock draws, in pixels. */
export const bottomHeightBounds = { minimum: 120, maximum: 900 } as const

/**
 * The area under the split tree (VS Code's Panel): one tab group of any panel kind, a tab strip instead of a rail, a
 * height in pixels. `collapsed` hides it whole (its views stay mounted); `maximized` lets it fill the stage. It never
 * splits, and the layout's own `maximized` never names it.
 */
export const BottomDock = Schema.Struct({
  group: Schema.NullOr(GroupId),
  collapsed: Schema.Boolean,
  height: Schema.Number.check(Schema.isBetween(bottomHeightBounds)),
  maximized: Schema.optionalKey(Schema.Boolean),
  /**
   * `false`: the bottom dock's list draws no group header (tab strip, maximize and hide): its panel is the whole strip, as
   * t3code's terminal drawer is; the panel carries its own controls. Omitted means the header shows.
   */
  header: Schema.optionalKey(Schema.Boolean),
})
export type BottomDock = typeof BottomDock.Type

export const emptyBottom: BottomDock = { group: null, collapsed: false, height: 280 }

/**
 * Where a dragged or moved panel lands: a tab strip position, a group's centre, one of its edges, the layout edge, a
 * dock's rail, a dock's top or bottom half, or a new floating group.
 */
export const DropTarget = Schema.Union([
  Schema.TaggedStruct('Tab', { group: GroupId, index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
  Schema.TaggedStruct('Center', { group: GroupId }),
  Schema.TaggedStruct('Edge', { group: GroupId, edge: Edge }),
  Schema.TaggedStruct('Root', { edge: Edge }),
  Schema.TaggedStruct('Float', { rect: Rect }),
  /**
   * A dock's rail at `index` (created when the dock is empty). `section: 'foot'` is the rail's foot (under its +): the
   * panel joins the views kept there, `index` its place among them.
   */
  Schema.TaggedStruct('Dock', {
    side: DockSide,
    index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    section: Schema.optionalKey(Schema.Literal('foot')),
  }),
  /**
   * The centre of a rail item (`onto`: a tab of the dock's group or a folder id): the dragged panel joins it in a folder.
   * `index` is a place among an open folder's views (a drop inside its popover): a member moves there, a newcomer joins
   * there; omitted, a newcomer joins at the end.
   */
  Schema.TaggedStruct('Folder', {
    side: DockSide,
    onto: Schema.NonEmptyString,
    index: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  }),
  /**
   * A dock's top or bottom half: a new group stacked on that half (the two share the dock's height equally), the group
   * on that half once two are stacked, the dock's group when it is empty.
   */
  Schema.TaggedStruct('DockEdge', { side: DockSide, edge: DockEdge }),
  /** The bottom dock's tab strip at `index` (created when the dock is empty). */
  Schema.TaggedStruct('Bottom', { index: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
])
export type DropTarget = typeof DropTarget.Type

const LayoutFields = Schema.Struct({
  root: Schema.NullOr(SplitNode),
  groups: Schema.Record(GroupId, Group),
  panels: Schema.Record(PanelId, Panel),
  floating: Schema.Array(Floating),
  /** The focused group: where a new panel opens and keyboard commands apply. */
  active: Schema.NullOr(GroupId),
  /** A docked group drawn over the whole tree; the tree is kept as it was. */
  maximized: Schema.NullOr(GroupId),
  /** The side areas. Omitted (a layout saved before docks existed) means both are empty. */
  docks: Schema.optionalKey(Docks),
  /** The area under the tree. Omitted means empty. */
  bottom: Schema.optionalKey(BottomDock),
  /**
   * `false`: the stage's groups draw no tab strip, only their active panel (one main column, as t3code shows a thread);
   * floating groups and the bottom dock keep theirs. Omitted means every group shows its tabs.
   */
  tabs: Schema.optionalKey(Schema.Boolean),
  /**
   * Whether this layout shows the project scope columns (views-and-projects VP4): the project bubbles and the project's
   * apps, which choose the project of the panels that follow it. Omitted means off.
   */
  projectScope: Schema.optionalKey(Schema.Boolean),
  /**
   * The projects the project bubbles show, as absolute paths in the bubbles' order (views-and-projects VP18): a saved
   * layout keeps which projects it shows and how they are arranged, so applying it brings them back. Omitted means every
   * known project, in the rail's own order (`projects.move`).
   */
  projects: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /**
   * The order of the project's apps (the views that follow the project, bubblify's second column), as panel kinds
   * (owner, 2026-12-22): a saved layout keeps it. Omitted means the registry's order; a kind not named comes after
   * the named ones, a named kind no longer registered is skipped.
   */
  apps: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /** The next id the operations mint (`g<seq>`, `p<seq>`), so they stay pure and deterministic. */
  seq: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
})

/** The layout's shape. The Model holds it unchecked; documents crossing a boundary use the checked `Layout` (`valid.ts`). */
export const LayoutShape = LayoutFields
export type Layout = typeof LayoutFields.Type

/** The smallest share a branch child keeps, so a resize never collapses a group to nothing. */
export const minimumFraction = 0.05

export const documentVersion = 2

/** A persisted document's shape (unchecked), as Messages carry it; `LayoutDocument` in `document.ts` is the checked one. */
export const LayoutDocumentShape = Schema.Struct({
  version: Schema.Literal(documentVersion),
  layout: LayoutShape,
  states: Schema.Record(PanelId, Schema.Json),
  preset: Schema.optionalKey(Schema.String),
})

export const emptyLayout: Layout = { root: null, groups: {}, panels: {}, floating: [], active: null, maximized: null, seq: 0 }

/**
 * Which docks a saved layout fills and how many tab groups its main area splits into: the layouts menu draws it as each
 * row's small map (JetBrains' and Arc's layout previews), so two layouts read apart before one is applied.
 */
export const PresetShape = Schema.Struct({
  left: Schema.Boolean.annotate({ description: 'The left dock shows a group, open.' }),
  right: Schema.Boolean.annotate({ description: 'The right dock shows a group, open.' }),
  bottom: Schema.Boolean.annotate({ description: 'The bottom panel shows a group, open.' }),
  main: Schema.Int.annotate({ description: 'Tab groups in the main area.' }),
})
export type PresetShape = typeof PresetShape.Type
