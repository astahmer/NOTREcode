import { defineOperation } from '@notrecode/kernel/operation'
import { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { Schema } from 'effect'
import { Count } from './count.ts'

/**
 * One rate-limit window a CLI reported during a turn, in the provider's own terms: `id` is its window name (`five_hour`,
 * `seven_day`, …), `usedPercent` 0–100 when it said, `resetsAt` epoch milliseconds, `status` whether it still admits work.
 */
export const ExternalRateLimitWindow = Schema.Struct({
  id: Schema.String,
  usedPercent: Schema.NullOr(Schema.Number.check(Schema.isBetween({ minimum: 0, maximum: 100 }))),
  resetsAt: Schema.NullOr(Count),
  status: Schema.Literals(['allowed', 'warning', 'rejected']),
  /** The provider bills this turn as extra usage: the plan behind this window is spent, whatever its percentage says. */
  overage: Schema.optionalKey(Schema.Boolean),
})
export type ExternalRateLimitWindow = typeof ExternalRateLimitWindow.Type

/** An account that was passed over, and why, in words a person reads (`quota exhausted until …`, `signed out: …`). */
const SkippedAccount = Schema.Struct({ account: Schema.String, reason: Schema.String })

/**
 * Why a turn runs as the account it got. `named`: the turn asked for exactly this one. `pinned`: a person chose it for the
 * thread. `warm`: its prompt cache still holds the conversation. `ranked`: nothing held the thread, so `strategy` ordered
 * the accounts. `skipped` are the ones it could not use.
 */
export const AccountPick = Schema.Struct({
  by: Schema.Literals(['named', 'pinned', 'warm', 'ranked']),
  /** What ordered the accounts of a `ranked` pick: a routing strategy, or `listed` for the order an agent names them in. */
  strategy: Schema.NullOr(Schema.String),
  skipped: Schema.Array(SkippedAccount),
})
export type AccountPick = typeof AccountPick.Type

/** No account can run this agent's turn; the message lists why each one was skipped. */
export class ExternalAccountUnavailable extends Schema.TaggedError<ExternalAccountUnavailable>()('ExternalAccountUnavailable', {
  agent: Schema.String,
  message: Schema.String,
  hint: Schema.String,
  /**
   * A strict lease whose every otherwise eligible account is spent names the earliest moment one is ready again. A
   * refusal with no confirmed finite quota hold (no account, a sign-out, a reading nobody could refresh) leaves it out:
   * the caller waits only on a reset the CLI actually reported.
   */
  resetAt: Schema.optionalKey(Schema.Number),
  /** The accounts the message lists, as data: a lease that then finds another account names them in its `pick`. */
  skipped: Schema.optionalKey(Schema.Array(SkippedAccount)),
}) {}

/** The account a turn runs as and the environment that selects its CLI profile: a string sets a variable, null removes it. */
export const ExternalAccountLease = Schema.Struct({
  pinNotice: Schema.optionalKey(Schema.String),
  account: Schema.NullOr(Schema.String),
  environment: Schema.Record(Schema.String, Schema.NullOr(Schema.String)),
  /**
   * `local` or absent: the CLI runs in this process, on the thread's workspace. A fleet worker id: the CLI runs on that
   * worker, inside its synced copy of the workspace, with `environment` selecting the profile that lives there.
   */
  host: Schema.optionalKey(Schema.String),
  /** A strict lease whose official CLI does not report quota (`unreported`), or whose quota read failed or is stale (`unknown`). */
  quota: Schema.optionalKey(Schema.Literals(['unreported', 'unknown'])),
  /**
   * true: the account plugin made this profile directory (its real path is under the plugin's own profiles root), so a
   * launch may write the CLI's config there on its own (Codex's hook trust). Absent: the home is the person's, adopted or
   * inherited, and only the person's explicit action writes to it.
   */
  ownsHome: Schema.optionalKey(Schema.Boolean),
  /**
   * The model this turn runs, when the turn named none and the account plugin decided one from the list this installation
   * allows for that provider: the runtime hands it to the CLI and records it on the turn, so no turn ever runs a model
   * nobody can name afterwards. Absent: the turn named its own model, or no list is set.
   */
  model: Schema.optionalKey(Schema.NullOr(Schema.String)),
  /** Why this account: recorded with the run. Absent when the account plugin does not say. */
  pick: Schema.optionalKey(AccountPick),
})
export type ExternalAccountLease = typeof ExternalAccountLease.Type

/**
 * The seam an account plugin (`@notrecode/ai-accounts`) fills: which account (CLI profile) an external turn runs as.
 * This package only defines the contract; the account plugin registers it. While nobody registers it, the CLI runs with
 * its own default login, as before.
 */
export const agentExternalAccount = defineOperation({
  id: 'agent.external.account',
  kind: 'query',
  description: "Chooses the account an external agent CLI turn runs as and the environment selecting that account's CLI profile. Never returns credentials.",
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    exclude: Schema.Array(Schema.String),
    /**
     * The model this turn will ask its CLI for, when one is known: an account plugin keeps only the profiles whose own
     * catalog lists it, so a chosen model never lands on a login that cannot serve it. Absent: every eligible account.
     */
    model: Schema.optionalKey(Schema.String),
    /**
     * Strict quota: require known, fresh plan headroom or a signed-in CLI whose quota is explicitly unreported.
     * Refuse failed reads and exhausted accounts (with the reset if known), never using ambient login.
     */
    strictQuota: Schema.optionalKey(Schema.Boolean),
    /**
     * The exact account this turn must run as (its own plan, a replay): it is leased as itself or the turn is refused,
     * never swapped for another account. A wrong kind, an unknown id or a spent account is a refusal. A Vibe turn may
     * also name a Mistral API-key account, which is how it runs on API credit.
     */
    requiredAccount: Schema.optionalKey(Schema.String),
    /**
     * The accounts the turn's agent may run as (`agent-loop.agents[].account`): tried in their order, then refused, or
     * followed by every other account when the set says `rest: 'any'`. Never the CLI's ambient login. A `requiredAccount`
     * outside a set that stops is refused.
     */
    accounts: Schema.optionalKey(AccountSet),
    /**
     * The account whose prompt cache still holds this thread's conversation. It leads the ranking while it may be used, so
     * a thread does not pay for its whole prompt again on every change of rank. Absent once that cache has expired.
     */
    warmAccount: Schema.optionalKey(Schema.String),
    /**
     * The Vibe login this turn runs, from the runtime's own `auth`: `oidc` admits only a profile whose own status names
     * its browser sign-in, `cli` keeps a profile key. A strict or bound Vibe turn carries it, so a lease is never
     * certified for a sign-in that turn would not run; absent leaves every kind's own rules and never reads as either.
     */
    vibeAuth: Schema.optionalKey(Schema.Literals(['oidc', 'cli'])),
  }),
  output: ExternalAccountLease,
  error: ExternalAccountUnavailable,
  matchKey: input => input.agent,
})

