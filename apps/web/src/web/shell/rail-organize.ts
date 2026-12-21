import { Component } from '@effect/ui'
import type { Html } from '@effect/ui/html'
import { Layouts, type Panel, Rails } from '@notrecode/runtime-contracts/layout'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { css } from '@notrecode/design/css'
import type { ShellRegistry } from './shell-layout.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import type { RailRow } from './rail-organize-view.ts'
import { RailFolderIcons } from './rail-folder-icons.ts'

/** The Organize rail panel's list and its edits load with the panel: the page's entry carries only this. */
const RailOrganizeChild = Component.lazy('RailOrganize', () => import('./rail-organize-view.ts').then(module => module.RailOrganizeView))

/**
 * Why a panel cannot open: no plugin registers its kind any more (owner round 31, r31-img3). Only once the plugins' UI
 * loaded, since a plugin's kinds arrive with it; `undefined` when it can open.
 */
const unavailable = (model: ShellModel, registry: ShellRegistry, panel: Panel): string | undefined =>
  model.pluginsLoaded && registry.kind(panel.kind) === undefined ? `No plugin provides ${panel.kind} panels any more` : undefined

type Side = 'left' | 'right'

/**
 * One rail as Organize rail lists it: each item in rail order, hidden ones included, a folder's views under it, then
 * the views kept in the rail's foot (its Bottom group, VS Code's Accounts and Manage) in their foot order.
 */
const rowsOf = (model: ShellModel, registry: ShellRegistry, title: (panel: Panel) => string, side: Side): ReadonlyArray<RailRow> => {
  const layout = model.panels.layout
  const dock = Layouts.docksOf(layout)[side]
  const hidden = dock.hidden ?? []
  const foot = dock.foot ?? []
  const view = (id: string, folder: string, index: number, section: RailRow['section'] = 'top'): ReadonlyArray<RailRow> => {
    const panel = layout.panels[id]
    if (panel === undefined) return []
    const reason = unavailable(model, registry, panel) ?? ''
    return [
      {
        key: id,
        kind: 'view',
        title: title(panel),
        icon: registry.kind(panel.kind)?.icon ?? iconMasks.tab,
        hidden: hidden.includes(id),
        folder,
        index,
        unavailable: reason,
        section,
      },
    ]
  }
  const top = Rails.entries(layout, { side, hidden: 'keep' }).flatMap((entry, index): ReadonlyArray<RailRow> => {
    if (entry._tag === 'Panel') return foot.includes(entry.panel) ? [] : view(entry.panel, '', index)
    const members = entry.folder.panels.flatMap(id => view(id, entry.folder.id, index))
    const first = members[0]
    const name = entry.folder.name !== '' ? entry.folder.name : (first?.title ?? 'Folder')
    const icon = RailFolderIcons.all.find(each => each.name === entry.folder.icon)?.icon ?? iconMasks.folder
    return [{ key: entry.folder.id, kind: 'folder', title: name, icon, hidden: false, folder: '', index, unavailable: '', section: 'top' }, ...members]
  })
  return [...top, ...foot.flatMap((id, index) => view(id, '', index, 'foot'))]
}

/**
 * One rail's props: its rows, whether its sidebar shows (folded, only its rail draws), and whether Reset to default has
 * anything to undo (a rail at its default disables it).
 */
const propsOf = (model: ShellModel, registry: ShellRegistry, title: (panel: Panel) => string, side: Side = 'left') => {
  const layout = model.panels.layout
  return {
    side,
    rows: rowsOf(model, registry, title, side),
    shown: !Layouts.docksOf(layout)[side].collapsed,
    resettable: Rails.apply(layout, { _tag: 'Reset', side }) !== layout,
  }
}

// Side by side once both lists fit their 640 px page, as VS Code's Customize Layout sets its two side bars; one column below.
const columns = css.class({ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(min(100%, 420px), 1fr))', alignItems: 'start' })

/** Both rails, left then right (VS Code's Customize Layout lists the primary and the secondary side bar together). */
const view = (h: Html.H<ShellMessage>, model: ShellModel, options: { readonly registry: ShellRegistry; readonly title: (panel: Panel) => string }) =>
  h.div.class(columns).children(
    ...(['left', 'right'] as const).map(side =>
      RailOrganizeChild(h, {
        key: `rail-organize-${side}`,
        props: propsOf(model, options.registry, options.title, side),
        onEmit: event => ShellMessage.PressedCommand({ command: event.command }),
      }),
    ),
  )

/** The Organize rail panel: its rows, read from the layout, and the lazily loaded list that edits them. */
export class RailOrganize {
  static readonly propsOf = propsOf
  static readonly unavailable = unavailable
  static readonly view = view
}
