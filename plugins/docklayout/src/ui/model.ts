import { UiSchema } from '@effect/ui'
import { Schema } from 'effect'
import { Gesture } from '../gesture-schema.ts'
import { PanelSource } from '@notrecode/runtime-contracts/layout'
import { RailEdit, DockSide, DropTarget, LayoutDocumentShape, LayoutShape, Panel, PresetShape, Rect } from '@notrecode/runtime-contracts/layout'

/** The keyboard commands (`keys.ts` reads the same literals); defined here so the part pulls no Foldkit module in. */
export const KeyCommand = Schema.Literals([
  'focusNext',
  'focusPrevious',
  'nextTab',
  'previousTab',
  'splitRight',
  'splitDown',
  'moveLeft',
  'moveRight',
  'moveUp',
  'moveDown',
  'closeTab',
  'reopenTab',
  'maximize',
  'float',
  'toggleLeft',
  'toggleRight',
  'toggleBottom',
  'focus',
])
export type KeyCommand = typeof KeyCommand.Type

/**
 * `toLeft` / `toRight` move the group's active tab into a side dock, `toMain` moves a dock's tab into the split tree,
 * `openCopy` opens a second instance of the active tab's kind among the main area's tabs.
 */
export const GroupAction = Schema.Literals([
  'splitRight',
  'splitDown',
  'float',
  'dock',
  'maximize',
  'close',
  'toLeft',
  'toRight',
  'toBottom',
  'toMain',
  'openCopy',
  'focus',
])
export type GroupAction = typeof GroupAction.Type

/** The menu key of the status bar's layout chip (`model.menu`): the saved layouts and what to do with the shown one. */
export const layoutsMenu = 'layouts'

/**
 * The layout part's Model on Effect UI (`plans/30-effect-ui.md` §6): the Foldkit Model without `states` and
 * `stored`, because a body is a child component that keeps its own state.
 */
/**
 * A saved layout as the menus list it: its name, its panel count, and which docks it fills and how many groups its main
 * area splits into (the row's small map, JetBrains' and Arc's layout previews). The map is absent for a layout a store
 * describes without it.
 */
const PresetEntry = Schema.Struct({ name: Schema.String, panels: Schema.Int, shape: Schema.optionalKey(PresetShape) })

/** Why a body cannot load when its code is gone with the build the page came from: only a reload of the page loads it. */
export const needsReload = 'This view needs the new version. Reload to update.'

/**
 * How wide a strip's tabs are (`web.tabWidth`): as wide as each title up to a cap, the widest giving way first once they
 * no longer fit (`adaptive`, the default), or one width for every tab of the strip (`fixed`). Chrome's, Zed's and
 * Firefox's strips are the first shape; VS Code's `fixed` tab sizing is the second.
 */
const TabWidth = Schema.Literals(['adaptive', 'fixed'])
type TabWidth = typeof TabWidth.Type

/**
 * What a thread tab shows of its project before its title (`web.tabProject`): nothing (`off`), the project's mark, its
 * first two letters, or its folder name. Shown only while the strip's tabs come from more than one project.
 */
const TabProject = Schema.Literals(['off', 'icon', 'short', 'full'])
type TabProject = typeof TabProject.Type

/**
 * What a switcher row shows once the pointer or the arrows rest on it: the project the tab's thread is in, what it is
 * doing (Working, Needs your answer), and the last lines of its last message. The host reads them from what the page
 * already has; a kind it knows nothing about answers `undefined`.
 */
export interface TabPreview {
  readonly project: string | undefined
  readonly state: string | undefined
  readonly lines: ReadonlyArray<string>
}

