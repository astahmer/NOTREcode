import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { MenuTrigger, Popover, Tooltip } from '@effect/ui-kit'
import { pagePart } from '@notrecode/web-plugin/page-part'
import { Menu } from '@notrecode/web-plugin/menu'
import { classes } from '@notrecode/web-plugin/design'
import { dragPreviewTile, type DropEdge } from '@notrecode/web-plugin/drag-preview'
import { DragRows, RowDrag, RowDrags, rowGrip } from '@notrecode/web-plugin/row-drag'
import { gripGlyph } from '@notrecode/web-plugin/grip'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { headerChip } from '@notrecode/web-plugin/header-chip'
import { PanelParts } from '@notrecode/web-plugin/panel'
import { toasts } from '@notrecode/web-plugin/toast'
import { BrandMarks } from '@notrecode/web-plugin/provider-icon'
import { FocusedThread, focusedThread } from '@notrecode/web-plugin/focused-thread'
import { changeEvents } from '@notrecode/web-plugin/change-signals'
import { followRead } from '@notrecode/web-plugin/followed-reads'
import { readSettings } from '@notrecode/web-plugin/setting-reads'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { PageVisibility, pageShown } from '@notrecode/web-plugin/visibility'
import { Clock, Effect, Layer, Option, Queue, Schema, Stream } from 'effect'
import {
  AccountChange,
  Account,
  AccountKind,
  accountsDisable,
  accountsEnable,
  accountsList,
  accountsRefresh,
  accountsThread,
  accountsUseForThread,
  accountsWatch,
  accountsWorking,
  ExtraUsage,
  QuotaWindow,
} from '../contracts.ts'
import { AccountNames } from '../account-names.ts'
import { QuotaLanes } from '../quota-lanes.ts'
import { QuotaSummary } from '../quota-summary.ts'
import { panelGlyphs } from './panel-styles.ts'
import { AccountParts } from './parts.ts'
import { QuotaWindowView } from './quota-window.ts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { AccountRule, RuleWords } from './rule-words.ts'
import { AccountActions } from './account-actions.ts'
import { AccountMenu, type AccountMenuEntry } from './account-menu.ts'
import { accountWatch } from './account-changes.ts'
import { AccountOrder } from './account-order.ts'

/**
 * DSH's account chips in the status bar (`statusbar.items`), ported from `@dshfiles/ai-accounts`' `QuotaStatusLine`: one
 * segment per account in the person's order — the provider's mark, the short name, a thin meter of what is left of the
 * window that limits it, the percent and that window's reset. An account that is off goes after the live ones, so it is the first to fold into +N, dimmed, and
 * reads "off". Hovering a segment shows its card of every window with its reset day and time, and whether the focused
 * thread uses it; a press opens the account cards (every account) with each window's bar, the limit-reached state,
 * when it was read, extra usage and the Enable switch; a right click opens the chip menu. It draws the last recorded
 * quota (`accounts.list`, nothing spent) at once, and re-reads the stale ones (`accounts.refresh`, no tokens) at mount,
 * every minute and when the cards open; a focus switch to another thread reads the list again: it follows the page's focused thread (`FocusedThread`; a slot input's `threadId` wins), so a thread
 * switch keeps the chip mounted instead of drawing it again from nothing.
 */

const Chip = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  kind: AccountKind,
  /** API-key accounts: the provider the key pays for, which names the mark. */
  provider: Schema.NullOr(Schema.String),
  announcement: Account.fields.announcement,
  maximums: Account.fields.maximums,
  maximumReason: Schema.optionalKey(Schema.String),
  windows: Schema.Array(QuotaWindow),
  extra: Schema.NullOr(ExtraUsage),
  /** How many threads it works for right now (`accounts.working`). */
  working: Schema.Number,
  enabled: Schema.Boolean,
  /** Routing skips it until a reset: a plan window is spent. */
  exhausted: Schema.Boolean,
  /** The last status check found it signed out. */
  signedOut: Schema.Boolean,
  /** Why the quota reads nothing, with the next step, when it does. */
  reason: Schema.NullOr(Schema.String),
  /** When the quota was last read; `null` before the first reading. */
  checkedAt: Schema.NullOr(Schema.Number),
  /** The focused thread's turns were last routed to it (`accounts.thread`). */
  inUse: Schema.Boolean,
  /** A person chose it for the focused thread (`accounts.useForThread`). */
  chosen: Schema.Boolean,
  /**
   * The account this thread's turns move to after this session, by its name: the one a person chose for it while the last
   * turn still answered on another account, which stood in for the choice. `null` when nothing is chosen or the thread
   * already runs as it: until then this account keeps answering, and the choice takes effect at the session's pause.
   */
  movesTo: Schema.NullOr(Schema.String),
  /** The CLI command a profile selects its login by itself with (`accounts.list`), or null for an API key. */
  launchCommand: Schema.NullOr(Schema.String),
  /** The CLI's own config home, or null for an API key. */
  profileDir: Schema.NullOr(Schema.String),
  /** The machine the profile lives on (`local` or a fleet worker). */
  host: Schema.String,
  /** The subscription plan its CLI names (`team`, `max`, `pro`), for the card's badge; `null` when none does. */
  plan: Schema.NullOr(Schema.String),
  /** The budget rules that hold its windows, each one sentence (`Keeps 10% of Weekly until Mon 09:00`). */
  rules: Schema.Array(Schema.Struct({ words: Schema.String, exhausted: Schema.Boolean })),
})

/**
 * The status bar's chip preferences (`web.statusChips`), read and written by id: this plugin cannot depend on the
 * config plugin's contracts (config reaches the runtime, which loads this plugin).
 */
/** The cards' size a person dragged (DSH's resizable usage popover); unset, the cards keep their default. */
const CardsSize = Schema.Struct({ width: Schema.Number, height: Schema.Number })
type CardsSize = typeof CardsSize.Type
const Prefs = Schema.Struct({
  order: Schema.Array(Schema.String),
  pinned: Schema.Array(Schema.String),
  hidden: Schema.Array(Schema.String),
  shortNames: Schema.Boolean,
  sort: Schema.optionalKey(Schema.Literals(['most-left', 'mine'])),
  size: Schema.optionalKey(CardsSize),
})
type Prefs = typeof Prefs.Type
const prefsKey = 'web.statusChips'
const defaultPrefs: Prefs = { order: [], pinned: [], hidden: [], shortNames: true }
type Chip = typeof Chip.Type

/**
 * `ai-accounts.statusBar`: `known` draws a chip per account whose quota the bar can name, `all` draws every account.
 * Read by key like the chip preferences, since this plugin cannot depend on the config plugin's contracts (config reaches
 * the runtime, which loads this plugin).
 */
const BarMode = Schema.Literals(['known', 'all'])
type BarMode = typeof BarMode.Type
const barKey = 'ai-accounts.statusBar'
const defaultBar: BarMode = 'known'
/** `ai-accounts.statusBarOff`: whether the bar draws a chip for an account the person disabled. Its card stays. */
const OffMode = Schema.Literals(['hide', 'show'])
type OffMode = typeof OffMode.Type
const offKey = 'ai-accounts.statusBarOff'
const defaultOff: OffMode = 'hide'
/** `ai-accounts.usageHidden`: the accounts left out of the usage popover's cards, by id. */
const usageHiddenKey = 'ai-accounts.usageHidden'
const UsageHiddenUndo = Schema.Struct({ name: Schema.String, enabled: Schema.Boolean, accounts: Schema.Array(Schema.String) })
const UsageHiddenIds = Schema.Array(Schema.String)

/** The bar's four settings, declared as this module loads: the page reads them with every other view's keys. */
const barSettings = readSettings([prefsKey, barKey, offKey, usageHiddenKey])

const Message = UiSchema.TaggedEnum({
  /**
   * `edits`: the count of the page's own preference changes and finished writes when the read started (`Model.prefsEdits`). `dueAt`: the
   * earliest `readDueAt` of the accounts, null when none would be read.
   */
  Loaded: {
    chips: Schema.Array(Chip),
    now: Schema.Number,
    dueAt: Schema.NullOr(Schema.Number),
    thread: Schema.String,
    prefs: Prefs,
    edits: Schema.Number,
    bar: Schema.optionalKey(BarMode),
    off: Schema.optionalKey(OffMode),
    usageHidden: Schema.optionalKey(Schema.Array(Schema.String)),
  },
  Failed: {},
  Refreshed: {},
  Followed: { thread: Schema.String },
  /** One write of the chip preferences ended, kept or refused: the chips read back what is stored. */
  SavedPrefs: {},
  /** A run started or ended for a thread an account serves (`accounts.watch` `working`): only the counts move. */
  LoadedWorking: { working: Schema.Array(Schema.Struct({ account: Schema.String, count: Schema.Number })) },
  /** A minute passed, or the person came back: the readings are refreshed once one is due, else only the clock moves. */
  Ticked: { now: Schema.Number },
  /** The budget rules on accounts, as sentences: read apart from the chips (budgets may be off). */
  LoadedRules: { rules: Schema.Array(AccountRule) },
  /** A press on a chip: the cards open against the bar, or close when they are open for that chip. */
  Clicked: { account: Schema.String },
  /** The cards asked to close: Escape, a press outside, focus leaving. */
  ClosedCards: {},
  /** The sort line switches the order: most quota left first, or the person's own order. */
  ChangedSort: { sort: Schema.Literals(['most-left', 'mine']) },
  /** The pointer entered or left the chips' row. */
  EnteredBar: {},
  LeftBar: {},
  /** A pointer pressed the chips' row: a finger never holds the bar's order. */
  PressedBar: { touch: Schema.Boolean },
  /** The pointer rested on a chip (or focus reached it): its hover card shows. */
  Hovered: { account: Schema.String },
  Unhovered: { account: Schema.String },
  /** A card's Enable account switch. */
  ToggledEnabled: { account: Schema.String },
  /** The cards' provider filter (dshfiles' ToggleGroup): `all`, or one account kind. */
  PickedProvider: { provider: Schema.String },
  /** The cards' refresh: every stale reading re-read now. */
  PressedRefresh: {},
  /** The cards' settings: the AI accounts panel. */
  PressedSettings: {},
  /** "N hidden" unfolds or folds its list. */
  ToggledHiddenList: {},
  /** Show, or Show all for the rows it stands under: takes these accounts out of both hidden lists. */
  ShowedHidden: { accounts: Schema.Array(Schema.String) },
  /** A card's account menu opened for one account, at a point (`0, 0`: against its ⋯ button). */
  OpenedCardMenu: { account: Schema.String, x: Schema.Number, y: Schema.Number },
  /** Escape or a press outside closed only a card's account menu. */
  ClosedCardMenu: {},
  /** An entry of a card's account menu. */
  PickedCardMenu: { value: Schema.String },
  /** A card's account menu finished closing: a Hide picked in it applies now. */
  SettledCardMenu: { open: Schema.Boolean },
  /** A card's drag: where the carried card would land, that it was dropped there, or that it was cancelled. */
  Dragged: { drag: RowDrag },
  /** A card's Alt+arrow, or its menu's Move earlier/later: one place earlier (`-1`) or later (`1`). */
  MovedCard: { account: Schema.String, step: Schema.Int },
  /** A card's order write was refused: the preferences go back to these, and the toast says why. */
  OrderRefused: { prefs: Prefs },
  /** The card's in-place rename field changed. */
  TypedRename: { value: Schema.String },
  SubmittedRename: {},
  CancelledRename: {},
  /** A copy from a card ended (its toast is raised by the command). */
  Copied: {},
  /** A card's Budgets: Settings › Budgets, where its rules are configured. */
  PressedBudgets: { account: Schema.String },
  /** A right click (or the Menu key) on a chip opens the chip menu for that account. */
  OpenedChipMenu: { account: Schema.String },
  ToggledChipMenu: { open: Schema.Boolean },
  /** An entry of the chip menu (DSH's): use for this thread, pin, move, hide, show hidden, short names. */
  PickedChipAction: { value: Schema.String },
  /** The chip menu finished closing: a preference picked in it applies now, once the chip it hung from may leave. */
  SettledChipMenu: { open: Schema.Boolean },
  /** A reading of the bar's own room: how many account chips its one line takes, the rest folding into "+N". */
  Fitted: { shown: Schema.Number, of: Schema.Number },
  /** The "+N" chip: its popover lists the accounts it holds, or closes. */
  ToggledOverflow: { open: Schema.Boolean },
  /** The bar the chips sit in (its element id, `''` outside one): the cards open from its left end, as DSH's do. */
  FoundBar: { id: Schema.String },
  /** The cards' corner grip was dragged to this size, or nudged by `dw` × `dh` with the arrow keys. */
  Resized: { width: Schema.Number, height: Schema.Number },
  NudgedSize: { dw: Schema.Number, dh: Schema.Number },
  /** The cards' +: the add-account dialog opens over the page and the cards close. */
  PressedAddAccount: {},
  ClosedAddAccount: { added: Schema.String },
})

/** The thread's last route named the account, or it stood in for the one a person chose, and the account is still on: one disabled since takes none of its next turns. */
export const inUseBy = (input: {
  readonly account: { readonly id: string; readonly enabled: boolean }
  readonly routed: ReadonlyArray<{ readonly account: string; readonly standIn?: string }>
}) => input.account.enabled && input.routed.some(entry => (entry.standIn ?? entry.account) === input.account.id)

/** The accounts the focused thread's turns were last routed to. */
type Routed = typeof accountsThread.output.Type & { readonly thread: string }

/**
 * The chips from one read of the accounts: `accounts.list` (the recorded readings, nothing spent) or `accounts.refresh`
 * (the same views once every stale account was re-read through its CLI; no tokens spent), with the working counts, the
 * focused thread's accounts and the chip preferences.
 */
