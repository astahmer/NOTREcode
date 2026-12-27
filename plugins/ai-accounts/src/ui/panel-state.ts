import { Command, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { IslandEvents, IslandParams } from '@notrecode/web-plugin'
import { askPerson } from '@notrecode/web-plugin/ask-person'
import { DragPreview, DropEdge } from '@notrecode/web-plugin/drag-preview'
import { changeEvents, changeSignals } from '@notrecode/web-plugin/change-signals'
import { copyText } from '@notrecode/web-plugin/clipboard'
import { KernelClient } from '@notrecode/web-plugin/client'
import { PageDialog } from '@notrecode/web-plugin/dialog'
import { describeError } from '@notrecode/web-plugin/errors'
import { heldAnswer } from '@notrecode/web-plugin/followed-reads'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { toasts } from '@notrecode/web-plugin/toast'
import { PanelUrl } from '@notrecode/web-plugin/url-state'
import { Clock, Effect, Match, Option, Schema, Stream } from 'effect'
import {
  AccountCards,
  AccountKind,
  accountsAdopt,
  accountsDisable,
  accountsEnable,
  accountsList,
  accountsQuota,
  accountsRemove,
  accountsStatus,
  AccountView,
  ModelUse,
} from '../contracts.ts'
import {
  SavedResetCard,
  AutomaticResets,
  AccountModelSettings,
  AccountModelSettingsChange,
  accountsClearRefusal,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsMove,
  accountsModelsAllow,
  accountsModelsAllowed,
  accountsRecovery,
  accountsGuardHook,
  accountsGuardHookRevoke,
  accountsGuardHookTrust,
  accountsUpdate,
  GuardHookAnswer,
  ProviderModels,
  RecoveryEntry,
} from '../panel-contracts.ts'
import { accountWatch } from './account-changes.ts'
import { AccountRule, RuleWords } from './rule-words.ts'

/**
 * The AI accounts panel's state and Commands: every press is one of the `accounts.*` operations, so the panel shows what
 * the CLI and an agent see; adding an account is the add-account dialog's (`add-account.ts`). Ported from `@dshfiles/ai-accounts`
 * 0.1.0 (MIT): `use-accounts-panel-state.ts`, `account-page-model.ts`.
 */

const Tab = Schema.Literals(['models', 'settings', 'usage'])
type Tab = typeof Tab.Type

/**
 * This panel's shareable state: its account search (`p.ai-accounts.<panel>.q`). The tab is not: picking an account
 * starts it on Models again.
 */
export const accountsUrl = PanelUrl.make({ plugin: 'ai-accounts', fields: { q: Schema.String }, defaults: { q: '' } })

/** `ai-accounts.listOff`: whether the list draws the accounts a person turned off (a mirror of the option's Schema). */
const ListOff = Schema.Literals(['show', 'hide'])
const listOffKey = 'ai-accounts.listOff'
const ConfiguredListOff = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.NullOr(ListOff) })) })

/** The ⋯ menu open now: whose (`account:<id>`, `header`, `model:<id>`, `bulk`, `list`) and where it was pressed. */
const OpenMenu = Schema.Struct({ target: Schema.String, x: Schema.Number, y: Schema.Number })

