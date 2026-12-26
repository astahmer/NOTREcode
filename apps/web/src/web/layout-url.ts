import type { Layout, LayoutDocument, Panel } from '@notrecode/docklayout'
import { Layouts } from '@notrecode/runtime-contracts/layout'
import type { PageUrlState, UrlPatch } from './url-state.ts'

type Group = Layout['groups'][string]

/** The thread a thread panel shows (`''` is the new-thread page). */
const threadOf = (panel: Pick<Panel, 'params'>): string => {
  const threadId = panel.params['threadId']
  return typeof threadId === 'string' ? threadId : ''
}

const groupOf = (layout: Layout, panelId: string) => Object.values(layout.groups).find(group => group.panels.includes(panelId))

/** Shows a panel in its own group and focuses that group, so a link lands on the tab it names. */
const focusPanel = (document: LayoutDocument, panelId: string): LayoutDocument => {
  const group = groupOf(document.layout, panelId)
  if (group === undefined) return document
  return {
    ...document,
    layout: { ...document.layout, active: group.id, groups: { ...document.layout.groups, [group.id]: { ...group, active: panelId } } },
  }
}

/**
 * Opens a tab the layout has none of in `group`, minting its id from the layout's own sequence, so the operations that
 * follow (moving, closing) see one ordinary layout.
 */
const openTab = (document: LayoutDocument, options: { readonly group: Group; readonly kind: string; readonly params: Panel['params'] }) => {
  const layout = document.layout
  const group = options.group
  const panelId = `p${layout.seq}`
  const panel: Panel = { id: panelId, kind: options.kind, params: options.params }
  const panels: Group['panels'] = [...group.panels, panelId]
  return {
    panel: panelId,
    document: {
      ...document,
      layout: {
        ...layout,
        active: group.id,
        groups: { ...layout.groups, [group.id]: { ...group, panels, active: panelId } },
        panels: { ...layout.panels, [panelId]: panel },
        seq: layout.seq + 1,
      },
    },
  }
}

/** Opens a tab in a main area whose last tab was closed: a new group there, never a side area's. */
const openAlone = (document: LayoutDocument, options: { readonly kind: string; readonly params: Panel['params'] }): LayoutDocument => ({
  ...document,
  layout: Layouts.openPanel(document.layout, { ...options, to: { _tag: 'Root', edge: 'right' } }),
})

/** A thread opens beside the focused tab, else beside the tab its link's `panel` hint names. */
const threadGroup = (layout: Layout, nearPanelId: string): Group | undefined => {
  const focused = layout.active === null ? undefined : layout.groups[layout.active]
  const near = nearPanelId === '' ? undefined : groupOf(layout, nearPanelId)
  return focused ?? near ?? Object.values(layout.groups)[0]
}

/** A view opens in the main area — the focused group when it is a main one — never in a side area's rail. */
const viewGroup = (layout: Layout): Group | undefined => {
  const main = Layouts.mainGroups(layout)
  const focused = layout.active !== null && main.includes(layout.active) ? layout.active : main[0]
  return focused === undefined ? threadGroup(layout, '') : layout.groups[focused]
}

/**
 * A link's state applied to a restored layout: `thread` focuses a tab already showing that thread — the duplicate its
 * `panel` hint names when the thread is open more than once — or opens one for it, unless `panel` and `view` name a tab
 * that belongs to that thread, which then stays in front. With no thread, `panel` focuses a named tab
 * (a shared link's hint, since panel ids are per device) as long as its kind agrees with `view`; otherwise `view` is
 * the kind it lands on, opened in the main area when this layout has no tab of it. A returned document is a copy; the
 * same document comes back untouched when the URL names none of them.
 */
