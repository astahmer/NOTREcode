import { DefaultLabels } from './default-labels.ts'
import { EffectiveModelDefaults, resolveModelDefaults } from '@notrecode/runtime-contracts/model-defaults'
import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { Popover } from '@effect/ui-kit'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { KernelClient } from '@notrecode/web-plugin/client'
import { type ComposerRoute, composerSeat } from '@notrecode/web-plugin/composer-route'
import { Refusal } from '@notrecode/web-plugin/refusal'
import { settingsFix } from '@notrecode/web-plugin/settings-fix'
import { classes, inlineError, truncate } from '@notrecode/web-plugin/design'
import { closeGlyph } from '@notrecode/web-plugin/dialog-chrome'
import { describeError } from '@notrecode/web-plugin/errors'
import { HoverIntent, hoverIntent, LeftAt } from '@notrecode/web-plugin/hover-intent'
import { fleetHostOf } from '@notrecode/web-plugin/fleet-link'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { RevealActiveListRow } from '@notrecode/web-plugin/keyboard-list'
import { providerIcon } from '@notrecode/web-plugin/provider-icon'
import { PhoneLook } from '@notrecode/web-plugin/phone-look'
import { css } from '@notrecode/design/css'
import { Clock, Effect, Option, Schema, Stream } from 'effect'
import { ModelInfo, modelsList } from '../contracts.ts'
import { Efforts, ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import {
  FallbackChains,
  modelsFallbacksGet,
  modelsFallbacksSet,
  modelsRouteGet,
  modelsRouteSet,
  PickedRoute,
  PickerPick as Applied,
} from '../picker-contracts.ts'
import { loadCatalog, readCatalogCache } from './catalog-cache.ts'
import { modelDisplayName, modelShortName } from './model-short-name.ts'
import { AccountView, emptyCatalog, Picker, type PickerAccount, PickerAgent, PickerCatalog, type PickerRow } from './picker-rows.ts'

/**
 * The thread the seat acts on: its id and the composer card it sits on, as the `thread.composer.end` slot hands them over
 * (`IslandParams`), and the agent, model, effort, account and the account's name the composer runs with now, as the page
 * shows them (`composerSeat.shown`, `''` when unknown).
 */
const PickerFacts = Schema.Struct({
  running: Schema.optionalKey(Schema.Struct({ model: Schema.String, provider: Schema.String, effort: Schema.NullOr(Schema.String) })),
  threadId: Schema.String,
  anchor: Schema.String,
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
})
type PickerFacts = typeof PickerFacts.Type

const noRoute: ComposerRoute = { agent: '', model: '', effort: '', account: '', accountName: '' }

const noFacts: PickerFacts = { threadId: '', anchor: '', ...noRoute }

/**
 * A picker for something other than a thread's composer (a backlog item's Start agent): the element it opens against
 * and the route it starts on. Its picks write nothing: each reaches the host as `picker.applied`, which decides what the
 * pick is for. Without a target the picker is the composer seat, reading its thread and card from the slot.
 */
export const PickerTarget = Schema.Struct({
  anchor: Schema.NonEmptyString,
  agent: Schema.String,
  model: Schema.String,
  effort: Schema.String,
  account: Schema.String,
  accountName: Schema.String,
})
export type PickerTarget = typeof PickerTarget.Type

/** What the page shows on the card `anchor` names now. */
const shownOn = (anchor: string): ComposerRoute => composerSeat.shown.current()[anchor] ?? noRoute

const sameRoute = (left: ComposerRoute, right: ComposerRoute) =>
  left.running?.model === right.running?.model &&
  left.running?.provider === right.running?.provider &&
  left.running?.effort === right.running?.effort &&
  left.agent === right.agent &&
  left.model === right.model &&
  left.effort === right.effort &&
  left.account === right.account &&
  left.accountName === right.accountName

/** A Settings section that fixes something, as `page.settings.section` opens it and its button names it. */
const SettingsFixTarget = Schema.Struct({ section: Schema.String, title: Schema.String })
type SettingsFixTarget = typeof SettingsFixTarget.Type

export const PickerMessage = UiSchema.TaggedEnum({
  Defaults: { key: Schema.String, value: EffectiveModelDefaults },
  GotFacts: { facts: PickerFacts },
  /** The chip: the picker opens above the card, or closes. */
  Toggled: {},
  /** The page asked the seat to open or close its picker (`page.picker.open`, `page.overlays.dismiss`). */
  Asked: { open: Schema.Boolean },
  LoadedCatalog: { catalog: PickerCatalog, read: Schema.Boolean },
  CatalogFailed: { message: Schema.String, read: Schema.Boolean },
  Typed: { value: Schema.String },
  PressedKey: { key: Schema.String },
  Picked: { key: Schema.String },
  Hovered: { key: Schema.String },
  /** The mouse left a row; the next three are what its hover intent decides: a row to show, or none it still heads for. */
  LeftRow: { key: Schema.String, at: LeftAt },
  SettledOnRow: { key: Schema.String },
  SettledOffRows: {},
  PickedEffort: { effort: Schema.String },
  /** An account chip: run the shown model on that account (a spent one asks once more first). */
  PickedAccount: { key: Schema.String, account: Schema.String },
  /** A pick: `effort` null keeps the thread's and closes the picker; `account` null takes the row's best account. */
  Ran: { key: Schema.String, effort: Schema.NullOr(Schema.String), account: Schema.NullOr(Schema.String) },
  Dismissed: {},
  Focused: {},
  LoadedDetails: { chains: FallbackChains, startRoute: Schema.NullOr(PickedRoute) },
  /** The thread's route was written (or refused, `error`): a kept pick reaches the page; `close` closes the picker. */
  SavedThreadRoute: { applied: Applied, close: Schema.Boolean, error: Schema.String },
  /** Use for new threads: the shown model, account and effort become what threads with no pick start on. */
  PressedUseForNew: {},
  SavedStartRoute: { startRoute: Schema.NullOr(PickedRoute), error: Schema.String },
  /** Add fallback: the next row picked joins this model's chain instead of becoming the thread's model. */
  ToggledAddFallback: { on: Schema.Boolean },
  RemovedFallback: { model: Schema.String },
  SavedChains: { chains: FallbackChains, error: Schema.String },
  /** The empty list's button: open the Settings section a plugin declares fixes a picker with nothing to run. */
  PressedFix: { section: Schema.String },
  GotFix: { fix: Schema.NullOr(SettingsFixTarget) },
})

const PickerModel = Schema.Struct({
  defaults: Schema.optionalKey(Schema.Struct({ key: Schema.String, value: EffectiveModelDefaults })),
  facts: PickerFacts,
  /** Whether the picker is open above the card. */
  open: Schema.Boolean,
  catalog: PickerCatalog,
  /** The CLIs whose model list a person asked to read (`List models…`): the catalog read starts them once. */
  readModels: Schema.Boolean,
  loading: Schema.Boolean,
  catalogError: Schema.String,
  /** The row the keys highlight; empty means the picked one, else the first available one. */
  active: Schema.String,
  /** The row under the mouse, and whether it only crosses it on its way to the shown row's details. */
  hover: HoverIntent,
  reveal: Schema.String,
  query: Schema.String,
  chains: FallbackChains,
  /** The model whose fallback the next pick adds, `''` when a pick chooses the thread's model. */
  addingFallbackTo: Schema.String,
  /** The installation's route: what threads with no pick of their own start on. */
  startRoute: Schema.NullOr(PickedRoute),
  /** True while Use for new threads writes, so a second press does not race the first. */
  savingStart: Schema.Boolean,
  /** True while a pick writes the thread's route, so a second pick does not race the first. */
  savingRoute: Schema.Boolean,
  error: Schema.String,
  /** The Settings section a plugin declares fixes a picker with nothing to run, while one does. */
  fix: Schema.NullOr(SettingsFixTarget),
  /** The spent account whose chip asks "Use anyway?"; `''` while none does. */
  confirmSpent: Schema.String,
})
type PickerModel = typeof PickerModel.Type

const decodeAgents = Schema.decodeUnknownEffect(Schema.Array(PickerAgent))
const decodeAccounts = Schema.decodeUnknownEffect(Schema.Array(AccountView))
const decodeModels = Schema.decodeUnknownEffect(Schema.Array(ModelInfo))
const decodeEffort = Schema.decodeUnknownOption(ReasoningEffort)
const decodeRoute = Schema.decodeUnknownOption(PickedRoute)

/** The thread the slot names, its card, and what the page shows it runs with now; a test mounting it bare gets no thread. */
export class ReadFacts extends Command.Service<ReadFacts>()('models-picker/ReadFacts', { args: {}, success: PickerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* Effect.serviceOption(IslandParams)

      return () =>
        Effect.sync(() =>
          PickerMessage.GotFacts({
            facts: Option.match(params, {
              onNone: () => noFacts,
              onSome: value => ({ threadId: value.threadId ?? '', anchor: value.anchor ?? '', ...shownOn(value.anchor ?? '') }),
            }),
          }),
        )
    }),
  )
}

/** What the page shows on this card, each time it changes: a pick shown, the thread's route read again. */
const watchShown = (input: { readonly threadId: string; readonly anchor: string }) =>
  composerSeat.shown.changes.pipe(
    Stream.map(shown => shown[input.anchor] ?? noRoute),
    Stream.changesWith(sameRoute),
    Stream.map(route => PickerMessage.GotFacts({ facts: { ...input, ...route } })),
  )

/** The last request a seat answered when it mounted, so a seat mounting again never reopens on an answered one. */
const mountAnswered = { count: 0 }

/**
 * The page's requests to this thread's seat. The one waiting when the seat mounts counts once, if it asks this thread to
 * open: `page.thread.open` with `picker` asks before the opened thread's seat is drawn.
 */
const watchRequests = (threadId: string) =>
  composerSeat.requests.changes.pipe(
    Stream.zipWithIndex,
    Stream.filter(([request, index]) => request.threadId === threadId && (index > 0 || (request.open && request.count > mountAnswered.count))),
    Stream.map(([request]) => {
      mountAnswered.count = Math.max(mountAnswered.count, request.count)
      return PickerMessage.Asked({ open: request.open })
    }),
  )

