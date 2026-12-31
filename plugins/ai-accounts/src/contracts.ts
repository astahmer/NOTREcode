import { secretReferenceFormat } from '@notrecode/runtime-contracts/secret-reference'
import { idempotencyKeyField } from '@notrecode/kernel/idempotency-key'
import { ConfirmOptIn, defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'

export const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
export const Millis = Count.annotate({ description: 'Epoch milliseconds, from the Effect Clock.' })
const Percent = Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))

/** A subscription CLI (`claude`, `codex`, `opencode`, `copilot`, `vibe`) or an API key (`api`). */
export const accountKinds = ['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity', 'api'] as const
export const AccountKind = Schema.Literals(accountKinds)
export type AccountKind = typeof AccountKind.Type

export const AccountId = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,62}$/)).annotate({
  description: 'The account id, as `notre accounts list` prints it.',
})
export type AccountId = typeof AccountId.Type

/** `local`, or the id of a fleet worker the account's CLI profile lives on. */
export const localHost = 'local'
const AccountHost = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/))

const SecretReference = Schema.String.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_]*$/)).annotate({ format: secretReferenceFormat })
export const Label = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/))

const Announcement = Schema.Struct({
  kind: Schema.Literals(['regular', 'banked', 'forecast']),
  at: Millis,
  startsAt: Schema.Number,
  validUntil: Millis,
  missed: Count,
})

export const accountAnnouncement = defineOperation({
  id: 'accounts.announcement',
  kind: 'query',
  description: 'Current Codex announcement for the account guard. Returns null without a tracker.',
  input: Schema.Struct({}),
  output: Schema.NullOr(Announcement),
  error: Schema.Never,
})

export const AccountCards = Schema.Literals(['one', 'two'])
export type AccountCards = typeof AccountCards.Type

export const Account = Schema.Struct({
  id: AccountId,
  kind: AccountKind,
  displayName: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  host: AccountHost,
  /** The CLI's own config home for this account (`CLAUDE_CONFIG_DIR`, `CODEX_HOME`, XDG dirs, `COPILOT_HOME`, `VIBE_HOME`). Null for API keys. */
  profileDir: Schema.NullOr(Schema.String),
  /** API-key accounts: a `secret:ALIAS` reference, resolved server-side on use. Never the key. */
  secret: Schema.NullOr(SecretReference),
  /** API-key accounts: the `models` provider prefix the key pays for (`anthropic`, `openai`, `deepseek`, …). */
  provider: Schema.NullOr(Schema.String),
  enabled: Schema.Boolean,
  /** Lower runs first under the `priority` strategy and breaks ties under the others. */
  priority: Schema.Int,
  /** `council` keeps the account for councils: routing skips it unless a request asks for that label. */
  labels: Schema.Array(Label),
  /** API-key accounts: the only `<provider>/<model>` ids routing may send to this account; absent = every model. */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * notrecode's own routing policy, not a provider toggle: when false (the default) an account whose plan window is spent
   * counts as exhausted even if the provider would bill extra usage.
   */
  announcement: Schema.optionalKey(Announcement),
  useFullyBeforeAnnouncedReset: Schema.optionalKey(Schema.Boolean),
  maximums: Schema.optionalKey(
    Schema.Struct({ session: Schema.optionalKey(Percent), weekly: Schema.optionalKey(Percent), monthly: Schema.optionalKey(Percent) }),
  ),
  allowExtraUsage: Schema.Boolean,
  /**
   * A Mistral API-key account's switch: `false` sends nothing to its API credit, neither a `mistral/*` model nor a Vibe turn
   * whose subscription is spent, and its budgets are still read. Only explicit consent allows spending.
   */
  spendCredit: Schema.optionalKey(Schema.Boolean),
  /** A Mistral API-key account's other lane, its Vibe & Studio allowance: `false` lets no thread start a Vibe turn. */
  runVibe: Schema.optionalKey(Schema.Boolean),
  /** A Mistral API-key account in the accounts list: both lanes on one card, or a card for each. Still one account. */
  cards: Schema.optionalKey(AccountCards),
  /** The identity this account must be signed in as (an email, an organization or a provider login); a login reporting another identity fails. */
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))),
  createdAt: Millis,
})
export type Account = typeof Account.Type

/** `unverified`: an API key's secret resolves, and no provider answer has confirmed or refused it yet. */
export const AuthState = Schema.Literals(['authenticated', 'unverified', 'unauthenticated', 'unknown'])
export type AuthState = typeof AuthState.Type

/** The account a CLI reports as signed in: an email, an organization, or a provider login (a GitHub login). */
export const Identity = Schema.Struct({
  email: Schema.optionalKey(Schema.String),
  organization: Schema.optionalKey(Schema.String),
  login: Schema.optionalKey(Schema.String),
})
export type Identity = typeof Identity.Type

