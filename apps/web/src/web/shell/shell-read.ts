import type { Layout, Panel } from '@notrecode/runtime-contracts/layout'
import { ContextColumnBounds } from '@notrecode/web-plugin/context-column'
import type { PageUrlState } from '../url-state.ts'
import type { ContextColumnPlace, ContextColumnState } from './context-column-state.ts'
import type { TabPreview } from '@notrecode/docklayout/ui/model'
import type { ThreadPanelModel } from '@notrecode/threads/web/thread-panel-part'
import type { ShellModel } from './shell-model.ts'
import { type OpenSideChat, SideChatColumnStore, SideChatKey, sideChatLabel, sideChatPlugin } from './side-chat-state.ts'
import { ShellLayout, type ShellRegistry, shellKinds } from './shell-layout.ts'

/** What the shell's update, subscriptions and view read from its Model, in one place. */

/** The active tab of the focused group. */
const focusedPanel = (layout: Layout): Panel | undefined => {
  const group = layout.active === null ? undefined : layout.groups[layout.active]
  return group === undefined ? undefined : layout.panels[group.active]
}

const threadPanelsOf = (layout: Layout): ReadonlyArray<Panel> => Object.values(layout.panels).filter(panel => panel.kind === shellKinds.thread)

/** One live thread view: a thread tab's own, or the side chat open beside it (`side`), under the key the model keeps it at. */
interface ThreadSlot {
  readonly key: string
  readonly panel: Panel
  readonly threadId: string
  readonly side: OpenSideChat | undefined
}

/** The live thread views the layout and the open side chats ask for: every thread tab, each followed by its side chat. */
const threadSlotsOf = (model: Pick<ShellModel, 'panels' | 'sideChats' | 'pluginsLoaded' | 'enabledPlugins'>): ReadonlyArray<ThreadSlot> => {
  // Until the plugins' UI loaded, `enabledPlugins` is empty because nothing is known: a restored side chat is drawn.
  const off = model.pluginsLoaded && !model.enabledPlugins.includes(sideChatPlugin)

  return threadPanelsOf(model.panels.layout).flatMap(panel => {
    const threadId = ShellLayout.threadOf(panel)
    const own: ThreadSlot = { key: panel.id, panel, threadId, side: undefined }
    const side = off || threadId === '' ? undefined : SideChatColumnStore.openOf(model.sideChats, threadId)

    return side === undefined ? [own] : [own, { key: SideChatKey.of(panel.id), panel, threadId: side.threadId, side }]
  })
}

/** The panel the chrome acts on, if any thread tab is open. */
const currentThread = (model: ShellModel): ThreadPanelModel | undefined => model.threads[model.currentPanel]

const currentThreadId = (model: ShellModel): string => currentThread(model)?.threadView.threadId ?? ''

/** The thread tab the chrome acts on: with the focus in a side chat, the tab it is drawn in. */
const currentTab = (model: Pick<ShellModel, 'currentPanel'>): string => SideChatKey.panel(model.currentPanel)

/**
 * The thread of the current tab. A side chat has no row and no folder of its own, so the thread list's selected row, the
 * step to the next thread and the views that follow the focus (VCS, terminal) keep naming the thread it belongs to.
 */
const tabThreadId = (model: ShellModel): string => model.threads[currentTab(model)]?.threadView.threadId ?? ''

/** The side chat drawn beside the thread of the tab `panel`, if one is open. */
const sideOf = (model: Pick<ShellModel, 'panels' | 'sideChats' | 'pluginsLoaded' | 'enabledPlugins'>, panel: string): OpenSideChat | undefined =>
  threadSlotsOf(model).find(slot => slot.panel.id === panel && slot.side !== undefined)?.side

/**
 * A selector inside the current thread panel: every panel draws the same ids (the composer is `#message-draft`). A side
 * chat's column sits in its thread's tab, and keeps the plain ids until the draw after the cursor left it: a tab's
 * selector never names what is in the column.
 */
const inCurrent = (model: ShellModel, selector: string): string => {
  if (model.currentPanel === '') return selector
  const own = SideChatKey.is(model.currentPanel) ? '' : ' [data-part="thread-main"]'
  return `[data-wb-body="${model.currentPanel}"]${own} ${selector}`
}

const openThreadIdsOf = (model: ShellModel): ReadonlyArray<string> =>
  Object.values(model.threads).flatMap(item => (item.threadView.threadId === '' ? [] : [item.threadView.threadId]))

