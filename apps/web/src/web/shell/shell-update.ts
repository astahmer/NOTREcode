import { pageCode } from '@notrecode/web-plugin/page-part'
import { Command, Component } from '@effect/ui'
import { chunkTries } from '@notrecode/transport/chunk-tries'
import { scopedProjectAttribute } from '@notrecode/web-plugin/page-focus'
import { composerSeat } from '@notrecode/web-plugin/composer-route'
import { toasts } from '@notrecode/web-plugin/toast'
import { ThreadModelRoute } from '@notrecode/web-plugin/agent-reads'
import { PageCommandRuns } from '@notrecode/runtime-contracts/ui'
import { pageSettings } from '@notrecode/web-plugin/page-settings'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { describeError } from '../errors.ts'
import type { DialogHost } from '@notrecode/ui-control/dialog'
import type { Registry } from '@notrecode/docklayout/ui/body'
import { LayoutMessage, LayoutModel, needsReload } from '@notrecode/docklayout/ui/model'
import { FocusSelector, layoutCommands, makeLayoutPart, type SourceDrop } from '@notrecode/docklayout/ui/update'
import { IslandEvents } from '@notrecode/web-plugin'
import { Clock, Effect, Layer, Match, Option, Record, Schedule, Schema } from 'effect'
import { BuildSkew } from '../build-skew.ts'
import { ReloadMoment } from '../reload-moment.ts'
import { promptInstall } from '../install.ts'
import { KernelClient } from '../kernel-client.ts'
import type { PageActions } from '../shell-actions.ts'
import { type PaletteCommand, pageCommandId } from '@notrecode/web-plugin/palette-command'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import type { PageCommands } from '../ui-control/run-command.ts'
import { keymapCommandOf } from '../ui-control/keymap-command.ts'
import { webKeyContext } from './key-context.ts'
import { PageUrl, type PageUrlState, SettingsOrigin } from '../url-state.ts'
import { Palette, paletteInitial } from '../views/palette.ts'
import type { RowObject } from '../views/row-object.ts'
import { ChromeParts, type IslandHostMessage, SettingsDialogMessage } from './chrome-parts.ts'
import { type Layout, type Panel, Layouts } from '@notrecode/runtime-contracts/layout'
import { RememberContextColumn, ContextColumnStore } from './context-column-state.ts'
import { SideChatPart } from './side-chat-part.ts'
import { type OpenSideChat, RememberSideChatColumn, SideChatColumnStore, SideChatKey } from './side-chat-state.ts'
import { HistoryMenu } from './history-menu.ts'
import { readBadges, RememberBadges } from './badge-cache.ts'
import { KindCache } from './kind-cache.ts'
import { PhoneBarCache } from './phone-bar-cache.ts'
import { DrawnLayout } from './drawn-layout.ts'
import { UnsentLayout } from './unsent-layout.ts'
import { readLastThreadPanel, RememberLastThreadPanel } from './last-thread.ts'
import {
  type QuickAction,
  builtinQuickActionOf,
  defaultQuickActions,
  quickActionAddPlan,
  quickActionItems,
  readQuickActionUsage,
  readRememberedQuickAction,
  rememberedOf,
  RememberQuickAction,
  replaceSlotOf,
  replacedQuickAction,
  repeatActionOf,
  isCommandQuickAction,
} from './quick-actions.ts'
import { SaveQuickActions } from './quick-actions-store.ts'
import { SaveSearchPins } from './search-pins-store.ts'
import { SearchPins } from '../views/search-pins.ts'
import { railToOffer, readRailOffered, RememberRailOffered } from '@notrecode/web-plugin/rail-offers'
import { pageOperations } from '@notrecode/web-plugin/page-sources'
import { SettingsSectionsMessage, SettingsSectionsPart } from '@notrecode/web-plugin/settings-sections-part'
import { ShareIntent } from '@notrecode/web-plugin/share-intent'
import { type ShellBodyRequirements, ShellLayout, shellKinds } from './shell-layout.ts'
import { askedOf, RunAsked, RunAskedEvent, ShellMessage, type PageRunPlace, type ShellModel } from './shell-model.ts'
import { ShellToast } from './shell-toast.ts'
import { ShellRead } from './shell-read.ts'
import { PhonePlaces } from './phone-places.ts'
import { pageRegistry as registry } from './page-registry.ts'
import { WebKeys } from '../ui-control/key-bindings.ts'
import { Regions, ShellRegions } from './regions.ts'
import { StatusItems } from './status-items.ts'
import { contextCardsRegion } from '../views/context-arrangement.ts'
import { ClosedTabs } from './closed-tabs.ts'
import { TabMenu } from './tab-menu.ts'
import { ThemePart } from './theme-part.ts'
import { showThread, ThreadPanelMessage, type ThreadPanelModel, type ThreadPanelOut, ThreadPanelPart } from '@notrecode/threads/web/thread-panel-part'
import { ThreadViewMessage } from '@notrecode/threads/web/thread-view-part'
import { ThreadReplayEvent } from '@notrecode/threads/web/thread-replay'

/**
 * The Effect UI shell root's update (`plans/30-effect-ui.md` §6), translated from `main.ts`: every message
 * branch, the thread panels matched to the layout, the URL the page follows, Settings, the palette and the picker. Each
 * child's Commands are wrapped into the shell's own messages; the kernel Commands are services the root provides.
 */

const decodeIslandEvent = Schema.decodeUnknownOption(IslandEvents)

const readRoute = Schema.decodeUnknownOption(ThreadModelRoute)

class ReadInstallationRoute extends Command.Service<ReadInstallationRoute>()('ReadInstallationRoute', {
  args: {},
  success: ShellMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        readSettings(['agent-loop.modelRoute']).pipe(
          Effect.map(([route]) => ShellMessage.ReceivedInstallationRoute({ route: Option.getOrNull(readRoute(route)) })),
          Effect.orElseSucceed(() => ShellMessage.ReceivedInstallationRoute({ route: null })),
          Effect.provideService(KernelClient, client),
        )
    }),
  )
}

/** The reconnect bar's Retry now: the transport dials at once (`TransportClient.retryNow`) and nothing waits any more. */
class RetryConnection extends Command.Service<RetryConnection>()('RetryConnection', { args: {}, success: ShellMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () => Effect.as(client.retryNow, ShellMessage.ReceivedNextAttempt({ next: null }))
    }),
  )
}

/** Settings' Restore defaults: each named setting leaves the config file (`config.unset`); the page says what changed, or why not. */
class RestoreSettings extends Command.Service<RestoreSettings>()('RestoreSettings', {
  args: { keys: Schema.Array(Schema.String) },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ keys }) =>
        Effect.forEach(keys, key => pageSettings.of().unsetInstallation({ key }).pipe(Effect.provideService(KernelClient, client)), {
          discard: true,
        }).pipe(
          Effect.match({
            onSuccess: () =>
              toasts.show({ message: keys.length === 1 ? 'Restored 1 setting to its default.' : `Restored ${keys.length} settings to their defaults.` }),
            onFailure: error => toasts.show({ message: `Restore defaults failed: ${describeError(error)} Reset each setting from its row.` }),
          }),
          Effect.as(Component.noop),
        )
    }),
  )
}

/** A warning's step, taken through the operation its CLI command runs; the page says what changed, or why not. */
class RunHint extends Command.Service<RunHint>()('RunHint', {
  args: { action: HintActions.HintAction },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ action }) =>
        HintActions.run(client, action).pipe(
          Effect.match({
            onSuccess: () => {
              const message = HintActions.done(action)
              if (message !== undefined) toasts.show({ message })
            },
            onFailure: error => toasts.show({ message: `${HintActions.label(action)} failed: ${describeError(error)}` }),
          }),
          Effect.as(Component.noop),
        )
    }),
  )
}

/**
 * The operation a question named, run once the person confirmed it: the page holds the run, not the control that asked
 * and not the subscription that asked it, so a second question arriving meanwhile reports itself and lets this one finish.
 * A name no plugin declared runs nothing, and says that instead (`asked-run.ts`, loaded with the first answer).
 */
class RunAnsweredAsk extends Command.Service<RunAnsweredAsk>()('RunAnsweredAsk', {
  args: { asked: RunAsked },
  success: Component.Noop,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ asked }) =>
        pageCode(() => import('./asked-run.ts')).pipe(
          Effect.flatMap(module => module.runAsked(client, asked)),
          Effect.as(Component.noop),
        )
    }),
  )
}

/** Calls the operation a page command opens its panel from. Queued: a second press waits for the first, which it never cancels. */
class OpenAnswered extends Command.Service<OpenAnswered>()('OpenAnswered', {
  args: {
    operation: Schema.String,
    input: Schema.Record(Schema.String, Schema.Json),
    kind: Schema.String,
    params: Schema.Record(Schema.String, Schema.Json),
    answered: Schema.Record(Schema.String, Schema.String),
    press: Schema.String,
    correlationId: Schema.optionalKey(Schema.String),
  },
  success: ShellMessage,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ operation, input, kind, params, answered, press, correlationId }) =>
        client.invokeById(operation, input, correlationId === undefined ? undefined : { correlationId }).pipe(
          Effect.map(answer => {
            const named = Record.getSomes(Record.map(answered, field => Option.fromUndefinedOr(PageCommandRuns.textOf(answer, field))))
            return ShellMessage.AnsweredPanel({ press, kind, params: { ...params, ...named } })
          }),
          Effect.catch(error => Effect.succeed(ShellMessage.RefusedPanel({ press, message: describeError(error) }))),
        )
    }),
  )
}