/**
 * The rate-limit windows a turn's CLI reported on its own stream (Claude Code's `rate_limit_event`), for the account it
 * ran as. An account plugin records them as a fresh quota reading, so routing stays current without a probe process.
 * Optional: while nobody registers it for the agent, the runtime drops the report.
 */
export const agentExternalRateLimits = defineOperation({
  id: 'agent.external.rateLimits',
  kind: 'mutation',
  description:
    'Records the rate-limit windows an external agent CLI reported during a turn, for the account it ran as. Starts no process and spends no tokens. Runs only when the runtime reports the windows of a turn or the person asked.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    account: Schema.String,
    windows: Schema.Array(ExternalRateLimitWindow),
  }),
  output: Schema.Struct({}),
  matchKey: input => input.agent,
})

/**
 * Asked while a turn runs: may its account keep going? A provider with extra usage on does not refuse a turn when the plan
 * fills up, it bills it, so an account whose owner did not allow that has to be stopped from here. An account plugin answers
 * from its latest reading, and takes a new one when the last no longer proves room. Short on purpose: the runtime asks again
 * after `nextCheckMs` and after each rate-limit report, so no call stays open across a plugin reload.
 */
export const agentExternalPlanCheck = defineOperation({
  id: 'agent.external.planCheck',
  kind: 'query',
  description:
    'Answers whether an external agent CLI may keep running on its account, or has to stop because the plan is spent and extra usage is not allowed for it. May read the quota again when the last reading is too old. Spends no tokens.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    account: Schema.String,
    /** The model the turn runs on, null while nobody can say: a provider bills past one model's own full week too. */
    model: Schema.NullOr(Schema.String),
  }),
  output: Schema.Struct({
    /** Set when the account has to stop now: why, in one line a person reads, and when the plan resets if that is known. */
    stop: Schema.NullOr(Schema.Struct({ atStep: Schema.optionalKey(Schema.Boolean), message: Schema.String, until: Schema.NullOr(Count) })),
    nextCheckMs: Count,
  }),
  matchKey: input => input.agent,
})

/**
 * Asked when a turn's CLI reports the model it answers on: may this installation's account run that model? A CLI may move
 * a session to a model of its own accord (Claude Code's fast mode switches a model that takes no fast mode to one that
 * does), and the runtime must not adopt a model the installation does not allow, nor report it as something a person
 * picked. Answers from configuration only, starts no process and spends no tokens.
 */
export const agentExternalModelAllowed = defineOperation({
  id: 'agent.external.modelAllowed',
  kind: 'query',
  description:
    'Answers whether the model an external agent CLI reports for a turn is one this installation allows its account to run (ai-accounts.cli.<kind>.only); allowed when nobody restricts the kind. Reads configuration only, starts no process and spends no tokens.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    /** The account the turn runs as; null when it runs on the CLI's own login, which no account list restricts. */
    account: Schema.NullOr(Schema.String),
    model: Schema.String,
  }),
  output: Schema.Struct({
    allowed: Schema.Boolean,
    /** Why not, in one line a person reads: the model, who restricted it, and what that list holds. `''` when allowed. */
    message: Schema.String,
  }),
  matchKey: input => input.agent,
})