const readChips = Effect.fn('account chips read')(function* (refresh: boolean, edits: number) {
  const client = yield* KernelClient
  const given = (yield* IslandParams).threadId
  const focused = yield* FocusedThread
  const threadNow = () => given ?? focused.current()
  // Read last, and again when the focus moved meanwhile: a refresh takes up to a minute, and its answer must not mark the
  // account of the thread that was focused when it started.
  const routedNow: Effect.Effect<Routed> = Effect.suspend(() => {
    const thread = threadNow()
    const read = thread === '' ? Effect.succeed({ accounts: [] }) : client.invoke(accountsThread, { thread })

    return read.pipe(
      Effect.orElseSucceed(() => ({ accounts: [] })),
      Effect.flatMap(({ accounts }) => (thread === threadNow() ? Effect.succeed({ thread, accounts }) : routedNow)),
    )
  })
  return yield* Effect.all([
    refresh ? client.invoke(accountsRefresh, {}) : client.invoke(accountsList, {}),
    // The count and the thread's account are niceties: a server that cannot say leaves them out, not the quota.
    client.invoke(accountsWorking, {}).pipe(Effect.orElseSucceed(() => [])),
    barSettings.pipe(Effect.orElseSucceed((): ReadonlyArray<Schema.Json | undefined> => [])),
    routedNow,
    Clock.currentTimeMillis,
  ]).pipe(
    Effect.map(([views, working, settings, routed, now]) => {
      const valueOf = (index: number) => Option.fromNullishOr(settings[index])
      const prefs = Option.getOrElse(Option.flatMap(valueOf(0), Schema.decodeUnknownOption(Prefs)), () => defaultPrefs)
      const bar = Option.getOrElse(Option.flatMap(valueOf(1), Schema.decodeUnknownOption(BarMode)), () => defaultBar)
      const off = Option.getOrElse(Option.flatMap(valueOf(2), Schema.decodeUnknownOption(OffMode)), () => defaultOff)
      const usageHidden = Option.getOrElse(Option.flatMap(valueOf(3), Schema.decodeUnknownOption(UsageHiddenIds)), () => [])
      const due = views.flatMap(view => (view.readDueAt === null ? [] : [view.readDueAt]))
      /**
       * The account `thread` moves to after this session, as a view names it: the one a person chose, when the last turn
       * answered in place of it on `account` (`accounts.thread`'s `standIn`). `null` for every other account.
       */
      const moveNameOf = (account: string) => {
        const chosen = routed.accounts.find(entry => entry.pinned && entry.standIn === account)
        return chosen === undefined ? null : (views.find(view => view.account.id === chosen.account)?.account.displayName ?? chosen.account)
      }
      return Message.Loaded({
        now,
        dueAt: due.length === 0 ? null : Math.min(...due),
        thread: routed.thread,
        prefs,
        bar,
        off,
        usageHidden,
        edits,
        chips: views.map(view => ({
          id: view.account.id,
          name: view.account.displayName,
          kind: view.account.kind,
          provider: view.account.provider,
          ...(view.account.announcement ? { announcement: view.account.announcement } : {}),
          ...(view.maximumReason === undefined ? {} : { maximumReason: view.maximumReason }),
          ...(view.account.maximums === undefined ? {} : { maximums: view.account.maximums }),
          windows: view.quota?.windows ?? [],
          extra: view.quota?.extraUsage ?? null,
          working: working.find(entry => entry.account === view.account.id)?.threads.length ?? 0,
          enabled: view.account.enabled,
          exhausted: view.quota?.exhausted === true,
          signedOut: view.auth?.state === 'unauthenticated',
          reason: view.quota?.reason ?? null,
          checkedAt: view.quota?.fullReadAt ?? view.quota?.checkedAt ?? null,
          inUse: inUseBy({ account: view.account, routed: routed.accounts }),
          chosen: routed.accounts.some(entry => entry.account === view.account.id && entry.pinned),
          movesTo: moveNameOf(view.account.id),
          launchCommand: view.launchCommand ?? null,
          profileDir: view.account.profileDir,
          host: view.account.host,
          plan: view.quota?.plan ?? view.auth?.plan ?? null,
          rules: [],
        })),
      })
    }),
    // A status bar reports no errors: a read this page may not make is chips that are not there.
    Effect.orElseSucceed(() => Message.Failed()),
  )
})

/**
 * Which `accounts.watch` changes each read follows. The server announces `working` when a run starts or ends for a
 * thread an account serves, so the chips no longer follow `runs.watch` (live: 669 events in 5 minutes, mostly tool calls
 * and progress). A `checked` reading only moved its time; a renamed account (`updated`) routes nobody.
 */
const changedBy = (accept: (change: AccountChange['change']) => boolean) => (event: Schema.Json) => Schema.is(AccountChange)(event) && accept(event.change)
const routingChanges = (change: AccountChange['change']) => change !== 'updated' && change !== 'checked'
const chipFollows = [
  { read: accountsList.id, changes: accountsWatch.id, changedBy: changedBy(change => change !== 'working'), writes: 'accounts.' },
  ...[accountsWorking.id, accountsThread.id].map(read => ({ read, changes: accountsWatch.id, changedBy: changedBy(routingChanges), writes: 'accounts.' })),
]

const chipReader = Effect.fn('account chips reader')(function* (refresh: boolean) {
  const context = yield* Effect.context<KernelClient | IslandParams | FocusedThread>()
  const client = yield* KernelClient
  yield* Effect.forEach(chipFollows, follow => followRead({ client, follow }), { discard: true })

  return ({ edits }: { readonly edits: number }) => readChips(refresh, edits).pipe(Effect.provide(context))
})

/** Live, the list took 15 to 40 s to answer while quotas moved (owner 2026-12-19): a read is lost only later than this. */
const slowestChips = '1 minute'

/**
 * The chips, read again after a write anywhere (the AI accounts panel, the CLI, an agent, another page): the accounts' own
 * writes, and the settings the bar draws from. A reading that only moved its time changes no chip. `edits`: the page's own
 * preference changes when this follow started; an answer to an older count keeps the page's preferences.
 */
const liveChips = (edits: number) =>
  Stream.unwrap(
    Effect.map(chipReader(false), read =>
      LiveRead.follow({
        changes: changeEvents({
          watch: [accountWatch(change => change !== 'checked' && change !== 'working')],
          reloads: true,
          settings: key => key === prefsKey || key === barKey || key === offKey || key === usageHiddenKey,
        }),
        read: read({ edits }),
        failed: () => Message.Failed(),
        answersWithin: slowestChips,
      }),
    ),
  )

/**
 * `accounts.refresh`: the stale readings re-read (older than the plugin's quota TTL, or a window reset since), the fresh
 * ones left alone. Nothing else refreshes a reading while no turn routes (the background sweep is off by default), so
 * without it the bar showed a 6-day-old "limit reached" (owner round 35). A page without the operation keeps the list.
 */
export class RefreshAccounts extends Command.Service<RefreshAccounts>()('ai-accounts-status/RefreshAccounts', {
  args: { edits: Schema.Number },
  success: Message,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(chipReader(true))
}

/** Only the working counts, read again when a run started or ended for a thread an account serves; the first ones come with the chips. */
const workingRead = LiveRead.follow({
  alreadyRead: true,
  changes: changeEvents({ watch: [accountWatch(change => change === 'working')], reloads: true }),
  read: KernelClient.use(client => client.invoke(accountsWorking, {})).pipe(
    Effect.map(working => Message.LoadedWorking({ working: working.map(entry => ({ account: entry.account, count: entry.threads.length })) })),
  ),
})

/**
 * The budget rules on accounts (`budgets.list`, by id), read on their own so the chips never wait on them. Each rule
 * becomes its sentence, keyed by the account it holds.
 */
export class LoadRules extends Command.Service<LoadRules>()('ai-accounts-status/LoadRules', { args: {}, success: Message, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        RuleWords.read().pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(rules => Message.LoadedRules({ rules })),
        )
    }),
  )
}

/** The card's Enable switch: `accounts.enable` or `accounts.disable`, then the cards read again. */
export class SetEnabled extends Command.Service<SetEnabled>()('ai-accounts-status/SetEnabled', {
  args: { account: Schema.String, enabled: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account, enabled }) =>
        client.invoke(enabled ? accountsEnable : accountsDisable, { account }).pipe(
          Effect.as(Message.Refreshed()),
          // A page that may not change accounts keeps the switch where it was: the read that follows shows the truth.
          Effect.orElseSucceed(() => Message.Refreshed()),
        )
    }),
  )
}

/** The chip preferences as `web.statusChips` stores them: the size only once the cards were dragged. */
const prefsValue = (prefs: Prefs) => {
  const value = {
    order: [...prefs.order],
    pinned: [...prefs.pinned],
    hidden: [...prefs.hidden],
    shortNames: prefs.shortNames,
    ...(prefs.sort === undefined ? {} : { sort: prefs.sort }),
  }
  return prefs.size === undefined ? value : { ...value, size: { width: prefs.size.width, height: prefs.size.height } }
}

const moveOrderNotice = 'Accounts keep your order now. "Sort by most left" in this menu changes it back.'

/**
 * Writes the chip preferences (`config.set`, the owner's page), then the chips read them back. One write at a time, in
 * the order they were made: each holds every preference, so an earlier one that arrives last would undo the later ones.
 */
export class SavePrefs extends Command.Service<SavePrefs>()('ai-accounts-status/SavePrefs', {
  args: { prefs: Prefs, notice: Schema.optionalKey(Schema.String), restore: Schema.optionalKey(Prefs) },
  success: Message,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ prefs, notice, restore }) =>
        client.invokeById('config.set', { key: prefsKey, value: prefsValue(prefs) }).pipe(
          Effect.tap(() => (notice === undefined ? Effect.void : Effect.sync(() => toasts.show({ message: notice })))),
          Effect.as(Message.SavedPrefs()),
          // A write the server refused leaves the stored order as it was: the page puts back the one it drew before.
          Effect.catch(error =>
            Effect.sync(() => {
              if (restore === undefined) return Message.SavedPrefs()
              toasts.show({ message: `Could not save the order: ${describeError(error)}. Try again.` })
              return Message.OrderRefused({ prefs: restore })
            }),
          ),
        )
    }),
  )
}

/** Writes `ai-accounts.usageHidden`, and says what was hidden with Undo back to the previous list. */
export class SaveUsageHidden extends Command.Service<SaveUsageHidden>()('ai-accounts-status/SaveUsageHidden', {
  args: { accounts: Schema.Array(Schema.String), undo: Schema.NullOr(UsageHiddenUndo) },
  success: Message,
  mode: 'queue',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ accounts, undo }) =>
        client.invokeById('config.set', { key: usageHiddenKey, value: accounts }).pipe(
          Effect.tap(() =>
            undo === null
              ? Effect.void
              : Effect.sync(() => {
                  toasts.show({
                    message: undo.enabled ? `${undo.name} is hidden from this list. It stays on.` : `${undo.name} is hidden from this list.`,
                    action: { label: 'Undo', command: 'aiaccounts.usagehidden', input: { accounts: [...undo.accounts] } },
                  })
                }),
          ),
          Effect.as(Message.SavedPrefs()),
          Effect.catch(error =>
            Effect.sync(() => {
              toasts.show({
                message:
                  undo === null
                    ? `Could not change the hidden accounts: ${describeError(error)}. Try again.`
                    : `Could not hide ${undo.name}: ${describeError(error)}. Try again.`,
              })
              return Message.SavedPrefs()
            }),
          ),
        )
    }),
  )
}

/** A card menu's Check again: `accountsStatus` then `accountsQuota` for one account, then the chips read again. */
export class CheckAccount extends Command.Service<CheckAccount>()('ai-accounts-status/CheckAccount', {
  args: { account: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account }) =>
        AccountActions.check(client, account).pipe(
          Effect.as(Message.Refreshed()),
          Effect.catch(error =>
            Effect.sync(() => {
              toasts.show({ message: `Could not check: ${describeError(error)}` })
              return Message.Refreshed()
            }),
          ),
        )
    }),
  )
}

/** Copies a card menu's CLI command or folder path, with its toast. */
export class CopyCardText extends Command.Service<CopyCardText>()('ai-accounts-status/CopyCardText', {
  args: { text: Schema.String, notice: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(({ text, notice }) =>
    Effect.gen(function* () {
      if (!(yield* AccountActions.copy({ text, notice }))) {
        toasts.show({ message: 'Could not copy. Allow clipboard access and try again.' })
      }

      return Message.Copied()
    }),
  )
}

/** A card menu's Remove profile: asks first, removes on a yes, then the chips read again. */
export class RemoveAccount extends Command.Service<RemoveAccount>()('ai-accounts-status/RemoveAccount', {
  args: { account: Schema.String, name: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return ({ account, name }) =>
        AccountActions.remove({ client, dialogs, account, name }).pipe(
          Effect.flatMap(answer =>
            Effect.sync(() => {
              if (answer._tag === 'Busy') toasts.show({ message: answer.message })
              return Message.Refreshed()
            }),
          ),
          Effect.catch(error =>
            Effect.sync(() => {
              toasts.show({ message: describeError(error) })
              return Message.Refreshed()
            }),
          ),
        )
    }),
  )
}

/** A card's in-place rename: saves the new name with its notice, then the chips read again. */
export class RenameAccount extends Command.Service<RenameAccount>()('ai-accounts-status/RenameAccount', {
  args: { account: Schema.String, displayName: Schema.String },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account, displayName }) =>
        AccountActions.rename(client, { account, displayName }).pipe(
          Effect.tap(notice => Effect.sync(() => toasts.show({ message: notice }))),
          Effect.as(Message.Refreshed()),
          Effect.catch(error =>
            Effect.sync(() => {
              toasts.show({ message: describeError(error) })
              return Message.Refreshed()
            }),
          ),
        )
    }),
  )
}

/** \"Use this account for this thread\" and its way back (`accounts.useForThread`). */
class UseForThread extends Command.Service<UseForThread>()('ai-accounts-status/UseForThread', {
  args: { thread: Schema.String, account: Schema.String, release: Schema.Boolean },
  success: Message,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, account, release }) =>
        client.invoke(accountsUseForThread, release ? { thread, account, release } : { thread, account }).pipe(
          Effect.asVoid,
          // The refusal in the operation's own words: a pick that changes nothing must say why.
          Effect.catchTag('InvalidAccount', refused => Effect.sync(() => toasts.show({ message: `${refused.message}. ${refused.hint}` }))),
          Effect.ignore,
          Effect.as(Message.Refreshed()),
        )
    }),
  )
}

/** A chip's element id: what the chip menu and the cards are placed against. */
const chipId = (account: string) => `account-chip-${account}`
/** The row of chips: the cards open against it, as DSH's popover opens against its strip. */
const rowId = 'account-status-row'
/** The "+N" chip: the list of the accounts it holds opens against it. */
const overflowId = 'account-overflow-chip'
/** The room a "+N" chip takes before it is drawn once: its real width refines the fit (`FitChips`). */
const overflowReserve = 34

/** How many of the bar's chips its one line takes, and how many there were: a list of another length is measured again. */
const ChipFit = Schema.Struct({ shown: Schema.Number, of: Schema.Number })
type ChipFit = typeof ChipFit.Type

/** Include folded chips, whose labels can change while there is no box to observe. */
const decodeChipKeys = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.Struct({ id: Schema.String, key: Schema.String }))))

/**
 * How many chips the bar's one line takes, each time that changes: the rest fold into its "+N" chip
 * (`QuotaSummary.chipsThatFit`, the same fit-to-width the thread header's phone bar uses in `header-measures.ts` (threads)). Without it
 * a person with 16 accounts saw the chips wrap onto three lines and the status bar grow over the work area. The measure
 * reads the row's own boxes, so the stylesheet stays the one place that lays it out.
 */