export const shellCommands = Layer.mergeAll(
  ThreadPanelPart.layer,
  ThemePart.layer,
  TabMenu.layer,
  SideChatPart.layer,
  StatusItems.save.layer,
  SaveQuickActions.layer,
  SaveSearchPins.layer,
  layoutCommands,
  RetryConnection.layer,
  ReadInstallationRoute.layer,
  RunHint.layer,
  RestoreSettings.layer,
  RunAnsweredAsk.layer,
  OpenAnswered.layer,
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
        ? Effect.all(
            { actions: load, commands: pageCode(() => import('../ui-control/run-command.ts')).pipe(Effect.map(module => module.PageCommands)) },
            { concurrency: 'unbounded' },
          ).pipe(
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

/** A tab menu's commands that open a field in the thread in front: its tab is shown first, and the field keeps the caret. */
const threadFieldCommands: ReadonlySet<string> = new Set([pageCommandId('thread.find'), pageCommandId('thread.messages')])

/** Keeps a walkthrough on the panel it started on, and closes it once that panel is gone. */
const withWalkthroughPanel = (model: ShellModel): ShellModel => {
  const walkthrough = model.walkthrough
  if (walkthrough === null) return model
  if (walkthrough.panelId === '') {
    const panelId = ShellRead.walkthroughPanelId(model, walkthrough.panel)
    return panelId === '' ? model : { ...model, walkthrough: { ...walkthrough, panelId } }
  }
  return model.panels.layout.panels[walkthrough.panelId] === undefined ? { ...model, walkthrough: null } : model
}
/**
 * Whether a Settings row's message puts a panel in front of the person. One opened in the background, or kept in the
 * sidebar from the row's menu, leaves them in Settings.
 */
const showsPanel = (message: LayoutMessage): boolean => {
  if (message._tag === 'BodyEmitted') {
    const event = Option.getOrUndefined(decodeIslandEvent(message.event))
    return event?._tag === 'OpenPanel' && event.background !== true
  }
  return message._tag === 'OpenedPanel' && message.background !== true && message.to?._tag !== 'Dock'
}
/** Which of the settings part's commands go back to it rather than into the layout as a panel move. */
const isSettingsSectionsMessage: (message: unknown) => message is SettingsSectionsMessage = Schema.is(SettingsSectionsMessage)
/** A rail view's name as its tab says it: the thread's title, the panel's own, else its kind's. */
const railTitle = (model: ShellModel, id: string): string => {
  const panel = model.panels.layout.panels[id]
  if (panel === undefined) return 'The view'
  return ShellRead.panelTitle(model, panel) ?? panel.title ?? registry.kind(panel.kind)?.title ?? model.knownKinds[panel.kind]?.title ?? panel.kind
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
  preview?: boolean
}

const openingOf = (request: {
  readonly threadId: string
  readonly title: string
  readonly newTab: boolean
  readonly panel: string
  readonly preview?: boolean | undefined
}) => {
  const opened: ThreadPanelOpening = { kind: shellKinds.thread, params: { threadId: request.threadId }, replace: !request.newTab }
  if (request.title !== '') opened.title = request.title
  if (request.panel !== '') opened.panel = request.panel
  if (request.preview === true) opened.preview = true
  return opened
}

const OpenThreadPanel = Command.make(
  'OpenThreadPanel',
  { args: { threadId: Schema.String, title: Schema.String, replace: Schema.Boolean, panel: Schema.String, preview: Schema.Boolean } },
  ({ threadId, title, replace, panel, preview }) =>
    Effect.succeed(toPanels(LayoutMessage.OpenedPanel(openingOf({ threadId, title, newTab: !replace, panel, preview })))),
)

/** Settings reads its sections when it opens, not at boot: an open always shows fresh values. */
/** The bar's Reload once the transport gave up (a refused token or protocol): a fresh page dials, or shows sign-in. */
const ReloadPage = Command.make('ReloadPage', { args: {} }, () =>
  Effect.sync(() => {
    ReloadMoment.saveBeforeReload()
    globalThis.location.reload()
  }).pipe(Effect.as(Component.noop)),
)
/**
 * `web.reloadOnUpdate`: looks every second for the moment a reload onto the newer build loses nothing (`reload-moment.ts`);
 * the update then reloads unless the setting turned off meanwhile. A moment that never comes hands the choice to the card.
 */
const ReloadWhenQuiet = Command.make('ReloadWhenQuiet', { args: { nothingDrawn: Schema.Boolean } }, ({ nothingDrawn }) =>
  Effect.gen(function* () {
    ReloadMoment.followInput()
    const startedAt = globalThis.performance.now()
    const moment = yield* Clock.currentTimeMillis.pipe(
      Effect.map(wallClockMs =>
        ReloadMoment.decide(
          ReloadMoment.read({ document: globalThis.document, startedAt, wallClockMs, afterOutage: BuildSkew.foundAfterOutage(), nothingDrawn }),
        ),
      ),
      Effect.repeat({ schedule: Schedule.spaced('1 second'), until: each => each !== 'wait' }),
    )

    return moment === 'ask' ? ShellMessage.ReloadNeedsPerson() : ShellMessage.QuietMomentCame()
  }),
)
const ReloadOntoUpdate = Command.make('ReloadOntoUpdate', { args: {} }, () =>
  Clock.currentTimeMillis.pipe(
    Effect.map(wallClockMs => ReloadMoment.reload({ wallClockMs })),
    Effect.as(Component.noop),
  ),
)
/** Back after a drop: the server may have restarted on a new build while it was down, and this page reloads onto it. */
const CheckBuild = Command.make('CheckBuild', { args: {} }, () => BuildSkew.afterOutage.pipe(Effect.as(Component.noop)))

/** A short notice the page shows as a toast (`Already a quick action`). */
const QuickActionNotice = Command.make('QuickActionNotice', { args: { message: Schema.String } }, ({ message }) =>
  Effect.sync(() => toasts.show({ message })).pipe(Effect.as(Component.noop)),
)

const LoadSettings = Command.make('LoadSettings', { args: {} }, () => Effect.succeed(ShellMessage.GotConfigMessage({ message: { _tag: 'Load' } })))

const closedTabs = ClosedTabs.make({ schema: LayoutModel.fields.closed, storedBytes: ThreadPanelPart.drafts.storedBytes })

/** Closes one tab (its group keeps its other tabs, and the layout's own rule picks the next one). */
const CloseThreadTab = Command.make('CloseThreadTab', { args: { panel: Schema.String } }, ({ panel }) =>
  Effect.succeed(toPanels(LayoutMessage.ClosedTab({ panel, gone: true }))),
)

/** Shows the tab a URL names when that tab is not a thread: the browser's Back and Forward land on it as it is. */
const FollowUrlPanel = Command.make('FollowUrlPanel', { args: { panel: Schema.String } }, ({ panel }) =>
  Effect.succeed(toPanels(LayoutMessage.ActivatedTab({ panel }))),
)

/** Opens the panel an island asked for: the shell is the only place that knows the layout. */
const OpenedIslandPanel = Command.make(
  'OpenedIslandPanel',
  { args: { kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json), background: Schema.Boolean } },
  ({ kind, params, background }) => Effect.succeed(toPanels(LayoutMessage.OpenedPanel(background ? { kind, params, background: true } : { kind, params }))),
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

/** Scrolls the focused thread to the message the followed participant is on, once it is drawn (presence's `follow.ts`, lazy). */
const RevealFollowed = Command.make('RevealFollowed', { args: { messageId: Schema.String } }, ({ messageId }) =>
  pageCode(() => import('@notrecode/presence/web/follow')).pipe(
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
    const locate = yield* pageCode(() => import('./locate-ui.ts'))

    locate.LocateUi.show({ slot, item })
    return ShellMessage.MovedFocus()
  }),
)

const DispatchPageEvent = Command.make('DispatchPageEvent', { args: { event: Schema.String, input: Schema.Record(Schema.String, Schema.Json) } }, args =>
  Effect.gen(function* () {
    // A Share still loading would miss the event: it opens for the kept thread once it draws.
    const shared = args.event === ShareIntent.event ? ShareIntent.threadOf(args.input) : undefined
    if (shared !== undefined) yield* ShareIntent.ask(shared)
    document.documentElement.setAttribute(PageCommandRuns.pageEventAttribute(args.event), JSON.stringify(args.input))
    document.dispatchEvent(new CustomEvent(args.event, { detail: args.input }))

    return Component.noop
  }),
)

/**
 * The More sheet back at its top, ready to change project (VP23): the sheet is one scrolling page that stays drawn while
 * closed, so its last scroll would come back with it. Run while the update holds the message, before the render that shows
 * the sheet: a command would run after that render, and the sheet is out of the page in some orders by then, which left it
 * on the scroll it was left at (measured in `web/test/phone-more-sheet.effect.test.ts`).
 */
const resetSheetScroll = (): void => {
  const sheet = document.querySelector('#sidebar')
  if (sheet instanceof HTMLElement) sheet.scrollTop = 0
}

/** The bar's More or the logo's chip: the sheet opens on its bubbles, or closes leaving its panels' menu behind. */
const sheetToggled = (model: ShellModel): ShellStep => {
  if (!model.sidebarOpen) resetSheetScroll()
  return step({ ...model, sidebarOpen: !model.sidebarOpen, panels: model.sidebarOpen ? model.panels : { ...model.panels, menu: null, menuText: '' } }, [
    MoveFocus.make({ selector: model.sidebarOpen ? '#open-sidebar' : '#sidebar button, #new-thread' }),
  ])
}

/** How long a press waits for its composer: past it the page is stuck, and a caret arriving late would surprise. */
const focusWaitMs = 10_000

const MoveFocus = Command.make('MoveFocus', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    const element = document.querySelector(selector)
    if (element instanceof HTMLElement) element.focus()
    return ShellMessage.MovedFocus()
  }),
)

/**
 * Puts the caret in a composer that may not be drawn yet: right after a reload a new thread's panel mounts, and gets
 * its ids, some frames after the press. It ends as soon as the person presses elsewhere or picks a field themselves.
 */
const FocusOnceDrawn = Command.make('FocusOnceDrawn', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.callback<void>(resume => {
    let frame = 0
    const before = document.activeElement
    const giveUpAt = globalThis.performance.now() + focusWaitMs
    const stop = () => {
      globalThis.cancelAnimationFrame(frame)
      document.removeEventListener('pointerdown', done, { capture: true })
    }
    const done = () => {
      stop()
      resume(Effect.void)
    }
    const look = () => {
      const active = document.activeElement
      const box = document.querySelector(selector)
      if (box?.contains(active) === true) return done()
      // A field picked since the press is the person's own choice; the one they pressed from (the palette's) is not.
      if (active !== before && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement)) return done()
      if (box instanceof HTMLElement) box.focus()
      if (box?.contains(document.activeElement) === true || globalThis.performance.now() > giveUpAt) return done()
      frame = globalThis.requestAnimationFrame(look)
    }
    document.addEventListener('pointerdown', done, { capture: true })
    look()
    return Effect.sync(stop)
  }).pipe(Effect.as(ShellMessage.MovedFocus())),
)

/** Gives the phone corner button its focus back when the fan closed from inside its menu. */
const ReturnQuickFocus = Command.make('ReturnQuickFocus', { args: {} }, () =>
  Effect.sync(() => {
    const active = document.activeElement
    const menu = document.getElementById('phone-quick-menu')
    if (active instanceof Element && menu !== null && menu.contains(active)) {
      const button = document.getElementById('phone-nav-new')
      if (button instanceof HTMLElement) button.focus()
    }
    return ShellMessage.MovedFocus()
  }),
)

/** The first visible field matching `selector` takes the focus: a page's own search (Settings, Discover, the thread list). */
const FocusPageSearch = Command.make('FocusPageSearch', { args: { selector: Schema.String } }, ({ selector }) =>
  Effect.sync(() => {
    const fields = [...document.querySelectorAll(selector)]
    const field = fields.find(
      element => element instanceof HTMLElement && !(element instanceof HTMLInputElement && element.disabled) && element.closest('[hidden]') === null,
    )
    if (field instanceof HTMLInputElement) field.focus()
    else if (field instanceof HTMLElement) field.focus()
    return ShellMessage.MovedFocus()
  }),
)

/** `page.picker.open` / `page.overlays.dismiss`: the focused thread's model seat (a plugin's composer item) opens or closes its picker. */
const AskSeat = Command.make('AskSeat', { args: { threadId: Schema.String, open: Schema.Boolean } }, ({ threadId, open }) =>
  Effect.sync(() => {
    composerSeat.requests.publish({ threadId, open, count: composerSeat.requests.current().count + 1 })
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

const loadingSettings = (): ReadonlyArray<ShellCommand> => [LoadSettings.make({})]

/**
 * Opens the Settings frame its first time on a render after the frame is in the page. The ui-kit Dialog hides
 * everything outside it from assistive tools as it opens; a frame that mounted open did that while its lazy subtree was
 * still detached, so it hid the whole app, the dialog with it. The frame mounts closed with its chunk, and the open
 * arrives once the chunk has loaded and the render that inserts it has run (a task boundary drains it).
 */
const OpenSettingsFrame = Command.make('OpenSettingsFrame', { args: {} }, () =>
  pageCode(() => import('./settings-dialog.ts')).pipe(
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

/** Shows a thread in the focused thread tab (`''` is the new-thread page). */
const openThreadFrom = (model: ShellModel, threadId: string, title: string, preview = false): ShellModel => {
  // A focused empty New-thread tab is reused as the preview tab; a real thread stays where it is.
  const fresh = ShellRead.focusedUrlState(model).thread === ''
  return {
    ...model,
    sidebarOpen: false,
    threadPanelRequest: preview ? { threadId, title, newTab: !fresh, panel: '', preview: true } : { threadId, title, newTab: false, panel: '' },
    palette: paletteInitial,
    paletteRequest: null,
    composerPopover: '',
  }
}

/**
 * Where the caret goes when nothing else asks for it: the current composer on a wide screen, nowhere on a phone, whose
 * keyboard would rise unasked over the thread just picked or the sheet just closed (dogfood 2026-12-05 d-phone #5).
 */
const composerFallback = (model: ShellModel) => (model.panels.phone ? '' : ShellRead.inCurrent(model, '#message-draft'))

/** What a quick action runs: the message a click on the same control sends; a `page.<name>` command runs as a palette row does. */
const quickActionRan = (action: QuickAction, inbox: string | undefined): ShellMessage | undefined => {
  switch (builtinQuickActionOf(action)) {
    case 'new-thread':
      return ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } })
    case 'search':
      return ShellMessage.OpenedPalette({ from: 'phone-nav-new' })
    case 'inbox':
      return inbox === undefined ? undefined : ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind: inbox } } })
    case 'threads':
      return ShellMessage.PressedCommand({ command: { id: pageCommandId('panel.open'), input: { kind: 'threads' } } })
    case 'settings':
      return ShellMessage.OpenedSettings()
    default:
      return ShellMessage.PressedCommand({ command: { id: action, input: {} } })
  }
}
const focusComposer = (model: ShellModel): ReadonlyArray<ShellCommand> => (model.panels.phone ? [] : [MoveFocus.make({ selector: composerFallback(model) })])
/** Whether commands already ask for the focus themselves (a panel's tab and first field, a field, a keyboard row). */
const movesFocus = (commands: ReadonlyArray<ShellCommand>) =>
  commands.some(command => command.name === 'MoveFocus' || command.name === 'FocusOnceDrawn' || command.name === 'FocusSelector')
/** The same for a composer that gets its place or its ids with the next draw: a side chat that opens, closes or hands the cursor over. */
const focusDrawnComposer = (model: ShellModel): ReadonlyArray<ShellCommand> =>
  model.panels.phone ? [] : [FocusOnceDrawn.make({ selector: composerFallback(model) })]
/** Where the caret goes as the composer popover closes: back to the draft. */
const closedPopoverFocus = (model: ShellModel): ReadonlyArray<ShellCommand> => (model.composerPopover === '' ? [] : focusComposer(model))

/** Opens the palette over the page, remembering what had the focus: `from` is that control's id (`''` for a command). */
const openPalette = (model: ShellModel, from: string): ShellModel => ({
  ...model,
  sidebarOpen: false,
  composerPopover: '',
  palette: Palette.seeded(model.palette, {}),
  paletteFocus: from,
  pageRunBehind: model.pageRun !== null,
})

/** What a thread panel asked the shell for (`main.ts`'s `onOut` for `threads`). */
const threadPanelAsked = (model: ShellModel, out: ThreadPanelOut, key: string): ShellModel => {
  return Match.valueTags(out, {
    OpenPanel: (): ShellModel => model,
    // A thread's title edited in its own bar: `GotThreadsMessage` runs `page.thread.rename` for it.
    RenameThread: (): ShellModel => model,
    // `GotThreadsMessage` runs the page's own command for it too.
    LeaveMissing: (): ShellModel => model,
    // The panel created its thread: its tab follows, and the new tab reads the thread's own route and agent.
    Created: (out): ShellModel => ({ ...model, threadPanelRequest: { threadId: out.threadId, title: out.title, newTab: false, panel: key } }),
  })
}

/** A side chat's view starts under what it shares with its thread (`thread-view-part.ts`, `after`). */
const withFloor = (item: ThreadPanelModel, side: OpenSideChat | undefined): ThreadPanelModel =>
  side === undefined ? item : { ...item, threadView: { ...item.threadView, after: side.after, shares: side.after, sharesUntil: side.at } }