/**
 * Says this card's picker is open for as long as it is, so the page's state reports it as an overlay. Its end says it
 * closed: a seat that leaves the page with its picker open (another thread, another view) never gets to close it.
 */
export const announceOpen = (anchor: string): Stream.Stream<never> =>
  Stream.callback<never>(() =>
    Effect.acquireRelease(
      Effect.sync(() => composerSeat.open.publish(anchor)),
      () =>
        Effect.sync(() => {
          // Another card's picker may have opened meanwhile: its own word stands.
          if (composerSeat.open.current() === anchor) composerSeat.open.publish('')
        }),
    ),
  )

/**
 * The catalog: the agents with the model ids their CLIs last reported (`includeModels`), else the ids AI accounts keeps
 * for them; opening never starts a CLI (owner round 37): a CLI nobody read shows `List models…`, whose pick reads it
 * (`readModels`) once. `read` asks the API providers for their own lists (one bounded request each). A paired server's
 * thread lists that machine's agents, models and accounts, read through the server's link (`web.serverInvoke`).
 */
export class LoadCatalog extends Command.Service<LoadCatalog>()('models-picker/LoadCatalog', {
  args: { host: Schema.String, read: Schema.Boolean, readModels: Schema.Boolean },
  success: PickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ host, read, readModels }) => {
        const there = (operation: string, input: Schema.Json) =>
          host === '' ? client.invokeById(operation, input) : client.invokeById('web.serverInvoke', { server: host, operation, input })
        const agentsInput = readModels ? { includeModels: true, readModels: true } : { includeModels: true }
        return loadCatalog({
          host,
          read,
          readModels,
          load: Effect.all(
            [
              Effect.flatMap(there('agents.list', agentsInput), decodeAgents),
              host === '' ? client.invoke(modelsList, read ? { read } : {}) : Effect.flatMap(there('models.list', {}), decodeModels),
              Effect.flatMap(there('accounts.list', {}), decodeAccounts).pipe(Effect.orElseSucceed((): ReadonlyArray<AccountView> => [])),
              Clock.currentTimeMillis,
            ],
            { concurrency: 'unbounded' },
          ).pipe(
            Effect.map(([agents, models, accounts, now]) => ({
              ok: true as const,
              catalog: { agents, models, accounts: accounts.map(view => Picker.account(view, now)) },
            })),
            Effect.catch(error => Effect.succeed({ ok: false as const, message: describeError(error) })),
          ),
        }).pipe(
          Effect.map(outcome =>
            outcome.ok ? PickerMessage.LoadedCatalog({ catalog: outcome.catalog, read }) : PickerMessage.CatalogFailed({ message: outcome.message, read }),
          ),
        )
      }
    }),
  )
}

/** The fallback chains and what new threads start on, read as it opens. */
export class LoadDetails extends Command.Service<LoadDetails>()('models-picker/LoadDetails', { args: {}, success: PickerMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        Effect.all(
          [
            client.invoke(modelsFallbacksGet, {}).pipe(Effect.orElseSucceed((): FallbackChains => [])),
            client.invoke(modelsRouteGet, { target: { _tag: 'Installation' } }).pipe(Effect.orElseSucceed(() => null)),
          ],
          { concurrency: 2 },
        ).pipe(Effect.map(([chains, startRoute]) => PickerMessage.LoadedDetails({ chains, startRoute })))
    }),
  )
}

/** The thread's own route, written before the page shows it: what the chip says is what the next turn runs on. */
export class SaveThreadRoute extends Command.Service<SaveThreadRoute>()('models-picker/SaveThreadRoute', {
  args: { thread: Schema.String, route: PickedRoute, applied: Applied, close: Schema.Boolean },
  success: PickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ thread, route, applied, close }) =>
        client.invoke(modelsRouteSet, { target: { _tag: 'Thread', thread }, route }).pipe(
          Effect.as(PickerMessage.SavedThreadRoute({ applied, close, error: '' })),
          Effect.catch(error =>
            Effect.succeed(
              PickerMessage.SavedThreadRoute({
                applied,
                close,
                error: `Model selection could not be saved: ${describeError(error)}. Pick it again to keep it for this thread.`,
              }),
            ),
          ),
        )
    }),
  )
}

/**
 * Use for new threads: writes what threads with no pick start on (never `agent-loop.defaultAgent`, plans/09) and shows
 * what the installation now holds; a refused write names the command that does the same.
 */
export class SaveStartRoute extends Command.Service<SaveStartRoute>()('models-picker/SaveStartRoute', {
  args: { route: PickedRoute },
  success: PickerMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const target = { _tag: 'Installation' } as const

      return ({ route }) =>
        client.invoke(modelsRouteSet, { target, route }).pipe(
          Effect.map(startRoute => PickerMessage.SavedStartRoute({ startRoute, error: '' })),
          Effect.catch(() =>
            client.invoke(modelsRouteGet, { target }).pipe(
              Effect.orElseSucceed(() => null),
              Effect.map(startRoute =>
                PickerMessage.SavedStartRoute({
                  startRoute,
                  error: 'New threads could not be set: run `notre config set agent-loop.modelRoute --scope installation` on the host instead.',
                }),
              ),
            ),
          ),
        )
    }),
  )
}

/** Writes the fallback chains as the picker now has them, and shows what was kept. */
export class SaveChains extends Command.Service<SaveChains>()('models-picker/SaveChains', { args: { chains: FallbackChains }, success: PickerMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ chains }) =>
        client.invoke(modelsFallbacksSet, { chains }).pipe(
          Effect.map(kept => PickerMessage.SavedChains({ chains: kept, error: '' })),
          Effect.catch(() =>
            Effect.succeed(PickerMessage.SavedChains({ chains, error: 'The fallbacks could not be saved: run `notre config set models.fallbacks` instead.' })),
          ),
        )
    }),
  )
}

/** The tag an empty picker carries, as the turn that finds no model fails with it. */
const nothingToRun = 'AgentModelMissing'

/**
 * The Settings section a plugin declares fixes an empty picker (`SettingsSection.fixes`), as the page registers its
 * sections: a plugin turned on while the picker is open offers its fix at once.
 */
const watchFix = settingsFix(nothingToRun).pipe(Stream.map(fix => PickerMessage.GotFix({ fix })))

/** `model`'s chain with `fallback` added (once), or removed when `remove`: an emptied chain leaves the setting. */
const withFallback = (input: {
  readonly chains: FallbackChains
  readonly model: string
  readonly fallback: string
  readonly remove: boolean
}): FallbackChains => {
  const own = input.chains.find(chain => chain[0] === input.model) ?? [input.model]
  const rest = own.slice(1).filter(model => model !== input.fallback)
  const next = input.remove ? rest : [...rest, input.fallback]
  const others = input.chains.filter(chain => chain[0] !== input.model)
  return next.length === 0 ? others : [...others, [input.model, ...next]]
}