/**
 * Asked before a turn starts, for a person who reads whether it would start now: until when does it wait, because the
 * recorded readings prove that no account it may run as has room? Null when one has room and when nobody can say. Reads no
 * quota, leases nothing and records nothing, so a page may ask it again and again.
 */
export const agentExternalRoom = defineOperation({
  id: 'agent.external.room',
  kind: 'query',
  description:
    'Answers until when a new turn of an external agent CLI would wait, because every account it may run as is spent by the recorded readings; null when one has room or nobody can say. Reads no quota, leases no account and spends no tokens.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    /** The model the turn would run on, null for the CLI's own default: a provider limits one model's week too. */
    model: Schema.NullOr(Schema.String),
    /** The one account the turn may run as, when the thread names it. */
    requiredAccount: Schema.optionalKey(Schema.String),
  }),
  output: Schema.Struct({
    waitsUntil: Schema.NullOr(Schema.Finite),
    /** Whether a current reading of one of those accounts shows room inside its plan: `waitsUntil: null` alone also stands for "nobody can say". */
    proven: Schema.Boolean,
  }),
  matchKey: input => input.agent,
})

/** Reported when a turn's CLI refused the account for quota or sign-in before producing anything; `retry` asks for another account. */
export const agentExternalAccountFailed = defineOperation({
  id: 'agent.external.accountFailed',
  kind: 'mutation',
  description:
    'Records that an external agent CLI refused its account (quota exhausted, signed out) so routing skips it. Runs only when the runtime reports a refusal or the person asked.',
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    account: Schema.String,
    reason: Schema.Literals(['quota', 'auth']),
    message: Schema.String,
  }),
  output: Schema.Struct({ retry: Schema.Boolean }),
  matchKey: input => input.agent,
})

/**
 * A CLI keeps its session inside the profile that created it, so a turn leased to another account would start blank
 * (owner 2026-12-11: a timeout moved a thread to another Claude account and the agent forgot what it was doing). An
 * account plugin copies the session into the leased profile, so the turn resumes it; `carried` false says why it could
 * not, and the turn starts a fresh session with a continuation brief instead.
 */
export const agentExternalSessionCarry = defineOperation({
  id: 'agent.external.session.carry',
  kind: 'mutation',
  description:
    "Copies an external agent CLI's session from the profile of the account that ran it into the profile of the account leased for the next turn, so that turn resumes it. Never moves or deletes the original. Runs only when a turn changes account.",
  seam: true,
  input: Schema.Struct({
    agent: Schema.String,
    threadId: Schema.String,
    sessionId: Schema.String,
    /** The account the session ran under; null for the CLI's own default login. */
    from: Schema.NullOr(Schema.String),
    /** The account leased for this turn; null for the CLI's own default login. */
    to: Schema.NullOr(Schema.String),
  }),
  output: Schema.Struct({ carried: Schema.Boolean, detail: Schema.String }),
  matchKey: input => input.agent,
})

/**
 * Whether one Codex home trusts notrecode's guard hook (the `shell.guard` hook a Codex turn hands its shell tool), as Codex
 * itself reports it. `changed`: trusted once, but the hook command changed since (a moved `notre`), so Codex skips it.
 * `managed`: a policy outside notrecode trusts it. `notApplicable`: launched turns run without the hook
 * (`agent-runtimes.shellHook` off). `unavailable`: Codex could not be asked; `message` and `hint` say why and what to do.
 */
export const CodexGuardHookStatus = Schema.Struct({
  state: Schema.Literals(['trusted', 'untrusted', 'changed', 'managed', 'notApplicable', 'unavailable']),
  /** The hook command Codex would run, shown before the person trusts it; null when there is none. */
  command: Schema.NullOr(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
export type CodexGuardHookStatus = typeof CodexGuardHookStatus.Type

/**
 * The seam the Codex runtime (`@notrecode/agent-runtimes`) fills: read, trust or revoke notrecode's guard hook in one
 * `CODEX_HOME`, through Codex's own app-server. An account plugin calls it for the person's explicit action; nothing
 * calls `trust` or `revoke` on its own, and a runtime registers `guardHookPersonOnly` beside its answer.
 */
export const agentCodexGuardHook = defineOperation({
  id: 'agent.codex.guardHook',
  kind: 'mutation',
  description:
    "Reads, trusts or revokes notrecode's guard hook in one Codex home through Codex's own app-server. Anyone may read it; only a person trusts or revokes, never an agent. Runs only when the person asked.",
  seam: true,
  input: Schema.Struct({
    codexHome: Schema.String,
    action: Schema.Literals(['status', 'trust', 'revoke']),
  }),
  output: CodexGuardHookStatus,
})
