import { Host } from '@notrecode/host'
import { Effect, Schema } from 'effect'
import { type Check, type CheckContext, CheckFailure, Checks, type Status } from '../check.ts'
import { Commands } from '../command.ts'

/**
 * `plugins/ai-accounts/README.md` Open 6: "**Codex quota against a real login is unverified here.** The app-server
 * framing is verified against codex 0.159.2 on a fresh profile (it answers `authentication required`); on the signed-in
 * `~/.codex` of the development machine the app-server failed to open its state database, independent of notrecode."
 * The smoke script already reads both CLIs; these checks run it against the profiles a machine names, so the day a real
 * reading works (or stops working) the report says so.
 *
 * Every check reads **its own** row of the report the smoke prints: matching a substring over the whole output let one
 * CLI's reading pass the other CLI's check (plans/17 A2/A3), and nothing read the `fresh-*` rows those profiles exist to
 * isolate (plans/17 A1).
 */

/** One account's line of `plugins/ai-accounts/smoke.ts`'s report: the whole array is printed as one JSON document. */
const QuotaLine = Schema.Struct({
  state: Schema.String,
  remainingPercent: Schema.NullOr(Schema.Number),
  exhausted: Schema.Boolean,
  windows: Schema.Array(Schema.String),
  extraUsageEnabled: Schema.NullOr(Schema.Boolean),
  reason: Schema.NullOr(Schema.String),
})

const ReportRow = Schema.Struct({
  account: Schema.String,
  status: Schema.String,
  hint: Schema.optionalKey(Schema.String),
  /** The status/`failed: <error>` string when the read itself failed. */
  quota: Schema.optionalKey(Schema.Union([QuotaLine, Schema.String])),
})

type ReportRow = typeof ReportRow.Type

/** The report, decoded once at the boundary: a line that merely mentions `"state": "known"` is not an answer. */
const Report = Schema.fromJsonString(Schema.Array(ReportRow))

/** What a check decided, before it becomes a report line: the same three states a `CheckResult` has. */
export interface Verdict {
  readonly status: Status
  readonly detail: string
  /** What to do next, in the user's words. */
  readonly hint?: string
  readonly evidence?: string
}

const cliKinds = ['claude', 'codex', 'opencode', 'copilot'] as const

const notTheReport = (stdout: string, hint: string): Verdict => ({
  status: 'failed',
  detail: 'the accounts smoke printed no JSON report',
  hint,
  evidence: Checks.tail(stdout, '', 6),
})

const rowOf = (rows: ReadonlyArray<ReportRow>, account: string) => rows.find(each => each.account === account)

/** The one line of a row's quota that says what happened, without pasting the whole report into the ledger. */
const quotaEvidence = (row: ReportRow, reading: ReportRow['quota']) =>
  `${row.account}: ${row.status}\nquota: ${typeof reading === 'string' ? reading : JSON.stringify(reading)}`

/** The verdicts three periodic checks share, kept pure so a fixture proves them without spawning a CLI. */
export class AiAccountChecks {
  static readonly report = Schema.decodeUnknownOption(Report)

  /** plans/17 A2/A3: an adopted `<kind>` profile reports a real quota from *that* CLI. */
  static quotaVerdict(kind: 'claude' | 'codex', stdout: string): Verdict {
    const variable = `NOTRECODE_SMOKE_${kind.toUpperCase()}_PROFILE`
    const rows = AiAccountChecks.report(stdout)
    if (rows._tag === 'None')
      return notTheReport(stdout, `run it by hand: ${variable}=<a signed-in ${kind} config home> NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts`)
    const account = `adopted-${kind}`
    const row = rowOf(rows.value, account)
    if (row === undefined)
      return {
        status: 'failed',
        detail: `the smoke reported no ${account} row: it adopted no ${kind} profile`,
        hint: `set ${variable} to a signed-in ${kind} CLI config home and run the smoke again.`,
        evidence: Checks.quote(rows.value.map(each => each.account).join(', ')),
      }
    const reading = row.quota
    if (reading === undefined)
      return {
        status: 'failed',
        detail: `the smoke read ${account}'s status (${row.status}) but never its quota`,
        hint: `rerun it: ${variable}=… NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts`,
      }
    if (typeof reading === 'string')
      return {
        status: 'failed',
        detail: `the ${kind} quota read failed: ${reading}`,
        hint: `check the sign-in (accounts.status) and the CLI's own reason above; a plan without windows answers unknown.`,
        evidence: quotaEvidence(row, reading),
      }
    if (reading.state !== 'known')
      return {
        status: 'failed',
        detail: `the ${kind} CLI answered ${reading.state}, not a real quota${reading.reason === null ? '' : `: ${reading.reason}`}`,
        hint: `the CLI answered nothing it can read as usage windows: check ${variable} names a signed-in profile, and see plugins/ai-accounts README Open 5/6.`,
        evidence: quotaEvidence(row, reading),
      }
    return { status: 'passed', detail: `a real ${kind} quota reading came from the CLI`, evidence: quotaEvidence(row, reading) }
  }

