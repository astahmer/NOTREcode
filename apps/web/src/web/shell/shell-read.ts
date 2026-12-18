import { type Layout, Layouts, type Panel } from '@notrecode/docklayout/tree'
import { ContextColumnBounds } from '@notrecode/web-plugin/context-column'
import type { PageUrlState } from '../url-state.ts'
import type { ContextColumnPlace, ContextColumnState } from './context-column-state.ts'
import type { ThreadPanelModel } from '@notrecode/threads/web/thread-panel-part'
import type { ShellModel } from './shell-model.ts'
import { ShellLayout, type ShellRegistry, shellKinds } from './shell-layout.ts'

/** What the shell's update, subscriptions and view read from its Model, in one place. */

/** The active tab of the focused group. */
const focusedPanel = (layout: Layout): Panel | undefined => {
  const group = layout.active === null ? undefined : layout.groups[layout.active]
  return group === undefined ? undefined : layout.panels[group.active]
}

/**
 * The panel kinds on screen: the focused tab's, then each side dock's shown view unless the dock is folded (what the rail
 * marks selected), each once. The project's apps mark theirs from it (VP8).
 */
const shownKinds = (model: Pick<ShellModel, 'panels'>): ReadonlyArray<string> => {
  const layout = model.panels.layout
  const docked = (['left', 'right'] as const).flatMap(side =>
    Layouts.docksOf(layout)[side].collapsed
      ? []
      : Layouts.dockGroups(layout, side).flatMap(id => {
          const group = layout.groups[id]
          const panel = group === undefined ? undefined : layout.panels[group.active]
          return panel === undefined ? [] : [panel.kind]
        }),
  )
  const focused = focusedPanel(layout)
  return [...new Set([...(focused === undefined ? [] : [focused.kind]), ...docked])]
}

const threadPanelsOf = (layout: Layout): ReadonlyArray<Panel> => Object.values(layout.panels).filter(panel => panel.kind === shellKinds.thread)

/** The panel the chrome acts on, if any thread tab is open. */
const currentThread = (model: ShellModel): ThreadPanelModel | undefined => model.threads[model.currentPanel]

const currentThreadId = (model: ShellModel): string => currentThread(model)?.threadView.threadId ?? ''

/** A selector inside the current thread panel: every panel draws the same ids (the composer is `#message-draft`). */
const inCurrent = (model: ShellModel, selector: string): string => (model.currentPanel === '' ? selector : `[data-wb-body="${model.currentPanel}"] ${selector}`)

const openThreadIdsOf = (model: ShellModel): ReadonlyArray<string> =>
  Object.values(model.threads).flatMap(item => (item.threadView.threadId === '' ? [] : [item.threadView.threadId]))

/**
 * Why the live thread panels no longer match the layout (a tab opened, closed, retargeted, or another thread tab
 * focused), as a key that changes with the layout; `''` when they match.
 */
const threadSyncDue = (model: ShellModel): string => {
  const panels = threadPanelsOf(model.panels.layout)
  const focused = focusedPanel(model.panels.layout)
  const stale =
    panels.length !== Object.keys(model.threadSync).length ||
    panels.some(panel => model.threadSync[panel.id] !== ShellLayout.threadOf(panel) || model.threads[panel.id] === undefined) ||
    (focused?.kind === shellKinds.thread && focused.id !== model.currentPanel)
  return stale ? panels.map(panel => `${panel.id}=${ShellLayout.threadOf(panel)}`).join(',') + `@${focused?.id ?? ''}` : ''
}

/**
 * A thread tab's live title. The list comes first: a rename changes it at once, while the live panel only learns the
 * title when its own thread is reloaded (QA #14 kept the old title). Else the panel's, then the tab's.
 */
const panelTitle = (model: ShellModel, panel: Panel): string | undefined => {
  if (panel.kind !== shellKinds.thread) return undefined
  const threadId = ShellLayout.threadOf(panel)
  if (threadId === '') return 'New thread'
  const listed = model.threadTitles.find(thread => thread.threadId === threadId)?.title
  if (listed !== undefined) return listed
  const shown = model.threads[panel.id]?.threadView
  if (shown !== undefined && shown.threadId === threadId && shown.title !== '') return shown.title
  return panel.title
}

/** Whether Settings is showing: its dialog, the layout tab it became ("Open as tab"), or the section a boot address restores. */
const settingsShowing = (model: ShellModel): boolean =>
  model.settings.isOpen ||
  model.settingsOpening ||
  model.settingsRestoring ||
  Object.values(model.panels.layout.panels).some(panel => panel.kind === shellKinds.settings)

/**
 * The panels on screen: each group's active tab, minus a collapsed dock's or bottom dock's, and only the maximized
 * group over the tree while one is.
 */
