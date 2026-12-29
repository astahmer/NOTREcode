import type { ListProvider } from '@notrecode/runtime-contracts/ui'
import { SideChatKey } from '../shell/side-chat-state.ts'
import type { UiListItem, UiOverlay, UiSnapshot } from '@notrecode/ui-control'
import { TurnScope } from '@notrecode/threads/web/turn-scope'

/**
 * The web surface as `UiSnapshot` data (golden rule 12): what a driver may address, read from the shell's model and
 * nothing else. A WebMCP tool call, a replay, a Playwright helper and the palette all read this frame instead of the
 * DOM, so a selector or a tool argument moves between a desktop run, a phone run and a recorded session unchanged.
 *
 * A snapshot never carries text: the composer is `composerLength`, and a draft, a token or a message body would fail
 * `decodeUiSnapshot` rather than travel into a replay file. The model is typed structurally, so a test states a frame
 * without booting the page and the shell cannot quietly hand this module a field the contract does not name.
 */

/** What the shell says about the page: the fields of `ShellModel` a snapshot reads, and no more. */
export interface WebShellFace {
  readonly palette: { readonly open: boolean }
  /** The `thread.composer.popover` item open above the focused card; `''`: none. */
  readonly composerPopover: string
  /** The composer card whose model seat has its picker open (`composerSeat.open`); `''`: none. */
  readonly seatPopover: string
  /** The Settings dialog; its section list pushes past the dialog on a phone. */
  readonly settings: { readonly isOpen: boolean }
  /** The page dialog's open question, by its id: the overlay `dialog` page.dialog.answer and .choose settle. */
  readonly dialog: { readonly id: string; readonly request: { readonly choices: ReadonlyArray<{ readonly id: string }> } } | null
  /** Whether the Settings dialog fills the window: its Expand button's state (`page.settings.expand`). */
  readonly settingsExpanded: boolean
  /** The tab asked for a WebMCP pairing, or holds one: the strip is drawn, and its rows are addressable. */
  readonly webmcpRequested: boolean
  /** Whether the strip is folded into its chip, and whether that chip's menu is open (`page.webmcp.hide` / `.menu`). */
  readonly webmcpHidden: boolean
  readonly webmcpMenuOpen: boolean
  /** The `?` sheet. */
  readonly shortcuts: { readonly open: boolean }
  /** The thread drawer, drawn on a phone only. */
  readonly sidebarOpen: boolean
  readonly panels: { readonly phone: boolean }
  /** The thread tab the chrome acts on. */
  readonly currentPanel: string
  /** The walkthrough the person started, or `null`: its id and steps, and the step shown now. */
  readonly walkthrough: { readonly id: string; readonly panel: string; readonly step: number; readonly steps: ReadonlyArray<unknown> } | null
  readonly threads: Readonly<Record<string, WebThreadTab>>
}

/** One thread tab's state, as `ThreadPanel` holds it. */
interface WebThreadTab {
  /** The conversation column's width the reader chose (`page.thread.width`); `null` is the default. */
  readonly columnWidth: number | null
  readonly turnScope: TurnScope
  /** The Messages list (`page.thread.messages`), and the place Back returns to after a jump from it. */
  readonly messages: { readonly open: boolean }
  readonly returnTo: { readonly messageId: string } | null
  /** Its Status, open over the end of the messages (`page.thread.status`). */
  readonly status: { readonly open: boolean }
  readonly threadView: {
    readonly threadId: string
    readonly draft: string
    readonly answering: string
    readonly busy: boolean
    readonly pending: ReadonlyArray<unknown>
    /** The tool calls the reader opened: each is a `tools` row, selected (`page.timeline.tool.toggle`). */
    readonly expanded: ReadonlyArray<string>
    /** The seq of the page before the oldest loaded message, or null once the thread's first message is loaded. */
    readonly earlier: number | null
    readonly gallery: string
    /** The reasoning effort picked for this thread (`''` follows the provider): the `effort` row. */
    readonly effort: string
    /** The agent profile picked for this thread (`''` follows the thread's own): the `agent` row. */
    readonly agent: { readonly id: string }
    /** The folder the new thread will run in (`''` is none, a plain chat): the `folder` row of the new-thread page. */
    readonly project: string
    /** Where the new thread works and the machine it runs on: the `where` and `host` rows of the new-thread page. */
    readonly start: { readonly mode: string; readonly base: string; readonly host: string }
    /** Clone a repository… or Add a machine…, while open: the `adding` row of the new-thread page. */
    readonly adding: { readonly flow: string } | null
    /** Replay mode, while open: the `replay` row, named by the playhead's marker, selected while it plays. */
    readonly scrub: { readonly at: string; readonly playing: boolean } | null
  }
  readonly runControl: { readonly runId: string; readonly pendingApproval: { readonly key: string } | null }
}