export const AuthStatus = Schema.Struct({
  account: AccountId,
  state: AuthState,
  /** What the CLI reported as the login method (`claude.ai`, `chatgpt`, `api-key`, …); never a credential. */
  method: Schema.NullOr(Schema.String),
  /** Who the CLI reported as signed in, when its status output names an email, an organization or a login. */
  identity: Schema.optionalKey(Identity),
  /** Why, in words, with the next step when it is not authenticated. */
  detail: Schema.String,
  /**
   * What the provider itself answered about an API key (a usage read it accepted, a turn it refused): a status check that
   * only sees the secret resolve keeps this reading, until accounts.clearRefusal lifts a refusal.
   */
  providerAnswer: Schema.optionalKey(Schema.Literals(['accepted', 'refused'])),
  /** The subscription plan the CLI's status names (`max`, `team`); absent when it names none. */
  plan: Schema.optional(Schema.String),
  /**
   * When the CLI says this sign-in ends, so the account has to be signed in again before then. Null: the CLI names no end
   * date, which is unknown, never "does not end". Absent: no check has asked yet, or the account signs in with a key.
   */
  signInEndsAt: Schema.optionalKey(Schema.NullOr(Millis)),
  /** When the CLI last answered with that date or without one. A usage read proves the sign-in but never counts as asking. */
  signInEndAskedAt: Schema.optionalKey(Millis),
  checkedAt: Millis,
})
export type AuthStatus = typeof AuthStatus.Type

/**
 * The `method` of a status that found no CLI profile for the account on this machine (a Vibe account imported with no
 * `VIBE_HOME`, or whose directory is gone): nothing was probed, and the panel offers to adopt this machine's login.
 */
export const noLocalProfile = 'no-local-profile'

export const QuotaWindow = Schema.Struct({
  id: Schema.String,
  label: Schema.String,
  /** `model` windows (a weekly Opus allowance, …) never make the whole account exhausted. */
  kind: Schema.Literals(['session', 'weekly', 'monthly', 'model', 'other']),
  usedPercent: Percent,
  resetsAt: Schema.NullOr(Millis),
  windowMinutes: Schema.NullOr(Count),
  /**
   * The routes a spent window blocks, when the provider bills several lanes on one account: `<provider>/*` for a
   * provider's models, `<provider>/<model>` for one of them, an account kind for a CLI lane. Absent on a plan window: it
   * holds the whole account (`*`), which is every window a subscription CLI reports.
   */
  gates: Schema.optionalKey(Schema.Array(Schema.String)),
  used: Schema.optionalKey(Schema.Number),
  limit: Schema.optionalKey(Schema.Number),
  currency: Schema.optionalKey(Schema.String),
})
export type QuotaWindow = typeof QuotaWindow.Type

/** Pay-as-you-go spend beyond the plan, as the provider reports it. Read-only: notrecode never toggles it. */
export const ExtraUsage = Schema.Struct({
  enabled: Schema.Boolean,
  usedPercent: Schema.NullOr(Percent),
  used: Schema.NullOr(Schema.Number),
  monthlyLimit: Schema.NullOr(Schema.Number),
  currency: Schema.NullOr(Schema.String),
})
export type ExtraUsage = typeof ExtraUsage.Type

export const Quota = Schema.Struct({
  account: AccountId,
  /** `unreported`: the signed-in CLI has no quota read. `unknown`: the plugin could not obtain a trustworthy reading. */
  state: Schema.Literals(['known', 'unreported', 'unknown']),
  windows: Schema.Array(QuotaWindow),
  extraUsage: Schema.NullOr(ExtraUsage),
  /** The subscription plan the quota reply names (`pro`, `plus`); absent when it names none. */
  plan: Schema.optional(Schema.String),
  /**
   * Every lane the reading names is spent, so routing skips the account everywhere. A reading that bills several lanes
   * (Mistral's API credit and Vibe & Studio allowance) is exhausted only once each of them is: a spent API credit says
   * nothing about the Vibe lane, so it stays `false` and `limitedRoutes` names the lane that is really spent.
   */
  exhausted: Schema.Boolean,
  exhaustedUntil: Schema.NullOr(Millis),
  /** The lanes a spent window blocks right now (`mistral/*`, `vibe`); empty when none is spent or the reading names none. */
  limitedRoutes: Schema.optionalKey(Schema.Array(Schema.String)),
  /** Least remaining percent over the plan windows; null when no amount was read. */
  remainingPercent: Schema.NullOr(Percent),
  reason: Schema.NullOr(Schema.String),
  checkedAt: Millis,
  /**
   * When every plan window was last read together, when that is earlier than `checkedAt`: a turn's own report renews the
   * reading but names only the window that binds, so the others are as old as this.
   */
  fullReadAt: Schema.optionalKey(Millis),
  /**
   * When a turn first reported less used than this reading holds, for the same reset: an event that came late, or a
   * reset inside the period. Turns cannot tell which, so the reading counts as no newer than this until the next quota read.
   */
  lowerSaidAt: Schema.optionalKey(Millis),
  /** The provider billed extra usage nobody allowed on this login: the account stays out until then, whatever its windows show. */
  billedUntil: Schema.optionalKey(Millis),
})
export type Quota = typeof Quota.Type

/** What is left of one plan window and when it resets. */
const WindowLeft = Schema.Struct({ percent: Percent, resetsAt: Schema.NullOr(Millis) })

/** What is left of the session and the week, read from the quota's first window of each kind; null without one. */
export const QuotaLeft = Schema.Struct({ session: Schema.NullOr(WindowLeft), week: Schema.NullOr(WindowLeft) })
export type QuotaLeft = typeof QuotaLeft.Type