export const FitChips = Mount.makeStream('FitAccountChips', { args: {} }, (element: Element) =>
  Stream.callback<ChipFit>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        // A page that cannot observe, or has not laid the row out yet, folds nothing: every chip draws.
        if (typeof ResizeObserver === 'undefined') return () => undefined
        const resized = new ResizeObserver(() => measure())
        // Each box is observed once: observing reports its size at once, so observing again on every measure would loop.
        const observed = new WeakSet<Element>()
        // Each chip's width when it was last drawn: a folded chip is not in the page, and it still needs its place back.
        const widths = new Map<string, { key: string; width: number }>()
        const observe = (target: Element) => {
          if (observed.has(target)) return
          observed.add(target)
          resized.observe(target)
        }
        const measure = () => {
          observe(element)
          const row = element.querySelector('[data-part="account-status"]')
          if (row === null) return
          const layout = getComputedStyle(row)
          const gap = Number.parseFloat(layout.columnGap) || 0
          const listed = decodeChipKeys(row.getAttribute('data-chips'))
          const keys = new Map(listed.map(each => [each.id, each.key]))
          for (const [id, cached] of widths) {
            if (keys.get(id) !== cached.key) widths.delete(id)
          }
          let overflow = 0
          for (const child of row.children) {
            const chip = child.matches('[data-account-chip]') ? child : child.querySelector('[data-account-chip]')
            if (chip !== null) {
              const id = chip.getAttribute('data-account-chip') ?? ''
              const key = keys.get(id)
              if (key !== undefined) widths.set(id, { key, width: chip.getBoundingClientRect().width })
              observe(chip)
              continue
            }
            if (child.getAttribute('data-part') === 'account-overflow') overflow = child.getBoundingClientRect().width
          }
          const chips = listed.map(({ id }) => ({ width: widths.get(id)?.width ?? overflowReserve }))
          const of = chips.length
          const wraps = layout.flexWrap === 'wrap'
          // The bar's element asks for the width of every chip, folded ones too, and shrinks to what the bar has. Sized by
          // the chips it draws, it would report no more room than those take, and a folded chip would never come back.
          const wanted = wraps || of === 0 ? '' : `${Math.ceil(chips.reduce((sum, chip) => sum + chip.width, gap * (of - 1)))}px`
          if (element instanceof HTMLElement && element.style.width !== wanted) element.style.width = wanted
          const room = element.getBoundingClientRect().width
          if (room <= 0) return
          // A row the stylesheet lets wrap (a phone's) has room for every chip.
          const shown = wraps ? of : QuotaSummary.chipsThatFit({ chips, room, gap, overflow: overflow > 0 ? overflow : overflowReserve })
          Queue.offerUnsafe(queue, { shown, of })
        }
        // A chip that loads, or redraws as other words ("88%" to "9%"), changes the row's boxes.
        const changed = new MutationObserver(() => measure())
        changed.observe(element, { childList: true, subtree: true, characterData: true, attributeFilter: ['data-chips'] })
        measure()
        return () => {
          resized.disconnect()
          changed.disconnect()
        }
      }),
      stop => Effect.sync(stop),
    ),
  ).pipe(Stream.changesWith((a, b) => a.shown === b.shown && a.of === b.of)),
)

/** Alt with one of these keys moves a card one place: the two ways a person reads "earlier" and "later" on a card. */
const moves = new Map([
  ['ArrowUp', -1],
  ['ArrowLeft', -1],
  ['ArrowDown', 1],
  ['ArrowRight', 1],
])

/** The cards' size before a person drags them: dshfiles' 340 px column, as tall as 640 px fit. */
const defaultSize: CardsSize = { width: 340, height: 640 }
/** One card column at least, three at most; the page's own height bounds the rest (`maxHeight`). */
const clampSize = (size: CardsSize): CardsSize => ({
  width: Math.round(Math.min(960, Math.max(280, size.width))),
  height: Math.round(Math.min(1600, Math.max(240, size.height))),
})
/** A card's reading older than the newest by more than this says its own "Updated …" (the plugin's quota TTL). */
const lagAllowance = 5 * 60_000
/** A reading older than this says so on its own card, however old the others are. */
const oldReading = 60 * 60_000
/** The arrow keys on the grip: 16 px wider or narrower, taller or shorter (the cards grow up and to the right). */
const nudges = new Map([
  ['ArrowRight', { dw: 16, dh: 0 }],
  ['ArrowLeft', { dw: -16, dh: 0 }],
  ['ArrowUp', { dw: 0, dh: 16 }],
  ['ArrowDown', { dw: 0, dh: -16 }],
])

/** The status bar the chips sit in, by its element id: the cards open from its left end instead of the chips' own. */
export const FindBar = Mount.make('AccountChipsBar', { args: {} }, (element: Element) => Effect.sync(() => element.closest('[data-statusbar]')?.id ?? ''))

/**
 * DSH's resizable usage popover: the cards open up and right from the bar's left end, so their top-right grip is the
 * corner a drag moves. The drag sizes the popup itself while it moves and reports the size once, on release, which the
 * chip preferences keep (`web.statusChips.size`).
 */
export const ResizeCards = Mount.makeStream('ResizeAccountCards', { args: {} }, (grip: Element) =>
  Stream.callback<CardsSize>(queue =>
    Effect.acquireRelease(
      Effect.sync(() => {
        const popup = grip.closest('[data-part="account-cards"]')
        if (!(popup instanceof HTMLElement)) return () => undefined
        let from: { readonly left: number; readonly bottom: number } | null = null
        const sized = (event: PointerEvent) => clampSize({ width: event.clientX - (from?.left ?? 0), height: (from?.bottom ?? 0) - event.clientY })
        const move = (event: PointerEvent) => {
          if (from === null) return
          const size = sized(event)
          popup.style.width = `${size.width}px`
          popup.style.height = `${size.height}px`
        }
        const up = (event: PointerEvent) => {
          if (from === null) return
          Queue.offerUnsafe(queue, sized(event))
          from = null
          document.removeEventListener('pointermove', move)
          document.removeEventListener('pointerup', up)
        }
        const down = (event: Event) => {
          if (!(event instanceof PointerEvent) || event.button !== 0) return
          event.preventDefault()
          const box = popup.getBoundingClientRect()
          from = { left: box.left, bottom: box.bottom }
          document.addEventListener('pointermove', move)
          document.addEventListener('pointerup', up)
        }
        grip.addEventListener('pointerdown', down)
        return () => {
          grip.removeEventListener('pointerdown', down)
          document.removeEventListener('pointermove', move)
          document.removeEventListener('pointerup', up)
        }
      }),
      stop => Effect.sync(stop),
    ),
  ),
)

const quotaOf = (each: Chip) => ({ windows: each.windows, enabled: each.enabled, exhausted: each.exhausted, signedOut: each.signedOut })

/** The chips in an order the bar or the cards keep while held: held ids first, accounts new since then at the end. */
const keepHeldOrder = (ordered: ReadonlyArray<Chip>, held: ReadonlyArray<string>): ReadonlyArray<Chip> => {
  if (held.length === 0) return ordered
  const byId = new Map(ordered.map(each => [each.id, each] as const))
  const kept: Array<Chip> = []
  for (const id of held) {
    const chip = byId.get(id)
    if (chip !== undefined) kept.push(chip)
  }
  const seen = new Set(kept.map(each => each.id))
  return [...kept, ...ordered.filter(each => !seen.has(each.id))]
}

const orderIds = (chips: ReadonlyArray<Chip>, prefs: Prefs, now: number) => AccountOrder.sorted({ accounts: chips, prefs, now }).map(each => each.id)

const barOrder = (chips: ReadonlyArray<Chip>, prefs: Prefs, now: number, held: ReadonlyArray<string>) =>
  keepHeldOrder(AccountOrder.sorted({ accounts: chips, prefs, now }), held)

/** The provider the cards show: the picked one while it has an account, `all` when it has none. */
const activeProviderOf = (model: typeof Model.Type) => {
  const providers = accountKinds.filter(kind => model.chips.some(chip => chip.kind === kind))
  return model.provider !== 'all' && !providers.some(kind => kind === model.provider) ? 'all' : model.provider
}

/** The cards the popover draws, in their order: the accounts its provider filter keeps and the person has not hidden. */
const drawnCardsOf = (model: typeof Model.Type): ReadonlyArray<Chip> => {
  const provider = activeProviderOf(model)
  return barOrder(model.chips, model.prefs, model.now, model.heldCards)
    .filter(chip => provider === 'all' || chip.kind === provider)
    .filter(chip => !model.prefs.hidden.includes(chip.id) && !model.usageHidden.includes(chip.id))
}

/** Where a card stands for the order rules: pinned, or the group its quota puts it in. */
const placeOf = (model: typeof Model.Type, chip: Chip) => ({
  pinned: model.prefs.pinned.includes(chip.id),
  group: AccountOrder.groupOf(chip, model.now),
})

/** Whether two cards may change places: both pinned, or both unpinned with room left (`AccountOrder.canMove`). */
const maySwap = (model: typeof Model.Type, chip: Chip, other: Chip) => AccountOrder.canMove(placeOf(model, chip), placeOf(model, other))

/** The nearest card `step` places away that `account` may change places with, `null` when there is none. */
const stepTargetOf = (model: typeof Model.Type, account: string, step: -1 | 1): Chip | null => {
  const drawn = drawnCardsOf(model)
  const at = drawn.findIndex(chip => chip.id === account)
  const chip = drawn[at]
  if (chip === undefined) return null
  for (let index = at + step; index >= 0 && index < drawn.length; index += step) {
    const other = drawn[index]
    if (other !== undefined && maySwap(model, chip, other)) return other
  }
  return null
}

/**
 * Where a drop lands: the place `index` among the drawn cards without `account`, else the nearest place its group allows
 * (a card with room left dropped among the spent ones becomes the last one with room left).
 */
const dragLandingOf = (model: typeof Model.Type, account: string, index: number) => {
  const drawn = drawnCardsOf(model)
  const chip = drawn.find(each => each.id === account)
  if (chip === undefined) return null
  const rest = drawn.filter(each => each.id !== account)
  for (let distance = 0; distance <= rest.length; distance += 1) {
    for (const place of distance === 0 ? [index] : [index - distance, index + distance]) {
      if (place < 0 || place > rest.length) continue
      const before = rest[place]
      const after = place === 0 ? undefined : rest[place - 1]
      if (before !== undefined && maySwap(model, chip, before)) return { target: before, edge: 'before' as const }
      if (after !== undefined && maySwap(model, chip, after)) return { target: after, edge: 'after' as const }
    }
  }
  return null
}

/** The save a card's move runs, with the fields it evolves, or `null` when it leaves the order as it was. */
const cardMoveOf = (model: typeof Model.Type, account: string, landing: { readonly target: Chip; readonly edge: DropEdge } | null) => {
  if (landing === null) return null
  const prefs = AccountOrder.moved({
    accounts: model.chips,
    prefs: model.prefs,
    now: model.now,
    // The drag counts the cards drawn; handing the order of every account keeps the ones it does not draw in place.
    shown: barOrder(model.chips, model.prefs, model.now, model.heldCards).map(chip => chip.id),
    account,
    target: landing.target.id,
    edge: landing.edge,
  })
  const unchanged =
    prefs.sort === model.prefs.sort && prefs.order.length === model.prefs.order.length && prefs.order.every((id, at) => id === model.prefs.order[at])
  if (unchanged) return null
  const order = orderIds(model.chips, prefs, model.now)
  return {
    fields: {
      drag: null,
      prefs,
      prefsEdits: model.prefsEdits + 1,
      prefsSaving: model.prefsSaving + 1,
      // Both orders the page keeps move at once: the cards and the bar draw this one until the next reading.
      heldCards: model.open ? order : [],
      heldBar: model.pointerOnBar ? order : [],
    },
    command: SavePrefs.make({ prefs, restore: model.prefs }),
  }
}

/** The preferences once the chip menu's `value` ran on `account` (`displayed`: every account id in shown order, `visible`: drawn ids). */
const nextPrefs = (options: {
  readonly chips: ReadonlyArray<Chip>
  readonly prefs: Prefs
  readonly now: number
  readonly value: string
  readonly account: string
  readonly displayed: ReadonlyArray<string>
  readonly visible: ReadonlyArray<string>
}): Prefs => {
  const { chips, prefs, now, value, account, displayed, visible } = options
  if (value === 'sort') return { ...prefs, sort: 'most-left' }
  if (value === 'mine') return { ...prefs, sort: 'mine' }
  if (value === 'pin') return { ...prefs, pinned: [...prefs.pinned, account] }
  if (value === 'unpin') return { ...prefs, pinned: prefs.pinned.filter(id => id !== account) }
  if (value === 'hide') return { ...prefs, hidden: [...prefs.hidden, account] }
  if (value === 'show-hidden') return { ...prefs, hidden: [] }
  if (value === 'short-names') return { ...prefs, shortNames: !prefs.shortNames }
  if (value !== 'left' && value !== 'right') return prefs
  const at = visible.indexOf(account)
  if (at === -1) return prefs
  const target = visible[value === 'left' ? at - 1 : at + 1]
  if (target === undefined) return prefs
  const edge: 'before' | 'after' = value === 'left' ? 'before' : 'after'
  return AccountOrder.moved({ accounts: chips, prefs, now, shown: displayed, account, target, edge })
}

const money = (value: number, currency: string | null) =>
  currency === null ? value.toFixed(2) : new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(value)

/** DSH's extra usage line: "0,00 € of 200,00 €", the percent of the cap when the provider gives no amounts, or "On". */
const extraAmount = (extra: ExtraUsage) => {
  if (extra.used !== null && extra.monthlyLimit !== null) return `${money(extra.used, extra.currency)} of ${money(extra.monthlyLimit, extra.currency)}`
  return extra.usedPercent === null ? 'On' : `${Math.round(extra.usedPercent)}% of the cap used`
}

/** How much of the cap extra usage spent, for its bar (dshfiles' ExtraUsageMeter fills what was spent); null when the provider says neither. */
const extraUsed = (extra: ExtraUsage) => {
  if (extra.usedPercent !== null) return extra.usedPercent
  if (extra.used === null || extra.monthlyLimit === null || extra.monthlyLimit <= 0) return null
  return Math.min(100, (extra.used / extra.monthlyLimit) * 100)
}

/**
 * `CB` for "Claude Ben", `MV1` for "Mistral Vibe 1", `CR2` for "Claude R2", `CO` for "Codex (existing login)": the
 * chip's short name, as DSH's `badgeFromName` draws it, without the punctuation it would keep ("C(L") or a parenthesised
 * note (QA rerun 2026-12-12 N6: `CEL`), with the number a word ends in, which is what tells two logins of one provider
 * apart, and two letters for a one-word name, never one.
 */
const initials = (name: string) => {
  const words = name
    .replaceAll(/\([^)]*\)/gu, ' ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(word => word !== '')
  const [only] = words
  if (words.length === 1 && only !== undefined && !/\p{L}\p{N}+$/u.test(only)) return only.slice(0, 2).toUpperCase()
  return words
    .slice(0, 3)
    .map(word => `${word[0]?.toUpperCase() ?? ''}${/\p{L}(\p{N}+)$/u.exec(word)?.[1] ?? ''}`)
    .join('')
}

/**
 * Each account's short name, distinct across the bar (QA 2026-12-12: `Claude R` and `Claude R2` both read `CR`): a tie
 * takes the first number no other account uses, in the list's order.
 */