/**
 * Why the live thread panels no longer match the layout (a tab or a side chat opened, closed, retargeted, or another
 * thread tab focused), as a key that changes with the layout; `''` when they match.
 */
const threadSyncDue = (model: ShellModel): string => {
  const slots = threadSlotsOf(model)
  const focused = focusedPanel(model.panels.layout)
  const stale =
    slots.length !== Object.keys(model.threadSync).length ||
    slots.some(slot => model.threadSync[slot.key] !== slot.threadId || model.threads[slot.key] === undefined) ||
    (focused?.kind === shellKinds.thread && focused.id !== currentTab(model))
  return stale ? slots.map(slot => `${slot.key}=${slot.threadId}`).join(',') + `@${focused?.id ?? ''}` : ''
}

/** The message the focused thread tab was opened for, once that tab shows its thread; `''` when there is none to show. */
const landingDue = (model: ShellModel): string => {
  const message = model.landings[model.currentPanel]
  const panel = model.panels.layout.panels[model.currentPanel]
  if (message === undefined || panel === undefined) return ''
  return threadOnScreen(model)?.threadView.threadId === ShellLayout.threadOf(panel) ? message : ''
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

/** A side chat's live title, as `panelTitle` reads a tab's: the list never holds it, so its own view comes first. */
const sideTitle = (model: ShellModel, side: OpenSideChat): string => {
  const shown = Object.values(model.threads).find(item => item.threadView.threadId === side.threadId)?.threadView.title

  return shown === undefined || shown === '' ? side.title : shown
}

/**
 * The side chats on screen that were asked something and still have no name of their own, each with how far it got: the
 * server names one by its first message, and no list tells the page. `''` when every one is named.
 */
const unnamedSides = (model: ShellModel): string =>
  model.sideChats.open
    .flatMap(side => {
      const view = Object.values(model.threads).find(item => item.threadView.threadId === side.threadId)?.threadView
      if (view === undefined || sideTitle(model, side) !== sideChatLabel) return []
      const last = view.messages.at(-1)?.seq ?? 0
      const posted = view.ownSend?.posted === true
      return posted || last > side.after ? [`${side.threadId}@${String(last)}${posted ? '+' : ''}`] : []
    })
    .join(',')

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

/** Whether a panel of the layout is covered: another tab of its group shows, or its dock is collapsed. A panel outside the layout is not. */
const panelCovered = (layout: Layout, id: string): boolean => layout.panels[id] !== undefined && !visiblePanels(layout).some(panel => panel.id === id)

const visibleKinds = (layout: Layout): ReadonlyArray<string> => [...new Set(visiblePanels(layout).map(panel => panel.kind))].sort()

/**
 * The thread the chrome acts on, while its tab is on screen. The panels that follow a thread (VCS, terminal) keep the
 * last one (`currentThread`), but the palette's This thread rows act only on a thread the person can see (owner round
 * 28: Land this thread offered over Settings, with no thread in view).
 */
const threadOnScreen = (model: ShellModel): ThreadPanelModel | undefined =>
  visiblePanels(model.panels.layout).some(panel => panel.id === currentTab(model)) ? currentThread(model) : undefined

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

/** A project path as a person names it: its folder (`notrecode` of `<home>/dev/notrecode`), `undefined` for none. */
const projectName = (project: string | null | undefined): string | undefined => {
  const name =
    project === null || project === undefined
      ? ''
      : (project
          .split('/')
          .filter(segment => segment !== '')
          .at(-1) ?? '')
  return name === '' ? undefined : name
}

/** The project a thread tab's thread is in, as its prefix and its preview name it (`threadProjects`). */
const tabProject = (model: ShellModel, panel: Panel): string | undefined => {
  if (panel.kind !== shellKinds.thread) return undefined
  const threadId = ShellLayout.threadOf(panel)
  return threadId === '' ? undefined : projectName(model.threadProjects[threadId])
}

/** A thread tab's live thread view, while the tab shows one: what its state and its last words are read from. */
const liveThread = (model: ShellModel, panel: Panel): ThreadPanelModel | undefined => {
  const item = panel.kind === shellKinds.thread ? model.threads[panel.id] : undefined
  return item === undefined || item.threadView.threadId === '' ? undefined : item
}

/** Whether a tab's thread runs a turn now: its tab rings and its preview says Working. */
const tabBusy = (model: ShellModel, panel: Panel): boolean => liveThread(model, panel)?.threadView.busy === true

/**
 * What a tab waits on the person for, in the words its tab mark and its preview share: Needs your answer, Waits for you
 * or Waiting; `undefined` when it waits on nobody.
 */
const tabWaiting = (model: ShellModel, panel: Panel): string | undefined => {
  const item = liveThread(model, panel)
  if (item === undefined) return undefined
  if (item.threadView.answerWait === true) return 'Needs your answer'
  const held = item.runControl.held ?? null
  return held === null ? undefined : held.needsYou ? 'Waits for you' : 'Waiting'
}

/** What a tab is doing, for its switcher preview: what it waits on, else Working while its turn runs, else nothing. */
const tabState = (model: ShellModel, panel: Panel): string | undefined => tabWaiting(model, panel) ?? (tabBusy(model, panel) ? 'Working' : undefined)

/** A message's words: its text parts, never a tool call's payload. */
const wordsOf = (message: ThreadPanelModel['threadView']['messages'][number]): string =>
  message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n')

/**
 * The last lines a thread said, for its tab's preview: the newest message with words, its last `lines` non-empty lines,
 * each cut at `clip`. Nothing for a tab whose thread said nothing, or whose thread is gone.
 */
const lastLines = (model: ShellModel, panel: Panel, lines = 2, clip = 96): ReadonlyArray<string> => {
  const messages = liveThread(model, panel)?.threadView.messages ?? []
  const said = messages
    .toReversed()
    .flatMap(message => {
      const text = wordsOf(message).trim()
      return text === '' ? [] : [text]
    })
    .at(0)
  if (said === undefined) return []
  return said
    .split('\n')
    .map(line => line.trim())
    .filter(line => line !== '')
    .slice(-lines)
    .map(line => (line.length > clip ? `${line.slice(0, clip).trimEnd()}…` : line))
}

/**
 * What a tab holds, for the All tabs switcher's preview (VS Code's list, Raycast's row): the project it is in, what it is
 * doing and the last lines its thread said. Read from what the page already has; a tab whose thread is gone answers
 * `undefined`, so its row lists without a preview.
 */
const tabPreview = (model: ShellModel, panel: Panel): TabPreview | undefined => {
  if (panel.kind !== shellKinds.thread) return undefined
  const project = tabProject(model, panel)
  const state = tabState(model, panel)
  const lines = lastLines(model, panel)
  return project === undefined && state === undefined && lines.length === 0 ? undefined : { project, state, lines }
}

/** The reads the page's plugin UI waits for (`plugin-contributions.ts`), by operation id: naming their contracts here would load them at boot. */
const pluginUiReads = { commands: 'ui.contributions', plugins: 'plugins.list', operations: 'ui.operations' }

/** The server refused a read the panel kinds come from: a kind this page has not registered needs the reload. */
const pluginUiHeld = (model: ShellModel): boolean => Object.values(pluginUiReads).some(id => model.refused.includes(id))

/** The server refused the read the palette's plugin commands come from. */
const pluginCommandsHeld = (model: ShellModel): boolean => model.refused.includes(pluginUiReads.commands)

/** What the shell's update, subscriptions and view read from its Model. */
export class ShellRead {
  static readonly focusedPanel = focusedPanel
  static readonly threadPanelsOf = threadPanelsOf
  static readonly threadSlotsOf = threadSlotsOf
  static readonly currentThread = currentThread
  static readonly panelCovered = panelCovered
  static readonly currentThreadId = currentThreadId
  static readonly currentTab = currentTab
  static readonly tabThreadId = tabThreadId
  static readonly sideOf = sideOf
  static readonly inCurrent = inCurrent
  static readonly openThreadIdsOf = openThreadIdsOf
  static readonly threadSyncDue = threadSyncDue
  static readonly landingDue = landingDue
  static readonly panelTitle = panelTitle
  static readonly sideTitle = sideTitle
  static readonly unnamedSides = unnamedSides
  static readonly settingsShowing = settingsShowing
  static readonly focusedUrlState = focusedUrlState
  static readonly placeOf = placeOf
  static readonly threadOnScreen = threadOnScreen
  static readonly showingOf = showingOf
  static readonly scopedOwners = scopedOwners
  static readonly contextColumnPlace = contextColumnPlace
  static readonly contextColumnWidth = contextColumnWidthOf
  static readonly projectName = projectName
  static readonly tabProject = tabProject
  static readonly tabBusy = tabBusy
  static readonly tabWaiting = tabWaiting
  static readonly tabPreview = tabPreview
  static readonly pluginUiHeld = pluginUiHeld
  static readonly pluginCommandsHeld = pluginCommandsHeld
}