export const AccountView = Schema.Struct({
  maximumReason: Schema.optionalKey(Schema.String),
  /** Paste on the account's host to open its official CLI. Only a profile that selects the login by itself has a command. */
  launchCommand: Schema.optionalKey(Schema.String),
  account: Account,
  /** The last status check, or null before the first one. */
  auth: Schema.NullOr(AuthStatus),
  /** The last quota read, or null before the first one. */
  quota: Schema.NullOr(Quota),
  /**
   * When `accounts.refresh` would next re-read this account through its CLI (a past time: due now); null while it reads
   * nothing (disabled, or spent with no known end). A view refreshes then instead of on a timer.
   */
  readDueAt: Schema.NullOr(Millis),
  /** The session and weekly windows of `quota` as what is left; the reads that list accounts set it. */
  left: Schema.optionalKey(QuotaLeft),
})
export type AccountView = typeof AccountView.Type

export class AccountNotFound extends Schema.TaggedError<AccountNotFound>()('AccountNotFound', {
  account: Schema.String,
  hint: Schema.String,
}) {}

export class AccountExists extends Schema.TaggedError<AccountExists>()('AccountExists', {
  account: Schema.String,
  hint: Schema.String,
}) {}

export const ModelUse = Schema.Struct({
  kind: Schema.Literals(['agent', 'thread', 'default']),
  id: Schema.String,
  setting: Schema.String,
})

export class InvalidAccount extends Schema.TaggedError<InvalidAccount>()('InvalidAccount', {
  modelUses: Schema.optionalKey(Schema.Array(ModelUse)),
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A CLI could not be run or answered in a shape we do not know. Never carries its stdout (it may hold account details). */
export class IdentityMismatch extends Schema.TaggedError<IdentityMismatch>()('IdentityMismatch', {
  account: AccountId,
  expected: Schema.String,
  actual: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class AccountCliFailure extends Schema.TaggedError<AccountCliFailure>()('AccountCliFailure', {
  account: Schema.String,
  kind: AccountKind,
  message: Schema.String,
  hint: Schema.String,
  /** The CLI ran out of the probe's bound instead of answering: a reading reports `unknown` rather than failing. */
  timedOut: Schema.optionalKey(Schema.Boolean),
}) {}

export class AccountStoreFailure extends Schema.TaggedError<AccountStoreFailure>()('AccountStoreFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

export const Skipped = Schema.Struct({ account: AccountId, reason: Schema.String })
export type Skipped = typeof Skipped.Type

export class NoAccountAvailable extends Schema.TaggedError<NoAccountAvailable>()('NoAccountAvailable', {
  kind: AccountKind,
  skipped: Schema.Array(Skipped),
  hint: Schema.String,
}) {}

export const AccountsError = Schema.Union([
  AccountNotFound,
  AccountExists,
  InvalidAccount,
  IdentityMismatch,
  AccountCliFailure,
  AccountStoreFailure,
  NoAccountAvailable,
])

export const AccountRef = Schema.Struct({
  account: AccountId.annotate({ description: 'The account id, as `notre accounts list` prints it.' }),
})

export const accountsList = defineOperation({
  id: 'accounts.list',
  kind: 'query',
  exposure: ['ui'],
  description: 'AI accounts (subscription CLIs and API keys), with their last known auth status and quota. Reads only stored state; no CLI runs.',
  input: Schema.Struct({ kind: Schema.optionalKey(AccountKind), host: Schema.optionalKey(AccountHost), enabled: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Array(AccountView),
  error: AccountsError,
})

/** Internal read for doctor. It asks for no approval and never returns a profile directory. */
export const accountsRemoved = defineOperation({
  id: 'accounts.removed',
  kind: 'query',
  description: 'Which of the given account names a person removed and has not added back, with the time of removal. Read-only.',
  input: Schema.Struct({ ids: Schema.Array(Schema.String) }),
  output: Schema.Array(Schema.Struct({ id: AccountId, removedAt: Millis })),
  error: AccountStoreFailure,
})

export const AccountsAddInput = Schema.Struct({
  id: Schema.optionalKey(AccountId).annotate({
    description:
      'The account id to create: lower-case letters, digits, "-" and "_", as `notre accounts list` prints existing ones; omitted, it is `<kind>-<n>`.',
  }),
  kind: AccountKind,
  displayName: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120))),
  host: Schema.optionalKey(AccountHost),
  profileDir: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^\//))).annotate({
    description:
      'An existing CLI profile to adopt, as an absolute path left as is (e.g. <home>/.claude); omitted makes a private 0700 folder under the profiles root.',
  }),
  secret: Schema.optionalKey(SecretReference).annotate({
    description:
      'An API-key account: the `secret:ALIAS` of its key. A copilot account: the `secret:ALIAS` of a GitHub token its CLI starts with (COPILOT_GITHUB_TOKEN), resolved on this machine at spawn instead of a `copilot login`.',
  }),
  provider: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]*$/))),
  priority: Schema.optionalKey(Schema.Int),
  labels: Schema.optionalKey(Schema.Array(Label)),
  allowExtraUsage: Schema.optionalKey(Schema.Boolean),
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))).annotate({
    description:
      'The identity the account must be signed in as: an email, an organization or a provider sign-in. A sign-in reporting another identity fails with IdentityMismatch.',
  }),
  enabled: Schema.optionalKey(Schema.Boolean),
  idempotencyKey: idempotencyKeyField,
})
export type AccountsAddInput = typeof AccountsAddInput.Type