/** Where the page is: the URL it shows and the route it derives from it. */
export interface WebPlace {
  readonly url: string
  readonly route: string
}

/** The list ids a driver addresses rows by. `tabs` and `attachments` are always there; the rest appear when relevant. */
export class WebItems {
  static readonly tabs = 'tabs'
  static readonly attachments = 'attachments'
  static readonly approvals = 'approvals'
  static readonly runs = 'runs'
  /** The Answering chip, present while Send answers a question instead of posting a message. */
  static readonly answering = 'answering'
  /** The tool rows the reader opened; `selected` is the row's expanded state. */
  static readonly tools = 'tools'
  /** The timeline's own rows: `earlier`, while a page before the loaded ones is left to read. */
  static readonly timeline = 'timeline'
  /** The Settings dialog's rows: `expand`, whose `selected` is the dialog's size. */
  static readonly settings = 'settings'
  /** The WebMCP strip's rows: `hidden` while it is folded into its chip, `menu` while the chip's menu is open. */
  static readonly webmcp = 'webmcp'
  /** The composer's effort: one selected row named by the effort (`page.models.effort`). */
  static readonly effort = 'effort'
  /** The composer's agent profile: one selected row named by its handle, `default` until one is picked (`page.picker.agent`). */
  static readonly agent = 'agent'
  /** The new-thread page's folder: one selected row, its path or `none` for a plain chat (`page.composer.folder`). */
  static readonly folder = 'folder'
  /** Where the new thread works: one selected row, `folder` or `workspace:<base>` (`page.composer.where`). */
  static readonly where = 'where'
  /** The machine the new thread runs on: one selected row, `local` or a paired server's name (`page.composer.host`). */
  static readonly host = 'host'
  /** The conversation column's width: one selected row, its px or `default` (`page.thread.width`). */
  static readonly column = 'column'
  static readonly turnScope = 'turnScope'
  /** The thread's Messages list: `list`, selected while it is open, and `back` while a jump can be undone. */
  static readonly messages = 'messages'
  /** The page dialog's open question: one row named by its id (what page.dialog.answer and .choose take). */
  static readonly dialog = 'dialog'
  /** The open question's answers, by choice id, then `cancel`. */
  static readonly dialogChoices = 'dialog.choices'
  /** The image gallery: one row named by the open image's attachment uri, while it is open (`page.thread.image.*`). */
  static readonly gallery = 'gallery'
  /** The new-thread page's add flow: one row, `clone` or `machine`, while it is open (`page.composer.clone`, `.addMachine`). */
  static readonly adding = 'adding'
  /** Replay mode: one row named by the playhead's marker id, selected while it plays (`page.replay.*`). */
  static readonly replay = 'replay'
  /** The walkthrough's steps, one row each named `<walkthrough id>:<step>`, the current step selected. */
  static readonly walkthrough = 'walkthrough'
}

/** The timeline row that reads the page before the loaded ones (`page.timeline.earlier`). */
export const earlierRow = 'earlier'

/** The Settings row that is the dialog's Expand button (`page.settings.expand`). */
const settingsSizeRow = 'expand'

