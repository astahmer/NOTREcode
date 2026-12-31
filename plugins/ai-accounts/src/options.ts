import { DateTime, Option, Schema } from 'effect'

const CliOverride = Schema.Struct({
  /** The CLI to run; absent, the kind's own (`claude`, `codex`, …), so a model list can be set alone. */
  binary: Schema.optionalKey(Schema.String),
  args: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * The exact model ids this CLI offers for its profiles, for a kind whose CLI documents no safe machine read. They are
   * labelled `configured` in `agents.list { includeModels: true }`, never `discovered`: list only ids that CLI's own
   * picker shows, so nothing here claims an entitlement the plan does not have.
   */
  models: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Model ids added to whatever list this CLI's profiles answer (its own read, its cache, the kept ids or `models`), so a
   * model the CLI just gained is pickable before its read lists it, without retyping the whole list. Each is labelled
   * `configured`, and a turn that names one is never kept off a profile whose read did not list it.
   */
  extraModels: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /**
   * The only model ids this CLI's profiles may offer, and the only ones a turn may run: an allow-list, so a model the
   * CLI lists later (an older release kept under "more", a new one) stays off until it is named here. Unset leaves every
   * id the read answers. Also the ids written into a Claude Code profile's `availableModels`, so its own `/fast` cannot
   * switch a session onto a model outside the list. Every account of the kind follows it, the ones added later too.
   */
  only: Schema.optionalKey(Schema.Array(Schema.NonEmptyString)),
  /**
   * Allow Claude Code's fast mode in the Claude profiles this installation writes (Claude only). Off by default: every
   * one of them says `fastMode: false`, so no turn pays fast mode's price or has its model switched by it. On, our
   * `fastMode: false` is given back and `/fast` works again in those profiles.
   */
  fastMode: Schema.optionalKey(Schema.Boolean),
  /**
   * Let Claude Code move a turn its safety check flags onto an older fallback model (Claude only). Off by default: every
   * Claude profile this installation writes says `switchModelsOnFlag: false`, so a thread never goes on, unnoticed, on a
   * model nobody picked. On, our `switchModelsOnFlag: false` is given back and the CLI decides again.
   */
  switchModelsOnFlag: Schema.optionalKey(Schema.Boolean),
})

/**
 * The `cli` field whole: every kind's override, `only` included. It is one setting (`ai-accounts.cli`) because a
 * plugin's settings stop one level deep, so a write states the whole field and only the entry it changes differs.
 */
const CliOverrides = Schema.Struct({
  claude: Schema.optionalKey(CliOverride),
  codex: Schema.optionalKey(CliOverride),
  opencode: Schema.optionalKey(CliOverride),
  copilot: Schema.optionalKey(CliOverride),
  vibe: Schema.optionalKey(CliOverride),
  antigravity: Schema.optionalKey(CliOverride),
})
const Millis = Schema.Int.check(Schema.isGreaterThan(0))
const isZone = Schema.makeFilter<string>(zone =>
  Option.isSome(DateTime.zoneMakeNamed(zone)) ? undefined : `"${zone}" is not a time zone; use a name like Europe/Paris`,
)