/** The added account, whether adding it turned the agent-runtimes plugin on, and the one command to run next. */
export const AddedAccount = Schema.Struct({
  ...Account.fields,
  runtimesEnabled: Schema.optionalKey(Schema.Boolean),
  /** From the account's live sign-in status: `notre accounts sign-in <id>` while signed out, `notre models list` once it answers. */
  next: Schema.optionalKey(Schema.String),
})

export const accountsAdd = defineOperation({
  id: 'accounts.add',
  kind: 'mutation',
  asksAs: 'adds an account',
  exposure: ['admin'],
  description:
    "Adds an AI account. Subscription kinds get an isolated CLI profile folder (mode 0700), or adopt an existing one (`profileDir`); API keys store only a secret:ALIAS reference. Turns the agent-runtimes plugin on when the account's agent is not loaded (`runtimesEnabled`). Does not sign in: `next` names accounts.signIn while the profile is signed out. Runs only when the person asked.",
  input: AccountsAddInput,
  output: AddedAccount,
  error: AccountsError,
  idempotencyKey: input => input.idempotencyKey,
})

export const LoginInstructions = Schema.Struct({
  account: AccountId,
  host: AccountHost,
  /** The official CLI command, argv form. Empty for API keys. */
  command: Schema.Array(Schema.String),
  /** Variables that select this account's profile. Paths only, never credentials. */
  environment: Schema.Record(Schema.String, Schema.String),
  /** One copyable shell line (`CLAUDE_CONFIG_DIR='…' claude auth login`). */
  shell: Schema.String,
  /** What to do, in words. */
  instructions: Schema.String,
  /** Set when `interactive` ran the CLI: the status checked right after it exited. */
  status: Schema.NullOr(AuthStatus),
  /**
   * Set by `device`: the sign-in this machine's official CLI runs with its documented device flow, for the person who asked
   * from wherever they are. The page and the one-time code are answered to that caller only, while the login waits; the
   * notice raised in their inbox names the receipt and never the code.
   */
  device: Schema.optionalKey(
    Schema.Struct({
      /** Which login this is, as the waiting notice names it (`dl_…`). */
      receipt: Schema.String,
      state: Schema.Literals(['starting', 'waiting', 'completed', 'refused', 'cancelled', 'expired']),
      /** Present only while `waiting`: the provider's page to open and the code to enter there. */
      verificationUri: Schema.optionalKey(Schema.String),
      userCode: Schema.optionalKey(Schema.String),
      /** Minutes the CLI said the code lives, when it said. */
      expiresInMinutes: Schema.optionalKey(Schema.Number),
      /** Whether the inbox accepted the waiting notice for the caller (false with no inbox, or once the login stopped). */
      notified: Schema.Boolean,
    }),
  ),
})
export type LoginInstructions = typeof LoginInstructions.Type

export const accountsSignIn = defineOperation({
  id: 'accounts.signIn',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Signs an account in through its provider's official CLI, inside the account's own profile. `instructions` (default) returns the command and environment to run; `interactive` runs it attached to this process's terminal and then checks the status; `device` (codex, copilot) runs the CLI's documented device flow on this machine for a caller anywhere, answers them the page and one-time code, and raises a blocking notification in their inbox while it waits. notrecode never sees or stores the resulting tokens. Runs only when the person asked.",
  input: Schema.Struct({ account: AccountId, mode: Schema.optionalKey(Schema.Literals(['instructions', 'interactive', 'device'])) }),
  output: LoginInstructions,
  error: AccountsError,
})

export const accountsStatus = defineOperation({
  id: 'accounts.status',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Checks whether an account is signed in by asking its official CLI (`claude auth status`, `codex login status`, `opencode auth list`), or whether an API key's secret resolves. Bounded: a CLI that does not answer within the plugin's probeTimeoutMs (default 5 s) answers `unknown` with the command to run by hand. Records the result. Never reads token files.",
  input: AccountRef,
  output: AuthStatus,
  error: AccountsError,
})

/** One model an account may run, as its official CLI spells it (`opencode-go/kimi-k2-0905`, `opencode/deepseek-v4.1-flash-free`). */
export const AccountModel = Schema.Struct({
  id: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(160)),
  /** The agent the identifier runs on, from the account's own kind, so a picker groups rows per CLI. */
  agent: Schema.Literals(['opencode', 'codex', 'claude-code']),
})
export type AccountModel = typeof AccountModel.Type

export const accountsModels = defineOperation({
  id: 'accounts.models',
  kind: 'query',
  exposure: ['ui'],
  description:
    "The models one enabled account may run: Claude Code and Codex use the model picker's catalogue for this account. OpenCode runs `models --standalone` inside that account's own profile for its Go and free identifiers. Only a person at this machine or a caller granted accounts.models may ask.",
  input: AccountRef,
  output: Schema.Array(AccountModel),
  error: AccountsError,
})