/** The overlay ids the page opens, as `UiSnapshot.overlays` names them. */
export class WebOverlays {
  static readonly palette = 'palette'
  static readonly picker = 'picker'
  static readonly composerPopover = 'composer-popover'
  static readonly settings = 'settings'
  static readonly shortcuts = 'shortcuts'
  static readonly drawer = 'drawer'
  static readonly dialog = 'dialog'
  /** The focused thread's Status, open over the end of its messages (`page.thread.status`). */
  static readonly status = 'thread-status'
}

/** The state paths a command's `affects` names: the controller checks the next frame moved along them. */
export class WebPaths {
  static readonly place = 'place'
  static readonly overlays = 'overlays'
  static readonly tabs = `items.${WebItems.tabs}`
  static readonly attachments = `items.${WebItems.attachments}`
  static readonly composer = 'composer.length'
  /** One of the frame's lists: `items.<list>`. */
  static readonly items = (list: string) => `items.${list}`
}

/** What a command's `when` reads off a frame, and nothing else: its lists, its focus and its overlays. */
export class WebWhen {
  /** One of the frame's lists has a row. */
  static readonly listed = (list: string) => (snapshot: UiSnapshot) => snapshot.items.some(item => item.list === list)

  /** The frame shows one row of a list, by its id. */
  static readonly shows = (list: string, id: string) => (snapshot: UiSnapshot) => snapshot.items.some(item => item.list === list && item.id === id)

  /** A thread tab holds the focus: the shell's `currentPanel`, never the new-thread page. */
  static readonly focused = (snapshot: UiSnapshot) =>
    snapshot.focus !== null && snapshot.items.some(item => item.list === WebItems.tabs && item.id === snapshot.focus)

  /** One of these overlays is open. */
  static readonly open =
    (...overlays: ReadonlyArray<string>) =>
    (snapshot: UiSnapshot) =>
      snapshot.overlays.some(overlay => overlays.includes(overlay.id))

  /** Both hold. */
  static readonly both = (left: (snapshot: UiSnapshot) => boolean, right: (snapshot: UiSnapshot) => boolean) => (snapshot: UiSnapshot) =>
    left(snapshot) && right(snapshot)
}

/** Whether a thread tab draws its Status open. */
const statusShown = (tab: WebShellFace['threads'][string] | undefined) =>
  tab !== undefined && tab.status.open && tab.threadView.threadId !== '' && tab.threadView.scrub === null

/** Which overlays are open now, in the order the page stacks them. A drawer is an overlay only where it is drawn. */
const overlaysOf = (model: WebShellFace): ReadonlyArray<UiOverlay> => [
  // A question is on top of everything else while it waits for its answer.
  ...(model.dialog === null ? [] : [{ id: WebOverlays.dialog, kind: 'dialog' }]),
  ...(model.palette.open ? [{ id: WebOverlays.palette, kind: 'palette' }] : []),
  ...(model.seatPopover === '' ? [] : [{ id: WebOverlays.picker, kind: 'picker' }]),
  ...(model.composerPopover === '' ? [] : [{ id: WebOverlays.composerPopover, kind: 'popover' }]),
  ...(model.settings.isOpen ? [{ id: WebOverlays.settings, kind: 'dialog' }] : []),
  ...(model.shortcuts.open ? [{ id: WebOverlays.shortcuts, kind: 'sheet' }] : []),
  ...(model.sidebarOpen && model.panels.phone ? [{ id: WebOverlays.drawer, kind: 'drawer' }] : []),
  // Not modal, so last: the thread under it stays in use. A replay draws none.
  ...(statusShown(model.threads[model.currentPanel]) ? [{ id: WebOverlays.status, kind: 'panel' }] : []),
]

/** The rows of one list: an id per row, and which one is selected. */
const rows = (list: string, ids: ReadonlyArray<string>, selected?: string): ReadonlyArray<UiListItem> =>
  ids.map(id => (selected === undefined ? { id, list } : { id, list, selected: id === selected }))

/** A row that carries its own state in `selected`: a tool row's expanded flag, the dialog's size. */
const marked = (list: string, id: string, selected: boolean): UiListItem => ({ id, list, selected })