const shortNamesOf = (chips: ReadonlyArray<{ readonly id: string; readonly name: string }>) => {
  const bases = chips.map(chip => initials(chip.name))
  const taken = new Set<string>()
  const names = new Map<string, string>()
  for (const [index, chip] of chips.entries()) {
    const base = bases[index] ?? ''
    let name = base
    for (let suffix = 2; taken.has(name) || (name !== base && bases.includes(name)); suffix += 1) name = `${base}${suffix}`
    taken.add(name)
    names.set(chip.id, name)
  }
  return names
}

/** "2 threads running": what the chip's count stands for, in the words of the bar's own "N running". */
const workingWords = (count: number) => `${TextKit.plural({ count: count, one: 'thread' })} running`

/**
 * Where the thread's turns go once its session pauses: the account a person chose for it, which this one still answers
 * for until then. One line, beside "In use by this thread", in the words a person reads a choice back in.
 */
const movesWords = (account: string) => `moves to ${account} after this session`

/** Why an account shows no numbers: signed out, or the reason its quota read left. */
const unreadWords = (chip: Chip) => {
  // The card's title already says "Sign in again": the line under it is only the next step.
  if (chip.signedOut) return 'Run `notre accounts sign-in` for this account.'
  return chip.reason ?? 'No quota reading yet: it appears once the account reports its usage.'
}

/** The provider tabs' order, as dshfiles' KIND_GROUPS. */
const accountKinds = ['claude', 'codex', 'copilot', 'opencode', 'vibe', 'antigravity', 'api'] as const

const kindNames = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  copilot: 'GitHub Copilot',
  vibe: 'Mistral Vibe',
  antigravity: 'Antigravity',
  api: 'API key',
} as const

const toneText = QuotaWindowView.toneText
const toneFill = {
  ok: css.class({ backgroundColor: 'fg-muted' }),
  low: css.class({ backgroundColor: 'warning-ink' }),
  critical: css.class({ backgroundColor: 'danger-ink' }),
}

const floating = css.class({ margin: 0, padding: 0, border: 0, backgroundColor: 'transparent', overflow: 'visible' })

/**
 * The gap between two cards and the list's own padding. The column rule below and the one-column rule read them, so the
 * drop line turns where the columns do.
 */
const cardGap = 0.75
const cardPad = 0.75
const styles = {
  wrap: css.class({ position: 'relative', display: 'inline-flex', minWidth: 0, maxWidth: '100%' }),
  // One line, never a second: the chips the bar has no room for fold into its "+N" chip (`FitChips`). A phone draws the
  // bar on its Search screen, which scrolls: every chip shows there, on as many lines as they need.
  row: css.class({ display: 'inline-flex', flexWrap: 'nowrap', minWidth: 0, alignItems: 'center', gap: 0.25, outline: 'none', phone: { flexWrap: 'wrap' } }),
  // One chip and its hover card: a flex box, so the chip's line box adds nothing to the bar's 20 px.
  slot: css.class({ display: 'inline-flex' }),
  floating,
  menuPopup: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 'px',
    minWidth: '240px',
    padding: 0.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
  }),
  menuEntry: css.class({
    display: 'flex',
    alignItems: 'center',
    minHeight: '32px',
    paddingInline: 1.25,
    borderRadius: 'md',
    fontSize: 'sm',
    cursor: 'pointer',
    userSelect: 'none',
    outline: 'none',
    '&[data-highlighted]': { backgroundColor: 'bg-hover' },
    '&[data-disabled]': { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: 'tap' },
  }),
  // One folded account in the "+N" chip's list: its mark, its name, then the words the bar could not fit.
  overflowRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, minHeight: '28px', paddingInline: 1.25, fontSize: 'xs' }),
  overflowNote: css.class({ margin: 0, paddingInline: 1.25, paddingBlock: 0.25, fontSize: '3xs', color: 'fg-muted', phone: { fontSize: '2xs' } }),
  overflowName: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  overflowWords: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums', color: 'fg-muted' }),
  // DSH's compact segment: 20 px tall, a hover fill only, no box while healthy.
  chip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    height: '20px',
    paddingInline: 0.5,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'xs',
    lineHeight: 'none',
    fontVariantNumeric: 'tabular-nums',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&[data-popup-open]': { backgroundColor: 'bg-hover' },
    // An account that is off keeps its place, dimmed, with its mark in grey.
    '&[data-off]': { color: 'fg-subtle' },
    '&[data-off] > [data-mark]': { backgroundColor: 'fg-subtle' },
    phone: { height: 'auto', minHeight: 'tap' },
    touch: { height: 'auto', minHeight: 'tap' },
  }),
  name: css.class({
    maxWidth: '48px',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    color: 'fg-muted',
    '[data-in-use] > &': { color: 'fg', fontWeight: 'medium' },
  }),
  longName: css.class({ maxWidth: '112px', overflow: 'hidden', textOverflow: 'ellipsis', '[data-in-use] > &': { color: 'fg', fontWeight: 'medium' } }),
  // A 24 × 3 track, the fill what is left.
  meter: css.class({
    position: 'relative',
    flex: 'none',
    width: '24px',
    height: '3px',
    borderRadius: 'full',
    backgroundColor: 'border-strong',
    overflow: 'hidden',
  }),
  fill: css.class({ position: 'absolute', insetBlock: 0, left: 0, borderRadius: 'full' }),
  reset: css.class({ color: 'fg-muted', fontWeight: 'normal' }),
  // The threads it works for now: a small count beside the quota, the words in its label.
  working: css.class({
    minWidth: '14px',
    paddingInline: 0.5,
    borderRadius: 'full',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    textAlign: 'center',
  }),
  // The hover card: DSH's dark tooltip, every window on its own line.
  tip: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    maxWidth: 'min(420px, calc(100vw - 16px))',
    paddingBlock: 0.75,
    paddingInline: 1.25,
    borderRadius: 'md',
    backgroundColor: 'bg-inverse',
    color: 'fg-inverse',
    fontSize: 'xs',
    lineHeight: 'snug',
    fontVariantNumeric: 'tabular-nums',
    boxShadow: 'popover',
  }),
  tipName: css.class({ fontWeight: 'semibold' }),
  // dshfiles' usage popover: 340 px wide, a header strip over a scrolling grid of cards; a dragged size replaces both.
  popover: css.class({
    position: 'relative',
    boxSizing: 'border-box',
    // The cards' width is their own container: the column rule and the drop line ask it, never the window.
    containerType: 'inline-size',
    width: 'min(340px, calc(100vw - 16px))',
    // Wrapped chips raise the anchor. Keep the toolbar in view and let only the card grid scroll.
    maxHeight: 'min(640px, 75vh, var(--available-height, 640px))',
    display: 'flex',
    flexDirection: 'column',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    color: 'fg',
    boxShadow: 'popover',
    outline: 'none',
    overflow: 'hidden',
  }),
  // DSH's corner grip: two diagonal strokes at the top-right, the corner that moves as the cards open upward.
  grip: css.class({
    position: 'absolute',
    top: 0,
    right: 0,
    zIndex: 1,
    width: '14px',
    height: '14px',
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'fg-subtle',
    cursor: 'nesw-resize',
    touchAction: 'none',
    maskRepeat: 'no-repeat',
    maskPosition: 'center',
    maskSize: 'contain',
    maskImage: `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 14 14' stroke='black' stroke-width='1.25' stroke-linecap='round'%3E%3Cpath d='M5 2l7 7M9 2l3 3'/%3E%3C/svg%3E")`,
    _hover: { backgroundColor: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { display: 'none' },
    phone: { display: 'none' },
  }),
  cardsHead: css.class({
    display: 'flex',
    flex: 'none',
    alignItems: 'center',
    gap: 0.5,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  providers: css.class({ display: 'flex', flex: 1, minWidth: 0, gap: 0.25, overflowX: 'auto' }),
  // A refresh in flight: a still accent dot in its icon's place (owner 2026-12-16: no spinner anywhere).
  refreshing: css.class({ width: '7px', height: '7px', borderRadius: 'full', backgroundColor: 'accent' }),
  toolGlyph: css.class({ width: '14px', height: '14px' }),
  cardsGrid: css.class({
    display: 'grid',
    flex: 1,
    minHeight: 0,
    // A literal, like the one-column rule below: the build drops a value built from a constant.
    gridTemplateColumns: 'repeat(auto-fill, minmax(min(260px, 100%), 1fr))',
    alignContent: 'start',
    gap: cardGap,
    padding: cardPad,
    overflowY: 'auto',
    overscrollBehavior: 'contain',
    // One column stacks the cards, so the drop line goes back to top and bottom (`dragPreviewTile` draws it at a card's
    // side). The width that stands two cards side by side is 2 × 260 + 6 + 12 = 538 px (two 260 px columns, the gap, two
    // pads). The key is a literal because the build drops a rule whose key is a constant. The selector names the card
    // so that it is stronger than the tile's own side rule. Each rule sets both inline insets to 0 and leaves the width
    // to them, so the line spans the card; the block inset it does not name goes back to `auto`, else the tile's
    // `inset-block: 0` would hold the line at the top of an `after` card too.
    '@container (inline-size < 538px)': {
      '& [data-account-card][data-drop-edge="before"]::after': { insetInline: 0, insetBlockStart: '-1px', insetBlockEnd: 'auto', width: 'auto', height: '2px' },
      '& [data-account-card][data-drop-edge="after"]::after': { insetInline: 0, insetBlockEnd: '-1px', insetBlockStart: 'auto', width: 'auto', height: '2px' },
    },
  }),
  emptyCards: css.class({ gridColumn: '1 / -1', margin: 0, padding: 1, fontSize: 'xs', color: 'fg-muted' }),
  cardsFoot: css.class({
    flex: 'none',
    margin: 0,
    paddingInline: 1.5,
    paddingBlock: 0.5,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
    fontSize: '3xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    phone: { fontSize: '2xs' },
  }),
  hiddenFoot: css.class({
    flex: 'none',
    paddingInline: 1.5,
    paddingBlock: 0.75,
    borderTopWidth: '1px',
    borderTopStyle: 'solid',
    borderTopColor: 'border',
  }),
  cardsTailRow: css.class({ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0, flexWrap: 'wrap' }),
  hiddenToggle: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 1,
    minWidth: 0,
    padding: 0,
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: '3xs',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '& > span:first-child': { flex: 1, minWidth: 0 },
    touch: { minHeight: 'tap' },
  }),
  sortRow: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    flex: 'none',
    marginLeft: 'auto',
    fontSize: '3xs',
    color: 'fg-muted',
    fontVariantNumeric: 'tabular-nums',
    phone: { fontSize: '2xs' },
  }),
  sortLabel: css.class({ whiteSpace: 'nowrap' }),
  sortButton: css.class({
    flex: 'none',
    minHeight: '24px',
    paddingInline: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'inherit',
    whiteSpace: 'nowrap',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { minHeight: 'tap' },
    phone: { minHeight: 'tap' },
  }),
  chevron: css.class({ '[aria-expanded="true"] > &': { transform: 'rotate(180deg)' } }),
  hiddenRows: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    margin: 0,
    marginTop: 0.75,
    padding: 0,
    listStyle: 'none',
    maxHeight: '160px',
    overflowY: 'auto',
  }),
  hiddenRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, minWidth: 0, fontSize: 'xs' }),
  hiddenName: css.class({ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontWeight: 'medium' }),
  addButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    justifyContent: 'center',
    width: '28px',
    height: '28px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { width: 'tap', height: 'tap' },
  }),
  // dshfiles' AccountUsageCard: 8 px padding and radius, 6 px between rows, a spent account's card tinted.
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.75,
    minWidth: 0,
    padding: 1,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg',
    // One that is off steps back, its switch still at full strength.
    // A spent account says so with its border, badge and red window: a tinted card on top read as an alarm.
    '&[data-limit]': { borderColor: 'danger' },
    '&[data-disabled] > [data-part="account-card-body"]': { opacity: 0.5 },
    '&[data-disabled] [data-part="account-card-name"]': { color: 'fg-muted' },
    // With a mouse the grip takes the icon's place on the card's hover or focus: the icon fades, nothing moves.
    hoverable: {
      '&[data-movable]:hover [data-mark]': { opacity: 0 },
      '&[data-movable]:focus-within [data-mark]': { opacity: 0 },
    },
  }),
  cardBody: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75, minWidth: 0 }),
  cardHead: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    position: 'relative',
    // Keeps the grip's stacking inside the head: the faded icon must not lie over the grip and take its press.
    isolation: 'isolate',
  }),
  /**
   * A card's drag handle. With a mouse it lies over the icon's place at rest as well (invisible, no room taken), so every
   * icon and name stands where it stands on a card without one; on a touch screen or a phone it keeps its own room, always
   * shown under a finger.
   */
  cardGrip: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    opacity: 0,
    hoverable: {
      position: 'absolute',
      insetBlock: 0,
      insetInlineStart: 0,
      zIndex: 1,
      justifyContent: 'flex-start',
      '[data-account-card]:hover &': { opacity: 1 },
    },
    '[data-account-card]:focus-within &': { opacity: 1 },
    // A touch screen or a phone keeps the grip in flow; `rowGrip`'s touch area hangs on it, so it stays `relative`.
    touch: { position: 'relative', insetBlock: 'auto', insetInlineStart: 'auto', zIndex: 'auto', opacity: 1 },
    phone: { position: 'relative', insetBlock: 'auto', insetInlineStart: 'auto', zIndex: 'auto', opacity: 1 },
  }),
  cardMenu: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    width: '20px',
    height: '20px',
    padding: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    opacity: 0,
    hoverable: { '[data-account-card]:hover &': { opacity: 1 } },
    '[data-account-card]:focus-within &': { opacity: 1 },
    '&:focus': { opacity: 1 },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    '&[aria-expanded="true"]': { opacity: 1 },
    touch: { opacity: 1, width: 'tap', height: 'tap' },
    phone: { opacity: 1, width: 'tap', height: 'tap' },
  }),
  cardRename: css.class({
    flex: 1,
    minWidth: 0,
    height: '24px',
    paddingInline: 0.75,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    fontWeight: 'semibold',
    touch: { height: 'tap' },
    phone: { fontSize: 'sm', height: 'tap' },
  }),
  cardName: css.class({
    flex: 1,
    minWidth: 0,
    margin: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    fontSize: 'xs',
    phone: { fontSize: 'sm' },
    fontWeight: 'semibold',
    color: 'fg',
  }),
  badge: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    height: '20px',
    paddingInline: 0.75,
    borderRadius: 'md',
    backgroundColor: 'danger-ink',
    color: 'bg',
    fontSize: '3xs',
    fontWeight: 'medium',
    whiteSpace: 'nowrap',
  }),
  plan: css.class({
    display: 'inline-flex',
    flexShrink: 1,
    alignItems: 'center',
    minWidth: 0,
    maxWidth: '30%',
    height: '20px',
    paddingInline: 0.75,
    borderRadius: 'md',
    backgroundColor: 'bg-active',
    color: 'fg',
    fontSize: '3xs',
    fontWeight: 'medium',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
  }),
  note: css.class({ margin: 0, fontSize: '3xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums', phone: { fontSize: '2xs' } }),
  unread: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, fontSize: 'xs', color: 'fg-muted', '& > p': { margin: 0 } }),
  unreadTitle: css.class({ fontWeight: 'semibold' }),
  rulesBlock: css.class({ display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: 0.25 }),
  rules: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.25,
    margin: 0,
    paddingLeft: 0,
    listStyle: 'none',
    fontSize: '3xs',
    color: 'fg',
  }),
  footLink: css.class({
    flex: 'none',
    minHeight: '24px',
    paddingInline: 0,
    borderWidth: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'accent-ink',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&:focus-visible': { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    touch: { minHeight: 'tap' },
  }),
}