export const accountsQuota = defineOperation({
  id: 'accounts.quota',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Reads and records usage windows through the official CLI where available. A signed-in Vibe CLI profile reports unreported quota; a read that fails or times out stays unknown. For a Mistral API-key account, reads API credit and Vibe & Studio from Mistral billing, each window naming the routes it applies to. Spends no tokens.',
  input: AccountRef,
  output: Quota,
  error: AccountsError,
})

export const accountsEnable = defineOperation({
  id: 'accounts.enable',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Lets routing use an account again. Does not sign in or start work. `verify: true` first checks the sign-in the way accounts.status does and refuses, with the next step, unless the account is signed in: the add-account flow adds a disabled account, then enables it only once verified. Runs only when the person asked.',
  input: Schema.Struct({
    ...AccountRef.fields,
    verify: Schema.optionalKey(Schema.Boolean).annotate({ description: 'Check the sign-in first and enable only an authenticated account.' }),
  }),
  output: Account,
  error: AccountsError,
})

export const accountsDisable = defineOperation({
  id: 'accounts.disable',
  kind: 'mutation',
  exposure: ['admin'],
  description: 'Stops routing to an account; its profile, sign-in and quota history stay. Reverse with accounts.enable. Runs only when the person asked.',
  input: AccountRef,
  output: Account,
  error: AccountsError,
})

export const accountsRemove = defineOperation({
  id: 'accounts.remove',
  kind: 'mutation',
  asksAs: 'removes an account',
  description:
    'Removes an account. Destructive: requires confirm: true. `deleteProfile: true` also deletes a profile folder notrecode created (never an adopted one), which signs that CLI profile out for good. Runs only when the person asked.',
  input: Schema.Struct({ account: AccountId, confirm: Schema.Literal(true), deleteProfile: Schema.optionalKey(Schema.Boolean) }),
  output: Schema.Struct({ account: AccountId, profileDeleted: Schema.Boolean }),
  error: AccountsError,
})

export const Refusal = Schema.Literals(['quota', 'auth'])

export const accountsMarkRefused = defineOperation({
  id: 'accounts.markRefused',
  kind: 'mutation',
  description:
    'Records that a provider refused an account, so routing skips it. `quota`: until `until` (default: the reset of its fullest plan window, else the configured cool-down). `auth`: until a status check (accounts.status) sees it signed in. Runs only when an agent CLI reports a refusal or the person asked.',
  input: Schema.Struct({
    account: AccountId,
    refusal: Refusal,
    message: Schema.String.check(Schema.isMaxLength(500)),
    until: Schema.optionalKey(Millis),
  }),
  output: AccountView,
  error: AccountsError,
})

/**
 * A window as a CLI names it on its turn stream (`five_hour`, `seven_day`, …): percent used when it said, the reset, and
 * whether it still admits work. The same shape as agent-runtimes' `ExternalRateLimitWindow`, so contracts stay importable
 * without the runtime.
 */
export const ObservedWindow = Schema.Struct({
  id: Schema.String,
  usedPercent: Schema.NullOr(Percent),
  resetsAt: Schema.NullOr(Millis),
  status: Schema.Literals(['allowed', 'warning', 'rejected']),
  /** The CLI said the provider already bills this turn beyond the plan. */
  overage: Schema.optionalKey(Schema.Boolean),
})
export type ObservedWindow = typeof ObservedWindow.Type

export const accountsObserveRateLimits = defineOperation({
  id: 'accounts.observeRateLimits',
  kind: 'mutation',
  description:
    "Records rate-limit windows an account's CLI reported on its own during a turn (Claude Code's rate_limit_event) as a fresh quota reading: merged into the last one, a rejected plan window exhausts the account until its reset, an admitted turn lifts an agent CLI exhaustion. Starts no process, spends no tokens. Runs only when an agent CLI reports a reading or the person asked.",
  input: Schema.Struct({ account: AccountId, windows: Schema.Array(ObservedWindow) }),
  output: Quota,
  error: AccountsError,
})

/** One quota reading held over a span: equal readings in a row are one span, from the first to the last time it was read. */
export const QuotaReadingSpan = Schema.Struct({ firstAt: Millis, lastAt: Millis, windows: Schema.Array(QuotaWindow) })
export type QuotaReadingSpan = typeof QuotaReadingSpan.Type

export const accountsQuotaHistory = defineOperation({
  id: 'accounts.quotaHistory',
  kind: 'query',
  exposure: ['ui'],
  description:
    "One account's recorded quota readings over a window, oldest first: each distinct reading with the first and last time it was read, starting with the one in force when the window opens. Only readings with windows are kept. Reads only stored state; no CLI runs.",
  input: Schema.Struct({
    account: AccountId,
    from: Millis.annotate({ description: 'Start of the window, epoch milliseconds, inclusive.' }),
    to: Millis.annotate({ description: 'End of the window, epoch milliseconds, exclusive.' }),
    thin: Schema.optionalKey(Schema.Struct({ every: Schema.Int.check(Schema.isGreaterThanOrEqualTo(60_000)), before: Millis })).annotate({
      description:
        'Of the readings begun before `before`, keep only the last one begun in each step of `every` milliseconds (steps counted from 1 January 1970 UTC); later ones all stay.',
    }),
  }),
  output: Schema.Struct({ readings: Schema.Array(QuotaReadingSpan) }),
  error: AccountsError,
})