const styles = {
  /** The seat in the composer row: the picker it opens is positioned on its chip, not on this. */
  seat: css.class({ display: 'contents' }),
  // The agent/model choice reads as a quiet control: an icon and the model's name, a surface only on hover or open.
  seatChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    maxWidth: '200px',
    overflow: 'hidden',
    height: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', '&[aria-expanded="true"]': { backgroundColor: 'bg-active' } },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    phone: {
      height: 'tap',
      maxWidth: '148px',
      minWidth: '96px !important',
      // Beside Stop, Steer and Queue, or plan mode's chip, the row has no room for a name: the mark alone, still 44 px.
      composerFull: { minWidth: '44px !important', width: 'tap', flex: 'none', justifyContent: 'center', paddingInline: 0 },
    },
    touch: {
      minWidth: '96px !important',
      composerBare: {
        minWidth: '44px !important',
        width: 'tap',
        flex: 'none',
        justifyContent: 'center',
        paddingInline: 0,
        '& [data-part="chip-account"], & [data-part="chip-effort"], & [data-part="chip-words"] > i': { display: 'none' },
      },
      composerMark: { minWidth: '44px !important', width: 'tap', flex: 'none', justifyContent: 'center', paddingInline: 0 },
    },
    paneNarrow: { maxWidth: '148px' },
    paneCompact: { maxWidth: '128px' },
    // Without room for `chipWords` beside the mark they wrap to a second line, which the chip's height cuts away: the mark
    // stands alone, never one letter of a name. The strut makes the first line as tall as the chip, so the mark stays centred.
    composerWords: {
      flexWrap: 'wrap',
      rowGap: 0,
      alignContent: 'flex-start',
      justifyContent: 'center',
      minWidth: '32px',
      '&::before': { content: '""', width: 0, height: '32px', marginInlineEnd: '-6px' },
      touch: { '&::before': { height: 'tap' } },
    },
    // In the widest row it gives way down to its mark before the running tool beside it does, whose word is cut only by what is left.
    composerWordsWide: { flexShrink: 1000, minWidth: '28px', paddingInline: 0.75 },
    composerTouchFull: { minWidth: '44px !important', width: 'tap', flex: 'none', justifyContent: 'center', paddingInline: 0 },
    composerPaneSends: { minWidth: '32px', width: '32px', flex: 'none', justifyContent: 'center', paddingInline: 0 },
    composerPaneBare: { minWidth: '32px', width: '32px', flex: 'none', justifyContent: 'center', paddingInline: 0 },
    composerMark: {
      minWidth: '32px',
      width: '32px',
      flex: 'none',
      justifyContent: 'center',
      paddingInline: 0,
      '& [data-part="chip-account"], & [data-part="chip-effort"], & [data-part="chip-words"] > i': { display: 'none' },
    },
  }),
  // Keep the active model readable beside Send. Keep both the provider mark and the picker arrow.
  runningChip: css.class({
    paneCompact: {
      // Outside the message box's row, or in a phone's while neither every send nor plan mode fills it.
      '&:not([data-part="composer-bar"] *)': { minWidth: '104px !important' },
      '[data-phone] [data-part="composer-bar"]:not([data-every-send], :has([data-mode="plan"])) &': { minWidth: '104px !important' },
      paddingInline: 0,
      justifyContent: 'center',
      '& [data-maker]': { width: '14px', height: '14px' },
      '& [data-part="chip-words"] > i': { width: '12px', height: '12px' },
    },
    composerRunning: { minWidth: '104px !important' },
    composerRunningTouch: { minWidth: '104px !important' },
  }),
  fullSeatChip: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    maxWidth: '100%',
    height: '32px',
    paddingInline: 1,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', '&[aria-expanded="true"]': { backgroundColor: 'bg-active' } },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    phone: { height: 'tap' },
  }),
  fullLabel: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg' }),
  fullAccount: css.class({
    flex: '0 10 auto',
    minWidth: 0,
    maxWidth: '16ch',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
  }),
  fullEffort: css.class({ flex: 'none', whiteSpace: 'nowrap' }),
  emptySeatChip: css.class({
    display: 'inline-flex',
    alignItems: 'flex-start',
    gap: 0.75,
    minWidth: 0,
    maxWidth: '100%',
    overflow: 'hidden',
    minHeight: '32px',
    paddingInline: 1,
    paddingBlock: 0.5,
    borderWidth: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'start',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg', '&[aria-expanded="true"]': { backgroundColor: 'bg-active' } },
    '&[aria-expanded="true"]': { backgroundColor: 'bg-active', color: 'fg' },
    phone: { minHeight: 'tap', maxWidth: '100%', minWidth: '96px !important' },
    touch: { minWidth: '96px !important' },
    paneNarrow: { maxWidth: '100%' },
    paneCompact: { maxWidth: '100%' },
  }),
  emptyLabel: css.class({
    minWidth: 0,
    color: 'fg',
    fontSize: 'sm',
    lineHeight: 'snug',
    whiteSpace: 'normal',
    overflowWrap: 'anywhere',
  }),
  // The chip's words: account, name, effort and arrow. In a pane they are one box that asks for a few letters of the
  // name and the arrow, and grows to all of its words; on a phone they are the chip's own children.
  chipWords: css.class({
    display: 'contents',
    composerWords: {
      display: 'inline-flex',
      alignItems: 'center',
      gap: 0.75,
      flexGrow: 1,
      flexShrink: 1,
      flexBasis: '64px',
      minWidth: 0,
      maxWidth: 'max-content',
      height: '32px',
      overflow: 'hidden',
      touch: { flexBasis: '48px', height: 'tap' },
    },
    composerWordsWide: { '&:has([data-part="chip-effort"])': { flexBasis: '112px' } },
    // The mark alone by width: no box of no words beside it.
    touch: { composerBare: { display: 'contents' } },
    composerTouchFull: { display: 'contents' },
    composerPaneSends: { display: 'contents' },
    composerPaneBare: { display: 'contents' },
    composerMark: { display: 'contents' },
  }),
  // A phone's row has room for the chip and the controls beside it (about 110 px on a 390-wide page): the name keeps 40
  // of them, so the chip reads a model instead of collapsing to one letter. The chip keeps a 96 px floor (its mark, cut
  // name and chevron) so the row's 44 px touch rule cannot shrink it below what it draws.
  chipLabel: css.class({
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg',
    paneTight: { display: 'none' },
    phone: {
      minWidth: '40px',
      '&[data-part="chip-label"]': { display: 'inline' },
      // Out of sight, not gone: it is the button's name for a screen reader.
      composerFull: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', clipPath: 'inset(50%)' },
    },
    composerTouchFull: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    composerPaneSends: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', clipPath: 'inset(50%)' },
    composerPaneBare: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', clipPath: 'inset(50%)' },
  }),
  chipChevron: css.class({
    phone: { composerFull: { display: 'none' } },
    composerPane: { display: 'none' },
    composerPaneRunning: { display: 'none' },
    composerBare: { display: 'none' },
    composerTouchFolded: { display: 'none' },
    composerTouchFull: { display: 'none' },
  }),
  chipAccount: css.class({
    // The account gives way before the model's name.
    flex: '0 10 auto',
    minWidth: '2ch',
    maxWidth: '16ch',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-muted',
    // A 148 px chip read `Claude… hai…` (QA 2026-12-12): narrow, the model keeps the room and the tip names the account.
    phone: { display: 'none' },
    paneNarrow: { display: 'none' },
    paneCompact: { display: 'none' },
  }),
  // The short name a tight pane draws instead: whole up to about twelve letters, never cut to one.
  chipShort: css.class({
    display: 'none',
    // The start group's chips give way first (they scroll); inside the chip's 112 px it shrinks to six letters, never one.
    flex: '0 1 auto',
    minWidth: '6ch',
    maxWidth: '12ch',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg',
    paneTight: { display: 'block' },
    phone: { '&[data-part="chip-short"]': { display: 'none' } },
    composerPaneBare: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', clipPath: 'inset(50%)' },
    composerTouchFull: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    composerMark: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' },
    touch: { composerBare: { position: 'absolute', width: '1px', minWidth: '1px', height: '1px', overflow: 'hidden', clipPath: 'inset(50%)' } },
  }),
  chipDisplayName: css.class({ display: 'none', whiteSpace: 'nowrap', color: 'fg' }),
  // Narrow, the model's name keeps the room (`gpt-6.3… · Low`, QA rerun 2026-12-12 N7): the tip and the picker name the effort.
  chipEffort: css.class({
    flex: 'none',
    whiteSpace: 'nowrap',
    phone: { display: 'none' },
    paneNarrow: { display: 'none' },
    paneCompact: { display: 'none' },
    paneTight: { display: 'none' },
  }),
  // A phone dims the page behind the sheet, and a tap on the dimmed page closes it (the popover's outside press). A desktop
  // draws no layer to press: a press on the model chip reaches the chip and closes the picker (owner round 17, r17-img5),
  // and one anywhere else is the kit's outside press.
  layer: css.class({ position: 'fixed', inset: 0, pointerEvents: 'none', phone: { backgroundColor: 'backdrop', pointerEvents: 'auto' } }),
  positioner: css.class({ outline: 'none' }),
  // DSH's two panes side by side: the list on the left, the model under the pointer on the right. In the top layer above
  // its chip, as tall as the room above the chip allows (`--available-height`, the popover's positioning), so a short
  // pane never clips it (owner 2026-12-19: it hangs from the chip, not from the top of the composer card).
  panel: css.class({
    display: 'grid',
    gridTemplateColumns: 'minmax(0, 1.25fr) minmax(0, 1fr)',
    width: 'min(664px, calc(100vw - 32px))',
    height: 'min(520px, var(--available-height, 520px))',
    overflow: 'hidden',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'lg',
    backgroundColor: 'bg-raised',
    boxShadow: 'popover',
    // A phone's picker is a bottom sheet (DSH): the whole width, the list over the details, over the home bar.
    phone: {
      position: 'fixed',
      right: 0,
      left: 0,
      bottom: 0,
      width: 'auto',
      height: 'min(85dvh, 37rem)',
      gridTemplateColumns: 'minmax(0, 1fr)',
      gridTemplateRows: 'minmax(0, 1fr)',
      borderBottomWidth: 0,
      borderBottomLeftRadius: 0,
      borderBottomRightRadius: 0,
      borderTopLeftRadius: 'xl',
      borderTopRightRadius: 'xl',
      $raw: { paddingBottom: 'max(12px, env(safe-area-inset-bottom))' },
    },
  }),
  left: css.class({
    display: 'flex',
    flexDirection: 'column',
    minHeight: 0,
    padding: 0.75,
    borderRightWidth: '1px',
    borderRightStyle: 'solid',
    borderRightColor: 'border',
    phone: { borderRightWidth: 0 },
  }),
  right: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 2,
    minHeight: 0,
    overflowY: 'auto',
    paddingInline: 2,
    paddingBlock: 1.75,
    phone: { borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border', paddingBlock: 1.25, gap: 1.25 },
  }),
  searchRow: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    paddingBottom: 0.75,
    borderBottomWidth: '1px',
    borderBottomStyle: 'solid',
    borderBottomColor: 'border',
  }),
  searchBox: css.class({ position: 'relative', flex: 1, minWidth: 0 }),
  searchIcon: css.class({ position: 'absolute', left: '10px', top: '50%', transform: 'translateY(-50%)', color: 'fg-muted', pointerEvents: 'none' }),
  search: css.class({
    boxSizing: 'border-box',
    width: '100%',
    height: '36px',
    paddingBlock: 0,
    paddingRight: 1.25,
    paddingLeft: 4,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    outline: 'none',
    _focus: { borderColor: 'accent' },
    phone: { height: 'tap', fontSize: 'field' },
  }),
  close: css.class({
    display: 'none',
    minWidth: '44px',
    minHeight: '44px',
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { display: 'inline-flex', alignItems: 'center', justifyContent: 'center' },
  }),
  // The scroll padding keeps a row the keys reach out from under the sticky provider header.
  list: css.class({ minHeight: 0, overflowY: 'auto', scrollPaddingTop: '44px' }),
  // DSH's and Raycast's section headings: one quiet line naming the account and how it pays, kept in view while its
  // rows scroll under it.
  groupHead: css.class({
    position: 'sticky',
    top: 0,
    zIndex: 1,
    backgroundColor: 'bg-raised',
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    margin: 0,
    paddingInline: 1,
    paddingTop: 1.25,
    paddingBottom: 0.5,
    color: 'fg-muted',
    fontSize: 'sm',
  }),
  banner: css.class({
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 1,
    marginTop: 0.75,
    paddingInline: 1,
    paddingBlock: 0.5,
    borderRadius: 'md',
    backgroundColor: 'accent-subtle',
    color: 'accent-ink',
    fontSize: 'sm',
  }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1.25,
    width: '100%',
    minHeight: '38px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    // DSH's highlighted row: a ring as well as the fill, so the keyboard's place reads without colour alone.
    '&[data-active="true"]': { backgroundColor: 'bg-active', outlineWidth: '1px', outlineStyle: 'solid', outlineColor: 'focus', outlineOffset: '-1px' },
    _disabled: { color: 'fg-subtle', cursor: 'default' },
    phone: { minHeight: 'tap' },
  }),
  name: css.class({ flex: 1, minWidth: 0, fontWeight: 'medium' }),
  // The model's name gives way last: the account tag shrinks first.
  rowContent: css.class({ display: 'flex', flexDirection: 'column', minWidth: 0, width: '100%', paddingBlock: 0.5 }),
  rowLine: css.class({ display: 'flex', alignItems: 'center', gap: 1.25, minWidth: 0 }),
  rowDescription: css.class({ fontSize: 'xs', color: 'fg-muted', lineHeight: 'tight' }),
  rowName: css.class({ flex: '1 0 auto', minWidth: 0, maxWidth: '60%', fontWeight: 'medium' }),
  // DSH's row tag: the account it would run on, then what is left. It takes the room the name leaves, so a short model
  // name shows the whole account ("Claude Pro · Personal", council r3) and a long one cuts the tag, never the name.
  rowAccount: css.class({ flex: '0 1 auto', minWidth: 0, marginLeft: 'auto', color: 'fg-muted', fontSize: 'sm' }),
  chips: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  // One account per line, DSH's account buttons with NOTREcode's radii: the picked one bordered in the accent. A name and
  // its state that do not fit on one line wrap the state under the name, never cut the name (council r3: "Claude Pro ·
  // Perso…").
  chip: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    columnGap: 1,
    rowGap: 0.25,
    minHeight: '36px',
    paddingInline: 1.25,
    paddingBlock: 0.5,
    boxSizing: 'border-box',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'md',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    _disabled: { color: 'fg-subtle', cursor: 'default' },
    '&[aria-checked="true"]': { borderColor: 'accent', backgroundColor: 'accent-subtle' },
    '&[data-spent]': { color: 'fg-muted' },
    // The second press runs it: the chip reads as the action it now is.
    '&[data-confirm]': { borderColor: 'warning', color: 'fg', backgroundColor: 'warning-subtle' },
    phone: { minHeight: 'tap' },
  }),
  chipName: css.class({ flex: '1 1 auto', minWidth: 0, overflowWrap: 'anywhere' }),
  // The phone's details, under the picked row inside the list.
  inlineDetails: css.class({ display: 'flex', flexDirection: 'column', gap: 1.25, paddingInline: 1, paddingBlock: 1.25 }),
  quota: css.class({ flex: 'none', color: 'fg-muted', fontSize: 'xs', fontVariantNumeric: 'tabular-nums', '&[data-spent]': { color: 'warning-ink' } }),
  chipQuota: css.class({ marginLeft: 'auto' }),
  mark: css.class({ display: 'grid', flex: 'none', placeItems: 'center', width: '16px', color: 'fg' }),
  // The details pane.
  head: css.class({ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1.25, rowGap: 0.25, alignItems: 'center' }),
  title: css.class({ margin: 0, minWidth: 0, fontSize: 'lg', fontWeight: 'semibold', color: 'fg' }),
  headLine: css.class({ gridColumn: '2', margin: 0, color: 'fg-muted', fontSize: 'md' }),
  inUse: css.class({ gridColumn: '2', display: 'inline-flex', alignItems: 'center', gap: 0.5, margin: 0, color: 'fg', fontSize: 'sm' }),
  /** The group and In use: two lines beside the mark, one line on a phone so the account chips stay in view. */
  headMeta: css.class({
    gridColumn: '2',
    display: 'flex',
    flexDirection: 'column',
    alignItems: 'flex-start',
    gap: 0.25,
    phone: { flexDirection: 'row', alignItems: 'center', gap: 1.5 },
  }),
  /**
   * Use for new threads and its done state share one box, so the press never moves Account: the button is a quiet bordered
   * text button whose edge lines up with In use; done, the box drops its border and reads like In use, with its check.
   */
  start: css.class({ gridColumn: '2', justifySelf: 'start', marginTop: 0.5 }),
  startButton: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    minHeight: '28px',
    boxSizing: 'border-box',
    paddingInline: 1.25,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border-strong',
    borderRadius: 'md',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    fontFamily: 'sans',
    fontSize: 'sm',
    fontWeight: 'medium',
    lineHeight: 'none',
    cursor: 'pointer',
    transitionProperty: 'background-color, color, border-color',
    transitionDuration: 'fast',
    transitionTimingFunction: 'out',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _disabled: { opacity: 0.5, cursor: 'not-allowed' },
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  startDone: css.class({
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    minHeight: '28px',
    margin: 0,
    color: 'fg',
    fontSize: 'sm',
    phone: { minHeight: 'tap' },
    touch: { minHeight: 'tap' },
  }),
  section: css.class({ display: 'flex', flexDirection: 'column', gap: 0.75 }),
  sectionHead: css.class({
    display: 'flex',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 1,
    margin: 0,
    fontSize: 'md',
    fontWeight: 'medium',
    color: 'fg',
  }),
  sectionNote: css.class({ color: 'fg-muted', fontSize: 'sm', fontWeight: 'normal' }),
  // DSH's segmented control: one track, the chosen segment raised on it.
  segments: css.class({ display: 'grid', padding: 0.5, borderRadius: 'md', backgroundColor: 'bg-hover' }),
  segment: css.class({
    minHeight: '32px',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    '&[aria-checked="true"]': { backgroundColor: 'bg-raised', color: 'fg', fontWeight: 'medium', boxShadow: 'control' },
    phone: { minHeight: 'tap' },
  }),
  fix: css.class({ alignSelf: 'flex-start', marginInline: 1, marginBottom: 1.25 }),
  addFallback: css.class({
    minHeight: '44px',
    paddingInline: 1,
    display: 'inline-flex',
    alignItems: 'center',
    gap: 0.5,
    padding: 0,
    border: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'md',
    cursor: 'pointer',
    _hover: { color: 'fg' },
    phone: { minHeight: 'tap', paddingInline: 1 },
  }),
  fallbackRow: css.class({ display: 'flex', alignItems: 'center', gap: 1, fontSize: 'md' }),
  remove: css.class({
    marginLeft: 'auto',
    minWidth: '28px',
    minHeight: '28px',
    border: 0,
    borderRadius: 'full',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    phone: { minWidth: 'tap', minHeight: 'tap' },
  }),
  empty: css.class({ marginBlock: 1.25, marginInline: 1, color: 'fg-subtle', fontSize: 'sm' }),
}

