import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { CodexGuardHookStatus } from '@notrecode/agent-runtime-contracts/accounts'
import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import {
  Account,
  AccountCards,
  AccountId,
  AccountKind,
  AccountNotFound,
  AccountRef,
  AccountsError,
  AccountStoreFailure,
  AccountView,
  Count,
  InvalidAccount,
  Label,
  Millis,
} from './contracts.ts'

/**
 * The AI accounts panel's operations: renaming and ordering an account, its model curation, and the accounts routing
 * skips with their way out. Kept out of `contracts.ts`, which the status bar loads at boot, so the page pays for them
 * only when the panel opens.
 */

export const accountsUpdate = defineOperation({
  id: 'accounts.update',
  kind: 'mutation',
  asksAs: 'changes an account',
  exposure: ['admin'],
  description:
    "Sets a maximum with maximumWindow and maximumPercent or removes it with clearMaximum. A person must approve. Work already running can go slightly past it. Renames an account (`displayName`), changes whether routing may bill the provider's extra usage once its plan is spent (`allowExtraUsage`), limits an API-key account to named models (`models`), turns a Mistral API-key account's API credit on or off (`spendCredit`) or its Vibe turns (`runVibe`), draws its two quotas on one card or two (`cards`), or replaces its labels (`labels`; `council` keeps it for councils). Reverse by calling it again with the old value. Runs only when the person asked.",
  input: Schema.Struct({
    account: AccountId.annotate({ description: 'The account id, as `notre accounts list` prints it.' }),
    useFullyBeforeAnnouncedReset: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Use fully before an announced reset. Only the owner can change this on a Codex account.',
    }),
    maximumWindow: Schema.optionalKey(Schema.Literals(['session', 'weekly', 'monthly'])).annotate({ description: 'Usage window to limit or clear.' }),
    maximumPercent: Schema.optionalKey(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))).annotate({
      description: 'Maximum percentage of this window to use.',
    }),
    clearMaximum: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Remove the maximum for this window.' }),
    displayName: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120))).annotate({
      description: 'The name the account shows under.',
    }),
    allowExtraUsage: Schema.optionalKey(Schema.Boolean).annotate({
      description: "Let routing bill the provider's extra usage once the plan is spent.",
    }),
    spendCredit: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'A Mistral API-key account: false stops every spend of its API credit (the `mistral/*` models, and a Vibe turn whose subscription is spent) and keeps reading its budgets; true allows spending. Off by default.',
    }),
    runVibe: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'A Mistral API-key account: false starts no Vibe turn, on its key or on a Vibe sign-in, and keeps reading its budgets; true starts them again. On by default. Only the owner changes it, in person.',
    }),
    cards: Schema.optionalKey(AccountCards).annotate({
      description: 'A Mistral API-key account: `one` card in the accounts list for API credit and Vibe, or `two`, one for each. It stays one account.',
    }),
    models: Schema.optionalKey(Schema.NullOr(Schema.Array(Schema.String))).annotate({
      description: 'Only these `<provider>/<model>` ids; null allows every model again.',
    }),
    labels: Schema.optionalKey(Schema.Array(Label)).annotate({
      description:
        'The labels the account carries, replacing the current ones. `council` keeps it for councils: routing skips it unless a request asks for that label.',
    }),
  }),
  output: Account,
  error: AccountsError,
})

export const accountsMove = defineOperation({
  id: 'accounts.move',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Moves an account among the accounts of its kind, one place earlier or later or in front of another account of that kind: the order routing tries them in under the priority strategy and the order the accounts panel lists them in. Answers the kind in its new order. Runs only when the person asked.',
  input: Schema.Struct({
    account: AccountId,
    direction: Schema.optionalKey(Schema.Literals(['earlier', 'later'])).annotate({
      description: 'Move the account one place earlier or later among its kind.',
    }),
    before: Schema.optionalKey(Schema.NullOr(AccountId)).annotate({
      description: 'Instead of `direction`: the account of the same kind to put it in front of; null moves it to the end of its kind.',
    }),
  }),
  output: Schema.Array(Account),
  error: AccountsError,
})

