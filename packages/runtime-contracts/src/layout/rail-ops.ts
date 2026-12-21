import { Match } from 'effect'
import { Layouts } from './ops.ts'
import type { RailEdit } from './rail-edit.ts'
import { Rail, type RailEntry } from './rail.ts'
import type { DockSide, Layout, RailFolder } from './schema.ts'

const sides: ReadonlyArray<DockSide> = ['left', 'right']

const groupPanels = (layout: Layout, side: DockSide): ReadonlyArray<string> => {
  const group = Layouts.docksOf(layout)[side].group
  return group === null ? [] : (layout.groups[group]?.panels ?? [])
}

/** The side whose rail holds `item`: a tab of its group or one of its folders. */
const sideOf = (layout: Layout, item: string): DockSide | undefined =>
  sides.find(side => groupPanels(layout, side).includes(item) || Rail.foldersOf(Layouts.docksOf(layout)[side]).some(folder => folder.id === item))

/** What a dock's rail draws (`hidden: 'skip'`) or lists for Organize rail (`'keep'`). */
const entries = (layout: Layout, options: { readonly side: DockSide; readonly hidden: 'skip' | 'keep' }): ReadonlyArray<RailEntry> =>
  Rail.entries(Layouts.docksOf(layout)[options.side], groupPanels(layout, options.side), { hidden: options.hidden })

const withFolders = (layout: Layout, side: DockSide, folders: ReadonlyArray<RailFolder>): Layout => {
  const docks = Layouts.docksOf(layout)
  return { ...layout, docks: { ...docks, [side]: Rail.withRail(docks[side], { folders, hidden: Rail.hiddenOf(docks[side]) }) } }
}

/** Writes a new tab order for a dock's group: same tabs, same shown tab. */
const withOrder = (layout: Layout, side: DockSide, order: ReadonlyArray<string>): Layout => {
  const id = Layouts.docksOf(layout)[side].group
  const group = id === null ? undefined : layout.groups[id]
  const [first, ...rest] = order
  if (group === undefined || first === undefined || order.join() === group.panels.join()) return layout
  return { ...layout, groups: { ...layout.groups, [group.id]: { ...group, panels: [first, ...rest] } } }
}

const removeFromFolder = (layout: Layout, panel: string): Layout => {
  const side = sideOf(layout, panel)
  const dock = side === undefined ? undefined : Layouts.docksOf(layout)[side]
  const folder = dock === undefined ? undefined : Rail.folderOf(dock, panel)
  if (side === undefined || dock === undefined || folder === undefined) return layout
  // The view stands alone right after the folder's other views, where the tile is.
  const order = groupPanels(layout, side).filter(id => id !== panel)
  const last = order.findLastIndex(id => folder.panels.includes(id))
  const placed = withOrder(layout, side, [...order.slice(0, last + 1), panel, ...order.slice(last + 1)])
  return { ...placed, docks: { ...Layouts.docksOf(placed), [side]: Rail.withoutPanel(dock, panel) } }
}

/** A view in a folder leaves it first, so the move places it on the rail itself (Organize rail's drag out of a folder). */
const reorder = (before: Layout, edit: Extract<RailEdit, { _tag: 'Reorder' }>): Layout => {
  const side = sideOf(before, edit.item)
  if (side === undefined) return before
  const layout = removeFromFolder(before, edit.item)
  const listed = entries(layout, { side, hidden: 'keep' })
  const from = listed.findIndex(entry => (entry._tag === 'Panel' ? entry.panel : entry.folder.id) === edit.item)
  const moved = listed[from]
  if (moved === undefined) return layout
  const others = listed.filter((_, index) => index !== from)
  const at = Math.min(edit.index, others.length)
  return withOrder(layout, side, Rail.orderOf([...others.slice(0, at), moved, ...others.slice(at)], groupPanels(layout, side)))
}

/** A view to the rail's foot or back to its top; a host's foot launcher lifted to the top or put back. */
const setSection = (layout: Layout, edit: Extract<RailEdit, { _tag: 'SetSection' }>): Layout => {
  const panelSide = sides.find(side => groupPanels(layout, side).includes(edit.item))
  const side = panelSide ?? edit.side ?? 'left'
  const docks = Layouts.docksOf(layout)
  const dock = docks[side]
  const withDock = (next: typeof dock): Layout => ({ ...layout, docks: { ...docks, [side]: next } })
  if (panelSide === undefined) {
    const lifted = Rail.placedIn(Rail.liftedOf(dock), edit.item, { in: edit.section === 'top', index: edit.index })
    return lifted.join() === Rail.liftedOf(dock).join() ? layout : withDock(Rail.withSections(dock, { foot: Rail.footOf(dock), lifted }))
  }
  const foot = Rail.placedIn(Rail.footOf(dock), edit.item, { in: edit.section === 'foot', index: edit.index })
  if (foot.join() === Rail.footOf(dock).join()) return layout
  // A view taken to the foot leaves its folder and shows again: the foot holds no folders and hides nothing.
  const base = edit.section === 'foot' ? Rail.withoutPanel(dock, edit.item) : dock
  return withDock(Rail.withSections(base, { foot, lifted: Rail.liftedOf(dock) }))
}

