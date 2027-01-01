import { ClockStyle } from '@notrecode/runtime-contracts/text'
import { UiSchema } from '@effect/ui'
import { BadgeCounts } from './badge-cache.ts'
import { KnownKinds } from './kind-cache.ts'
import { KnownPhoneBar } from './phone-bar-cache.ts'
import { RegionPrefs } from './region-prefs.ts'
import { PendingDialog } from '@notrecode/ui-control/dialog'
import { ThreadModelRoute } from '@notrecode/web-plugin/agent-reads'
import { HintActions } from '@notrecode/web-plugin/hint-actions'
import { LayoutMessage, LayoutModel } from '@notrecode/docklayout/ui/model'
export { LayoutMessage, LayoutModel }
import { SearchPin } from '@notrecode/runtime-contracts/search-pin'
import { SearchPinMove } from '../views/search-pins.ts'
import { KeymapResolved } from '@notrecode/runtime-contracts/keymap'
import { PanelBadgeTone } from '@notrecode/runtime-contracts/ui'
import { HotUpdate } from '@notrecode/runtime-contracts/serve-restart'
import { Schema } from 'effect'
import { ThreadPanelRequest } from '../empty-actions.ts'
import { PaletteCommand } from '@notrecode/web-plugin/palette-command'
import { PaletteAction, PaletteState } from '../views/palette.ts'
import { RowObject } from '../views/row-object.ts'
import {
  ConfigMessage,
  EmptyModel,
  IslandHostMessage,
  PageLook,
  SettingsDialogMessage,
  SettingsDialogModel,
  ShortcutsMessage,
  ShortcutsModel,
} from './chrome-parts.ts'
import { ContextColumnState } from './context-column-state.ts'
import { OpenSideChat, SideChatColumn } from './side-chat-state.ts'
import { SettingsSectionsMessage, SettingsSectionsModel } from '@notrecode/web-plugin/settings-sections-part'
import { ThemeMessage, ThemeModel } from './theme-part.ts'
import { ThreadPanelMessage, ThreadPanelModel } from '@notrecode/threads/web/thread-panel-part'
import { ThreadAct } from './thread-tab-act.ts'
import { QuickAction } from './quick-actions.ts'
import { PhoneBar } from './phone-places.ts'

/**
 * The Effect UI shell root's Model (`plans/30-effect-ui.md` §6): the same composed Model as `main.ts`'s Foldkit
 * `Shell`, because the page's commands (`shell-actions.ts`), the ui-control snapshot and the WebMCP glue read thread,
 * run, review, picker and palette state from it. Every stateful child is a part whose Model sits under its field.
 */

/**
 * The question an island asked the page to ask, and the operation to run on yes (`IslandEvents.RunAsked`): the page
 * owns the dialog and the run, so a control that unmounts as its question opens — a chip inside a ⋯ menu — still lands
 * what it asked. The name is the operation's id: the page runs it only if a plugin declared it for a question
 * (`asked-operations.gen.ts`), and says so when none did.
 */
export const RunAsked = Schema.Struct({
  /** The page's own number for the question: an answer names it, so a second ask never settles the first's. */
  id: Schema.Int,
  title: Schema.String,
  body: Schema.NullOr(Schema.String),
  confirm: Schema.String,
  operation: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
})
export type RunAsked = typeof RunAsked.Type

/**
 * The action the page's toast offers (`ToastAction` in `@notrecode/web-plugin/toast`): a label, and the page command
 * pressing it runs. The page learns nothing about the plugin that raised the toast, and the action works with that
 * plugin's view gone.
 */
export const ToastAction = Schema.Struct({
  label: Schema.String,
  command: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
})
export type ToastAction = typeof ToastAction.Type

/**
 * The ask an island emits, as it arrives (`IslandEvents.RunAsked`): the fields it leaves out are its silence, and the
 * number the page gives it is not in it.
 */
export const RunAskedEvent = Schema.Struct({
  _tag: Schema.Literal('RunAsked'),
  title: Schema.String,
  body: Schema.optionalKey(Schema.String),
  confirm: Schema.String,
  operation: Schema.String,
  input: Schema.Record(Schema.String, Schema.Json),
})
export type RunAskedEvent = typeof RunAskedEvent.Type

/** An island's ask as the page keeps it, under the number it gave it: what the event left out is filled in. */
export const askedOf = (asked: RunAskedEvent, id: number): RunAsked => ({
  id,
  title: asked.title,
  body: asked.body ?? null,
  confirm: asked.confirm,
  operation: asked.operation,
  input: asked.input,
})

/** The first-run card's state the shell gates on: open while it holds the starter tasks back, and once dismissed. */
const FirstRunState = Schema.Struct({ open: Schema.Boolean, dismissed: Schema.Boolean })

/** `web.regions`: what a person set per region, by its slot name. */
export const RegionLayout = Schema.Record(Schema.String, RegionPrefs)
export type RegionLayout = typeof RegionLayout.Type

const WalkthroughStepState = Schema.Struct({
  target: Schema.String,
  title: Schema.String,
  text: Schema.String,
  phoneText: Schema.optionalKey(Schema.String),
})
const WalkthroughState = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  /** The panel kind the walkthrough points at. */
  panel: Schema.String,
  /** The panel instance it stays with from its first draw until closed or that panel is gone. */
  panelId: Schema.String,
  steps: Schema.Array(WalkthroughStepState),
  step: Schema.Int,
  /** Counts the starts of this walkthrough: starting it again while it is open mounts a new card at step 1. */
  run: Schema.Int,
})

const ThreadTitle = Schema.Struct({ threadId: Schema.String, title: Schema.String })

/**
 * One entry of the history list beside Back and Forward: the address bar of a place this page showed, and what to call
 * it (the thread's title, the panel's). The arrows walk the browser's own entries; this is what the list reads, written
 * as each entry is (`shell-subscriptions.ts`).
 */