/** What each effort costs and buys, as its tooltip says it; `''` is Auto, which sends none. */
const effortTitles = {
  '': 'The provider decides how long the model thinks',
  off: 'Answers without thinking first: the fastest and cheapest',
  minimal: 'Barely thinks before it answers',
  low: 'Thinks a little: fast and cheap',
  medium: 'Balanced',
  high: 'More reasoning for complex problems',
  xhigh: 'Extra reasoning for complex problems',
  max: 'The most reasoning for the hardest problems: slow, and spends the most quota',
  ultra: 'The most reasoning, and it hands parts to other agents on its own: spends quota fast',
  persistent: 'Keeps working on a long task',
} satisfies Record<ReasoningEffort | '', string>

/**
 * The efforts the details offer for a row: Auto and the ones the model takes, plus the one in effect when the model does
 * not list it (Settings named it), so it shows and can be cleared. None when the model takes none: nothing to choose.
 */
const effortChoices = (row: PickerRow, current: string): ReadonlyArray<ReasoningEffort | ''> => {
  const offered = Efforts.among([...row.efforts, current])
  return offered.length === 0 ? [] : ['', ...offered]
}

/** One line up to five; more are drawn on even lines of at most four, so each keeps its name and a thumb's width. */
const effortColumns = (count: number) => (count <= 5 ? count : Math.min(4, Math.ceil(count / 2)))

const rowId = (rowKey: string) => `model-option-${encodeURIComponent(rowKey)}`

/**
 * The search field: it takes the focus as the panel appears, from whichever control opened it. A touch screen leaves it
 * alone: its keyboard would rise over the sheet's rows before the person chose to search them.
 */
const PickerSearch = Html.ref('PickerSearch', 'input')

const touchScreen = (): boolean => globalThis.matchMedia?.('(hover: none)').matches ?? false

const selectedRow = (row: PickerRow, facts: PickerFacts) =>
  !row.listModels && Picker.names(row, facts.model) && (row.agentId === '' || row.agentId === facts.agent)

/** Whether a row is what threads with no pick start on (the installation's route). */
const usedForNew = (row: PickerRow, startRoute: PickedRoute | null) => startRoute !== null && Picker.names(row, startRoute.model)

/** The account a row names: one the search names, else the one picked for the thread, else the best usable one. */
const payerOf = (row: PickerRow, facts: PickerFacts, query: string) => Picker.shownAccount(row, facts.account, query)

/** The route Use for new threads writes: the row's model and effort, on an account only when the person picked one. */
const startRouteOf = (row: PickerRow, model: PickerModel): PickedRoute | undefined => {
  const effort = selectedRow(row, model.facts) ? model.facts.effort : ''
  const picked = Picker.pickedAccount(row, model.facts.account, model.query)
  return Option.getOrUndefined(decodeRoute({ model: Picker.runnableId(row), account: picked?.id ?? null, effort: effort === '' ? null : effort }))
}

/** The Any account chip's id: nobody chose who pays, so the agent's own accounts do, else the best usable one. */
const anyAccount = ''

/** What an account chip says about paying: percent left, "quota unknown" for a key, or why it cannot run now. */
const chipQuota = (account: PickerAccount, confirming: boolean) => {
  if (account.unavailable === 'Spent') {
    const resets = account.reset === null ? '' : ` · resets ${resetDay.format(account.reset)}`
    return confirming ? `Use anyway?${resets}` : `Spent${resets}`
  }
  if (account.unavailable !== '') return account.unavailable
  return account.left === null ? 'quota unknown' : `${Math.floor(account.left)}% left`
}

// The day is enough to plan around and keeps the account's name readable beside it; the chip's tooltip has the time.
const resetDay = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' })
const resetTime = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })

/**
 * What a row says about paying, short: percent left, "quota unknown" for a key, why its account cannot run, "local" for
 * a model no account pays for, "account unknown" for a CLI whose accounts could not be read.
 */
const rowQuota = (row: PickerRow, payer: PickerAccount | undefined): string => {
  if (payer !== undefined) {
    if (payer.unavailable !== '') return payer.unavailable
    return payer.left === null ? 'quota unknown' : `${Math.floor(payer.left)}%`
  }
  const first = row.accounts[0]
  if (first !== undefined) return first.unavailable === '' ? 'quota unknown' : first.unavailable
  return row.agentId === '' ? 'local' : 'account unknown'
}