const Removal = Schema.Struct({ account: Schema.String, model: Schema.String, uses: Schema.Array(ModelUse) })
const ResetAnswer = Schema.NullOr(SavedResetCard)
const ResetAction = Schema.Literals(['read', 'use', 'cancel', 'enable', 'disable'])
const ResetArgs = Schema.Struct({
  account: Schema.String,
  identity: Schema.String,
  credit: Schema.String,
  action: ResetAction,
  minutes: AutomaticResets.fields.minutes,
})
export const PanelModel = Schema.Struct({
  accounts: Schema.Array(AccountView),
  /** What routing skips, read while Quota recovery is open: null until it answered. */
  recovery: Schema.NullOr(Schema.Array(RecoveryEntry)),
  /** Why the last read of Quota recovery failed, or empty. */
  recoveryError: Schema.String,
  /** When the accounts were read: the clock their windows' resets count down from. */
  now: Schema.Number,
  /** The server answered this panel. Accounts drawn before it are the last ones the page read (`heldAnswer`). */
  loaded: Schema.Boolean,
  /** The first read of the list, or the one a person asked for, has not answered yet. */
  reading: Schema.Boolean,
  /** The reads the person's own actions asked for (a write, Refresh, Try again): each one reads at once. */
  asked: Schema.Number,
  /** The first read has taken so long that the panel says it waits for the server. */
  slow: Schema.Boolean,
  /** `account:<id>`, or empty before the first read. */
  selected: Schema.String,
  /** A narrow pane draws the list or the detail; this says which. */
  showDetail: Schema.Boolean,
  query: Schema.String,
  /** `ai-accounts.listOff`, `show` until it answered. */
  listOff: ListOff,
  /** Show, pressed under the list: this panel draws the hidden accounts too, and the setting stays. */
  revealed: Schema.Boolean,
  tab: Tab,
  settings: Schema.NullOr(AccountModelSettings),
  /** The account whose models could not be read, and why, until a read answers. */
  settingsFailed: Schema.NullOr(Schema.Struct({ account: Schema.String, message: Schema.String })),
  /** Every provider whose allowed models the page read, one answer per provider, in the order they answered. */
  providerModels: Schema.Array(ProviderModels),
  /** The provider whose allowed models could not be read, and why. */
  providerModelsFailed: Schema.NullOr(Schema.Struct({ kind: AccountKind, message: Schema.String })),
  /** The provider whose list is open for a change, with the ids ticked so far, or null while every row is closed. */
  providerEditor: Schema.NullOr(
    Schema.Struct({
      kind: AccountKind,
      mode: Schema.Literals(['every', 'only']),
      ids: Schema.Array(Schema.String),
      expanded: Schema.Boolean,
    }),
  ),
  providerSaving: Schema.Boolean,
  /** The selected Codex account's guard hook as Codex reports it, read when Settings shows. */
  saved: ResetAnswer,
  resetPending: Schema.Boolean,
  resetResult: Schema.String,
  /** The person pressed Use one now and has not confirmed it yet. */
  resetAsked: Schema.Boolean,
  resetMinutes: AutomaticResets.fields.minutes,
  guardHook: Schema.NullOr(GuardHookAnswer),
  /** The guard hook action running now (`status`, `trust`, `revoke`), or empty. */
  guardPending: Schema.String,
  modelQuery: Schema.String,
  expanded: Schema.Boolean,
  addingModel: Schema.Boolean,
  customModel: Schema.String,
  /** The add-account dialog is open. */
  adding: Schema.Boolean,
  renaming: Schema.Boolean,
  nameDraft: Schema.String,
  maximumDraft: Schema.NullOr(Schema.Struct({ window: Schema.String, value: Schema.String })),
  recoveryOpen: Schema.Boolean,
  menu: Schema.NullOr(OpenMenu),
  /** The account a row drag carries and where it would land. */
  drag: DragPreview,
  /** The budget rules on accounts, as sentences (`budgets.list` and `budgets.status`), read when Usage shows. */
  rules: Schema.Array(AccountRule),
  busy: Schema.Boolean,
  /** The account a Check again runs for, or empty: its status reads `Checking…` until the answer lands. */
  checking: Schema.String,
  notice: Schema.String,
  removal: Schema.NullOr(Removal),
  error: Schema.String,
})
export type PanelModel = typeof PanelModel.Type

/** The kinds `accounts.adopt` finds a login of on this machine. */
const CliKind = Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity'])

const GuardAction = Schema.Literals(['status', 'trust', 'revoke'])
type GuardAction = typeof GuardAction.Type