const HistoryVisit = Schema.Struct({ search: Schema.String, label: Schema.String })

/** `settings-groups.ts`' `SettingsIndex` as a Schema: each plugin's settings, and the keys that differ from the defaults. */
const SettingsIndexSchema = Schema.Struct({
  plugins: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      title: Schema.String,
      description: Schema.String,
      settings: Schema.Array(Schema.Struct({ key: Schema.String, description: Schema.String })),
    }),
  ),
  modified: Schema.Array(Schema.String),
})

/** The replace sheet `page.quickactions.add` opens when four quick actions are bound: the command to bind and the slot pre-selected (least recently used). */
const QuickActionReplace = Schema.Struct({ command: QuickAction, selected: Schema.Number })
type QuickActionReplace = typeof QuickActionReplace.Type

/**
 * Where a view's draft command was sent from, and what the person had open then. The page settles by itself after the
 * press (it moves the focus to the panel the press came from, and restores Settings), so only a change the person makes
 * counts: the focus goes to a panel other than `sender`, `panel` or `thread` changes, the palette opens, or Settings does.
 */
export const PageRunPlace = Schema.Struct({
  sender: Schema.String,
  panel: Schema.String,
  thread: Schema.String,
  palette: Schema.Boolean,
  settings: Schema.Boolean,
})
export type PageRunPlace = typeof PageRunPlace.Type