/** A phone draws the details inside the list, under the picked row, so the list keeps the sheet. */
const phoneScreen = (): boolean => globalThis.matchMedia?.('(max-width: 767px)').matches ?? false

const listed = (model: PickerModel) => {
  const groups = Picker.groups(Picker.rows({ ...model.catalog, query: model.query }))
  const rows = groups.flatMap(group => group.rows)
  const active =
    rows.find(row => row.available && row.key === model.active) ??
    rows.find(row => row.available && selectedRow(row, model.facts)) ??
    rows.find(row => row.available)
  return { rows, active: active?.key ?? '', groups }
}

const watchDefaults = (model: PickerModel) => {
  const { rows, active } = listed(model)
  const row = rows.find(item => item.key === active)
  if (!row || row.listModels) return false
  const account = payerOf(row, model.facts, model.query)?.id
  const effort = selectedRow(row, model.facts) ? Option.getOrUndefined(decodeEffort(model.facts.effort)) : undefined
  const host = fleetHostOf(model.facts.threadId)
  const input = {
    model: Picker.runnableId(row),
    ...(row.agentId ? { provider: row.agentId } : {}),
    ...(account ? { account } : {}),
    ...(effort ? { effort } : {}),
  }
  return Subscription.make('model-defaults', [host, active, account ?? '', effort ?? ''], () =>
    Stream.fromEffect(
      Effect.gen(function* () {
        const client = yield* KernelClient
        const value =
          host === ''
            ? yield* client.invoke(resolveModelDefaults, input)
            : yield* client
                .invokeById('web.serverInvoke', { server: host, operation: resolveModelDefaults.id, input })
                .pipe(Effect.flatMap(Schema.decodeUnknownEffect(EffectiveModelDefaults)))

        return PickerMessage.Defaults({ key: active, value })
      }),
    ).pipe(Stream.catch(() => Stream.empty)),
  )
}

/**
 * What an empty list says: still loading, nothing matching the search, or no account that can run a model yet. With
 * nothing to run, the button opens the section a plugin declares fixes it; with no such plugin on, the host command.
 */
const emptyText = (input: { readonly loading: boolean; readonly query: string; readonly fixable: boolean }) => {
  if (input.loading) return 'Loading…'
  if (input.query.trim() !== '') return 'No models or accounts match.'
  return input.fixable ? 'No model can run yet.' : 'No model can run yet: add an AI account with notre accounts add on the host.'
}

/** The card the seat sits on is `composer-card<scope>`; its chip is `model-chip<scope>`. A target's chip is `model-chip-<anchor>`. */
const scopeOf = (anchor: string) => {
  if (anchor.startsWith('composer-card')) return anchor.slice('composer-card'.length)
  return anchor === '' ? '' : `-${anchor}`
}

/**
 * The model the chip names: a CLI's id without its runtime, and, when the chip already names the account, without the
 * provider that account implies.
 */
const chipModelLabel = (facts: PickerFacts): string => {
  if (facts.model === '') return 'Choose model'
  if (facts.model.startsWith(`${facts.agent}/`)) return facts.model.slice(facts.agent.length + 1)
  const [provider = '', ...rest] = facts.model.split('/')
  return facts.accountName === '' || rest.length === 0 || provider === '' ? facts.model : rest.join('/')
}

/** The effort as the chip says it (`Medium`); `''` when the thread names none. */
const effortName = (effort: string) => Option.match(decodeEffort(effort), { onNone: () => '', onSome: Efforts.label })

const SeatChip = Html.ref('SeatChip', 'button')

/**
 * The card the seat sits on runs the thread with the pick: the thread panel adopts it (`picker.applied`), and a picker
 * another panel mounted for its own target (`PickerTarget`, a backlog item's Start agent) reads it there. No page command
 * carries it, so the shell learns nothing from the picker by name.
 */
const appliedEvent = (applied: Applied) => IslandEvents.RunCommand({ command: 'picker.applied', input: { ...applied } })

/**
 * What a row's pick does: it runs on the account the row names. A spent one (a search named it) asks first, as its chip
 * does: the first press or Enter shows "Use anyway?" on its chip, the second runs on it.
 */
const rowPick = (model: PickerModel, key: string) => {
  const row = listed(model).rows.find(each => each.key === key)
  const payer = row === undefined ? undefined : payerOf(row, model.facts, model.query)
  if (payer?.unavailable !== 'Spent') return { confirm: '', run: true, account: null }
  if (model.confirmSpent !== payer.id) return { confirm: payer.id, run: false, account: null }
  return { confirm: '', run: true, account: payer.id }
}

/**
 * A pick of row `key`: a CLI nobody read reads its models; any other row becomes the thread's route, written first when
 * the thread exists (a new thread takes it with its first message), then shown on the page.
 */
const ran = (input: { readonly model: PickerModel; readonly key: string; readonly effort: string | null; readonly account: string | null }) => {
  const model = input.model
  const row = Picker.rows({ ...model.catalog, query: '' }).find(candidate => candidate.key === input.key)
  if (row === undefined || !row.available || model.savingRoute) return { _tag: 'Nothing' as const }
  if (row.listModels) return { _tag: 'ReadModels' as const }
  const picked = Picker.choiceOf({
    row,
    account: input.account ?? undefined,
    currentAgent: model.facts.agent,
    selectedAccount: model.facts.account,
    query: model.query,
    agents: model.catalog.agents,
  })
  // A model that does not take the thread's effort runs at its nearest one, and the picker shows which.
  const effort = Option.getOrUndefined(decodeEffort(input.effort ?? model.facts.effort))
  const fitted = effort === undefined ? null : (Efforts.within(effort, row.efforts) ?? null)
  // An account named in the picker is the person's pick; one kept beside a new model or effort stays whose it was.
  const named = input.account !== null && picked.account !== '' && picked.account === input.account
  const chosen = { model: picked.model, account: picked.account || null, effort: fitted }
  const route = Option.getOrUndefined(decodeRoute(named ? { ...chosen, pickedBy: 'person' } : chosen))
  if (route === undefined) return { _tag: 'Nothing' as const }
  const applied = {
    agent: picked.agentId,
    model: picked.model,
    account: picked.account,
    accountName: picked.accountName,
    effort: fitted ?? '',
  }
  // An effort keeps the picker open: the model is the next thing a person often changes.
  return { _tag: 'Route' as const, route, applied, close: input.effort === null }
}

/** What the thread runs with once a pick is shown: the details mark it In use while the picker stays open (an effort). */
const shownFacts = (facts: PickerFacts, applied: Applied): PickerFacts => ({
  ...facts,
  agent: applied.agent,
  model: applied.model,
  account: applied.account,
  accountName: applied.accountName,
  effort: applied.effort,
})

/** One path for every pick (a row, Enter, an account chip, an effort): the `Ran` branch decides what it means. */
export const RanPick = Command.make(
  'models-picker/Ran',
  { args: { key: Schema.String, effort: Schema.NullOr(Schema.String), account: Schema.NullOr(Schema.String) } },
  args => Effect.succeed(PickerMessage.Ran(args)),
)

const PickerDef = Html.component({
  name: 'ModelPicker',
  props: Schema.Struct({
    target: Schema.optionalKey(PickerTarget),
    emptyLabel: Schema.optionalKey(Schema.NonEmptyString),
    /** A target editor's chip keeps the whole route in view: model, account and effort, with no shortened seat label. */
    fullRoute: Schema.optionalKey(Schema.Boolean),
    /** The picker chooses one setting's value: it hides Use for new threads and fallbacks, which belong to no single field. */
    setting: Schema.optionalKey(Schema.Boolean),
  }),
  model: PickerModel,
  message: PickerMessage,
  events: IslandEvents,
})

type PickerStep<R, L> = Component.Step<PickerModel, typeof PickerMessage.Type, typeof IslandEvents.Type, R, L>

/**
 * Opens the picker above the card: a fresh search, the catalog and the details read as it opens, and the
 * caret in the search (a touch screen keeps its keyboard down).
 */
const opened = <R, L>($: PickerStep<R, L>) => {
  const cached = readCatalogCache(fleetHostOf($.model.facts.threadId))
  const next = $.evolve({
    open: true,
    catalog: cached ?? $.model.catalog,
    loading: cached === undefined,
    catalogError: '',
    query: '',
    active: '',
    hover: hoverIntent.idle,
    reveal: cached === undefined ? '' : listed({ ...$.model, catalog: cached }).active,
    addingFallbackTo: '',
    error: '',
    confirmSpent: '',
  }).run(LoadCatalog.make({ host: fleetHostOf($.model.facts.threadId), read: false, readModels: $.model.readModels }), LoadDetails.make())
  return touchScreen() ? next : next.run(HtmlCommand.focus(PickerSearch, () => PickerMessage.Focused()))
}

/** The hover intent with the row the details show as its open one: keys and the search move that row too. */
const hoverOf = (model: PickerModel): HoverIntent => ({ ...model.hover, open: model.active })

/** Shows the details of the row the hover intent has open; the same row keeps what the pane asks (Use anyway?). */
const showing = <R, L>($: PickerStep<R, L>, hover: HoverIntent) =>
  hover.open === $.model.active || hover.open === '' ? $.evolve({ hover }) : $.evolve({ hover, confirmSpent: '', reveal: '', active: hover.open })

/** Closes the picker: the caret back on the chip. */
const closedPicker = <R, L>($: PickerStep<R, L>) =>
  $.evolve({ open: false, addingFallbackTo: '', confirmSpent: '' }).run(HtmlCommand.focus(SeatChip, () => PickerMessage.Focused()))