/** Applies one rail edit; an edit naming nothing the layout holds, or changing nothing, returns the same layout. */
const apply = (layout: Layout, edit: RailEdit): Layout => {
  return Match.valueTags(edit, {
    Fold: edit => {
      const side = sideOf(layout, edit.onto)
      if (side === undefined) return layout
      const to =
        edit.index === undefined ? { _tag: 'Folder' as const, side, onto: edit.onto } : { _tag: 'Folder' as const, side, onto: edit.onto, index: edit.index }
      return Layouts.movePanel(layout, { panel: edit.panel, to })
    },
    CreateFolder: edit => {
      const dock = Layouts.docksOf(layout)[edit.side]
      const members = (edit.panels ?? []).filter(panel => groupPanels(layout, edit.side).includes(panel))
      if (dock.group === null) return layout
      const lifted = members.reduce(
        (next, panel) => ({ ...next, docks: { ...Layouts.docksOf(next), [edit.side]: Rail.withoutPanel(Layouts.docksOf(next)[edit.side], panel) } }),
        layout,
      )
      const folder = { id: `f${layout.seq}`, name: edit.name.trim(), panels: members }
      const created = withFolders({ ...lifted, seq: layout.seq + 1 }, edit.side, [...Rail.foldersOf(Layouts.docksOf(lifted)[edit.side]), folder])
      // Its members side by side, where the earliest of them was.
      const order = groupPanels(created, edit.side)
      const at = members.length === 0 ? order.length : order.findIndex(panel => members.includes(panel))
      const others = (panels: ReadonlyArray<string>) => panels.filter(panel => !members.includes(panel))
      return withOrder(created, edit.side, [...others(order.slice(0, at)), ...members, ...others(order.slice(at))])
    },
    RenameFolder: edit => {
      const side = sideOf(layout, edit.folder)
      if (side === undefined) return layout
      const folders = Rail.foldersOf(Layouts.docksOf(layout)[side])
      const name = edit.name.trim()
      if (folders.find(folder => folder.id === edit.folder)?.name === name) return layout
      return withFolders(
        layout,
        side,
        folders.map(folder => (folder.id === edit.folder ? { ...folder, name } : folder)),
      )
    },
    SetFolderIcon: edit => {
      const side = sideOf(layout, edit.folder)
      if (side === undefined) return layout
      const folders = Rail.foldersOf(Layouts.docksOf(layout)[side])
      if (folders.find(folder => folder.id === edit.folder)?.icon === edit.icon) return layout
      return withFolders(
        layout,
        side,
        folders.map(folder => {
          if (folder.id !== edit.folder) return folder
          const { icon: _icon, ...rest } = folder
          return edit.icon === undefined ? rest : { ...rest, icon: edit.icon }
        }),
      )
    },
    DeleteFolder: edit => {
      const side = sideOf(layout, edit.folder)
      if (side === undefined) return layout
      return withFolders(
        layout,
        side,
        Rail.foldersOf(Layouts.docksOf(layout)[side]).filter(folder => folder.id !== edit.folder),
      )
    },
    RemoveFromFolder: edit => removeFromFolder(layout, edit.panel),
    Reorder: edit => reorder(layout, edit),
    SetHidden: edit => {
      const side = sideOf(layout, edit.panel)
      if (side === undefined) return layout
      const dock = Layouts.docksOf(layout)[side]
      const hidden = Rail.hiddenOf(dock)
      if (hidden.includes(edit.panel) === edit.hidden) return layout
      const next = edit.hidden ? [...hidden, edit.panel] : hidden.filter(panel => panel !== edit.panel)
      return { ...layout, docks: { ...Layouts.docksOf(layout), [side]: Rail.withRail(dock, { folders: Rail.foldersOf(dock), hidden: next }) } }
    },
    SetSection: edit => setSection(layout, edit),
    Reset: edit => {
      const dock = Layouts.docksOf(layout)[edit.side]
      if (dock.folders === undefined && dock.hidden === undefined && dock.foot === undefined && dock.lifted === undefined) return layout
      const reset = Rail.withSections(Rail.withRail(dock, { folders: [], hidden: [] }), { foot: [], lifted: [] })
      return { ...layout, docks: { ...Layouts.docksOf(layout), [edit.side]: reset } }
    },
  })
}

/** The HTML drag data type of a host's foot launcher, so either rail section takes it (`LayoutViewInputs.railTop`). */
const launcherDrag = 'application/x-notrecode-rail-launcher'

/** The rail edits and what a rail draws: pure, each returns a valid layout, the same object for a no-op. */
export class Rails {
  static readonly launcherDrag = launcherDrag
  static readonly entries = entries
  static readonly sideOf = sideOf
  static readonly apply = apply
}