/** A context window choice in tokens. */
const Tokens = Schema.Int.check(Schema.isGreaterThan(0))

/** One model of an account as the AI accounts panel and a model picker draw it: the account's own settings over the catalog's. */
export const AccountModelRow = Schema.Struct({
  /** As the account's CLI or provider names it (`gpt-6-luna`, `deepseek/deepseek-chat`). */
  id: Schema.String,
  /** The reasoning efforts this account's runtime takes for the model; empty: the model takes none. */
  efforts: Schema.Array(ReasoningEffort),
  /** This account's own effort for the model; null: Auto (the account default, else the provider's). */
  effort: Schema.NullOr(ReasoningEffort),
  /** What Auto means here: the account's default effort when the model takes it, else null (the provider decides). */
  autoEffort: Schema.NullOr(ReasoningEffort),
  /** The catalog's context window, when the model catalog knows it. */
  contextWindow: Schema.NullOr(Tokens),
  /** Smaller windows this account may cap the model to. */
  contextWindowChoices: Schema.Array(Tokens),
  /** This account's own cap; null: the catalog's window. */
  contextWindowOverride: Schema.NullOr(Tokens),
  /** Offered in the model picker for this account. */
  shown: Schema.Boolean,
  favorite: Schema.Boolean,
  /** Added by hand (`addModel`), not returned by the catalog. */
  custom: Schema.Boolean,
  /** Something about the row is this account's own choice rather than the provider default. */
  overridden: Schema.Boolean,
})
export type AccountModelRow = typeof AccountModelRow.Type

export const AccountModelSettings = Schema.Struct({
  account: AccountId,
  kind: AccountKind,
  /** True: the provider defaults apply and this account's customizations are kept but paused. */
  inherit: Schema.Boolean,
  /** The effort every model that takes one uses when it has none of its own; null: Auto. */
  defaultEffort: Schema.NullOr(Schema.String),
  /** The efforts `defaultEffort` may take: every one some model of the account takes, each used by the models that take it. */
  effortChoices: Schema.Array(ReasoningEffort),
  /** Every model in this account's order: favourites first, then the order the account chose, then the catalog's. */
  models: Schema.Array(AccountModelRow),
  shown: Count,
  available: Count,
  /** How the model list was learned, in one line a panel can show. */
  catalog: Schema.Struct({ state: Schema.Literals(['discovered', 'configured', 'unread', 'excluded', 'unavailable']), detail: Schema.String }),
})
export type AccountModelSettings = typeof AccountModelSettings.Type

export const accountsModelSettings = defineOperation({
  id: 'accounts.modelSettings',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One account's models with its own settings over the catalog's: which are shown in the model picker, favourites, order, reasoning effort, context window cap, models added by hand, and whether the account inherits the provider defaults. A subscription account's list is its CLI's own catalog (read in its profile at most once per catalog TTL, spending no tokens); an API key's is models.list for its provider. Read-only.",
  input: AccountRef,
  output: AccountModelSettings,
  error: AccountsError,
})

const ModelName = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,159}$/))

