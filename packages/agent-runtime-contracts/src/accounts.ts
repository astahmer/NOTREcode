import { defineOperation } from '@notrecode/kernel/operation'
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
})
export type ExternalRateLimitWindow = typeof ExternalRateLimitWindow.Type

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
}) {}

/** The account a turn runs as and the environment that selects its CLI profile: a string sets a variable, null removes it. */
export const ExternalAccountLease = Schema.Struct({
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
     * never swapped for another account. A wrong kind, an unknown id or a spent account is a refusal.
     */
    requiredAccount: Schema.optionalKey(Schema.String),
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
    'Records the rate-limit windows an external agent CLI reported during a turn, for the account it ran as. Starts no process and spends no tokens. Runs only when the runtime reports the windows of a turn or the user asked.',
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

/** Reported when a turn's CLI refused the account for quota or sign-in before producing anything; `retry` asks for another account. */
export const agentExternalAccountFailed = defineOperation({
  id: 'agent.external.accountFailed',
  kind: 'mutation',
  description:
    'Records that an external agent CLI refused its account (quota exhausted, signed out) so routing skips it. Runs only when the runtime reports a refusal or the user asked.',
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