export const PanelMessage = UiSchema.TaggedEnum({
  Loaded: { accounts: Schema.Array(AccountView), now: Schema.Number, focus: Schema.String },
  /** The accounts another view of this page read last, or none: drawn until this panel's own read answers. */
  Held: { accounts: Schema.Array(AccountView), now: Schema.Number, focus: Schema.String },
  /** The list could not be read; what is drawn stays. */
  ListFailed: { message: Schema.String },
  /** The first read is still running after ten seconds. */
  StillWaiting: {},
  /** Try again, after a list that could not be read. */
  PressedRetry: {},
  LoadedRecovery: { recovery: Schema.Array(RecoveryEntry) },
  RecoveryFailed: { message: Schema.String },
  LoadedSettings: { settings: AccountModelSettings },
  /** One provider's allowed models: its line under the group, or the answer a change left. */
  LoadedProviderModels: { provider: ProviderModels },
  ProviderModelsFailed: { kind: AccountKind, message: Schema.String },
  /** Change, under a provider's row: the checklist opens on the list that stands. */
  PressedProviderModels: { kind: AccountKind },
  /** Cancel: the checklist closes and nothing is written. */
  ClosedProviderModels: {},
  PickedProviderMode: { mode: Schema.Literals(['every', 'only']) },
  ToggledProviderModel: { id: Schema.String },
  ToggledProviderFold: {},
  /** Save: one `accounts.models.allow` call, either the whole list or the list taken away. */
  SavedProviderModels: {},
  /** Retry, after a provider's allowed models could not be read. */
  RetriedProviderModels: { kind: AccountKind },
  InUse: { removal: Removal },
  CancelRemoval: {},
  ConfirmRemoval: {},
  OpenUse: { use: ModelUse },
  SettingsFailed: { account: Schema.String, message: Schema.String },
  /** Retry, after models that could not be read. */
  RetriedSettings: { account: Schema.String },
  LoadedRules: { rules: Schema.Array(AccountRule) },
  LoadedResets: { account: Schema.String, card: ResetAnswer, result: Schema.String },
  PressedReset: { action: ResetAction },
  AskedReset: { open: Schema.Boolean },
  PickedResetMinutes: { value: Schema.String },
  LoadedGuardHook: { answer: GuardHookAnswer },
  /** Settings' Shell guard: trust or revoke the Codex guard hook, or ask Codex again. */
  PressedGuardHook: { account: Schema.String, action: GuardAction },
  /** Usage's Budgets: Settings › Budgets, where the account's rules are configured. */
  PressedBudgets: {},
  PressedSignIn: {},
  Changed: { notice: Schema.String },
  Failed: { message: Schema.String },
  Selected: { target: Schema.String },
  PressedBack: {},
  ProfileCopied: { notice: Schema.String },
  /** This panel's URL state, as it opened or as Back and Forward left it. */
  ReadUrl: { q: Schema.String },
  TypedQuery: { value: Schema.String },
  TypedModelQuery: { value: Schema.String },
  PickedTab: { tab: Tab },
  OpenedMenu: { target: Schema.String, x: Schema.Number, y: Schema.Number },
  ClosedMenu: {},
  PickedMenu: { value: Schema.String },
  /** `ai-accounts.listOff` as it stands, read or just written. */
  LoadedListOff: { listOff: ListOff },
  /** The setting changed on the server: this panel reads it again. */
  ListOffChanged: {},
  ToggledRevealed: {},
  ToggledShown: { account: Schema.String, enabled: Schema.Boolean },
  TypedMaximum: { window: Schema.String, value: Schema.String },
  ChangedMaximum: { account: Schema.String, window: Schema.Literals(['weekly', 'monthly', 'session']), value: Schema.String },
  ToggledReset: { account: Schema.String, enabled: Schema.Boolean },
  ToggledExtraUsage: { account: Schema.String, enabled: Schema.Boolean },
  ToggledSpendCredit: { account: Schema.String, enabled: Schema.Boolean },
  ToggledRunVibe: { account: Schema.String, enabled: Schema.Boolean },
  ToggledCards: { account: Schema.String, cards: AccountCards },
  PickedMode: { value: Schema.String },
  PickedDefaultEffort: { value: Schema.String },
  PickedEffort: { model: Schema.String, value: Schema.String },
  PickedWindow: { model: Schema.String, value: Schema.String },
  ToggledModel: { model: Schema.String, shown: Schema.Boolean },
  ToggledFavorite: { model: Schema.String, favorite: Schema.Boolean },
  ToggledFold: {},
  ToggledAddingModel: {},
  TypedCustomModel: { value: Schema.String },
  SubmittedCustomModel: {},
  TypedName: { value: Schema.String },
  SubmittedName: {},
  CancelledName: {},
  ToggledRecovery: {},
  PressedLiftHold: { account: Schema.String },
  PressedCheck: { account: Schema.String },
  /** `No local profile`: adopt this machine's login of the account's kind (`accounts.adopt`), as Settings' Adopt does. */
  PressedAdopt: { kind: CliKind },
  PressedAddAccount: {},
  ClosedAddAccount: { added: Schema.String },
  PressedMove: { account: Schema.String, direction: Schema.Literals(['earlier', 'later']) },
  /** A row dropped in front of `before` in its kind, or at its end when `before` is null. */
  DroppedAccount: { account: Schema.String, before: Schema.NullOr(Schema.String) },
  DraggedAccount: { account: Schema.String },
  DraggedOver: { account: Schema.String, edge: DropEdge },
  DragLeft: { account: Schema.String },
  DragEnded: {},
})
export type PanelMessage = typeof PanelMessage.Type