export const AiAccountsOptions = Schema.Struct({
  /** Where new private profiles go (`<root>/<kind>/<id>`). Default: `$NOTRECODE_HOME/ai-accounts/profiles`, else `~/.notrecode/…`. */
  profilesRoot: Schema.optionalKey(Schema.String).annotate({
    description: 'Where new private profiles go (`<root>/<kind>/<id>`). Default: `$NOTRECODE_HOME/ai-accounts/profiles`, else `~/.notrecode/…`.',
  }),
  /**
   * The default `accounts.select` strategy: priority (default), most-remaining, expires-first, round-robin, sticky, or a
   * contributed one.
   */
  strategy: Schema.optionalKey(Schema.String).annotate({
    description:
      'The default `accounts.select` strategy: priority (default), most-remaining, expires-first, round-robin, sticky, or a contributed one. expires-first uses the plan quota that is lost soonest: the percentage left of the week or month, divided by the hours until it resets or the sign-in ends. It compares percentages, not plan sizes: 10% of a large plan counts the same as 10% of a small one.',
  }),
  /**
   * Re-read stale auth status and quota on `accounts.select` through the CLIs (at most one process per stale account and
   * TTL, no tokens), waiting at most `probeDeadlineMs`. Default true. False: routing uses only what `accounts.status`,
   * `accounts.quota`, turn reports and agent CLI refusals recorded.
   */
  probeOnSelect: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Re-read stale auth status and quota on `accounts.select` through the CLIs (at most one process per stale account and TTL, no tokens), waiting at most `probeDeadlineMs`. Default true. False: routing uses only what `accounts.status`, `accounts.quota`, turn reports and agent CLI refusals recorded.',
    default: true,
  }),
  /** How long a select waits for its stale reads before routing on the recorded readings; the reads still land. Default 2 s. */
  probeDeadlineMs: Schema.optionalKey(Millis).annotate({
    description: 'How long a select waits for its stale reads before routing on the recorded readings; the reads still land. Default 2 s.',
  }),
  /** How long after a turn is admitted on the recorded readings its stale ones are re-read in the background. Default 3 s. */
  admissionRefreshDelayMs: Schema.optionalKey(Millis).annotate({
    description:
      "How long after a turn is admitted on the recorded readings its stale ones are re-read in the background, so the read never competes with the turn's own CLI start. Default 3 s.",
  }),
  /** A recorded auth status is re-read after this. Default 5 minutes. */
  statusTtlMs: Schema.optionalKey(Millis).annotate({ description: 'A recorded auth status is re-read after this. Default 5 minutes.' }),
  /** An API key that resolved is re-read after this; `accounts.status` still checks it at once. Default 6 hours. */
  keyStatusTtlMs: Schema.optionalKey(Millis).annotate({
    description: 'An API key that resolved is re-read after this; `accounts.status` still checks it at once. Default 6 hours.',
  }),
  maximumReadingAgeMs: Schema.optionalKey(Millis).annotate({
    description: 'How long a current usage reading can admit work under an account maximum while refresh retries, in milliseconds (default 30 minutes).',
  }),
  /** A recorded quota is re-read after this, or as soon as one of its plan windows resets. Default 5 minutes. */
  quotaTtlMs: Schema.optionalKey(Millis).annotate({
    description: 'A recorded quota is re-read after this, or as soon as one of its plan windows resets. Default 5 minutes.',
  }),
  /**
   * A reading that holds its account spent is read again after this: slower than `quotaTtlMs`, because only a top-up, a
   * plan change or a reset lifts a spend, and a wrong verdict would otherwise keep itself alive until the reset.
   */
  exhaustedQuotaTtlMs: Schema.optionalKey(Millis).annotate({
    description:
      'A reading that holds its account spent is read again after this, or as soon as one of its plan windows resets. Default 1 hour: one read an hour per spent account, instead of none for the days left on its reset, so a top-up or a corrected verdict shows within the hour.',
  }),
  /**
   * Also refresh stale local accounts in the background every this many milliseconds (`accounts.refresh`), so selects
   * rarely wait. Off by default: it spends process starts while nobody routes.
   */
  refreshIntervalMs: Schema.optionalKey(Millis).annotate({
    description:
      'Also refresh stale local accounts in the background every this many milliseconds (`accounts.refresh`), so selects rarely wait. Off by default: it spends process starts while nobody routes.',
  }),
  /** How often an open page looks for account changes another server of this installation stored. Default 5 seconds. */
  followOtherServersMs: Schema.optionalKey(Millis).annotate({
    description:
      'How often an open page looks for account changes (a new quota reading, an account disabled) that another server of this installation stored. It reads the local database only, and only while a page is open. Default 5 seconds.',
  }),
  /**
   * Also refresh accounts whose CLI profile lives on a fleet worker in the same background sweep, one `accounts.refresh`
   * per host through `fleet.exec`. Off by default: it spends that machine's time and needs a connected worker.
   */
  refreshRemote: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Also refresh accounts whose CLI profile lives on a fleet worker in the same background sweep, one accounts.refresh per machine through fleet.exec. Off by default: it spends that machine's time and needs a connected worker.",
  }),
  /**
   * Which accounts the status bar draws: `known` (the default) keeps one chip per account whose quota it can name — a
   * percentage, "limit", the "off" a person set, or the "sign in" an account that needs action asks for — and leaves
   * out the ones that read nothing: no reading yet, a CLI that reports no usage, or a reading whose windows all
   * reset since. `all` draws every account, those included.
   */
  statusBar: Schema.optionalKey(Schema.Literals(['known', 'all'])).annotate({
    description:
      'Which accounts the status bar draws: `known` (the default) keeps one chip per account whose quota it can name — a percentage, "limit", the "off" a person set, or the "sign in" an account that needs action asks for — and leaves out the ones that read nothing. `all` draws every account.',
    default: 'known',
  }),
  /** Whether the status bar draws a chip for an account that is disabled: `hide` (the default) or `show` ("off"). */
  statusBarOff: Schema.optionalKey(Schema.Literals(['hide', 'show'])).annotate({
    description:
      'Whether the status bar draws a chip for an account that is disabled: `hide` (the default) leaves it out, `show` draws it as "off". The account cards list it either way, with its switch.',
    default: 'hide',
  }),
  /** Whether the AI accounts page lists the accounts that are disabled: `show` (the default) or `hide`. */
  listOff: Schema.optionalKey(Schema.Literals(['show', 'hide'])).annotate({
    description:
      'Whether the AI accounts page lists the accounts that are disabled: `show` (the default) lists them with the others, `hide` leaves them out and says under the list how many are hidden, with Show beside it.',
    default: 'show',
  }),
  /**
   * Show a small quota ring at the end of the thread list's toolbar: the account the next turn would use and the share
   * of its window already used, from recorded readings only (no CLI start). A press opens the Quota panel.
   */
  quotaRing: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Show a small quota ring at the end of the thread list's toolbar: the account the next turn would use and the share of its reading window already used, from recorded readings only (no CLI start). A press opens the Quota panel. Off by default: the toolbar is unchanged.",
    default: false,
  }),
  /**
   * Show the limit card above the composer when a message is held by a usage limit: which account has no quota left,
   * when it resets, the other account with its room left, and one press to continue there or wait.
   */
  limitCard: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Show a card above the composer when a message is held by a usage limit: which account has no quota left, when it resets, the other account with its room left, and one press to continue there or wait. Off by default: the queue keeps its one-line limit note.',
    default: false,
  }),
  /**
   * The accounts left out of the usage popover, by id. Hiding one there changes only that list: the account stays on,
   * keeps its place in routing and its chip in the status bar. The popover says how many are hidden and shows them again.
   */
  usageHidden: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
    description:
      'The accounts left out of the usage popover, by id. Hiding one there changes only that list: the account stays on, keeps its place in routing and its chip in the status bar. The popover says how many are hidden and shows them again.',
    default: [],
  }),
  /**
   * How many points before a full plan window an account stops, when its provider would bill extra usage and the account
   * does not allow it: a full window no longer refuses a turn there, it bills it. Default 2.
   */
  stopBeforeFullPercent: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0, maximum: 50 }))).annotate({
    description:
      'How many points before a full plan window an account stops, when its provider would bill extra usage and the account does not allow it. A higher number leaves more of the plan unused and more room for a turn that is still running. Default 2.',
    default: 2,
  }),
  /** How long an exhaustion an agent CLI reported lasts when the provider reported no reset. Default 15 minutes. */
  exhaustedCooldownMs: Schema.optionalKey(Millis).annotate({
    description: 'How long an exhaustion an agent CLI reported lasts when the provider reported no reset. Default 15 minutes.',
  }),
  /**
   * How long a status or quota read may hold the caller. A CLI that never answers (measured: `codex login status` stuck
   * after a fresh sign-in) makes the reading `unknown` with the command to run by hand, never a hung command. Default 5 s.
   */
  probeTimeoutMs: Schema.optionalKey(Millis).annotate({
    description:
      'How long a status or quota read may hold the caller. A CLI that never answers (measured: `codex login status` stuck after a fresh sign-in) makes the reading `unknown` with the command to run by hand, never a hung command. Default 5 s.',
  }),
  quotaReadTimeoutMs: Schema.optionalKey(Millis).annotate({
    description:
      "How long a CLI's quota read may take. No turn waits on it (a turn decides on the recorded reading), so it is longer than probeTimeoutMs: `claude`'s usage request took 9.5–15 s at load 35–49, and a 5 s bound left every reading unknown. Default 30 s.",
  }),
  /** Per CLI call that is not a probe (a sign-in, a turn's own helper). Default 20 s. */
  cliTimeoutMs: Schema.optionalKey(Millis).annotate({ description: "Per CLI call that is not a probe (a sign-in, a turn's own helper). Default 20 s." }),
  /** For `accounts.signIn` in interactive mode. Default 15 minutes. */
  loginTimeoutMs: Schema.optionalKey(Millis).annotate({ description: 'For `accounts.signIn` in interactive mode. Default 15 minutes.' }),
  versionProbeTimeoutMs: Schema.optionalKey(Millis).annotate({
    description:
      'Per executable or registry request time limit for agent CLI versions. A Node-based launcher (GitHub Copilot CLI) measured 6.8 s cold on a machine under load, so a tighter limit reports a healthy CLI as `timeout`. Default: 10 seconds.',
  }),
  versionProbeConcurrency: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThan(0))).annotate({
    description:
      'How many CLIs `harness.versions` probes at once. Default: 6 (a probe is a child process start, not CPU work; turn it down on a loaded machine).',
  }),
  versionCacheTtlMs: Schema.optionalKey(Millis).annotate({
    description: 'How long agent CLI versions reuse untrusted public registry metadata in this process. Default: 1 hour.',
  }),
  managerTimeoutMs: Schema.optionalKey(Millis).annotate({
    description: 'How long `harness.update` lets a CLI installer run before it is stopped and the update reported failed. Default: 10 minutes.',
  }),
  nixFlake: Schema.optionalKey(Schema.String).annotate({
    description:
      'The Nix flake that configures this machine (a nixfiles checkout). An agent CLI that flake installs gets a plan naming the package pin or the flake input that owns it, and the lock update to run. Default: $NH_FLAKE; unset keeps the generic rebuild step.',
  }),
  updatePlanTtlMs: Schema.optionalKey(Millis).annotate({
    description:
      'How long the plan `harness.updatePlan` prints stays usable for `harness.update`: an approval does not linger while the machine changes under it. Default: 10 minutes.',
  }),
  /**
   * Look for harness CLI releases in the background every this many milliseconds and notify the installation's owner of
   * each one (`harness.update-available`), with an Update action that plans and runs after the person confirms. Off by
   * default: it spends registry requests and a version probe per CLI. Off in tests too: no interval configured, no
   * schedule, and the pass itself is driven directly by name.
   */
  updateCheckIntervalMs: Schema.optionalKey(Millis).annotate({
    description:
      'Look for agent CLI releases in the background every this many milliseconds and notify the installation owner of each new one, with an Update action that plans and runs only after the person confirms. Off by default, and off in tests: no interval, no schedule. Registry metadata is untrusted and cached for `versionCacheTtlMs`.',
  }),
  signInEndNotice: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      'Notify the installation owner seven and four days before the date a CLI names for the end of an account sign-in, and once when it has ended. On by default: it reads stored status checks and starts no CLI.',
    default: true,
  }),
  signInEndCheckMs: Schema.optionalKey(Millis).annotate({
    description: 'How often the stored sign-in dates are looked at for a notification to send or close. Default: 10 minutes.',
  }),
  timeZone: Schema.optionalKey(Schema.String.check(isZone)).annotate({
    description:
      'The time zone the days in a sign-in notification are written in, for example `Europe/Paris`. Default: the time zone of the machine that serves.',
  }),
  /** Override a CLI binary (and leading args) per kind. */
  cli: Schema.optionalKey(CliOverrides).annotate({
    description:
      'Override a CLI binary (and leading args) per kind; `models` replaces the model ids it offers, `extraModels` adds ids to the ones it lists, `only` is the models that kind may run at all.',
  }),
  vibeAppServer: Schema.optionalKey(CliOverride).annotate({
    description: 'Override the vibe-app-server binary (and leading args) on the machine of the account for status reads.',
  }),
  /**
   * How long one profile's model catalog read may take before `agents.list { includeModels: true }` answers with what it
   * has. Default 5 s: a read is one short exchange with a CLI that is already installed.
   */
  catalogTimeoutMs: Schema.optionalKey(Millis).annotate({
    description: "How long one profile's model catalog read may take. Default 5 s.",
  }),
  /** A profile's recorded catalog is read again after this. Default 10 minutes: a CLI's model list rarely changes. */
  catalogTtlMs: Schema.optionalKey(Millis).annotate({ description: "A profile's recorded model catalog is read again after this. Default 10 minutes." }),
  /**
   * Also read an Antigravity account's model list in the background every this many milliseconds, so a model Google adds
   * shows up by itself. Off by default: it starts `agy models` while nobody asks. `cli.antigravity.models` keeps it off:
   * that list replaces what agy offers.
   */
  catalogFollowMs: Schema.optionalKey(Millis).annotate({
    description:
      "Also read an Antigravity account's model list in the background every this many milliseconds (`agy models`, no tokens), so new models show up by themselves. Off by default: it starts a process while nobody asks. Setting `cli.antigravity.models` keeps it off.",
  }),
  /** External agent id → account kind it runs as. Default `{ 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', copilot: 'copilot', vibe: 'vibe', antigravity: 'antigravity' }`; `{}` turns the integration off. */
  agents: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literals(['claude', 'codex', 'opencode', 'copilot', 'vibe', 'antigravity']))).annotate({
    description:
      "External agent id → account kind it runs as. Default `{ 'claude-code': 'claude', codex: 'codex', opencode: 'opencode', copilot: 'copilot', vibe: 'vibe', antigravity: 'antigravity' }`; `{}` turns the integration off.",
  }),
  /**
   * Also lease accounts whose CLI profile lives on a fleet worker (`accounts.add { host }`); the turn then runs on that
   * worker, through `fleet.exec`. Off by default: it needs a connected worker, and it spends that machine's time.
   */
  remoteTurns: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Also lease accounts whose CLI profile lives on a fleet worker (`accounts.add { host }`); the turn then runs on that worker, through `fleet.exec`. Off by default: it needs a connected worker, and it spends that machine's time.",
  }),
  dshCredentials: Schema.optionalKey(Schema.Boolean).annotate({
    description:
      "Resolve a `secret:NAME` nothing else holds from the keys DSH already uses, read at call time and never copied: a name from `refs` in `$DSH_HOME/.credentials.yaml` (else DSH's own default home), or `DSH_<ROW>` for the key DSH uses for one Copilot (its sign-in's GitHub token), Mistral or Command Code row (its `refs` key, else the one Vibe or the Command Code CLI saved). What accounts imported from DSH use. Default true; false stops reading those files.",
    default: true,
  }),
  /**
   * The id this installation answers as in maintenance grants and fleet plans. Default: created once under
   * `$NOTRECODE_HOME/harness-maintenance/machine-id` and kept, so a grant issued here names this machine and a copied grant
   * never matches.
   */
  machineId: Schema.optionalKey(Schema.String).annotate({
    description:
      'The id this installation answers as in maintenance grants and fleet plans. Default: created once under `$NOTRECODE_HOME/harness-maintenance/machine-id` and kept, so a grant issued here names this machine and a copied grant never matches.',
  }),
  /**
   * Where a downloaded release binary may have been built: `releases.verify` accepts one only when its SHA-256 matches
   * SHA256SUMS AND a Sigstore provenance attestation verifies for this repository, workflow and `cli-v*` tag. Default
   * `astahmer/notrecode` and `.github/workflows/release-cli.yml`, the repository `release-cli.yml` publishes from.
   */
  releaseTrust: Schema.optionalKey(
    Schema.Struct({
      repository: Schema.optionalKey(Schema.String),
      workflow: Schema.optionalKey(Schema.String),
      refPrefix: Schema.optionalKey(Schema.String),
    }),
  ).annotate({
    description:
      'Where a downloaded release binary may have been built: `releases.verify` accepts one only when its SHA-256 matches SHA256SUMS AND a Sigstore provenance attestation verifies for this repository, workflow and `cli-v*` tag. Default `astahmer/notrecode` and `.github/workflows/release-cli.yml`.',
  }),
  /** How long `releases.verify` lets `gh attestation verify` answer. Default: 30 seconds. */
  releaseTrustTimeoutMs: Schema.optionalKey(Millis).annotate({
    description: 'How long `releases.verify` lets `gh attestation verify` answer (it reaches GitHub). Default: 30 seconds.',
  }),
})
export type AiAccountsOptions = typeof AiAccountsOptions.Type