export const ShellModel = Schema.Struct({
  status: Schema.String,
  /** The reconnect attempt waiting out its delay (the bar counts down to `at`), or null while connected or dialing. */
  nextAttempt: Schema.NullOr(Schema.Struct({ attempt: Schema.Number, at: Schema.Number })),
  /** The server answers and refuses this page's credential: it keeps trying, and the card offers the reload. */
  connectionRefused: Schema.Boolean,
  /** The clock the reconnect countdown reads, moved once a second while an attempt waits. */
  connectionNow: Schema.Number,
  /** The drop has lasted long enough to say so: a blip under two seconds draws nothing, and its return no "Back online". */
  offlineShown: Schema.Boolean,
  /** The connection came back after a drop the page showed: the card says so for a moment, then fades. */
  reconnected: Schema.Boolean,
  /** A newer build is served whose shell this page cannot swap in place (`build-skew.ts`): the bar offers the reload. */
  updateReady: Schema.Boolean,
  /**
   * The operations a newer server refused this page's code (`BuildSkew.updates`): what waits on one of these reads says it
   * needs the reload. The card's Later puts the card off, never this.
   */
  refused: Schema.Array(Schema.String),
  /** `web.reloadOnUpdate`: the page reloads by itself onto a newer build instead of offering the reload (on by default). */
  reloadOnUpdate: Schema.Boolean,
  /** A newer build waits for a quiet moment to reload onto (`reload-moment.ts`): no dialog, no typing under way. */
  reloadWaiting: Schema.Boolean,
  /** The connection dropped and came back since this page booted: a build offered after that came from a restarted server. */
  restarted: Schema.Boolean,
  /** `notre serve --hot`: where the server's web rebuild stands (`serve.hot`); `null` while the server is not hot. */
  hot: Schema.NullOr(HotUpdate),
  /**
   * The view just removed from a rail's strip: a toast offers Undo for a few seconds (a mis-click one pixel off its icon).
   * `last`: the side it was the last view of, which folded away with it; `null` while that side keeps a view.
   */
  railUndo: Schema.NullOr(Schema.Struct({ panel: Schema.String, title: Schema.String, last: Schema.NullOr(Schema.Literals(['left', 'right'])) })),
  /**
   * The page's one toast (`toasts.show`), drawn by the shell so a plugin's notice is visible wherever the page is: what
   * happened, the action it declared (`null`: Dismiss alone), and `held` while the pointer or the focus rests on it.
   */
  toast: Schema.NullOr(
    Schema.Struct({
      id: Schema.Int,
      aboveSheet: Schema.optionalKey(Schema.Boolean),
      message: Schema.String,
      action: Schema.NullOr(ToastAction),
      held: Schema.Boolean,
    }),
  ),
  /** The next toast's number: an older timer never takes a newer toast away. */
  stallNotice: Schema.NullOr(Schema.Struct({ text: Schema.String, expanded: Schema.Boolean })),
  toastSeq: Schema.Int,
  /** The page's number for the question an island asked: each answer names the one it settles. */
  askSeq: Schema.Int,
  /**
   * Who the focused thread panel follows (M2, owner round 40), with the colour of their avatar the frame wears (`null`
   * until a profile names one). Any own input ends it. Transient: never in the URL.
   * `folded`: the tag is tucked into the status bar's chip; the page still follows. `thread`: the thread an agent was
   * followed from (M38), whose runs of it the server follows; absent for a person or one run. `shared`: the shared panel
   * they were last heard in, absent while in none.
   */
  follow: Schema.NullOr(
    Schema.Struct({
      participant: Schema.String,
      name: Schema.String,
      color: Schema.NullOr(Schema.String),
      folded: Schema.Boolean,
      thread: Schema.optionalKey(Schema.String),
      shared: Schema.optionalKey(Schema.Struct({ kind: Schema.String, id: Schema.String })),
    }),
  ),
  /** The question an island asked the page to ask (`IslandEvents.RunAsked`); `null` while none is open. */
  asked: Schema.NullOr(RunAsked),
  webmcpRequested: Schema.Boolean,
  /**
   * Pairing on load (`webmcp.autoPair`): `unchecked` until the page asked `webmcp.page`, `pairing` while the current
   * request is that automatic one, `checked` once declined, revoked or paired by a click (no re-pair this page load),
   * `off` while the person's Turn off auto-pair writes `webmcp.autoPair: false`.
   */
  webmcpAuto: Schema.Literals(['unchecked', 'pairing', 'checked', 'off']),
  /** The tab's pairing, with the moment the server ends it (epoch ms), which the strip counts down to. */
  webmcpPairing: Schema.NullOr(Schema.Struct({ id: Schema.String, origin: Schema.String, participant: Schema.String })),
  webmcpError: Schema.String,
  /** The person folded the WebMCP strip into its chip: the pairing continues, the row is out of the way. */
  webmcpHidden: Schema.Boolean,
  /** The hidden strip's menu, which is where Revoke lives. */
  webmcpMenuOpen: Schema.Boolean,
  /** The app menu drawer on a phone. */
  sidebarOpen: Schema.Boolean,
  /**
   * `web.quickActions` and the phone corner button's fan: the bound built-in actions or `page.<name>` commands, the one
   * this device picked last, whether the fan is open, and the bubble it hovers (`-1`: none).
   */
  quickActions: Schema.Struct({ bound: Schema.Array(QuickAction), last: QuickAction, open: Schema.Boolean, hovered: Schema.Number }),
  /** `web.searchPins`, followed live: the results pinned to the top of Search, in order. */
  searchPins: Schema.Array(SearchPin),
  /** `web.phoneBar`, followed live: the phone bottom bar's places, `None` while unset (today's bar). */
  phoneBar: Schema.Option(PhoneBar),
  /** `web.keymapPresets` / `web.keymapActive` / `web.keymapBindings`, followed live: the web surface's bindings, overrides first. */
  keymap: KeymapResolved,
  /** `web.floatingPhoneLook`, followed live and loaded: the page wears the floating phone look. */
  phoneLook: Schema.Boolean,
  /** `web.clockStyle`, followed live: how every clock time writes its hour (the formatter holds the same value). */
  clockStyle: ClockStyle,
  /** `web.search`, followed live: where Search opens on a phone (the palette sheet, or the full screen). */
  search: Schema.Literals(['palette', 'screen']),
  /** The replace sheet `page.quickactions.add` opened with four actions bound; `null` while closed. */
  quickActionReplace: Schema.NullOr(QuickActionReplace),
  settingsTab: Schema.String,
  /** `web.regions`: the region items a person hid or moved first, by region. */
  regionLayout: RegionLayout,
  /** The status bar's items popover is open (`page.status.menu`). */
  statusMenu: Schema.Boolean,
  partMenu: Schema.NullOr(Schema.Struct({ slot: Schema.String, item: Schema.String, x: Schema.Number, y: Schema.Number })),
  /** The thread's context column on this device: shown or folded, and its folded cards (`page.context.toggle`, `page.context.fold`). */
  contextColumn: ContextColumnState,
  /** `web.contextColumnStartsFolded`: a device that kept no open or fold (`open: null`) starts the column folded. */
  contextColumnStartsFolded: Schema.Boolean,
  /** `web.railPlace`: the left rail as its own column, or as rows across the top of the open sidebar. */
  railPlace: Schema.Literals(['column', 'sidebar']),
  /** The side chats open beside their threads on this device, and the column's width (`page.thread.side`). */
  sideChats: SideChatColumn,
  /** The person's names for panel kinds (`web.panelNames`), which the registry draws everywhere a kind is named. */
  panelNames: Schema.Record(Schema.String, Schema.String),
  /** Where Settings opens (`web.settingsOpensIn`): a tab (the default) or the dialog over the page. */
  settingsOpensIn: Schema.Literals(['tab', 'overlay']),
  /** The boot address names a Settings section: it opens once `web.settingsOpensIn` says where, not before. */
  settingsRestoring: Schema.Boolean,
  /** Every plugin's settings and which differ from the defaults, read while Settings shows: what its search reads. */
  settingsIndex: SettingsIndexSchema,
  palette: PaletteState,
  /** The id of the control the palette was opened from: Cancel and Escape give it the focus back while it is mounted. */
  paletteFocus: Schema.String,
  /** The kernel write a palette row asked for; a subscription runs it once and reports back. */
  paletteRequest: Schema.NullOr(PaletteAction),
  /**
   * The action whose row the palette's highlight is previewing (`ShellAction.preview`, the theme quick pick), `''` for
   * none: closing the palette that way puts the page back.
   */
  palettePreview: Schema.String,
  /** The command a palette row or a key named before the actions' chunk arrived; the update runs it once the chunk is here. */
  pageRun: Schema.NullOr(PaletteCommand),
  /** The palette was opened after `pageRun` was asked for, so that command runs behind it. */
  pageRunBehind: Schema.Boolean,
  /**
   * A view's draft command (`RunCommand` with `draft`) waits with the place it was sent from; `null` for every other
   * command. A person who went elsewhere before the chunk came drops that command as a whole (`ranPage`).
   */
  pageRunPlace: Schema.NullOr(PageRunPlace),
  /**
   * Presses whose panel opening is under way: each press's identity, the panel kind and the params of the panel the press
   * showed at once. Never saved or put in the URL; a press that comes again shows its panel instead of sending twice.
   */
  opening: Schema.Array(Schema.Struct({ press: Schema.String, kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json) })),
  installationRoute: Schema.NullOr(ThreadModelRoute),
  /** The `thread.composer.popover` item open above the focused composer card (`page.composer.popover`); `''`: none. */
  composerPopover: Schema.String,
  /** The composer card whose model seat has its picker open (`composerSeat.open`); `''`: none. */
  seatPopover: Schema.String,
  /** The thread the panels should show, asked for by the update; a subscription hands it to the layout once. */
  threadPanelRequest: Schema.NullOr(ThreadPanelRequest),
  /** The layout's revision right after New thread was pressed before the stored layout answered; `null`: not pressed. */
  earlyNewThread: Schema.NullOr(Schema.Number),
  /** The browser copy is on screen but the layout store has yet to answer. */
  awaitingLayout: Schema.Boolean,
  /** The thread each thread tab showed when the live panels were last matched to the layout, by panel id. */
  threadSync: Schema.Record(Schema.String, Schema.String),
  /** The highest `opened` among the thread views let go: a new view counts on from it, since a message stream outlives its view under that count. */
  viewsOpened: Schema.Number,
  /** The message each thread tab opened for one (`page.thread.open` with `message`) still has to show, by panel id: a background tab shows it once it is looked at. */
  landings: Schema.Record(Schema.String, Schema.String),
  /** The thread tab the shell's chrome (picker, palette, page title) acts on: the focused one, else the last focused. */
  currentPanel: Schema.String,
  /** The thread tab this device used last (stored): a reload with another kind of tab focused acts on it. */
  lastThreadPanel: Schema.String,
  /** A run the next panel showing that thread follows (a handoff's), by thread id. */
  runFollow: Schema.Record(Schema.String, Schema.String),
  /**
   * The address the page last followed (its boot URL, then each Back, Forward or pasted link): while the address bar
   * names another one, the browser stepped again and the page has not caught up, so its place is not written back.
   * `step` counts the steps followed: Back can land on the same address twice.
   */
  followed: Schema.Struct({ search: Schema.String, step: Schema.Number }),
  /**
   * The places this page walked, newest first: what the chevron beside Back and Forward lists, in visit order. Every row
   * is one address bar entry the arrows step through, so a pick goes back to where the page was, not to a guess.
   */
  history: Schema.Array(HistoryVisit),
  /** The history list hangs open from that chevron while this is true. */
  historyMenu: Schema.Boolean,
  installable: Schema.Boolean,
  /** The enabled plugins (`plugins.list`, read again with every generation): a plugin's launcher shows only while it is on. */
  enabledPlugins: Schema.Array(Schema.String),
  /** Rail panels this device was already offered: a closed one is not put back. */
  railOffered: Schema.Array(Schema.String),
  /** The kinds the installation names for the rail (`web.railKinds`), read with the plugins' UI; `null` offers every kind that asks. */
  railKinds: Schema.NullOr(Schema.Array(Schema.String)),
  /** The layout revision holding the tabs just offered: storage records the offer once its save lands, not before. */
  railOfferSave: Schema.NullOr(Schema.Int),
  /**
   * How many things wait in each panel kind that declares a badge (`PanelKind.badge`), by kind id, with its tone: its
   * pill. Starts from the counts this device last saw (`badge-cache.ts`), so the first paint draws them in place.
   */
  badges: BadgeCounts,
  /**
   * The panel kinds' titles and icons as this device last saw them registered (`kind-cache.ts`): a restored tab wears
   * them until the plugins' UI registered, never its raw kind id.
   */
  knownKinds: KnownKinds,
  /** The phone bar as this device last drew it (`phone-bar-cache.ts`): its plugin places until the plugins' UI loaded. */
  knownPhoneBar: KnownPhoneBar,
  /**
   * Whether the plugins' UI has loaded: until it has, `enabledPlugins` is empty because nothing is known, not because
   * nothing is on. The launchers a menu draws from it arrive a moment after the page connects, so anything reading the
   * shell's controls (a person's eye, a script) can tell a settled menu from one still filling.
   */
  pluginsLoaded: Schema.Boolean,
  settingsExpanded: Schema.Boolean,
  /**
   * Settings opened once in this page: its dialog frame mounts on the first open and stays after it closes, so the
   * frame's focus trap hands the focus back to the control that opened it. Before that the frame is not in the page at
   * all: it is a lazy child, and its chunk loads with the first open (`test/bundle-budget.test.ts`).
   */
  settingsShown: Schema.Boolean,
  /**
   * The walkthrough the person started (menu entry or palette), or `null`. Page state only: never stored, so loading,
   * reloading or opening another board never starts one or brings one back. `step` is the index in `steps`.
   */
  walkthrough: Schema.NullOr(WalkthroughState),
  /** The question the page dialog asks now (`page-dialog.ts`), or `null`: what the snapshot lists as overlay `dialog`. */
  dialog: Schema.NullOr(PendingDialog),
  /**
   * The last question the page dialog drew: kept after it settles so the frame closes with its words in it and hands
   * the focus back to what opened it. `null` until the page asks its first question (the frame is a lazy chunk).
   */
  dialogDrawn: Schema.NullOr(PendingDialog),
  /**
   * Settings' first open is on its way: the frame mounts closed and the open follows once its chunk is in the page. The
   * place it names is already Settings, so a URL write meanwhile keeps the section instead of dropping it.
   */
  settingsOpening: Schema.Boolean,
  /** The threads whose tabs should close (they were archived): a subscription hands them to the update once. */
  closedThreads: Schema.Array(Schema.String),
  /** The titles the shell names threads by (`threads.list`, kept current with `threads.watch`). */
  threadTitles: Schema.Array(ThreadTitle),
  /** The thread ids in the order the thread list draws them (`@notrecode/web-plugin/thread-order`): what Alt+↑/↓ walk. */
  threadOrder: Schema.Array(Schema.String),
  /** The thread pins the list knows, by thread id: an open thread tab keeps the same pin (one pin concept). */
  threadPins: Schema.Record(Schema.String, Schema.Boolean),
  /** Every thread tab's live panel, keyed by the layout's panel id. */
  threads: Schema.Record(Schema.String, ThreadPanelModel),
  threadList: EmptyModel,
  config: EmptyModel,
  settings: SettingsDialogModel,
  firstRun: FirstRunState,
  shortcuts: ShortcutsModel,
  theme: ThemeModel,
  look: PageLook,
  accounts: EmptyModel,
  harnesses: EmptyModel,
  panels: LayoutModel,
  /** The tab menu's open submenu (`status`, `copy`, `layout`), `''` for none: the menu itself is the layout's `tab:<panel>`. */
  tabSubmenu: Schema.String,
  /** A thread tab whose title is edited in place (its menu's Edit title), and the text typed so far. */
  tabTitle: Schema.NullOr(Schema.Struct({ panel: Schema.String, value: Schema.String })),
  islandHost: EmptyModel,
  settingsSections: SettingsSectionsModel,
})
export type ShellModel = typeof ShellModel.Type