const Model = Schema.Struct({
  chips: Schema.Array(Chip),
  now: Schema.Number,
  /** When the next reading is due (`Loaded.dueAt`): a tick before it asks the server nothing. */
  dueAt: Schema.NullOr(Schema.Number),
  /** The account cards are open, against the chip in `cardsFor`. */
  open: Schema.Boolean,
  cardsFor: Schema.String,
  /** The chip whose hover card shows, `''` for none. */
  tip: Schema.String,
  thread: Schema.String,
  prefs: Prefs,
  /** The chip the menu is for, `''` when it is closed. */
  menuFor: Schema.String,
  menuOpen: Schema.Boolean,
  /** Preferences picked in the menu, applied when it has closed (Hide takes away the chip the menu is anchored to). */
  pending: Schema.NullOr(Prefs),
  /** A move picked in the menu switched the sort: its notice shows once when the move applies. */
  pendingToast: Schema.Boolean,
  /** The account order the open cards keep (ids, `[]` none). */
  heldCards: Schema.Array(Schema.String),
  /** The account order the bar keeps while the pointer or its menu is on it (ids, `[]` none). */
  heldBar: Schema.Array(Schema.String),
  /** The pointer is on the chips' row. */
  pointerOnBar: Schema.Boolean,
  /** The last pointer that pressed the chips' row was a finger: a touch pointer never holds the bar. */
  barTouch: Schema.Boolean,
  /** The page's own preference changes and their finished writes so far: a read that started before the last one keeps the page's preferences. */
  prefsEdits: Schema.Number,
  /** The preference writes not answered yet: until the last one is, a read may answer with what it replaces. */
  prefsSaving: Schema.Number,
  /** The add-account dialog is open. */
  adding: Schema.Boolean,
  /** The cards' provider filter: `all` or an account kind. */
  provider: Schema.String,
  /** A refresh the person asked for runs: its icon spins until the readings land. */
  refreshing: Schema.Boolean,
  /** The reads the page itself asked for (a focus switch, a press that wrote): each one reads at once. */
  asked: Schema.Number,
  followed: Schema.String,
  /** The list of accounts hidden by the person is unfolded. */
  hiddenOpen: Schema.Boolean,
  /** `ai-accounts.usageHidden`: the accounts left out of the cards, by id. */
  usageHidden: Schema.Array(Schema.String),
  /** A card's account menu for one account, at a pointer point (`0, 0`: against its ⋯ button); `open` is false while it closes. */
  cardMenu: Schema.NullOr(Schema.Struct({ account: Schema.String, x: Schema.Number, y: Schema.Number, open: Schema.Boolean })),
  /** The account a Hide picked in a card's menu hides once its menu finished closing. */
  pendingHide: Schema.NullOr(Schema.String),
  /** The account a Check runs for, '' for none: its menu entry reads `Checking…` meanwhile. */
  checking: Schema.String,
  /** A card's name being renamed in place: the account and its draft. */
  renaming: Schema.NullOr(Schema.Struct({ account: Schema.String, draft: Schema.String })),
  /** The card a drag carries and the place it would land among the drawn cards without it (`RowDrags`); `null`, none. */
  drag: Schema.NullOr(Schema.Struct({ id: Schema.String, index: Schema.Int })),
  /** The budget rules on accounts, as sentences (`LoadRules`). */
  rules: Schema.Array(AccountRule),
  /** `ai-accounts.statusBar`: `known` hides the accounts whose quota the bar cannot name, `all` draws every account. */
  bar: BarMode,
  /** `ai-accounts.statusBarOff`: `hide` keeps the disabled accounts out of the bar, `show` draws them as "off". */
  off: OffMode,
  /** How many chips the bar's one line takes (`FitChips`); `null` before its first measurement, which folds nothing. */
  fit: Schema.NullOr(ChipFit),
  /** The "+N" chip's list of the accounts it holds is open. */
  overflowOpen: Schema.Boolean,
  /** The status bar's element id (`FoundBar`): what the cards open against, `''` for the chips' own row. */
  barId: Schema.String,
})

/** The add-account dialog the AI accounts panel opens too, loaded with the first press of +. */
export const AddAccountChild = pagePart('AddAccountDialog', () => import('./add-account.ts').then(module => module.AddAccountDialog))

/** A chip's provider mark, from the one brand set every page draws. */
const chipMark = <M>(h: Html.Tags<M>, each: Chip) =>
  BrandMarks.mark(h, { brand: BrandMarks.of({ kind: each.kind, provider: each.provider }) ?? 'key', size: 'sm', label: AccountNames.product(each) })

const planLabel = AccountParts.planLabel

/**
 * The account menu of a card of the usage popover: the shared entries, with Hide from this list right before the two
 * moves (`AccountMenu.entries` explains why their words differ from a row's), and Remove last.
 */
const cardMenuEntriesOf = (
  chip: Chip | undefined,
  checking: string,
  move: { readonly earlier: boolean; readonly later: boolean },
): ReadonlyArray<AccountMenuEntry> => {
  if (chip === undefined) return []
  const shared = AccountMenu.entries({
    place: 'card',
    checking: checking === chip.id,
    launchCommand: chip.launchCommand,
    profileDir: chip.profileDir,
    earlier: move.earlier,
    later: move.later,
  })
  const hide: AccountMenuEntry = {
    value: 'hide',
    label: 'Hide from this list',
    icon: 'eyeOff',
    ...(chip.enabled ? { note: 'The account stays on' } : {}),
  }
  const removeAt = shared.findIndex(entry => entry.value === 'remove')
  const before = removeAt === -1 ? shared : shared.slice(0, removeAt)
  const moveAt = before.findIndex(entry => entry.value === 'earlier')
  const withHide = moveAt === -1 ? [...before, hide] : [...before.slice(0, moveAt), hide, ...before.slice(moveAt)]

  return removeAt === -1 ? withHide : [...withHide, ...shared.slice(removeAt)]
}

/**
 * One account as dshfiles' quota card draws it (`usage-overview.tsx` `AccountUsageCard`, owner round 35 r35-img5): the
 * mark, the name, OFF, the plan badge and the limit-reached badge; each window's label and what is left, its bar and
 * its reset; extra usage; the budget rules that hold it, with Budgets to configure them; when it was read; and the
 * Enable account switch under a rule, at full strength while the rest of an account that is off steps back.
 */
const quotaCard = <M>(
  h: Html.Tags<M>,
  input: {
    readonly chip: Chip
    readonly now: number
    readonly onToggleEnabled: M
    readonly onBudgets: M
    /** Opens this card's account menu: a press on its ⋯ button (at `0, 0`) or a right click at the pointer. */
    readonly onMenu?: (at: { readonly x: number; readonly y: number }) => M
    /** The card's name replaced by an in-place rename field (the input the cards' view builds). */
    readonly rename?: View.Content<M>
    /** The card's account menu is open for it: its ⋯ button stays visible. */
    readonly menuOpen?: boolean
    /** The card may change places with a neighbour: it draws the grip at the start of its head. */
    readonly grip?: boolean
    /** A drag carries this card: it fades where it was (`dragPreviewTile`). */
    readonly dragging?: boolean
    /** Where the drag would land on this card, which draws the line on that edge (`RowDrags.edge`). */
    readonly dropEdge?: DropEdge | undefined
    /** Alt+arrow on any button of the card: one place earlier (`-1`) or later (`1`), the focus staying on that button. */
    readonly onMove?: (step: number) => M
    /**
     * Its own "Updated …" line: the cards say it once in their foot, and a card only when its reading lags (default on).
     * A card that reads amounts (Mistral's credit in EUR) always says it: an amount nobody spent from stays flat, and only
     * its age tells a live reading from a stale one (owner 2026-12-17).
     */
    readonly updated?: boolean
  },
) => {
  const each = input.chip
  const onMenu = input.onMenu
  // `Limit reached` and the red border claim the whole account is out, so they read only once every lane the provider
  // bills is spent. A reading that spends one lane (`API credit`) names that lane instead: the Vibe allowance beside it
  // still answers, and painting the account blocked hid exactly that (owner, 2026-12-20).
  const full = each.exhausted || QuotaLanes.spentEverywhere({ windows: each.windows }, input.now)
  const lanes = full ? [] : each.windows.filter(window => QuotaSummary.isSpent(window, input.now) && QuotaLanes.lanesOf(window).length > 0)
  const card = h.article
    .key(each.id)
    .class(classes(styles.card, dragPreviewTile))
    // The drag's row (`DragRows`): carried it fades, and the row its landing names draws the line on one edge.
    .attr('data-account-card', each.id)
    .attr('data-dragging', input.dragging === true ? '' : undefined)
    .attr('data-drop-edge', input.dropEdge)
    // A card that can be dragged: its grip takes the icon's place on hover (`styles.card`).
    .attr('data-movable', input.grip === true ? '' : undefined)
    .attr('data-limit', full && each.enabled ? '' : undefined)
    .attr('data-disabled', each.enabled ? undefined : '')
    // Alt+arrows move the card while any of its buttons has the focus; the name field keeps its own keys.
    .on(
      'keydown',
      ({ key, alt, editable }) => {
        if (!alt || editable || input.onMove === undefined) return undefined
        const step = moves.get(key)
        return step === undefined ? undefined : input.onMove(step)
      },
      { preventDefault: true },
    )
    .children(
      // The switch ends the name's line, as a list of integrations toggles each row in place: no row of its own.
      h.div.class(styles.cardHead).children(
        ...(input.grip === true
          ? [
              h.span
                .class(classes(rowGrip, styles.cardGrip))
                .attr('data-account-grip', each.id)
                .attr('data-tip', 'Drag to reorder')
                .attr('aria-hidden', 'true')
                .children(h.span.class(gripGlyph)),
            ]
          : []),
        chipMark(h, each),
        ...(input.rename === undefined ? [h.p.class(styles.cardName).attr('data-part', 'account-card-name').children(each.name)] : [input.rename]),
        ...(each.plan === null
          ? []
          : [
              h.span
                .class(styles.plan)
                .attr('data-part', 'account-plan')
                .attr('data-tip', `Subscription plan: ${planLabel(each.plan)}`)
                .children(planLabel(each.plan)),
            ]),
        ...(full && each.enabled ? [h.span.class(styles.badge).attr('data-part', 'account-limit').children('Limit reached')] : []),
        ...(!full && each.enabled
          ? lanes.map(window =>
              h.span
                .key(`${window.id}-limit`)
                .class(styles.badge)
                .attr('data-part', 'account-limit-lane')
                .attr('data-lane', window.id)
                .children(`${QuotaWindowView.labelOf(window)} limited`),
            )
          : []),
        ...(onMenu === undefined
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('id', `account-card-menu-${each.id}`)
                .attr('data-account-card-menu', each.id)
                .attr('aria-label', `Actions for ${each.name}`)
                .attr('aria-haspopup', 'menu')
                .attr('aria-expanded', input.menuOpen === true ? 'true' : 'false')
                .attr('aria-keyshortcuts', 'Alt+ArrowUp Alt+ArrowDown Alt+ArrowLeft Alt+ArrowRight')
                .class(styles.cardMenu)
                .on('click', () => onMenu({ x: 0, y: 0 }))
                .children(h.span.class(panelGlyphs.more).attr('aria-hidden', 'true')),
            ]),
        AccountParts.switchControl(h, {
          id: `account-enable-${each.id}`,
          label: each.enabled ? `Disable ${each.name}` : `Enable ${each.name}`,
          checked: each.enabled,
          onToggle: input.onToggleEnabled,
          showLabel: false,
          size: 'small',
        })
          .attr('data-account-enable', each.id)
          .attr('data-tip', each.enabled ? 'On · used for model routing' : 'Off · not used for model routing'),
      ),
      h.div
        .class(styles.cardBody)
        .attr('data-part', 'account-card-body')
        .children(
          ...(each.windows.length === 0
            ? [
                h.div
                  .class(styles.unread)
                  .attr('data-part', 'account-unread')
                  .children(h.p.class(styles.unreadTitle).children(each.signedOut ? 'Sign in again' : 'Quota unavailable'), h.p.children(unreadWords(each))),
              ]
            : each.windows.map(window => QuotaWindowView.row(h, { window, maximums: each.maximums, now: input.now, dense: true }))),
          ...QuotaWindowView.announcement(h, each.announcement, input.now),
          each.maximums !== undefined &&
            h.p
              .class(styles.note)
              .children(each.maximumReason === undefined ? '' : each.maximumReason + ' ', 'Work already running can go slightly past the maximum.'),
          ...(each.extra === null || !each.extra.enabled
            ? []
            : [QuotaWindowView.amountRow(h, { label: 'Extra usage', amount: extraAmount(each.extra), used: extraUsed(each.extra), part: 'account-extra' })]),
          ...(each.rules.length === 0
            ? []
            : [
                h.div.class(styles.rulesBlock).children(
                  h.ul
                    .class(styles.rules)
                    .attr('data-part', 'account-rules')
                    .children(
                      ...each.rules.map(rule =>
                        h.li
                          .key(rule.words)
                          .class(rule.exhausted ? toneText.critical : '')
                          .attr('data-rule', rule.exhausted ? 'exhausted' : 'ok')
                          .children(rule.words),
                      ),
                    ),
                  h.button.attr('type', 'button').attr('data-part', 'account-budgets').class(styles.footLink).on('click', input.onBudgets).children('Budgets'),
                ),
              ]),
          // What uses it now, on one muted line: two loose lines read as two facts of equal weight.
          ...((uses: ReadonlyArray<string>) =>
            uses.length === 0 ? [] : [h.p.class(styles.note).attr('data-part', 'account-uses').children(uses.join(' · '))])([
            ...(each.inUse ? ['In use by this thread'] : []),
            ...(each.movesTo === null ? [] : [movesWords(each.movesTo)]),
            ...(each.working === 0 ? [] : [workingWords(each.working)]),
          ]),
          ...(input.updated === false && !each.windows.some(window => window.used !== undefined)
            ? []
            : [
                h.p
                  .class(styles.note)
                  .attr('data-part', 'account-updated')
                  .children(QuotaWindowView.updated({ checkedAt: each.checkedAt, now: input.now })),
              ]),
        ),
    )

  return onMenu === undefined
    ? card
    : card
        .attr('data-press-menu', '')
        // A press on the grip carries the card at once (`DragRows` reports it), so a finger holding there starts a drag
        // and no menu: only a press that carries nothing opens the card's own.
        .on('contextmenu', ({ x, y }) => (input.dragging === true ? undefined : onMenu({ x, y })), { preventDefault: true })
}