/** The panel's component definition: its view fragments (`panel-detail.ts`, `panel-models.ts`) draw with its helper. */
export const PanelDef = Html.component({ name: 'AiAccountsPanel', model: PanelModel, message: PanelMessage, events: IslandEvents })

const failed = (error: unknown) => Effect.succeed(PanelMessage.Failed({ message: describeError(error) }))

/** The server answers the whole list at once and can take most of a minute while it reads quotas: later than this, it is lost. */
const slowestList = '1 minute'

/** The accounts, read again after each change but the threads they work for; `focus` is the account the panel was opened on. */
export const liveAccounts = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient
    const focus = (yield* IslandParams).account ?? ''

    return LiveRead.follow({
      changes: changeEvents({ watch: [accountWatch(change => change !== 'working')], reloads: true }),
      read: Effect.all({ accounts: client.invoke(accountsList, {}), now: Clock.currentTimeMillis }).pipe(
        Effect.map(answer => PanelMessage.Loaded({ ...answer, focus })),
      ),
      failed: error => PanelMessage.ListFailed({ message: describeError(error) }),
      answersWithin: slowestList,
    })
  }),
)

/** Reads whether the list draws the accounts turned off; a server that cannot say leaves every account drawn. */
export class LoadListOff extends Command.Service<LoadListOff>()('ai-accounts-panel/LoadListOff', { args: {}, success: PanelMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invokeById('config.get', { keys: [listOffKey] }, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ConfiguredListOff)),
          Effect.map(({ settings }) => settings[0]?.value ?? 'show'),
          Effect.orElseSucceed(() => 'show' as const),
          Effect.map(listOff => PanelMessage.LoadedListOff({ listOff })),
        )
    }),
  )
}

/** The list menu's Hide or Show accounts turned off: the setting itself, so every page and the next visit follow it. */
export class SaveListOff extends Command.Service<SaveListOff>()('ai-accounts-panel/SaveListOff', { args: { listOff: ListOff }, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ listOff }) =>
        client.invokeById('config.set', { key: listOffKey, value: listOff }).pipe(Effect.as(PanelMessage.LoadedListOff({ listOff })), Effect.catch(failed))
    }),
  )
}

/** One signal per change of `ai-accounts.listOff`, from Settings, the CLI or another page. */
export const listOffChanges = changeSignals({ settings: key => key === listOffKey })

/** The accounts the page already holds: the status bar reads the same list, so a busy server leaves no empty panel. */
export class DrawHeld extends Command.Service<DrawHeld>()('ai-accounts-panel/DrawHeld', { args: {}, success: PanelMessage }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const focus = (yield* IslandParams).account ?? ''

      return () =>
        Effect.map(Clock.currentTimeMillis, now =>
          PanelMessage.Held({ accounts: Option.getOrElse(heldAnswer(client, accountsList, {}), () => []), now, focus }),
        )
    }),
  )
}

/** What routing skips and why, read only while Quota recovery is open: the list never waits for it. */
export class LoadRecovery extends Command.Service<LoadRecovery>()('ai-accounts-panel/LoadRecovery', { args: {}, success: PanelMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        client.invoke(accountsRecovery, {}).pipe(
          Effect.map(recovery => PanelMessage.LoadedRecovery({ recovery })),
          Effect.catch(error => Effect.succeed(PanelMessage.RecoveryFailed({ message: describeError(error) }))),
        )
    }),
  )
}

/** One account's models with its own settings (`accounts.modelSettings`). */
export class LoadSettings extends Command.Service<LoadSettings>()('ai-accounts-panel/LoadSettings', {
  args: { account: Schema.String },
  success: PanelMessage,
  mode: 'switch',
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ account }: { readonly account: string }) =>
        client.invoke(accountsModelSettings, { account }).pipe(
          Effect.map(settings => PanelMessage.LoadedSettings({ settings })),
          Effect.catch(error => Effect.succeed(PanelMessage.SettingsFailed({ account, message: describeError(error) }))),
        )
    }),
  )
}