export const PickerNoDeps = PickerDef.make({
  init: $ => {
    const target = $.props.target
    const facts = target === undefined ? noFacts : { threadId: '', ...target }
    const cached = readCatalogCache(fleetHostOf(facts.threadId))
    const next = $.set({
      facts,
      open: false,
      catalog: cached ?? emptyCatalog,
      readModels: false,
      loading: cached === undefined,
      catalogError: '',
      active: '',
      hover: hoverIntent.idle,
      reveal: '',
      query: '',
      chains: [],
      addingFallbackTo: '',
      startRoute: null,
      savingStart: false,
      savingRoute: false,
      error: '',
      fix: null,
      confirmSpent: '',
    })
    return target === undefined ? next.run(ReadFacts.make()) : next
  },
  // A target's picker follows no composer: what the page shows on a card and its requests to a thread's seat are not its own.
  subscriptions: $ => [
    $.model.open ? watchDefaults($.model) : false,
    $.model.facts.anchor === '' || $.props.target !== undefined
      ? false
      : Subscription.make('shown', [$.model.facts.threadId, $.model.facts.anchor], ([threadId, anchor]) => watchShown({ threadId, anchor })),
    $.props.target === undefined ? Subscription.make('requests', $.model.facts.threadId, watchRequests) : false,
    $.model.open ? Subscription.make('fix', watchFix) : false,
    $.model.open ? Subscription.make('open', $.model.facts.anchor, announceOpen) : false,
    // The rows between the mouse and the details never switch them on the way (Amazon's menu aim).
    ...($.model.open && $.model.hover.from !== null
      ? hoverIntent.subscriptions({
          key: 'row',
          state: hoverOf($.model),
          card: '#picker-details',
          rested: key => PickerMessage.SettledOnRow({ key }),
          closed: () => PickerMessage.SettledOffRows(),
        })
      : []),
  ],
  update: {
    Defaults: ($, { key, value }) => $.evolve({ defaults: { key, value } }),
    GotFacts: ($, { facts }) => {
      const cached = readCatalogCache(fleetHostOf(facts.threadId))
      if (cached !== undefined) return $.evolve({ facts, catalog: cached, loading: false })
      return fleetHostOf(facts.threadId) === fleetHostOf($.model.facts.threadId)
        ? $.evolve({ facts })
        : $.evolve({ facts, catalog: emptyCatalog, loading: true })
    },
    Toggled: $ => ($.model.open ? closedPicker($) : opened($)),
    Asked: ($, { open }) => {
      if (open === $.model.open) return $
      return open ? opened($) : closedPicker($)
    },
    LoadedCatalog: ($, { catalog, read }) => {
      const next = $.evolve({ catalog, loading: false, catalogError: '' })
      // The catalog landed: the picked route may sit below the fold, so it scrolls into view once.
      const active = listed({ ...$.model, catalog }).active
      const revealed = $.model.loading || ($.model.reveal === '' && active !== '') ? next.evolve({ reveal: active }) : next
      // The providers' own lists come second: the picker shows what is known at once, then what the providers answered.
      return read ? revealed : revealed.run(LoadCatalog.make({ host: fleetHostOf($.model.facts.threadId), read: true, readModels: false }))
    },
    // A read that fails leaves the first answer on screen: the providers' kept lists are still a full catalog.
    CatalogFailed: ($, { message, read }) => (read ? $ : $.evolve({ loading: false, catalogError: message })),
    Typed: ($, { value }) => $.evolve({ query: value, active: '', reveal: '' }),
    PressedKey: ($, { key }) => {
      if (key === 'Escape') return $.model.addingFallbackTo === '' ? closedPicker($) : $.evolve({ addingFallbackTo: '' })
      const { rows, active } = listed($.model)
      if (key === 'Enter') {
        if (active === '') return $
        if ($.model.addingFallbackTo === '') {
          const pick = rowPick($.model, active)
          const next = $.evolve({ confirmSpent: pick.confirm })
          return pick.run ? next.run(RanPick.make({ key: active, effort: null, account: pick.account })) : next
        }
        const fallback = rows.find(row => row.key === active)?.model
        if (fallback === undefined || fallback === $.model.addingFallbackTo) return $
        const chains = withFallback({ chains: $.model.chains, model: $.model.addingFallbackTo, fallback, remove: false })
        return $.evolve({ chains, addingFallbackTo: '', error: '' }).run(SaveChains.make({ chains }))
      }
      const next = Picker.nextKey(rows, active, key === 'ArrowDown' ? 1 : -1)
      return next === '' ? $ : $.evolve({ reveal: next, active: next })
    },
    Picked: ($, { key }) => {
      if ($.model.addingFallbackTo === '') {
        const pick = rowPick($.model, key)
        const next = $.evolve({ confirmSpent: pick.confirm })
        return pick.run ? next.run(RanPick.make({ key, effort: null, account: pick.account })) : next
      }
      const row = Picker.rows({ ...$.model.catalog, query: '' }).find(each => each.key === key)
      if (row === undefined || row.model === '' || row.model === $.model.addingFallbackTo) return $.evolve({ addingFallbackTo: '' })
      const chains = withFallback({ chains: $.model.chains, model: $.model.addingFallbackTo, fallback: row.model, remove: false })
      return $.evolve({ chains, addingFallbackTo: '', error: '' }).run(SaveChains.make({ chains }))
    },
    // A touch screen fires mouseenter on the tapped row: only a real pointer moves the details pane.
    Hovered: ($, { key }) => {
      if (touchScreen()) return $
      return showing($, $.model.active === '' ? hoverIntent.focused(key) : hoverIntent.pointed(hoverOf($.model), key))
    },
    // A phone's details sit inside the list: there is no pane to head for.
    LeftRow: ($, { key, at }) => (phoneScreen() ? $ : $.evolve({ hover: hoverIntent.left(hoverOf($.model), key, at) })),
    SettledOnRow: ($, { key }) => showing($, hoverIntent.rested(hoverOf($.model), key)),
    SettledOffRows: $ => $.evolve({ hover: hoverIntent.closed() }),
    PickedAccount: ($, { key, account }) => {
      if (account === anyAccount) return $.evolve({ confirmSpent: '' }).run(RanPick.make({ key, effort: null, account }))
      const payer = listed($.model)
        .rows.find(row => row.key === key)
        ?.accounts.find(each => each.id === account)
      if (payer === undefined) return $
      if (payer.unavailable === 'Spent' && $.model.confirmSpent !== account) return $.evolve({ confirmSpent: account })
      return $.evolve({ confirmSpent: '' }).run(RanPick.make({ key, effort: null, account }))
    },
    // The effort row keeps the picker open: the model is the next thing a person often changes.
    PickedEffort: ($, { effort }) => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active && row.available)
      if (shown === undefined || shown.listModels) return $
      const account = selectedRow(shown, $.model.facts) && $.model.facts.account !== '' ? $.model.facts.account : null
      return $.run(RanPick.make({ key: shown.key, effort, account }))
    },
    Ran: ($, { key, effort, account }) => {
      const outcome = ran({ model: $.model, key, effort, account })
      if (outcome._tag === 'Nothing') return $
      const thread = $.model.facts.threadId
      if (outcome._tag === 'ReadModels')
        return $.evolve({ readModels: true, loading: true }).run(LoadCatalog.make({ host: fleetHostOf(thread), read: false, readModels: true }))
      if (thread === '') {
        const shown = $.evolve({ facts: shownFacts($.model.facts, outcome.applied) }).emit(appliedEvent(outcome.applied))
        return outcome.close ? closedPicker(shown) : shown
      }
      return $.evolve({ savingRoute: true, error: '' }).run(
        SaveThreadRoute.make({ thread, route: outcome.route, applied: outcome.applied, close: outcome.close }),
      )
    },
    Dismissed: $ => closedPicker($),
    Focused: $ => $,
    LoadedDetails: ($, { chains, startRoute }) => $.evolve({ chains, startRoute }),
    SavedThreadRoute: ($, { applied, close, error }) => {
      const next = $.evolve({ savingRoute: false, error })
      if (error !== '') return next
      const shown = next.evolve({ facts: shownFacts($.model.facts, applied) }).emit(appliedEvent(applied))
      return close ? closedPicker(shown) : shown
    },
    PressedUseForNew: $ => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active && row.available && !row.listModels)
      if (shown === undefined || $.model.savingStart) return $
      const route = startRouteOf(shown, $.model)
      if (route === undefined || usedForNew(shown, $.model.startRoute)) return $
      return $.evolve({ savingStart: true, error: '' }).run(SaveStartRoute.make({ route }))
    },
    // Use for new threads names what new threads start on: the page reads it again from the setting's own change
    // (`config.changes`), so no command tells it by name, and the model this browser kept for its new threads gives way
    // (`NewThreadRouteForgotten`, which the card it sits on keeps).
    SavedStartRoute: ($, { startRoute, error }) =>
      error === ''
        ? $.evolve({ startRoute, error, savingStart: false }).emit(IslandEvents.NewThreadRouteForgotten())
        : $.evolve({ startRoute, error, savingStart: false }),
    ToggledAddFallback: ($, { on }) => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active)
      return $.evolve({ addingFallbackTo: on && shown !== undefined ? shown.model : '' })
    },
    RemovedFallback: ($, { model }) => {
      const { rows, active } = listed($.model)
      const shown = rows.find(row => row.key === active)
      if (shown === undefined) return $
      const chains = withFallback({ chains: $.model.chains, model: shown.model, fallback: model, remove: true })
      return $.evolve({ chains, error: '' }).run(SaveChains.make({ chains }))
    },
    SavedChains: ($, { chains, error }) => $.evolve({ chains, error }),
    PressedFix: ($, { section }) => $.emit(IslandEvents.RunCommand({ command: 'settings.section', input: { section } })),
    GotFix: ($, { fix }) => $.evolve({ fix }),
  },
  view: (h, model) => {
    const scope = scopeOf(model.facts.anchor)
    const emptyLabel = h.props.emptyLabel
    const fullRoute = h.props.fullRoute === true
    const setting = h.props.setting === true
    const running = model.facts.running
    const otherModel = running !== undefined && running.model !== model.facts.model && `${running.provider}/${running.model}` !== model.facts.model
    // The effort is the run's own too: one picked meanwhile is the next turn's, and an unknown one stays unsaid.
    const runningEffort = running?.effort ?? ''
    const different = running !== undefined && (otherModel || runningEffort !== model.facts.effort)
    const chipFacts = {
      ...model.facts,
      ...(different ? { effort: runningEffort } : {}),
      ...(otherModel ? { agent: running.provider, model: running.model, accountName: '' } : {}),
    }
    // Auto is named only where the effort is all that changes: beside another model it says nothing.
    const nextEffort = effortName(model.facts.effort) || (otherModel ? '' : 'Auto')
    const customEmpty = chipFacts.model === '' && emptyLabel !== undefined
    const label = customEmpty ? emptyLabel : chipModelLabel(chipFacts)
    // A phone's row leaves the chip about 110 px beside the controls it keeps (`thread-panel-part.ts`: the usage ⓘ folds
    // into ⋯, the start group gives way first), so the name drops to the words that tell two models apart.
    const drawn = !fullRoute && phoneScreen() ? modelShortName(label) : label
    const effort = chipFacts.effort
    const words = [
      ...(chipFacts.accountName === ''
        ? []
        : [
            h.span
              .class(fullRoute ? styles.fullAccount : styles.chipAccount)
              .attr('data-part', 'chip-account')
              .children(chipFacts.accountName),
          ]),
      h.span
        .class(customEmpty ? styles.emptyLabel : fullRoute ? styles.fullLabel : styles.chipLabel)
        .attr('data-part', 'chip-label')
        .children(drawn),
      // A tight pane swaps in the short name, whole (`paneTight`): the mark and a name, never one letter.
      ...(customEmpty || fullRoute ? [] : [h.span.class(styles.chipShort).attr('data-part', 'chip-short').children(modelShortName(label))]),
      // The name as words, drawn only where a page look asks for it (`web.looks` `model-names`).
      ...(customEmpty || fullRoute ? [] : [h.span.class(styles.chipDisplayName).attr('data-part', 'chip-name').children(modelDisplayName(label))]),
      ...(effort === ''
        ? []
        : [
            h.span
              .class(fullRoute ? styles.fullEffort : styles.chipEffort)
              .attr('data-part', 'chip-effort')
              .children(`· ${effortName(effort)}`),
          ]),
      h.i.class(classes(iconMasks.chevronDown, styles.chipChevron)).attr('aria-hidden', 'true'),
    ]
    // DSH's model seat beside Send: "model · effort ⌄"; the picker opens above the card, right-aligned, from this chip.
    const chip = h.button
      .attr('id', `model-chip${scope}`)
      .attr('type', 'button')
      .class(classes(customEmpty ? styles.emptySeatChip : fullRoute ? styles.fullSeatChip : styles.seatChip, otherModel && styles.runningChip))
      .attr('data-tip', customEmpty ? label : [chipFacts.accountName, label, effortName(effort)].filter(Boolean).join(' · '))
      .attr('aria-expanded', String(model.open))
      .attr('aria-haspopup', 'dialog')
      .attr('aria-controls', 'model-picker')
      .on('click', PickerMessage.Toggled())
      .ref(SeatChip)
      .children(
        // DSH's chip: the maker's mark before the model's name.
        ...(customEmpty ? [] : [providerIcon(h, { agent: chipFacts.agent, provider: '', model: chipFacts.model })]),
        ...(customEmpty || fullRoute
          ? words
          : [
              h.span
                .class(styles.chipWords)
                .attr('data-part', 'chip-words')
                .children(...words),
            ]),
      )
    if (!model.open) return h.span.class(styles.seat).children(chip)
    const { rows, active, groups } = listed(model)
    const fix = !rows.some(row => row.available) && !model.loading && model.query.trim() === '' ? model.fix : null
    const compact = phoneScreen()
    const rowView = (row: PickerRow) => {
      const isSelected = selectedRow(row, model.facts)
      const payer = payerOf(row, model.facts, model.query)
      const line = [
        h.span.class(styles.mark).children(providerIcon(h, { agent: row.agentId, provider: row.provider, model: row.model })),
        h.span.class(classes(styles.rowName, truncate)).attr('data-part', 'model-name').children(row.label),
        ...(payer === undefined || row.listModels
          ? []
          : [h.span.class(classes(styles.rowAccount, truncate)).attr('data-part', 'row-account').children(payer.name)]),
        ...(row.listModels ? [] : [h.span.class(styles.quota).attr('data-part', 'row-left').children(rowQuota(row, payer))]),
        h.span
          .class(classes(iconMasks.check, styles.mark))
          .style({ visibility: isSelected ? 'visible' : 'hidden' })
          .attr('aria-hidden', 'true'),
      ]
      // Not an option: nothing here can be picked, and its command has a copy button of its own.
      if (row.notice !== undefined)
        return h.div
          .key(row.key)
          .attr('data-value', row.key)
          .children(Refusal.view(h, { message: row.label, hint: row.notice, quiet: true }))
      const label = payer === undefined ? row.label : `${row.label}, ${payer.name}`
      return h.button
        .key(row.key)
        .attr('id', rowId(row.key))
        .attr('type', 'button')
        .attr('role', 'option')
        .attr('tabindex', '-1')
        .attr('aria-selected', String(isSelected))
        .attr('aria-label', row.description === undefined ? label : `${label}, ${row.description}`)
        .class(styles.row)
        .attr('data-value', row.key)
        .attr('data-active', String(row.key === active))
        .attr('data-selected', String(isSelected))
        .attr('data-tip', row.description === undefined ? row.model : `${row.model} · ${row.description}`)
        .disabled(!row.available)
        .on('click', PickerMessage.Picked({ key: row.key }))
        .on('mouseenter', PickerMessage.Hovered({ key: row.key }))
        .on('mouseleave', payload => PickerMessage.LeftRow({ key: row.key, at: hoverIntent.at(payload) }))
        .children(
          ...(row.description === undefined
            ? line
            : [
                h.span
                  .class(styles.rowContent)
                  .children(
                    h.span.class(styles.rowLine).children(line),
                    h.span
                      .class(styles.rowLine)
                      .children(
                        h.span.class(styles.mark).attr('aria-hidden', 'true'),
                        h.span.class(classes(styles.rowDescription, truncate)).attr('data-part', 'model-description').children(row.description),
                      ),
                  ),
              ]),
        )
    }
    const shown = rows.find(row => row.key === active)
    const selectedEffort = shown !== undefined && selectedRow(shown, model.facts) ? model.facts.effort : ''
    const efforts = shown === undefined ? [] : effortChoices(shown, selectedEffort)
    // Nothing the keys can land on (every account signed out, council r3): the pane names the provider and why, and its one
    // step opens the section that signs an account in, or names the host command when no plugin does.
    const blocked = rows.find(row => !row.available && row.notice === undefined)
    const signIn = () =>
      blocked === undefined
        ? []
        : [
            h.div
              .attr('id', 'picker-signin')
              .class(styles.head)
              .children(
                h.span.class(styles.mark).children(providerIcon(h, { agent: blocked.agentId, provider: blocked.provider, model: blocked.model })),
                h.h2.class(classes(styles.title, truncate)).children(blocked.group),
                h.p.class(styles.headLine).children(blocked.accounts[0]?.unavailable || 'No account'),
                model.fix === null
                  ? h.p.class(styles.headLine).children('Sign an account in with notre accounts add on the host.')
                  : h.button
                      .attr('type', 'button')
                      .attr('id', 'picker-signin-button')
                      .class(classes(styles.startButton, styles.start))
                      .attr('data-tip', `Open ${model.fix.title}`)
                      .on('click', PickerMessage.PressedFix({ section: model.fix.section }))
                      .children('Sign in…'),
              ),
          ]
    const details = () => {
      if (shown === undefined) return signIn()
      if (shown.listModels)
        return [
          h.div
            .attr('id', 'picker-details-head')
            .class(styles.head)
            .children(
              h.span.class(styles.mark).children(providerIcon(h, { agent: shown.agentId, provider: '', model: '' })),
              h.h2.class(classes(styles.title, truncate)).children(shown.agentId),
              h.p.class(styles.headLine).children(model.readModels ? 'Reading models…' : 'Models not read yet'),
            ),
        ]
      const chain = model.chains.find(each => each[0] === shown.model)?.slice(1) ?? []
      const pickedAccount = Picker.pickedAccount(shown, model.facts.account, model.query)
      // Fallbacks are the models plugin's: a CLI agent's model never goes through `models.fallbacks`.
      const native = shown.provider !== ''
      return [
        h.div
          .attr('id', 'picker-details-head')
          .class(styles.head)
          .children(
            h.span.class(styles.mark).children(providerIcon(h, { agent: shown.agentId, provider: shown.provider, model: shown.model })),
            h.h2.class(classes(styles.title, truncate)).children(shown.label),
            h.div
              .class(styles.headMeta)
              .children(
                h.p.class(styles.headLine).children(shown.group),
                ...(selectedRow(shown, model.facts)
                  ? [h.p.class(styles.inUse).children(h.span.class(iconMasks.check).attr('aria-hidden', 'true'), 'In use')]
                  : []),
              ),
            ...(setting
              ? []
              : [
                  usedForNew(shown, model.startRoute)
                    ? h.p
                        .attr('id', 'picker-start')
                        .class(classes(styles.startDone, styles.start))
                        .attr('data-tip', 'Threads with no pick of their own start on it')
                        .children(h.span.class(iconMasks.check).attr('aria-hidden', 'true'), 'Used for new threads')
                    : h.button
                        .attr('type', 'button')
                        .attr('id', 'picker-start')
                        .class(classes(styles.startButton, styles.start))
                        .attr('data-tip', 'Threads with no pick of their own start on it')
                        .disabled(model.savingStart || !shown.available)
                        .on('click', PickerMessage.PressedUseForNew())
                        .children(model.savingStart ? 'Saving…' : 'Use for new threads'),
                ]),
          ),
        ...(shown.accounts.length === 0
          ? []
          : [
              h.div.class(styles.section).children(
                h.p.class(styles.sectionHead).children('Account'),
                h.div
                  .attr('id', 'picker-accounts')
                  .class(styles.chips)
                  .attr('role', 'radiogroup')
                  .attr('aria-label', 'Account')
                  .children(
                    h.button
                      .attr('type', 'button')
                      .attr('role', 'radio')
                      .attr('data-account', anyAccount)
                      .attr('aria-checked', String(pickedAccount === undefined))
                      .attr('data-tip', "The agent's own accounts when it names some, else the one with the most left")
                      .class(styles.chip)
                      .disabled(!shown.available)
                      .on('click', PickerMessage.PickedAccount({ key: shown.key, account: anyAccount }))
                      .children(h.span.class(styles.chipName).children('Any account')),
                    ...shown.accounts.map(account =>
                      h.button
                        .key(account.id)
                        .attr('type', 'button')
                        .attr('role', 'radio')
                        .attr('data-account', account.id)
                        .attr('aria-checked', String(account.id === pickedAccount?.id))
                        .attr('data-spent', account.unavailable === 'Spent' ? '' : undefined)
                        .attr('data-confirm', model.confirmSpent === account.id ? '' : undefined)
                        .attr('data-tip', account.reset === null ? account.name : `${account.name} · resets ${resetTime.format(account.reset)}`)
                        .class(styles.chip)
                        .disabled(account.unavailable !== '' && account.unavailable !== 'Spent')
                        .on('click', PickerMessage.PickedAccount({ key: shown.key, account: account.id }))
                        .children(
                          h.span.class(styles.chipName).children(account.name),
                          h.span.class(classes(styles.quota, styles.chipQuota)).children(chipQuota(account, model.confirmSpent === account.id)),
                        ),
                    ),
                  ),
              ),
            ]),
        ...(efforts.length === 0
          ? []
          : [
              h.div.class(styles.section).children(
                h.p.class(styles.sectionHead).children('Reasoning effort'),
                h.div
                  .attr('id', 'picker-efforts')
                  .class(styles.segments)
                  .style({ gridTemplateColumns: `repeat(${effortColumns(efforts.length)}, minmax(max-content, 1fr))` })
                  .attr('role', 'radiogroup')
                  .attr('aria-label', 'Reasoning effort')
                  .children(
                    ...efforts.map(effort =>
                      h.button
                        .key(effort === '' ? 'default' : effort)
                        .attr('type', 'button')
                        .attr('role', 'radio')
                        .attr('data-effort', effort === '' ? 'default' : effort)
                        .attr('aria-checked', selectedEffort === effort ? 'true' : 'false')
                        .attr('data-tip', effortTitles[effort])
                        .class(styles.segment)
                        .on('click', PickerMessage.PickedEffort({ effort }))
                        .children(effort === '' ? 'Auto' : Efforts.label(effort)),
                    ),
                  ),
              ),
            ]),
        ...(model.defaults?.key === shown.key && (model.defaults.value.effort || model.defaults.value.contextCap)
          ? [
              h.div
                .class(styles.section)
                .children(
                  ...DefaultLabels.sourceLines(
                    model.defaults.value,
                    shown.provider || shown.agentId,
                    native ? DefaultLabels.providerName(shown.provider) : shown.group,
                  ).map(line => h.p.class(styles.headLine).attr('data-part', 'model-defaults').children(line)),
                ),
            ]
          : []),
        ...(native && !setting
          ? [
              h.div
                .class(styles.section)
                .attr('data-part', 'picker-fallbacks')
                .children(
                  h.p.class(styles.sectionHead).children(
                    h.span.children('Fallbacks', h.span.class(styles.sectionNote).children(chain.length === 0 ? ' · none' : ` · ${chain.length}`)),
                    h.button
                      .attr('type', 'button')
                      .attr('id', 'picker-add-fallback')
                      .class(styles.addFallback)
                      .attr('aria-pressed', model.addingFallbackTo === '' ? 'false' : 'true')
                      .on('click', PickerMessage.ToggledAddFallback({ on: model.addingFallbackTo === '' }))
                      .children(h.span.class(iconMasks.plus).attr('aria-hidden', 'true'), 'Add fallback'),
                  ),
                  ...chain.map(fallback =>
                    h.div
                      .key(fallback)
                      .class(styles.fallbackRow)
                      .attr('data-fallback', fallback)
                      .children(
                        providerIcon(h, { agent: '', provider: '', model: fallback }),
                        h.span.class(truncate).children(fallback),
                        h.button
                          .attr('type', 'button')
                          .class(styles.remove)
                          .attr('aria-label', `Remove fallback ${fallback}`)
                          .on('click', PickerMessage.RemovedFallback({ model: fallback }))
                          .children('×'),
                      ),
                  ),
                ),
            ]
          : []),
        ...(model.error === '' ? [] : [h.p.class(inlineError).attr('role', 'alert').children(model.error)]),
      ]
    }
    const panes = () => [
      h.div.class(styles.left).children(
        ...(different && model.facts.model !== ''
          ? [
              h.div
                .class(styles.searchRow)
                .attr('data-next-model', '')
                .children(['Next turn', chipModelLabel(model.facts), nextEffort].filter(Boolean).join(' · ')),
            ]
          : []),
        h.div.class(styles.searchRow).children(
          h.span.class(styles.searchBox).children(
            h.span.class(classes(iconMasks.search, styles.searchIcon)).attr('aria-hidden', 'true'),
            h.input
              .attr('id', 'picker-search')
              .class(styles.search)
              .attr('type', 'text')
              .attr('role', 'combobox')
              .attr('aria-controls', 'picker-list')
              .attr('aria-expanded', 'true')
              .attr('aria-autocomplete', 'list')
              .attr('aria-activedescendant', active === '' ? undefined : rowId(active))
              .attr('aria-label', 'Search models or accounts')
              .attr('placeholder', 'Search models or accounts…')
              .value(model.query)
              .on('input', ({ value }) => PickerMessage.Typed({ value }))
              .on('keydown', ({ key }) => (key === 'ArrowDown' || key === 'ArrowUp' || key === 'Enter' ? PickerMessage.PressedKey({ key }) : undefined), {
                preventDefault: true,
              })
              .ref(PickerSearch),
          ),
          h.button
            .attr('type', 'button')
            .attr('id', 'picker-close')
            .class(styles.close)
            .attr('aria-label', 'Close')
            .on('click', PickerMessage.Dismissed())
            .children(closeGlyph(h)),
        ),
        ...(model.addingFallbackTo === ''
          ? []
          : [
              h.div
                .attr('id', 'picker-fallback-banner')
                .class(styles.banner)
                .children(
                  h.span.class(truncate).children(`Pick a fallback for ${model.addingFallbackTo}`),
                  h.button
                    .attr('type', 'button')
                    .class(styles.addFallback)
                    .on('click', PickerMessage.ToggledAddFallback({ on: false }))
                    .children('Cancel'),
                ),
            ]),
        h.div
          .attr('id', 'picker-list')
          .onMount(RevealActiveListRow({ id: active !== '' && model.reveal === active ? rowId(active) : '' }))
          .class(styles.list)
          .attr('role', 'listbox')
          .attr('aria-label', 'Models')
          .children(
            ...groups.map(group =>
              h.div
                .key(group.key)
                .attr('role', 'group')
                .attr('aria-label', group.title)
                .attr('data-picker-group', group.key)
                .children(
                  h.p
                    .class(styles.groupHead)
                    .attr('data-part', 'picker-group-title')
                    .children(h.span.class(classes(styles.name, truncate)).attr('data-tip', group.title).children(group.title)),
                  ...group.rows.flatMap(row =>
                    compact && row.key === active
                      ? [
                          rowView(row),
                          h.div
                            .key(`details:${row.key}`)
                            .attr('id', 'picker-details')
                            .class(styles.inlineDetails)
                            .children(...details()),
                        ]
                      : [rowView(row)],
                  ),
                ),
            ),
            ...(compact && shown === undefined
              ? [
                  h.div
                    .key('signin')
                    .class(styles.inlineDetails)
                    .children(...signIn()),
                ]
              : []),
            ...(rows.length === 0
              ? [
                  h.p
                    .attr('id', 'picker-empty')
                    .class(styles.empty)
                    .children(emptyText({ loading: model.loading, query: model.query, fixable: fix !== null })),
                ]
              : []),
          ),
        ...(fix === null
          ? []
          : [
              h.button
                .attr('type', 'button')
                .attr('id', 'picker-fix')
                .class(classes(buttonClasses.secondarySm, styles.fix))
                .on('click', PickerMessage.PressedFix({ section: fix.section }))
                .children(`Open ${fix.title}`),
            ]),
        model.catalogError === ''
          ? h.p.attr('id', 'picker-error')
          : h.p.attr('id', 'picker-error').class(inlineError).attr('role', 'alert').children(model.catalogError),
      ),
      ...(compact
        ? []
        : [
            h.div
              .attr('id', 'picker-details')
              .class(styles.right)
              .children(...details()),
          ]),
    ]
    // ui-kit's Popover places it against its chip in the top layer, so no pane clips it, and asks to close on
    // a press outside or Escape (which first cancels a fallback being picked, as the picker's own Escape always did).
    const popover = Popover(h, {
      key: 'model-picker-popover',
      props: {
        open: true,
        id: 'model-picker-portal',
        triggerId: `model-chip${scope}`,
        side: 'top',
        align: 'end',
        sideOffset: 8,
        collisionPadding: 8,
        collisionAvoidance: { side: 'none', align: 'shift' },
        // A touch open raises no keyboard over the rows; a desktop's lands in the search, its first stop.
        openMethod: touchScreen() ? 'touch' : 'mouse',
      },
      onEmit: {
        RequestedOpen: () => undefined,
        RequestedClose: ({ reason }) => (reason === 'escape-key' ? PickerMessage.PressedKey({ key: 'Escape' }) : PickerMessage.Dismissed()),
        Settled: () => undefined,
      },
      view: popover =>
        // No box of its own, as the seat: a box would take the control row's gap and move the chip as the picker opens.
        h.div
          .attr('id', 'model-picker-layer')
          .class(styles.seat)
          .children(
            popover.portal(h.dialog)?.children(
              popover.backdrop(h.div.class(styles.layer)),
              popover.positioner(h.div.class(styles.positioner)).children(
                popover
                  .popup(h.div)
                  .attr('id', 'model-picker')
                  .class(styles.panel)
                  .attr('aria-label', 'Model')
                  .children(
                    PhoneLook.sheet()?.handle(h, () => PickerMessage.Dismissed()),
                    ...panes(),
                  ),
              ),
            ),
          ),
    })
    return h.span.class(styles.seat).children(chip, popover)
  },
})

/**
 * The model seat on Effect UI: the chip, and the picker it opens, which reads the catalog and writes the thread's route,
 * the start route and the fallbacks.
 */
export const ModelPicker = PickerNoDeps.pipe(
  Component.provide([ReadFacts.layer, LoadCatalog.layer, LoadDetails.layer, SaveThreadRoute.layer, SaveStartRoute.layer, SaveChains.layer], {
    local: true,
  }),
)

export default { component: ModelPicker, events: IslandEvents } satisfies IslandModule