export const LayoutModel = Schema.Struct({
  layout: LayoutShape,
  /** Body keys (kind ids, `slot:` keys) whose code has loaded: a change redraws what was waiting for it. */
  loaded: Schema.Array(Schema.String),
  /** Body keys whose load failed, with the reason, so the panel says what to do instead of spinning. */
  failed: Schema.Record(Schema.String, Schema.String),
  gesture: Gesture,
  phone: Schema.Boolean,
  /** `web.maxTabs`: the most tabs the main area keeps open (the oldest closes beyond it). */
  maxTabs: Schema.Number,
  /** `web.tabWidth`: a tab as wide as its title up to a cap, or every tab of a strip at one width that shrinks to a minimum. */
  tabWidth: TabWidth,
  /** `web.tabWidthCap`: the widest a tab grows while its title needs it (adaptive only). */
  tabWidthCap: Schema.Number,
  /**
   * `web.tabProject`: what a thread tab shows of its project before its title (`off`, its mark, its first two letters, or
   * its folder name), and then only while the strip's tabs come from more than one project (one project's tabs say
   * nothing a person compares).
   */
  tabProject: TabProject,
  /** The All tabs row the pointer or the arrows are on (`null` for none, not saved): the row a preview waits on. */
  tabHighlight: Schema.NullOr(Schema.String),
  /** The All tabs row whose preview shows (not saved): the highlighted one, once it rested. */
  tabPreview: Schema.NullOr(Schema.String),
  /**
   * `menu:<group>` (group actions), `tabs:<group>` (every tab of a crowded strip), `tab:<panel>` (a tab's own menu),
   * `folder:<folder>` (a rail folder's popover), `add:<side>` (the rail `+`'s list of views) or `layouts` (the status
   * bar's layout chip).
   */
  menu: Schema.NullOr(Schema.String),
  /**
   * Where a right click opened `menu` (client px): the menu opens at the pointer, as a desktop context menu does. `null`,
   * or naming another menu, when a click, the keyboard or a long press opened it: it then hangs off its control.
   */
  menuPoint: Schema.NullOr(Schema.Struct({ menu: Schema.String, x: Schema.Number, y: Schema.Number })),
  /** `false` until the saved layout was read (or there was none): nothing is saved before that. */
  restored: Schema.Boolean,
  /** Bumped by every change worth saving; the save subscription debounces on it. */
  revision: Schema.Int,
  saved: Schema.Int,
  notice: Schema.String,
  kinds: Schema.Int,
  /** The saved layouts listed in the layout menus (read when one opens), each with its docks' map, and the name typed. */
  presets: Schema.Array(PresetEntry),
  presetName: Schema.String,
  /**
   * The menus' name form, asked for only on demand (Linear's inline rename): `new` saves the arrangement under a new name
   * (Save as new layout…), `rename` renames the shown layout; `null` lists the layouts and their actions.
   */
  presetForm: Schema.NullOr(Schema.Literals(['new', 'rename'])),
  /**
   * The named layout shown (JetBrains' checked layout): applied or saved under that name, kept with the device's layout,
   * forgotten by a reset. Switching away saves the arrangement into it.
   */
  preset: Schema.NullOr(Schema.String),
  /** The split-tree group focused last: a panel opened while a dock has focus lands there, not in the dock. */
  mainGroup: Schema.NullOr(Schema.String),
  /** Panels shown most recently first (not saved): on a phone, closing the shown panel goes back to the one before it. */
  recent: Schema.Array(Schema.String),
  closed: Schema.Array(Schema.Struct({ panel: Panel, group: Schema.String, index: Schema.Int, draftKey: Schema.optionalKey(Schema.String) })),
  /** What is typed in the open popover's field: a rail folder's name, or the rail `+`'s search. */
  menuText: Schema.String,
  /**
   * Panels that reported a failure (`IslandEvents.Alerted`) while out of sight, until shown (not saved): the bottom
   * panel's status item flashes a dot for its own.
   */
  alerts: Schema.Array(Schema.String),
  /** Panel → the question closing it asks first (`IslandEvents.ClosePrompt`: a terminal running a process); not saved. */
  prompts: Schema.Record(Schema.String, Schema.String),
  /** A close waiting on its question: the panels it closes once confirmed (VS Code's terminal kill confirmation). */
  closing: Schema.NullOr(Schema.Struct({ panels: Schema.Array(Schema.String), question: Schema.String })),
  /** The panel Focus panel shows alone (not saved: the layout is untouched while it shows, so leaving restores it). */
  focused: Schema.NullOr(Schema.String),
  /**
   * The panel a drag just dropped: the browser's click that follows the release (the moved item now under the pointer)
   * is not a click on it. The next press clears it, since a real click always starts with one.
   */
  dropped: Schema.NullOr(Schema.String),
  /**
   * Opens so far (not saved): a press's group focus (`PressedGroup`) carries the count it saw, so an open its own click
   * made meanwhile keeps the focus on the tab it opened.
   */
  opens: Schema.Int,
  /**
   * Panel → how its body was mounted, once an open gave it params or it moved by itself (not saved). `params` are the
   * ones the body mounted on: they key it, so a panel that moved (`IslandEvents.PanelMoved`) keeps its body although its
   * own params changed. `now` are the panel's own then: once they differ, the body mounts on the panel's. `asked` while it still shows what the open named. `turn` counts those opens, so one back to what
   * the body first mounted on mounts it again.
   */
  mounts: Schema.Record(
    Schema.String,
    Schema.Struct({
      params: Schema.Record(Schema.String, Schema.Json),
      now: Schema.Record(Schema.String, Schema.Json),
      asked: Schema.Boolean,
      turn: Schema.Int,
    }),
  ),
})
export type LayoutModel = typeof LayoutModel.Type