export const AccountModelSettingsChange = Schema.Struct({
  account: AccountId,
  /** true: use the provider defaults (customizations are kept, paused); false: this account's own settings apply. */
  inherit: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true`: use the provider defaults; `false`: this account’s own settings apply.' }),
  /** The account-wide effort; null: Auto. */
  defaultEffort: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'The account-wide reasoning effort; `null`: Auto.' }),
  /** The model the per-model fields below change, as accounts.modelSettings lists it. */
  model: Schema.optionalKey(ModelName).annotate({ description: 'The model the per-model fields change, as accounts.modelSettings lists it.' }),
  shown: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Show the model in the picker (`true`) or hide it (`false`).' }),
  favorite: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Star the model (`true`) or unstar it (`false`).' }),
  /** One of the model's efforts; null: Auto. */
  effort: Schema.optionalKey(Schema.NullOr(Schema.String)).annotate({ description: 'One of the model’s efforts; `null`: Auto.' }),
  /** A cap in tokens below the catalog's window; null: the catalog's window. */
  contextWindow: Schema.optionalKey(Schema.NullOr(Tokens)).annotate({
    description: 'A cap in tokens below the catalog’s window; `null`: the catalog’s window.',
  }),
  /** Moves `model` one place in this account's order. */
  move: Schema.optionalKey(Schema.Literals(['up', 'down'])).annotate({ description: 'Moves `model` one place in this account’s order.' }),
  /** A model id the catalog does not return, offered for this account from now on. */
  addModel: Schema.optionalKey(ModelName).annotate({ description: 'A model id the catalog does not return, offered for this account from now on.' }),
  /** A model added by hand, removed again. */
  forceRemoveModel: Schema.optionalKey(Schema.Boolean).annotate({
    description: 'Remove a hand-added model even if routes still name it. Only when the person explicitly accepts that those routes may fail.',
  }),
  removeModel: Schema.optionalKey(ModelName).annotate({ description: 'A model added by hand, removed again.' }),
  /** true: show every model in the picker; false: hide them all. */
  showAll: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true`: show every model in the picker; `false`: hide them all.' }),
})
export type AccountModelSettingsChange = typeof AccountModelSettingsChange.Type

export const accountsModelSettingsUpdate = defineOperation({
  id: 'accounts.modelSettings.update',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Changes one account's model settings and answers them as accounts.modelSettings does: show or hide a model in the picker, star it, move it, set its reasoning effort or context window cap, add or remove a model by id, show or hide all, set the account's default effort, or switch between the provider defaults and this account's own settings. A per-model change names `model`. Changing anything but a context window switches the account to its own settings. Every change is reversible by the opposite value. Runs only when the person asked.",
  input: AccountModelSettingsChange,
  output: AccountModelSettings,
  error: AccountsError,
})

/** One model of a provider as its Allowed models row draws it. */
export const ProviderModelRow = Schema.Struct({
  /** As that provider's CLI names it (`claude-opus-5-6`, `opencode-go/kimi-k3`). */
  id: Schema.String,
  /** The provider's list names it, so a turn may run it: every model when nobody set a list. */
  allowed: Schema.Boolean,
  /** That provider's CLI lists it now; without a read, the ids this build keeps for it. */
  offered: Schema.Boolean,
  /** An alias row (`opus`): the exact id it resolves to in this catalog; `null` for an exact id. */
  aliasOf: Schema.NullOr(Schema.String),
})
export type ProviderModelRow = typeof ProviderModelRow.Type

export const ProviderModels = Schema.Struct({
  kind: AccountKind,
  /** The accounts of this provider that follow the list, whatever they were added before or after it. */
  accounts: Schema.Array(AccountId),
  /** `null`: nobody set a list, so every model this provider offers is allowed, including the ones it ships later. */
  list: Schema.NullOr(Schema.Array(Schema.String)),
  models: Schema.Array(ProviderModelRow),
  counts: Schema.Struct({
    allowed: Count,
    offered: Count,
    /** What that provider's CLI offers and the list leaves out: the models a person may still turn on. */
    notAllowed: Count,
    accounts: Count,
  }),
  /** Where the list bites beyond this app: Claude Code's own profile file, or this app alone. */
  enforcedBy: Schema.Literals(['claude-profile', 'app']),
  /** Enabled accounts of this provider whose CLI profile does not carry the list yet. */
  outOfSync: Count,
  /**
   * Accounts whose CLI profile keeps settings this installation cannot prove it wrote: stopping the list cannot lift
   * them from here, and a hand has to, so a person is told rather than promised the limit is gone.
   */
  leftInPlace: Schema.Struct({ accounts: Schema.Array(AccountId), keys: Schema.Array(Schema.String) }),
  /** One sentence about what the last change left behind, for the panel to show; `null` when nothing was left. */
  note: Schema.NullOr(Schema.String),
})
export type ProviderModels = typeof ProviderModels.Type

