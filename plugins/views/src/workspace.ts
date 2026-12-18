import type { LayoutDocument } from '@notrecode/docklayout/tree'
import type { View, ViewColor, Workspace } from './contracts.ts'

/**
 * The workspace's own rules as pure functions over the decoded value: the plugin reads the stored row, applies one of
 * these and writes the result, so each rule is tested without a database.
 */

const mainColor = '#3b82f6'

/** The colours a new view takes in turn, the first one no view uses yet (Arc's space colours, the B4 mockup's). */
const named: ReadonlyArray<{ readonly name: string; readonly hex: ViewColor }> = [
  { name: 'Blue', hex: mainColor },
  { name: 'Amber', hex: '#f59e0b' },
  { name: 'Green', hex: '#10b981' },
  { name: 'Pink', hex: '#ec4899' },
  { name: 'Violet', hex: '#8b5cf6' },
  { name: 'Red', hex: '#ef4444' },
  { name: 'Teal', hex: '#14b8a6' },
  { name: 'Yellow', hex: '#eab308' },
]
const palette = named.map(color => color.hex)

/** The implicit view of an installation that never turned views on: today's single layout, never arranged here yet. */
const mainView: View = { id: 'main', name: 'Main', color: mainColor, projects: [], layout: null, projectScope: false }

const initial = (): Workspace => ({ enabled: false, active: mainView.id, list: [mainView], parked: [] })

const all = (workspace: Workspace) => [...workspace.list, ...workspace.parked]

/** The view the screen shows: the Schema guarantees it is listed. */
const active = (workspace: Workspace): View => workspace.list.find(view => view.id === workspace.active) ?? workspace.list[0] ?? mainView

const find = (workspace: Workspace, id: string) => all(workspace).find(view => view.id === id)

/** The workspace with `view` in place of the view of the same id, listed or parked. */
const replace = (workspace: Workspace, view: View): Workspace => ({
  ...workspace,
  list: workspace.list.map(each => (each.id === view.id ? view : each)),
  parked: workspace.parked.map(each => (each.id === view.id ? view : each)),
})

/** An id from the name (`Client work` → `client-work`), numbered when another view has it. */
const mintId = (workspace: Workspace, name: string) => {
  const base =
    name
      .toLowerCase()
      .replace(/[^a-z0-9]+/gu, '-')
      .replace(/^-|-$/gu, '')
      .slice(0, 40) || 'view'
  const taken = new Set(all(workspace).map(view => view.id))
  if (!taken.has(base)) return base
  let n = 2
  while (taken.has(`${base}-${n}`)) n += 1
  return `${base}-${n}`
}

const nextColor = (workspace: Workspace): ViewColor => {
  const used = new Set(all(workspace).map(view => view.color.toLowerCase()))
  return palette.find(color => !used.has(color)) ?? palette[all(workspace).length % palette.length] ?? mainColor
}

/**
 * The view with its layout carrying its project scope: the bubbles read `projectScope` from the layout (VP4), so a view
 * created or updated with `projectScope` writes it there too. A view never arranged yet has no layout to carry it.
 */
const withScope = (view: View): View =>
  view.layout === null || (view.layout.layout.projectScope ?? false) === view.projectScope
    ? view
    : { ...view, layout: { ...view.layout, layout: { ...view.layout.layout, projectScope: view.projectScope } } }

const newView = (
  workspace: Workspace,
  input: {
    readonly name: string
    readonly color?: ViewColor
    readonly projects?: ReadonlyArray<string>
    readonly layout?: LayoutDocument
    readonly projectScope?: boolean
  },
): View => {
  // A copy of the active view's arrangement, as a new browser window opens on the one in front, its project scope with it.
  const layout = input.layout ?? active(workspace).layout
  return withScope({
    id: mintId(workspace, input.name),
    name: input.name,
    color: input.color ?? nextColor(workspace),
    projects: input.projects ?? [],
    layout,
    projectScope: input.projectScope ?? layout?.layout.projectScope ?? false,
  })
}

/** Without the view `id`; removing the active one shows the view listed before it (or the next). */
const without = (workspace: Workspace, id: string): Workspace => {
  const index = workspace.list.findIndex(view => view.id === id)
  const list = workspace.list.filter(view => view.id !== id)
  const parked = workspace.parked.filter(view => view.id !== id)
  const shown = workspace.active === id ? (list[Math.max(0, index - 1)] ?? list[0])?.id : workspace.active
  return { ...workspace, list, parked, active: shown ?? workspace.active }
}

/** With the listed view `id` at position `to`, clamped to the list (only the order changes). */
const moved = (workspace: Workspace, id: string, to: number): Workspace => {
  const view = workspace.list.find(each => each.id === id)
  if (view === undefined) return workspace
  const rest = workspace.list.filter(each => each.id !== id)
  const at = Math.min(Math.max(to, 0), rest.length)
  return { ...workspace, list: [...rest.slice(0, at), view, ...rest.slice(at)] }
}

/** Views off (VP6): the active view alone is listed, every other one parked as it is. */
const parked = (workspace: Workspace): Workspace => ({
  enabled: false,
  active: workspace.active,
  list: [active(workspace)],
  parked: [...workspace.list.filter(view => view.id !== workspace.active), ...workspace.parked],
})

/** Views on again: the parked views come back unchanged, in the order they were listed before (`order`), new ones after. */
const restored = (workspace: Workspace, order: ReadonlyArray<string>): Workspace => {
  const views = all(workspace)
  const rank = (view: View) => {
    const at = order.indexOf(view.id)
    return at === -1 ? order.length + views.indexOf(view) : at
  }
  return { enabled: true, active: workspace.active, list: views.toSorted((a, b) => rank(a) - rank(b)), parked: [] }
}

export class Workspaces {
  /** The colours the view bar offers, by name. */
  static readonly palette = named
  static readonly initial = initial
  static readonly active = active
  static readonly withScope = withScope
  static readonly find = find
  static readonly replace = replace
  static readonly newView = newView
  static readonly without = without
  static readonly moved = moved
  static readonly parked = parked
  static readonly restored = restored
}