/** The page with an open side chat's new title; the same page for any other thread. */
const withSideTitle = (model: ShellModel, threadId: string, title: string): ShellModel => {
  if (!model.sideChats.open.some(chat => chat.threadId === threadId)) return model
  return {
    ...model,
    sideChats: SideChatColumnStore.renamed(model.sideChats, threadId, title),
    threads: Record.map(model.threads, item => (item.threadView.threadId === threadId ? { ...item, threadView: { ...item.threadView, title } } : item)),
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
    // A replaced build is no matter of trying again, so the served build is looked at first.
    recoverLoad: load => Effect.flatMap(BuildSkew.recoverLoad(), outcome => (outcome === 'reloading' ? Effect.fail(needsReload) : chunkTries(load))),
    // The project the bubbles chose (views-and-projects VP21), read at each open: a view that opens on it takes it.
    scopedProject: () => (typeof document === 'undefined' ? undefined : (document.documentElement.getAttribute(scopedProjectAttribute) ?? undefined)),
    // A strip's `+`: the launcher of views when a plugin offers one, else the new-thread page (read at each press).
    newTab: () => {
      const launcher = registry.kinds().find(kind => kind.newTab === true)
      return launcher === undefined ? { kind: shellKinds.thread, params: { threadId: '' } } : { kind: launcher.id, params: {} }
    },
    // The change still waiting for its save, sent at once as the tab hides or goes (`unsent-layout.ts`).
    unsent: UnsentLayout.report,
  })

  /** Pins or unpins every thread panel `pins` names, without moving the focus (a list press keeps the caret in the list). */
  const pinThreadPanels = (model: ShellModel, pins: Readonly<Record<string, boolean>>): ShellModel => {
    let panels = model.panels
    let changed = false
    for (const panel of Object.values(panels.layout.panels)) {
      if (panel.kind !== shellKinds.thread) continue
      const threadId = ShellLayout.threadOf(panel)
      const pinned = pins[threadId]
      if (pinned === undefined || (panel.pinned === true) === pinned) continue
      panels = layout.layoutUpdate(panels, LayoutMessage.PinnedTab({ panel: panel.id, pinned })).model
      changed = true
    }
    return changed ? { ...model, panels } : model
  }

  /** A tab's title as it draws: the thread's, the panel's own, else its kind's under the person's name. */
  const shownTitle = (model: ShellModel, panel: Panel): string =>
    ShellRead.panelTitle(model, panel) ?? panel.title ?? options.registry.kind(panel.kind)?.title ?? model.knownKinds[panel.kind]?.title ?? panel.kind

  /** Brings a thread's tab to the front as the thread the page acts on, before a command that acts on that one runs. */
  const threadToFront = (model: ShellModel, panel: string): ShellStep => {
    const front = update(model, toPanels(LayoutMessage.ShowedTab({ panel })))
    const synced = ShellRead.threadSyncDue(front.model) === '' ? step(front.model) : syncThreads(front.model)
    // With the focus in the side chat beside it, the thread takes it back.
    return step({ ...synced.model, currentPanel: panel }, [...front.commands, ...synced.commands])
  }

  /**
   * Matches the live thread panels to the layout's thread tabs: a new tab gets a panel, a closed one loses it, and a
   * tab retargeted to another thread shows that thread. A side chat open beside a tab's thread is one more. The focused
   * thread tab becomes the one the chrome acts on.
   */
  const syncThreads = (model: ShellModel, asked?: string): ShellStep => {
    const slots = ShellRead.threadSlotsOf(model)
    const open = new Set(slots.map(slot => slot.key))
    const threads = Record.filter(model.threads, (_, key) => open.has(key))
    const viewsOpened = Object.entries(model.threads).reduce(
      (most, [key, item]) => (open.has(key) ? most : Math.max(most, item.threadView.opened)),
      model.viewsOpened,
    )
    const commands: Array<ShellCommand> = []
    for (const { key, panel, threadId, side } of slots) {
      // A launcher's own route (a backlog item's Start agent names one); a thread reads its own, and a new one where this
      // browser last picked (`new-thread-route.ts`, inside the panel).
      const choice = threadId === '' ? ShellLayout.agentOf(panel) : undefined
      // Reserve the original New thread slot for its owner even while the tab is closed.
      const tabKey = 'new-tab:' + panel.id
      const draftKey =
        threadId !== ''
          ? ''
          : (threads[key]?.threadView.draftKey ??
            (model.panels.closed.some(entry => entry.draftKey === '') ||
            Object.entries(threads).some(([id, other]) => id !== panel.id && other.threadView.threadId === '' && !other.threadView.draftKey) ||
            ThreadPanelPart.drafts.read(tabKey) !== null
              ? tabKey
              : ''))
      const thread = {
        draftKey,
        threadId,
        title: side === undefined ? (ShellRead.panelTitle(model, panel) ?? '') : ShellRead.sideTitle(model, side),
        choice,
        runId: model.runFollow[threadId] ?? '',
        project: ShellLayout.projectOf(panel),
        listFolder: ShellLayout.listFolderOf(panel),
        // The launcher's New project: a new-thread tab that opens on its Clone a repository… form.
        addingProject: panel.params['add'] === 'project',
        cloning: panel.params['add'] === 'clone',
      }
      const item = threads[key]
      if (item === undefined) {
        const opened = ThreadPanelPart.init()
        const counted = { ...opened.model, threadView: { ...opened.model.threadView, opened: viewsOpened } }
        threads[key] = withFloor(showThread(counted, thread), side)
        commands.push(...lifted(opened.commands, toThreads(key)))
      } else if (model.threadSync[key] !== threadId && item.threadView.threadId !== threadId) threads[key] = withFloor(showThread(item, thread), side)
      // New thread pressed on the new-thread page already open, with a project chosen (VP24): the tab keeps its draft and
      // starts on that project's folder; with none chosen it stays as it is.
      else if (key === asked && threadId === '' && thread.project !== '' && item.threadView.threadId === '' && item.threadView.project !== thread.project)
        threads[key] = showThread(item, thread)
    }
    const focused = ShellRead.focusedPanel(model.panels.layout)
    const following =
      focused?.kind === shellKinds.thread ? focused.id : ([model.lastThreadPanel, model.currentPanel].find(key => open.has(key)) ?? slots[0]?.key ?? '')
    // The side chat stays the one the chrome acts on while its tab is.
    const inSide = SideChatKey.of(SideChatKey.panel(following))
    const currentPanel = model.currentPanel === inSide && open.has(inSide) ? inSide : following
    // The default layout a page boots with is not the person's choice: only a restored layout's thread tab is remembered.
    const remember = model.panels.restored && focused?.kind === shellKinds.thread && focused.id !== model.lastThreadPanel
    if (remember) commands.push(RememberLastThreadPanel.make({ panel: focused.id }))
    return step(
      {
        ...model,
        threads,
        threadSync: Object.fromEntries(slots.map(slot => [slot.key, slot.threadId])),
        viewsOpened,
        landings: Record.filter(model.landings, (_, key) => open.has(key)),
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
    } else if (differs && namesThread)
      commands.push(OpenThreadPanel.make({ threadId: state.thread, title: '', replace: true, panel: state.panel, preview: false }))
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
   * New pressed before the stored layout answered, and that answer took its tab away: it opens again on the answer, with
   * what was typed in it. A person who went on to another tab meanwhile is left where the answer puts them.
   */
  const newThreadKept = (before: ShellModel, answered: ShellStep): ShellStep => {
    const focused = ShellRead.focusedPanel(before.panels.layout)
    if (before.earlyNewThread === null || focused?.kind !== shellKinds.thread || ShellLayout.threadOf(focused) !== '') return answered
    const draft = before.threads[focused.id]?.threadView.draft ?? ''
    const again = applied(answered, ShellMessage.PaletteRan({ action: { _tag: 'NewThread' } }))
    return draft === '' ? again : applied(again, ShellMessage.WroteDraft({ text: draft }))
  }

  /** The plugins' UI loaded (`LoadedPluginUi`): `loaded` is the Model with its plugins; a tab pairing follows the generation. */
  const pluginsLoaded = (model: ShellModel, loaded: ShellModel): ShellStep => {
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

  /** Keeps the kinds' titles and icons this device saw, for the next reload's first paint (`kind-cache.ts`). */
  const rememberKinds = (done: ShellStep): ShellStep => {
    if (!done.model.pluginsLoaded) return done
    const kinds = KindCache.of(options.registry.kinds())
    if (KindCache.same(kinds, done.model.knownKinds)) return done
    return { model: { ...done.model, knownKinds: kinds }, commands: [...done.commands, KindCache.remember.make({ kinds })] }
  }

  /** Keeps the phone bar's plugin places and arrangement, for the next reload's first paint (`phone-bar-cache.ts`). */
  const rememberPhoneBar = (done: ShellStep): ShellStep => {
    if (!done.model.pluginsLoaded) return done
    const items = options.registry.slotItems(ShellRegions.phoneBar).filter(item => item.when === undefined && pageOperations.serves(item.requires))
    const bar = PhoneBarCache.of(items, done.model.regionLayout[ShellRegions.phoneBar])
    if (PhoneBarCache.same(bar, done.model.knownPhoneBar)) return done
    return { model: { ...done.model, knownPhoneBar: bar }, commands: [...done.commands, PhoneBarCache.remember.make({ bar })] }
  }

  /**
   * A plugin's panel kind that asked for a place in the left rail (`PanelKind.rail`) gets one tab per device: the offer
   * lands at the end of the rail's tabs, is written to storage and remembered in the Model, so the person closing it
   * keeps it closed and the next visit offers nothing.
   */
  const railOffers = (model: ShellModel): ShellStep => {
    // Offers wait for the device's saved layout: one landing on the boot default counted as the person's change, so the
    // restore kept the default and the next save replaced the saved layout with it (`offeredOnRestore` offers then).
    if (!model.panels.restored) return step(model)
    // Tabs the saved layout already holds in the rail, with no record of their offer: the page that made it went between
    // the layout's save and the record. Recorded now, or closing one would bring it back on the next visit.
    const railGroup = model.panels.layout.docks?.left.group ?? null
    const inRail = (railGroup === null ? [] : (model.panels.layout.groups[railGroup]?.panels ?? [])).map(panel => model.panels.layout.panels[panel]?.kind)
    const unrecorded = options.registry
      .kinds()
      .flatMap(kind => (kind.rail === true && inRail.includes(kind.id) && !model.railOffered.includes(kind.id) ? [kind.id] : []))
    if (unrecorded.length > 0) {
      const railOffered = [...model.railOffered, ...unrecorded]
      const offered = railOffers({ ...model, railOffered })
      return step(offered.model, [RememberRailOffered.make({ kinds: railOffered }), ...offered.commands])
    }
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
  const ranCommand = (model: ShellModel, command: PaletteCommand, loaded: LoadedShellActions): ShellStep =>
    loaded.commands.ranCommand(model, command, loaded.actions, applied)

  /**
   * A `panel.open` naming a kind the plugins have not registered yet, while they are still loading: the press waits for
   * them (`LoadedPluginUi` asks again) instead of being refused as a view that is gone. A phone's bar draws its Threads
   * and Inbox places from the first frame, before their plugins are here (`phone-nav.ts`), so a press can land that early.
   */
  const holdsForKind = (model: ShellModel, command: PaletteCommand): boolean => {
    if (model.pluginsLoaded || command.id !== pageCommandId('panel.open')) return false
    // `input` is any JSON: only an object with a `kind` in it names a panel kind.
    const input = command.input
    if (input === null || typeof input !== 'object' || !('kind' in input)) return false
    return options.registry.kind(String(input['kind'])) === undefined
  }

  /**
   * The command waiting on the actions' chunk runs once it is here. A palette the person opened after asking for it is the
   * newer wish: the command runs behind it, and neither closes it nor takes its caret.
   */
  const ranPage = (model: ShellModel, loaded: LoadedShellActions): ShellStep => {
    if (model.pageRun === null) return step(model)
    // A view's draft is for the place it was sent in: a person who went elsewhere meanwhile gets none of it.
    if (model.pageRunPlace !== null && personLeft(model, model.pageRunPlace)) return step({ ...model, pageRun: null, pageRunBehind: false, pageRunPlace: null })
    if (holdsForKind(model, model.pageRun)) return step(model)
    return loaded.commands.runWaiting(model, model.pageRun, loaded.actions, applied)
  }

  /**
   * A row's preview, declared by its action (`ShellAction.preview`): the highlight moved onto a row that shows what it
   * would run, or off it (`ends`). The action paints or puts back; nothing is saved, so a preview costs no write.
   */
  const previewRow = (model: ShellModel, command: PaletteCommand, ends: boolean): ShellStep => {
    const loaded = options.shellActions.loaded()
    return loaded === undefined ? step(model) : loaded.commands.previewRow(model, command, ends, loaded.actions, applied)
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

  /** A command now when the actions' chunk is here, or once it arrives (`page-run` loads it, or the plugins do). */
  const runCommand = (model: ShellModel, command: PaletteCommand, sender?: string): ShellStep => {
    const loaded = options.shellActions.loaded()
    const waiting = sender !== undefined && hasDraft(command) ? waitingPlace(model, sender) : null
    return loaded === undefined || holdsForKind(model, command)
      ? step({ ...model, pageRun: command, pageRunBehind: false, pageRunPlace: waiting })
      : ranCommand(model, command, loaded)
  }

  /** Whether a command writes text into a composer (`thread.open` with `draft`, `WroteDraft`'s command). */
  const hasDraft = (command: PaletteCommand): boolean => typeof command.input === 'object' && command.input !== null && 'draft' in command.input

  /** The place a view's draft waits with: the panel it was sent from, and the focused tab, thread, palette and Settings now. */
  const waitingPlace = (model: ShellModel, sender: string): PageRunPlace => {
    const focused = ShellRead.focusedUrlState(model)
    return { sender, panel: focused.panel, thread: focused.thread, palette: model.palette.open, settings: ShellRead.placeOf(model).settings !== '' }
  }

  /**
   * Whether the person went elsewhere since the draft was sent. The page moves the focus to the panel the press came from
   * and restores Settings by itself, so the sender's focus and a restored Settings are not counted; a palette or Settings
   * that was not open at the press, the focus on another panel, or another thread in the same tab, are.
   */
  const personLeft = (model: ShellModel, at: PageRunPlace): boolean => {
    const focused = ShellRead.focusedUrlState(model)
    const stayed = focused.panel === at.sender || (focused.panel === at.panel && focused.thread === at.thread)
    const settings = ShellRead.placeOf(model).settings !== ''
    return !stayed || (model.palette.open && !at.palette) || (settings && !at.settings)
  }

  /**
   * The question an island asked the page to ask (`IslandEvents.RunAsked`), from a body the layout drew or from one a
   * host handed over (`slot-items.ts`, which only acts on the events it knows): the page takes it under the next number,
   * and a question makes way for itself as a command does — Settings and the composer popover close, and so does the ⋯
   * menu that held the control. The `ask-run` subscription asks it; the run it names is a command (`RunAnsweredAsk`), so
   * a second ask arriving meanwhile reports itself without interrupting what the first was answered with.
   */
  const askedRun = (model: ShellModel, asked: RunAskedEvent): ShellStep => {
    const id = model.askSeq + 1
    const askedModel = { ...model, settings: { ...model.settings, isOpen: false }, composerPopover: '', asked: askedOf(asked, id), askSeq: id }
    const open = TabMenu.openFor(model.panels.menu)
    return open === undefined ? step(askedModel) : update(askedModel, ShellMessage.ClosedTabMenu({ panel: open }))
  }

  /**
   * What a plugin's island asks of the page beyond the layout's own events: one of the page's commands (Settings, a
   * dialog, makes way for what it opens, as a palette row does), a read of what it wrote again, or a look to apply.
   */
  const bodyAsked = (model: ShellModel, event: Schema.Json, sender: string): ShellStep | undefined => {
    const decoded = decodeIslandEvent(event)
    if (Option.isNone(decoded)) return undefined
    return Match.value(decoded.value).pipe(
      // A composer popover's own command (Manage, a panel it opens) makes way for what it opens as well.
      Match.tag('RunCommand', (asked): ShellStep => {
        // A thread the island opened just before (the inbox bell's reply) is shown first, as in `PressedCommand`: what
        // follows the open (its message) names that tab, not the one the page still had.
        const shown = ShellRead.threadSyncDue(model) === '' ? step(model) : syncThreads(model)
        const ran = runCommand(
          {
            ...shown.model,
            settings: { ...model.settings, isOpen: false },
            composerPopover: asked.command === 'composer.popover' ? model.composerPopover : '',
          },
          { id: pageCommandId(asked.command), input: asked.input },
          sender,
        )
        return step(ran.model, [...shown.commands, ...ran.commands])
      }),
      Match.tag('RunAsked', (asked): ShellStep => askedRun(model, asked)),
      Match.tag('LookAsked', (asked): ShellStep => step({ ...model, look: { owner: asked.owner, theme: asked.theme, layout: asked.layout } })),
      // The first-run card's island reports what the starter tasks wait for and whether the person dismissed it.
      Match.tag('FirstRunChanged', (asked): ShellStep =>
        model.firstRun.open === asked.open && model.firstRun.dismissed === asked.dismissed
          ? step(model)
          : step({ ...model, firstRun: { open: asked.open, dismissed: asked.dismissed } }),
      ),
      // A plugin list's row pressed: the layout takes it, and past the drag threshold drags it over its drop targets.
      Match.tag('PressedSource', (asked): ShellStep =>
        update(
          model,
          toPanels(LayoutMessage.PressedSource({ source: { kind: asked.kind, params: asked.params, title: asked.title }, x: asked.x, y: asked.y })),
        ),
      ),
      Match.orElse(() => undefined),
    )
  }

  /**
   * Before the actions' chunk arrives (it loads with the first palette open or the first key), ⌘K and Escape answer as
   * the frame would bind them; any other bound key runs its command once the chunk is here (`page-run`).
   */
  const pressedEarly = (model: ShellModel, keys: string, from: string): ShellStep => {
    if (keys === 'Mod+K') return model.palette.open ? closePalette(model) : step(openPalette(model, from))
    const custom = keymapCommandOf({
      keys,
      keymap: model.keymap.bindings,
      threadId: model.threads[model.currentPanel]?.threadView.threadId ?? '',
      context: webKeyContext(model),
    })
    if (custom !== undefined) return opened(model, runCommand(model, custom, from), from)
    const bound = [...WebKeys.bindings, ...WebKeys.contributed(registry.pageCommands()).bindings].find(binding => binding.keys === keys)
    if (bound !== undefined) return opened(model, runCommand(model, { id: bound.command, input: {} }), from)
    return update(model, model.palette.open || model.composerPopover !== '' ? ShellMessage.DismissedOverlays() : ShellMessage.ClosedSidebar())
  }

  /**
   * ⌘K and Escape run the command `WebCommands.keys(actions)` binds them to on this frame, as a WebMCP driver would. `from` is the
   * control that had the focus: a palette the key opened gives it back on close, as before the key was a command.
   */
  const pressedKey = (model: ShellModel, keys: string, from: string, row: RowObject | undefined): ShellStep => {
    // Mod+. on a focused row is `page.palette.forobject` with that row: Raycast's action panel for the selected item.
    if (keys === 'Mod+.')
      return row === undefined ? step(model) : opened(model, runCommand(model, { id: pageCommandId('palette.forobject'), input: row }), from)
    const loaded = options.shellActions.loaded()
    if (loaded === undefined) return pressedEarly(model, keys, from)
    const command = loaded.commands.keyCommand({ model, keys, actions: loaded.actions() })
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

  /**
   * The layout message’s own path, from the panels part to the shell’s own follow-ups: what a `Restored` draws, a
   * strip’s press, a drop, a removal. The same for every model, whoever answered.
   */
  const afterRestore = (model: ShellModel, message: Extract<ShellMessage, { readonly _tag: 'GotPanelsMessage' }>): ShellStep => {
    const drop = layout.helpers.droppedSource(model.panels, message.message)
    if (drop !== undefined && drop.source.kind === shellKinds.thread) return droppedThread(model, drop)
    // A strip's `+` runs the `tab.new` command once the command catalog is here; before then the layout opens the new tab
    // itself through `newTab`, so the first click does not wait on the palette's lazy chunk.
    if (message.message._tag === 'RequestedNewTab' && options.shellActions.loaded() !== undefined)
      return runCommand(model, { id: pageCommandId('tab.new'), input: { group: message.message.group } })
    if (message.message._tag === 'RequestedRailOrganize') {
      const closed = layout.layoutUpdate(model.panels, message.message)
      return runCommand({ ...model, panels: closed.model, sidebarOpen: false }, { id: pageCommandId('rail.organize'), input: { side: message.message.side } })
    }
    const asked = message.message._tag === 'BodyEmitted' ? bodyAsked(model, message.message.event, message.message.instance) : undefined
    if (asked !== undefined) return asked
    const edited = message.message
    const removed = edited._tag === 'EditedRail' && edited.edit._tag === 'SetHidden' && edited.edit.hidden ? edited.edit.panel : undefined
    const updated = layout.layoutUpdate(model.panels, message.message, id => {
      const view = model.threads[id]?.threadView
      if (!view || (!view.draft && !view.pending.length && !view.sending)) return undefined
      return view.threadId || (view.draftKey ?? '')
    })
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
    // The More sheet's own rows close it themselves (`PickedSheetRow`): a panel the page opens at boot (a rail offer,
    // the landing) is no reason to put away a sheet the person just opened.
    const opened = message.message._tag === 'BodyEmitted' && shown(next.model) !== shown(model.panels)
    // A Settings row dragged out of the dialog (a section, or the panel a row like Usage opens): the modal backdrop takes
    // the presses a drop target needs, so the dialog closes once the press becomes a drag and the layout's own drop
    // zones show through.
    const draggedFromSettings = next.model.gesture.value === 'dragging' && next.model.gesture.context.source !== null && model.settings.isOpen
    const base = draggedFromSettings ? closeSettings(model) : model
    const offerSaved = model.railOfferSave !== null && next.model.saved >= model.railOfferSave
    // A thread tab opened while its thread is pinned (the list's facts) takes the pin too: one pin concept.
    const known = new Set(Object.keys(base.panels.layout.panels))
    const pinnedNew: Record<string, boolean> = {}
    for (const panel of Object.values(next.model.layout.panels))
      if (!known.has(panel.id) && panel.kind === shellKinds.thread) {
        const pinned = base.threadPins[ShellLayout.threadOf(panel)]
        if (pinned !== undefined) pinnedNew[panel.id] = pinned
      }
    let pinnedPanels = next.model
    for (const [panel, pinned] of Object.entries(pinnedNew)) pinnedPanels = layout.layoutUpdate(pinnedPanels, LayoutMessage.PinnedTab({ panel, pinned })).model
    return step(
      withWalkthroughPanel({
        ...base,
        panels: pinnedPanels,
        tabSubmenu: submenu,
        sidebarOpen: opened ? false : base.sidebarOpen,
        railUndo,
        railOfferSave: offerSaved ? null : model.railOfferSave,
      }),
      [...lifted(next.commands, toPanels), ...(offerSaved ? [RememberRailOffered.make({ kinds: model.railOffered })] : [])],
    )
  }

  const update = (model: ShellModel, message: ShellMessage): ShellStep => {
    return Match.valueTags(message, {
      ReceivedStatus: (message): ShellStep => {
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
            connectionRefused: false,
            offlineShown: false,
            reconnected: reconnected && model.offlineShown,
            restarted: model.restarted || reconnected,
            panels: retried.model,
          },
          [...lifted(retried.commands, toPanels), ReadInstallationRoute.make({}), ...(reconnected ? [CheckBuild.make()] : [])],
        )
      },
      ReceivedNextAttempt: (message): ShellStep =>
        // While an attempt dials (`null`) the last answer stands, so the card's button does not change under the pointer.
        step({ ...model, nextAttempt: message.next, connectionRefused: message.next?.refused ?? model.connectionRefused }),
      ConnectionTicked: (message): ShellStep => step({ ...model, connectionNow: message.now }),
      RetriedConnection: (): ShellStep => {
        // The bar's button: Retry now while reconnecting, Reload once closed or refused, or once a newer build asks for it.
        if (model.updateReady) return step(model, [ReloadPage.make()])
        if (model.status === 'connected') return step(model)
        return step({ ...model, nextAttempt: null }, [model.status === 'closed' || model.connectionRefused ? ReloadPage.make() : RetryConnection.make()])
      },
      SettledReconnect: (): ShellStep => step({ ...model, reconnected: false }),
      OfflineLasted: (): ShellStep => step({ ...model, offlineShown: model.status !== 'connected' }),
      DismissedUpdate: (): ShellStep => step({ ...model, updateReady: false }),
      ReceivedUpdate: ({ refused }): ShellStep => {
        if (!model.reloadOnUpdate) return step({ ...model, refused, updateReady: true })
        if (model.reloadWaiting) return step({ ...model, refused })
        return step({ ...model, refused, reloadWaiting: true }, [ReloadWhenQuiet.make({ nothingDrawn: !model.panels.restored })])
      },
      ReceivedReloadOnUpdate: (message): ShellStep => {
        if (!message.on && model.reloadWaiting) return step({ ...model, reloadOnUpdate: false, updateReady: true })
        if (!message.on || !model.updateReady || model.reloadWaiting) return step({ ...model, reloadOnUpdate: message.on })
        return step({ ...model, reloadOnUpdate: true, updateReady: false, reloadWaiting: true }, [
          ReloadWhenQuiet.make({ nothingDrawn: !model.panels.restored }),
        ])
      },
      ReceivedHot: (message): ShellStep => step({ ...model, hot: message.hot }),
      ReloadNeedsPerson: (): ShellStep => step({ ...model, reloadWaiting: false, updateReady: true }),
      QuietMomentCame: (): ShellStep => {
        if (!model.reloadOnUpdate) return step({ ...model, reloadWaiting: false, updateReady: true })
        return step(model, [ReloadOntoUpdate.make()])
      },
      UndidRailHide: (): ShellStep => {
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
      },
      SettledRailUndo: (message): ShellStep => step(model.railUndo?.panel === message.panel ? { ...model, railUndo: null } : model),
      Followed: (message): ShellStep => {
        const follow = { participant: message.participant, name: message.name, color: message.color ?? null, folded: false }
        return step({ ...model, follow: message.thread === undefined ? follow : { ...follow, thread: message.thread } })
      },
      // A tucked tag still follows: only the frame's tag goes, into the status bar's chip.
      FoldedFollow: (): ShellStep => step(model.follow === null ? model : { ...model, follow: { ...model.follow, folded: true } }),
      // The person's own press (D2): the tab is already open here, so it only comes forward, and the follow goes on.
      ShowedFollowed: (): ShellStep => {
        const shown = ShellRead.followShow(model)
        return shown === null ? step(model) : update(model, ShellMessage.GotPanelsMessage({ message: LayoutMessage.ActivatedTab({ panel: shown.panel }) }))
      },
      RestoredFollow: (): ShellStep => step(model.follow === null ? model : { ...model, follow: { ...model.follow, folded: false } }),
      Unfollowed: (): ShellStep => step(model.follow === null ? model : { ...model, follow: null }),
      InterruptedFollow: (): ShellStep => step(model.follow === null ? model : { ...model, follow: null }),
      // D2: the thread and the scroll follow, the layout never does; a thread the follower cannot read never arrives.
      FollowMoved: (message): ShellStep => {
        const heard = model.follow
        if (heard === null) return step(model)
        // The shared panel they are in goes on `<html>` for a view of it already open here; no panel opens for it.
        const follow = {
          participant: heard.participant,
          name: heard.name,
          color: heard.color,
          folded: heard.folded,
          ...(heard.thread === undefined ? {} : { thread: heard.thread }),
          ...(message.shared === null ? {} : { shared: message.shared }),
        }
        const same = heard.shared?.kind === message.shared?.kind && heard.shared?.id === message.shared?.id
        const kept = same ? model : { ...model, follow }
        if (message.thread === null) return step(kept)
        const switched =
          message.thread === ShellRead.currentThreadId(kept)
            ? step(kept)
            : update(kept, ShellMessage.PaletteRan({ action: { _tag: 'SwitchThread', threadId: message.thread, title: '' } }))
        // Someone who replays shares a playhead, not a scroll: the focused tab replays with them once it shows the thread.
        if (message.panel === 'replay' && message.anchor !== null)
          return step(switched.model, [...switched.commands, PresentReplay.make({ participant: follow.participant, name: follow.name, at: message.anchor })])
        // An agent's tool call: its row opens where the agent works, so the follower watches the diff, command or output.
        if (message.panel === 'tool' && message.anchor !== null)
          return step(switched.model, [...switched.commands, PresentTool.make({ callId: message.anchor })])
        const revealed = message.anchor === null ? [] : [RevealFollowed.make({ messageId: message.anchor })]
        return step(switched.model, [...switched.commands, ...revealed])
      },
      FollowToolShown: (message): ShellStep => {
        if (model.follow === null || model.threads[model.currentPanel] === undefined) return step(model)
        const revealed = ThreadViewMessage.RevealedTool({ callId: message.callId, root: 'thread-scroll' })
        return update(model, toThreads(model.currentPanel)({ _tag: 'GotThreadViewMessage', message: revealed }))
      },
      // The presenter's playhead, for the tab that follows them: it opens the replay there, or moves it (thread-replay.ts).
      FollowReplayed: (message): ShellStep => {
        if (model.follow === null || model.threads[model.currentPanel] === undefined) return step(model)
        const presented = ThreadViewMessage.Replay({
          event: ThreadReplayEvent.Presented({ participant: message.participant, name: message.name, at: message.at }),
        })
        return update(model, toThreads(model.currentPanel)({ _tag: 'GotThreadViewMessage', message: presented }))
      },
      ReceivedThreadTitles: (message): ShellStep => step({ ...model, threadTitles: message.threads }),
      ReceivedThreadOrder: (message): ShellStep => step({ ...model, threadOrder: message.threads }),
      ReceivedThreadPins: (message): ShellStep => step(pinThreadPanels({ ...model, threadPins: message.pins }, message.pins)),
      FocusedThreadSearch: (): ShellStep => step(model, [MoveFocus.make({ selector: '#thread-search' })]),
      FocusedPageSearch: (message): ShellStep => step(model, [FocusPageSearch.make({ selector: message.selector })]),
      LocatedUi: (message): ShellStep => step(model, [LocateUiItem.make({ slot: message.slot, item: message.item ?? '' })]),
      // The browser landed on another URL: Back, Forward, a reload, a link. The page follows the address bar.
      ChangedUrl: (message): ShellStep =>
        appliedUrl({ ...model, followed: { search: message.search, step: model.followed.step + 1 } }, PageUrl.decode(message.search)),
      RequestedUrl: (message): ShellStep => (message.external ? step(model) : appliedUrl(model, PageUrl.decode(message.search))),
      WebMcpPairRequested: (): ShellStep =>
        step({ ...model, webmcpRequested: true, webmcpAuto: 'checked', webmcpError: '', webmcpHidden: false, webmcpMenuOpen: false }),
      WebMcpAutoChecked: (message): ShellStep => {
        // Turning auto-pair off is still writing the setting: an answer from before the write changes nothing.
        if (model.webmcpAuto === 'off') return step(model)
        if (model.webmcpAuto !== 'unchecked' || model.webmcpRequested || !message.pair) return step({ ...model, webmcpAuto: 'checked' })
        return step({ ...model, webmcpRequested: true, webmcpAuto: 'pairing', webmcpError: '', webmcpHidden: message.folded, webmcpMenuOpen: false })
      },
      WebMcpAutoPairOff: (): ShellStep =>
        step({ ...model, webmcpRequested: false, webmcpPairing: null, webmcpAuto: 'off', webmcpError: '', webmcpHidden: false, webmcpMenuOpen: false }),
      WebMcpAutoPairSaved: (message): ShellStep => step({ ...model, webmcpAuto: 'checked', webmcpError: message.error }),
      WebMcpPaired: (message): ShellStep =>
        step(model.webmcpRequested ? { ...model, webmcpPairing: { id: message.id, origin: message.origin, participant: message.participant } } : model),
      WebMcpPairEnded: (message): ShellStep =>
        step({
          ...model,
          webmcpRequested: false,
          webmcpAuto: 'checked',
          webmcpPairing: null,
          webmcpError: message.error,
          webmcpHidden: false,
          webmcpMenuOpen: false,
        }),
      WebMcpHid: (): ShellStep => step({ ...model, webmcpHidden: true, webmcpMenuOpen: false }),
      WebMcpShown: (): ShellStep => step({ ...model, webmcpHidden: false, webmcpMenuOpen: false }),
      WebMcpMenuToggled: (): ShellStep => step({ ...model, webmcpMenuOpen: !model.webmcpMenuOpen }),
      // The sheet opens on its whole list: a layout popover left open (a folder's, whose name fills the shared search
      // text) closes, and its text does not filter the sheet's views.
      ToggledSidebar: (): ShellStep => sheetToggled(model),
      ClosedSidebar: (): ShellStep =>
        model.sidebarOpen ? step({ ...model, sidebarOpen: false }, [MoveFocus.make({ selector: '#open-sidebar' })]) : step(model),
      ReceivedQuickActions: (message): ShellStep => {
        const bound = message.bound
        const last = rememberedOf(bound, model.quickActions.last)
        const quickActions = { ...model.quickActions, bound, last, ...(bound.length < 2 ? { open: false, hovered: -1 } : {}) }
        return step({ ...model, quickActions })
      },
      ReceivedSearchPins: (message): ShellStep => step({ ...model, searchPins: message.pins }),
      MovedSearchPin: ({ move }): ShellStep => {
        const before = model.searchPins
        const pins = SearchPins.move(before, move)
        return pins === before ? step(model) : step({ ...model, searchPins: pins }, [SaveSearchPins.make({ pins, before })])
      },
      PinnedSearchResult: (message): ShellStep => {
        const before = model.searchPins
        const pins = SearchPins.with(before, message.pin, message.pinned)
        return step({ ...model, searchPins: pins }, [SaveSearchPins.make({ pins, before })])
      },
      ReceivedPhoneBar: (message): ShellStep => step({ ...model, phoneBar: message.phoneBar, search: message.search }),
      ReceivedKeymap: (message): ShellStep => step({ ...model, keymap: message.keymap }),
      ReceivedPhoneLook: (message): ShellStep => step({ ...model, phoneLook: message.on }),
      ReceivedClockStyle: (message): ShellStep => step({ ...model, clockStyle: message.style }),
      OpenedQuickActions: (message): ShellStep => {
        if (model.quickActions.bound.length < 2) return step(model)
        const quickActions = { ...model.quickActions, open: true, hovered: -1 }
        return message.from === 'key'
          ? step({ ...model, quickActions }, [MoveFocus.make({ selector: '[data-quick-index="0"]' })])
          : step({ ...model, quickActions })
      },
      HoveredQuickAction: (message): ShellStep =>
        model.quickActions.open && model.quickActions.hovered !== message.index
          ? step({ ...model, quickActions: { ...model.quickActions, hovered: message.index } })
          : step(model),
      MovedQuickFocus: (message): ShellStep => {
        if (!model.quickActions.open) return step(model)
        const count = model.quickActions.bound.length + 1
        const index = ((message.index % count) + count) % count
        return step(model, [MoveFocus.make({ selector: `[data-quick-index="${index}"]` })])
      },
      ClosedQuickActions: (): ShellStep =>
        step({ ...model, quickActions: { ...model.quickActions, open: false, hovered: -1 } }, model.quickActions.open ? [ReturnQuickFocus.make({})] : []),
      NoticedQuickAction: (message): ShellStep => step(model, [QuickActionNotice.make({ message: message.message })]),
      AddedQuickAction: (message): ShellStep => {
        const bound = message.bound
        const quickActions = { ...model.quickActions, bound, last: rememberedOf(bound, model.quickActions.last), open: false, hovered: -1 }
        return step({ ...model, quickActions }, [SaveQuickActions.make({ actions: bound })])
      },
      AskedQuickActionReplace: (message): ShellStep => {
        const bound = model.quickActions.bound
        const plan = quickActionAddPlan(bound, message.command)
        if (plan.kind === 'bound') return step(model, [QuickActionNotice.make({ message: 'Already a quick action' })])
        if (plan.kind === 'added') {
          const quickActions = { ...model.quickActions, bound: plan.bound, last: rememberedOf(plan.bound, model.quickActions.last), open: false, hovered: -1 }
          return step({ ...model, quickActions }, [SaveQuickActions.make({ actions: plan.bound })])
        }
        const selected = replaceSlotOf(bound, model.quickActions.last, readQuickActionUsage())
        return step({
          ...model,
          quickActions: { ...model.quickActions, open: false, hovered: -1 },
          quickActionReplace: { command: message.command, selected },
        })
      },
      ChoseQuickActionReplace: (message): ShellStep => {
        const open = model.quickActionReplace
        const bound = model.quickActions.bound
        if (open === null || message.index < 0 || message.index >= bound.length) return step(model)
        const next = replacedQuickAction(bound, message.index, open.command)
        return step(
          {
            ...model,
            quickActionReplace: null,
            quickActions: { ...model.quickActions, bound: next, last: rememberedOf(next, model.quickActions.last) },
          },
          [SaveQuickActions.make({ actions: next })],
        )
      },
      ClosedQuickActionReplace: (): ShellStep => (model.quickActionReplace === null ? step(model) : step({ ...model, quickActionReplace: null })),
      RanQuickAction: (message): ShellStep => {
        const commands = options.shellActions.loaded()?.actions()
        const { bound, last } = model.quickActions
        const inbox = PhonePlaces.inbox(options.registry.kinds(), model.pluginsLoaded)
        const items = quickActionItems(bound, commands, inbox !== undefined)
        const asked = items.find(item => item.id === message.action)
        const close = { ...model, quickActions: { ...model.quickActions, open: false, hovered: -1 } }
        // A pick of a disabled bubble runs nothing; a tap repeats the remembered action, skipping one that is disabled
        // or no longer bound for the first enabled bound one.
        const repeat = message.repeat === true && message.action === last
        let action: QuickAction | undefined
        if (asked?.enabled === true) action = asked.id
        else if (repeat) action = repeatActionOf(bound, last, commands, inbox !== undefined)
        else if (asked === undefined) action = message.action
        // The button's own command is still on its way (its code, or its plugin's UI): the press is kept and runs once it
        // is here (`pageRun`), as a key pressed that early does.
        if (action === undefined && repeat && isCommandQuickAction(last) && (commands === undefined || !model.pluginsLoaded))
          return step({ ...close, pageRun: { id: last, input: {} }, pageRunBehind: false, pageRunPlace: null })
        if (action === undefined) return step(close)
        const closed = { ...close, quickActions: { ...close.quickActions, last: action } }
        const pressed = quickActionRan(action, inbox)
        if (pressed === undefined) return step(close)
        const next = update(closed, pressed)
        return step(next.model, [RememberQuickAction.make({ action }), ...next.commands])
      },
      MovedFocus: (): ShellStep => step(model),
      ReceivedBadge: (message): ShellStep => {
        const known = model.badges[message.kind]
        if (known?.count === message.count && known.tone === message.tone) return step(model)
        const badges = { ...model.badges, [message.kind]: { count: message.count, tone: message.tone } }
        return step({ ...model, badges }, [RememberBadges.make({ badges })])
      },
      LoadedPluginUi: (message): ShellStep => {
        let pageRun = model.pageRun
        const input = pageRun?.input
        if (pageRun?.id === pageCommandId('panel.open') && input && typeof input === 'object' && 'kind' in input && input.kind === PhonePlaces.pendingInbox) {
          const kind = PhonePlaces.inbox(options.registry.kinds(), true)
          pageRun = kind === undefined ? null : { ...pageRun, input: { kind } }
        }
        const loaded = { ...model, pageRun, enabledPlugins: message.enabled, pluginsLoaded: true }
        const done = rememberPhoneBar(rememberKinds(pluginsLoaded(model, loaded)))
        const actions = options.shellActions.loaded()
        if (done.model.pageRun === null || actions === undefined) return done
        const ran = ranPage(done.model, actions)
        return step(ran.model, [...done.commands, ...ran.commands])
      },
      RequestedThreadPanel: (message): ShellStep =>
        step({ ...model, threadPanelRequest: null }, [
          OpenThreadPanel.make({
            threadId: message.request.threadId,
            title: message.request.title,
            replace: !message.request.newTab,
            panel: message.request.panel,
            preview: message.request.preview === true,
          }),
        ]),
      ClosedThreadTabs: (message): ShellStep => {
        const panels = Object.values(model.panels.layout.panels).filter(
          candidate => candidate.kind === shellKinds.thread && message.threads.includes(ShellLayout.threadOf(candidate)),
        )
        return step(
          { ...model, closedThreads: model.closedThreads.filter(thread => !message.threads.includes(thread)) },
          panels.map(panel => CloseThreadTab.make({ panel: panel.id })),
        )
      },
      SyncedThreadPanels: (): ShellStep => syncThreads(model),
      ChangedInstall: (message): ShellStep => step({ ...model, installable: message.event === 'available' }),
      PressedInstall: (): ShellStep => step({ ...model, installable: false }, [PromptInstall.make({})]),
      AnsweredInstall: (message): ShellStep => step({ ...model, installable: message.outcome === 'unavailable' ? false : model.installable }),
      OpenedSettings: (): ShellStep => openSettings({ ...model, sidebarOpen: false, quickActions: { ...model.quickActions, open: false, hovered: -1 } }),
      RestoredSettings: (message): ShellStep => step(model, message.keys.length === 0 ? [] : [RestoreSettings.make({ keys: message.keys })]),
      ReceivedSettingsLook: (message): ShellStep => step({ ...model, settingsLook: { chrome: message.chrome, nav: message.nav } }),
      ReceivedSettingsPlacement: (message): ShellStep => {
        const placed = { ...model, settingsOpensIn: message.opensIn, settingsRestoring: false }
        return model.settingsRestoring ? openSettings(placed) : step(placed)
      },
      ReceivedSettingsIndex: (message): ShellStep => step({ ...model, settingsIndex: message.index }),
      ReceivedRegionLayout: (message): ShellStep => rememberPhoneBar(step({ ...model, regionLayout: message.layout })),
      MovedStatusItem: (message): ShellStep => {
        const slot = StatusItems.slot
        const prefs = model.regionLayout[slot]
        const items = Regions.ordered(options.registry.slotItems(slot))
        const listed = StatusItems.listed(items, prefs).map(item => item.id)
        const layout = { ...model.regionLayout, [slot]: StatusItems.moved({ prefs, listed, item: message.item, before: message.before }) }
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })])
      },
      ResetStatusItems: (): ShellStep => {
        const slot = StatusItems.slot
        if (model.regionLayout[slot] === undefined) return step(model)
        const { [slot]: _previous, ...layout } = model.regionLayout
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })])
      },
      OpenedPartMenu: ({ slot, item, x, y }): ShellStep => {
        const part = Regions.parts(options.registry, slot).find(entry => entry.id === item)
        return part === undefined || StatusItems.isHidden(model.regionLayout[slot], part) ? step(model) : step({ ...model, partMenu: { slot, item, x, y } })
      },
      ClosedPartMenu: (): ShellStep => step({ ...model, partMenu: null }),
      ChangedPartView: (message): ShellStep => {
        const layout = Regions.view(options.registry, model.regionLayout, message)
        const closed = { ...model, partMenu: null }
        return layout === model.regionLayout
          ? step(closed)
          : rememberPhoneBar(step({ ...closed, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })]))
      },
      MovedPart: (message): ShellStep => {
        const layout = Regions.move(options.registry, model.regionLayout, message)
        const closed = { ...model, partMenu: null }
        return layout === model.regionLayout
          ? step(closed)
          : rememberPhoneBar(step({ ...closed, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })]))
      },
      HidPart: (message): ShellStep => {
        const layout = Regions.visibility(options.registry, model.regionLayout, message)
        const closed = { ...model, partMenu: null }
        return layout === model.regionLayout
          ? step(closed)
          : rememberPhoneBar(step({ ...closed, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })]))
      },
      HidStatusItem: (message): ShellStep => {
        const slot = StatusItems.slot
        const entry = options.registry.slotItems(slot).find(item => item.id === message.item) ?? { id: message.item }
        const layout = { ...model.regionLayout, [slot]: StatusItems.toggled({ prefs: model.regionLayout[slot], entry, hidden: message.hidden }) }
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })])
      },
      ToggledStatusMenu: (message): ShellStep => step({ ...model, statusMenu: message.open }),
      ToggledContextColumn: (message): ShellStep => {
        const contextColumn = { ...model.contextColumn, open: message.open }
        return step({ ...model, contextColumn }, [RememberContextColumn.make({ state: contextColumn })])
      },
      FoldedContextCard: (message): ShellStep => {
        const contextColumn = ContextColumnStore.foldedCard(model.contextColumn, message)
        return step({ ...model, contextColumn }, [RememberContextColumn.make({ state: contextColumn })])
      },
      ArrangedContextCards: (message): ShellStep => {
        const { [contextCardsRegion]: previous, ...others } = model.regionLayout
        const layout =
          message.order.length === 0 && message.hidden.length === 0
            ? others
            : { ...others, [contextCardsRegion]: { ...previous, order: [...message.order], hidden: [...message.hidden] } }
        return step({ ...model, regionLayout: layout }, [StatusItems.save.make({ layout, previous: model.regionLayout })])
      },
      ResizedContextColumn: (message): ShellStep => {
        const contextColumn = ContextColumnStore.resized(model.contextColumn, message.width)
        return step({ ...model, contextColumn }, [RememberContextColumn.make({ state: contextColumn })])
      },
      AskedSideChat: (message): ShellStep => {
        const { main, side, fresh, draft, send } = message
        return step(model, [SideChatPart.open.make({ main, side, fresh, draft, send })])
      },
      OpenedSideChat: (message): ShellStep => {
        const { chat, draft, send } = message
        const sideChats = SideChatColumnStore.opened(model.sideChats, chat)
        const remembered = RememberSideChatColumn.make({ state: sideChats })
        const drafted = (from: ShellModel, key: string, value: string): ShellStep =>
          update(from, toThreads(key)(ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.UpdatedDraft({ value }) })))
        const beside = (from: ShellModel) => {
          const slots = ShellRead.threadSlotsOf(from).filter(slot => slot.side?.main === chat.main)
          return (slots.find(slot => slot.panel.id === ShellRead.currentTab(from)) ?? slots[0])?.key
        }
        // A draft that moves to the new side chat leaves the one it was typed in.
        const left = beside(model)
        const cleared = draft === '' || send || left === undefined ? step(model) : drafted(model, left, '')
        const synced = syncThreads({ ...cleared.model, sideChats })
        const key = beside(synced.model)
        if (key === undefined) return step(synced.model, [...cleared.commands, ...synced.commands, remembered])
        const shown = { ...synced.model, currentPanel: key }
        const filled = draft === '' ? step(shown) : drafted(shown, key, draft)
        const sent = send ? update(filled.model, toThreads(key)(ThreadPanelMessage.GotThreadViewMessage({ message: ThreadViewMessage.Submitted({}) }))) : filled

        return step(sent.model, [
          ...cleared.commands,
          ...synced.commands,
          remembered,
          ...(draft === '' ? [] : filled.commands),
          ...(send ? sent.commands : []),
          ...focusDrawnComposer(sent.model),
        ])
      },
      ClosedSideChat: (message): ShellStep => {
        // Another one took its place while it was being discarded.
        if (SideChatColumnStore.openOf(model.sideChats, message.main)?.threadId !== message.side) return step(model)
        const sideChats = SideChatColumnStore.closed(model.sideChats, message.main)
        const inSide = SideChatKey.is(model.currentPanel)
        const synced = syncThreads({ ...model, sideChats })

        return step(synced.model, [...synced.commands, RememberSideChatColumn.make({ state: sideChats }), ...(inSide ? focusDrawnComposer(synced.model) : [])])
      },
      DiscardedSideChat: (message): ShellStep => step(model, [SideChatPart.discard.make({ main: message.main, side: message.side })]),
      NamedSideChat: (message): ShellStep => {
        const named = withSideTitle(model, message.threadId, message.title)
        return step(named, [RememberSideChatColumn.make({ state: named.sideChats })])
      },
      ResizedSideChat: (message): ShellStep => {
        const sideChats = SideChatColumnStore.resized(model.sideChats, message.width)
        return step({ ...model, sideChats }, [RememberSideChatColumn.make({ state: sideChats })])
      },
      FocusedThreadView: (message): ShellStep =>
        step(model.threads[message.key] === undefined || model.currentPanel === message.key ? model : { ...model, currentPanel: message.key }),
      MovedToThreadView: (message): ShellStep => {
        if (model.threads[message.key] === undefined) return step(model)
        const moved = { ...model, currentPanel: message.key }
        return step(moved, focusDrawnComposer(moved))
      },
      RanStatusMenu: (message): ShellStep => runCommand(model, message.command),
      ReceivedPanelNames: (message): ShellStep => rememberKinds(step({ ...model, panelNames: message.names })),
      RenamedPanel: (message): ShellStep => {
        const { [message.kind]: _previous, ...others } = model.panelNames
        const declared = options.registry.declaredTitle(message.kind)
        const names = message.title === '' || message.title === declared ? others : { ...others, [message.kind]: message.title }
        return step({ ...model, panelNames: names }, [TabMenu.saveNames.make({ names })])
      },
      OpenedSettingsTab: (): ShellStep => step(closeSettings(model), [OpenSettingsTab.make(settingsTabArgs(model)), ...loadingSettings()]),
      ToggledSettingsSize: (): ShellStep => step({ ...model, settingsExpanded: !model.settingsExpanded }),
      DialogChanged: (message): ShellStep => step({ ...model, dialog: message.dialog, dialogDrawn: message.dialog ?? model.dialogDrawn }),
      // The page's own answer to a question an island asked (`IslandEvents.RunAsked`): nothing was run on Cancel, so
      // nothing is said; a run says what it did, in the words the plugin that asked gave (`said`, or `refused` when this
      // installation does not serve the operation at all).
      // The question is settled: the run it named starts here, as a command of its own, so it finishes whatever is asked
      // next (`AskedFromIsland`) and says what it did in the plugin's words.
      AnsweredAsk: (message): ShellStep => {
        const settled = model.asked !== null && model.asked.id === message.asked.id ? { ...model, asked: null } : model
        return message.confirmed ? step(settled, [RunAnsweredAsk.make({ asked: message.asked })]) : step(settled)
      },
      // Another question was open (the dialog host keeps one): the page says so instead of asking twice.
      AskRefused: (message): ShellStep => {
        if (message.message !== '') toasts.show({ message: message.message })
        return step({ ...model, asked: null })
      },
      FoundStall: ({ text }): ShellStep => step({ ...model, stallNotice: { text, expanded: false } }),
      ToggledStall: (): ShellStep =>
        step(model.stallNotice === null ? model : { ...model, stallNotice: { ...model.stallNotice, expanded: !model.stallNotice.expanded } }),
      DismissedStall: (): ShellStep => step({ ...model, stallNotice: null }),
      Toasted: (message): ShellStep => step({ ...model, ...ShellToast.start(model, message) }),
      WalkthroughStarted: (message): ShellStep =>
        step({
          ...model,
          walkthrough: {
            id: message.id,
            title: message.title,
            panel: message.panel,
            panelId: message.panelId ?? ShellRead.walkthroughPanelId(model, message.panel),
            steps: message.steps,
            step: 0,
            run: (model.walkthrough?.run ?? 0) + 1,
          },
        }),
      WalkthroughStepped: (message): ShellStep => {
        const current = model.walkthrough
        if (current === null || current.steps.length === 0) return step(model)
        const stepIndex = Math.max(0, Math.min(current.steps.length - 1, message.step))
        return step(stepIndex === current.step ? model : { ...model, walkthrough: { ...current, step: stepIndex } })
      },
      WalkthroughClosed: (): ShellStep => step(model.walkthrough === null ? model : { ...model, walkthrough: null }),
      WalkthroughEmpty: (): ShellStep => {
        if (model.walkthrough === null) return step(model)
        const cleared = { ...model, walkthrough: null }
        return step({
          ...cleared,
          ...ShellToast.start(cleared, { message: 'Nothing to show here right now: those controls are not on screen.', action: null }),
        })
      },
      // Only the toast the timer was started for: a newer toast keeps its whole time.
      ToastExpired: (message): ShellStep =>
        step(model.toast !== null && model.toast.id === message.id && !model.toast.held ? { ...model, toast: null } : model),
      DismissedToast: (): ShellStep => step({ ...model, toast: null }),
      HeldToast: (): ShellStep => step(model.toast === null || model.toast.held ? model : { ...model, toast: { ...model.toast, held: true } }),
      // Its own time again: the `toast-timer` subscription starts over when `held` changes.
      ReleasedToast: (): ShellStep => step(model.toast === null || !model.toast.held ? model : { ...model, toast: { ...model.toast, held: false } }),
      // The action the toast declared, run as a palette row runs it: the page learns nothing about the plugin that raised it.
      RanToastAction: (): ShellStep => {
        const action = model.toast?.action ?? null
        return action === null ? step(model) : runCommand({ ...model, toast: null }, { id: pageCommandId(action.command), input: action.input })
      },
      // An island a host drew could not ask for itself (the turn's own Land, in the timeline): the page asks it here.
      AskedFromIsland: (message): ShellStep => askedRun(model, message.asked),
      AnsweredDialog: (message): ShellStep =>
        model.dialog?.id === message.id ? step(model, [AnswerDialog.make({ id: message.id, choice: message.choice, by: message.by })]) : step(model),
      DialogAnswered: (): ShellStep => step(model),
      // The model seat's picker opened or closed (the seat publishes it): the page's state reports it as an overlay.
      ChangedSeatPopover: (message): ShellStep => step(model.seatPopover === message.anchor ? model : { ...model, seatPopover: message.anchor }),
      // One popover at a time over the card; closing it gives the caret back to the draft. Only the close that found it
      // open moves the caret.
      OpenedComposerPopover: (message): ShellStep =>
        message.item === ''
          ? step({ ...model, composerPopover: '' }, closedPopoverFocus(model))
          : step({ ...model, composerPopover: message.item, palette: paletteInitial }),
      // The composer's agent select (owner, d22 message 1099): the role sits beside the model route and never replaces it, nor
      // the other way round. The panel keeps it — an open thread stores it, a new thread drafts it for the thread its first
      // message makes — reading the profile against the thread's own default agent, which the shell never decides.
      PickerAgent: (message): ShellStep =>
        model.currentPanel === ''
          ? step(model)
          : update(
              model,
              ShellMessage.GotThreadsMessage({
                key: model.currentPanel,
                message: { _tag: 'GotThreadViewMessage', message: ThreadViewMessage.PickedAgent({ agent: message.agent }) },
              }),
            ),
      HintPressed: (message): ShellStep => runCommand(model, { id: pageCommandId('hint.run'), input: { action: message.action } }),
      RanHint: (message): ShellStep => {
        const run = RunHint.make({ action: message.action })
        if (message.action._tag !== 'RetryParts') return step(model, [run])
        // The panels keep their own record of the bodies that failed; one Retry asks for those too.
        const retried = layout.layoutUpdate(model.panels, LayoutMessage.RetriedBodies())
        return step({ ...model, panels: retried.model }, [run, ...lifted(retried.commands, toPanels)])
      },
      // The route setting changed anywhere (`config.changes`): what new threads start on is read again.
      InstallationRouteChanged: (): ShellStep => step(model, [ReadInstallationRoute.make({})]),
      ReceivedInstallationRoute: (message): ShellStep => step({ ...model, installationRoute: message.route }),
      OpenedPalette: (message): ShellStep => step(model.palette.open ? model : openPalette(model, message.from)),
      OpenedObjectPalette: (message): ShellStep => step({ ...model, palette: Palette.seeded(model.palette, { object: message.object, objectOnly: true }) }),
      SteppedHistory: (message): ShellStep => step(model, [StepHistory.make({ delta: message.delta })]),
      // The place the page landed on is one entry of the arrows' history: the list beside them reads it.
      VisitedPlace: (message): ShellStep => {
        const place = { thread: message.thread, panel: message.panel, view: message.view, settings: message.settings }
        const label = HistoryMenu.labelOf(model, place, kind => registry.kind(kind)?.title)
        if (label === '' || message.search === '') return step(model)
        return step({ ...model, history: HistoryMenu.visited(model.history, { search: message.search, label }) })
      },
      ToggledHistoryMenu: (message): ShellStep => step(model.historyMenu === message.open ? model : { ...model, historyMenu: message.open }),
      // A row of the list: the page goes back to that place, as following a link to it would (and closes the list).
      PickedVisit: (message): ShellStep => appliedUrl({ ...model, historyMenu: false }, PageUrl.decode(message.search)),
      ClosedPalette: (): ShellStep => closePalette(model),
      PressedShortcut: (message): ShellStep => pressedKey(model, message.keys, message.from, message.row),
      DismissedOverlays: (): ShellStep => {
        if (model.palette.open) return closePalette(model)
        if (model.composerPopover !== '') return step({ ...model, composerPopover: '' }, closedPopoverFocus(model))
        if (model.seatPopover !== '') return step(model, [AskSeat.make({ threadId: ShellRead.currentThreadId(model), open: false })])
        return step(model)
      },
      // The palette's highlight moved onto a row that previews what it would run, or off it (the theme quick pick).
      PalettePreviewed: (message): ShellStep => previewRow(model, message.command, message.ends),
      // A command typed into the palette (`page.palette.open`): the body mounts again with the query as its seed.
      PaletteTyped: (message): ShellStep => step({ ...model, palette: Palette.seeded(model.palette, { query: message.value }) }),
      PaletteAnswered: (): ShellStep => step({ ...model, palette: paletteInitial, paletteRequest: null }, focusComposer(model)),
      // A refused approval, rejection, interrupt or resume reopens the palette with the reason.
      PaletteFailed: (message): ShellStep => step({ ...model, palette: Palette.seeded(model.palette, { error: message.message }), paletteRequest: null }),
      RefusedPanel: message => panelCommand(model, message),
      AnsweredPanel: message => panelCommand(model, message),
      // A palette open before the chunk arrived lists the actions now; a palette row's action waiting on it runs.
      LoadedShellActions: (): ShellStep => {
        const listed = { ...model, palette: { ...model.palette } }
        const loaded = options.shellActions.loaded()
        return loaded === undefined ? step(listed) : ranPage(listed, loaded)
      },
      FinishedPageRun: (message): ShellStep =>
        step({
          ...model,
          pageRun: null,
          pageRunBehind: false,
          pageRunPlace: null,
          palette: message.error === '' ? model.palette : Palette.seeded(model.palette, { error: message.error }),
        }),
      PaletteRan: (message): ShellStep => paletteRan(model, message.action),
      // The thread's box takes the text only when it is empty: a draft a person typed, or a thread already open with text, is kept.
      OpenedDraftedThread: (message): ShellStep => {
        const shown = shownNow(step(model))
        const synced = syncThreads(shown.model)
        const key = Object.keys(synced.model.threads).find(panel => synced.model.threads[panel]?.threadView.threadId === message.threadId)
        const current = key === undefined ? undefined : synced.model.threads[key]
        if (key === undefined || current === undefined || current.threadView.draft.trim() !== '')
          return step(synced.model, [...shown.commands, ...synced.commands])
        const drafted = update(
          synced.model,
          ShellMessage.GotThreadsMessage({ key, message: { _tag: 'GotThreadViewMessage', message: { _tag: 'UpdatedDraft', value: message.text } } }),
        )
        return step(drafted.model, [...shown.commands, ...synced.commands, ...drafted.commands])
      },
      // A New thread asked for in the same command opens first, so the text lands in its composer, not the old tab's.
      // New thread may reuse a tab whose box already holds unsent text: that text stays, and the draft follows it.
      WroteDraft: (message): ShellStep => {
        const shown = shownNow(step(model))
        const key = shown.model.currentPanel
        const typed = shown.model.threads[key]?.threadView.draft ?? ''
        const kept = message.text !== '' && typed.trim() !== '' && typed !== message.text
        const value = kept ? `${typed.trimEnd()}\n\n${message.text}` : message.text
        const drafted = update(
          shown.model,
          ShellMessage.GotThreadsMessage({ key, message: { _tag: 'GotThreadViewMessage', message: { _tag: 'UpdatedDraft', value } } }),
        )
        return step(drafted.model, [...shown.commands, ...drafted.commands])
      },
      // A palette row names the command it runs; the palette makes way for what it asked for. The revision carries on, so a
      // command that reopens it (a second tool's form) mounts a fresh body instead of keeping the one keyed like it.
      PaletteCommandRan: (message): ShellStep => {
        const ran = runCommand(
          // The row the palette opened on stays with a form its action opens, so the form fills the row's id.
          {
            ...model,
            palette: { ...paletteInitial, revision: model.palette.revision, object: model.palette.object, objectOnly: model.palette.objectOnly },
          },
          message.command,
        )
        if (ran.model.palette.open) return ran
        const closed = { ...ran.model, palette: { ...ran.model.palette, object: null, objectOnly: false } }
        return movesFocus(ran.commands) ? step(closed, ran.commands) : step(closed, [...ran.commands, ...focusComposer(model)])
      },
      // A control's press keeps the focus where it was (a dialog it opens gives it back there); the phone's menu holding the
      // control makes way for what it opened.
      // A thread opened in the same command is shown first, so what follows the open (its found message) reaches that tab.
      PressedCommand: (message): ShellStep => {
        const shown = shownNow(step(model))
        // A phone bar press while the Search screen is open goes there and puts the screen away first.
        const base = model.palette.open
          ? { ...shown.model, palette: paletteInitial, paletteFocus: '', sidebarOpen: false }
          : { ...shown.model, sidebarOpen: false }
        const ran = runCommand(base, message.command)
        return step(ran.model, [...shown.commands, ...ran.commands])
      },
      GotThreadsMessage: (message): ShellStep => {
        const item = model.threads[message.key]
        if (item === undefined) return step(model)
        const next = ThreadPanelPart.update(item, message.message)
        const threads = { ...model.threads, [message.key]: next.model }
        const asked = next.model.outbox === null ? { ...model, threads } : threadPanelAsked({ ...model, threads }, next.model.outbox, message.key)
        // A dock row asked for another panel (the thread's processes, its subagents): only the shell knows the layout.
        const opening =
          next.model.outbox?._tag === 'OpenPanel'
            ? [OpenedIslandPanel.make({ kind: next.model.outbox.kind, params: next.model.outbox.params, background: false })]
            : []
        // A title edited in the bar renames the thread through the command a tab's field runs (`page.thread.rename`).
        const out = next.model.outbox
        const renamed =
          out?._tag === 'RenameThread' ? runCommand(asked, { id: pageCommandId('thread.rename'), input: { threadId: out.threadId, title: out.title } }) : null
        // The way on from a thread that is not there: this tab's new-thread page, or the thread list.
        const left =
          out?._tag === 'LeaveMissing'
            ? runCommand(
                asked,
                out.to === 'new-thread' ? { id: pageCommandId('thread.new'), input: {} } : { id: pageCommandId('panel.open'), input: { kind: 'threads' } },
              )
            : null
        // Typing or sending in a preview tab's composer keeps the tab (VS Code).
        const typed =
          message.message._tag === 'GotThreadViewMessage' &&
          (message.message.message._tag === 'UpdatedDraft' ||
            message.message.message._tag === 'ComposerTyped' ||
            message.message.message._tag === 'Submitted' ||
            message.message.message._tag === 'SubmittedNow' ||
            message.message.message._tag === 'SubmittedQueue')
        const base = renamed?.model ?? left?.model ?? asked
        const kept =
          typed && model.panels.layout.panels[message.key]?.preview === true ? update(base, toPanels(LayoutMessage.KeptTab({ panel: message.key }))) : null
        return step(kept?.model ?? base, [
          ...lifted(next.commands, toThreads(message.key)),
          ...opening,
          ...(renamed?.commands ?? []),
          ...(left?.commands ?? []),
          ...(kept?.commands ?? []),
        ])
      },
      // An archived thread's tab closes (QA #13): it is read-only now. A batch archives several in one go: each joins the
      // list, so none overwrites another before the tabs close.
      ThreadLeftList: (message): ShellStep => {
        const closed = model.panels.closed.filter(({ panel }) => panel.kind !== shellKinds.thread || ShellLayout.threadOf(panel) !== message.threadId)
        const panels =
          closed.length === model.panels.closed.length ? model.panels : { ...model.panels, closed, notice: 'Skipped a closed tab because its thread is gone.' }
        return step({ ...model, panels, closedThreads: [...model.closedThreads, message.threadId] })
      },
      GotConfigMessage: (): ShellStep => step(model),
      GotSettingsMessage: (message): ShellStep =>
        step({
          ...model,
          settings: { ...model.settings, isOpen: message.message._tag === 'RequestedOpen' },
          settingsShown: model.settingsShown || message.message._tag === 'RequestedOpen',
          settingsOpening: false,
        }),
      GotShortcutsMessage: (message): ShellStep => {
        const shortcuts = ChromeParts.shortcutsUpdate(model.shortcuts, message.message)
        // The sheet closing gives the focus back the way the palette does: to what `?` was pressed on, else the composer.
        const closing = model.shortcuts.open && !shortcuts.open
        return step({ ...model, shortcuts }, closing ? [ReturnFocus.make({ launcher: model.shortcuts.from, fallback: composerFallback(model) })] : [])
      },
      GotThemeMessage: (message): ShellStep => {
        const next = ThemePart.update(model.theme, message.message)
        return step(
          { ...model, theme: next.model },
          lifted(next.commands, inner => ShellMessage.GotThemeMessage({ message: inner })),
        )
      },
      PickedSheetRow: (message): ShellStep => {
        const next = update(model, ShellMessage.GotPanelsMessage({ message: message.message }))
        return { ...next, model: { ...next.model, sidebarOpen: false } }
      },
      PickedSettingsRow: (message): ShellStep => {
        const next = update(model, ShellMessage.GotPanelsMessage({ message: message.message }))
        // Settings as a tab stays where it is: the panel opens beside it.
        return showsPanel(message.message) && model.settings.isOpen ? { ...next, model: closeSettings(next.model) } : next
      },
      GotPanelsMessage: (message): ShellStep => {
        // The answer is a different arrangement from the one this page painted: another device wrote the layout since this
        // browser kept its copy, so that arrangement is what the page draws, and the one save this page issued before the
        // answer is dropped with the copy (`DrawnLayout.keep`), so screen and store say the same thing. Only what makes
        // `Restored` keep what this page drew is dropped (`revision`, and `saved` with it so the next change is saved): the
        // live part stays, so the phone or wide layout, focus, a measured size and an open menu survive the answer.
        if (message.message._tag !== 'Restored') return afterRestore(model, message)
        // New pressed on the default arrangement, before anything was known, is not a wish to replace the stored layout.
        const onlyNew = !model.panels.restored && model.earlyNewThread === model.panels.revision
        const replaced = onlyNew || DrawnLayout.writtenSince(message.message.document)
        const starting = replaced ? { ...model, panels: { ...model.panels, revision: 0, saved: 0 } } : model
        const answered = afterRestore({ ...starting, earlyNewThread: null, awaitingLayout: false }, message)
        return replaced ? newThreadKept(model, answered) : answered
      },

      OpenedTabAt: (message): ShellStep => {
        const next = update(model, toPanels(message.open))
        const tabs = ShellRead.threadPanelsOf(next.model.panels.layout).filter(panel => ShellLayout.threadOf(panel) === message.threadId)
        // The tab this opened; a thread whose tab only moved has no new one, and shows the message where it went.
        const tab =
          tabs.find(panel => model.panels.layout.panels[panel.id] === undefined) ??
          tabs.find(panel => panel.id === ShellRead.focusedPanel(next.model.panels.layout)?.id) ??
          tabs[0]
        if (tab === undefined) return next
        // The message is the thread's own: with the focus in the side chat beside it, the thread takes it back.
        const currentPanel = next.model.currentPanel === SideChatKey.of(tab.id) ? tab.id : next.model.currentPanel
        return { ...next, model: { ...next.model, currentPanel, landings: { ...next.model.landings, [tab.id]: message.message } } }
      },
      LandedTab: (): ShellStep => {
        const messageId = ShellRead.landingDue(model)
        if (messageId === '') return step(model)
        const landings = Record.filter(model.landings, (_, key) => key !== model.currentPanel)
        const shown = ThreadViewMessage.RevealedMessage({ messageId, root: 'thread-scroll' })
        return update({ ...model, landings }, toThreads(model.currentPanel)({ _tag: 'GotThreadViewMessage', message: shown }))
      },

      RanTabMenu: (message): ShellStep => {
        // The caret goes back to the tab first; a command that moves it (a closed tab, an edited title) runs after.
        const closed = layout.layoutUpdate(model.panels, LayoutMessage.ToggledMenu({ menu: null }))
        const inThread = threadFieldCommands.has(message.command.id)
        const shown = inThread
          ? threadToFront({ ...model, panels: closed.model, tabSubmenu: '' }, message.panel)
          : step({ ...model, panels: closed.model, tabSubmenu: '' })
        const ran = runCommand(shown.model, message.command)
        // A field it opened (the title's, the find bar's, the list's) takes the caret itself: handing it to the tab after
        // would blur it, and close the title's.
        const fieldOpened = inThread || (ran.model.tabTitle !== null && model.tabTitle === null)
        const back = fieldOpened ? [] : [MoveFocus.make({ selector: `#wb-tab-${message.panel}` })]
        return step(ran.model, [...lifted(closed.commands, toPanels), ...shown.commands, ...back, ...ran.commands])
      },
      ClosedTabMenu: (message): ShellStep => {
        if (TabMenu.openFor(model.panels.menu) !== message.panel) return step(model)
        // Back to what opened it: the tab, or the thread's ⋯ (owner round 22: every popover gives its trigger the focus back).
        const anchor = TabMenu.anchorFor(model.panels.menu) ?? `wb-tab-${message.panel}`
        const closed = layout.layoutUpdate(model.panels, LayoutMessage.ToggledMenu({ menu: null }))
        return step({ ...model, panels: closed.model, tabSubmenu: '' }, [
          ...lifted(closed.commands, toPanels),
          MoveFocus.make({ selector: `[id="${anchor}"]` }),
        ])
      },
      ToggledTabSubmenu: (message): ShellStep => step({ ...model, tabSubmenu: message.submenu }),
      BeganTabTitle: (message): ShellStep => {
        const panel = model.panels.layout.panels[message.panel]
        if (panel === undefined) return step(model)
        // A phone's thread bar names the thread itself (the strip's tab is not drawn there, `base.css`): the field is drawn
        // in the bar, so the panel holds the draft and its commit runs the same `page.thread.rename` command.
        const item = model.threads[panel.id]
        if (model.panels.phone && panel.kind === shellKinds.thread && item !== undefined)
          return step({
            ...model,
            threads: {
              ...model.threads,
              // The draft starts from what the bar shows: the thread's listed title.
              [panel.id]: ThreadPanelPart.update(item, ThreadPanelMessage.BeganTitle({ title: ShellRead.panelTitle(model, panel) ?? shownTitle(model, panel) }))
                .model,
            },
          })
        return step({ ...model, tabTitle: { panel: panel.id, value: shownTitle(model, panel) } })
      },
      TypedTabTitle: (message): ShellStep =>
        model.tabTitle === null ? step(model) : step({ ...model, tabTitle: { ...model.tabTitle, value: message.value } }),
      CommittedTabTitle: (): ShellStep => committedTitle(model),
      CancelledTabTitle: (): ShellStep =>
        model.tabTitle === null ? step(model) : step({ ...model, tabTitle: null }, [MoveFocus.make({ selector: `#wb-tab-${model.tabTitle.panel}` })]),
      // A new title shows at once: the thread list's titles are what a thread tab reads, and `threads.watch` confirms it.
      ActedOnThread: (message): ShellStep => {
        const act = message.act
        const threadTitles =
          act._tag === 'Rename'
            ? model.threadTitles.map(thread => (thread.threadId === message.threadId ? { ...thread, title: act.title } : thread))
            : model.threadTitles
        // A side chat is in no list: its own view and what this device kept of it carry the name.
        const renamed = act._tag === 'Rename' ? withSideTitle(model, message.threadId, act.title) : model
        return step({ ...renamed, threadTitles }, [TabMenu.act.make({ threadId: message.threadId, act })])
      },
      GotIslandHostMessage: (message): ShellStep => islandAsked(model, message.message),
      GotSettingsSectionsMessage: (message): ShellStep => {
        const next = SettingsSectionsPart.update(model.settingsSections, message.message)
        return step(
          { ...model, settingsSections: next.model, settingsTab: next.selected ?? model.settingsTab },
          // Its commands are the layout's own (a section's `Open …` row) or messages back to the part.
          lifted(next.commands, inner =>
            isSettingsSectionsMessage(inner) ? ShellMessage.GotSettingsSectionsMessage({ message: inner }) : ShellMessage.PickedSettingsRow({ message: inner }),
          ),
        )
      },
    })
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
    message._tag === 'OpenPanel'
      ? step(model, [OpenedIslandPanel.make({ kind: message.kind, params: message.params, background: message.background === true })])
      : step(model)

  // Only the loaded page actions issue these presses, and the chunk stays loaded through the answer.
  const panelCommand = (model: ShellModel, event: Parameters<typeof PageCommands.panelCommand>[1]): ShellStep => {
    const loaded = options.shellActions.loaded()
    if (loaded === undefined) return step({ ...model, palette: Palette.seeded(model.palette, { error: 'Open the command menu and try again.' }) })
    return loaded.commands.panelCommand(model, event, {
      runCommand,
      showTab: (current, panel) => update(current, toPanels(LayoutMessage.ShowedTab({ panel }))),
      focus: args => Command.map(FocusSelector.make(args), toPanels),
      ask: args => OpenAnswered.make(args),
    })
  }

  const paletteRan = (model: ShellModel, action: Extract<ShellMessage, { readonly _tag: 'PaletteRan' }>['action']): ShellStep => {
    // A command opening a tool's form (`page.palette.tool`): the body mounts on it and runs it itself.
    const toolForm = (tool: Extract<typeof action, { readonly _tag: 'OpenTool' | 'RunTool' }>): ShellStep =>
      step({
        ...model,
        palette: Palette.seeded(model.palette, { tool: tool.operation, objectOnly: model.palette.object !== null }),
      })
    return Match.valueTags(action, {
      OpenTool: toolForm,
      RunTool: toolForm,
      // A scope's create (`PaletteScope.capture`): the body runs it and stays open, confirming what it made; the typed
      // text stays in the field, so a refusal leaves it there to fix and send again.
      Capture: (action): ShellStep =>
        step({
          ...model,
          palette: Palette.seeded(model.palette, {
            capture: action,
            query: typeof action.input.text === 'string' ? action.input.text : '',
          }),
        }),
      Page: (action): ShellStep =>
        step({ ...model, palette: paletteInitial, pageRun: { id: pageCommandId(action.name), input: action.input }, pageRunPlace: null }, focusComposer(model)),
      Operation: (action): ShellStep => step({ ...model, paletteRequest: action, palette: paletteInitial }),
      OpenAnswered: action => panelCommand(model, action),
      PageEvent: (action): ShellStep => step({ ...model, palette: paletteInitial }, [DispatchPageEvent.make({ event: action.event, input: action.input })]),
      // The drawer's own row opens it: the page it opens is behind the drawer, so the drawer closes here too.
      // DSH's New thread opens a tab of its own beside the thread on screen (owner round 9); a tab already on the
      // new-thread page is reused rather than doubled.
      NewThread: (): ShellStep => {
        const fresh = ShellRead.focusedUrlState(model).thread === ''
        const opened = openThreadFrom(model, '', '')
        const shown = shownNow(step({ ...opened, sidebarOpen: false, threadPanelRequest: { threadId: '', title: '', newTab: !fresh, panel: '' } }))
        // The caret goes to the box of the tab this opened, not of the one it was pressed over, and last: on a phone the
        // layout's own focus move gives it to the whole panel.
        return step({ ...shown.model, earlyNewThread: shown.model.panels.revision }, [
          ...shown.commands,
          FocusOnceDrawn.make({ selector: ShellRead.inCurrent(shown.model, '#message-draft') }),
        ])
      },
      SwitchThread: (action): ShellStep =>
        step(openThreadFrom(model, action.threadId, action.title, action.preview === true), [
          ...(action.focus === true ? [MoveFocus.make({ selector: ShellRead.inCurrent(model, '#message-draft') })] : focusComposer(model)),
          // The thread is shown by a later layout step: the seat request names it, and its seat answers once it mounts.
          ...(action.picker === true ? [AskSeat.make({ threadId: action.threadId, open: true })] : []),
        ]),
      ChangeModel: (): ShellStep =>
        step({ ...model, palette: paletteInitial, composerPopover: '' }, [AskSeat.make({ threadId: ShellRead.currentThreadId(model), open: true })]),
    })
  }

  /**
   * The page's first state: the shell's seed, then Settings on the section the URL names (the thread and panel a link
   * carries are applied by the layout store's load).
   */
  const init = (search: string): ShellStep => {
    const state = PageUrl.decode(search)
    const listed = layout.layoutInit()
    // The arrangement this device drew last (`drawn-layout.ts`) paints before the store answers, so a busy server no
    // longer leaves a white page: the stored layout replaces it, and a change made meanwhile is saved only once that
    // layout is known (the store holds the save). Nothing known yet draws nothing, and `base.css` holds the skeleton.
    const drawn = DrawnLayout.atBoot.document
    const panels =
      drawn === null ? listed : { ...layout.layoutUpdate(listed.model, LayoutMessage.Restored({ document: drawn, notice: '' })), commands: listed.commands }
    const theme = ThemePart.init()
    const knownPhoneBar = PhoneBarCache.read()
    const model: ShellModel = {
      status: 'connecting',
      nextAttempt: null,
      connectionRefused: false,
      connectionNow: 0,
      offlineShown: false,
      reconnected: false,
      updateReady: false,
      refused: [],
      reloadOnUpdate: true,
      reloadWaiting: false,
      restarted: false,
      hot: null,
      railUndo: null,
      asked: null,
      askSeq: 0,
      toast: null,
      stallNotice: null,
      toastSeq: 0,
      follow: null,
      webmcpRequested: false,
      webmcpAuto: 'unchecked',
      webmcpPairing: null,
      webmcpError: '',
      webmcpHidden: false,
      webmcpMenuOpen: false,
      sidebarOpen: false,
      quickActions: { bound: defaultQuickActions, last: rememberedOf(defaultQuickActions, readRememberedQuickAction()), open: false, hovered: -1 },
      searchPins: [],
      phoneBar: Option.none(),
      keymap: { surface: 'web', preset: null, bindings: [] },
      phoneLook: false,
      clockStyle: 'none',
      search: 'screen',
      quickActionReplace: null,
      settingsTab: state.settings === '' ? 'general' : state.settings,
      palette: paletteInitial,
      paletteFocus: '',
      paletteRequest: null,
      palettePreview: '',
      pageRun: null,
      pageRunBehind: false,
      pageRunPlace: null,
      opening: [],
      installationRoute: null,
      composerPopover: '',
      seatPopover: '',
      threadPanelRequest: null,
      earlyNewThread: null,
      awaitingLayout: drawn !== null,
      closedThreads: [],
      threadSync: {},
      viewsOpened: 0,
      landings: {},
      currentPanel: '',
      lastThreadPanel: readLastThreadPanel(),
      runFollow: {},
      followed: { search, step: 0 },
      history: [],
      historyMenu: false,
      installable: false,
      enabledPlugins: [],
      railOffered: readRailOffered(),
      railOfferSave: null,
      badges: readBadges(),
      knownKinds: KindCache.read(),
      knownPhoneBar,
      pluginsLoaded: false,
      settingsExpanded: false,
      regionLayout: knownPhoneBar.prefs === undefined ? {} : { [ShellRegions.phoneBar]: knownPhoneBar.prefs },
      statusMenu: false,
      partMenu: null,
      contextColumn: ContextColumnStore.read(),
      sideChats: SideChatColumnStore.read(),
      panelNames: {},
      settingsOpensIn: 'tab',
      settingsLook: { chrome: 'full', nav: [] },
      settingsRestoring: false,
      settingsIndex: { plugins: [], modified: [] },
      settingsShown: false,
      settingsOpening: false,
      walkthrough: null,
      dialog: null,
      dialogDrawn: null,
      threadTitles: [],
      threadOrder: [],
      threadPins: {},
      threads: {},
      threadList: {},
      config: {},
      settings: { id: 'settings', isOpen: false },
      firstRun: { open: true, dismissed: false },
      shortcuts: { open: false, from: '' },
      theme: theme.model,
      look: ChromeParts.lookInitial,
      accounts: {},
      harnesses: {},
      panels: { ...panels.model, closed: closedTabs.read() },
      tabSubmenu: '',
      tabTitle: null,
      islandHost: {},
      settingsSections: SettingsSectionsPart.init(),
    }
    const started: ReadonlyArray<ShellCommand> = [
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
    const synced = syncThreads(moved.model, request.threadId === '' ? ShellRead.focusedPanel(moved.model.panels.layout)?.id : undefined)
    return step(synced.model, [...result.commands, ...rest, ...moved.commands, ...synced.commands])
  }

  /** Plugins that loaded before the saved layout arrived make their rail offers once it is restored. */
  const offeredOnRestore = (model: ShellModel, message: ShellMessage, result: ShellStep): ShellStep => {
    if (message._tag !== 'GotPanelsMessage' || model.panels.restored || !result.model.panels.restored || !result.model.pluginsLoaded) return result
    const offered = railOffers(result.model)
    return step(offered.model, [...result.commands, ...offered.commands])
  }

  /**
   * The one exit every message leaves by: the thread panels follow the layout in the update that moved it, before any
   * draw sees the two disagree. A message that opens, closes, focuses or retargets a thread tab (the address's thread at
   * load among them) otherwise leaves `threads` and `threadSync` one update behind, and `panelView`'s guard paints the
   * empty `aria-busy` box for that update: the panel is unmounted and mounted again, so every island inside it starts
   * over — an open `⋯` menu shuts itself, losing its rows and the keyboard's focus (work finding 14, `plans/work/
   * web-load-and-fetch.md`).
   *
   * Only a message that *makes* the panels stale is caught here: a page that has not read its panels yet (a boot before
   * `SyncedThreadPanels`, a test's bare model) stays as it was, so `SyncedThreadPanels` and the guard still own the first
   * read and a panel that is really new. Most messages read `threadSyncDue` twice over the open thread tabs and build
   * nothing.
   */
  const threaded = (before: ShellModel, done: ShellStep): ShellStep => {
    if (ShellRead.threadSyncDue(before) !== '' || ShellRead.threadSyncDue(done.model) === '') return done
    const synced = syncThreads(done.model)
    return step(synced.model, [...done.commands, ...synced.commands])
  }

  return {
    init,
    update: (model: ShellModel, message: ShellMessage) => {
      const next = threaded(model, shownNow(offeredOnRestore(model, message, update(model, message))))
      const panels = next.model.panels
      if (panels.closed === model.panels.closed) return next
      const notice = closedTabs.save(panels.closed)
      return notice === undefined ? next : step({ ...next.model, panels: { ...panels, notice } }, next.commands)
    },
    layout,
  }
}

export type ShellUpdate = ReturnType<typeof makeShellUpdate>