export const accountsRefresh = defineOperation({
  id: 'accounts.refresh',
  kind: 'query',
  exposure: ['ui'],
  description:
    'Re-reads auth status and quota through the official CLIs for enabled accounts whose reading is stale (older than the TTL, or a plan window has reset since), concurrently and at most one read per account at a time; fresh and exhausted ones run nothing. Spends no tokens. Returns the accounts with their readings.',
  input: Schema.Struct({ kind: Schema.optionalKey(AccountKind), host: Schema.optionalKey(AccountHost) }),
  output: Schema.Array(AccountView),
  error: AccountsError,
})

export const Candidate = Schema.Struct({
  account: Account,
  remainingPercent: Schema.NullOr(Percent),
  lastUsedAt: Schema.NullOr(Millis),
  /**
   * What is left of the weekly or monthly plan window with the least left, and when it is lost: at that window's reset, or
   * when the sign-in ends if that comes first. Null when no reading names both.
   */
  expiring: Schema.NullOr(Schema.Struct({ remainingPercent: Percent, endsAt: Millis })),
})
export type Candidate = typeof Candidate.Type

export const RankInput = Schema.Struct({
  strategy: Schema.String,
  kind: AccountKind,
  thread: Schema.NullOr(Schema.String),
  candidates: Schema.Array(Candidate),
})

export const accountsRank = defineOperation({
  id: 'accounts.rank',
  kind: 'query',
  description:
    'Orders usable accounts for one strategy (matched by name): priority, most-remaining, expires-first, round-robin, sticky. Plugins add strategies with an impl matched on their name.',
  input: RankInput,
  output: Schema.Array(AccountId),
  error: AccountStoreFailure,
  seam: true,
  matchKey: input => input.strategy,
})

export const SelectInput = Schema.Struct({
  kind: AccountKind,
  /** API keys: the models provider prefix. */
  provider: Schema.optionalKey(Schema.String),
  /** The `<provider>/<model>` id the call is for: an account whose `models` allow-list omits it is skipped. */
  model: Schema.optionalKey(Schema.String),
  /** Defaults to `local`: CLIs that run in this process need a local profile. */
  host: Schema.optionalKey(AccountHost),
  /** Sticky routing and round-robin bookkeeping are per thread. */
  thread: Schema.optionalKey(Schema.String),
  /** Defaults to the plugin's `strategy` option. */
  strategy: Schema.optionalKey(Schema.String),
  /** Accounts that already failed this request. */
  exclude: Schema.optionalKey(Schema.Array(AccountId)),
  /** Only accounts carrying every label. */
  labels: Schema.optionalKey(Schema.Array(Label)),
})
export type SelectInput = typeof SelectInput.Type

export const Selection = Schema.Struct({
  account: Account,
  strategy: Schema.String,
  /** Why it is first: a person chose it for the thread, its cache holds the conversation, or the strategy ranked it so. */
  by: Schema.Literals(['pinned', 'warm', 'ranked']),
  /** The other usable accounts, in order: what a quota fallback tries next. */
  alternatives: Schema.Array(AccountId),
  skipped: Schema.Array(Skipped),
})
export type Selection = typeof Selection.Type

export const accountsSelect = defineOperation({
  id: 'accounts.select',
  kind: 'query',
  description:
    'Picks the account a turn or model call runs as: skips disabled, signed-out and exhausted accounts, then orders the rest with a strategy. Uses recorded status and quota; with probeOnSelect (default), stale readings are re-read through the CLIs first, waiting at most the configured deadline before falling back to the recorded ones.',
  input: SelectInput,
  output: Selection,
  error: AccountsError,
})

/** One account as `accounts.next` previews it: the account a turn would use, with what its recorded quota reading says. */
export const NextPick = Schema.Struct({
  account: AccountId,
  name: Schema.String,
  kind: AccountKind,
  /** What the binding window has used, 0 to 100; null when no reading names a window, never 0. */
  usedPercent: Schema.NullOr(Percent),
  resetsAt: Schema.NullOr(Millis),
  /** The label of the window `usedPercent` belongs to (`Session`, `Weekly`); null when no reading names one. */
  window: Schema.NullOr(Schema.String),
})
export type NextPick = typeof NextPick.Type

/** An account whose quota is spent right now, and when it comes back; `resetsAt` is null when no reset is known. */
export const SpentAccount = Schema.Struct({
  account: AccountId,
  name: Schema.String,
  kind: AccountKind,
  resetsAt: Schema.NullOr(Millis),
})
export type SpentAccount = typeof SpentAccount.Type

const NextAnswer = Schema.Struct({
  next: Schema.NullOr(NextPick),
  others: Schema.Array(NextPick),
  spent: Schema.Array(SpentAccount),
})