/** The status bar's account card, for the pages and tests that draw one on its own. */
export class QuotaCard {
  static readonly card = quotaCard
}

/** One account's card data: what `QuotaCard.card` draws. */
export type QuotaChip = Chip

/** The save a pending Hide asks for, or null when none waits: shared by the menu settling and the cards closing. */
const pendingHideSave = (model: typeof Model.Type) => {
  if (model.pendingHide === null) return null
  const account = model.pendingHide
  const chip = model.chips.find(each => each.id === account)
  if (chip === undefined) return { fields: { pendingHide: null } as const, command: null }
  const accounts = model.usageHidden.includes(account) ? model.usageHidden : [...model.usageHidden, account]

  return {
    fields: {
      pendingHide: null,
      usageHidden: accounts,
      prefsEdits: model.prefsEdits + 1,
      prefsSaving: model.prefsSaving + 1,
    } as const,
    command: SaveUsageHidden.make({ accounts, undo: { name: chip.name, enabled: chip.enabled, accounts: model.usageHidden } }),
  }
}

/** The "N hidden" line's button: the focus lands there when a Hide applied while the cards stay open. */
const hiddenToggleRef = Html.ref('AccountHiddenToggle', 'button')
const focusHiddenToggle = HtmlCommand.Focus.make({ ref: hiddenToggleRef }).pipe(Command.asNoop)

const StatusDef = Html.component({ name: 'AccountStatus', model: Model, message: Message, events: IslandEvents })

const ticked = Stream.mapEffect(() => Effect.map(Clock.currentTimeMillis, now => Message.Ticked({ now })))

/**
 * A minute is the countdown's grain, while the page is visible. Idle for 5 minutes, a tick that refreshed every minute
 * re-read nothing 4 times in 5 (the readings outlive the plugin's TTLs) yet sent the whole list back each time: a tick
 * now refreshes only once the server's `readDueAt` passed.
 */
export const refreshTicks = PageVisibility.tick('60 seconds').pipe(ticked)