const visiblePanels = (layout: Layout): ReadonlyArray<Panel> => {
  const docks = [layout.docks?.left, layout.docks?.right].flatMap(dock =>
    dock === undefined ? [] : [{ collapsed: dock.collapsed, groups: [dock.group, dock.stack?.group ?? null] }],
  )
  if (layout.bottom !== undefined) docks.push({ collapsed: layout.bottom.collapsed, groups: [layout.bottom.group, null] })
  const docked = new Set(docks.flatMap(dock => dock.groups.filter(group => group !== null)))
  const hidden = new Set(docks.flatMap(dock => (dock.collapsed ? dock.groups.filter(group => group !== null) : [])))
  return Object.values(layout.groups).flatMap(group => {
    if (hidden.has(group.id)) return []
    if (layout.maximized !== null && group.id !== layout.maximized && !docked.has(group.id)) return []
    const panel = layout.panels[group.active]
    return panel === undefined ? [] : [panel]
  })
}

const visibleKinds = (layout: Layout): ReadonlyArray<string> => [...new Set(visiblePanels(layout).map(panel => panel.kind))].sort()

/**
 * The thread the chrome acts on, while its tab is on screen. The panels that follow a thread (VCS, terminal) keep the
 * last one (`currentThread`), but the palette's This thread rows act only on a thread the person can see (owner round
 * 28: Land this thread offered over Settings, with no thread in view).
 */
const threadOnScreen = (model: ShellModel): ThreadPanelModel | undefined =>
  visiblePanels(model.panels.layout).some(panel => panel.id === model.currentPanel) ? currentThread(model) : undefined

/** Whether Settings is on screen: its dialog, or its tab active in a group that shows. */
const settingsOnScreen = (model: ShellModel): boolean =>
  model.settings.isOpen || model.settingsOpening || model.settingsRestoring || visibleKinds(model.panels.layout).includes(shellKinds.settings)

/** The place the page shows: the focused thread and tab (with its kind), and the Settings section (`''` when shut). */
export type Place = Pick<PageUrlState, 'thread' | 'panel' | 'view' | 'settings'>

/**
 * The focused thread and panel as the model holds them: a thread a panel just created lives in its view before the
 * layout's params catch up, so the view is the truth here and the params are the fallback.
 */
const focusedUrlState = (model: ShellModel): Pick<PageUrlState, 'thread' | 'panel' | 'view'> => {
  const focused = focusedPanel(model.panels.layout)
  if (focused === undefined) return { thread: '', panel: '', view: '' }
  return { thread: model.threads[focused.id]?.threadView.threadId || ShellLayout.threadOf(focused), panel: focused.id, view: focused.kind }
}

const placeOf = (model: ShellModel): Place => ({ ...focusedUrlState(model), settings: settingsOnScreen(model) ? model.settingsTab : '' })

/** The views a layout can hide, for `PageUrl.scope`: Settings and every registered panel kind. */
const scopedOwners = (registry: Pick<ShellRegistry, 'kinds'>): ReadonlyArray<string> => [shellKinds.settings, ...registry.kinds().map(kind => kind.id)]

/** The views on screen for `PageUrl.scope`: the visible panels' kinds, and Settings while its dialog shows. */
const showingOf = (model: ShellModel): ReadonlyArray<string> => {
  const kinds = visibleKinds(model.panels.layout)
  return settingsOnScreen(model) && !kinds.includes(shellKinds.settings) ? [...kinds, shellKinds.settings] : kinds
}

/**
 * The context column's place, from this device's fold alone and never from what its cards answered: the panel draws the box
 * it names on the first paint, so a card arriving half a second later leaves the conversation where it was. `null` is "as
 * the pane's width says", and a narrow pane draws the strip above the composer instead.
 */
const contextColumnPlace = (state: ContextColumnState): ContextColumnPlace => (state.open === false ? 'folded' : 'column')

/** The column's width on this device, in px: what it was dragged to, else the default. */
const contextColumnWidthOf = (state: ContextColumnState): number => state.width ?? ContextColumnBounds.initial

/** What the shell's update, subscriptions and view read from its Model. */
export class ShellRead {
  static readonly focusedPanel = focusedPanel
  static readonly shownKinds = shownKinds
  static readonly threadPanelsOf = threadPanelsOf
  static readonly currentThread = currentThread
  static readonly currentThreadId = currentThreadId
  static readonly inCurrent = inCurrent
  static readonly openThreadIdsOf = openThreadIdsOf
  static readonly threadSyncDue = threadSyncDue
  static readonly panelTitle = panelTitle
  static readonly settingsShowing = settingsShowing
  static readonly focusedUrlState = focusedUrlState
  static readonly placeOf = placeOf
  static readonly threadOnScreen = threadOnScreen
  static readonly showingOf = showingOf
  static readonly scopedOwners = scopedOwners
  static readonly contextColumnPlace = contextColumnPlace
  static readonly contextColumnWidth = contextColumnWidthOf
}