export class ResetCommand extends Command.Service<ResetCommand>()('ai-accounts-panel/ResetCommand', {
  args: ResetArgs.fields,
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const read = (account: string) =>
        client.invokeById('codex-resets.available', { account }, { readOnly: true }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(ResetAnswer)),
          Effect.orElseSucceed(() => null),
        )

      return (args: typeof ResetArgs.Type) =>
        Effect.gen(function* () {
          const { account, identity, credit, action, minutes } = args
          let result = ''
          if (action === 'enable' || action === 'disable') {
            const ok = yield* client.invokeById('codex-resets.automatic', { account, identity, enabled: action === 'enable', minutes })
            if (ok !== true) result = 'Could not change the setting. Check saved resets again.'
          } else if (action !== 'read') {
            const answer = yield* client.invokeById('codex-resets.saved', { account, identity, credit, action })
            if (typeof answer === 'string' && action === 'use') result = answer
          }
          const card = yield* read(account)

          return PanelMessage.LoadedResets({ account, card, result })
        }).pipe(Effect.catch(error => Effect.succeed(PanelMessage.LoadedResets({ account: args.account, card: null, result: describeError(error) }))))
    }),
  )
}

/** One Codex account's guard hook: read, trusted or revoked through `accounts.guardHook*`; the answer is Codex's own status after it. */
export class GuardHook extends Command.Service<GuardHook>()('ai-accounts-panel/GuardHook', {
  args: { account: Schema.String, action: GuardAction },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const answer = (account: string, action: GuardAction) => {
        if (action === 'trust') return client.invoke(accountsGuardHookTrust, { account })
        if (action === 'revoke') return client.invoke(accountsGuardHookRevoke, { account, confirm: true })
        return client.invoke(accountsGuardHook, { account })
      }

      return ({ account, action }: { readonly account: string; readonly action: GuardAction }) =>
        answer(account, action).pipe(
          Effect.map(answer => PanelMessage.LoadedGuardHook({ answer })),
          Effect.catch(failed),
        )
    }),
  )
}

/** The budget rules on accounts (by id: budgets depends on this plugin); nothing when budgets is off. */
export class LoadRules extends Command.Service<LoadRules>()('ai-accounts-panel/LoadRules', { args: {}, success: PanelMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return () =>
        RuleWords.read().pipe(
          Effect.provideService(KernelClient, client),
          Effect.map(rules => PanelMessage.LoadedRules({ rules })),
        )
    }),
  )
}

/** The kinds with a list of their own: API-key providers get one later (step 7 of `plans/work/provider-models.md`). */
const providerKinds = ['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity'] as const

/**
 * Every provider's allowed models, read beside the list (`accounts.models.allowed`), so a group's second line is drawn
 * with its accounts and no press is needed to see it. One message per answer; a provider that cannot be read says so in
 * its own row. Read again whenever the list is (`asked`), as the list itself is.
 */
export const liveProviderModels = Stream.unwrap(
  Effect.gen(function* () {
    const client = yield* KernelClient

    return Stream.fromIterable(providerKinds).pipe(
      Stream.mapEffect(
        kind =>
          client.invoke(accountsModelsAllowed, { kind }).pipe(
            Effect.map(provider => PanelMessage.LoadedProviderModels({ provider })),
            Effect.catch(error => Effect.succeed(PanelMessage.ProviderModelsFailed({ kind, message: describeError(error) }))),
          ),
        { concurrency: 3 },
      ),
    )
  }),
)

/**
 * One provider's allowed models (`accounts.models.allowed`), read on demand: Retry after a failed read.
 */
export class LoadProviderModels extends Command.Service<LoadProviderModels>()('ai-accounts-panel/LoadProviderModels', {
  args: { kind: AccountKind },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ kind }: { readonly kind: AccountKind }) =>
        client.invoke(accountsModelsAllowed, { kind }).pipe(
          Effect.map(provider => PanelMessage.LoadedProviderModels({ provider })),
          Effect.catch(error => Effect.succeed(PanelMessage.ProviderModelsFailed({ kind, message: describeError(error) }))),
        )
    }),
  )
}

/**
 * The one write of a provider's list (`accounts.models.allow`): the whole list a person ticked, or the list taken away.
 * The answer is that provider again, so the row reads exactly what was written and never guesses.
 */