export const AccountStatusNoDeps = StatusDef.make({
  init: $ =>
    $.set({
      chips: [],
      now: 0,
      dueAt: null,
      open: false,
      cardsFor: '',
      tip: '',
      thread: '',
      prefs: defaultPrefs,
      menuFor: '',
      menuOpen: false,
      pending: null,
      pendingToast: false,
      heldCards: [],
      heldBar: [],
      pointerOnBar: false,
      barTouch: false,
      prefsEdits: 0,
      prefsSaving: 0,
      adding: false,
      provider: 'all',
      refreshing: false,
      asked: 0,
      followed: focusedThread.current(),
      hiddenOpen: false,
      usageHidden: [],
      cardMenu: null,
      pendingHide: null,
      checking: '',
      drag: null,
      renaming: null,
      rules: [],
      bar: defaultBar,
      off: defaultOff,
      fit: null,
      overflowOpen: false,
      barId: '',
    }).run(LoadRules.make(), RefreshAccounts.make({ edits: 0 })),
  update: {
    // A read that started before the page's last change was stored answers with the preferences that change replaced.
    Loaded: ($, { chips, now, dueAt, thread, prefs, edits, bar, off, usageHidden }) => {
      const kept = edits === $.model.prefsEdits && $.model.prefsSaving === 0
      return $.evolve({
        chips,
        now,
        dueAt,
        thread,
        prefs: kept ? prefs : $.model.prefs,
        usageHidden: kept ? (usageHidden ?? []) : $.model.usageHidden,
        bar: bar ?? defaultBar,
        off: off ?? defaultOff,
        refreshing: false,
      })
    },
    // The bar measured its own line: the chips past that count fold into "+N".
    Fitted: ($, { shown, of }) => $.evolve({ fit: { shown, of } }),
    ToggledOverflow: ($, { open }) => $.evolve({ overflowOpen: open }),
    FoundBar: ($, { id }) => $.evolve({ barId: id }),
    Resized: ($, { width, height }) => {
      const prefs = { ...$.model.prefs, size: clampSize({ width, height }) }
      return $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1, prefsSaving: $.model.prefsSaving + 1 }).run(SavePrefs.make({ prefs }))
    },
    NudgedSize: ($, { dw, dh }) => {
      const from = $.model.prefs.size ?? defaultSize
      const prefs = { ...$.model.prefs, size: clampSize({ width: from.width + dw, height: from.height + dh }) }
      return $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1, prefsSaving: $.model.prefsSaving + 1 }).run(SavePrefs.make({ prefs }))
    },
    LoadedRules: ($, { rules }) => $.evolve({ rules }),
    ChangedSort: ($, { sort }) => {
      const prefs = { ...$.model.prefs, sort }
      const held = orderIds($.model.chips, prefs, $.model.now)
      return $.evolve({
        prefs,
        heldCards: $.model.open ? held : [],
        heldBar: $.model.pointerOnBar ? held : [],
        prefsEdits: $.model.prefsEdits + 1,
        prefsSaving: $.model.prefsSaving + 1,
      }).run(SavePrefs.make({ prefs, restore: $.model.prefs }))
    },
    EnteredBar: $ => {
      if ($.model.barTouch) return $.evolve({})
      const held = barOrder($.model.chips, $.model.prefs, $.model.now, $.model.heldBar).map(each => each.id)
      return $.evolve({ pointerOnBar: true, heldBar: held })
    },
    LeftBar: $ => $.evolve({ pointerOnBar: false, ...($.model.menuOpen ? {} : { heldBar: [] }) }),
    PressedBar: ($, { touch }) => (touch ? $.evolve({ barTouch: true, pointerOnBar: false, heldBar: [] }) : $.evolve({ barTouch: false })),
    OpenedChipMenu: ($, { account }) => {
      const held = $.model.barTouch ? [] : $.model.heldBar.length > 0 ? $.model.heldBar : orderIds($.model.chips, $.model.prefs, $.model.now)
      return $.evolve({ menuFor: account, menuOpen: true, open: false, tip: '', heldBar: held })
    },
    ToggledChipMenu: ($, { open }) => $.evolve({ menuOpen: open && $.model.menuFor !== '' }),
    PickedChipAction: ($, { value }) => {
      const account = $.model.menuFor
      const closed = $.evolve({ menuOpen: false })
      if (account === '') return closed
      if (value === 'use' || value === 'release')
        return $.model.thread === '' ? closed : closed.run(UseForThread.make({ thread: $.model.thread, account, release: value === 'release' }))
      const bar = barOrder($.model.chips, $.model.prefs, $.model.now, $.model.heldBar)
      const displayed = bar.map(chip => chip.id)
      const visible = displayed.filter(id => !$.model.prefs.hidden.includes(id))
      const prefs = nextPrefs({ chips: $.model.chips, prefs: $.model.prefs, now: $.model.now, value, account, displayed, visible })
      if (prefs === $.model.prefs) return closed
      const switched = (value === 'left' || value === 'right') && $.model.prefs.sort !== 'mine' && prefs.sort === 'mine'
      return $.evolve({ menuOpen: false, pending: prefs, pendingToast: switched })
    },
    // Drawn as the menu settles closed, then written: the read after the write answers with the same preferences.
    SettledChipMenu: ($, { open }) => {
      if (open) return $.evolve({})
      const pending = $.model.pending
      if (pending === null) return $.evolve({ heldBar: $.model.pointerOnBar ? $.model.heldBar : [] })
      const moved = pending.order !== $.model.prefs.order || pending.pinned !== $.model.prefs.pinned || pending.sort !== $.model.prefs.sort
      const nextOrder = moved ? orderIds($.model.chips, pending, $.model.now) : null
      return $.evolve({
        prefs: pending,
        pending: null,
        pendingToast: false,
        prefsEdits: $.model.prefsEdits + 1,
        prefsSaving: $.model.prefsSaving + 1,
        ...(nextOrder === null ? ($.model.open ? {} : { heldCards: [] }) : { heldCards: $.model.open ? nextOrder : [] }),
        heldBar: $.model.pointerOnBar ? (nextOrder ?? $.model.heldBar) : [],
      }).run(
        SavePrefs.make({
          prefs: pending,
          ...(pending.order !== $.model.prefs.order || pending.sort !== $.model.prefs.sort ? { restore: $.model.prefs } : {}),
          ...($.model.pendingToast ? { notice: moveOrderNotice } : {}),
        }),
      )
    },
    // The bar keeps the chips it draws: the next change, or the next reading due, reads again.
    Failed: $ => $.evolve({ refreshing: false, checking: '' }),
    Followed: ($, { thread }) => (thread === $.model.followed ? $ : $.evolve({ followed: thread, asked: $.model.asked + 1 })),
    Refreshed: $ => $.evolve({ asked: $.model.asked + 1, checking: '' }),
    SavedPrefs: $ => $.evolve({ prefsEdits: $.model.prefsEdits + 1, prefsSaving: $.model.prefsSaving - 1, asked: $.model.asked + 1 }),
    Ticked: ($, { now }) =>
      $.model.dueAt !== null && now >= $.model.dueAt ? $.evolve({ now }).run(RefreshAccounts.make({ edits: $.model.prefsEdits })) : $.evolve({ now }),
    LoadedWorking: ($, { working }) =>
      $.evolve({ chips: $.model.chips.map(chip => ({ ...chip, working: working.find(entry => entry.account === chip.id)?.count ?? 0 })) }),
    Clicked: ($, { account }) =>
      $.model.open && $.model.cardsFor === account
        ? $.evolve({ open: false, heldCards: [] })
        : $.evolve({
            open: true,
            cardsFor: account,
            tip: '',
            overflowOpen: false,
            ...($.model.open ? {} : { heldCards: barOrder($.model.chips, $.model.prefs, $.model.now, $.model.heldBar).map(each => each.id) }),
          }).run(RefreshAccounts.make({ edits: $.model.prefsEdits }), LoadRules.make()),
    ClosedCards: $ => {
      const saved = pendingHideSave($.model)
      const closed = $.evolve({
        open: false,
        heldCards: [],
        hiddenOpen: false,
        cardMenu: null,
        pendingHide: null,
        renaming: null,
        ...(saved === null ? {} : saved.fields),
      })
      return saved === null || saved.command === null ? closed : closed.run(saved.command)
    },
    PressedAddAccount: $ => $.evolve({ open: false, heldCards: [], adding: true, tip: '' }),
    ClosedAddAccount: ($, { added }) => $.evolve({ adding: false, asked: added === '' ? $.model.asked : $.model.asked + 1 }),
    Hovered: ($, { account }) => ($.model.open || $.model.menuOpen ? $.evolve({}) : $.evolve({ tip: account })),
    Unhovered: ($, { account }) => ($.model.tip === account ? $.evolve({ tip: '' }) : $.evolve({})),
    ToggledEnabled: ($, { account }) => {
      const enabled = !($.model.chips.find(chip => chip.id === account)?.enabled ?? true)
      return $.evolve({ chips: $.model.chips.map(chip => (chip.id === account ? { ...chip, enabled } : chip)) }).run(SetEnabled.make({ account, enabled }))
    },
    PickedProvider: ($, { provider }) => $.evolve({ provider }),
    PressedRefresh: $ => ($.model.refreshing ? $.evolve({}) : $.evolve({ refreshing: true }).run(RefreshAccounts.make({ edits: $.model.prefsEdits }))),
    PressedSettings: $ => $.evolve({ open: false, heldCards: [] }).emit(IslandEvents.OpenPanel({ kind: 'ai-accounts', params: {} })),
    ToggledHiddenList: $ => $.evolve({ hiddenOpen: !$.model.hiddenOpen }),
    ShowedHidden: ($, { accounts }) => {
      const ids = new Set(accounts)
      const hadPrefs = $.model.prefs.hidden.some(id => ids.has(id))
      const hadUsage = $.model.usageHidden.some(id => ids.has(id))
      if (!hadPrefs && !hadUsage) return $.evolve({})
      const prefs = hadPrefs ? { ...$.model.prefs, hidden: $.model.prefs.hidden.filter(id => !ids.has(id)) } : $.model.prefs
      const usageHidden = hadUsage ? $.model.usageHidden.filter(id => !ids.has(id)) : $.model.usageHidden
      const writes = (hadPrefs ? 1 : 0) + (hadUsage ? 1 : 0)
      return $.evolve({
        prefs,
        usageHidden,
        prefsEdits: $.model.prefsEdits + writes,
        prefsSaving: $.model.prefsSaving + writes,
      }).run(...(hadPrefs ? [SavePrefs.make({ prefs })] : []), ...(hadUsage ? [SaveUsageHidden.make({ accounts: usageHidden, undo: null })] : []))
    },
    OpenedCardMenu: ($, { account, x, y }) => {
      const saved = pendingHideSave($.model)
      const opened = $.evolve({ cardMenu: { account, x, y, open: true }, ...(saved === null ? {} : saved.fields) })
      return saved === null || saved.command === null ? opened : opened.run(saved.command)
    },
    ClosedCardMenu: $ => ($.model.cardMenu === null ? $.evolve({}) : $.evolve({ cardMenu: { ...$.model.cardMenu, open: false } })),
    PickedCardMenu: ($, { value }) => {
      const menu = $.model.cardMenu
      const account = menu?.account ?? ''
      const chip = $.model.chips.find(each => each.id === account)
      const closed = menu === null ? $.evolve({ cardMenu: null }) : $.evolve({ cardMenu: { ...menu, open: false } })
      if (account === '' || chip === undefined) return closed
      if (value === 'hide') return closed.evolve({ pendingHide: account })
      if (value === 'check') return closed.evolve({ checking: account }).run(CheckAccount.make({ account }))
      if (value === 'usage')
        return closed.evolve({ open: false, heldCards: [], hiddenOpen: false }).emit(IslandEvents.OpenPanel({ kind: 'usage', params: { account } }))
      if (value === 'copy-command' || value === 'copy-folder') {
        const copied = AccountMenu.copyOf({ value, launchCommand: chip.launchCommand, profileDir: chip.profileDir, host: chip.host })
        if (copied === null) return closed
        return closed.run(CopyCardText.make(copied))
      }
      if (value === 'rename') return closed.evolve({ renaming: { account, draft: chip.name } })
      if (value === 'earlier' || value === 'later') {
        const step = value === 'earlier' ? -1 : 1
        const other = stepTargetOf($.model, account, step)
        if (other === null) return closed
        const move = cardMoveOf($.model, account, { target: other, edge: step < 0 ? 'before' : 'after' })
        return move === null ? closed : closed.evolve(move.fields).run(move.command)
      }
      if (value === 'remove')
        return closed.evolve({ open: false, heldCards: [], hiddenOpen: false, renaming: null }).run(RemoveAccount.make({ account, name: chip.name }))
      return closed
    },
    // Drawn as the menu settles closed, then hidden: Hide takes away the card the menu hangs from.
    SettledCardMenu: ($, { open }) => {
      if (open) return $.evolve({})
      const saved = pendingHideSave($.model)
      const closed = $.evolve({ cardMenu: null, ...(saved === null ? {} : saved.fields) })
      return saved === null || saved.command === null ? closed : closed.run(saved.command, focusHiddenToggle)
    },
    Dragged: ($, { drag }) => {
      if (drag._tag === 'Over') return $.evolve({ drag: { id: drag.id, index: drag.index } })
      if (drag._tag === 'Cancel') return $.evolve({ drag: null })
      const move = cardMoveOf($.model, drag.id, dragLandingOf($.model, drag.id, drag.index))
      return move === null ? $.evolve({ drag: null }) : $.evolve(move.fields).run(move.command)
    },
    MovedCard: ($, { account, step }) => {
      const way = step < 0 ? -1 : 1
      const other = stepTargetOf($.model, account, way)
      const move = other === null ? null : cardMoveOf($.model, account, { target: other, edge: way < 0 ? 'before' : 'after' })
      return move === null ? $.evolve({}) : $.evolve(move.fields).run(move.command)
    },
    // The server refused the order: the cards and the bar draw the order they had, and the toast said why (the command).
    OrderRefused: ($, { prefs }) =>
      $.evolve({ prefs, prefsEdits: $.model.prefsEdits + 1, prefsSaving: $.model.prefsSaving - 1, heldCards: [], heldBar: [], drag: null }),
    TypedRename: ($, { value }) => ($.model.renaming === null ? $.evolve({}) : $.evolve({ renaming: { ...$.model.renaming, draft: value } })),
    CancelledRename: $ => $.evolve({ renaming: null }),
    SubmittedRename: $ => {
      const renaming = $.model.renaming
      if (renaming === null) return $.evolve({})
      const name = renaming.draft.trim()
      const chip = $.model.chips.find(each => each.id === renaming.account)
      if (name === '' || chip === undefined || name === chip.name) return $.evolve({ renaming: null })
      return $.evolve({ renaming: null }).run(RenameAccount.make({ account: renaming.account, displayName: name }))
    },
    Copied: $ => $.evolve({}),
    PressedBudgets: $ => $.evolve({ open: false, heldCards: [] }).emit(IslandEvents.RunCommand({ command: 'panel.open', input: { kind: 'budgets' } })),
  },
  subscriptions: ({ model }) => [
    Subscription.make('tick', refreshTicks),
    // Back from a terminal or another app (a sign-in finished there): the refresh reads a watched sign-in at once.
    Subscription.make('shown', pageShown.pipe(ticked)),
    Subscription.make(
      'focused',
      Stream.unwrap(FocusedThread.use(focused => Effect.succeed(focused.changes.pipe(Stream.map(thread => Message.Followed({ thread })))))),
    ),
    // A preference written by this page asks once the write answered, so the edits counted here are the written ones.
    Subscription.make('accounts', [model.asked] as const, () => liveChips(model.prefsEdits)),
    Subscription.make('working', workingRead),
  ],
  view: (h, model) => {
    const sorted = AccountOrder.sorted({ accounts: model.chips, prefs: model.prefs, now: model.now })
    const ordered = keepHeldOrder(sorted, model.heldBar)
    const shown = ordered.filter(chip => !model.prefs.hidden.includes(chip.id))
    const hiddenCount = ordered.length - shown.length
    if (ordered.length === 0) return h.span([])
    // `ai-accounts.statusBar`: an account whose quota the bar cannot name (nothing read yet, a CLI that reports no
    // usage, a reading whose windows all reset since) takes none of the few chip places the one line has.
    const named = model.bar === 'all' ? shown : shown.filter(each => QuotaSummary.hasKnownQuota(quotaOf(each), model.now))
    // `ai-accounts.statusBarOff`: a row of "CO off" chips names nothing that can run; the cards keep their switch.
    const listed = model.off === 'show' ? named : named.filter(each => each.enabled)
    // The chips the bar's one line takes (`FitChips`); before it measured a list of this length nothing folds.
    const drawn = model.fit?.of === listed.length ? listed.slice(0, model.fit.shown) : listed
    const folded = listed.slice(drawn.length)
    const overflowWords = folded.length === 1 ? '1 more account, no room in the bar' : `${folded.length} more accounts, no room in the bar`
    const mark = (each: Chip) => chipMark(h, each)
    const shortNames = shortNamesOf(model.chips)
    const chipLabel = (each: Chip) => (model.prefs.shortNames ? (shortNames.get(each.id) ?? '') : each.name)
    const chipKeys = listed.map(each => {
      const { words, reset, metered } = QuotaSummary.segment(quotaOf(each), model.now)
      const key = JSON.stringify([model.prefs.shortNames, chipLabel(each), each.kind, each.inUse, each.working, words, reset, metered])
      return { id: each.id, key }
    })
    const tipLines = (each: Chip) => [
      h.span.class(styles.tipName).children(each.name),
      ...(each.enabled ? [] : [h.span.children('Off · not used for model routing')]),
      ...(each.windows.length === 0
        ? [h.span.children(unreadWords(each))]
        : each.windows.map(window => h.span.key(window.id).attr('data-tip-window', window.id).children(QuotaSummary.windowLine(window, model.now)))),
      ...(each.maximums === undefined
        ? []
        : [
            h.span.children(each.maximumReason === undefined ? '' : each.maximumReason + ' ', 'Work already running can go slightly past the maximum.'),
            h.span.children(QuotaWindowView.updated({ checkedAt: each.checkedAt, now: model.now })),
          ]),
      ...(each.extra === null || !each.extra.enabled ? [] : [h.span.children(`Extra usage: ${extraAmount(each.extra)}`)]),
      ...(each.inUse ? [h.span.children('In use by this thread')] : []),
      ...(each.movesTo === null ? [] : [h.span.children(movesWords(each.movesTo))]),
      ...(each.working === 0 ? [] : [h.span.children(workingWords(each.working))]),
    ]
    const chip = (each: Chip) => {
      const segment = QuotaSummary.segment(quotaOf(each), model.now)
      return Tooltip(h, {
        key: `tip-${each.id}`,
        props: {
          open: model.tip === each.id && !model.open && !model.menuOpen,
          side: 'top',
          align: 'start',
          sideOffset: 6,
          delay: 300,
          describesTrigger: true,
          collisionPadding: 8,
        },
        onEmit: {
          RequestedOpen: () => Message.Hovered({ account: each.id }),
          RequestedClose: () => Message.Unhovered({ account: each.id }),
        },
        view: tip =>
          h.span
            .key(each.id)
            .class(styles.slot)
            .children(
              // The chip is the chip menu's trigger (ui-kit's `MenuTrigger`): a press opens the cards, and the menu,
              // opened by a right click (the Menu key and Shift+F10 send one too), hangs from the chip it was opened on.
              tip
                .trigger(
                  MenuTrigger(h, {
                    element: h.button
                      .attr('type', 'button')
                      .attr('id', chipId(each.id))
                      .attr('data-account-chip', each.id)
                      .attr('data-in-use', each.inUse ? '' : undefined)
                      .attr('data-off', each.enabled ? undefined : '')
                      .attr('data-tone', segment.tone)
                      .attr('data-pinned', model.prefs.pinned.includes(each.id) ? '' : undefined)
                      .attr('aria-label', each.name)
                      .attr('aria-expanded', model.open && model.cardsFor === each.id ? 'true' : 'false')
                      .class(styles.chip)
                      .on('contextmenu', Message.OpenedChipMenu({ account: each.id }), { preventDefault: true }),
                    props: { open: model.menuOpen && model.menuFor === each.id, popupId: 'account-chip-menu' },
                    onPress: Message.Clicked({ account: each.id }),
                  }),
                )
                .children(
                  mark(each),
                  h.span.class(model.prefs.shortNames ? styles.name : styles.longName).children(chipLabel(each)),
                  // No known percentage, no meter: a mark and a word, never an empty bar that reads as a spent account.
                  ...(segment.metered
                    ? [
                        h.span
                          .class(styles.meter)
                          .attr('data-part', 'account-meter')
                          .attr('aria-hidden', 'true')
                          .children(h.span.class(styles.fill, toneFill[segment.tone]).style({ width: `${segment.fill}%` })),
                      ]
                    : []),
                  h.span.class(toneText[segment.tone]).attr('data-part', 'account-words').children(segment.words),
                  ...(segment.reset === null ? [] : [h.span.class(styles.reset).attr('data-part', 'account-reset').children(`· ${segment.reset}`)]),
                  ...(each.working === 0
                    ? []
                    : [
                        h.span
                          .class(styles.working)
                          .attr('data-part', 'account-working')
                          .attr('aria-label', workingWords(each.working))
                          .children(`${each.working}`),
                      ]),
                ),
              tip.positioner(h.div.class(styles.floating)).children(
                tip
                  .popup(h.div.class(styles.tip))
                  .attr('data-part', 'account-tip')
                  .attr('data-account-tip', each.id)
                  .children(...tipLines(each)),
              ),
            ),
      })
    }
    const target = model.chips.find(chip => chip.id === model.menuFor)
    const at = shown.findIndex(chip => chip.id === model.menuFor)
    const placementOf = (chip: Chip) => ({
      pinned: model.prefs.pinned.includes(chip.id),
      group: AccountOrder.groupOf(chip, model.now),
    })
    const canMoveTo = (from: Chip | undefined, to: Chip | undefined) =>
      from !== undefined && to !== undefined && AccountOrder.canMove(placementOf(from), placementOf(to))
    const entries = [
      ...(target === undefined || model.thread === ''
        ? []
        : [
            target.chosen
              ? { value: 'release', label: 'Stop using it for this thread', disabled: false }
              : { value: 'use', label: 'Use this account for this thread', disabled: !target.enabled },
          ]),
      model.prefs.pinned.includes(model.menuFor) ? { value: 'unpin', label: 'Unpin from the status bar' } : { value: 'pin', label: 'Pin to the status bar' },
      { value: 'left', label: 'Move left', disabled: at <= 0 || !canMoveTo(target, shown[at - 1]) },
      { value: 'right', label: 'Move right', disabled: at === -1 || at >= shown.length - 1 || !canMoveTo(target, shown[at + 1]) },
      { value: 'hide', label: `Hide ${target?.name ?? 'this account'}` },
      { value: 'show-hidden', label: `Show all hidden (${hiddenCount})`, disabled: hiddenCount === 0 },
      { value: 'short-names', label: model.prefs.shortNames ? 'Hide short names' : 'Show short names' },
      ...(model.prefs.sort === 'mine'
        ? [{ value: 'sort', label: 'Sort by most left' }]
        : model.prefs.order.length > 0
          ? [{ value: 'mine', label: 'Use my order' }]
          : []),
    ]
    const menu = Menu(h, {
      key: 'chip-menu',
      props: {
        open: model.menuOpen,
        id: 'account-chip-menu',
        triggerId: model.menuFor === '' ? null : chipId(model.menuFor),
        side: 'top',
        align: 'start',
        items: entries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled === true })),
      },
      onEmit: {
        Picked: ({ value }) => Message.PickedChipAction({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: ({ open }) => Message.SettledChipMenu({ open }),
        RequestedOpen: () => Message.ToggledChipMenu({ open: true }),
        RequestedClose: () => Message.ToggledChipMenu({ open: false }),
      },
      view: parts =>
        h.div
          .class(styles.row)
          .attr('id', rowId)
          .attr('data-part', 'account-status')
          .attr('data-chips', JSON.stringify(chipKeys))
          .on('mouseenter', Message.EnteredBar())
          .on('mouseleave', Message.LeftBar())
          .on('pointerdown', ({ pointerType }) => Message.PressedBar({ touch: pointerType === 'touch' }))
          .children(
            ...drawn.map(chip),
            // The chips the one line has no room for: one "+N" chip names them, and its popover lists them.
            ...(folded.length === 0
              ? []
              : [
                  h.button
                    .attr('type', 'button')
                    .attr('id', overflowId)
                    .attr('data-part', 'account-overflow')
                    .attr('aria-haspopup', 'dialog')
                    .attr('aria-expanded', String(model.overflowOpen))
                    .attr('aria-label', overflowWords)
                    .attr('data-tip', overflowWords)
                    .attr('data-tip-side', 'top')
                    .class(styles.chip)
                    .on('click', Message.ToggledOverflow({ open: !model.overflowOpen }))
                    .children(`+${folded.length}`),
                ]),
            // Every chip hidden: one quiet button brings them back, so the bar never loses its way to them.
            ...(shown.length === 0
              ? [
                  h.button
                    .attr('type', 'button')
                    .class(styles.chip)
                    .attr('data-part', 'account-hidden')
                    .on('click', Message.PickedChipAction({ value: 'show-hidden' }))
                    .children(`${hiddenCount} hidden`),
                ]
              : []),
            parts.positioner(h.div.class(styles.floating)).children(
              parts
                .popup(h.div.class(styles.menuPopup))
                .attr('aria-label', target === undefined ? 'Account chip' : `${target.name} chip`)
                .children(
                  ...entries.map(entry =>
                    parts.item({ element: h.div, value: entry.value }).class(styles.menuEntry).attr('data-chip-action', entry.value).children(entry.label),
                  ),
                ),
            ),
          ),
    })
    // The cards (dshfiles' UsageOverview): the provider filter only narrows the shared order; the accounts the person
    // hid fold into "N hidden".
    const providers = accountKinds.filter(kind => model.chips.some(chip => chip.kind === kind))
    const activeProvider = model.provider !== 'all' && !providers.some(kind => kind === model.provider) ? 'all' : model.provider
    const cardsOrdered = keepHeldOrder(sorted, model.heldCards)
    const inProvider = cardsOrdered.filter(chip => activeProvider === 'all' || chip.kind === activeProvider)
    const hiddenByPerson = (chip: Chip) => model.prefs.hidden.includes(chip.id) || model.usageHidden.includes(chip.id)
    const shownCards = drawnCardsOf(model)
    const hiddenCards = inProvider.filter(hiddenByPerson)
    const hiddenInUse = hiddenCards.filter(each => each.inUse).length
    const hiddenWords = `${hiddenCards.length} hidden${hiddenInUse === 0 ? '' : ` · ${hiddenInUse} used by this thread`}`
    // One "Updated …" for the cards, from the newest reading; a card whose reading lags it by more than a refresh says
    // its own (Opus, council r1: every card repeated the same line), and so does one older than an hour (owner 2026-12-24).
    const newest = Math.max(0, ...shownCards.map(each => each.checkedAt ?? 0))
    // The drag: the card carried and the row its landing line sits on, both among the cards as drawn.
    const drag = model.drag
    const draggedAt = drag === null ? -1 : shownCards.findIndex(chip => chip.id === drag.id)
    // The line's edge for the card at a drawn index (`RowDrags.edge`), no line while no drag runs.
    const dropEdgeAt = drag === null || draggedAt === -1 ? undefined : (row: number) => RowDrags.edge({ from: draggedAt, over: drag.index, row })
    const lags = (each: Chip) => each.checkedAt !== null && (newest - each.checkedAt > lagAllowance || model.now - each.checkedAt > oldReading)
    const hiddenToggle = h.button
      .attr('type', 'button')
      .ref(hiddenToggleRef)
      .attr('aria-expanded', String(model.hiddenOpen))
      .class(styles.hiddenToggle)
      .on('click', Message.ToggledHiddenList())
      .children(h.span.children(hiddenWords), h.span.class(panelGlyphs.chevronDown, styles.chevron).attr('aria-hidden', 'true'))
    const sortSwitch: { readonly sort: 'most-left' | 'mine'; readonly label: string } | undefined =
      model.prefs.sort === 'mine'
        ? { sort: 'most-left', label: 'Most left first' }
        : model.prefs.order.length > 0
          ? { sort: 'mine', label: 'Use my order' }
          : undefined
    const sortLine = h.div
      .class(styles.sortRow)
      .attr('data-part', 'account-sort')
      .attr('aria-live', 'polite')
      .children(
        h.span.class(styles.sortLabel).children(model.prefs.sort === 'mine' ? 'My order' : 'Most left first'),
        ...(sortSwitch === undefined
          ? []
          : [
              h.button
                .attr('type', 'button')
                .class(styles.sortButton)
                .on('click', Message.ChangedSort({ sort: sortSwitch.sort }))
                .children(sortSwitch.label),
            ]),
      )
    // The card's account menu, drawn inside the cards popover so the focus stays there and the cards stay open.
    const cardMenuAt = model.cardMenu
    const cardMenuChip = cardMenuAt === null ? undefined : model.chips.find(each => each.id === cardMenuAt.account)
    const cardMenuEntries = cardMenuEntriesOf(cardMenuChip, model.checking, {
      earlier: cardMenuAt !== null && stepTargetOf(model, cardMenuAt.account, -1) !== null,
      later: cardMenuAt !== null && stepTargetOf(model, cardMenuAt.account, 1) !== null,
    })
    const anchorProps =
      cardMenuAt === null
        ? {}
        : cardMenuAt.x === 0 && cardMenuAt.y === 0
          ? { anchor: `account-card-menu-${cardMenuAt.account}` }
          : { anchor: { x: cardMenuAt.x, y: cardMenuAt.y, width: 0, height: 0 } }
    const cardMenu = Menu(h, {
      key: 'account-card-menu',
      props: {
        open: cardMenuAt?.open === true,
        id: 'account-card-menu',
        triggerId: cardMenuAt === null ? null : `account-card-menu-${cardMenuAt.account}`,
        ...anchorProps,
        items: cardMenuEntries.map(entry => ({ value: entry.value, label: entry.label, disabled: entry.disabled === true })),
        side: 'bottom',
        align: 'end',
      },
      onEmit: {
        Picked: ({ value }) => Message.PickedCardMenu({ value }),
        Highlighted: () => undefined,
        RequestedQuery: () => undefined,
        Settled: ({ open }) => Message.SettledCardMenu({ open }),
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.ClosedCardMenu(),
      },
      view: parts =>
        parts.positioner(h.div.class(headerChip.positioner)).children(
          parts
            .popup(h.div.class(headerChip.popup))
            .attr('data-account-card-menu-for', cardMenuAt?.account ?? '')
            .children(...AccountMenu.rows(h, parts, cardMenuEntries)),
        ),
    })
    // The account cards: a popover in the top layer, against the row as DSH's opens against its strip.
    const cards = Popover(h, {
      key: 'account-cards',
      props: {
        open: model.open,
        id: 'account-cards',
        triggerId: model.cardsFor === '' ? null : chipId(model.cardsFor),
        // DSH's cards open from the bar's left end, whichever chip was pressed; outside a bar, from the chips' row.
        anchor: model.barId === '' ? rowId : model.barId,
        side: 'top',
        align: 'start',
        sideOffset: 6,
        alignOffset: model.barId === '' ? 0 : 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => undefined,
        // Escape closes an open card menu first (the popover takes the key while the focus is not yet in the menu); the cards close on the next Escape or an outside press.
        RequestedClose: ({ reason }) => (reason === 'escape-key' && model.cardMenu?.open === true ? Message.ClosedCardMenu() : Message.ClosedCards()),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog.class(styles.floating))
        return h.span.onMount(FindBar({}).pipe(Mount.map(id => Message.FoundBar({ id })))).children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  popover.positioner(h.div.class(styles.floating)).children(
                    popover
                      .popup(h.div.class(styles.popover))
                      .attr('aria-label', 'AI account usage')
                      .attr('data-part', 'account-cards')
                      .style(
                        model.prefs.size === undefined
                          ? {}
                          : {
                              width: `min(${model.prefs.size.width}px, calc(100vw - 16px))`,
                              height: `min(${model.prefs.size.height}px, calc(100vh - 56px))`,
                              maxHeight: 'var(--available-height, none)',
                            },
                      )
                      .children(
                        h.button
                          .attr('type', 'button')
                          .attr('aria-label', 'Resize the account cards')
                          .attr('data-tip', 'Drag to resize · arrow keys')
                          .attr('data-part', 'account-cards-grip')
                          .class(styles.grip)
                          .onMount(ResizeCards({}).pipe(Mount.map(size => Message.Resized(size))))
                          .on('keydown', ({ key }) => {
                            const step = nudges.get(key)
                            return step === undefined ? undefined : Message.NudgedSize(step)
                          }),
                        h.div.class(styles.cardsHead).children(
                          h.div.class(styles.providers).children(
                            PanelParts.segmented(h, {
                              label: 'Provider',
                              value: activeProvider,
                              options: [
                                { value: 'all', label: 'All' },
                                ...providers.map(provider => ({
                                  value: provider,
                                  label: kindNames[provider],
                                  icon: BrandMarks.classes[BrandMarks.of({ kind: provider, provider: null }) ?? 'key'],
                                  tip: kindNames[provider],
                                  labelHidden: 'always' as const,
                                })),
                              ],
                              onPick: provider => Message.PickedProvider({ provider }),
                              marker: 'data-account-provider',
                            }),
                          ),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', model.refreshing ? 'Refreshing usage' : 'Refresh usage')
                            .attr('data-tip', 'Refresh usage')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-refresh')
                            .attr('aria-busy', model.refreshing ? 'true' : undefined)
                            .class(styles.addButton)
                            .on('click', Message.PressedRefresh())
                            .children(
                              model.refreshing
                                ? h.span.class(styles.refreshing).attr('aria-hidden', 'true')
                                : h.span.class(panelGlyphs.refresh, styles.toolGlyph).attr('aria-hidden', 'true'),
                            ),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', 'Add account')
                            .attr('aria-haspopup', 'dialog')
                            .attr('data-tip', 'Add account')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-add')
                            .class(styles.addButton)
                            .on('click', Message.PressedAddAccount())
                            .children(h.span.class(panelGlyphs.plus, styles.toolGlyph).attr('aria-hidden', 'true')),
                          h.button
                            .attr('type', 'button')
                            .attr('aria-label', 'AI account settings')
                            .attr('data-tip', 'AI account settings')
                            .attr('data-tip-side', 'bottom')
                            .attr('data-part', 'account-settings')
                            .class(styles.addButton)
                            .on('click', Message.PressedSettings())
                            .children(h.span.class(panelGlyphs.settings, styles.toolGlyph).attr('aria-hidden', 'true')),
                        ),
                        h.div
                          .class(styles.cardsGrid)
                          .attr('data-part', 'account-cards-grid')
                          .onMount(DragRows({ row: 'data-account-card', grip: 'data-account-grip' }).pipe(Mount.map(each => Message.Dragged({ drag: each }))))
                          .children(
                            ...(shownCards.length === 0
                              ? [
                                  h.p
                                    .class(styles.emptyCards)
                                    .children(hiddenCards.length === 0 ? 'No saved account for this provider.' : 'No account to show.'),
                                ]
                              : shownCards.map((each, index) =>
                                  quotaCard(h, {
                                    chip: {
                                      ...each,
                                      rules: model.rules
                                        .filter(rule => rule.account === each.id)
                                        .map(rule => ({ words: rule.words, exhausted: rule.exhausted })),
                                    },
                                    now: model.now,
                                    onToggleEnabled: Message.ToggledEnabled({ account: each.id }),
                                    onBudgets: Message.PressedBudgets({ account: each.id }),
                                    onMenu: at => Message.OpenedCardMenu({ account: each.id, x: at.x, y: at.y }),
                                    menuOpen: model.cardMenu !== null && model.cardMenu.open && model.cardMenu.account === each.id,
                                    grip: shownCards.length > 1 && shownCards.some(other => other.id !== each.id && maySwap(model, each, other)),
                                    dragging: drag !== null && drag.id === each.id,
                                    dropEdge: dropEdgeAt === undefined ? undefined : dropEdgeAt(index),
                                    onMove: step => Message.MovedCard({ account: each.id, step }),
                                    ...(model.renaming !== null && model.renaming.account === each.id
                                      ? {
                                          rename: h.input
                                            .attr('type', 'text')
                                            .attr('aria-label', 'Display name')
                                            .attr('data-rename', each.id)
                                            .attr('data-final-focus', 'account-card-menu')
                                            .attr('maxlength', '120')
                                            .attr('autofocus', '')
                                            .class(styles.cardRename)
                                            .value(model.renaming.draft)
                                            .on('input', ({ value }) => Message.TypedRename({ value }))
                                            .on(
                                              'keydown',
                                              ({ key, composing }) => {
                                                if (composing) return undefined
                                                if (key === 'Enter') return Message.SubmittedRename()
                                                if (key === 'Escape') return Message.CancelledRename()

                                                return undefined
                                              },
                                              { preventDefault: true },
                                            ),
                                        }
                                      : {}),
                                    updated: lags(each),
                                  }),
                                )),
                          ),
                        ...(newest === 0
                          ? []
                          : [
                              h.p
                                .class(styles.cardsFoot)
                                .attr('data-part', 'account-cards-updated')
                                .children(QuotaWindowView.updated({ checkedAt: newest, now: model.now })),
                            ]),
                        h.div
                          .class(styles.hiddenFoot)
                          .attr('data-part', hiddenCards.length === 0 ? 'account-sort-row' : 'account-hidden-list')
                          .children(
                            h.div.class(styles.cardsTailRow).children(...(hiddenCards.length === 0 ? [] : [hiddenToggle]), sortLine),
                            ...(hiddenCards.length === 0 || !model.hiddenOpen
                              ? []
                              : [
                                  h.ul.class(styles.hiddenRows).children(
                                    ...hiddenCards.map(each =>
                                      h.li
                                        .key(each.id)
                                        .class(styles.hiddenRow)
                                        .children(
                                          chipMark(h, each),
                                          h.span.class(styles.hiddenName).children(each.name),
                                          h.button
                                            .attr('type', 'button')
                                            .attr('data-account-show', each.id)
                                            .class(styles.footLink)
                                            .on('click', Message.ShowedHidden({ accounts: [each.id] }))
                                            .children('Show'),
                                        ),
                                    ),
                                    ...(hiddenCards.length >= 2
                                      ? [
                                          h.li
                                            .key('show-all')
                                            .class(styles.hiddenRow)
                                            .children(
                                              h.span.class(styles.hiddenName),
                                              h.button
                                                .attr('type', 'button')
                                                .attr('data-part', 'account-show-all')
                                                .class(styles.footLink)
                                                .on('click', Message.ShowedHidden({ accounts: hiddenCards.map(each => each.id) }))
                                                .children('Show all'),
                                            ),
                                        ]
                                      : []),
                                  ),
                                ]),
                          ),
                        cardMenu,
                      ),
                  ),
                ),
              ]),
        )
      },
    })
    // The "+N" chip's list: the accounts the bar's one line had no room for, each with the words its chip carries.
    const overflowList = Popover(h, {
      key: 'account-overflow',
      props: {
        open: model.overflowOpen && folded.length > 0,
        id: 'account-overflow-list',
        triggerId: overflowId,
        anchor: overflowId,
        side: 'top',
        align: 'end',
        sideOffset: 6,
        collisionPadding: 8,
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: () => Message.ToggledOverflow({ open: false }),
        Settled: () => undefined,
      },
      view: popover => {
        const portal = popover.portal(h.dialog.class(styles.floating))
        return h.span.children(
          ...(portal === undefined
            ? []
            : [
                portal.children(
                  popover.positioner(h.div.class(styles.floating)).children(
                    popover
                      .popup(h.div.class(styles.menuPopup))
                      .attr('aria-label', 'More accounts')
                      .attr('data-part', 'account-overflow-list')
                      .children(
                        h.p.class(styles.overflowNote).attr('data-part', 'account-overflow-note').children('No room in the bar'),
                        ...folded.map(each => {
                          const segment = QuotaSummary.segment(quotaOf(each), model.now)
                          return h.div
                            .key(each.id)
                            .class(styles.overflowRow)
                            .attr('data-account-overflow-row', each.id)
                            .children(
                              chipMark(h, each),
                              h.span.class(styles.overflowName).children(each.name),
                              h.span.class(styles.overflowWords, segment.tone === 'ok' ? '' : toneText[segment.tone]).children(segment.words),
                            )
                        }),
                      ),
                  ),
                ),
              ]),
        )
      },
    })
    return (
      h.div
        .class(styles.wrap)
        // The element `FitChips` sizes to every chip, folded ones too: the bar lets the item that holds it give its room
        // first, so the accounts fold rather than take a pixel from each neighbour (`chrome.ts`, `data-gives-way`).
        .attr('data-gives-way', listed.length === 0 ? undefined : '')
        .onMount(FitChips({}).pipe(Mount.map(fit => Message.Fitted(fit))))
        .children(
          menu,
          cards,
          overflowList,
          model.adding &&
            AddAccountChild(h, {
              key: 'add-account',
              props: { scope: 'account-status-add' },
              onEmit: event => Message.ClosedAddAccount({ added: event.added }),
            }),
        )
    )
  },
})

/** The chips on Effect UI: the read goes through the page's connection. */
// `local`: the reads take this instance's `IslandParams` (its focused thread), never a sibling island's.
export const AccountStatus = AccountStatusNoDeps.pipe(
  Component.provide(
    [
      RefreshAccounts.layer.pipe(Layer.provide(FocusedThread.layer)),
      FocusedThread.layer,
      LoadRules.layer,
      SetEnabled.layer,
      SavePrefs.layer,
      SaveUsageHidden.layer,
      CheckAccount.layer,
      CopyCardText.layer,
      RenameAccount.layer,
      RemoveAccount.layer.pipe(Layer.provide(PageDialog.layer)),
      UseForThread.layer,
    ],
    { local: true },
  ),
)

export { Message as AccountStatusMessage }

export default { component: AccountStatus, events: IslandEvents } satisfies IslandModule