export const accountsNext = defineOperation({
  id: 'accounts.next',
  kind: 'query',
  exposure: ['ui'],
  description:
    "Which account the next turn would use, from recorded readings only: the account pinned for the thread first, then the routing strategy's ranking, with the spent accounts and when they reset. Never touches, sticks or probes an account and starts no CLI; an unread quota is null, never 0. Served to a UI client; a guest or a caller whose grant does not name accounts.next is refused.",
  input: Schema.Struct({ thread: Schema.optionalKey(Schema.String), kind: Schema.optionalKey(AccountKind) }),
  output: NextAnswer,
  error: AccountsError,
})

export const DetectedLogin = Schema.Struct({
  kind: Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity']),
  /** The CLI's default profile directory (or what was found instead of it). */
  profileDir: Schema.String,
  /** False when what was found cannot back an account (the `gh copilot` extension). */
  adoptable: Schema.Boolean,
  /** The account already using this profile, or null. */
  account: Schema.NullOr(AccountId),
  hint: Schema.String,
})
export type DetectedLogin = typeof DetectedLogin.Type

export const Detection = Schema.Struct({
  logins: Schema.Array(DetectedLogin),
  /** Adoptable logins no account uses yet. */
  pending: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** Logins an account already uses. */
  adopted: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** No login is waiting to be adopted. */
  settled: Schema.Boolean,
})

export const accountsDetect = defineOperation({
  id: 'accounts.detect',
  kind: 'query',
  exposure: ['default'],
  description:
    "The official CLI sign-ins already on this machine (Claude Code's ~/.claude, Codex's ~/.codex, OpenCode's data folder, the Copilot CLI's ~/.copilot, Mistral Vibe's ~/.vibe) and whether an account uses each. Checks unclaimed profiles through the CLI's status command when available; never reads tokens.",
  input: Schema.Struct({}),
  output: Detection,
  error: AccountsError,
})

export const accountsAdopt = defineOperation({
  id: 'accounts.adopt',
  kind: 'mutation',
  asksAs: 'adds accounts',
  exposure: ['admin'],
  description:
    "Adds an account for each detected CLI sign-in no account uses yet (all, or `kinds`), on the CLI's own default profile: notrecode runs the official CLI as it already is, never copies or reads its tokens, and never deletes that profile. Turns the agent-runtimes plugin on when an adopted sign-in's agent is not loaded (`runtimesEnabled`). Remove one with accounts.remove. Runs only when the person asked.",
  input: Schema.Struct({ kinds: Schema.optionalKey(Schema.Array(Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity']))) }),
  output: Schema.Struct({
    adopted: Schema.Array(Account),
    skipped: Schema.Array(Schema.Struct({ profileDir: Schema.String, reason: Schema.String })),
    /** True when this call turned the agent-runtimes plugin on, so the adopted logins run turns as their CLIs' agents. */
    runtimesEnabled: Schema.Boolean,
  }),
  error: AccountsError,
})

/** Ids that share one CLI home on one host: `kept` is the oldest, `folded` the ids that become its aliases. */
export const SharedHome = Schema.Struct({
  host: Schema.String,
  profileDir: Schema.String,
  kept: AccountId,
  folded: Schema.Array(AccountId),
})

export const accountsMergeHomes = defineOperation({
  id: 'accounts.mergeHomes',
  kind: 'mutation',
  asksAs: { does: 'merges accounts', onlyWith: ['apply'] },
  exposure: ['admin'],
  description:
    "Folds the account ids that share one CLI home into one account, since a CLI home is one sign-in. Lists the ids sharing a home (from before accounts.add refused a second id on a home). Without `apply: true` it changes nothing. With it, each group keeps its oldest id, which takes the others' thread pins, usage and every stored reference (runs, threads, config files); a folded id stays an alias of the kept one. Runs only when the person asked.",
  input: Schema.Struct({
    apply: Schema.optionalKey(ConfirmOptIn).annotate({ description: 'Fold each group into its oldest id; without it, only the preview.' }),
  }),
  output: Schema.Struct({
    applied: Schema.Boolean,
    groups: Schema.Array(SharedHome),
    /** Config and profile files the fold rewrote. */
    files: Schema.Int,
  }),
  error: AccountsError,
})

/** One account a user profile declares, by reference only: an official CLI login, or a `secret:ALIAS` API key. */
export const DeclaredAccount = Schema.Struct({
  /** `claude`, `codex`, `opencode`, `copilot` (an official CLI) or `api` (an API key). */
  provider: Schema.String,
  /** The account id the declaration asks for. Kept as a plain string: a bad id is reported, not rejected at the boundary. */
  name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(120)),
  /** The identity the account must be signed in as, carried onto the created account. */
  expectedIdentity: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(320))),
  secret: Schema.optionalKey(SecretReference),
  note: Schema.optionalKey(Schema.String),
})
export type DeclaredAccount = typeof DeclaredAccount.Type

/** A declaration ai-accounts cannot turn into an account itself, with the exact command that does. */
export const ManualAccount = Schema.Struct({
  account: Schema.String,
  command: Schema.String,
  reason: Schema.String,
})
export type ManualAccount = typeof ManualAccount.Type

export const DeclareResult = Schema.Struct({
  /** Accounts this call created (or adopted), already in accounts.list. */
  created: Schema.Array(Account),
  /** Declarations the store already had. */
  present: Schema.Array(Schema.String),
  /** Declarations of an account a person removed: it stays removed until accounts.add or accounts.adopt brings it back. */
  removed: Schema.Array(Schema.String),
  /** Declarations that need a person: an API key's models provider cannot be read from a profile, a bad id, an unknown provider. */
  manual: Schema.Array(ManualAccount),
})
export type DeclareResult = typeof DeclareResult.Type

export const accountsDeclare = defineOperation({
  id: 'accounts.declare',
  kind: 'mutation',
  asksAs: 'adds the accounts of a profile',
  exposure: ['admin'],
  description:
    "Creates the accounts the active profile declares, with the ids it names: a declaration matching an unused official CLI sign-in adopts it on the CLI's own profile, and one with none gets its own profile folder (0700) to sign in to. An account a person removed stays removed. Never reads a token. `declarations` defaults to the active profile's `accounts` block. Runs only when the person asked.",
  input: Schema.Struct({ declarations: Schema.optionalKey(Schema.Array(DeclaredAccount)) }),
  output: DeclareResult,
  error: AccountsError,
})

/**
 * Which threads each account is working for right now (DSH's "N threads working"): the thread runs still going, each
 * under the account the thread was last routed to (`accounts.select` records it per thread and kind). An account with
 * none is left out.
 */
export const accountsWorking = defineOperation({
  id: 'accounts.working',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The threads running on each account now: the ones the thread list shows as running (a waiting thread is not), each under the account its going turn was routed to. Read-only; spends nothing.',
  input: Schema.Struct({}),
  output: Schema.Array(Schema.Struct({ account: AccountId, threads: Schema.Array(Schema.String) })),
  error: AccountsError,
})

/**
 * The accounts a thread's turns were last routed to, one per kind (DSH's \"In use by this thread\"). `standIn` is the
 * account the thread's last turn ran as in place of `account`, the one a person chose: that one was spent, or a session
 * still open answered on another. Choosing again clears it until the next turn.
 */
export const accountsThread = defineOperation({
  id: 'accounts.thread',
  kind: 'query',
  exposure: ['ui'],
  description:
    'The account each kind of turn on `thread` was last routed to (accounts.select with that thread), and the one that stood in for a chosen account on its last turn. Read-only; spends nothing.',
  input: Schema.Struct({ thread: Schema.String.annotate({ description: 'Thread id whose last routed account is read.' }) }),
  output: Schema.Struct({
    accounts: Schema.Array(Schema.Struct({ kind: AccountKind, account: AccountId, pinned: Schema.Boolean, standIn: Schema.optionalKey(AccountId) })),
  }),
  error: AccountsError,
})

/**
 * DSH's "Use this account for this thread": the account's kind of turns on `thread` run as it under every routing
 * strategy while it is enabled, signed in and unspent (another account stands in meanwhile, and the choice holds).
 * `release` gives the choice back to routing.
 */
export const accountsUseForThread = defineOperation({
  id: 'accounts.useForThread',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Makes `account` the one its kind of turns on `thread` run as, under every routing strategy while it is usable; refused when the agent of the thread may not use that account; `release: true` with the same account lets routing choose again. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.String.annotate({ description: 'Thread id the account is pinned on.' }),
    account: AccountId,
    release: Schema.optionalKey(Schema.Boolean).annotate({ description: '`true` gives the choice back to routing.' }),
  }),
  output: Schema.Struct({
    thread: Schema.String,
    kind: AccountKind,
    account: AccountId,
    pinned: Schema.Boolean,
    overruledBy: Schema.optionalKey(AccountId).annotate({
      description:
        "The account a person picked with the thread's model, which its turns keep using instead: pick Any account in the thread's model picker to let this choice lead.",
    }),
  }),
  error: AccountsError,
})