export const ProviderRef = Schema.Struct({
  kind: AccountKind.annotate({ description: 'The provider: `claude`, `codex`, `opencode`, `copilot`, `vibe` or `antigravity`.' }),
})

export const accountsModelsAllowed = defineOperation({
  id: 'accounts.models.allowed',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One provider's allowed models: the ids a person set (`ai-accounts.cli.<kind>.only`, which every account of that provider follows, the ones added later too), the ids that provider's CLI offers, which of those the list leaves out, the accounts it covers, where it bites beyond this app, and how many accounts still lack it. `list` null means nobody set one, so every model is allowed. Reads the recorded catalog only: no CLI starts. Read-only.",
  input: ProviderRef,
  output: ProviderModels,
  error: AccountsError,
})

/** The whole list one change states, the ids it adds or takes out, or `every` on its own to take the list away. */
const ProviderModelsChange = Schema.Struct({
  kind: AccountKind.annotate({ description: 'The provider whose list changes: `claude`, `codex`, `opencode`, `copilot`, `vibe` or `antigravity`.' }),
  only: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'The whole list, replacing the one that stands, in this order: what “Only selected” saves. With no list set it states one from nothing. Not with `allow`, `disallow` or `every`.',
  }),
  allow: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description:
      'Model ids to add to this provider’s list, in this order, as that CLI names them (an alias such as `opus` becomes the model it names). With no list set every model is already allowed, so it changes nothing.',
  }),
  disallow: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)).annotate({
    description: 'Model ids to take out of this provider’s list. With no list set it starts from the models that provider’s CLI offers now.',
  }),
  every: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      '`true`: take the list away, so every model this provider offers is allowed again, including the ones it ships later. Not with `only`, `allow` or `disallow`.',
  }),
})
export const accountsModelsAllow = defineOperation({
  id: 'accounts.models.allow',
  kind: 'mutation',
  idempotent: true,
  exposure: ['admin'],
  description:
    "Changes which models one provider allows: states the whole list (`only`), adds ids, takes ids out, or takes the list away so every model is allowed again, including the ones a provider ships later. Every account of that provider follows the new list, the ones added later too. A change is a person's answer: an agent asks, and nothing is written until that answer, each call, and the card names every model it adds and takes away; a change that cannot be applied — two intents, a name no model resolves to, a list that would leave the provider allowing nothing — is refused before anyone is asked, with the way out. Answers the provider as accounts.models.allowed does. Runs only when the person asked.",
  input: ProviderModelsChange,
  output: ProviderModels,
  error: AccountsError,
})

export const RecoveryEntry = Schema.Struct({
  account: AccountId,
  displayName: Schema.String,
  kind: AccountKind,
  /** `exhausted`: routing skips it until `until`; `signed-out`: until a status check sees it signed in. */
  state: Schema.Literals(['exhausted', 'signed-out']),
  until: Schema.NullOr(Millis),
  reason: Schema.String,
  /** The next step, in words, with the command. */
  hint: Schema.String,
})
export type RecoveryEntry = typeof RecoveryEntry.Type

export const accountsRecovery = defineOperation({
  id: 'accounts.recovery',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The enabled accounts routing skips right now and how each recovers: spent ones with the reset that frees them, signed-out ones with the sign-in to run. `account` narrows to one. Reads stored state only; no CLI runs.',
  input: Schema.Struct({ account: Schema.optionalKey(AccountId).annotate({ description: 'Only this account’s recovery row.' }) }),
  output: Schema.Array(RecoveryEntry),
  error: AccountsError,
})