export const applyThreadUrl = (
  document: LayoutDocument,
  url: Pick<PageUrlState, 'thread' | 'panel' | 'view'>,
  /** `reuseBlank`: the thread takes a blank New thread tab instead of opening beside it (a guest page, which cannot start one). */
  options: { readonly reuseBlank?: boolean } = {},
): LayoutDocument => {
  const threadId = url.thread
  const panelId = url.panel
  const view = url.view
  if (threadId === '' && panelId === '' && view === '') return document
  if (threadId !== '') {
    // The panel this very link was written from: a file opened from its thread names both. It stands only when this
    // device's tab agrees on the kind and on the thread, so a reload keeps it in front and a stranger's id never does.
    const beside = document.layout.panels[panelId]
    if (beside !== undefined && beside.kind !== 'thread' && beside.kind === view && threadOf(beside) === threadId) return focusPanel(document, beside.id)
    const open = Object.values(document.layout.panels).filter(panel => panel.kind === 'thread' && threadOf(panel) === threadId)
    const hinted = open.find(panel => panel.id === panelId) ?? open[0]
    if (hinted !== undefined) return focusPanel(document, hinted.id)
    const blank =
      options.reuseBlank === true ? Object.values(document.layout.panels).find(panel => panel.kind === 'thread' && threadOf(panel) === '') : undefined
    if (blank !== undefined)
      return focusPanel(
        { ...document, layout: { ...document.layout, panels: { ...document.layout.panels, [blank.id]: { ...blank, params: { ...blank.params, threadId } } } } },
        blank.id,
      )
    if (document.layout.root === null) return openAlone(document, { kind: 'thread', params: { threadId } })
    const group = threadGroup(document.layout, panelId)
    if (group === undefined) return document
    const opened = openTab(document, { group, kind: 'thread', params: { threadId } })
    return focusPanel(opened.document, opened.panel)
  }
  const named = document.layout.panels[panelId]
  // A thread tab carries no `view`, so the panel id is all such a link can name; any other panel id is the sender's
  // device-specific guess and only stands when this device's tab of that id is the kind the link names.
  if (named !== undefined && (view === '' || named.kind === 'thread' || named.kind === view)) return focusPanel(document, named.id)
  if (view === '' || view === 'thread') return document
  const kindred = Object.values(document.layout.panels).find(panel => panel.kind === view)
  if (kindred !== undefined) return focusPanel(document, kindred.id)
  // A view this device has no tab of opens, as a Linear link opens its view wherever the receiver left off; a kind no
  // plugin registers draws the layout's own "no plugin provides" notice in that tab instead of vanishing.
  if (document.layout.root === null) return openAlone(document, { kind: view, params: {} })
  const group = viewGroup(document.layout)
  if (group === undefined) return document
  const opened = openTab(document, { group, kind: view, params: {} })
  return focusPanel(opened.document, opened.panel)
}

/**
 * The address-bar patch that hands a link's panel settings (`p.<plugin>.<panel id>.<name>`) to the panel the link landed
 * on. The id is the sender's: here it may be another panel's, which would keep the panel meant from ever reading them
 * (`PanelUrl.open` takes over only what no panel here is named by). What the link carries under the landed id is the
 * sender's other panel's, so it goes. Empty when the ids agree, or when the link landed on another kind than it names.
 */
export const landedSettings = (landed: LayoutDocument, url: Pick<PageUrlState, 'panel' | 'view'>, search: string): UrlPatch => {
  const { active, groups, panels } = landed.layout
  const to = panels[(active === null ? undefined : groups[active]?.active) ?? '']
  if (to === undefined || url.panel === '' || to.id === url.panel || to.kind !== (url.view === '' ? 'thread' : url.view)) return {}
  const carried = [...new URLSearchParams(search)].flatMap(([name, value]) => {
    const [prefix, plugin, id, ...field] = name.split('.')
    return prefix === 'p' && plugin !== undefined && field.length > 0 ? [{ name, value, plugin, id, field: field.join('.') }] : []
  })
  const sent = carried.filter(({ id }) => id === url.panel)
  if (sent.length === 0) return {}
  return Object.fromEntries([
    ...[...sent, ...carried.filter(({ id }) => id === to.id)].map(({ name }) => [name, null] as const),
    ...sent.map(({ plugin, field, value }) => [`p.${plugin}.${to.id}.${field}`, value] as const),
  ])
}