/** Whether two panels' params say the same, in whatever order they were written. */
export const sameParams = (left: Panel['params'], right: Panel['params']): boolean => {
  const text = (params: Panel['params']) => JSON.stringify(Object.entries(params).toSorted(([one], [other]) => (one < other ? -1 : one > other ? 1 : 0)))
  return text(left) === text(right)
}

/** How a panel's body is mounted: on what an open gave it or it had before it moved, else on the panel's own params. */
export const mountOf = (mounts: LayoutModel['mounts'], panel: Panel): LayoutModel['mounts'][string] => {
  const mount = mounts[panel.id]
  return mount !== undefined && sameParams(mount.now, panel.params) ? mount : { params: panel.params, now: panel.params, asked: false, turn: mount?.turn ?? 0 }
}

const point = { x: Schema.Number, y: Schema.Number }

export const LayoutMessage = UiSchema.TaggedEnum({
  Restored: { document: Schema.NullOr(LayoutDocumentShape), notice: Schema.String },
  SaveDue: { revision: Schema.Int },
  Saved: { revision: Schema.Int },
  SaveFailed: { message: Schema.String },
  OpenedPanel: {
    kind: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    title: Schema.optionalKey(Schema.String),
    to: Schema.optionalKey(DropTarget),
    /** Show the instance in the focused panel when that panel is of the same kind, instead of opening a tab. */
    replace: Schema.optionalKey(Schema.Boolean),
    /** Show the instance in this panel when it is of the same kind (a panel retargeting itself), instead of the focused one. */
    panel: Schema.optionalKey(Schema.String),
    /** An instance already open moves to `to` instead of only being shown where it is (a drop says where it goes). */
    move: Schema.optionalKey(Schema.Boolean),
    /** Open in the focused group's preview tab (VS Code: a single click replaces that tab's thread). */
    preview: Schema.optionalKey(Schema.Boolean),
    /** Open in a new background tab: the current tab stays active and the focus does not move. */
    background: Schema.optionalKey(Schema.Boolean),
    /** Open in a split right of the focused group (Shift-click on a link), a wide layout only. */
    beside: Schema.optionalKey(Schema.Boolean),
    /** The panel asking to open this one next to the open ones of its kind (`sameKindTarget`), a wide layout only: the place it gives always wins over `to` and `beside`. */
    besideSameKind: Schema.optionalKey(Schema.String),
  },
  /**
   * A panel pressed outside the layout (a thread list row): past the drag threshold it is dragged over the same drop
   * targets as a tab, and a release on one opens it there (`droppedSource` lets a host turn that into its own command).
   */
  PressedSource: { source: PanelSource, ...point },
  PressedTab: { panel: Schema.String, ...point, button: Schema.Number },
  ClosedTab: { panel: Schema.String, gone: Schema.optionalKey(Schema.Boolean) },
  /**
   * This tab's view again as a tab of the main area while the tab itself stays where it is (a rail item's ⌘- or
   * Ctrl-click, a sidebar's Open in a new tab): besides the original where it is already in the main area, in the main
   * area from a sidebar. A kind that cannot hold two instances (`Bodies.copiable`) is only shown instead.
   */
  CopiedTab: { panel: Schema.String },
  /**
   * A tab moved to a drop target without a pointer, as its drag and release there would (`page.layout.move`); with `copy`,
   * as a ⌘- or Ctrl-drag would: a second instance opens there and the tab stays.
   */
  MovedPanel: { panel: Schema.String, to: DropTarget, copy: Schema.optionalKey(Schema.Boolean) },
  /** Close other tabs (`others`) or Close tabs to the right (`right`) of this tab; pinned tabs stay. */
  ClosedTabs: { panel: Schema.String, which: Schema.Literals(['others', 'right']) },
  PinnedTab: { panel: Schema.String, pinned: Schema.Boolean },
  /**
   * Pins a view (`kind`) to the top of the left rail: a hidden view shows again, an open one moves there, an absent one
   * opens there. `pinned: false` hides it from the rail.
   */
  PinnedView: { kind: Schema.String, pinned: Schema.Boolean },
  /** Keeps a preview tab as a normal tab: clears its `preview` flag. */
  KeptTab: { panel: Schema.String },
  /** Sets `web.maxTabs`: the most tabs the main area keeps open. */
  SetMaxTabs: { max: Schema.Number },
  /** Sets `web.tabWidth`: each tab as wide as its title up to a cap (`adaptive`), or every tab at one width (`fixed`). */
  SetTabWidth: { width: TabWidth },
  /** Sets `web.tabWidthCap`: the widest a tab grows while its title needs it. */
  SetTabWidthCap: { cap: Schema.Number },
  /** Sets `web.tabProject`: what a thread tab shows of its project before its title. */
  SetTabProject: { show: TabProject },
  /** The All tabs row the arrows or the pointer moved to (`''` for none): its preview waits for a rest on it. */
  HighlightedTabRow: { row: Schema.String },
  /** The highlighted row rested: its preview shows, unless the highlight moved on meanwhile. */
  PreviewSettled: { row: Schema.String },
  /** The close question answered: Close closes the panels it named, Cancel (or Escape) keeps them. */
  ConfirmedClose: {},
  CancelledClose: {},
  /**
   * The `+` after a strip's last tab: a new tab in that group. The layout opens `newTab` (`LayoutPartOptions`) there; a
   * host with its own new-tab command (the shell's New thread) runs that instead.
   */
  RequestedNewTab: { group: Schema.String },
  /** Showing a tab focuses it: the click, the keyboard and the palette all land the caret on the tab. */
  ActivatedTab: { panel: Schema.String },
  /** Shows a tab without moving the caret: something drawn in it (a title field) takes the focus instead. */
  ShowedTab: { panel: Schema.String },
  FocusedGroup: { group: Schema.String },
  /** A press anywhere in an unfocused group, with the opens counted when it landed (`LayoutModel.opens`), `-1` unknown. */
  PressedGroup: { group: Schema.String, opens: Schema.Int },
  /** A rail item clicked: shows its panel, or collapses the dock when it is the one already shown. */
  ClickedRail: { panel: Schema.String },
  /** One rail edit (`RailEdit`): a drop, Organize rail, a folder's popover or an agent's `page.rail.*`. */
  EditedRail: { edit: RailEdit },
  /** Opens a folder's popover with its name field focused (double click, F2, Rename). */
  RenamingFolder: { folder: Schema.String },
  TypedMenuText: { value: Schema.String },
  /** Organize rail…: the host opens its organizer (the layout itself has none). */
  RequestedRailOrganize: { side: DockSide },
  /** Project scope on the layout (views-and-projects VP4): `on` sets `projectScope`, off removes it (absent is off). */
  SetProjectScope: { on: Schema.Boolean },
  /** The projects the bubbles show, in order (VP18): `null` removes the list, so every project shows again. */
  SetProjects: { projects: Schema.NullOr(Schema.Array(Schema.NonEmptyString)) },
  /** The project apps' order (owner, 2026-12-22): `null` removes it, back to the registry's order. */
  SetApps: { apps: Schema.NullOr(Schema.Array(Schema.NonEmptyString)) },
  /** `collapsed` omitted flips the dock; true hides it, false shows it. */
  ToggledDock: { side: DockSide, collapsed: Schema.optionalKey(Schema.Boolean) },
  PressedDockSplitter: { side: DockSide, ...point },
  NudgedDock: { side: DockSide, delta: Schema.Number },
  /** The splitter between a dock's two stacked groups: a press starts a drag, a key sets the top group's share. */
  PressedDockStackSplitter: { side: DockSide, ...point },
  ResizedDockStack: { side: DockSide, split: Schema.Number },
  /**
   * The bottom dock: Hide (its strip's button, its status item, Ctrl+Alt+J) and back as it was; Maximize or Restore; its
   * top edge's drag and keys (height in pixels).
   */
  ToggledBottom: {},
  MaximizedBottom: {},
  PressedBottomSplitter: { ...point },
  ResizedBottom: { height: Schema.Number },
  PressedSplitter: { path: Schema.Array(Schema.Int), index: Schema.Int, ...point },
  NudgedSplitter: { path: Schema.Array(Schema.Int), index: Schema.Int, delta: Schema.Number },
  EqualizedSplitter: { path: Schema.Array(Schema.Int) },
  PressedFloating: { group: Schema.String, ...point },
  PointerMoved: {
    ...point,
    target: Schema.NullOr(DropTarget),
    /** The resized branch's extent along its orientation, in pixels. */
    extent: Schema.Number,
    width: Schema.Number,
    height: Schema.Number,
    /** While a dock's list is resized, the widest it may draw: half the room between the two sidebars, in pixels. */
    dockReach: Schema.optionalKey(Schema.Number),
    /** The copy key (⌘ on Apple, Ctrl elsewhere) is held. */
    copy: Schema.optionalKey(Schema.Boolean),
  },
  /** The copy key went down or up while a tab is pressed or dragged, without the pointer moving. */
  ChangedDragCopy: { copy: Schema.Boolean },
  PointerReleased: {},
  GestureCancelled: {},
  Pressed: { command: KeyCommand },
  ChoseGroupAction: { group: Schema.String, action: GroupAction },
  /** `at`: the right click's pointer, which the menu opens at; absent (or 0, 0 from the context-menu key) on its control. */
  ToggledMenu: { menu: Schema.NullOr(Schema.String), at: Schema.optionalKey(Schema.Struct(point)) },
  MovedFloating: { group: Schema.String, rect: Rect },
  ChangedViewport: { phone: Schema.Boolean },
  ChangedKinds: { version: Schema.Int },
  ShownBody: { key: Schema.String },
  LoadedBody: { key: Schema.String },
  FailedBody: { key: Schema.String, message: Schema.String },
  /** The host's connection came back: every body whose load failed asks for its code again. */
  RetriedBodies: {},
  /** A hosted body's event, encoded by its own events Schema; `panelRequest` may turn it into navigation. */
  BodyEmitted: { instance: Schema.String, body: Schema.String, event: Schema.Json },
  ResetLayout: {},
  AppliedDocument: { document: LayoutDocumentShape, preset: Schema.optionalKey(Schema.String) },
  LoadedPresets: { presets: Schema.Array(PresetEntry) },
  TypedPresetName: { value: Schema.String },
  /** The menus' name field submitted: Save as new… or, while renaming, Rename. */
  SavedPreset: {},
  /** A new named layout from the arrangement shown, which it then shows (JetBrains' Save Current Layout as New). */
  SavedPresetAs: { name: Schema.String },
  /** Rename… in a layout menu: the name field starts on the shown layout's name and renames it. */
  RenamingPreset: {},
  /** Save as new layout…: the menu asks the new layout's name in place of its list. */
  NamingPreset: {},
  /** Cancel or Escape in the name form: back to the list, nothing saved. */
  CancelledPresetForm: {},
  RenamedPreset: { name: Schema.String },
  /** Deletes the named layout shown; the arrangement stays, unnamed. */
  DeletedPreset: {},
  /** Revert to saved: the shown named layout as it was last saved, nothing saved first. */
  RevertedPreset: {},
  /**
   * A saved layout by name, or by its place in name order (`index` from 1, Ctrl+Alt+1…9). The arrangement shown is saved
   * into the named layout it leaves first, as JetBrains' layouts and Arc's spaces keep what you left.
   */
  ChosePreset: { name: Schema.String, index: Schema.optionalKey(Schema.Int) },
  PresetDone: { notice: Schema.String },
  FocusedElement: {},
})
export type LayoutMessage = typeof LayoutMessage.Type