export class WriteProviderModels extends Command.Service<WriteProviderModels>()('ai-accounts-panel/WriteProviderModels', {
  args: {
    kind: AccountKind,
    only: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
    every: Schema.optionalKey(Schema.Boolean),
  },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ kind, only, every }: { readonly kind: AccountKind; readonly only?: ReadonlyArray<string> | undefined; readonly every?: boolean | undefined }) =>
        client.invoke(accountsModelsAllow, every === true ? { kind, every: true } : { kind, only: [...(only ?? [])] }).pipe(
          Effect.map(provider => PanelMessage.LoadedProviderModels({ provider })),
          Effect.catch(failed),
        )
    }),
  )
}

/** One change to the account's models; the answer is the whole table again, so the panel never guesses. */
export class ChangeSettings extends Command.Service<ChangeSettings>()('ai-accounts-panel/ChangeSettings', {
  args: { change: AccountModelSettingsChange },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return ({ change }: { readonly change: AccountModelSettingsChange }) =>
        client.invoke(accountsModelSettingsUpdate, change).pipe(
          Effect.map(settings => PanelMessage.LoadedSettings({ settings })),
          Effect.catch(error =>
            Effect.succeed(
              error._tag === 'InvalidAccount' && error.modelUses !== undefined && change.removeModel !== undefined
                ? PanelMessage.InUse({ removal: { account: change.account, model: change.removeModel, uses: error.modelUses } })
                : PanelMessage.Failed({ message: describeError(error) }),
            ),
          ),
        )
    }),
  )
}

/**
 * What a write did, said in the page's toast (the thread list's, one at a time, gone on its own): a line in the panel's
 * header shifted the page and stayed (owner 2026-12-11, "Renamed to ClaudeWork." under the title).
 */
const toast = (notice: string) => (notice === '' ? Effect.void : Effect.sync(() => toasts.show({ message: notice })))

