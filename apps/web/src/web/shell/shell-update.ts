import { Command, Component } from '@effect/ui'
import type { DialogHost } from '@maocode/ui-control/dialog'
import type { Registry } from '@maocode/docklayout/ui/body'
import { LayoutMessage } from '@maocode/docklayout/ui/model'
import { layoutCommands, makeLayoutPart, type SourceDrop } from '@maocode/docklayout/ui/update'
import { IslandEvents } from '@maocode/web-plugin'
import { Effect, Layer, Option, Schema } from 'effect'
import { BuildSkew } from '../build-skew.ts'
import { EmptyActions } from '../empty-actions.ts'
import { promptInstall } from '../install.ts'
import { KernelClient } from '../kernel-client.ts'
import type { PageActions } from '../shell-actions.ts'
import { type PaletteCommand, pageCommandId } from '../ui-control/palette-command.ts'
import type * as PageCommands from '../ui-control/run-command.ts'
import { PageUrl, type PageUrlState, SettingsOrigin } from '../url-state.ts'
import { Palette, paletteInitial } from '../views/palette.ts'
import { Picker, pickerClosed, pickerInitial, pickerOpened } from '../views/picker.ts'
import type { RowObject } from '../views/row-object.ts'
import { ChromeParts, type IslandHostMessage, SettingsDialogMessage } from './chrome-parts.ts'
import type { Layout, Panel } from '@maocode/docklayout/tree'
import { Layouts } from '@maocode/docklayout/tree'
import { foldedCard, readContextColumn, RememberContextColumn } from './context-column-state.ts'
import { HistoryMenu } from './history-menu.ts'
import { readBadges, RememberBadges } from './badge-cache.ts'
import { readLastThreadPanel, RememberLastThreadPanel } from './last-thread.ts'
import { railToOffer, readRailOffered, RememberRailOffered } from './rail-offers.ts'
import { SettingsSectionsMessage, SettingsSectionsPart } from './settings-sections-part.ts'
import { type ShellBodyRequirements, ShellLayout, shellKinds } from './shell-layout.ts'
import { ShellMessage, type ShellModel } from './shell-model.ts'
import { ShellRead } from './shell-read.ts'
import { pageRegistry as registry } from './page-registry.ts'
import { Regions } from './regions.ts'
import { StatusItems } from './status-items.ts'
import { TabMenu } from './tab-menu.ts'
import { ThemePart } from './theme-part.ts'
import { showThread, type ThreadPanelMessage, type ThreadPanelOut, ThreadPanelPart } from './thread/thread-panel-part.ts'
import { ThreadViewMessage } from './thread/thread-view-part.ts'
import { ThreadReplayEvent } from '../replay/thread-replay.ts'

/**
 * The Effect UI shell root's update (`plans/30-effect-ui.md` §6), translated from `main.ts`: every message
 * branch, the thread panels matched to the layout, the URL the page follows, Settings, the palette and the picker. Each
 * child's Commands are wrapped into the shell's own messages; the kernel Commands are services the root provides.
 */

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

/** The key the per-thread agent choices use for a thread that does not exist yet. */
const newThreadChoiceKey = 'new'

/** The reconnect bar's Retry now: the transport dials at once (`TransportClient.retryNow`) and nothing waits any more. */
class RetryConnection extends Command.Service<RetryConnection>()('RetryConnection', { args: {}, success: ShellMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      return () => Effect.as(client.retryNow, ShellMessage.ReceivedNextAttempt({ next: null }))
    }),
  )
}

/** What every shell Command needs, provided once by the root: the page's connection and the layout's store. */
export const shellCommands = Layer.mergeAll(
  ThreadPanelPart.layer,
  ThemePart.layer,
  ChromeParts.layer,
  TabMenu.layer,
  StatusItems.save.layer,
  layoutCommands,
  RetryConnection.layer,
)

type ShellServices = Layer.Success<typeof shellCommands>
type ShellCommand = Command.Command<ShellMessage | Component.Noop, ShellServices>

export interface ShellStep {
  readonly model: ShellModel
  readonly commands: ReadonlyArray<ShellCommand>
}

/** The shell actions and the controller that runs them by command id (`ui-control/run-command.ts`), as one chunk. */
interface LoadedShellActions {
  /** The actions as they stand when asked: a plugin's page commands come and go with the plugin. */
  readonly actions: PageActions
  readonly commands: typeof PageCommands
}

/** The shell actions' chunk, loaded once and read synchronously by the update after the first load. */
export interface ShellActions {
  readonly load: Effect.Effect<PageActions>
  readonly loaded: () => LoadedShellActions | undefined
}

export const makeShellActions = (load: Effect.Effect<PageActions>): ShellActions => {
  let cached: LoadedShellActions | undefined
  return {
    load: Effect.suspend(() =>
      cached === undefined
        ? Effect.all({ actions: load, commands: Effect.promise(() => import('../ui-control/run-command.ts')) }).pipe(
            Effect.tap(loaded =>
              Effect.sync(() => {
                cached = loaded
              }),
            ),
            Effect.map(loaded => loaded.actions),
          )
        : Effect.succeed(cached.actions),
    ),
    loaded: () => cached,
  }
}

/** A child's Commands as the shell's: a Command that tells nothing stays one. */
const lifted = <A, R>(commands: ReadonlyArray<Command.Command<A | Component.Noop, R>>, wrap: (message: A) => ShellMessage) =>
  commands.map(command => Command.map(command, message => (Component.isNoop(message) ? message : wrap(message))))

const step = (model: ShellModel, commands: ReadonlyArray<ShellCommand> = []): ShellStep => ({ model, commands })

/** The browser's history moves; its `popstate` brings the page the URL it lands on (`ChangedUrl`). */
const StepHistory = Command.make('StepHistory', { args: { delta: Schema.Number } }, ({ delta }) =>
  Effect.sync(() => globalThis.history.go(delta)).pipe(Effect.as(Component.noop)),
)

const PromptInstall = Command.make('PromptInstall', { args: {} }, () => Effect.map(promptInstall, outcome => ShellMessage.AnsweredInstall({ outcome })))

const toPanels = (message: LayoutMessage) => ShellMessage.GotPanelsMessage({ message })

/** A rail view's name as its tab says it: the thread's title, the panel's own, else its kind's. */
const railTitle = (model: ShellModel, id: string): string => {
  const panel = model.panels.layout.panels[id]
  if (panel === undefined) return 'The view'
  return ShellRead.panelTitle(model, panel) ?? panel.title ?? registry.kind(panel.kind)?.title ?? panel.kind
}

/** The side whose strip `panel` left with no view on it, or `null` while that side keeps one (or it is no rail view). */
const emptiedSide = (layout: Layout, panel: string): 'left' | 'right' | null => {
  const side = (['left', 'right'] as const).find(each => layout.groups[layout.docks?.[each].group ?? '']?.panels.includes(panel))
  const dock = side === undefined ? undefined : layout.docks?.[side]
  const shown = layout.groups[dock?.group ?? '']?.panels.filter(id => !(dock?.hidden ?? []).includes(id))
  return side !== undefined && shown?.length === 0 ? side : null
}

/** Whether a side's column is folded (a layout with no docks folds none). */
const folded = (layout: Layout, side: 'left' | 'right') => layout.docks?.[side].collapsed ?? false

/** A thread tab to open: the new-thread page or a thread, in the focused tab (`replace`) or a given one (`panel`). */
interface ThreadPanelOpening {
  kind: string
  params: { threadId: string }
  replace: boolean
  title?: string
  panel?: string
}

const openingOf = (request: { readonly threadId: string; readonly title: string; readonly newTab: boolean; readonly panel: string }) => {
  const opened: ThreadPanelOpening = { kind: shellKinds.thread, params: { threadId: request.threadId }, replace: !request.newTab }
  if (request.title !== '') opened.title = request.title
  if (request.panel !== '') opened.panel = request.panel
  return opened
}

const OpenThreadPanel = Command.make(
  'OpenThreadPanel',
  { args: { threadId: Schema.String, title: Schema.String, replace: Schema.Boolean, panel: Schema.String } },
  ({ threadId, title, replace, panel }) => Effect.succeed(toPanels(LayoutMessage.OpenedPanel(openingOf({ threadId, title, newTab: !replace, panel })))),
)

/** Settings reads its sections when it opens, not at boot: an open always shows fresh values. */
/** The bar's Reload once the transport gave up (a refused token or protocol): a fresh page dials, or shows sign-in. */
const ReloadPage = Command.make('ReloadPage', { args: {} }, () => Effect.sync(() => globalThis.location.reload()).pipe(Effect.as(Component.noop)))
/** Back after a drop: the server may have restarted on a new build, and this page reloads onto it at a quiet moment. */
const CheckBuild = Command.make('CheckBuild', { args: {} }, () => BuildSkew.afterReconnect.pipe(Effect.as(Component.noop)))