  /** plans/17 A1: a profile notrecode created itself answers "signed out", however many CLIs this machine has. */
  static isolationVerdict(stdout: string): Verdict {
    const rows = AiAccountChecks.report(stdout)
    if (rows._tag === 'None') return notTheReport(stdout, 'run it by hand: NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts')
    const seen = cliKinds.flatMap(kind => {
      const row = rowOf(rows.value, `fresh-${kind}`)
      return row === undefined ? [] : [{ kind, row }]
    })
    if (seen.length === 0)
      return {
        status: 'failed',
        detail: 'the smoke reported no fresh-<kind> row, so no fresh profile was proved isolated',
        evidence: Checks.quote(rows.value.map(each => each.account).join(', ')),
      }
    const missing = seen.filter(each => each.row.status.startsWith('failed: CliUnavailable'))
    const installed = seen.filter(each => !each.row.status.startsWith('failed: CliUnavailable'))
    if (installed.length === 0)
      return { status: 'skipped', detail: `no subscription CLI is on PATH (${missing.map(each => each.kind).join(', ')}), so no fresh profile can answer` }
    const leaked = installed.filter(each => each.row.status !== 'unauthenticated')
    if (leaked.length > 0)
      return {
        status: 'failed',
        detail: `a fresh profile did not answer signed out: ${leaked.map(each => `${each.row.account} answered ${each.row.status}`).join('; ')}`,
        hint: `the CLI read a profile notrecode did not give it: check the kind's variable in plugins/ai-accounts/src/drivers.ts (profileEnvironment).${
          leaked.some(each => each.row.hint !== undefined)
            ? ` The smoke said: ${leaked
                .map(each => each.row.hint ?? '')
                .filter(hint => hint !== '')
                .join(' ')}`
            : ''
        }`,
        evidence: leaked.map(each => quotaEvidence(each.row, each.row.status)).join('\n'),
      }
    const kinds = installed.map(each => each.kind)
    return {
      status: 'passed',
      detail: `${kinds.length} fresh ${kinds.length === 1 ? 'profile' : 'profiles'} answered signed out: ${kinds.join(', ')}${missing.length === 0 ? '' : ` (not installed here: ${missing.map(each => each.kind).join(', ')})`}`,
      evidence: installed.map(each => `${each.row.account}: ${each.row.status}`).join('\n'),
    }
  }

  /** plans/17 ON1: the CLI's own `~/.claude` login, run without `CLAUDE_CONFIG_DIR` (macOS keys its entry by it). */
  static defaultAdoptedVerdict(stdout: string): Verdict {
    const rows = AiAccountChecks.report(stdout)
    if (rows._tag === 'None')
      return notTheReport(stdout, 'run it by hand: NOTRECODE_SMOKE_ADOPT_DEFAULT=1 NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts')
    const row = rowOf(rows.value, 'claude-default')
    if (row === undefined)
      return {
        status: 'failed',
        detail: 'the smoke reported no claude-default row, so it adopted no default Claude Code profile',
        hint: 'run it with NOTRECODE_SMOKE_ADOPT_DEFAULT=1 as well as NOTRECODE_SMOKE_ACCOUNTS=1.',
        evidence: Checks.quote(rows.value.map(each => each.account).join(', ')),
      }
    if (row.status === 'absent')
      return {
        status: 'failed',
        detail: 'this machine has no Claude Code profile to adopt',
        hint: 'sign in once with `claude` (it creates ~/.claude), then run the smoke again.',
      }
    if (row.status !== 'authenticated' && !row.status.startsWith('authenticated ('))
      return {
        status: 'failed',
        detail: `the adopted default profile answered ${row.status}`,
        hint: 'run `notre accounts sign-in claude-default`, finish the sign-in in the window it opens, then `notre accounts status claude-default`: this check reads the CLI on that same profile, without moving its config home.',
        evidence: quotaEvidence(row, row.status),
      }
    return { status: 'passed', detail: 'the adopted default profile is signed in, read without CLAUDE_CONFIG_DIR', evidence: quotaEvidence(row, row.status) }
  }
}

/** A verdict as a check's result: the one place a status becomes the report's shape. */
const settle = (verdict: Verdict): Effect.Effect<ReturnType<typeof Checks.passed>, CheckFailure> =>
  verdict.status === 'skipped'
    ? Effect.succeed(Checks.skipped(verdict.detail))
    : verdict.status === 'failed'
      ? Effect.fail(
          new CheckFailure({
            message: verdict.detail,
            ...(verdict.hint === undefined ? {} : { hint: verdict.hint }),
            ...(verdict.evidence === undefined ? {} : { evidence: verdict.evidence }),
          }),
        )
      : Effect.succeed(verdict.evidence === undefined ? Checks.passed(verdict.detail) : Checks.passed(verdict.detail, verdict.evidence))