/** The account writes a press asks for: each one operation, then the list reads again. */
const AccountWrite = Schema.Union([
  Schema.TaggedStruct('Enable', { account: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct('Rename', { account: Schema.String, displayName: Schema.String }),
  Schema.TaggedStruct('Maximum', { account: Schema.String, window: Schema.Literals(['weekly', 'monthly', 'session']), value: Schema.String }),
  Schema.TaggedStruct('Reset', { account: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct('ExtraUsage', { account: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct('SpendCredit', { account: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct('RunVibe', { account: Schema.String, enabled: Schema.Boolean }),
  Schema.TaggedStruct('Cards', { account: Schema.String, cards: AccountCards }),
  Schema.TaggedStruct('Move', { account: Schema.String, direction: Schema.Literals(['earlier', 'later']) }),
  Schema.TaggedStruct('Place', { account: Schema.String, before: Schema.NullOr(Schema.String) }),
  Schema.TaggedStruct('Check', { account: Schema.String }),
  Schema.TaggedStruct('LiftHold', { account: Schema.String }),
  Schema.TaggedStruct('Adopt', { kind: CliKind }),
])
type AccountWrite = typeof AccountWrite.Type

export class WriteAccount extends Command.Service<WriteAccount>()('ai-accounts-panel/WriteAccount', {
  args: { write: AccountWrite },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient

      const run = (write: AccountWrite): Effect.Effect<string, unknown> => {
        return Match.valueTags(write, {
          Enable: write => {
            return Effect.as(
              client.invoke(write.enabled ? accountsEnable : accountsDisable, { account: write.account }),
              write.enabled ? 'Turned on: routing and the model picker offer it.' : 'Turned off: routing and the model picker skip it.',
            )
          },
          Rename: write =>
            Effect.as(client.invoke(accountsUpdate, { account: write.account, displayName: write.displayName }), `Renamed to ${write.displayName}.`),
          Maximum: write =>
            Effect.as(
              client.invoke(accountsUpdate, {
                account: write.account,
                maximumWindow: write.window,
                ...(write.value === '' ? { clearMaximum: true } : { maximumPercent: Number(write.value) }),
              }),
              write.value === '' ? 'Maximum cleared.' : `Up to ${write.value}% of ${write.window} usage.`,
            ),
          Reset: write =>
            Effect.as(
              client.invoke(accountsUpdate, { account: write.account, useFullyBeforeAnnouncedReset: write.enabled }),
              write.enabled ? 'Maximum pauses before announced regular resets when Codex resets is enabled.' : 'Maximum stays in effect.',
            ),
          ExtraUsage: write => {
            return Effect.as(
              client.invoke(accountsUpdate, { account: write.account, allowExtraUsage: write.enabled }),
              write.enabled ? 'Spent plan windows draw paid extra usage.' : 'Spent plan windows stop this account instead of drawing overage.',
            )
          },
          SpendCredit: write =>
            Effect.as(
              client.invoke(accountsUpdate, { account: write.account, spendCredit: write.enabled }),
              write.enabled ? 'API credit is on.' : 'API credit is off: nothing is billed to this key.',
            ),
          RunVibe: write =>
            Effect.as(
              client.invoke(accountsUpdate, { account: write.account, runVibe: write.enabled }),
              write.enabled ? 'Vibe is on.' : 'Vibe is off: no thread starts a Vibe turn.',
            ),
          Cards: write => Effect.as(client.invoke(accountsUpdate, { account: write.account, cards: write.cards }), ''),
          Move: write => Effect.as(client.invoke(accountsMove, { account: write.account, direction: write.direction }), ''),
          Place: write => Effect.as(client.invoke(accountsMove, { account: write.account, before: write.before }), ''),
          Check: write => {
            return Effect.gen(function* () {
              yield* client.invoke(accountsStatus, { account: write.account })
              yield* client.invoke(accountsQuota, { account: write.account })

              // The answer is the status itself (and its `Checked …` time), not a line above the panel.
              return ''
            })
          },
          LiftHold: write => Effect.as(client.invoke(accountsClearRefusal, { account: write.account }), 'Hold lifted: routing may try this account again.'),
          Adopt: write => {
            return client.invoke(accountsAdopt, { kinds: [write.kind] }).pipe(
              Effect.map(({ adopted, skipped }) => {
                const ids = adopted.map(account => account.id).join(', ')
                if (ids !== '') return `Adopted this machine’s login as ${ids}.`
                return skipped[0]?.reason ?? 'No login of this kind on this machine: sign in with its CLI first, then adopt it.'
              }),
            )
          },
        })
      }
      return ({ write }: { readonly write: AccountWrite }) =>
        run(write).pipe(
          Effect.tap(toast),
          Effect.map(notice => PanelMessage.Changed({ notice })),
          Effect.catch(failed),
        )
    }),
  )
}

/** Remove profile asks the person first; only a yes invokes `accounts.remove`. */
export class RemoveAccount extends Command.Service<RemoveAccount>()('ai-accounts-panel/RemoveAccount', {
  args: { account: Schema.String, name: Schema.String },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const dialogs = yield* PageDialog

      return ({ account, name }: { readonly account: string; readonly name: string }) =>
        askPerson<PanelMessage | 'yes'>(dialogs, {
          plugin: 'ai-accounts',
          title: `Remove ${name}?`,
          body: 'The route leaves the model picker. Credentials stay on disk.',
          confirmLabel: 'Remove profile',
          tone: 'danger',
          yes: 'yes',
          no: PanelMessage.Changed({ notice: '' }),
          busy: message => PanelMessage.Failed({ message }),
        }).pipe(
          Effect.flatMap(answer =>
            answer === 'yes'
              ? client.invoke(accountsRemove, { account, confirm: true }).pipe(
                  Effect.as(`${name} removed.`),
                  Effect.tap(toast),
                  Effect.map(notice => PanelMessage.Changed({ notice })),
                  Effect.catch(failed),
                )
              : Effect.succeed(answer),
          ),
        )
    }),
  )
}

export class CopyProfile extends Command.Service<CopyProfile>()('accounts-panel/CopyProfile', {
  args: { text: Schema.String, notice: Schema.String },
  success: PanelMessage,
}) {
  static readonly layer = this.toLayer(({ text, notice }) =>
    Effect.gen(function* () {
      if (!(yield* copyText(text))) return PanelMessage.Failed({ message: 'Could not copy. Allow clipboard access and try again.' })
      yield* toast(notice)

      return PanelMessage.ProfileCopied({ notice })
    }),
  )
}

export const panelLayers = [
  CopyProfile.layer,
  DrawHeld.layer,
  LoadListOff.layer,
  SaveListOff.layer,
  LoadRecovery.layer,
  LoadSettings.layer,
  LoadProviderModels.layer,
  WriteProviderModels.layer,
  LoadRules.layer,
  ChangeSettings.layer,
  WriteAccount.layer,
  GuardHook.layer,
  ResetCommand.layer,
] as const