const LoadSettings = Command.make('LoadSettings', { args: {} }, () => Effect.succeed(ShellMessage.GotConfigMessage({ message: { _tag: 'Load' } })))
const LoadPluginManager = Command.make('LoadPluginManager', { args: {} }, () =>
  Effect.succeed(ShellMessage.GotPluginManagerMessage({ message: { _tag: 'Load' } })),
)

/** Closes one tab (its group keeps its other tabs, and the layout's own rule picks the next one). */
const CloseThreadTab = Command.make('CloseThreadTab', { args: { panel: Schema.String } }, ({ panel }) =>
  Effect.succeed(toPanels(LayoutMessage.ClosedTab({ panel }))),
)

/** Shows the tab a URL names when that tab is not a thread: the browser's Back and Forward land on it as it is. */
const FollowUrlPanel = Command.make('FollowUrlPanel', { args: { panel: Schema.String } }, ({ panel }) =>
  Effect.succeed(toPanels(LayoutMessage.ActivatedTab({ panel }))),
)

/** Opens the panel an island asked for: the shell is the only place that knows the layout. */
const OpenedIslandPanel = Command.make(
  'OpenedIslandPanel',
  { args: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json) } },
  ({ kind, params }) => Effect.succeed(toPanels(LayoutMessage.OpenedPanel({ kind, params }))),
)

/** Settings as a panel (one at most): opened from the dialog's "Open as tab", focused when it is already a tab. */
const OpenSettingsPanel = Command.make('OpenSettingsPanel', { args: {} }, () =>
  Effect.succeed(toPanels(LayoutMessage.OpenedPanel({ kind: shellKinds.settings, params: {} }))),
)

/**
 * Settings as a tab of the main area: a second instance of the open one (its own tab staying where it is, a sidebar's
 * Settings in the sidebar), else the first one, in the main area's `group`.
 */
const settingsTabMessage = (options: { readonly panel: string; readonly group: string }) => {
  if (options.panel !== '') return LayoutMessage.CopiedTab({ panel: options.panel })
  if (options.group === '') return LayoutMessage.OpenedPanel({ kind: shellKinds.settings, params: {} })
  return LayoutMessage.OpenedPanel({ kind: shellKinds.settings, params: {}, to: { _tag: 'Center', group: options.group } })
}

const OpenSettingsTab = Command.make('OpenSettingsTab', { args: { panel: Schema.String, group: Schema.String } }, ({ panel, group }) =>
  Effect.succeed(toPanels(settingsTabMessage({ panel, group }))),
)

/** The args of `OpenSettingsTab` for this page: the Settings tab it has, if any, and the main area's first group. */
const settingsTabArgs = (model: ShellModel) => ({
  panel: Object.values(model.panels.layout.panels).find(panel => panel.kind === shellKinds.settings)?.id ?? '',
  group: Layouts.mainGroups(model.panels.layout)[0] ?? '',
})

/** Settings' search and filters, as the address bar names them: the shell hands the list its own message. */
const SettingsSectionsFiltered = Command.make(
  'SettingsSectionsFiltered',
  { args: { query: Schema.String, modified: Schema.Boolean, origin: SettingsOrigin } },
  ({ query, modified, origin }) =>
    Effect.succeed(ShellMessage.GotSettingsSectionsMessage({ message: SettingsSectionsMessage.UrlState({ query, modified, origin }) })),
)

/** Scrolls the focused thread to the message the followed participant is on, once it is drawn (`follow.ts`, lazy). */
const RevealFollowed = Command.make('RevealFollowed', { args: { messageId: Schema.String } }, ({ messageId }) =>
  Effect.promise(() => import('./follow.ts')).pipe(
    Effect.andThen(follow => follow.Follow.reveal(messageId)),
    Effect.as(ShellMessage.MovedFocus()),
  ),
)

/** A followed agent's tool call, handed to the focused tab after the switch to its thread has drawn it. */
const PresentTool = Command.make('PresentTool', { args: { callId: Schema.String } }, ({ callId }) => Effect.succeed(ShellMessage.FollowToolShown({ callId })))

/** A followed presenter's playhead, handed to the focused tab after the switch to their thread has drawn it. */
const PresentReplay = Command.make(
  'PresentReplay',
  { args: { participant: Schema.String, name: Schema.String, at: Schema.String } },
  ({ participant, name, at }) => Effect.succeed(ShellMessage.FollowReplayed({ participant, name, at })),
)

/** Outlines a plugin's UI item where it lives (`locate-ui.ts`, lazy, with what to open when it is not on screen). */
const LocateUiItem = Command.make('LocateUiItem', { args: { slot: Schema.String, item: Schema.String } }, ({ slot, item }) =>
  Effect.gen(function* () {
    const locate = yield* Effect.promise(() => import('./locate-ui.ts'))
    locate.LocateUi.show({ slot, item })
    return ShellMessage.MovedFocus()
  }),
)

const MoveFocus = Command.make('MoveFocus', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    const element = document.querySelector(selector)
    if (element instanceof HTMLElement) element.focus()
    return ShellMessage.MovedFocus()
  }),
)

/**
 * Gives the focus back where the palette took it from: the control that opened it while it is still mounted (the person
 * changed their mind, nothing ran), else the current thread's composer. Both are selectors the shell already draws, so a
 * panel that went away leaves the caret in the thread the chrome acts on rather than on the page's body.
 */
const ReturnFocus = Command.make('ReturnFocus', { args: { launcher: Schema.String, fallback: Schema.String } }, ({ launcher, fallback }) =>
  Effect.sync(() => {
    const opened = launcher === '' ? null : document.getElementById(launcher)
    const element = opened ?? (fallback === '' ? null : document.querySelector(fallback))
    if (element instanceof HTMLElement) element.focus()
    return ShellMessage.MovedFocus()
  }),
)

const loadingSettings = (): ReadonlyArray<ShellCommand> => [LoadSettings.make({}), LoadPluginManager.make({})]

/**
 * Opens the Settings frame its first time on a render after the frame is in the page. The ui-kit Dialog hides
 * everything outside it from assistive tools as it opens; a frame that mounted open did that while its lazy subtree was
 * still detached, so it hid the whole app, the dialog with it. The frame mounts closed with its chunk, and the open
 * arrives once the chunk has loaded and the render that inserts it has run (a task boundary drains it).
 */
const OpenSettingsFrame = Command.make('OpenSettingsFrame', { args: {} }, () =>
  Effect.promise(() => import('./settings-dialog.ts')).pipe(
    Effect.andThen(Effect.yieldNow),
    Effect.as(ShellMessage.GotSettingsMessage({ message: SettingsDialogMessage.RequestedOpen() })),
  ),
)

/**
 * Opens Settings and reads its sections: a tab by default (DSH's settings page), the dialog when `web.settingsOpensIn`
 * is `overlay` (VS Code's settings editor: a dialog first, "Open as tab" from there), and the Settings tab whenever one
 * is open already.
 */
const openSettings = (model: ShellModel): ShellStep => {
  // A wide screen puts the caret in Settings' search; a phone keeps its keyboard closed.
  const focus = model.panels.phone ? [] : [SettingsSectionsPart.focusSearch({})]
  if (model.settingsOpensIn === 'tab' || Object.values(model.panels.layout.panels).some(panel => panel.kind === shellKinds.settings))
    return step(model, [OpenSettingsPanel.make({}), ...loadingSettings(), ...focus])
  if (!model.settingsShown) return step({ ...model, settingsShown: true, settingsOpening: true }, [OpenSettingsFrame.make({}), ...loadingSettings(), ...focus])
  return step({ ...model, settings: { ...model.settings, isOpen: true } }, [...loadingSettings(), ...focus])
}

const closeSettings = (model: ShellModel): ShellModel => ({
  ...model,
  settings: { ...model.settings, isOpen: false },
  settingsOpening: false,
  settingsRestoring: false,
})

/** Shows a thread in the focused thread tab (`''` is the new-thread page); an unused new-thread model choice is dropped. */
const openThreadFrom = (model: ShellModel, threadId: string, title: string): ShellModel => {
  const { [newThreadChoiceKey]: _discarded, ...choices } = model.agentChoices
  return {
    ...model,
    sidebarOpen: false,
    threadPanelRequest: { threadId, title, newTab: false, panel: '' },
    palette: paletteInitial,
    paletteRequest: null,
    picker: pickerInitial,
    composerPopover: '',
    agentChoices: choices,
  }
}

/**
 * Where the caret goes when nothing else asks for it: the current composer on a wide screen, nowhere on a phone, whose
 * keyboard would rise unasked over the thread just picked or the sheet just closed (dogfood 2026-12-05 d-phone #5).
 */
const composerFallback = (model: ShellModel) => (model.panels.phone ? '' : ShellRead.inCurrent(model, '#message-draft'))
const focusComposer = (model: ShellModel): ReadonlyArray<ShellCommand> => (model.panels.phone ? [] : [MoveFocus.make({ selector: composerFallback(model) })])
const focusChip = (model: ShellModel) => MoveFocus.make({ selector: ShellRead.inCurrent(model, '#model-chip') })