/** The same tags and fields as `main.ts`'s `Shell.Message`: `shell-actions.ts` builds them by name. */
export const ShellMessage = UiSchema.TaggedEnum({
  /** The page dialog opened or settled: `dialog` is what it shows now. */
  DialogChanged: { dialog: Schema.NullOr(PendingDialog) },
  /** A walkthrough was started (`page.walkthrough.start`): carried as data, so the shell draws it with no plugin call. */
  WalkthroughStarted: {
    id: Schema.String,
    title: Schema.String,
    panel: Schema.String,
    panelId: Schema.optionalKey(Schema.String),
    steps: Schema.Array(WalkthroughStepState),
  },
  /** The walkthrough moved to another step (Next, Back, an arrow), or skipped one whose control is not visible. */
  WalkthroughStepped: { step: Schema.Int },
  /** Esc, ✕, Done, or anything else closed the walkthrough: final until the person starts it again. */
  WalkthroughClosed: {},
  /** No step's control is on screen: nothing opened, and the page's toast says so in plain words. */
  WalkthroughEmpty: {},
  /** An answer to the open dialog; `by` is who answered, set by the command or the click, never by the request. */
  AnsweredDialog: { id: Schema.String, choice: Schema.String, by: Schema.Literals(['human', 'agent']) },
  /** The host took the answer, or said why not (the dialog closed meanwhile). */
  DialogAnswered: { error: Schema.String },
  /**
   * The person answered a question an island asked (`RunAsked`): `asked` carries the question itself, since a second ask
   * may have replaced it while this one waited, and `confirmed` runs what it named.
   */
  AnsweredAsk: { asked: RunAsked, confirmed: Schema.Boolean },
  /** The page could not ask (another question was open): `message` says why, and the question is dropped. */
  AskRefused: { message: Schema.String },
  /** A toast was raised (`toasts.show`): the page's one, drawn by the shell. */
  FoundStall: { text: Schema.String },
  ToggledStall: {},
  DismissedStall: {},
  Toasted: { aboveSheet: Schema.optionalKey(Schema.Boolean), message: Schema.String, action: Schema.NullOr(ToastAction) },
  /** A toast's time ran out: `id` names the toast the timer was started for. */
  ToastExpired: { id: Schema.Int },
  DismissedToast: {},
  /** The pointer or the focus rests on the page's toast: it stays until they leave (WCAG 2.2.1, timing adjustable). */
  HeldToast: {},
  /** They left: the toast gets its whole time again. */
  ReleasedToast: {},
  /** The toast's own action pressed (or Ctrl/Cmd+Z): the page runs the command it declared. */
  RanToastAction: {},
  /**
   * A host drew an island that asked the page to ask (`IslandEvents.RunAsked`, handed over by `slot-items.ts`): the
   * question is the page's now, whoever drew the control.
   */
  AskedFromIsland: { asked: RunAskedEvent },
  ReceivedStatus: { status: Schema.String },
  ReceivedNextAttempt: { next: Schema.NullOr(Schema.Struct({ attempt: Schema.Number, at: Schema.Number, refused: Schema.Boolean })) },
  ConnectionTicked: { now: Schema.Number },
  /** The reconnect bar's Retry now (`page.connection.retry`): dial at once instead of waiting out the delay. */
  RetriedConnection: {},
  /** A newer build needs a reload (`build-skew.ts`): the connection bar offers it, and its button reloads. */
  ReceivedUpdate: { refused: Schema.Array(Schema.String) },
  /** `web.reloadOnUpdate`, followed live. */
  ReceivedReloadOnUpdate: { on: Schema.Boolean },
  /** `web.contextColumnStartsFolded`, followed live. */
  ReceivedContextColumnStartsFolded: { folded: Schema.Boolean },
  /** `web.railPlace`, followed live. */
  ReceivedRailPlace: { place: Schema.Literals(['column', 'sidebar']) },
  /** `serve.hot`, followed live. */
  ReceivedHot: { hot: Schema.NullOr(HotUpdate) },
  /** The waiting reload would lose something the person has, or never found a quiet moment: the card offers it instead. */
  ReloadNeedsPerson: {},
  /** The waiting reload found a moment that loses nothing. */
  QuietMomentCame: {},
  /** The "Back online" moment ended: the card goes away. */
  SettledReconnect: {},
  /** The drop outlasted its grace: the card shows it. */
  OfflineLasted: {},
  /** The update card's Later (`page.connection.later`): the reload waits for the person. */
  DismissedUpdate: {},
  /** The rail toast's Undo: the hidden view comes back (`page.rail.hide { hidden: false }`). */
  UndidRailHide: {},
  /** The rail toast's moment for `panel` ended. */
  SettledRailUndo: { panel: Schema.String },
  /**
   * `page.presence.follow`: the focused thread panel starts tracking where `participant` is; `color` is their avatar's,
   * `thread` the one an agent was followed from (M38).
   */
  Followed: { participant: Schema.String, name: Schema.String, color: Schema.optionalKey(Schema.String), thread: Schema.optionalKey(Schema.String) },
  /** `page.presence.unfollow`, the frame's Stop, Escape, or a second press on the followed avatar. */
  Unfollowed: {},
  /** The frame's minimize control: the tag folds into the status bar's chip, and the follow goes on. */
  FoldedFollow: {},
  /** The follow frame's Show: a phone brings forward the tab the followed one's shared panel is drawn in (^pgphn4vw). */
  ShowedFollowed: {},
  /** The status bar's chip: the follow's tag comes back where this browser left it. */
  RestoredFollow: {},
  /** The followed participant moved (`presence.whereabouts`): its thread, if the follower can read one, and its anchor. */
  FollowMoved: {
    thread: Schema.NullOr(Schema.String),
    panel: Schema.NullOr(Schema.String),
    anchor: Schema.NullOr(Schema.String),
    /** The shared panel they are in: a view of it that is open here shows what they look at; none opens for it (D2). */
    shared: Schema.NullOr(Schema.Struct({ kind: Schema.String, id: Schema.String })),
  },
  /** The followed agent called a tool (owner round 40 council): its row opens in the focused tab and scrolls into view. */
  FollowToolShown: { callId: Schema.String },
  /** The followed person replays the thread: their playhead, for the focused tab's replay. */
  FollowReplayed: { participant: Schema.String, name: Schema.String, at: Schema.String },
  /** An own key, wheel or press while following: it stops, and the bar offers Resume (Figma's observation mode). */
  InterruptedFollow: {},
  WebMcpPairRequested: {},
  /** `webmcp.page` answered for this tab: pair it now (`webmcp.autoPair`), folded into its chip (`webmcp.strip`) or not. */
  WebMcpAutoChecked: { pair: Schema.Boolean, folded: Schema.Boolean },
  WebMcpPaired: { id: Schema.String, origin: Schema.String, participant: Schema.String },
  /** The person turned auto-pair off from the status bar icon's menu: the pairing ends and the setting is written. */
  WebMcpAutoPairOff: {},
  /** `webmcp.autoPair: false` was written, or `error` says why it was not. */
  WebMcpAutoPairSaved: { error: Schema.String },
  /** The strip's own controls: they move shell state so a page command, a click and a driver reach the same update. */
  WebMcpHid: {},
  WebMcpShown: {},
  WebMcpMenuToggled: {},
  WebMcpPairEnded: { error: Schema.String },
  /** A warning's step button was pressed (`data-hint-action`): the page runs `page.hint.run` with it. */
  HintPressed: { action: HintActions.HintAction },
  /** `page.hint.run` takes a step through its operation; the page says what changed, or why it did not. */
  RanHint: { action: HintActions.HintAction },
  ToggledSidebar: {},
  ClosedSidebar: {},
  /** `web.quickActions`, followed live: the actions the phone corner button holds. */
  ReceivedQuickActions: { bound: Schema.Array(QuickAction) },
  /** `web.searchPins`, followed live, or put back after a refused write. */
  ReceivedSearchPins: { pins: Schema.Array(SearchPin) },
  /** A search result's Pin or Unpin (`page.palette.pin`): shown at once, then saved. */
  PinnedSearchResult: { pin: SearchPin, pinned: Schema.Boolean },
  MovedSearchPin: { move: SearchPinMove },
  /** `web.phoneBar` and `web.search`, followed live: the phone bar's places (`None` while unset) and where Search opens on a phone. */
  ReceivedPhoneBar: { phoneBar: Schema.Option(PhoneBar), search: Schema.Literals(['palette', 'screen']) },
  /** `web.keymapPresets` / `web.keymapActive` / `web.keymapBindings`, followed live: the web surface's bindings. */
  ReceivedKeymap: { keymap: KeymapResolved },
  /** `web.floatingPhoneLook`, followed live: sent once the look's own code is there, or gone. */
  ReceivedPhoneLook: { on: Schema.Boolean },
  /** `web.clockStyle`, followed live: sent after the formatter took the style, so the page draws its clock times again. */
  ReceivedClockStyle: { style: ClockStyle },
  /** The phone corner button's fan opened from a press-and-hold or from the keyboard. */
  OpenedQuickActions: { from: Schema.Literals(['press', 'key']) },
  /** The fan's hovered bubble, `-1` for none. */
  HoveredQuickAction: { index: Schema.Number },
  /** The keyboard moved the fan's focus to `index` (the bubbles, then the Edit item). */
  MovedQuickFocus: { index: Schema.Number },
  ClosedQuickActions: {},
  /** Only a tap on the corner button may substitute another action for an unavailable remembered one. */
  RanQuickAction: { action: QuickAction, repeat: Schema.optionalKey(Schema.Boolean) },
  /** `page.quickactions.add`: a short notice for the person (`Already a quick action`), shown as the page's toast. */
  NoticedQuickAction: { message: Schema.String },
  /** `page.quickactions.add`: fewer than four were bound, so `command` joined them (`bound` is the new `web.quickActions`). */
  AddedQuickAction: { bound: Schema.Array(QuickAction) },
  /** `page.quickactions.add`: four are bound already; the replace sheet asks which one gives way to `command`. */
  AskedQuickActionReplace: { command: QuickAction },
  /** The replace sheet picked the slot (`index` in the bound list) to replace with the asked command. */
  ChoseQuickActionReplace: { index: Schema.Number },
  /** The replace sheet closed without a change. */
  ClosedQuickActionReplace: {},
  OpenedSettings: {},
  ReceivedSettingsPlacement: { opensIn: Schema.Literals(['tab', 'overlay']) },
  ReceivedRegionLayout: { layout: RegionLayout },
  /** `page.status.move`: a status bar item goes before another one (`''`: last), as a drag between them does. */
  MovedStatusItem: { item: Schema.String, before: Schema.String },
  /** `page.status.reset`: every status bar item goes back to its default place and visibility. */
  ResetStatusItems: {},
  /** `page.status.hide`: a status bar item leaves the bar, or comes back (one offered hidden is added). */
  OpenedPartMenu: { slot: Schema.String, item: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedPartMenu: {},
  ChangedPartView: { slot: Schema.String, item: Schema.String, mode: Schema.String },
  MovedPart: { slot: Schema.String, item: Schema.String, destination: Schema.String },
  HidPart: { slot: Schema.String, item: Schema.String, hidden: Schema.Boolean, label: Schema.optionalKey(Schema.String) },
  HidStatusItem: { item: Schema.String, hidden: Schema.Boolean },
  /** `page.status.menu`: the status bar's items popover opens or closes. */
  ToggledStatusMenu: { open: Schema.Boolean },
  /** `page.context.toggle`: the context column is shown or folded on this device. */
  ToggledContextColumn: { open: Schema.Boolean },
  /** `page.context.fold`: one card of the context column folds to its one line, or opens. */
  FoldedContextCard: { card: Schema.String, folded: Schema.Boolean, attention: Schema.NullOr(Schema.String) },
  /** `page.context.arrange`: the person's order of the context cards and the ones taken off (`web.regions`). */
  ArrangedContextCards: { order: Schema.Array(Schema.String), hidden: Schema.Array(Schema.String) },
  /** `page.context.width`: the context column's edge was dragged (`null`: back to its default width). */
  ResizedContextColumn: { width: Schema.NullOr(Schema.Number) },
  /** `page.thread.side.open`: a thread's side chat is asked for: `side` by its id, `''` the latest, `fresh` a new one. */
  AskedSideChat: { main: Schema.String, side: Schema.String, fresh: Schema.Boolean, draft: Schema.String, send: Schema.Boolean },
  /**
   * The side chat is shown beside its thread, in place of the one shown there. `draft` fills its composer (`''` keeps
   * what the person left there), and `send` sends it at once.
   */
  OpenedSideChat: { chat: OpenSideChat, draft: Schema.String, send: Schema.Boolean },
  /** The side chat beside a thread is closed: kept, with its draft, and found again by the same key. */
  ClosedSideChat: { main: Schema.String, side: Schema.String },
  /** `page.thread.side.discard`: a side chat is archived, with an Undo. */
  DiscardedSideChat: { main: Schema.String, side: Schema.String },
  /** The column's edge was dragged (`null`: back to its default width). */
  /** The server named a side chat by its first message. */
  NamedSideChat: { threadId: Schema.String, title: Schema.String },
  ResizedSideChat: { width: Schema.NullOr(Schema.Number) },
  /** The focus went into a thread view that shares its tab: the thread's, or the side chat's beside it. */
  FocusedThreadView: { key: Schema.String },
  /** The key between a thread and its side chat: the cursor goes to the other composer. */
  MovedToThreadView: { key: Schema.String },
  /** An entry of that menu: the page command it stands for, run as a palette row runs one. */
  RanStatusMenu: { command: PaletteCommand },
  ReceivedPanelNames: { names: Schema.Record(Schema.String, Schema.String) },
  /** `page.panel.rename`: the person's name for a panel kind; `''` gives back the plugin's. */
  RenamedPanel: { kind: Schema.String, title: Schema.String },
  ReceivedSettingsIndex: { index: SettingsIndexSchema },
  /** Settings leaves its dialog and becomes a panel (a tab that splits, moves and docks). */
  OpenedSettingsTab: {},
  ToggledSettingsSize: {},
  /** Close the tab showing the thread a subscription names (the archived one). */
  ClosedThreadTabs: { threads: Schema.Array(Schema.String) },
  /** The composer card whose model seat (a plugin's `thread.composer.end` item) has its picker open; `''`: none. */
  ChangedSeatPopover: { anchor: Schema.String },
  /** `page.composer.popover`: the composer popover item to hang above the focused card; `''` closes it. */
  OpenedComposerPopover: { item: Schema.String },
  /**
   * The route setting was written anywhere (`config.changes`, a pick, `page.models.effort`, Use for new threads, the CLI):
   * what new threads start on is read again, so no command tells the page a picker by name.
   */
  InstallationRouteChanged: {},
  ReceivedInstallationRoute: { route: Schema.NullOr(ThreadModelRoute) },
  /**
   * `page.picker.agent`: the agent profile the focused thread runs from its next turn; its model route stays as picked.
   * The thread panel keeps it, reading the profile against the thread's own default agent.
   */
  PickerAgent: { agent: Schema.String },
  /** `from` is the control that opened it (`''` when a command did): where Cancel puts the focus back. */
  OpenedPalette: { from: Schema.String },
  /** `page.palette.forobject`: the palette on one row's actions alone. */
  OpenedObjectPalette: { object: RowObject },
  /** Back (-1) or Forward (1) through the page's own history: the threads and views it showed (DSH's ← →). */
  SteppedHistory: { delta: Schema.Number },
  /**
   * The page landed on a place and the address bar took it as an entry (`shell-subscriptions.ts`): it joins the history
   * list. An unnamed place (the new-thread page before anything is open) is no location and is not listed.
   */
  VisitedPlace: { thread: Schema.String, panel: Schema.String, view: Schema.String, settings: Schema.String, search: Schema.String },
  /** The chevron beside Back and Forward opens the history list, or closes it. */
  ToggledHistoryMenu: { open: Schema.Boolean },
  /** A row of that list: the page goes back to the place it names, as a link to it would. */
  PickedVisit: { search: Schema.String },
  ClosedPalette: {},
  /** ⌘K or Escape (`keys`): `from` is the focused control, so a palette ⌘K opened returns the focus to it on close. */
  /** `row`: the list row the focus was on, when a plugin's `RowKind` names it (⌘K and Mod+. open on its actions). */
  PressedShortcut: { keys: Schema.String, from: Schema.String, row: Schema.optionalKey(RowObject) },
  DismissedOverlays: {},
  PaletteTyped: { value: Schema.String },
  PaletteRan: { action: PaletteAction },
  /** Text for the composer of the thread tab the chrome acts on once what was asked before is shown (New thread's draft). */
  WroteDraft: { text: Schema.String },
  /**
   * The text a view asked the thread `threadId` to open with (`thread.open` with `draft`): it goes into that thread's
   * composer once the thread is shown, and only when the box is empty. Nothing is sent.
   */
  OpenedDraftedThread: { threadId: Schema.String, text: Schema.String },
  /** A palette row: the controller command it names (`ui-control/commands.ts`). */
  PaletteCommandRan: { command: PaletteCommand },
  /**
   * The palette's highlight moved onto a row that shows what it would run, or off it (`ends`): the action's `preview`
   * paints it without saving (the theme quick pick, as VS Code's is).
   */
  PalettePreviewed: { command: PaletteCommand, ends: Schema.Boolean },
  /** A control bound to a page command (the rail foot's buttons, a plugin's command item): it runs as a row's does. */
  PressedCommand: { command: PaletteCommand },
  PaletteAnswered: { state: Schema.String },
  PaletteFailed: { message: Schema.String },
  /** A press's operation refused: its opening ends and the palette reopens with the reason, its panel staying open. */
  RefusedPanel: { press: Schema.String, message: Schema.String },
  /** The operation a page command opens a panel from answered: the panel of `kind` on `params` is shown and the press ends. */
  AnsweredPanel: { press: Schema.String, kind: Schema.String, params: Schema.Record(Schema.String, Schema.Json) },
  LoadedShellActions: {},
  FinishedPageRun: { error: Schema.String },
  MovedFocus: {},
  /** The browser landed on another URL (Back, Forward, a pasted link, a reload): its search. */
  ChangedUrl: { search: Schema.String },
  /** A link the page was asked to open: an internal one is a URL the page follows. */
  RequestedUrl: { external: Schema.Boolean, search: Schema.String },
  RequestedThreadPanel: { request: ThreadPanelRequest },
  SyncedThreadPanels: {},
  ReceivedThreadTitles: { threads: Schema.Array(ThreadTitle) },
  ReceivedThreadOrder: { threads: Schema.Array(Schema.String) },
  /** The thread list's loaded rows' pins: the open thread tabs follow them. */
  ReceivedThreadPins: { pins: Schema.Record(Schema.String, Schema.Boolean) },
  /** `page.threads.search.focus` opened the thread list: the caret goes to its search once the list is drawn. */
  FocusedThreadSearch: {},
  /** `page.thread.find` found a page's own search field (Settings, a plugin page): the caret goes there instead. */
  FocusedPageSearch: { selector: Schema.String },
  /** `page.ui.locate`: a plugin's UI item (`item` of `slot`) is outlined where it lives (`locate-ui.ts`). */
  LocatedUi: { slot: Schema.String, item: Schema.optionalKey(Schema.String) },
  LoadedPluginUi: { entries: Schema.Int, enabled: Schema.Array(Schema.String), railKinds: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))) },
  /** A panel kind's badge query answered: how many things wait in that view now. */
  ReceivedBadge: { kind: Schema.String, count: Schema.Int, tone: PanelBadgeTone },
  ChangedInstall: { event: Schema.Literals(['available', 'installed']) },
  PressedInstall: {},
  AnsweredInstall: { outcome: Schema.String },
  GotThreadsMessage: { key: Schema.String, message: ThreadPanelMessage },
  /** A thread left the list (archived, here or anywhere): its tabs close, since they would only offer dead actions. */
  ThreadLeftList: { threadId: Schema.String },
  GotConfigMessage: { message: ConfigMessage },
  GotSettingsMessage: { message: SettingsDialogMessage },
  GotShortcutsMessage: { message: ShortcutsMessage },
  GotThemeMessage: { message: ThemeMessage },
  GotPanelsMessage: { message: LayoutMessage },
  /** `page.thread.open` in a new tab, a split or a place, with the message to show there. */
  OpenedTabAt: { threadId: Schema.String, message: Schema.String, open: LayoutMessage },
  /** The focused thread tab is on screen with a message it was opened for. */
  LandedTab: {},
  /** A row of the phone's More sheet (`part: 'phone-more'`): the layout's message, then the sheet makes way for what it showed. */
  PickedSheetRow: { message: LayoutMessage },
  /** A row of Settings that shows a panel: the layout's message, then the dialog makes way for that panel. */
  PickedSettingsRow: { message: LayoutMessage },
  /** An entry of a tab's menu (`shell/tab-menu-view.ts`): the page command it stands for, run as a palette row runs one. */
  RanTabMenu: { panel: Schema.String, command: PaletteCommand },
  ToggledTabSubmenu: { submenu: Schema.String },
  /** The tab menu closed without a pick (Escape, a press outside): the caret goes back to its tab. */
  ClosedTabMenu: { panel: Schema.String },
  /** Edit title: the tab's title becomes a field; Enter (or leaving it) renames the thread, Escape leaves it as it was. */
  BeganTabTitle: { panel: Schema.String },
  TypedTabTitle: { value: Schema.String },
  CommittedTabTitle: {},
  CancelledTabTitle: {},
  /** A thread tab's Edit title, Change status › or Copy ›, from `page.thread.rename`, `.mark` or `.copy`. */
  ActedOnThread: { threadId: Schema.String, act: ThreadAct },
  GotIslandHostMessage: { message: IslandHostMessage },
  GotSettingsSectionsMessage: { message: SettingsSectionsMessage },
})
export type ShellMessage = typeof ShellMessage.Type
export type ShellMessages = typeof ShellMessage
