import type { Dock, PanelId, RailFolder } from './schema.ts'

/**
 * A dock's rail as folders over its tab order: the dock's own data, read and edited without the layout around it, so
 * the layout operations (`ops.ts`) keep folders tidy as tabs leave and the rail edits (`rail-ops.ts`) stay small.
 */

/** One thing the rail draws: a tab of the dock's group, or a folder at its first drawn member's place. */
export type RailEntry = { readonly _tag: 'Panel'; readonly panel: PanelId } | { readonly _tag: 'Folder'; readonly folder: RailFolder }

const foldersOf = (dock: Dock): ReadonlyArray<RailFolder> => dock.folders ?? []
const hiddenOf = (dock: Dock): ReadonlyArray<PanelId> => dock.hidden ?? []
const footOf = (dock: Dock): ReadonlyArray<PanelId> => dock.foot ?? []
const liftedOf = (dock: Dock): ReadonlyArray<string> => dock.lifted ?? []

/** `list` with `item` at `index` (its end when omitted), or without it. */
const placedIn = (list: ReadonlyArray<string>, item: string, place: { readonly in: boolean; readonly index?: number | undefined }): ReadonlyArray<string> => {
  const others = list.filter(each => each !== item)
  if (!place.in) return others
  const at = Math.min(place.index ?? others.length, others.length)
  return [...others.slice(0, at), item, ...others.slice(at)]
}

/** The dock with these views in its rail's foot and these host items lifted to its top; an empty list is omitted. */
const withSections = (dock: Dock, sections: { readonly foot: ReadonlyArray<PanelId>; readonly lifted: ReadonlyArray<string> }): Dock => {
  const { foot: _foot, lifted: _lifted, ...rest } = dock
  if (sections.foot.length === 0 && sections.lifted.length === 0) return rest
  if (sections.foot.length === 0) return { ...rest, lifted: sections.lifted }
  if (sections.lifted.length === 0) return { ...rest, foot: sections.foot }
  return { ...rest, foot: sections.foot, lifted: sections.lifted }
}

const folderOf = (dock: Dock, panel: PanelId): RailFolder | undefined => foldersOf(dock).find(folder => folder.panels.includes(panel))

/** The dock with these folders and hidden tabs; an empty list is omitted, so a dock with neither keeps its old shape. */
const withRail = (dock: Dock, rail: { readonly folders: ReadonlyArray<RailFolder>; readonly hidden: ReadonlyArray<PanelId> }): Dock => {
  const { folders: _folders, hidden: _hidden, ...rest } = dock
  if (rail.folders.length === 0 && rail.hidden.length === 0) return rest
  if (rail.folders.length === 0) return { ...rest, hidden: rail.hidden }
  if (rail.hidden.length === 0) return { ...rest, folders: rail.folders }
  return { ...rest, folders: rail.folders, hidden: rail.hidden }
}

/**
 * A tab leaving the rail (closed, moved away, dragged out of its folder): it leaves its folder and the hidden list, and
 * a folder left with one view or none dissolves (iOS), its last view standing alone where the folder was.
 */
const withoutPanel = (dock: Dock, panel: PanelId): Dock => {
  const folder = folderOf(dock, panel)
  const hidden = hiddenOf(dock)
  const footed = footOf(dock).includes(panel) ? withSections(dock, { foot: footOf(dock).filter(id => id !== panel), lifted: liftedOf(dock) }) : dock
  if (folder === undefined && !hidden.includes(panel)) return footed
  const folders = foldersOf(dock).flatMap(each => {
    if (each !== folder) return [each]
    const panels = each.panels.filter(id => id !== panel)
    return panels.length <= 1 ? [] : [{ ...each, panels }]
  })
  return withRail(footed, { folders, hidden: hidden.filter(id => id !== panel) })
}

/**
 * What the rail draws, top to bottom: each tab in the group's order, a folder at its first member's place, then the
 * folders with no member yet (a New folder waiting for drops). `hidden: 'skip'` leaves hidden tabs out, as the rail
 * does; Organize rail lists them.
 */
const entries = (dock: Dock, order: ReadonlyArray<PanelId>, options: { readonly hidden: 'skip' | 'keep' }): ReadonlyArray<RailEntry> => {
  // The rail's top skips what it hides and what sits in its foot; Organize rail (`keep`) lists everything.
  const hidden = options.hidden === 'skip' ? [...hiddenOf(dock), ...footOf(dock)] : []
  const placed = new Set<string>()
  const drawn: Array<RailEntry> = []
  for (const panel of order) {
    if (hidden.includes(panel)) continue
    const folder = folderOf(dock, panel)
    if (folder === undefined) drawn.push({ _tag: 'Panel', panel })
    else if (!placed.has(folder.id)) {
      placed.add(folder.id)
      drawn.push({ _tag: 'Folder', folder })
    }
  }
  const waiting = foldersOf(dock).filter(folder => !placed.has(folder.id) && !folder.panels.some(panel => order.includes(panel) && !hidden.includes(panel)))
  return [...drawn, ...waiting.map(folder => ({ _tag: 'Folder' as const, folder }))]
}

/** The tab order entries listed with `hidden: 'keep'` stand for: a folder's members side by side where its tile is. */
const orderOf = (drawn: ReadonlyArray<RailEntry>, order: ReadonlyArray<PanelId>): ReadonlyArray<PanelId> =>
  drawn.flatMap(entry => (entry._tag === 'Panel' ? [entry.panel] : entry.folder.panels.filter(panel => order.includes(panel))))

/** Reading and editing one dock's rail: folders over its tab order and the tabs it hides. */
export class Rail {
  static readonly foldersOf = foldersOf
  static readonly hiddenOf = hiddenOf
  static readonly footOf = footOf
  static readonly liftedOf = liftedOf
  static readonly withSections = withSections
  static readonly placedIn = placedIn
  static readonly folderOf = folderOf
  static readonly withRail = withRail
  static readonly withoutPanel = withoutPanel
  static readonly entries = entries
  static readonly orderOf = orderOf
}