/** Opens the palette over the page, remembering what had the focus: `from` is that control's id (`''` for a command). */
const openPalette = (model: ShellModel, from: string): ShellModel => ({
  ...model,
  sidebarOpen: false,
  picker: pickerInitial,
  composerPopover: '',
  palette: Palette.seeded(model.palette, {}),
  paletteFocus: from,
})

/** What a thread panel asked the shell for (`main.ts`'s `onOut` for `threads`). */
const threadPanelAsked = (model: ShellModel, out: ThreadPanelOut, key: string): ShellModel => {
  switch (out._tag) {
    case 'OpenPanel':
      return model
    case 'Created': {
      // The panel created its thread: its tab follows, and the new-thread page's model choice moves to the thread.
      const request = { threadId: out.threadId, title: out.title, newTab: false, panel: key }
      const choice = model.agentChoices[newThreadChoiceKey] ?? ShellLayout.agentOf(model.panels.layout.panels[key])
      if (choice === undefined) return { ...model, threadPanelRequest: request }
      const { [newThreadChoiceKey]: _draft, ...rest } = model.agentChoices
      return { ...model, threadPanelRequest: request, agentChoices: { ...rest, [out.threadId]: choice } }
    }
  }
}

const toThreads = (key: string) => (message: ThreadPanelMessage) => ShellMessage.GotThreadsMessage({ key, message })

export interface ShellUpdateOptions {
  readonly registry: Registry<ShellBodyRequirements>
  readonly shellActions: ShellActions
  /** The page's dialog surface (`page-dialog.ts`): an answer the page takes settles it here. */
  readonly dialogs: DialogHost
}