export const accountsClearRefusal = defineOperation({
  id: 'accounts.clearRefusal',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Lifts the hold a provider's quota refusal put on an account (accounts.markRefused), for a plan topped up or reset early: routing may try it again now. A plan window the last quota read saw spent still holds until its reset. Reverse with accounts.markRefused. Runs only when the person asked.",
  input: AccountRef,
  output: AccountView,
  error: AccountsError,
})

export const accountPanelOperations = [
  accountsUpdate,
  accountsMove,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsModelsAllowed,
  accountsModelsAllow,
  accountsRecovery,
  accountsClearRefusal,
] as const

/** One Codex account's guard hook, as Codex reports it for that account's home. */
export const GuardHookAnswer = Schema.Struct({
  account: AccountId,
  codexHome: Schema.String,
  ...CodexGuardHookStatus.fields,
})

const GuardHookError = Schema.Union([AccountNotFound, InvalidAccount, AccountStoreFailure])

const accountField = AccountId.annotate({ description: 'The Codex account id, as `notre accounts list` prints it.' })

export const accountsGuardHook = defineOperation({
  id: 'accounts.guardHook',
  kind: 'query',
  description:
    "Whether a Codex account's home trusts notrecode's guard hook, as Codex itself reports it: until it does, Codex skips the hook and the account's turns run with the shell guard off. Starts a short-lived `codex app-server`; writes nothing.",
  input: Schema.Struct({ account: accountField }),
  output: GuardHookAnswer,
  error: GuardHookError,
})

export const accountsGuardHookTrust = defineOperation({
  id: 'accounts.guardHook.trust',
  kind: 'mutation',
  description:
    "Trusts notrecode's guard hook in a Codex account's home, through Codex's own app-server (it writes `hooks.state` in that home's config.toml), so the account's turns run with the shell guard on. Runs only when the person at this installation asked, by their own call.",
  input: Schema.Struct({ account: accountField }),
  output: GuardHookAnswer,
  error: GuardHookError,
})

export const accountsGuardHookRevoke = defineOperation({
  id: 'accounts.guardHook.revoke',
  kind: 'mutation',
  description:
    "Revokes the trust a Codex account's home gives notrecode's guard hook, removing only the entries trusted for notrecode's current hook command; the account's turns then run with the shell guard off. Requires confirm: true. Runs only when the person at this installation asked, by their own call.",
  input: Schema.Struct({ account: accountField, confirm: Schema.Literal(true) }),
  output: GuardHookAnswer,
  error: GuardHookError,
})

/** Kept beside the panel's other operations so the panel imports them without the server's guards. */
export const guardHookOperations = [accountsGuardHook, accountsGuardHookTrust, accountsGuardHookRevoke] as const

export type GuardHookAnswer = typeof GuardHookAnswer.Type

/** The optional codex-resets plugin supplies these answers for the Usage tab. */
export const SavedResetCard = Schema.Struct({
  name: Schema.String,
  email: Schema.NullOr(Schema.String),
  identity: Schema.NonEmptyString,
  availableCount: Schema.Int,
  /** The one that expires first: the only one a press uses. */
  next: Schema.NullOr(Schema.Struct({ credit: Schema.NonEmptyString, expiresAt: Schema.NullOr(Schema.Int) })),
  /** What a person should know before a press now, as one question: a free reset or the refill is near, or that is unknown. */
  caution: Schema.NullOr(Schema.String),
  /** An agent asked for one and nobody has answered yet. */
  requested: Schema.Boolean,
  unconfirmed: Schema.NullOr(Schema.String),
  automatic: Schema.Boolean,
  minutes: Schema.Int,
})
export const AutomaticResets = Schema.Struct({
  account: Schema.NonEmptyString,
  identity: Schema.NonEmptyString,
  enabled: Schema.Boolean,
  /** How long before its expiry a reset is used, whatever the usage. */
  minutes: Schema.Literals([5, 10, 15]),
})