/** The smoke's whole stdout: it prints one JSON report, and a CLI that refuses to answer is a finding, not a crash. */
const runSmoke = Effect.fn('smoke run')(function* (context: CheckContext, env: Readonly<Record<string, string>>) {
  const result = yield* Commands.run({
    command: (yield* Host).execPath,
    args: ['plugins/ai-accounts/smoke.ts'],
    cwd: context.repoRoot,
    env: { NOTRECODE_SMOKE_ACCOUNTS: '1', ...env },
    timeoutMs: 180_000,
  })
  yield* Checks.requireThat(
    result.exitCode === 0,
    `the accounts smoke exited ${result.exitCode}`,
    `${Checks.tail(result.stdout, result.stderr)}\n→ run: NOTRECODE_SMOKE_ACCOUNTS=1 node plugins/ai-accounts/smoke.ts`,
  )

  return result.stdout
})

interface QuotaOptions {
  readonly id: string
  readonly title: string
  readonly binary: string
  readonly profileEnv: string
  readonly kind: 'claude' | 'codex'
  readonly ledger: string
}

const quota = (options: QuotaOptions): Check => ({
  id: options.id,
  title: options.title,
  cost: 'tokens',
  ledger: options.ledger,
  requires: {
    env: [options.profileEnv],
    binaries: [options.binary],
    note: `needs ${options.profileEnv} pointing at a signed-in ${options.kind} profile`,
  },
  run: context =>
    Effect.gen(function* () {
      return yield* settle(AiAccountChecks.quotaVerdict(options.kind, yield* runSmoke(context, {})))
    }),
})

export const claudeQuota = quota({
  id: 'ai-accounts/claude-quota',
  title: 'Claude Code reports real session and weekly quota windows',
  binary: 'claude',
  profileEnv: 'NOTRECODE_SMOKE_CLAUDE_PROFILE',
  kind: 'claude',
  ledger: 'A2',
})

export const codexQuota = quota({
  id: 'ai-accounts/codex-quota',
  title: 'Codex reports a real quota through the app-server probe',
  binary: 'codex',
  profileEnv: 'NOTRECODE_SMOKE_CODEX_PROFILE',
  kind: 'codex',
  ledger: 'A3',
})

/**
 * plans/17 A1: "a fresh profile is isolated: each CLI answers signed out". The smoke adds one private profile per CLI
 * kind and asks each CLI for its status, so the `fresh-*` rows are the proof. Cost none: a status read sends no prompt,
 * and no subscription profile is touched.
 */
export const freshIsolation: Check = {
  id: 'ai-accounts/fresh-isolation',
  title: 'A fresh profile answers "signed out" for every subscription CLI on this machine',
  cost: 'none',
  ledger: 'A1',
  requires: { note: 'needs at least one of claude, codex, opencode or copilot on PATH (the smoke reads whichever are installed)' },
  run: context =>
    Effect.gen(function* () {
      // `requires.binaries` wants every name it lists; here one is enough, so the probe is explicit and skips with the reason.
      const found = yield* Effect.forEach(
        cliKinds,
        kind =>
          Commands.asCheck(
            Commands.findBinary({ name: kind, repoRoot: context.repoRoot, env: context.env }),
            `could not look for ${kind} on PATH`,
            'Check that the directory PATH names is readable.',
          ),
        { concurrency: 'unbounded' },
      )
      if (found.every(binary => binary === undefined))
        return Checks.skipped(`no subscription CLI is on PATH (${cliKinds.join(', ')}), so no fresh profile can answer`)
      return yield* settle(AiAccountChecks.isolationVerdict(yield* runSmoke(context, {})))
    }),
}

/**
 * plans/17 ON1: an adopted Claude Code login stays signed in on macOS because the CLI is read on its own `~/.claude`,
 * without `CLAUDE_CONFIG_DIR` — the variable its keychain entry is keyed by. Read-only: `accounts.status` asks the CLI
 * and sends no prompt, and the account is adopted into the smoke's scratch database.
 */
export const claudeDefaultAdopted: Check = {
  id: 'ai-accounts/claude-default-adopted',
  title: "An adopted Claude Code login answers status on the CLI's own profile, without CLAUDE_CONFIG_DIR",
  cost: 'none',
  ledger: 'ON1',
  requires: {
    binaries: ['claude'],
    platforms: ['darwin'],
    note: "needs a signed-in `claude` on this machine's own ~/.claude (macOS keys its login by CLAUDE_CONFIG_DIR)",
  },
  run: context =>
    Effect.gen(function* () {
      return yield* settle(AiAccountChecks.defaultAdoptedVerdict(yield* runSmoke(context, { NOTRECODE_SMOKE_ADOPT_DEFAULT: '1' })))
    }),
}