/**
 * One change to an account: its row (`added`, `updated`, `removed`), what it reads or where it routes (`state`), a
 * reading that only moved its time (`checked`), or the threads it works for (`working`, a run started or ended under it).
 */
export const AccountChange = Schema.Struct({
  account: Schema.String,
  change: Schema.Literals(['added', 'updated', 'removed', 'state', 'checked', 'working']),
})
export type AccountChange = typeof AccountChange.Type

export const accountsWatch = defineOperation({
  id: 'accounts.watch',
  kind: 'subscription',
  onGenerationChange: 'restart',
  exposure: ['ui'],
  description:
    'Every change to an account, as it happens (added, renamed, enabled or disabled, reordered, removed, a new auth or quota reading, a reading that only moved its time, the threads it works for): what an open panel follows to read `accounts.list` or `accounts.working` again. A write that changes nothing is not sent. Read-only.',
  input: Schema.Struct({}),
  output: AccountChange,
})

export const accountsOperations = [
  accountAnnouncement,
  accountsList,
  accountsRemoved,
  accountsWatch,
  accountsQuotaHistory,
  accountsWorking,
  accountsThread,
  accountsUseForThread,
  accountsDeclare,
  accountsDetect,
  accountsAdopt,
  accountsMergeHomes,
  accountsAdd,
  accountsSignIn,
  accountsStatus,
  accountsModels,
  accountsQuota,
  accountsEnable,
  accountsDisable,
  accountsRemove,
  accountsMarkRefused,
  accountsObserveRateLimits,
  accountsRefresh,
  accountsRank,
  accountsSelect,
  accountsNext,
] as const