/**
 * What the focused thread tab shows of the shell's own, as rows: the attached files, the running turn, the open tool rows,
 * the earlier page, the column's width, the turn filter and the Messages list. A plugin's rows come from its list provider.
 */
const threadRows = (tab: WebThreadTab | undefined): ReadonlyArray<UiListItem> => {
  if (tab === undefined) return []
  const { threadView, runControl, columnWidth } = tab
  return [
    ...rows(
      WebItems.attachments,
      threadView.pending.map((_, index) => String(index)),
    ),
    ...(threadView.busy && runControl.runId !== '' ? rows(WebItems.runs, [runControl.runId]) : []),
    ...(threadView.answering === '' ? [] : rows(WebItems.answering, ['answering'])),
    // The tool rows the reader opened: a driver reads a row's expanded state off `selected`, and toggles it by `callId`.
    ...threadView.expanded.map(callId => marked(WebItems.tools, callId, true)),
    // A page before the loaded ones is left to read (the timeline reads it as the reader nears the top, or on
    // page.timeline.earlier); the rows it draws are not addressable.
    ...(threadView.earlier === null ? [] : rows(WebItems.timeline, [earlierRow])),
    // The column's width: one row named by its px, `default` until the handle moved.
    marked(WebItems.column, columnWidth === null ? 'default' : String(columnWidth), true),
    ...(threadView.threadId === ''
      ? []
      : [
          ...rows(WebItems.turnScope, TurnScope.literals, tab.turnScope),
          marked(WebItems.messages, 'list', tab.messages.open),
          ...(tab.returnTo === null ? [] : rows(WebItems.messages, ['back'])),
        ]),
  ]
}

/** One row of a provider's list: the list is the provider's, so a provider cannot write into another's. */
type ListRow = Omit<UiListItem, 'list'>

/**
 * A list a plugin's UI adds to the frame (golden rule 12), named by its `ListProvider` contribution: the rows it reads
 * from the shell's face. A command that moves them says `items.<list>` in its `affects`.
 */
export interface WebListProvider extends Pick<ListProvider, 'plugin' | 'list'> {
  readonly rows: (model: WebShellFace) => ReadonlyArray<ListRow>
}

/** A provider reading the focused thread tab: no rows while none is focused. */
const onTab = (options: { readonly plugin: string; readonly list: string; readonly rows: (tab: WebThreadTab) => ReadonlyArray<ListRow> }): WebListProvider => ({
  plugin: options.plugin,
  list: options.list,
  rows: model => {
    const tab = model.threads[model.currentPanel]
    return tab === undefined ? [] : options.rows(tab)
  },
})

/** One selected row naming the current value: the picker's effort, the new thread's folder. */
const current = (id: string): ReadonlyArray<ListRow> => [{ id, selected: true }]

/** Rows of the new-thread page only: a thread that exists never moves its folder, place or machine. */
const beforeThread = (read: (view: WebThreadTab['threadView']) => ReadonlyArray<ListRow>) => (tab: WebThreadTab) =>
  tab.threadView.threadId === '' ? read(tab.threadView) : []

/**
 * The lists whose features still live in the shell, each under the plugin that owns the feature: each provider moves to
 * its plugin with the view that draws its rows (tooling/composition/README.md, one plugin anatomy).
 */