export const makeShellUpdate = (options: ShellUpdateOptions) => {
  /**
   * Settles the page dialog with an answer the command or the click already checked against the open dialog. The host
   * checks again (the dialog may have settled meanwhile) and its refusal comes back as the answer's error.
   */
  const AnswerDialog = Command.make('AnswerDialog', { args: { id: Schema.String, choice: Schema.String, by: Schema.Literals(['human', 'agent']) } }, answer =>
    options.dialogs.answer(answer).pipe(
      Effect.as(ShellMessage.DialogAnswered({ error: '' })),
      Effect.catch(refused => Effect.succeed(ShellMessage.DialogAnswered({ error: refused.message }))),
    ),
  )

  const layout = makeLayoutPart({
    registry: options.registry,
    defaultDocument: ShellLayout.defaultDocument,
    upgrade: ShellLayout.upgrade,
    recoverLoad: BuildSkew.recoverLoad,
  })

  /** A tab's title as it draws: the thread's, the panel's own, else its kind's under the person's name. */
  const shownTitle = (model: ShellModel, panel: Panel): string =>
    ShellRead.panelTitle(model, panel) ?? panel.title ?? options.registry.kind(panel.kind)?.title ?? panel.kind

  /**
   * Matches the live thread panels to the layout's thread tabs: a new tab gets a panel, a closed one loses it, and a
   * tab retargeted to another thread shows that thread. The focused thread tab becomes the one the chrome acts on.
   */
  const syncThreads = (model: ShellModel): ShellStep => {
    const panels = ShellRead.threadPanelsOf(model.panels.layout)
    const open = new Set(panels.map(panel => panel.id))
    const threads = Object.fromEntries(Object.entries(model.threads).filter(([key]) => open.has(key)))
    const commands: Array<ShellCommand> = []
    for (const panel of panels) {
      const threadId = ShellLayout.threadOf(panel)
      const choice = model.agentChoices[threadId] ?? (threadId === '' ? ShellLayout.agentOf(panel) : undefined)
      const thread = {
        threadId,
        title: ShellRead.panelTitle(model, panel) ?? '',
        choice,
        runId: model.runFollow[threadId] ?? '',
        project: ShellLayout.projectOf(panel),
        // The launcher's New project: a new-thread tab that opens on its Clone a repository… form.
        cloning: panel.params['add'] === 'clone',
      }
      const item = threads[panel.id]
      if (item === undefined) {
        const opened = ThreadPanelPart.init()
        threads[panel.id] = showThread(opened.model, thread)
        commands.push(...lifted(opened.commands, toThreads(panel.id)))
      } else if (model.threadSync[panel.id] !== threadId && item.threadView.threadId !== threadId) threads[panel.id] = showThread(item, thread)
    }
    const focused = ShellRead.focusedPanel(model.panels.layout)
    const currentPanel =
      focused?.kind === shellKinds.thread ? focused.id : ([model.lastThreadPanel, model.currentPanel].find(panel => open.has(panel)) ?? panels[0]?.id ?? '')
    // The default layout a page boots with is not the person's choice: only a restored layout's thread tab is remembered.
    const remember = model.panels.restored && focused?.kind === shellKinds.thread && focused.id !== model.lastThreadPanel
    if (remember) commands.push(RememberLastThreadPanel.make({ panel: focused.id }))
    return step(
      {
        ...model,
        threads,
        threadSync: Object.fromEntries(panels.map(panel => [panel.id, ShellLayout.threadOf(panel)])),
        currentPanel,
        lastThreadPanel: remember ? focused.id : model.lastThreadPanel,
        runFollow: {},
      },
      commands,
    )
  }

  /**
   * A URL the browser landed on (Back, Forward, a pasted link, a reload) becomes the page's state: the focused thread
   * and panel through the layout, the Settings section through its dialog or its tab. Nothing here writes the URL back.
   */
  const appliedUrl = (model: ShellModel, state: PageUrlState): ShellStep => {
    const shown = ShellRead.focusedUrlState(model)
    const named = state.panel === '' ? undefined : model.panels.layout.panels[state.panel]
    const commands: Array<ShellCommand> = []
    // A tab of another kind is shown where it is; a panel id this device has no tab for falls back to the kind the
    // link carries, or leaves the view alone when this layout has no panel of that kind either.
    const kindred =
      named ?? (state.thread === '' && state.view !== '' ? Object.values(model.panels.layout.panels).find(panel => panel.kind === state.view) : undefined)
    const differs = shown.thread !== state.thread || shown.panel !== state.panel
    const namesThread = state.thread !== '' || shown.thread !== '' || named !== undefined
    if (kindred !== undefined && kindred.kind !== shellKinds.thread) {
      if (shown.panel !== kindred.id) commands.push(FollowUrlPanel.make({ panel: kindred.id }))
    } else if (differs && namesThread) commands.push(OpenThreadPanel.make({ threadId: state.thread, title: '', replace: true, panel: state.panel }))
    if (state.settings === '') {
      if (!ShellRead.settingsShowing(model)) return step({ ...model, settingsTab: 'general' }, commands)
      return step({ ...closeSettings(model), settingsTab: 'general' }, commands)
    }
    if (!ShellRead.settingsShowing(model)) {
      const opened = openSettings({ ...model, settingsTab: state.settings })
      return step(opened.model, [
        ...commands,
        SettingsSectionsFiltered.make({ query: state.configQ, modified: state.configOnly, origin: state.settingsIn }),
        ...opened.commands,
      ])
    }
    return step({ ...model, settingsTab: state.settings }, [
      ...commands,
      SettingsSectionsFiltered.make({ query: state.configQ, modified: state.configOnly, origin: state.settingsIn }),
    ])
  }

  const applied = (done: ShellStep, message: ShellMessage): ShellStep => {
    const next = update(done.model, message)
    return step(next.model, [...done.commands, ...next.commands])
  }

  /**
   * A plugin's panel kind that asked for a place in the left rail (`PanelKind.rail`) gets one tab per device: the offer
   * lands at the end of the rail's tabs, is written to storage and remembered in the Model, so the person closing it
   * keeps it closed and the next visit offers nothing.
   */
  const railOffers = (model: ShellModel): ShellStep => {
    const offer = railToOffer({
      kinds: options.registry.kinds(),
      open: Object.values(model.panels.layout.panels).map(panel => panel.kind),
      offered: model.railOffered,
    })
    if (offer.length === 0) return step(model)
    // An offer adds a tab quietly: what was on screen stays on screen (a phone shows one panel, and opening one shows
    // it) and the caret stays where it was, so the layout's focus move for an opened tab is dropped.
    const shown = model.panels.layout.groups[model.panels.layout.active ?? '']?.active
    // The rail's own shown tab too: opening the offer there activates it, which hid the thread list behind it.
    const railShown = model.panels.layout.groups[model.panels.layout.docks?.left.group ?? '']?.active
    let done = step({ ...model, railOffered: [...model.railOffered, ...offer] })
    for (const kind of offer) {
      const group = done.model.panels.layout.docks?.left.group ?? null
      const index = group === null ? 0 : (done.model.panels.layout.groups[group]?.panels.length ?? 0)
      done = applied(
        done,
        ShellMessage.GotPanelsMessage({ message: LayoutMessage.OpenedPanel({ kind, params: {}, to: { _tag: 'Dock', side: 'left', index } }) }),
      )
    }
    const restored = [railShown, shown].reduce(
      (current, panel) =>
        panel === undefined ? current : update(current, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel }) })).model,
      done.model,
    )
    // A menu the person opened stays open: the offer lands while the page's plugin UI registers, right after boot.
    const kept = { ...restored, panels: { ...restored.panels, menu: model.panels.menu } }
    // Recorded once the layout that holds the tabs is saved: a reload before then offers them again instead of losing them.
    return step({ ...kept, railOfferSave: kept.panels.revision })
  }

  /**
   * A palette row's or a key's command, run the way a WebMCP call is (golden rule 12): the page's controller decodes its
   * input, checks its authority and precondition and sends the Messages a click sends, which go through this update in
   * order. A row and the `page.*` tool that stands for it take one path; a refusal reopens the palette with its next step.
   * Every step is synchronous once the actions' chunk is here, so the run settles inside this update.
   */
  const ranCommand = (model: ShellModel, command: PaletteCommand, loaded: LoadedShellActions): ShellStep => {
    let done = step(model)
    const error = loaded.commands.runPageCommand({
      command,
      actions: loaded.actions(),
      messages: ShellMessage,
      model: () => done.model,
      dispatch: messages => {
        done = messages.reduce(applied, done)
      },
    })
    return applied(done, ShellMessage.FinishedPageRun({ error }))
  }

  /** The command waiting on the actions' chunk runs once it is here. */
  const ranPage = (model: ShellModel, loaded: LoadedShellActions): ShellStep =>
    model.pageRun === null ? step(model) : ranCommand(model, model.pageRun, loaded)

  /**
   * A row's preview, declared by its action (`ShellAction.preview`): the highlight moved onto a row that shows what it
   * would run, or off it (`ends`). The action paints or puts back; nothing is saved, so a preview costs no write.
   */
  const previewRow = (model: ShellModel, command: PaletteCommand, ends: boolean): ShellStep => {
    const name = ends ? model.palettePreview : command.id.replace(/^page\./u, '')
    if (name === '') return step(model)
    const found = options.shellActions
      .loaded()
      ?.actions()
      .find(each => each.name === name)
    if (found?.preview === undefined) return step({ ...model, palettePreview: ends ? '' : name })
    const told = found.preview({ m: ShellMessage, model, correlationId: '', input: ends ? undefined : command.input })
    return (typeof told === 'string' ? [] : told).reduce(applied, step({ ...model, palettePreview: ends ? '' : name }))
  }

  /**
   * Cancel or Escape: a preview the palette left behind goes back to the theme the page had, then the focus returns to the
   * control the palette was opened from, and only then to the composer.
   */
  const closePalette = (model: ShellModel): ShellStep => {
    const ended = previewRow(model, { id: '', input: {} }, true)
    const closed = { ...ended.model, palette: paletteInitial, paletteFocus: '' }
    return step(closed, [...ended.commands, ReturnFocus.make({ launcher: ended.model.paletteFocus, fallback: composerFallback(ended.model) })])
  }

  /** A command now when the actions' chunk is here, or once it arrives (`page-run` loads it). */
  const runCommand = (model: ShellModel, command: PaletteCommand): ShellStep => {
    const loaded = options.shellActions.loaded()
    return loaded === undefined ? step({ ...model, pageRun: command }) : ranCommand(model, command, loaded)
  }

  /**
   * What a plugin's island asks of the page beyond the layout's own events: one of the page's commands (Settings, a
   * dialog, makes way for what it opens, as a palette row does), a read of what it wrote again, or a look to apply.
   */
  const bodyAsked = (model: ShellModel, event: Schema.Json): ShellStep | undefined => {
    const decoded = Option.getOrUndefined(decodeIslandEvent(event))
    switch (decoded?._tag) {
      // A composer popover's own command (Manage, a panel it opens) makes way for what it opens as well.
      case 'RunCommand':
        return runCommand(
          { ...model, settings: { ...model.settings, isOpen: false }, composerPopover: decoded.command === 'composer.popover' ? model.composerPopover : '' },
          { id: pageCommandId(decoded.command), input: decoded.input },
        )
      case 'LookAsked':
        return step({ ...model, look: { owner: decoded.owner, theme: decoded.theme, layout: decoded.layout } })
      // A plugin list's row pressed: the layout takes it, and past the drag threshold drags it over its drop targets.
      case 'PressedSource':
        return update(
          model,
          toPanels(LayoutMessage.PressedSource({ source: { kind: decoded.kind, params: decoded.params, title: decoded.title }, x: decoded.x, y: decoded.y })),
        )
      default:
        return undefined
    }
  }

  /** Before the actions' chunk arrives (the first moments after boot), the keys answer as the frame would bind them. */
  const pressedEarly = (model: ShellModel, keys: string, from: string): ShellStep => {
    if (keys === 'Mod+K') return model.palette.open ? closePalette(model) : step(openPalette(model, from))
    return update(
      model,
      model.palette.open || model.picker.open || model.composerPopover !== '' ? ShellMessage.DismissedOverlays() : ShellMessage.ClosedSidebar(),
    )
  }

  /**
   * ⌘K and Escape run the command `WebCommands.keys` binds them to on this frame, as a WebMCP driver would. `from` is the
   * control that had the focus: a palette the key opened gives it back on close, as before the key was a command.
   */
  const pressedKey = (model: ShellModel, keys: string, from: string, row: RowObject | undefined): ShellStep => {
    // Mod+. on a focused row is `page.palette.forobject` with that row: Raycast's action panel for the selected item.
    if (keys === 'Mod+.')
      return row === undefined ? step(model) : opened(model, runCommand(model, { id: pageCommandId('palette.forobject'), input: row }), from)
    const loaded = options.shellActions.loaded()
    if (loaded === undefined) return pressedEarly(model, keys, from)
    const command = loaded.commands.keyCommand({ model, keys })
    if (command === undefined) return step(model)
    const ran = opened(model, ranCommand(model, command, loaded), from)
    // ⌘K on a focused row opens the palette as ever, with that row's first actions leading Everything.
    return row === undefined || !ran.model.palette.open || model.palette.open
      ? ran
      : step({ ...ran.model, palette: { ...ran.model.palette, object: row, objectOnly: false } }, ran.commands)
  }

  /** A palette a key opened gives the focus back on close to the control that had it. */
  const opened = (model: ShellModel, ran: ShellStep, from: string): ShellStep =>
    ran.model.palette.open && !model.palette.open ? step({ ...ran.model, paletteFocus: from }, ran.commands) : ran

  /** The pairing ended without the person: an automatic one is checked again, so it pairs anew. */
  const unpaired = (model: ShellModel) =>
    ({ webmcpRequested: false, webmcpPairing: null, webmcpAuto: model.webmcpAuto === 'pairing' ? 'unchecked' : model.webmcpAuto }) satisfies Partial<ShellModel>

  const update = (model: ShellModel, message: ShellMessage): ShellStep => {
    switch (message._tag) {
      case 'ReceivedStatus': {
        // A drop ends the pairing; an automatic one pairs again once the page is back.
        if (message.status !== 'connected') return step({ ...model, ...unpaired(model), status: message.status, reconnected: false })
        // Back after a drop: the views whose code failed to load while it was down ask for it again.
        const retried = layout.layoutUpdate(model.panels, LayoutMessage.RetriedBodies())
        const reconnected = model.status === 'reconnecting' || model.status === 'closed'
        return step(
          {
            ...model,
            status: message.status,
            nextAttempt: null,
            reconnected,
            panels: retried.model,
          },
          [...lifted(retried.commands, toPanels), ...(reconnected ? [CheckBuild.make()] : [])],
        )
      }
      case 'ReceivedNextAttempt':
        return step({ ...model, nextAttempt: message.next })
      case 'ConnectionTicked':
        return step({ ...model, connectionNow: message.now })
      case 'RetriedConnection':
        // The bar's button: Retry now while reconnecting, Reload once closed or once a newer build asks for it.
        if (model.updateReady) return step(model, [ReloadPage.make()])
        if (model.status === 'connected') return step(model)
        return step({ ...model, nextAttempt: null }, [model.status === 'closed' ? ReloadPage.make() : RetryConnection.make()])
      case 'SettledReconnect':
        return step({ ...model, reconnected: false })
      case 'ReceivedUpdate':
        return step({ ...model, updateReady: true })
      case 'UndidRailHide': {
        const undo = model.railUndo
        if (undo === null) return step(model)
        // The side the view was the last of opens again with it.
        const reopened =
          undo.last !== null && folded(model.panels.layout, undo.last)
            ? layout.layoutUpdate(model.panels, LayoutMessage.ToggledDock({ side: undo.last }))
            : { model: model.panels, commands: [] }
        const ran = runCommand(
          { ...model, panels: reopened.model, railUndo: null },
          { id: pageCommandId('rail.hide'), input: { panel: undo.panel, hidden: false } },
        )
        return step(ran.model, [...lifted(reopened.commands, toPanels), ...ran.commands])
      }
      case 'SettledRailUndo':
        return step(model.railUndo?.panel === message.panel ? { ...model, railUndo: null } : model)
      case 'Followed':
        return step({ ...model, follow: { participant: message.participant, name: message.name, color: message.color ?? null, folded: false } })
      // A tucked tag still follows: only the frame's tag goes, into the status bar's chip.
      case 'FoldedFollow':
        return step(model.follow === null ? model : { ...model, follow: { ...model.follow, folded: true } })
      case 'RestoredFollow':
        return step(model.follow === null ? model : { ...model, follow: { ...model.follow, folded: false } })
      case 'Unfollowed':
      case 'InterruptedFollow':
        return step(model.follow === null ? model : { ...model, follow: null })
      // D2: the thread and the scroll follow, the layout never does; a thread the follower cannot read never arrives.
      case 'FollowMoved': {
        const follow = model.follow
        if (follow === null || message.thread === null) return step(model)
        const switched =
          message.thread === ShellRead.currentThreadId(model)
            ? step(model)
            : update(model, ShellMessage.PaletteRan({ action: { _tag: 'SwitchThread', threadId: message.thread, title: '' } }))
        // Someone who replays shares a playhead, not a scroll: the focused tab replays with them once it shows the thread.
        if (message.panel === 'replay' && message.anchor !== null)
          return step(switched.model, [...switched.commands, PresentReplay.make({ participant: follow.participant, name: follow.name, at: message.anchor })])
        // An agent's tool call: its row opens where the agent works, so the follower watches the diff, command or output.
        if (message.panel === 'tool' && message.anchor !== null)
          return step(switched.model, [...switched.commands, PresentTool.make({ callId: message.anchor })])
        const revealed = message.anchor === null ? [] : [RevealFollowed.make({ messageId: message.anchor })]
        return step(switched.model, [...switched.commands, ...revealed])
      }
      case 'FollowToolShown': {
        if (model.follow === null || model.threads[model.currentPanel] === undefined) return step(model)
        const revealed = ThreadViewMessage.RevealedTool({ callId: message.callId, root: 'thread-scroll' })
        return update(model, toThreads(model.currentPanel)({ _tag: 'GotThreadViewMessage', message: revealed }))
      }
      // The presenter's playhead, for the tab that follows them: it opens the replay there, or moves it (thread-replay.ts).
      case 'FollowReplayed': {
        if (model.follow === null || model.threads[model.currentPanel] === undefined) return step(model)
        const presented = ThreadViewMessage.Replay({
          event: ThreadReplayEvent.Presented({ participant: message.participant, name: message.name, at: message.at }),
        })
        return update(model, toThreads(model.currentPanel)({ _tag: 'GotThreadViewMessage', message: presented }))
      }
      case 'ReceivedThreadTitles':
        return step({ ...model, threadTitles: message.threads })
      case 'ReceivedThreadOrder':
        return step({ ...model, threadOrder: message.threads })
      case 'FocusedThreadSearch':
        return step(model, [MoveFocus.make({ selector: '#thread-search' })])
      case 'LocatedUi':
        return step(model, [LocateUiItem.make({ slot: message.slot, item: message.item ?? '' })])
      // The browser landed on another URL: Back, Forward, a reload, a link. The page follows the address bar.
      case 'ChangedUrl':
        return appliedUrl({ ...model, followedUrl: message.search }, PageUrl.decode(message.search))
      case 'RequestedUrl':
        return message.external ? step(model) : appliedUrl(model, PageUrl.decode(message.search))
      case 'WebMcpPairRequested':
        return step({ ...model, webmcpRequested: true, webmcpAuto: 'checked', webmcpError: '', webmcpHidden: false, webmcpMenuOpen: false })
      case 'WebMcpAutoChecked':
        // Turning auto-pair off is still writing the setting: an answer from before the write changes nothing.
        if (model.webmcpAuto === 'off') return step(model)
        if (model.webmcpAuto !== 'unchecked' || model.webmcpRequested || !message.pair) return step({ ...model, webmcpAuto: 'checked' })
        return step({ ...model, webmcpRequested: true, webmcpAuto: 'pairing', webmcpError: '', webmcpHidden: message.folded, webmcpMenuOpen: false })
      case 'WebMcpAutoPairOff':
        return step({ ...model, webmcpRequested: false, webmcpPairing: null, webmcpAuto: 'off', webmcpError: '', webmcpHidden: false, webmcpMenuOpen: false })
      case 'WebMcpAutoPairSaved':
        return step({ ...model, webmcpAuto: 'checked', webmcpError: message.error })
      case 'WebMcpPaired':
        return step(model.webmcpRequested ? { ...model, webmcpPairing: { id: message.id, origin: message.origin, participant: message.participant } } : model)
      case 'WebMcpPairEnded':
        return step({
          ...model,
          webmcpRequested: false,
          webmcpAuto: 'checked',
          webmcpPairing: null,
          webmcpError: message.error,
          webmcpHidden: false,
          webmcpMenuOpen: false,
        })
      case 'WebMcpHid':
        return step({ ...model, webmcpHidden: true, webmcpMenuOpen: false })
      case 'WebMcpShown':
        return step({ ...model, webmcpHidden: false, webmcpMenuOpen: false })
      case 'WebMcpMenuToggled':
        return step({ ...model, webmcpMenuOpen: !model.webmcpMenuOpen })
      case 'ToggledSidebar':
        return step({ ...model, sidebarOpen: !model.sidebarOpen }, [
          MoveFocus.make({ selector: model.sidebarOpen ? '#open-sidebar' : '#sidebar button, #new-thread' }),
        ])
      case 'ClosedSidebar':
        return model.sidebarOpen ? step({ ...model, sidebarOpen: false }, [MoveFocus.make({ selector: '#open-sidebar' })]) : step(model)
      case 'MovedFocus':
        return step(model)
      case 'ReceivedBadge': {
        const known = model.badges[message.kind]
        if (known?.count === message.count && known.tone === message.tone) return step(model)
        const badges = { ...model.badges, [message.kind]: { count: message.count, tone: message.tone } }
        return step({ ...model, badges }, [RememberBadges.make({ badges })])
      }
      case 'LoadedPluginUi': {
        const loaded = { ...model, enabledPlugins: message.enabled, pluginsLoaded: true }
        // A pairing belongs to one kernel generation (`plugins/webmcp/src/pages.ts`), and a tab pairs only once the first
        // generation's plugins loaded: a load while paired is a new generation, which withdrew the pairing.
        if (model.webmcpPairing === null) return railOffers(loaded)
        // An automatic pairing pairs again in the new generation; a clicked one waits for the next click.
        if (model.webmcpAuto === 'pairing') return railOffers({ ...loaded, ...unpaired(model) })
        return railOffers({
          ...loaded,
          webmcpRequested: false,
          webmcpPairing: null,
          webmcpError: 'Tab pairing ended with the plugin reload. Pair again to reconnect.',
          webmcpHidden: false,
          webmcpMenuOpen: false,
        })
      }
      case 'RequestedThreadPanel':
        return step({ ...model, threadPanelRequest: null }, [
          OpenThreadPanel.make({
            threadId: message.request.threadId,
            title: message.request.title,
            replace: !message.request.newTab,
            panel: message.request.panel,
          }),
        ])
      case 'ClosedThreadTabs': {
        const panels = Object.values(model.panels.layout.panels).filter(
          candidate => candidate.kind === shellKinds.thread && message.threads.includes(ShellLayout.threadOf(candidate)),
        )
        return step(
          { ...model, closedThreads: model.closedThreads.filter(thread => !message.threads.includes(thread)) },
          panels.map(panel => CloseThreadTab.make({ panel: panel.id })),
        )
      }
      case 'SyncedThreadPanels':
        return syncThreads(model)
      case 'ChangedInstall':
        return step({ ...model, installable: message.event === 'available' })
      case 'PressedInstall':
        return step({ ...model, installable: false }, [PromptInstall.make({})])
      case 'AnsweredInstall':
        return step({ ...model, installable: message.outcome === 'unavailable' ? false : model.installable })
      case 'OpenedSettings':
        return openSettings({ ...model, sidebarOpen: false })
      case 'ReceivedSettingsPlacement': {
        const placed = { ...model, settingsOpensIn: message.opensIn, settingsRestoring: false }
        return model.settingsRestoring ? openSettings(placed) : step(placed)
      }
      case 'ReceivedSettingsIndex':
        return step({ ...model, settingsIndex: message.index })
      case 'ReceivedRegionLayout':
        return step({ ...model, regionLayout: message.layout })
      case 'MovedStatusItem': {
        const slot = StatusItems.slot
        const prefs = model.regionLayout[slot]
        const drawn = Regions.drawnIds(options.registry.slotItems(slot), prefs)
        const layout = { ...model.regionLayout, [slot]: StatusItems.moved({ prefs, drawn, item: message.item, before: message.before }) }
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout })])
      }
      case 'HidStatusItem': {
        const slot = StatusItems.slot
        const entry = options.registry.slotItems(slot).find(item => item.id === message.item) ?? { id: message.item }
        const layout = { ...model.regionLayout, [slot]: StatusItems.toggled({ prefs: model.regionLayout[slot], entry, hidden: message.hidden }) }
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout })])
      }
      case 'ToggledStatusMenu':
        return step({ ...model, statusMenu: message.open })
      case 'ToggledContextColumn': {
        const contextColumn = { ...model.contextColumn, open: message.open }
        return step({ ...model, contextColumn }, [RememberContextColumn.make({ state: contextColumn })])
      }
      case 'FoldedContextCard': {
        const contextColumn = foldedCard(model.contextColumn, message)
        return step({ ...model, contextColumn }, [RememberContextColumn.make({ state: contextColumn })])
      }
      case 'RanStatusMenu':
        return runCommand({ ...model, statusMenu: false }, message.command)
      case 'ReceivedPanelNames':
        return step({ ...model, panelNames: message.names })
      case 'RenamedPanel': {
        const { [message.kind]: _previous, ...others } = model.panelNames
        const declared = options.registry.declaredTitle(message.kind)
        const names = message.title === '' || message.title === declared ? others : { ...others, [message.kind]: message.title }
        return step({ ...model, panelNames: names }, [TabMenu.saveNames.make({ names })])
      }
      case 'OpenedSettingsTab':
        return step(closeSettings(model), [OpenSettingsTab.make(settingsTabArgs(model)), ...loadingSettings()])
      case 'ToggledSettingsSize':
        return step({ ...model, settingsExpanded: !model.settingsExpanded })
      case 'DialogChanged':
        return step({ ...model, dialog: message.dialog, dialogDrawn: message.dialog ?? model.dialogDrawn })
      case 'AnsweredDialog':
        return model.dialog?.id === message.id ? step(model, [AnswerDialog.make({ id: message.id, choice: message.choice, by: message.by })]) : step(model)
      case 'DialogAnswered':
        return step(model)
      case 'ToggledPicker':
        return model.picker.open
          ? step({ ...model, picker: pickerClosed(model.picker) }, [focusChip(model)])
          : step({ ...model, picker: pickerOpened(model.picker) })
      // Escape closes the picker twice — the popover's own `Closed`, then the shell's `DismissedOverlays` — and each step
      // that closes it hands the focus back to the chip. Only the close that found it open moves the caret: the second
      // command lands a task later, after the person has typed in the composer, and pulls the caret back to the chip.
      case 'ClosedPicker':
        return model.picker.open ? step({ ...model, picker: pickerClosed(model.picker) }, [focusChip(model)]) : step(model)
      // One popover at a time over the card, the picker included; closing it gives the caret back to the draft.
      case 'OpenedComposerPopover':
        return message.item === ''
          ? step({ ...model, composerPopover: '' }, model.composerPopover === '' ? [] : focusComposer(model))
          : step({ ...model, composerPopover: message.item, picker: pickerClosed(model.picker), palette: paletteInitial })
      case 'PickerTyped':
        return step({ ...model, picker: { ...model.picker, query: message.value, active: '' } })
      case 'PickerMoved':
        return step({ ...model, picker: { ...model.picker, active: message.key } })
      case 'PickerCatalog':
        return step({ ...model, picker: { ...model.picker, agents: message.agents, models: message.models, loading: false, error: '' } })
      case 'PickerFailed':
        return step({ ...model, picker: { ...model.picker, loading: false, error: message.message } })
      case 'PickerRan': {
        const row = Picker.rows(model.picker).find(candidate => candidate.key === message.key)
        if (row === undefined || !row.available) return step(model)
        const item = ShellRead.currentThread(model)
        const picked = Picker.choiceOfRow(row, item?.threadView.agent.id ?? '', model.picker.agents)
        const choice = { id: picked.agentId, model: picked.model, effort: item?.threadView.effort ?? '' }
        const threadId = item?.threadView.threadId ?? ''
        const choiceKey = threadId === '' ? newThreadChoiceKey : threadId
        const threads =
          item === undefined
            ? model.threads
            : {
                ...model.threads,
                [model.currentPanel]: { ...item, threadView: { ...item.threadView, agent: { id: choice.id, model: choice.model }, agentPicked: true } },
              }
        return step({ ...model, picker: pickerClosed(model.picker), threads, agentChoices: { ...model.agentChoices, [choiceKey]: choice } }, [focusChip(model)])
      }
      // The composer's agent menu (owner round 51): an agent profile runs on its own model, so the choice names no model.
      case 'PickerAgent': {
        const item = ShellRead.currentThread(model)
        if (item === undefined) return step(model)
        const threadId = item.threadView.threadId
        const choiceKey = threadId === '' ? newThreadChoiceKey : threadId
        const choice = { id: message.agent, model: '', effort: item.threadView.effort }
        return step({
          ...model,
          threads: { ...model.threads, [model.currentPanel]: { ...item, threadView: { ...item.threadView, agent: { id: choice.id, model: choice.model } } } },
          agentChoices: { ...model.agentChoices, [choiceKey]: choice },
        })
      }
      // The effort row keeps the picker open: the model is the next thing a person often changes.
      case 'PickerEffort': {
        const item = ShellRead.currentThread(model)
        if (item === undefined) return step(model)
        const threadId = item.threadView.threadId
        const choiceKey = threadId === '' ? newThreadChoiceKey : threadId
        const choice = { id: item.threadView.agent.id, model: item.threadView.agent.model, effort: message.effort }
        return step({
          ...model,
          threads: { ...model.threads, [model.currentPanel]: { ...item, threadView: { ...item.threadView, effort: message.effort } } },
          agentChoices: { ...model.agentChoices, [choiceKey]: choice },
        })
      }
      case 'OpenedPalette':
        return step(model.palette.open ? model : openPalette(model, message.from))
      case 'OpenedObjectPalette':
        return step({ ...model, picker: pickerInitial, palette: Palette.seeded(model.palette, { object: message.object, objectOnly: true }) })
      case 'SteppedHistory':
        return step(model, [StepHistory.make({ delta: message.delta })])
      // The place the page landed on is one entry of the arrows' history: the list beside them reads it.
      case 'VisitedPlace': {
        const place = { thread: message.thread, panel: message.panel, view: message.view, settings: message.settings }
        const label = HistoryMenu.labelOf(model, place, kind => registry.kind(kind)?.title)
        if (label === '' || message.search === '') return step(model)
        return step({ ...model, history: HistoryMenu.visited(model.history, { search: message.search, label }) })
      }
      case 'ToggledHistoryMenu':
        return step(model.historyMenu === message.open ? model : { ...model, historyMenu: message.open })
      // A row of the list: the page goes back to that place, as following a link to it would (and closes the list).
      case 'PickedVisit':
        return appliedUrl({ ...model, historyMenu: false }, PageUrl.decode(message.search))
      case 'ClosedPalette':
        return closePalette(model)
      case 'PressedShortcut':
        return pressedKey(model, message.keys, message.from, message.row)
      case 'DismissedOverlays':
        if (model.palette.open) return closePalette(model)
        if (model.composerPopover !== '') return step({ ...model, composerPopover: '' }, focusComposer(model))
        return model.picker.open ? step({ ...model, picker: pickerClosed(model.picker) }, [focusChip(model)]) : step(model)
      // The palette's highlight moved onto a row that previews what it would run, or off it (the theme quick pick).
      case 'PalettePreviewed':
        return previewRow(model, message.command, message.ends)
      // A command typed into the palette (`page.palette.open`): the body mounts again with the query as its seed.
      case 'PaletteTyped':
        return step({ ...model, palette: Palette.seeded(model.palette, { query: message.value }) })
      case 'PaletteAnswered':
        return step({ ...model, palette: paletteInitial, paletteRequest: null }, focusComposer(model))
      // A refused approval, rejection, interrupt or resume reopens the palette with the reason.
      case 'PaletteFailed':
        return step({ ...model, palette: Palette.seeded(model.palette, { error: message.message }), paletteRequest: null })
      // A palette open before the chunk arrived lists the actions now; a palette row's action waiting on it runs.
      case 'LoadedShellActions': {
        const listed = { ...model, palette: { ...model.palette } }
        const loaded = options.shellActions.loaded()
        return loaded === undefined ? step(listed) : ranPage(listed, loaded)
      }
      case 'FinishedPageRun':
        return step({ ...model, pageRun: null, palette: message.error === '' ? model.palette : Palette.seeded(model.palette, { error: message.error }) })
      case 'PaletteRan':
        return paletteRan(model, message.action)
      // A New thread asked for in the same command opens first, so the text lands in its message box, not the old tab's.
      case 'WroteDraft': {
        const shown = shownNow(step(model))
        const key = shown.model.currentPanel
        const drafted = update(
          shown.model,
          ShellMessage.GotThreadsMessage({ key, message: { _tag: 'GotThreadViewMessage', message: { _tag: 'UpdatedDraft', value: message.text } } }),
        )
        return step(drafted.model, [...shown.commands, ...drafted.commands])
      }
      // A palette row names the command it runs; the palette makes way for what it asked for. The revision carries on, so a
      // command that reopens it (a second tool's form) mounts a fresh body instead of keeping the one keyed like it.
      case 'PaletteCommandRan': {
        const ran = runCommand(
          // The row the palette opened on stays with a form its action opens, so the form fills the row's id.
          {
            ...model,
            palette: { ...paletteInitial, revision: model.palette.revision, object: model.palette.object, objectOnly: model.palette.objectOnly },
            picker: pickerClosed(model.picker),
          },
          message.command,
        )
        return ran.model.palette.open
          ? ran
          : step({ ...ran.model, palette: { ...ran.model.palette, object: null, objectOnly: false } }, [...ran.commands, ...focusComposer(model)])
      }
      // A control's press keeps the focus where it was (a dialog it opens gives it back there); the phone's menu holding the
      // control makes way for what it opened.
      case 'PressedCommand':
        return runCommand({ ...model, sidebarOpen: false }, message.command)
      case 'GotThreadsMessage': {
        const item = model.threads[message.key]
        if (item === undefined) return step(model)
        const next = ThreadPanelPart.update(item, message.message)
        const threads = { ...model.threads, [message.key]: next.model }
        const asked = next.model.outbox === null ? { ...model, threads } : threadPanelAsked({ ...model, threads }, next.model.outbox, message.key)
        // A dock row asked for another panel (the thread's processes, its subagents): only the shell knows the layout.
        const opening =
          next.model.outbox?._tag === 'OpenPanel' ? [OpenedIslandPanel.make({ kind: next.model.outbox.kind, params: next.model.outbox.params })] : []
        return step(asked, [...lifted(next.commands, toThreads(message.key)), ...opening])
      }
      // An archived thread's tab closes (QA #13): it is read-only now. A batch archives several in one go: each joins the
      // list, so none overwrites another before the tabs close.
      case 'ThreadLeftList':
        return step({ ...model, closedThreads: [...model.closedThreads, message.threadId] })
      case 'GotConfigMessage':
      case 'GotPluginManagerMessage':
        return step({ ...model, pluginManager: ChromeParts.pluginManagerUpdate(model.pluginManager, message.message) })
      case 'GotSettingsMessage':
        return step({
          ...model,
          settings: { ...model.settings, isOpen: message.message._tag === 'RequestedOpen' },
          settingsShown: model.settingsShown || message.message._tag === 'RequestedOpen',
          settingsOpening: false,
        })
      // Its empty list's "Install a plugin" opens the manager's Install form, which sits in the same Settings tab.
      case 'GotPluginsMessage':
        return step(EmptyActions.openPluginInstall(model))
      case 'GotOnboardingMessage':
        return step({ ...model, onboarding: ChromeParts.onboardingUpdate(model.onboarding, message.message) })
      case 'GotShortcutsMessage': {
        const shortcuts = ChromeParts.shortcutsUpdate(model.shortcuts, message.message)
        // The sheet closing gives the focus back the way the palette does: to what `?` was pressed on, else the composer.
        const closing = model.shortcuts.open && !shortcuts.open
        return step({ ...model, shortcuts }, closing ? [ReturnFocus.make({ launcher: model.shortcuts.from, fallback: composerFallback(model) })] : [])
      }
      case 'GotThemeMessage': {
        const next = ThemePart.update(model.theme, message.message)
        return step(
          { ...model, theme: next.model },
          lifted(next.commands, inner => ShellMessage.GotThemeMessage({ message: inner })),
        )
      }
      case 'GotPanelsMessage': {
        const drop = layout.helpers.droppedSource(model.panels, message.message)
        if (drop !== undefined && drop.source.kind === shellKinds.thread) return droppedThread(model, drop)
        // A strip's `+` is a new tab in that group: a plugin's launcher of views when one is on, else New thread.
        if (message.message._tag === 'RequestedNewTab') return runCommand(model, { id: pageCommandId('tab.new'), input: { group: message.message.group } })
        if (message.message._tag === 'RequestedRailOrganize') {
          const closed = layout.layoutUpdate(model.panels, message.message)
          return runCommand({ ...model, panels: closed.model }, { id: pageCommandId('rail.organize'), input: { side: message.message.side } })
        }
        const asked = message.message._tag === 'BodyEmitted' ? bodyAsked(model, message.message.event) : undefined
        if (asked !== undefined) return asked
        const edited = message.message
        const removed = edited._tag === 'EditedRail' && edited.edit._tag === 'SetHidden' && edited.edit.hidden ? edited.edit.panel : undefined
        const updated = layout.layoutUpdate(model.panels, message.message)
        // The last view removed from a side's strip folds that side away with it (VS Code hides an emptied activity bar).
        const last = removed === undefined ? null : emptiedSide(updated.model.layout, removed)
        const fold =
          last !== null && !folded(updated.model.layout, last)
            ? layout.layoutUpdate(updated.model, LayoutMessage.ToggledDock({ side: last }))
            : { model: updated.model, commands: [] }
        const next = { model: fold.model, commands: [...updated.commands, ...fold.commands] }
        // A view removed from the strip leaves a toast with Undo (DSH and Linear undo a removal instead of asking first).
        const railUndo = removed === undefined ? model.railUndo : { panel: removed, title: railTitle(model, removed), last }
        // The tab menu's submenu goes with the menu it was open in.
        const submenu = TabMenu.openFor(next.model.menu) === TabMenu.openFor(model.panels.menu) ? model.tabSubmenu : ''
        // The phone's menu makes way for a panel an island in it opened (the inbox bell's rows), as a row's command does.
        const shown = (panels: typeof model.panels) =>
          Object.values(panels.layout.groups)
            .map(group => group.active)
            .join(' ')
        const opened = message.message._tag === 'BodyEmitted' && shown(next.model) !== shown(model.panels)
        // A Settings row dragged out of the dialog: the modal backdrop takes the presses a drop target needs, so the
        // dialog closes once the press becomes a drag and the layout's own drop zones show through.
        const draggedFromSettings =
          next.model.gesture.value === 'dragging' && next.model.gesture.context.source?.kind === shellKinds.settingsSection && model.settings.isOpen
        const base = draggedFromSettings ? closeSettings(model) : model
        const offerSaved = model.railOfferSave !== null && next.model.saved >= model.railOfferSave
        return step(
          {
            ...base,
            panels: next.model,
            tabSubmenu: submenu,
            sidebarOpen: opened ? false : base.sidebarOpen,
            railUndo,
            railOfferSave: offerSaved ? null : model.railOfferSave,
          },
          [...lifted(next.commands, toPanels), ...(offerSaved ? [RememberRailOffered.make({ kinds: model.railOffered })] : [])],
        )
      }
      case 'RanTabMenu': {
        // The caret goes back to the tab first; a command that moves it (a closed tab, an edited title) runs after.
        const closed = layout.layoutUpdate(model.panels, LayoutMessage.ToggledMenu({ menu: null }))
        const ran = runCommand({ ...model, panels: closed.model, tabSubmenu: '' }, message.command)
        // A title field it opened takes the caret itself: handing it to a rail item after would blur and close the field.
        const fieldOpened = ran.model.tabTitle !== null && model.tabTitle === null
        const back = fieldOpened ? [] : [MoveFocus.make({ selector: `#wb-tab-${message.panel}` })]
        return step(ran.model, [...lifted(closed.commands, toPanels), ...back, ...ran.commands])
      }
      case 'ClosedTabMenu': {
        if (TabMenu.openFor(model.panels.menu) !== message.panel) return step(model)
        // Back to what opened it: the tab, or the thread's ⋯ (owner round 22: every popover gives its trigger the focus back).
        const anchor = TabMenu.anchorFor(model.panels.menu) ?? `wb-tab-${message.panel}`
        const closed = layout.layoutUpdate(model.panels, LayoutMessage.ToggledMenu({ menu: null }))
        return step({ ...model, panels: closed.model, tabSubmenu: '' }, [
          ...lifted(closed.commands, toPanels),
          MoveFocus.make({ selector: `[id="${anchor}"]` }),
        ])
      }
      case 'ToggledTabSubmenu':
        return step({ ...model, tabSubmenu: message.submenu })
      case 'BeganTabTitle': {
        const panel = model.panels.layout.panels[message.panel]
        if (panel === undefined) return step(model)
        return step({ ...model, tabTitle: { panel: panel.id, value: shownTitle(model, panel) } })
      }
      case 'TypedTabTitle':
        return model.tabTitle === null ? step(model) : step({ ...model, tabTitle: { ...model.tabTitle, value: message.value } })
      case 'CommittedTabTitle':
        return committedTitle(model)
      case 'CancelledTabTitle':
        return model.tabTitle === null ? step(model) : step({ ...model, tabTitle: null }, [MoveFocus.make({ selector: `#wb-tab-${model.tabTitle.panel}` })])
      // A new title shows at once: the thread list's titles are what a thread tab reads, and `threads.watch` confirms it.
      case 'ActedOnThread': {
        const act = message.act
        const threadTitles =
          act._tag === 'Rename'
            ? model.threadTitles.map(thread => (thread.threadId === message.threadId ? { ...thread, title: act.title } : thread))
            : model.threadTitles
        return step({ ...model, threadTitles }, [TabMenu.act.make({ threadId: message.threadId, act })])
      }
      case 'GotIslandHostMessage':
        return islandAsked(model, message.message)
      case 'GotSettingsSectionsMessage': {
        const next = SettingsSectionsPart.update(model.settingsSections, message.message)
        return step(
          { ...model, settingsSections: next.model, settingsTab: next.selected ?? model.settingsTab },
          lifted(next.commands, inner => ShellMessage.GotSettingsSectionsMessage({ message: inner })),
        )
      }
    }
  }

  /**
   * A thread list row dropped on the layout runs `page.thread.open` with the drop target, the command an agent or a test
   * runs for the same result (golden rule 12); the layout only ends its gesture.
   */
  const droppedThread = (model: ShellModel, drop: SourceDrop): ShellStep => {
    const settled = layout.layoutUpdate(model.panels, LayoutMessage.GestureCancelled())
    const threadId = drop.source.params['threadId']
    if (typeof threadId !== 'string' || threadId === '') return step({ ...model, panels: settled.model })
    const input = drop.source.title === undefined ? { threadId, to: drop.to } : { threadId, title: drop.source.title, to: drop.to }
    return runCommand({ ...model, panels: settled.model }, { id: pageCommandId('thread.open'), input })
  }

  /**
   * A thread tab's edited title renames the thread (`page.thread.rename`, the command an agent or the palette runs); a
   * blank or unchanged title renames nothing. The caret goes back to the tab.
   */
  const committedTitle = (model: ShellModel): ShellStep => {
    const editing = model.tabTitle
    if (editing === null) return step(model)
    const panel = model.panels.layout.panels[editing.panel]
    const settled = step({ ...model, tabTitle: null }, [MoveFocus.make({ selector: `#wb-tab-${editing.panel}` })])
    const threadId = panel === undefined ? '' : TabMenu.threadIdOf(model, panel)
    const title = editing.value.trim()
    if (panel === undefined || title === shownTitle(model, panel)) return settled
    // Any other tab names its kind: the person's name for it (`page.panel.rename`), a blank one gives the plugin's back.
    if (panel.kind !== shellKinds.thread) {
      const named = runCommand(settled.model, { id: pageCommandId('panel.rename'), input: { kind: panel.kind, title } })
      return step(named.model, [...settled.commands, ...named.commands])
    }
    if (threadId === '' || title === '') return settled
    const ran = runCommand(settled.model, { id: pageCommandId('thread.rename'), input: { threadId, title } })
    return step(ran.model, [...settled.commands, ...ran.commands])
  }

  const islandAsked = (model: ShellModel, message: IslandHostMessage): ShellStep =>
    message._tag === 'OpenPanel' ? step(model, [OpenedIslandPanel.make({ kind: message.kind, params: message.params })]) : step(model)

  const paletteRan = (model: ShellModel, action: Extract<ShellMessage, { readonly _tag: 'PaletteRan' }>['action']): ShellStep => {
    switch (action._tag) {
      // A command opening a tool's form (`page.palette.tool`): the body mounts on it and runs it itself.
      case 'OpenTool':
      case 'RunTool':
        return step({
          ...model,
          picker: pickerClosed(model.picker),
          palette: Palette.seeded(model.palette, { tool: action.operation, objectOnly: model.palette.object !== null }),
        })
      case 'Page':
        return step({ ...model, palette: paletteInitial, pageRun: { id: pageCommandId(action.name), input: action.input } }, focusComposer(model))
      case 'Approve':
      case 'Reject':
      case 'Interrupt':
      case 'Operation':
        return step({ ...model, paletteRequest: action, palette: paletteInitial })
      // The drawer's own row opens it: the page it opens is behind the drawer, so the drawer closes here too.
      // DSH's New thread opens a tab of its own beside the thread on screen (owner round 9); a tab already on the
      // new-thread page is reused rather than doubled.
      case 'NewThread': {
        const fresh = ShellRead.focusedUrlState(model).thread === ''
        const opened = openThreadFrom(model, '', '')
        return step({ ...opened, sidebarOpen: false, threadPanelRequest: { threadId: '', title: '', newTab: !fresh, panel: '' } }, [
          MoveFocus.make({ selector: ShellRead.inCurrent(model, '#message-draft') }),
        ])
      }
      case 'SwitchThread':
        return step(
          openThreadFrom(model, action.threadId, action.title),
          action.focus === true ? [MoveFocus.make({ selector: ShellRead.inCurrent(model, '#message-draft') })] : focusComposer(model),
        )
      case 'ChangeModel':
        return step({ ...model, palette: paletteInitial, picker: pickerOpened(model.picker) }, [MoveFocus.make({ selector: '#picker-search' })])
    }
  }

  /**
   * The page's first state: the shell's seed, then Settings on the section the URL names (the thread and panel a link
   * carries are applied by the layout store's load).
   */
  const init = (search: string): ShellStep => {
    const state = PageUrl.decode(search)
    const panels = layout.layoutInit()
    const theme = ThemePart.init()
    const model: ShellModel = {
      status: 'connecting',
      nextAttempt: null,
      connectionNow: 0,
      reconnected: false,
      updateReady: false,
      railUndo: null,
      follow: null,
      webmcpRequested: false,
      webmcpAuto: 'unchecked',
      webmcpPairing: null,
      webmcpError: '',
      webmcpHidden: false,
      webmcpMenuOpen: false,
      sidebarOpen: false,
      settingsTab: state.settings === '' ? 'general' : state.settings,
      agentChoices: {},
      palette: paletteInitial,
      paletteFocus: '',
      paletteRequest: null,
      palettePreview: '',
      pageRun: null,
      picker: pickerInitial,
      composerPopover: '',
      threadPanelRequest: null,
      closedThreads: [],
      threadSync: {},
      currentPanel: '',
      lastThreadPanel: readLastThreadPanel(),
      runFollow: {},
      followedUrl: search,
      history: [],
      historyMenu: false,
      installable: false,
      enabledPlugins: [],
      railOffered: readRailOffered(),
      railOfferSave: null,
      badges: readBadges(),
      pluginsLoaded: false,
      settingsExpanded: false,
      regionLayout: {},
      statusMenu: false,
      contextColumn: readContextColumn(),
      panelNames: {},
      settingsOpensIn: 'tab',
      settingsRestoring: false,
      settingsIndex: { plugins: [], modified: [] },
      settingsShown: false,
      settingsOpening: false,
      dialog: null,
      dialogDrawn: null,
      threadTitles: [],
      threadOrder: [],
      threads: {},
      threadList: {},
      config: {},
      pluginManager: { installOpen: false, disable: '', asks: 0 },
      settings: { id: 'settings', isOpen: false },
      plugins: {},
      onboarding: ChromeParts.onboardingInitial,
      shortcuts: { open: false, from: '' },
      theme: theme.model,
      look: ChromeParts.lookInitial,
      accounts: {},
      harnesses: {},
      panels: panels.model,
      tabSubmenu: '',
      tabTitle: null,
      islandHost: {},
      settingsSections: SettingsSectionsPart.init(),
    }
    const started: ReadonlyArray<ShellCommand> = [
      ...lifted([ChromeParts.loadOnboarding({})], message => ShellMessage.GotOnboardingMessage({ message })),
      ...lifted(theme.commands, message => ShellMessage.GotThemeMessage({ message })),
      ...lifted(panels.commands, toPanels),
    ]
    // Where Settings opens is a config read that has not answered yet: opening now would always open the default tab.
    return step(state.settings === '' ? model : { ...model, settingsRestoring: true }, started)
  }

  /**
   * A thread a message asked to show is shown by the same update: the tab is retargeted and its panel reset before the
   * next key, so a draft typed right after New thread lands in the new thread, not in the tab's previous one.
   */
  const shownNow = (result: ShellStep): ShellStep => {
    const request = result.model.threadPanelRequest
    if (request === null) return result
    const opened = update(result.model, ShellMessage.RequestedThreadPanel({ request }))
    const rest = opened.commands.filter(command => command.name !== 'OpenThreadPanel')
    const moved = update(opened.model, toPanels(LayoutMessage.OpenedPanel(openingOf(request))))
    const synced = syncThreads(moved.model)
    return step(synced.model, [...result.commands, ...rest, ...moved.commands, ...synced.commands])
  }

  return { init, update: (model: ShellModel, message: ShellMessage) => shownNow(update(model, message)), layout }
}

export type ShellUpdate = ReturnType<typeof makeShellUpdate>