const shellLists: ReadonlyArray<WebListProvider> = [
  // The strip above the layout: `hidden` and `menu` are its state, and a command moves them without a click on it.
  {
    plugin: 'webmcp',
    list: WebItems.webmcp,
    rows: model =>
      model.webmcpRequested
        ? [
            { id: 'hidden', selected: model.webmcpHidden },
            { id: 'menu', selected: model.webmcpMenuOpen },
          ]
        : [],
  },
  onTab({
    plugin: 'agent-loop',
    list: WebItems.approvals,
    rows: tab => (tab.runControl.pendingApproval === null ? [] : [{ id: tab.runControl.pendingApproval.key }]),
  }),
  onTab({ plugin: 'artifacts', list: WebItems.gallery, rows: tab => (tab.threadView.gallery === '' ? [] : [{ id: tab.threadView.gallery }]) }),
  onTab({
    plugin: 'threads',
    list: WebItems.replay,
    rows: tab => (tab.threadView.scrub === null ? [] : [{ id: tab.threadView.scrub.at, selected: tab.threadView.scrub.playing }]),
  }),
  // Where the new thread will run: its folder (`none` for a plain chat), its place and its machine.
  onTab({ plugin: 'threads', list: WebItems.folder, rows: beforeThread(view => current(view.project === '' ? 'none' : view.project)) }),
  onTab({
    plugin: 'workspace',
    list: WebItems.where,
    rows: beforeThread(view => current(view.start.mode === 'workspace' ? `workspace:${view.start.base}` : 'folder')),
  }),
  onTab({ plugin: 'paired-servers', list: WebItems.host, rows: beforeThread(view => current(view.start.host === '' ? 'local' : view.start.host)) }),
  onTab({ plugin: 'paired-servers', list: WebItems.adding, rows: tab => (tab.threadView.adding === null ? [] : [{ id: tab.threadView.adding.flow }]) }),
  // The reasoning effort the next turn asks for and the agent profile: one row each, `default` until one is picked.
  onTab({ plugin: 'models', list: WebItems.effort, rows: tab => current(tab.threadView.effort === '' ? 'default' : tab.threadView.effort) }),
  onTab({ plugin: 'agent-presets', list: WebItems.agent, rows: tab => current(tab.threadView.agent.id === '' ? 'default' : tab.threadView.agent.id) }),
]

/**
 * The page as a frame: its place, what is open, what holds the keyboard, the rows a driver addresses and how much the
 * composer holds. `revision` comes from the controller that publishes it -- a snapshot is a frame of one controller, so
 * this function never invents the number that identifies it.
 */
export const webUiSnapshot = (model: WebShellFace, place: WebPlace, revision: number, lists: ReadonlyArray<WebListProvider> = shellLists): UiSnapshot => {
  // A side chat is drawn in its thread's tab: it is no tab of its own.
  const tabIds = Object.keys(model.threads).filter(key => !SideChatKey.is(key))
  const tab = SideChatKey.panel(model.currentPanel)
  const focused = model.threads[model.currentPanel]
  return {
    revision,
    surface: 'web',
    place: { _tag: 'web', url: place.url, route: place.route },
    overlays: overlaysOf(model),
    focus: tab === '' ? null : tab,
    items: [
      ...rows(WebItems.tabs, tabIds, tab),
      ...threadRows(focused),
      ...(model.walkthrough === null
        ? []
        : rows(
            WebItems.walkthrough,
            model.walkthrough.steps.map((_, index) => `${model.walkthrough?.id ?? ''}:${index + 1}`),
            `${model.walkthrough.id}:${model.walkthrough.step + 1}`,
          )),
      // The dialog's Expand button: `selected` when it fills the window, so a driver reads the size and asks for the other.
      ...(model.settings.isOpen ? [marked(WebItems.settings, settingsSizeRow, model.settingsExpanded)] : []),
      ...(model.dialog === null
        ? []
        : [...rows(WebItems.dialog, [model.dialog.id]), ...rows(WebItems.dialogChoices, [...model.dialog.request.choices.map(choice => choice.id), 'cancel'])]),
      ...lists.flatMap(provider => provider.rows(model).map(row => ({ ...row, list: provider.list }))),
    ],
    composerLength: focused?.threadView.draft.length ?? 0,
    // An island's state lands with its migration to Effect UI (`plans/30-effect-ui.md`): until then the frame names no
    // island, and a driver reads the layout from the layout's own actions.
    islands: {},
  }
}

/**
 * Where the page is, from the URL it shows: the path and the parameters a link restores, never the origin. A snapshot
 * travels into a replay file and to a paired agent, so it names the place the person can come back to and not the host
 * that served it.
 */
export const webPlaceOf = (url: string): WebPlace => {
  const route = url.replace(/^[a-z]+:\/\/[^/]+/u, '')
  return { url: route, route: route.split('?')[0] ?? route }
}
