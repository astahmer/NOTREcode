import { CallerGrant, CurrentInvocation } from '@notrecode/kernel/invocation'
import { accountsSignedInEvent } from '@notrecode/runtime-contracts/accounts-sign-in'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Secrets } from '@notrecode/models'
import { Clock, Deferred, Effect, FileSystem, Option, Path, Duration, Record, Redacted, type Result, Schedule, Schema, type Scope, Semaphore } from 'effect'
import type { HttpClient } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import { type CliRunner, CliRunners } from './cli-runner.ts'
import {
  type Account,
  AccountCliFailure,
  accountKinds,
  AccountExists,
  AccountKind,
  AccountNotFound,
  AccountId,
  type AccountCards,
  type AccountsAddInput,
  type AccountView,
  type AuthStatus,
  type Candidate,
  type DeclaredAccount,
  type DeclareResult,
  IdentityMismatch,
  InvalidAccount,
  localHost,
  type LoginInstructions,
  type ManualAccount,
  type NextPick,
  NoAccountAvailable,
  type ObservedWindow,
  type Quota,
  type QuotaLeft,
  type QuotaWindow,
  accountsRank,
  type SelectInput,
  type Selection,
  type Skipped,
  type SpentAccount,
} from './contracts.ts'
import { type RecoveryEntry } from './panel-contracts.ts'
import { AccountSlug } from './account-slug.ts'
import { type CliKind, type DefaultProfiles, Logins } from './detect.ts'
import { type Driver, drivers, type ProfileEnvironment, quotaProbeFailure, ShellCommands, TurnWindows } from './drivers.ts'
import { readMistralBilling, unreadMistral } from './mistral-billing.ts'
import { MistralCredit } from './mistral-credit.ts'
import { isOpencodeGoApi, readOpencodeGoUsage, unreadOpencodeGo } from './opencode-go-usage.ts'
import { SignInEndDate } from './sign-in-end-date.ts'
import type { AccountState, Store, StoredAccount } from './store.ts'
import { quotaResetLabel } from './quota-reset-label.ts'
import { PlanGuard } from './plan-guard.ts'
import { QuotaLanes } from './quota-lanes.ts'
import { QuotaSummary } from './quota-summary.ts'
import { noLocalProfileReading, readVibeAccountStatus } from './vibe-account-status.ts'
import { CopilotSignIn } from './copilot-account-status.ts'
import { AccountNames } from './account-names.ts'
import { AccountIdentity } from './identity.ts'
import { makeDeviceSignIns } from './device-sign-in.ts'

interface CliOverride {
  readonly binary?: string | undefined
  /** Arguments placed before the driver's own (a wrapper script, a fixture). */
  readonly args?: ReadonlyArray<string> | undefined
}

export interface AccountsSettings {
  readonly profilesRoot: string
  readonly strategy: string
  readonly statusTtlMs: number
  /** A key that resolved is re-read after this, so one removed from the store shows within a day's few reads. */
  readonly keyStatusTtlMs: number
  readonly maximumReadingAgeMs: number
  readonly quotaTtlMs: number
  /** A reading that holds its account spent is read again after this: slower than `quotaTtlMs`, since only a top-up or a reset lifts it. */
  readonly exhaustedQuotaTtlMs: number
  readonly exhaustedCooldownMs: number
  /** How many points before a full window an account stops when its provider would bill extra usage nobody allowed. */
  readonly stopBeforeFullPercent: number
  readonly probeOnSelect: boolean
  /** How long `accounts.select` waits for its stale readings; past it, routing uses the recorded ones and the reads land later. */
  readonly probeDeadline: Duration.Input
  /** How long after a turn's admission its stale readings are re-read in the background, clear of the turn's own CLI start. */
  readonly admissionRefreshDelay: Duration.Input
  /** Bound on a status or quota read: past it the reading is `unknown`, never a hung command. */
  readonly probeTimeout: Duration.Input
  /** A CLI's quota read: no turn waits on it, so it may take what a loaded machine needs (`quotaReadTimeoutMs`). */
  readonly quotaReadTimeout: Duration.Input
  readonly cliTimeout: Duration.Input
  readonly loginTimeout: Duration.Input
  readonly cli: Partial<Record.ReadonlyRecord<Exclude<AccountKind, 'api'>, CliOverride>>
  readonly vibeAppServer?: CliOverride | undefined
  /** Each CLI's default profile on this machine: an account there runs the CLI without moving its home. */
  readonly defaultProfiles: DefaultProfiles
  /** The accounts the active user profile declares (`accounts.declare`), reconciled on first use. */
  readonly declarations: ReadonlyArray<DeclaredAccount>
}

const kindLabels = {
  claude: 'Claude',
  codex: 'Codex',
  opencode: 'OpenCode',
  copilot: 'Copilot',
  vibe: 'Mistral Vibe',
  antigravity: 'Antigravity',
  api: 'API key',
} satisfies Record.ReadonlyRecord<AccountKind, string>
/** How often a running turn asks again: a window grows about one point a minute, inside `stopBeforeFullPercent`'s default. */
const planCheckEveryMs = 60_000

const planKinds: ReadonlySet<QuotaWindow['kind']> = new Set(['session', 'weekly', 'monthly'])

/** Every surface lists a reading's windows shortest first (session before weekly), however they were read or merged. */
const shortestFirst = (left: QuotaWindow, right: QuotaWindow) => (left.windowMinutes ?? Infinity) - (right.windowMinutes ?? Infinity)
const planWindows = (quota: Pick<Quota, 'windows'>) => quota.windows.filter(window => planKinds.has(window.kind))

/** A window whose reset already passed describes a period that is over: it neither blocks nor sets the headroom. */
const currentWindows = (windows: ReadonlyArray<QuotaWindow>, now: number) => windows.filter(window => window.resetsAt === null || window.resetsAt > now)

const remainingOf = (windows: ReadonlyArray<QuotaWindow>) =>
  windows.length === 0 ? null : Math.max(0, 100 - Math.max(...windows.map(window => window.usedPercent)))

/** A window whose reset passed is a period that is over: all of it is left, until a reading names the next reset. */
const windowLeft = (window: QuotaWindow | undefined, now: number) => {
  if (window === undefined) return null
  if (window.resetsAt !== null && window.resetsAt <= now) return { percent: 100, resetsAt: null }
  return { percent: Math.max(0, Math.round((100 - window.usedPercent) * 10) / 10), resetsAt: window.resetsAt }
}

const quotaLeft = (quota: Quota | null, now: number): QuotaLeft | undefined =>
  quota === null
    ? undefined
    : {
        session: windowLeft(
          quota.windows.find(window => window.kind === 'session'),
          now,
        ),
        week: windowLeft(
          quota.windows.find(window => window.kind === 'weekly'),
          now,
        ),
      }

/** Why `accounts.select` found no account, saying what the caller can do next. */
const noAccountHint = (reason: 'empty' | 'unusable' | 'strategy', kind: AccountKind, host: string) => {
  if (reason === 'strategy') return 'The strategy returned no account; use another strategy.'
  if (reason === 'unusable') return 'Sign the skipped accounts in (accounts.login), enable one (accounts.enable), wait for a reset, or add another account.'
  return `Add a ${kind} account with accounts.add${host === localHost ? '' : ` on host ${host}`}.`
}

/** What `choose` reads: a selection's input, with the kind and thread optional for a preview across kinds. */
type ChooseInput = Omit<SelectInput, 'kind' | 'thread'> & {
  readonly kind?: AccountKind | undefined
  readonly thread?: string | undefined
  readonly awaitReads?: boolean
  readonly only?: ReadonlyArray<string> | undefined
  /** The model a CLI turn runs on, null when nobody named one: its own full week is billed like the plan's. */
  readonly turnModel?: string | null
  /** The account whose prompt cache still holds the thread's conversation. */
  readonly warm?: string | undefined
}

/**
 * The stored quota evaluated at `now`, with the runtime's own exhaustion folded in. A spent window holds the account
 * until the reset it names, and a runtime refusal holds it on its own: the later of the two wins, so a shorter refusal
 * never shortens a known reset, and a cool-down recorded for an unknown reset keeps holding as far as it reaches. A
 * window whose reset passed is spent no more, and the headroom left is the one of the windows still running.
 *
 * A reading that names lanes (Mistral's API credit and Vibe & Studio allowance) is the authority on which of them is
 * spent: its account-wide verdict is every lane spent, and a hold recorded without a lane scope does not turn it into
 * one, because the lanes say a route is still there. `limitedRoutes` is the same list, shrunk by the windows that reset
 * since the reading.
 *
 * A reading a turn has since contradicted (`lowerSaidAt`) is as old as that contradiction, so no surface calls it fresh.
 */
const effectiveQuota = (state: AccountState, now: number): Quota | null => {
  if (state.quota === null) return null
  const quota = { ...state.quota, checkedAt: Math.min(state.quota.checkedAt, state.quota.lowerSaidAt ?? state.quota.checkedAt) }
  const plan = currentWindows(planWindows(quota), now)
  // A plan the provider bills beyond (`allowExtraUsage`) is already not exhausted by a full window: keep that verdict.
  const everywhere = quota.exhausted && QuotaLanes.spentEverywhere(quota, now)
  const perLane = QuotaLanes.namesLanes(quota)
  const refused = state.exhaustedUntil !== null && state.exhaustedUntil > now && (everywhere || !perLane)
  const blocks = [...(everywhere ? QuotaLanes.resetsOf(quota, now) : []), ...(refused && state.exhaustedUntil !== null ? [state.exhaustedUntil] : [])]
  const blocked = QuotaLanes.blockedRoutes(quota, now)
  const limitedRoutes = (quota.limitedRoutes ?? blocked).filter(lane => blocked.some(gate => QuotaLanes.covers(gate, lane)))
  const remainingPercent = remainingOf(plan)
  const exhausted = everywhere || blocks.length > 0
  if (!exhausted) return { ...quota, exhausted: false, exhaustedUntil: null, limitedRoutes, remainingPercent }
  return {
    ...quota,
    exhausted: true,
    exhaustedUntil: blocks.length > 0 ? Math.max(...blocks) : quota.exhaustedUntil,
    limitedRoutes,
    remainingPercent,
    reason: state.exhaustedReason ?? quota.reason,
  }
}

/**
 * The part of a plan that is lost if nobody uses it: the weekly or monthly window with the least left, since that one
 * stops the account, up to its reset or the end of the sign-in. A window whose reset passed names no next one yet.
 */
const expiringOf = (state: AccountState, now: number): Candidate['expiring'] => {
  const long = (state.quota?.windows ?? []).filter(window => window.kind === 'weekly' || window.kind === 'monthly')
  const ends = long.flatMap(window =>
    window.resetsAt !== null && window.resetsAt > now ? [{ remainingPercent: Math.max(0, 100 - window.usedPercent), endsAt: window.resetsAt }] : [],
  )
  const least = ends.toSorted((left, right) => left.remainingPercent - right.remainingPercent || left.endsAt - right.endsAt)[0]
  if (least === undefined) return null
  const signInEndsAt = SignInEndDate.kept(state.auth, now).signInEndsAt ?? null
  return signInEndsAt === null ? least : { ...least, endsAt: Math.min(least.endsAt, signInEndsAt) }
}

export interface AccountsDeps {
  readonly store: Store
  readonly settings: AccountsSettings
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly path: Path.Path
  readonly secrets: Option.Option<Secrets['Service']>
  readonly http: Option.Option<HttpClient.HttpClient>
  /** The plugin's scope: refreshes that outlive a select's deadline finish in it and stop with the plugin. */
  readonly scope: Scope.Scope
  /**
   * The host lives for one call (`HostLifetime.submitOnly`, a one-shot `notre` command): work forked into `scope` stops
   * when the call answers, so a device sign-in, whose CLI must outlive the answer, is refused here instead of printing a
   * code for a login that is already gone.
   */
  readonly oneShot?: boolean
}

/** CLI reads running at once across accounts: each is a process start. */
const refreshConcurrency = 4

/** The reads one account is due for. */
interface DueReads {
  readonly status: boolean
  readonly quota: boolean
  readonly signInEnd: boolean
}

/** Two resets this close name the same period: the provider's own times move by a second or so between answers. */
const periodSlack = 5 * 60_000

/** Who a reading named, kept when a later one proves the sign-in without naming anybody. */
const identityOf = (auth: AuthStatus | null) => (auth?.identity === undefined ? {} : { identity: auth.identity })

// A usage reading proves the login but only auth status names its subscription.
const loginOf = (auth: AuthStatus | null) => ({
  ...identityOf(auth),
  ...(auth?.state === 'authenticated' && auth.plan !== undefined ? { plan: auth.plan } : {}),
})

/** How the reason of a hold a reading recorded starts: a later reading with headroom lifts it (`recordHold`). */
const planSpent = 'plan spent: '

/**
 * How often a handed-out sign-in is checked for its outcome, one status read (a CLI start of about half a second) each:
 * every 5 s while a person is likely at the browser step, then every 30 s until `loginTimeout`. A refresh (the status
 * bar's, when the page is shown again) reads a watched account at once.
 */
const signInRecheck = Schedule.spaced('5 seconds').pipe(Schedule.upTo({ duration: '2 minutes' }), Schedule.concat(Schedule.spaced('30 seconds')))

/** The account use cases behind the `accounts.*` operations. Each one is called through the kernel by the plugin. */
export const makeAccounts = (deps: AccountsDeps) => {
  const local = CliRunners.local(deps.spawner)
  const runnerFor = (account: Account): CliRunner => (account.host === localHost ? local : CliRunners.fleet(account.host))
  /** Accounts whose interactive sign-in is running in this process: a cancelled one clears its entry as it unwinds. */
  const pendingLogins = new Set<string>()
  /** Accounts whose handed-out sign-in line is being watched for its outcome (`awaitSignIn`). */
  const awaitingSignIn = new Set<string>()

  /** Wakes turns parked for sign-in once an account is reported signed in; a missing runs plugin is not a failure. */
  const signalSignedIn = () =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      yield* kernel.invokeEncoded('runs.signal', { event: accountsSignedInEvent }).pipe(Effect.ignore)
    })

  const binaryOf = (driver: Driver) => {
    const override = deps.settings.cli[driver.kind]
    return { binary: override?.binary ?? driver.binary, prefix: override?.args ?? [] }
  }

  const driverOf = (account: Account) => (account.kind === 'api' ? null : drivers[account.kind])

  const environmentOf = (account: Account): ProfileEnvironment => {
    if (account.kind === 'api' || account.profileDir === null) return {}
    const environment = drivers[account.kind].environment(account.profileDir)
    return account.kind !== 'vibe' && account.host === localHost && account.profileDir === deps.settings.defaultProfiles[account.kind]
      ? Logins.defaultEnvironment(environment)
      : environment
  }

  /** What a turn's CLI starts with: the profile, plus a token's `secret:` reference, which the spawn resolves. */
  const leaseEnvironmentOf = (account: Account): ProfileEnvironment =>
    account.kind === 'copilot' && account.secret !== null ? { ...environmentOf(account), COPILOT_GITHUB_TOKEN: account.secret } : environmentOf(account)

  const require = (id: string) =>
    Effect.flatMap(deps.store.get(id), found =>
      Option.match(found, {
        onNone: () => Effect.fail(new AccountNotFound({ account: id, hint: 'List the accounts with accounts.list, or add one with accounts.add.' })),
        onSome: stored => Effect.succeed(stored),
      }),
    )

  const cliFailure = (account: Account, message: string, hint: string, timedOut: boolean) =>
    new AccountCliFailure({ account: account.id, kind: account.kind, message, hint, timedOut })

  /** Past its bound, a probe answers `unknown` with the command to run by hand: it never holds the caller. */
  const boundedReading = <A, R>(run: Effect.Effect<A, AccountCliFailure, R>, byHand: string, unknown: (detail: string) => A) =>
    run.pipe(
      Effect.catchTag('AccountCliFailure', error =>
        error.timedOut === true ? Effect.succeed(unknown(`${error.message}; run it by hand: ${byHand}`)) : Effect.fail(error),
      ),
    )

  const view = (stored: StoredAccount, state: AccountState, now: number): AccountView => {
    const quota = effectiveQuota(state, now)
    const left = quotaLeft(quota, now)
    const guard =
      stored.account.maximums === undefined
        ? undefined
        : PlanGuard.verdict({
            account: stored.account,
            quota,
            now,
            maximumReadingAgeMs: deps.settings.maximumReadingAgeMs,
            stopBefore: deps.settings.stopBeforeFullPercent,
          })
    const account = stored.account
    const driver = driverOf(account)
    // Only the official executable and profile selectors. A configured wrapper or a lease may carry private arguments.
    const launchCommand =
      driver === null || account.profileDir === null || account.secret !== null || account.kind === 'antigravity'
        ? undefined
        : ShellCommands.line({
            environment: environmentOf(account),
            command: account.kind === 'opencode' ? [driver.binary, '--standalone'] : [driver.binary],
          })
    return {
      account,
      ...(launchCommand === undefined ? {} : { launchCommand }),
      auth: state.auth,
      quota,
      ...(guard?._tag === 'maximum' || guard?._tag === 'unknown' ? { maximumReason: PlanGuard.reason(guard, now) } : {}),
      readDueAt: stored.account.enabled ? readsDue(stored, state, now).dueAt : null,
      ...(left === undefined ? {} : { left }),
    }
  }

  const list = Effect.fn('accounts list')(function* (filter: { readonly kind?: AccountKind; readonly host?: string; readonly enabled?: boolean }) {
    const found = yield* deps.store.list(filter)
    const states = yield* deps.store.states(found.map(stored => stored.account.id))
    const now = yield* Clock.currentTimeMillis

    return found.map(stored =>
      view(stored, states.get(stored.account.id) ?? { auth: null, quota: null, exhaustedUntil: null, exhaustedReason: null, lastUsedAt: null }, now),
    )
  })

  const makePrivateDirectory = (directory: string) =>
    Effect.gen(function* () {
      yield* deps.fs.makeDirectory(directory, { recursive: true, mode: 0o700 })
      // makeDirectory leaves an existing directory's mode alone and honors the umask: set it explicitly.
      yield* deps.fs.chmod(directory, 0o700)
    })

  /** A profile under this root is notrecode's to recreate; one outside it was adopted from a CLI and belongs to the user. */
  const underProfilesRoot = (directory: string) => {
    const root = deps.path.resolve(deps.settings.profilesRoot)
    return deps.path.resolve(directory).startsWith(`${root}${deps.path.sep}`)
  }

  /**
   * Whether notrecode made this account's local profile, judged on real paths: a link under the profiles root that points
   * at the person's own `~/.codex` is theirs. Anything unreadable is the person's.
   */
  const ownsProfile = (account: Account): Effect.Effect<boolean> => {
    const directory = account.profileDir
    if (directory === null || account.host !== localHost) return Effect.succeed(false)
    return Effect.all([deps.fs.realPath(deps.settings.profilesRoot), deps.fs.realPath(directory)]).pipe(
      Effect.map(([root, real]) => real.startsWith(`${root}${deps.path.sep}`)),
      Effect.orElseSucceed(() => false),
    )
  }

  /**
   * `accounts.login` can run long after the account was added, and a profile directory can disappear in between: the
   * printed command would then create the CLI's default profile instead of signing in to this account. Recreate the
   * private profile; an adopted external one is the user's, so report the way back rather than re-create it.
   */
  const ensureProfileDirectory = (stored: StoredAccount) =>
    Effect.gen(function* () {
      const account = stored.account
      const directory = account.profileDir
      if (directory === null || account.host !== localHost) return
      if (yield* deps.fs.exists(directory).pipe(Effect.orElseSucceed(() => false))) return
      if (!underProfilesRoot(directory))
        return yield* new InvalidAccount({
          message: `the CLI profile ${directory} is gone`,
          hint: `the CLI profile ${directory} is gone: accounts.remove ${account.id}, then accounts.adopt or accounts.add`,
        })
      yield* makePrivateDirectory(directory).pipe(
        Effect.mapError(
          () =>
            new InvalidAccount({
              message: `could not create the private profile directory ${directory}`,
              hint: 'Check that the profiles root is writable, or set the plugin option profilesRoot.',
            }),
        ),
      )
    })

  const add = Effect.fn('accounts add')(function* (input: AccountsAddInput) {
    const kind = input.kind
    const host = input.host ?? localHost
    if (kind === 'api' && (input.secret === undefined || input.provider === undefined))
      return yield* new InvalidAccount({
        message: 'an API-key account needs a secret reference and a provider',
        hint: "Pass secret: 'secret:ENV_VAR_NAME' and provider: 'anthropic' (the models provider prefix the key pays for).",
      })
    // A Copilot CLI reads a GitHub token from COPILOT_GITHUB_TOKEN: its reference is resolved where the CLI starts, here.
    const tokenSignIn = kind === 'copilot' && input.secret !== undefined && input.provider === undefined
    if (kind !== 'api' && !tokenSignIn && (input.secret !== undefined || input.provider !== undefined))
      return yield* new InvalidAccount({
        message: `a ${kind} account signs in through its CLI profile and takes no secret or provider`,
        hint: `Drop secret/provider, then run accounts.login; for an API key use kind: 'api' (only a copilot account takes a GitHub token reference).`,
      })
    if (tokenSignIn && host !== localHost)
      return yield* new InvalidAccount({
        message: `a copilot account that signs in with a token reference runs on this machine, not on worker ${host}`,
        hint: `Sign it in on that worker with accounts.login instead, or add it here without host.`,
      })
    if (kind === 'api' && input.profileDir !== undefined)
      return yield* new InvalidAccount({ message: 'an API-key account has no CLI profile', hint: 'Drop profileDir.' })
    if (kind !== 'api' && host !== localHost && input.profileDir === undefined)
      return yield* new InvalidAccount({
        message: `a remote account needs the profile path on worker ${host}`,
        hint: 'Pass profileDir: an absolute path on that worker (created with mode 0700 through fleet.run).',
      })
    // agy keeps its Google sign-in in the OS keychain, which every HOME on this machine shares, so a private profile could
    // not hold a second login: an Antigravity account on this machine is the machine's agy profile.
    const machineProfile = kind === 'antigravity' && host === localHost && input.profileDir === undefined
    const agyProfile = deps.settings.defaultProfiles.antigravity
    if (machineProfile && agyProfile === undefined)
      return yield* new InvalidAccount({ message: "this machine has no HOME, so agy's profile cannot be found", hint: 'Set HOME, or pass profileDir.' })
    const requestedProfile = machineProfile ? agyProfile : input.profileDir
    if (machineProfile && agyProfile !== undefined && !(yield* deps.fs.exists(agyProfile).pipe(Effect.orElseSucceed(() => false))))
      yield* makePrivateDirectory(agyProfile).pipe(
        Effect.mapError(
          () => new InvalidAccount({ message: `could not create agy's profile ${agyProfile}`, hint: 'Run agy login once, then add the account again.' }),
        ),
      )
    const existing = yield* deps.store.list({ kind })
    // The default id names what the account is: `<provider>-<label slug>` from the name the caller gave, else the provider
    // and its next number (`claude-1`). A taken id takes a numeric suffix, so creating one never fails on a name.
    const all = yield* deps.store.list({})
    // A CLI home is the account: its login, its sessions and its quota live there, so a second id on it would be the same
    // account counted twice, with runs and quota split between two names.
    const holder = all.find(each => each.account.host === host && each.account.profileDir !== null && each.account.profileDir === requestedProfile)
    if (holder !== undefined)
      return yield* new AccountExists({
        account: holder.account.id,
        hint: machineProfile
          ? `This machine's agy login is already the account ${holder.account.id}: agy keeps one Google sign-in per machine, so sign in to another account with agy login on that account.`
          : `The CLI home ${requestedProfile} is already the account ${holder.account.id}: use that id, or pass another profileDir.`,
      })
    const taken = new Set(all.map(each => each.account.id))
    const named = input.displayName === undefined ? undefined : { kind, provider: input.provider ?? null }
    const id =
      input.id ??
      AccountSlug.unique(
        named === undefined
          ? `${kind}-${existing.length + 1}`
          : AccountSlug.of({
              provider: AccountSlug.providerOf(named),
              label: AccountSlug.labelOf({ displayName: input.displayName ?? null, source: undefined, account: named }),
            }),
        taken,
      )
    if (Option.isSome(yield* deps.store.get(id)))
      return yield* new AccountExists({ account: id, hint: 'Pick another id, or remove the existing account with accounts.remove.' })
    const now = yield* Clock.currentTimeMillis
    let profileDir: string | null = null
    let profileOwned = false
    if (kind !== 'api' && host === localHost && requestedProfile !== undefined) {
      if (!(yield* deps.fs.exists(requestedProfile).pipe(Effect.orElseSucceed(() => false))))
        return yield* new InvalidAccount({
          message: `the profile directory ${requestedProfile} does not exist`,
          hint: 'Pass an existing CLI config home to adopt it, or omit profileDir to get a new private one.',
        })
      profileDir = requestedProfile
    }
    if (kind !== 'api' && host === localHost && requestedProfile === undefined) {
      profileDir = deps.path.join(deps.settings.profilesRoot, kind, id)
      profileOwned = true
      const created = makePrivateDirectory(deps.settings.profilesRoot).pipe(
        Effect.andThen(makePrivateDirectory(deps.path.join(deps.settings.profilesRoot, kind))),
        Effect.andThen(makePrivateDirectory(profileDir)),
      )
      yield* created.pipe(
        Effect.mapError(
          () =>
            new InvalidAccount({
              message: `could not create the private profile directory under ${deps.settings.profilesRoot}`,
              hint: 'Check that the profiles root is writable, or set the plugin option profilesRoot.',
            }),
        ),
      )
    }
    if (kind !== 'api' && host !== localHost && input.profileDir !== undefined) {
      profileDir = input.profileDir
      profileOwned = true
      const made = yield* CliRunners.fleet(host)
        .run({ binary: 'mkdir', args: ['-p', '-m', '700', profileDir], environment: {}, timeout: deps.settings.cliTimeout })
        .pipe(Effect.mapError(error => new InvalidAccount({ message: error.message, hint: error.hint })))
      if (made.exitCode !== 0)
        return yield* new InvalidAccount({ message: `could not create ${profileDir} on worker ${host}`, hint: 'Check the path is writable on that worker.' })
    }
    const account: Account = {
      id,
      kind,
      displayName: input.displayName ?? `${kindLabels[kind]} ${existing.length + 1}`,
      host,
      profileDir,
      secret: input.secret ?? null,
      provider: input.provider ?? null,
      enabled: input.enabled ?? true,
      priority: input.priority ?? 0,
      labels: input.labels ?? [],
      allowExtraUsage: input.allowExtraUsage ?? false,
      ...(input.expectedIdentity === undefined ? {} : { expectedIdentity: input.expectedIdentity }),
      createdAt: now,
    }
    yield* deps.store.insert({ account, profileOwned })

    return account
  })

  const statusCommand = (input: {
    driver: Driver
    status: NonNullable<Driver['status']>
    runner: CliRunner
    environment: ProfileEnvironment
    cwd: string | undefined
    timeout: Duration.Input
  }) => {
    const { binary, prefix } = binaryOf(input.driver)
    const args = [...prefix, ...input.status.args]
    return {
      byHand: ShellCommands.line({ environment: input.environment, command: [binary, ...args] }),
      read: input.runner.run({ binary, args, environment: input.environment, cwd: input.cwd, timeout: input.timeout }).pipe(Effect.map(input.status.parse)),
    }
  }

  const loginStatus = (kind: CliKind) => {
    const driver = drivers[kind]
    const cwd = deps.settings.defaultProfiles[kind]
    // The Copilot CLI has no status command but records who signed in: a folder naming nobody is no login to adopt.
    if (kind === 'copilot')
      return Effect.map(CopilotSignIn.read({ fs: deps.fs, path: deps.path, profileDir: cwd }), reading =>
        reading.state === 'authenticated' ? reading.state : ('unauthenticated' as const),
      )
    if (driver.status === null) return Effect.succeed(null)
    return statusCommand({
      driver,
      status: driver.status,
      runner: local,
      cwd,
      environment: Logins.defaultEnvironment(driver.environment(cwd)),
      timeout: Duration.min(Duration.fromInputUnsafe(deps.settings.probeTimeout), Duration.seconds(2)),
    }).read.pipe(
      Effect.map(reading => reading.state),
      Effect.orElseSucceed(() => 'unknown' as const),
    )
  }

  const detect = Effect.fn('accounts detect')(function* () {
    const accounts = yield* deps.store.list({ host: localHost })
    return yield* Logins.detect({
      fs: deps.fs,
      path: deps.path,
      defaults: deps.settings.defaultProfiles,
      loginStatus,
      accounts: accounts.map(stored => stored.account),
    })
  })

  /** One account per detected login nobody uses yet, on the CLI's own profile (never owned, so never deleted). */
  const adopt = Effect.fn('accounts adopt')(function* (input: { readonly kinds?: ReadonlyArray<CliKind> | undefined }) {
    const wanted = new Set(input.kinds ?? Logins.kinds)
    const found = yield* detect()
    const adopted: Array<Account> = []
    const skipped: Array<{ readonly profileDir: string; readonly reason: string }> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each add reads the ids the previous one took
    for (const login of found.logins) {
      if (!wanted.has(login.kind)) continue
      if (!login.adoptable || login.account !== null) {
        skipped.push({ profileDir: login.profileDir, reason: login.hint })
        continue
      }
      const preferred = `${login.kind}-default`
      const free = Option.isNone(yield* deps.store.get(preferred))
      adopted.push(
        yield* add({
          ...(free ? { id: preferred } : {}),
          kind: login.kind,
          displayName: `${kindLabels[login.kind]} (existing login)`,
          profileDir: login.profileDir,
          labels: ['adopted'],
        }),
      )
    }

    return { adopted, skipped }
  })

  /**
   * The accounts the active profile declares, under the ids it names: a declaration with an unused detected login adopts
   * it (the CLI's own profile, never owned, tokens never read); one without gets its own 0700 directory to sign in to.
   * A declaration ai-accounts cannot honour comes back with the exact command instead of failing the boot.
   */
  const declare = Effect.fn('accounts declare')(function* (input: { readonly declarations?: ReadonlyArray<DeclaredAccount> | undefined }) {
    const declared = input.declarations ?? deps.settings.declarations
    const created: Array<Account> = []
    const present: Array<string> = []
    const manual: Array<ManualAccount> = []
    const claimed = new Set<string>()
    const detected = declared.length === 0 ? null : yield* detect()
    // An account a person removed stays removed, its CLI home included: only `accounts.add` or `accounts.adopt` brings it back.
    const gone = yield* deps.store.removed()
    const removed: Array<string> = []
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each add reads the ids and profiles the previous one took
    for (const declaration of declared) {
      const id = declaration.name
      if (Option.isSome(yield* deps.store.get(id))) {
        present.push(id)
        continue
      }
      if (gone.some(each => each.id === id)) {
        removed.push(id)
        continue
      }
      const kind = Schema.is(AccountKind)(declaration.provider) ? declaration.provider : null
      if (kind === null) {
        manual.push({
          account: id,
          command: `notre accounts add --id ${id} --kind <kind>`,
          reason: `the profile declares provider "${declaration.provider}", which is not one of ${accountKinds.join(', ')}`,
        })
        continue
      }
      if (!Schema.is(AccountId)(id)) {
        manual.push({
          account: id,
          command: `notre accounts add --id <account-id> --kind ${kind}`,
          reason: 'an account id is lower-case letters, digits, "-" and "_", at most 63: rename it in the profile',
        })
        continue
      }
      if (kind === 'api') {
        manual.push({
          account: id,
          command: `notre accounts add --id ${id} --kind api --provider <models provider> --secret ${declaration.secret ?? 'secret:ALIAS'}`,
          reason: 'an API-key account needs the models provider its key pays for (anthropic, openai, deepseek…), which a profile does not carry',
        })
        continue
      }
      const login = detected?.logins.find(
        each =>
          each.kind === kind &&
          each.adoptable &&
          each.account === null &&
          !claimed.has(each.profileDir) &&
          !gone.some(removal => removal.profileDir === each.profileDir),
      )
      if (login !== undefined) claimed.add(login.profileDir)
      // The note says something about the account, which is not what a row is named by (owner round 37).
      const base = {
        id,
        kind,
        displayName: AccountNames.fromId({ kind, id, provider: null }),
        labels: login === undefined ? ['declared'] : ['adopted', 'declared'],
        ...(declaration.expectedIdentity === undefined ? {} : { expectedIdentity: declaration.expectedIdentity }),
      }
      const declared: AccountsAddInput = login === undefined ? base : { ...base, profileDir: login.profileDir }
      const added = yield* Effect.result(add(declared))
      if (added._tag === 'Failure') {
        manual.push({
          account: id,
          command: `notre accounts add --id ${id} --kind ${kind}`,
          reason: added.failure.message,
        })
        continue
      }
      created.push(added.success)
    }
    yield* Effect.annotateCurrentSpan({ 'accounts.declared': declared.length, 'accounts.created': created.length, 'accounts.manual': manual.length })

    const result: DeclareResult = { created, present, removed, manual }
    return result
  })

  /**
   * When each account's status was last read in this process: a read may keep the recorded reading with its own older
   * time (a turn's verdict, a Copilot record naming nobody), and the next read still waits a status TTL.
   */
  const statusReadAt = new Map<string, number>()
  /** When this process last asked for a sign-in's end date and heard nothing; a sign-out starts over. */
  const endTriedAt = new Map<string, number>()

  const status = (id: string) =>
    Effect.flatMap(Clock.currentTimeMillis, startedAt =>
      Effect.ensuring(
        readStatus(id),
        Effect.sync(() => statusReadAt.set(id, startedAt)),
      ),
    )

  const readStatus = Effect.fn('accounts status')(function* (id: string) {
    const stored = yield* require(id)
    const account = stored.account
    const checkedAt = yield* Clock.currentTimeMillis
    const recorded = (reading: Omit<AuthStatus, 'account' | 'checkedAt'>) =>
      Effect.gen(function* () {
        // A CLI that names no end date says so in the record: unknown, told apart from a check that never ran.
        const undated = reading.state === 'authenticated' && account.secret === null ? { signInEndsAt: null } : {}
        const asked = reading.state === 'authenticated' && driverOf(account)?.namesSignInEnd === true ? { signInEndAskedAt: checkedAt } : {}
        const status = { account: account.id, checkedAt, ...undated, ...asked, ...reading }
        if (status.state === 'unauthenticated') endTriedAt.delete(account.id)
        // Read before it is replaced: only a sign-in that is new wakes a waiting turn, not each check of one that holds.
        const before = (yield* deps.store.state(account.id)).auth?.state
        yield* deps.store.saveAuth(status)
        if (status.state === 'authenticated' && before !== 'authenticated') yield* signalSignedIn()

        return status
      })
    const driver = driverOf(account)
    if (driver === null) {
      if (account.secret === null)
        return yield* recorded({ state: 'unauthenticated', method: null, detail: 'the account has no secret reference; re-add it with secret: secret:ALIAS' })
      if (Option.isNone(deps.secrets))
        return yield* recorded({
          state: 'unknown',
          method: 'api-key',
          detail: 'no Secrets service is provided; provide envSecrets (or another Secrets layer) at the entry point',
        })
      const resolved = yield* Effect.result(deps.secrets.value.resolve(account.secret))
      if (resolved._tag === 'Failure') return yield* recorded({ state: 'unauthenticated', method: 'api-key', detail: resolved.failure.message })
      // A resolving secret proves only that a value is stored: the provider's own answer (a refusal, an accepted usage
      // read) outranks it until accounts.clearRefusal or a new answer replaces it.
      const previous = (yield* deps.store.state(account.id)).auth
      if (previous?.providerAnswer !== undefined)
        return yield* recorded({ state: previous.state, method: previous.method, detail: previous.detail, providerAnswer: previous.providerAnswer })
      return yield* recorded({ state: 'unverified', method: 'api-key', detail: `${account.secret} resolves; no provider answer has confirmed the key yet` })
    }
    if (account.kind === 'copilot' && account.secret !== null) {
      if (Option.isNone(deps.secrets))
        return yield* recorded({ state: 'unknown', method: 'github-token', detail: 'no Secrets service is provided to resolve the token reference' })
      const resolved = yield* Effect.result(deps.secrets.value.resolve(account.secret))
      return yield* recorded(
        resolved._tag === 'Success'
          ? { state: 'authenticated', method: 'github-token', detail: `${account.secret} resolves; the Copilot CLI starts with it as COPILOT_GITHUB_TOKEN` }
          : { state: 'unauthenticated', method: 'github-token', detail: resolved.failure.message },
      )
    }
    if (account.kind === 'vibe') {
      // No profile here: Vibe would fall back to ~/.vibe or the keyring, which says nothing about this account (R13-K).
      const profileDir = account.profileDir
      const present = profileDir !== null && (account.host !== localHost || (yield* deps.fs.exists(profileDir).pipe(Effect.orElseSucceed(() => false))))
      if (!present) return yield* recorded(noLocalProfileReading)
      const { timedOut, ...reading } = yield* readVibeAccountStatus({
        runner: runnerFor(account),
        binary: deps.settings.vibeAppServer?.binary ?? 'vibe-app-server',
        args: deps.settings.vibeAppServer?.args ?? [],
        profileDir,
        timeout: deps.settings.probeTimeout,
      })
      // Vibe takes seconds to start on a busy machine. A check that ran out of time says nothing about the sign-in, so
      // the last proven one stands with its own older time; the next check decides.
      const previous = timedOut === true ? (yield* deps.store.state(account.id)).auth : null
      if (previous?.state === 'authenticated') return previous
      return yield* recorded(reading)
    }
    // The server is the host: the Copilot CLI's own sign-in record in the profile answers without a status command. A
    // record naming nobody leaves a turn's verdict (a refusal, reported windows) standing, as a remote profile does.
    if (account.kind === 'copilot' && account.host === localHost && account.profileDir !== null) {
      const reading = yield* CopilotSignIn.read({ fs: deps.fs, path: deps.path, profileDir: account.profileDir })
      if (reading.state === 'authenticated') return yield* recorded(reading)
      const auth = (yield* deps.store.state(account.id)).auth
      if (auth !== null && !CopilotSignIn.fromRecord(auth.detail)) return auth
      return yield* recorded(reading)
    }
    if (driver.status === null) {
      // No status command: a kind that tracks its turns reports the last recorded outcome (the CLI login, or a
      // refusal) with the time it was seen, instead of erasing it with an `unknown` on every check.
      if (driver.statusFromRecorded === true) {
        const state = yield* deps.store.state(account.id)
        if (state.auth !== null) return state.auth
      }
      return yield* recorded({ state: 'unknown', method: null, detail: driver.statusUnknown })
    }
    const command = statusCommand({
      driver,
      status: driver.status,
      runner: runnerFor(account),
      cwd: cwdOf(account),
      environment: environmentOf(account),
      timeout: deps.settings.probeTimeout,
    })
    const probe = yield* boundedReading(
      command.read.pipe(Effect.mapError(error => cliFailure(account, error.message, error.hint, error.timedOut === true))),
      command.byHand,
      detail => ({ state: 'unknown' as const, method: null, detail }),
    )
    return yield* recorded(probe)
  })

  const cwdOf = (account: Account) => (account.host === localHost && account.profileDir !== null ? account.profileDir : undefined)

  const quotaFrom = (
    account: Account,
    reading: {
      readonly windows: ReadonlyArray<QuotaWindow>
      readonly extraUsage: Quota['extraUsage']
      readonly plan?: string | undefined
      readonly billedUntil?: number | undefined
      readonly lowerSaidAt?: number | undefined
    },
    now: number,
    cooldown: number,
    fullReadAt: number = now,
  ): Quota => {
    const plan = currentWindows(planWindows(reading), now)
    const billable = account.allowExtraUsage && reading.extraUsage?.enabled === true
    // Every lane the reading names is spent: a provider that bills two buckets on one account stays usable while one of
    // them has headroom, and `limitedRoutes` says which one is really spent.
    const billed = reading.billedUntil === undefined ? {} : { billedUntil: reading.billedUntil }
    const guard = PlanGuard.verdict({
      account: { allowExtraUsage: account.allowExtraUsage },
      quota: { windows: reading.windows, extraUsage: reading.extraUsage, checkedAt: now, ...billed },
      now,
      stopBefore: deps.settings.stopBeforeFullPercent,
    })
    const stopped = guard._tag === 'full' || guard._tag === 'billed' ? guard : null
    const exhausted = !billable && (stopped !== null || QuotaLanes.spentEverywhere(reading, now))
    const resets = stopped === null ? QuotaLanes.resetsOf(reading, now) : stopped.until === null ? [] : [stopped.until]
    const why =
      stopped === null
        ? QuotaLanes.holdingOf(reading, now)
            .map(window => window.label)
            .join(', ')
        : PlanGuard.reason(stopped, now)
    return {
      account: account.id,
      state: 'known',
      windows: reading.windows.toSorted(shortestFirst),
      extraUsage: reading.extraUsage,
      plan: reading.plan,
      exhausted,
      exhaustedUntil: exhausted ? (resets.length === 0 ? now + cooldown : Math.max(...resets)) : null,
      limitedRoutes: billable ? [] : QuotaLanes.blockedRoutes(reading, now),
      remainingPercent: remainingOf(plan),
      reason: exhausted ? `${planSpent}${why}` : null,
      checkedAt: now,
      ...(fullReadAt < now ? { fullReadAt } : {}),
      ...(reading.lowerSaidAt === undefined ? {} : { lowerSaidAt: reading.lowerSaidAt }),
      ...billed,
    }
  }

  const unknownQuota = (account: Account, reason: string, now: number): Quota => ({
    account: account.id,
    state: 'unknown',
    windows: [],
    extraUsage: null,
    exhausted: false,
    exhaustedUntil: null,
    remainingPercent: null,
    reason,
    checkedAt: now,
  })

  const mistralQuota = Effect.fn('accounts quota read')(function* (account: Account, now: number) {
    if (account.host !== localHost) return unknownQuota(account, unreadMistral('billing reads use local API-key accounts only'), now)
    if (account.secret === null || Option.isNone(deps.secrets)) return unknownQuota(account, unreadMistral('no API key is configured for this account'), now)
    if (Option.isNone(deps.http)) return unknownQuota(account, unreadMistral('no HTTP client is available'), now)
    const key = yield* Effect.result(deps.secrets.value.resolve(account.secret))
    if (key._tag === 'Failure') return unknownQuota(account, unreadMistral('the configured secret could not be resolved; check `notre secrets list`'), now)
    const reading = yield* readMistralBilling({ client: deps.http.value, key: key.success, timeout: deps.settings.probeTimeout })

    if (reading.windows.length === 0) return unknownQuota(account, reading.reason ?? unreadMistral('billing returned no windows'), now)
    const value = quotaFrom(account, reading, now, deps.settings.exhaustedCooldownMs)
    return { ...value, reason: [value.reason, reading.reason].filter(reason => reason !== null).join('. ') || null }
  })

  const opencodeGoQuota = Effect.fn('accounts quota read')(function* (account: Account, now: number) {
    if (account.host !== localHost) return unknownQuota(account, unreadOpencodeGo('usage reads use local API-key accounts only'), now)
    if (account.secret === null || Option.isNone(deps.secrets)) return unknownQuota(account, unreadOpencodeGo('no API key is configured for this account'), now)
    if (Option.isNone(deps.http)) return unknownQuota(account, unreadOpencodeGo('no HTTP client is available'), now)
    const key = yield* Effect.result(deps.secrets.value.resolve(account.secret))
    if (key._tag === 'Failure') return unknownQuota(account, unreadOpencodeGo('the configured secret could not be resolved; check `notre secrets list`'), now)
    const reading = yield* readOpencodeGoUsage({ client: deps.http.value, key: key.success, timeout: deps.settings.probeTimeout })

    if (reading.windows.length === 0) return unknownQuota(account, reading.reason ?? unreadOpencodeGo('usage returned no windows'), now)
    const value = quotaFrom(account, reading, now, deps.settings.exhaustedCooldownMs)
    return { ...value, reason: [value.reason, reading.reason].filter(reason => reason !== null).join('. ') || null }
  })

  /**
   * Records the hold a fresh reading proves, and lifts the one it disproves. A plan can be reset or topped up before the
   * date its spent window named, so a reading with headroom ends a hold that came from a spent plan: one a reading
   * recorded, or a refusal that followed a spent reading. A refusal no spent window explains stands until its reset or
   * `accounts.clearRefusal`, because the windows never showed what the provider refused. A reading that names lanes and
   * finds one with headroom lifts any hold recorded for the whole account: the lanes it spends are the windows' own
   * business.
   */
  const recordHold = (account: Account, value: Quota) =>
    Effect.gen(function* () {
      if (value.exhausted) return yield* deps.store.markExhausted(account.id, value.exhaustedUntil, value.reason)
      if (value.state !== 'known') return
      const before = yield* deps.store.state(account.id)
      const fromSpentPlan = before.quota?.exhausted === true || before.exhaustedReason?.startsWith(planSpent) === true
      if (fromSpentPlan || QuotaLanes.namesLanes(value)) yield* deps.store.markExhausted(account.id, null, null)
    })

  /** The other entries signed in as the same login: they fill the same windows, so what one learns holds for all of them. */
  const sameLogin = (account: Account, identity: AuthStatus['identity']) =>
    Effect.gen(function* () {
      const key = AccountIdentity.loginKey(identity)
      if (key === null) return []
      const others = (yield* deps.store.list({ kind: account.kind })).filter(stored => stored.account.id !== account.id)
      const states = yield* deps.store.states(others.map(stored => stored.account.id))

      return others.filter(stored => AccountIdentity.loginKey(states.get(stored.account.id)?.auth?.identity) === key).map(stored => stored.account)
    })

  /** Saves a known reading, and the same one for each entry of that login under its own extra-usage switch. */
  const saveReading = (account: Account, value: Quota) =>
    Effect.gen(function* () {
      yield* deps.store.saveQuota(value)
      if (value.state !== 'known' || value.windows.length === 0) return
      const { auth } = yield* deps.store.state(account.id)
      yield* Effect.forEach(
        yield* sameLogin(account, auth?.identity),
        other =>
          Effect.gen(function* () {
            const theirs = quotaFrom(other, value, value.checkedAt, deps.settings.exhaustedCooldownMs, value.fullReadAt)
            yield* recordHold(other, theirs)
            yield* deps.store.saveQuota(theirs)
          }),
        { discard: true },
      )
    })

  const quota = Effect.fn('accounts quota')(function* (id: string) {
    const stored = yield* require(id)
    const account = stored.account
    const now = yield* Clock.currentTimeMillis
    const driver = driverOf(account)
    const save = (value: Quota) =>
      Effect.gen(function* () {
        if (account.maximums !== undefined && value.state !== 'known') {
          const previous = effectiveQuota(yield* deps.store.state(account.id), now)
          if (previous?.state === 'known') return previous
        }
        yield* saveReading(account, value)

        return effectiveQuota({ ...(yield* deps.store.state(account.id)), quota: value }, now) ?? value
      })
    if (MistralCredit.bills(account)) {
      const value = yield* mistralQuota(account, now)
      yield* recordHold(account, value)
      return yield* save(value)
    }
    if (isOpencodeGoApi(account)) {
      const value = yield* opencodeGoQuota(account, now)
      yield* recordHold(account, value)
      return yield* save(value)
    }
    if (driver === null) return yield* save(unknownQuota(account, 'API keys have no plan windows; spend shows in usage.report.', now))
    if (account.kind === 'vibe') {
      const auth = yield* status(id)
      if (auth.state !== 'authenticated') return yield* save(unknownQuota(account, auth.detail, now))
      const state = yield* deps.store.state(id)
      const reported = effectiveQuota(state, now)
      if (reported?.state === 'known' && (reported.exhausted || !quotaStale(reported, now))) return reported
      return yield* save({ ...unknownQuota(account, driver.quotaUnknown, now), state: 'unreported' })
    }
    if (driver.quota === null) return yield* save(unknownQuota(account, driver.quotaUnknown, now))
    const { binary, prefix } = binaryOf(driver)
    const environment = environmentOf(account)
    // A Copilot account signed in with a token reference: the CLI gets the token as a turn does, resolved at the spawn.
    const token =
      account.kind === 'copilot' && account.secret !== null && Option.isSome(deps.secrets)
        ? yield* Effect.option(deps.secrets.value.resolve(account.secret))
        : Option.none()
    if (account.kind === 'copilot' && account.secret !== null && Option.isNone(token))
      return yield* save(unknownQuota(account, `${account.secret} could not be resolved; check \`notre secrets list\``, now))
    // The same runner status uses: here, or the worker holding the profile, where the exchange streams through fleet.exec.
    const probe = yield* Effect.result(
      runnerFor(account)
        .run({
          binary,
          // The server mode reads a token only from the variable named to it, as the CLI's own SDK starts it.
          args: [...prefix, ...driver.quota.args, ...(Option.isSome(token) ? ['--auth-token-env', 'COPILOT_GITHUB_TOKEN'] : [])],
          environment: Option.isSome(token) ? { ...environment, COPILOT_GITHUB_TOKEN: Redacted.value(token.value) } : environment,
          cwd: cwdOf(account),
          framed: driver.quota.framed,
          // A framed server stops at the end of its input: a worker keeps it open until the answer came.
          keepStdinOpen: driver.quota.framed,
          stdin: driver.quota.stdin,
          done: driver.quota.done,
          timeout: deps.settings.quotaReadTimeout,
        })
        .pipe(Effect.mapError(error => cliFailure(account, error.message, error.hint, error.timedOut === true))),
    )
    // A read that missed is not a spent plan or a plan without windows (owner 2026-12-11: a quota check that missed its
    // 5 s twice refused every strict turn until the reading expired): the last known reading, the probe's or the windows
    // the last turn reported, stays the answer with its own time, so a stale one is read again next refresh and strict
    // routing still weighs its age. With none, the window is unknown, with why, and saved as already stale so the next
    // lease reads it again instead of trusting a remembered miss.
    const missed = (reason: string) =>
      Effect.gen(function* () {
        const reported = effectiveQuota(yield* deps.store.state(account.id), now)
        if (reported?.state === 'known') return reported
        return yield* save({ ...unknownQuota(account, reason, now), checkedAt: now - deps.settings.quotaTtlMs })
      })
    if (probe._tag === 'Failure') {
      if (probe.failure.timedOut !== true) return yield* probe.failure
      const byHand = ShellCommands.line({ environment, command: [binary, ...prefix, ...driver.quota.args] })
      return yield* missed(`${probe.failure.message}; run it by hand: ${byHand}`)
    }
    const output = probe.success
    const reading = driver.quota.parse(output.stdout)
    if (Option.isNone(reading)) {
      const failure = quotaProbeFailure({ binary, profileDir: account.profileDir, output })
      return yield* cliFailure(account, failure.message, failure.hint, false)
    }
    if (reading.value.missed === true) return yield* missed(reading.value.unavailable ?? 'the CLI answered no usage this time')
    if (reading.value.unavailable !== null) {
      // Forgetting that the provider bills past the plan would let the next turn be billed: keep the last reading, and its age.
      const last = (yield* deps.store.state(account.id)).quota
      if (last !== null && (account.maximums !== undefined || PlanGuard.applies(account, last))) return yield* missed(reading.value.unavailable)
      return yield* save(unknownQuota(account, reading.value.unavailable, now))
    }
    const billedUntil = PlanGuard.billedUntil({
      account,
      before: (yield* deps.store.state(account.id)).quota,
      reading: reading.value,
      now,
      cooldown: deps.settings.exhaustedCooldownMs,
    })
    const value = quotaFrom(account, { ...reading.value, billedUntil }, now, deps.settings.exhaustedCooldownMs)
    yield* recordHold(account, value)
    return yield* save(value)
  })

  const setEnabled = (enabled: boolean) =>
    Effect.fn(enabled ? 'accounts enable' : 'accounts disable')(function* (id: string) {
      const stored = yield* require(id)
      yield* deps.store.setEnabled(stored.account.id, enabled)

      return { ...stored.account, enabled }
    })

  /** `accounts.enable`: with `verify`, only an account its official CLI (or its secret) reports signed in. */
  const enable = Effect.fn('accounts enable verified')(function* (input: { readonly account: string; readonly verify?: boolean }) {
    if (input.verify === true) {
      const reading = yield* status(input.account)
      if (reading.state !== 'authenticated' && reading.state !== 'unverified')
        return yield* new InvalidAccount({
          message:
            reading.state === 'unknown'
              ? `could not confirm the sign-in of ${input.account}: ${reading.detail}`
              : `${input.account} is not signed in: ${reading.detail}`,
          hint: `Sign in with \`notre accounts login --account ${input.account}\`, then verify again.`,
        })
    }
    return yield* setEnabled(true)(input.account)
  })

  const update = Effect.fn('accounts update')(function* (input: {
    readonly account: string
    readonly displayName?: string
    readonly useFullyBeforeAnnouncedReset?: boolean
    readonly maximumWindow?: 'session' | 'weekly' | 'monthly'
    readonly maximumPercent?: number
    readonly clearMaximum?: boolean
    readonly allowExtraUsage?: boolean
    readonly spendCredit?: boolean
    readonly runVibe?: boolean
    readonly cards?: AccountCards
    readonly models?: ReadonlyArray<string> | null
    readonly labels?: ReadonlyArray<string>
  }) {
    const stored = yield* require(input.account)
    if (input.spendCredit !== undefined && !MistralCredit.bills(stored.account))
      return yield* new InvalidAccount({
        message: `account ${stored.account.id} spends no Mistral API credit; only a Mistral API-key account has that switch`,
        hint: `Use accounts.disable to stop routing to ${stored.account.id}.`,
      })
    if ((input.runVibe !== undefined || input.cards !== undefined) && !MistralCredit.bills(stored.account))
      return yield* new InvalidAccount({
        message: `account ${stored.account.id} has one quota; only a Mistral API-key account has a Vibe lane and an API credit lane`,
        hint: `Use accounts.disable to stop routing to ${stored.account.id}.`,
      })
    let models = stored.account.models ?? null
    if (input.models !== undefined) {
      if (stored.account.kind !== 'api')
        return yield* new InvalidAccount({
          message: `account ${stored.account.id} is a ${stored.account.kind} account; only API-key accounts take a model list`,
          hint: 'Subscription accounts route through their CLI; curate their models with accounts.modelSettings instead.',
        })
      if (input.models === null) models = null
      else if (input.models.length === 0)
        return yield* new InvalidAccount({
          message: `the model list for ${stored.account.id} is empty`,
          hint: `Use accounts.disable to stop routing to it, or list at least one ${stored.account.provider}/<model> id.`,
        })
      else {
        const prefix = `${stored.account.provider}/`
        const wrong = input.models.filter(model => !model.startsWith(prefix))
        if (wrong.length > 0)
          return yield* new InvalidAccount({
            message: `account ${stored.account.id} does not pay for ${wrong.join(', ')}; its models start with ${prefix}`,
            hint: `List ids under ${prefix} as models.list prints them, or clear the list with models: null.`,
          })
        models = [...new Set(input.models)]
      }
    }
    const spendCredit = input.spendCredit ?? !MistralCredit.isOff(stored.account)
    if (input.useFullyBeforeAnnouncedReset !== undefined && stored.account.kind !== 'codex')
      return yield* new InvalidAccount({ message: 'Only Codex accounts have announced resets.', hint: 'Choose a Codex account.' })
    const maximums = { ...stored.account.maximums }
    if (input.maximumWindow !== undefined || input.maximumPercent !== undefined || input.clearMaximum !== undefined) {
      if (input.maximumWindow === undefined || (input.maximumPercent === undefined) === (input.clearMaximum !== true))
        return yield* new InvalidAccount({
          message: 'Choose a window and either a maximum or Clear.',
          hint: 'Use --maximum-window weekly --maximum-percent 40 or --maximum-window weekly --clear-maximum.',
        })
      if (input.maximumPercent === undefined) delete maximums[input.maximumWindow]
      else maximums[input.maximumWindow] = input.maximumPercent
    }
    const runVibe = input.runVibe ?? !MistralCredit.vibeIsOff(stored.account)
    const cards = input.cards ?? stored.account.cards ?? 'one'
    const { maximums: _maximums, models: _models, spendCredit: _spendCredit, runVibe: _runVibe, cards: _cards, ...rest } = stored.account
    const next: Account = {
      ...rest,
      ...(input.useFullyBeforeAnnouncedReset === undefined ? {} : { useFullyBeforeAnnouncedReset: input.useFullyBeforeAnnouncedReset }),
      ...(Object.keys(maximums).length === 0 ? {} : { maximums }),
      displayName: input.displayName?.trim() || stored.account.displayName,
      allowExtraUsage: input.allowExtraUsage ?? stored.account.allowExtraUsage,
      labels: input.labels === undefined ? stored.account.labels : [...new Set(input.labels)],
      ...(models === null ? {} : { models }),
      ...(MistralCredit.bills(stored.account) ? { spendCredit, runVibe, cards } : {}),
    }
    yield* deps.store.update(next.id, {
      useFullyBeforeAnnouncedReset: input.useFullyBeforeAnnouncedReset,
      maximumWindow: input.maximumWindow,
      maximumPercent: input.maximumPercent,
      displayName: next.displayName,
      allowExtraUsage: next.allowExtraUsage,
      spendCredit,
      runVibe,
      cards,
      models,
      labels: next.labels,
    })
    // The switch decides what the last reading means, so routing and every surface follow it at once, not at the next read.
    const last = next.allowExtraUsage === stored.account.allowExtraUsage ? null : (yield* deps.store.state(next.id)).quota
    if (last !== null && last.state === 'known') {
      const now = yield* Clock.currentTimeMillis
      const { fullReadAt: _renewed, ...value } = quotaFrom(next, last, now, deps.settings.exhaustedCooldownMs)
      yield* recordHold(next, value)
      yield* deps.store.saveQuota({ ...value, checkedAt: last.checkedAt, ...(last.fullReadAt === undefined ? {} : { fullReadAt: last.fullReadAt }) })
    }

    return next
  })

  /** One place earlier or later, or in front of `before` (null: the end), among the accounts of its kind; the kind's priorities are rewritten 0, 1, 2… */
  const move = Effect.fn('accounts move')(function* (input: {
    readonly account: string
    readonly direction?: 'earlier' | 'later'
    readonly before?: string | null
  }) {
    const stored = yield* require(input.account)
    const peers = (yield* deps.store.list({ kind: stored.account.kind })).map(entry => entry.account)
    const index = peers.findIndex(peer => peer.id === stored.account.id)
    const rest = peers.filter(peer => peer.id !== stored.account.id)
    const target = yield* placeOf({ input, index, rest, kind: stored.account.kind })
    const ordered = target === null ? peers : rest.toSpliced(target, 0, stored.account)
    yield* deps.store.reorder(ordered.map(account => account.id))

    return ordered.map((account, priority) => ({ ...account, priority }))
  })

  /** Where the moved account lands in `rest` (its kind without it); null leaves the order as it is. */
  const placeOf = Effect.fn('accounts move place')(function* (options: {
    readonly input: { readonly account: string; readonly direction?: 'earlier' | 'later'; readonly before?: string | null }
    readonly index: number
    readonly rest: ReadonlyArray<Account>
    readonly kind: AccountKind
  }) {
    const input = options.input
    if ((input.direction === undefined) === (input.before === undefined))
      return yield* new InvalidAccount({
        message: 'accounts.move takes `direction` or `before`, not both and not neither',
        hint: 'Pass direction earlier or later, or before another account of the kind (null for the end).',
      })
    if (input.direction !== undefined) {
      const target = input.direction === 'earlier' ? options.index - 1 : options.index + 1
      return target >= 0 && target <= options.rest.length ? target : null
    }
    if (input.before === null || input.before === undefined) return options.rest.length
    if (input.before === input.account) return null
    const before = yield* require(input.before)
    const at = options.rest.findIndex(peer => peer.id === before.account.id)
    if (at === -1)
      return yield* new InvalidAccount({
        message: `${input.before} is a ${before.account.kind} account, not a ${options.kind} one`,
        hint: 'Accounts move only among the accounts of their kind: name one of those as `before`, or null for the end.',
      })

    return at
  })

  /** The enabled accounts routing skips now, each with what frees it. */
  const recovery = Effect.fn('accounts recovery')(function* (input: { readonly account?: string }) {
    const views = (yield* list({ enabled: true })).filter(view => input.account === undefined || view.account.id === input.account)

    return views.flatMap((view): ReadonlyArray<RecoveryEntry> => {
      const account = view.account
      if (view.auth?.state === 'unauthenticated')
        return [
          {
            account: account.id,
            displayName: account.displayName,
            kind: account.kind,
            state: 'signed-out',
            until: null,
            reason: view.auth.detail,
            hint:
              view.auth.providerAnswer === 'refused' && account.kind === 'api'
                ? `Store a new key under ${account.secret ?? 'the account secret'}, then lift the refusal with accounts.clearRefusal.`
                : `Sign it in with \`notre accounts login --account ${account.id}\`, then check it with accounts.status.`,
          },
        ]
      if (view.quota?.exhausted === true)
        return [
          {
            account: account.id,
            displayName: account.displayName,
            kind: account.kind,
            state: 'exhausted',
            until: view.quota.exhaustedUntil,
            reason: view.quota.reason ?? 'quota spent',
            hint: 'It recovers at the reset. Topped up already? Lift the hold with accounts.clearRefusal, or add another account.',
          },
        ]
      return []
    })
  })

  const clearRefusal = Effect.fn('accounts clear refusal')(function* (input: { readonly account: string }) {
    const stored = yield* require(input.account)
    const auth = (yield* deps.store.state(stored.account.id)).auth
    const lifted = [stored.account, ...(yield* sameLogin(stored.account, auth?.identity))]
    yield* Effect.forEach(lifted, account => deps.store.markExhausted(account.id, null, null), { discard: true })
    if (auth?.providerAnswer === 'refused') {
      yield* deps.store.saveAuth({
        account: stored.account.id,
        state: 'unknown',
        method: auth.method,
        detail: 'the provider refusal was lifted; the next status check reads the credential again',
        ...identityOf(auth),
        checkedAt: auth.checkedAt,
      })
      yield* Effect.ignore(status(stored.account.id))
    }

    return view(stored, yield* deps.store.state(stored.account.id), yield* Clock.currentTimeMillis)
  })

  const remove = Effect.fn('accounts remove')(function* (input: { readonly account: string; readonly deleteProfile?: boolean }) {
    const stored = yield* require(input.account)
    if (stored.account.maximums !== undefined)
      return yield* new InvalidAccount({ message: 'This account has a usage maximum.', hint: 'Clear its maximums in AI accounts before removing it.' })
    yield* deps.store.remove(stored.account.id, yield* Clock.currentTimeMillis)
    const directory = stored.account.profileDir
    const deletable = input.deleteProfile === true && stored.profileOwned && stored.account.host === localHost && directory !== null
    if (!deletable) return { account: stored.account.id, profileDeleted: false }
    yield* deps.fs
      .remove(directory, { recursive: true })
      .pipe(
        Effect.mapError(
          () =>
            new InvalidAccount({ message: `the account is removed but its profile ${directory} could not be deleted`, hint: 'Delete the directory by hand.' }),
        ),
      )

    return { account: stored.account.id, profileDeleted: true }
  })

  /**
   * A provider refused the account. Quota: skipped until the fullest plan window resets (else the cool-down). Auth:
   * recorded as signed out, so routing skips it until accounts.status sees it signed in again.
   */
  const markRefused = Effect.fn('accounts mark refused')(function* (input: {
    readonly account: string
    readonly refusal: 'quota' | 'auth'
    readonly message: string
    readonly until?: number
  }) {
    const stored = yield* require(input.account)
    const now = yield* Clock.currentTimeMillis
    if (input.refusal === 'auth') {
      const keyed = driverOf(stored.account) === null
      yield* deps.store.saveAuth({
        account: stored.account.id,
        state: 'unauthenticated',
        method: keyed ? 'api-key' : null,
        detail: keyed
          ? `refused by the provider: ${input.message}; store a new key under ${stored.account.secret ?? 'the account secret'}, then run accounts.clearRefusal`
          : `refused by the provider: ${input.message}; run accounts.login`,
        providerAnswer: 'refused',
        checkedAt: now,
      })
    } else if (driverOf(stored.account)?.quotaPerModel !== true) {
      const state = yield* deps.store.state(stored.account.id)
      const nextReset = [...(state.quota?.windows ?? [])]
        .filter(window => planKinds.has(window.kind) && window.resetsAt !== null && window.resetsAt > now)
        .sort((left, right) => right.usedPercent - left.usedPercent)[0]?.resetsAt
      const until = input.until ?? nextReset ?? now + deps.settings.exhaustedCooldownMs
      const refused = [stored.account, ...(yield* sameLogin(stored.account, state.auth?.identity))]
      yield* Effect.forEach(refused, account => deps.store.markExhausted(account.id, until, input.message), { discard: true })
      if (state.quota === null) yield* deps.store.saveQuota(unknownQuota(stored.account, input.message, now))
    }

    return view(stored, yield* deps.store.state(stored.account.id), now)
  })

  /** An account that declares an expected identity refuses a sign-in that names another one. */
  const assertIdentity = (account: Account, reading: AuthStatus) =>
    Effect.gen(function* () {
      const expected = account.expectedIdentity
      if (expected === undefined || reading.state !== 'authenticated') return
      if (AccountIdentity.matches(expected, reading.identity)) return
      const actual = AccountIdentity.describe(reading.identity)
      yield* deps.store.saveAuth({
        ...reading,
        state: 'unauthenticated',
        detail: `signed in as ${actual}, which does not match the expected identity ${expected}`,
      })
      return yield* new IdentityMismatch({
        account: account.id,
        expected,
        actual,
        message: `${account.id} signed in as ${actual}, which does not match its expected identity ${expected}`,
        hint: `Sign in as ${expected}, or change the account's expectedIdentity to the identity the CLI reported: accounts.remove ${account.id}, then accounts.add with expectedIdentity, then run accounts.login again.`,
      })
    })

  /**
   * A sign-in line handed out runs elsewhere (a terminal, another machine's shell), so nothing tells this server when it
   * finished: the CLI's status is read again (`signInRecheck`) until it says signed in, for as long as a login may take.
   * The reading it records is what the account's card and routing see.
   */
  const awaitSignIn = (account: Account, driver: Driver) =>
    driver.status === null || awaitingSignIn.has(account.id)
      ? Effect.void
      : Effect.sync(() => awaitingSignIn.add(account.id)).pipe(
          Effect.andThen(
            status(account.id).pipe(
              Effect.orElseSucceed(() => null),
              Effect.repeat({ until: reading => reading?.state === 'authenticated', schedule: signInRecheck }),
              Effect.delay('5 seconds'),
              Effect.timeout(deps.settings.loginTimeout),
              Effect.ignore,
              Effect.ensuring(Effect.sync(() => awaitingSignIn.delete(account.id))),
              Effect.withSpan('accounts await sign-in', { attributes: { 'account.id': account.id } }),
              Effect.forkIn(deps.scope),
            ),
          ),
          Effect.asVoid,
        )

  /**
   * Device sign-ins asked for through `accounts.login` (D164): a finished one is recorded the way an interactive login is,
   * so the card, routing and parked turns see it without a manual status read, and held to the account's expected
   * identity the same way: whoever approves the code signs in with the provider account their browser holds.
   */
  const deviceSignIns = makeDeviceSignIns({
    spawner: deps.spawner,
    scope: deps.scope,
    completed: (account, result) =>
      Effect.gen(function* () {
        const driver = driverOf(account)
        if (driver !== null && driver.status === null && driver.statusFromRecorded === true) {
          yield* deps.store.saveAuth({
            account: account.id,
            state: 'authenticated',
            method: result.method,
            detail: `signed in through the ${result.provider} device flow`,
            checkedAt: yield* Clock.currentTimeMillis,
          })
          yield* signalSignedIn()
        }
        const checked = yield* status(account.id)
        yield* assertIdentity(account, checked)

        return checked.state === 'authenticated'
      }).pipe(Effect.orElseSucceed(() => false)),
  })

  const login = Effect.fn('accounts login')(function* (input: { readonly account: string; readonly mode?: 'instructions' | 'interactive' | 'device' }) {
    const stored = yield* require(input.account)
    const account = stored.account
    const driver = driverOf(account)
    if (driver === null || account.secret !== null) {
      const alias = (account.secret ?? 'secret:API_KEY').slice('secret:'.length)
      const result: LoginInstructions = {
        account: account.id,
        host: account.host,
        command: [],
        environment: {},
        shell: `export ${alias}=…`,
        instructions: `Set ${alias} in the environment of the NOTREcode server (never in a config file), restart it, then check with accounts.status.`,
        status: null,
      }
      return result
    }
    if (input.mode === 'interactive') {
      const grant = yield* CallerGrant
      if (grant !== undefined)
        return yield* new InvalidAccount({
          message: 'interactive login runs only in the terminal of the process that serves the account',
          hint: "This call came over the transport: use mode: 'instructions' and run its shell line where the CLI lives.",
        })
    }
    if (input.mode === 'device' && account.kind !== 'codex' && account.kind !== 'copilot')
      return yield* new InvalidAccount({
        message: `${account.kind} has no device-code sign-in in its official CLI, so mode: 'device' cannot run it`,
        hint: "Use mode: 'instructions' and run its shell line where a browser opens: the device flow exists for codex and copilot only.",
      })
    yield* ensureProfileDirectory(stored)
    const { binary, prefix } = binaryOf(driver)
    // A driver's sign-in environment rides along here, never in `environmentOf`: a turn selects the profile only, and
    // `agent-runtimes.auth` decides whether that turn forces the subscription.
    const environment: ProfileEnvironment = { ...environmentOf(account), ...driver.loginEnvironment }
    const command = [binary, ...prefix, ...driver.login]
    const shown = Record.getSomes(Record.map(environment, value => Option.fromNullishOr(value)))
    const where = account.host === localHost ? 'on this machine' : `on worker ${account.host}`
    const base: LoginInstructions = {
      account: account.id,
      host: account.host,
      command,
      environment: shown,
      shell: ShellCommands.line({ environment, command }),
      instructions: `Run this ${where}, finish the sign-in, then check with accounts.status. ${driver.loginNote}`,
      status: null,
    }
    if (input.mode === 'device') {
      if (account.host !== localHost || account.profileDir === null || (account.kind !== 'codex' && account.kind !== 'copilot'))
        return yield* new InvalidAccount({
          message: 'a device sign-in runs only on this machine, in the account’s own profile',
          hint: `Use mode: 'instructions' and run the command on worker ${account.host}.`,
        })
      if (deps.oneShot === true)
        return yield* new InvalidAccount({
          message: 'this notre process ends when it answers, and the device sign-in would stop with it before anyone enters the code',
          hint: `Ask the running server instead: notre accounts login ${account.id} --mode device --remote (start one with notre serve).`,
        })
      if (pendingLogins.has(account.id))
        return yield* new InvalidAccount({
          message: `an interactive sign-in is already in progress for ${account.id}`,
          hint: 'Finish or cancel that sign-in, then run accounts.login again.',
        })
      const caller = (yield* CurrentInvocation).participant
      const device = yield* deviceSignIns.start({ account, provider: account.kind, binary, prefix, profileDir: account.profileDir, caller })
      const reading =
        device.userCode === undefined || device.verificationUri === undefined
          ? `The device sign-in is ${device.state}: run accounts.login with mode: 'device' again to read its code.`
          : `Open ${device.verificationUri} on any device and enter the one-time code ${device.userCode}${device.expiresInMinutes === undefined ? '' : ` within ${device.expiresInMinutes} minutes`}; the sign-in finishes here on its own. Receipt ${device.receipt}.`
      return { ...base, instructions: reading, device }
    }
    if (input.mode !== 'interactive') {
      yield* awaitSignIn(account, driver)
      return base
    }
    if (account.host !== localHost)
      return yield* new InvalidAccount({
        message: 'interactive login runs only on this machine',
        hint: `Use mode: 'instructions' and run the command on worker ${account.host}.`,
      })
    if (pendingLogins.has(account.id) || deviceSignIns.waiting(account.id))
      return yield* new InvalidAccount({
        message: `a sign-in is already in progress for ${account.id}`,
        hint: 'Finish or cancel that sign-in, then run accounts.login again.',
      })
    pendingLogins.add(account.id)
    const exitCode = yield* CliRunners.interactive(deps.spawner, {
      binary,
      args: [...prefix, ...driver.login],
      environment,
      cwd: cwdOf(account),
      timeout: deps.settings.loginTimeout,
    }).pipe(
      Effect.mapError(error => cliFailure(account, error.message, error.hint, error.timedOut === true)),
      Effect.ensuring(Effect.sync(() => pendingLogins.delete(account.id))),
    )
    if (Option.isNone(exitCode)) {
      const checked = yield* status(account.id)
      yield* assertIdentity(account, checked)
      return { ...base, status: checked, instructions: `The sign-in did not finish in time. ${base.instructions}` }
    }
    // A sign-in whose CLI exited nonzero did not sign anybody in: a declined browser flow or an expired device code
    // exits 1. The CLI's prompts are interactive, so its exit is the only outcome a caller sees, and it must not be read
    // as a completed sign-in. Recording nothing leaves a previous verdict with the time it was seen, and a fresh
    // profile unknown: a retry that fails is not a revocation either.
    if (exitCode.value !== 0) {
      const checked = yield* status(account.id)
      yield* assertIdentity(account, checked)
      return {
        ...base,
        status: checked,
        instructions: `The sign-in failed: ${binary} ${driver.login.join(' ')} exited ${exitCode.value}. Run accounts.login again in a terminal to retry. ${base.instructions}`,
      }
    }
    // A kind with no status command can still be known signed in after a login that completed: record it, with its time.
    if (driver.status === null && driver.statusFromRecorded === true) {
      const checkedAt = yield* Clock.currentTimeMillis
      yield* deps.store.saveAuth({
        account: account.id,
        state: 'authenticated',
        method: null,
        detail: `signed in through ${binary} ${driver.login.join(' ')}`,
        checkedAt,
      })
      yield* signalSignedIn()
    }
    const checked = yield* status(account.id)
    yield* assertIdentity(account, checked)

    return { ...base, status: checked }
  })

  /**
   * Records what a turn's CLI said about its windows: merged into the last reading by window id, so windows the event did
   * not name keep their last value. The event names the window that binds now, so the merged reading counts as fresh, but
   * `fullReadAt` keeps the age of the windows it left out.
   *
   * Events come late and out of order (measured: more than half of the recorded session readings were below one already
   * seen for the same reset), so one can only raise a window within its period. A quota read is what lowers it, and a
   * lower number makes that read due (`lowerSaidAt`): a provider can also reset a window inside its period.
   */
  const observeRateLimits = Effect.fn('accounts observe rate limits')(function* (input: {
    readonly account: string
    readonly windows: ReadonlyArray<ObservedWindow>
  }) {
    const stored = yield* require(input.account)
    const account = stored.account
    const now = yield* Clock.currentTimeMillis
    const state = yield* deps.store.state(account.id)
    const driver = driverOf(account)
    // A window whose reset passed since it was read says nothing about the new period.
    const known = (state.quota?.windows ?? []).filter(window => window.resetsAt === null || window.resetsAt > now)
    const byId = new Map(known.map(window => [window.id, window]))
    const told = new Set<string>()
    let current = 0
    let lower = false
    for (const observed of input.windows) {
      const id = TurnWindows.id(observed.id, known)
      const previous = byId.get(id)
      const before = previous?.resetsAt ?? null
      const said = observed.usedPercent ?? (observed.status === 'rejected' ? 100 : (previous?.usedPercent ?? null))
      // An earlier reset with less used is an event that came late. With as much used or more it is news: a provider moves resets.
      const late = observed.resetsAt !== null && before !== null && observed.resetsAt < before - periodSlack && (said ?? 0) < (previous?.usedPercent ?? 0)
      if (late || (observed.resetsAt !== null && observed.resetsAt <= now)) continue
      current += 1
      if (said === null) continue
      const nextPeriod = observed.resetsAt !== null && before !== null && observed.resetsAt > before + periodSlack
      if (previous !== undefined && !nextPeriod && said < previous.usedPercent) lower = true
      const usedPercent = previous === undefined || nextPeriod ? said : Math.max(said, previous.usedPercent)
      if (observed.usedPercent !== null || observed.status === 'rejected') told.add(id)
      const shape = previous ?? TurnWindows.shape(driver, observed.id)
      byId.set(id, {
        id,
        label: shape.label,
        kind: shape.kind,
        windowMinutes: shape.windowMinutes,
        usedPercent,
        resetsAt: observed.resetsAt ?? previous?.resetsAt ?? null,
      })
    }
    // Every window named belongs to a period that is over: the event says nothing about now.
    if (current === 0 && input.windows.length > 0 && state.quota !== null) return effectiveQuota(state, now) ?? state.quota
    const overage = input.windows.some(window => window.overage === true)
    if (overage && !account.allowExtraUsage) {
      // The provider bills this login right now, so its plan is full whatever the percentages say.
      const plan = planWindows({ windows: [...byId.values()] })
      const named = plan.filter(window => told.has(window.id))
      const fullest = (named.length > 0 ? named : plan).toSorted((left, right) => right.usedPercent - left.usedPercent)[0]
      if (fullest !== undefined) byId.set(fullest.id, { ...fullest, usedPercent: 100 })
    }
    const extraUsage = state.quota?.extraUsage ?? null
    const billing = overage ? { usedPercent: null, used: null, monthlyLimit: null, currency: null, ...extraUsage, enabled: true } : extraUsage
    const everyWindow = planWindows({ windows: [...byId.values()] }).every(window => told.has(window.id))
    const value = quotaFrom(
      account,
      {
        windows: [...byId.values()],
        extraUsage: billing,
        plan: state.quota?.plan,
        lowerSaidAt: state.quota?.lowerSaidAt ?? (lower ? now : undefined),
        billedUntil: PlanGuard.billedUntil({
          account,
          before: state.quota,
          reading: { windows: [...byId.values()], extraUsage: billing },
          saidBilled: overage,
          now,
          cooldown: deps.settings.exhaustedCooldownMs,
        }),
      },
      now,
      deps.settings.exhaustedCooldownMs,
      everyWindow ? now : (state.quota?.fullReadAt ?? state.quota?.checkedAt),
    )
    const admitted = !input.windows.some(window => window.status === 'rejected')
    if (value.exhausted) yield* deps.store.markExhausted(account.id, value.exhaustedUntil, value.reason)
    // The CLI just admitted a turn: a cool-down a runtime refusal set no longer holds.
    else if (admitted && state.exhaustedUntil !== null) yield* deps.store.markExhausted(account.id, null, null)
    yield* saveReading(account, value)
    // Only a signed-in subscription session reports plan windows.
    yield* deps.store.saveAuth({
      account: account.id,
      state: 'authenticated',
      method: state.auth?.method ?? null,
      detail: state.auth?.state === 'authenticated' ? state.auth.detail : 'signed in (its CLI reported rate limits during a turn)',
      ...loginOf(state.auth),
      ...SignInEndDate.kept(state.auth, now),
      checkedAt: now,
    })
    yield* signalSignedIn()
    yield* Effect.annotateCurrentSpan({ 'account.id': account.id, 'windows.count': input.windows.length, exhausted: value.exhausted })

    return effectiveQuota({ ...(yield* deps.store.state(account.id)), quota: value }, now) ?? value
  })

  /**
   * When a reading goes stale: past the interval, or when a plan window resets since it was read (the period it describes
   * is over). An account held as exhausted is read on the slower interval, so a hold a reading proves cannot outlive it.
   * One a turn contradicted is read again an interval after that, however many turns have reported since.
   */
  const quotaStaleAt = (quota: Quota | null, interval: number = deps.settings.quotaTtlMs) =>
    quota === null
      ? 0
      : Math.min(
          quota.checkedAt + interval,
          ...(quota.lowerSaidAt === undefined ? [] : [quota.lowerSaidAt + deps.settings.quotaTtlMs]),
          ...quota.windows.flatMap(window =>
            planKinds.has(window.kind) && window.resetsAt !== null && window.resetsAt > quota.checkedAt ? [window.resetsAt] : [],
          ),
        )
  /** When an account that must stay inside its plan needs its next read: before its windows could be full, at most once a minute. */
  const proofEndsAt = (account: Account, quota: Quota | null, now: number) => {
    const until = quota === null ? null : PlanGuard.provesUntil({ account, quota, now, stopBefore: deps.settings.stopBeforeFullPercent })
    if (quota === null || until === null) return Number.POSITIVE_INFINITY
    const readAt = quota.fullReadAt ?? quota.checkedAt
    return Math.max(readAt + 60_000, Math.min(until, readAt + deps.settings.quotaTtlMs))
  }
  const quotaStale = (quota: Quota | null, now: number, interval?: number) => quotaStaleAt(quota, interval) <= now

  const signInEndAskAt = (account: Account, auth: AuthStatus | null, now: number) =>
    SignInEndDate.askAt({ account, driver: driverOf(account), auth, now, triedAt: endTriedAt.get(account.id), localHost })

  /**
   * Which CLI reads would bring an account up to date. A driver's quota probe runs wherever its profile lives
   * (`fleet.run`/`fleet.exec` on the account's worker), so a remote account is read like a local one; Mistral billing is an
   * HTTP read of this machine's key, so it stays local.
   *
   * A spent account is read again on the slower `exhaustedQuotaTtlMs`, because its own reading is what holds it: a wrong
   * verdict (an API credit that read as the whole account) used to keep itself alive until the reset, nine days away. A
   * hold a provider's refusal recorded is not a reading's, so it keeps waiting for its own end as it always did.
   */
  const readsDue = (stored: StoredAccount, state: AccountState, now: number) => {
    const effective = effectiveQuota(state, now)
    const quota = state.quota
    // A reading that names lanes keeps being read at the healthy interval: a spent API credit must not freeze the Vibe &
    // Studio allowance beside it for the whole reset window.
    const laned = quota !== null && QuotaLanes.namesLanes(quota)
    // A reading that predates the lanes its provider now declares is read at once: the update corrects an existing home.
    const behindLanes = !laned && quota !== null && quota.windows.length > 0 && QuotaLanes.declaredLanes(stored.account).length > 0
    const held = effective?.exhausted === true || (state.exhaustedUntil !== null && state.exhaustedUntil > now)
    const heldByReading = held && quota !== null && QuotaLanes.reportsSpend(quota, now)
    // A hold no reading speaks for (a provider's refusal) waits for its own end, as it always did.
    const waitsForHold = held && !heldByReading && !behindLanes
    const interval = heldByReading ? deps.settings.exhaustedQuotaTtlMs : deps.settings.quotaTtlMs
    // A key that resolved keeps resolving until someone changes the store: its status is read again when asked
    // (`accounts.status`), after a provider refused it, or after the long key TTL, instead of a keychain read per account
    // every status TTL.
    const keyed = driverOf(stored.account) === null || (stored.account.kind === 'copilot' && stored.account.secret !== null)
    const statusTtl =
      keyed && (state.auth?.state === 'authenticated' || state.auth?.state === 'unverified') ? deps.settings.keyStatusTtlMs : deps.settings.statusTtlMs
    const statusDueAt =
      awaitingSignIn.has(stored.account.id) || state.auth === null ? 0 : Math.max(state.auth.checkedAt, statusReadAt.get(stored.account.id) ?? 0) + statusTtl
    const statusDue = statusDueAt <= now
    // A Copilot profile naming nobody has no allowance to read: the CLI would be started for a refusal at every check.
    const nobody = stored.account.kind === 'copilot' && state.auth?.state === 'unknown' && CopilotSignIn.namesNobody(state.auth.detail)
    const signedOut = nobody || (!statusDue && state.auth?.state === 'unauthenticated')
    const driver = driverOf(stored.account)
    const readable =
      driver === null
        ? stored.account.host === localHost && (MistralCredit.bills(stored.account) || isOpencodeGoApi(stored.account))
        : driver.quota !== null || stored.account.kind === 'vibe'
    const quotaStaleFrom = Math.min(quotaStaleAt(quota, interval), held ? Number.POSITIVE_INFINITY : proofEndsAt(stored.account, quota, now))
    const quotaDue = readable && !signedOut && (behindLanes || (!waitsForHold && quotaStaleFrom <= now))
    // A hold no reading speaks for freezes the reads: the next one waits for the hold to lift (null: no known end).
    const heldUntil = waitsForHold
      ? (effective?.exhaustedUntil ?? (state.exhaustedUntil !== null && state.exhaustedUntil > now ? state.exhaustedUntil : null))
      : undefined
    // A spent account reads its quota on the slow interval and nothing else: no status check is what lifts a spend.
    const frozen = held && !behindLanes && !laned
    const quotaAt = readable && !nobody && state.auth?.state !== 'unauthenticated' ? quotaStaleFrom : Number.POSITIVE_INFINITY
    const dueAt = waitsForHold ? (heldUntil ?? now) : behindLanes ? now : Math.max(now, Math.min(frozen ? Number.POSITIVE_INFINITY : statusDueAt, quotaAt))
    // The question for the end date goes along with the next refresh, so it moves no reading's time.
    return { status: statusDue && !frozen, quota: quotaDue, signInEnd: signInEndAskAt(stored.account, state.auth, now) <= now, dueAt }
  }

  const permits = Semaphore.makeUnsafe(refreshConcurrency)
  const inFlight = new Map<string, Deferred.Deferred<void>>()

  /** Accounts whose last quota read in this process failed or answered no reading. */
  const quotaFailed = new Set<string>()
  /** Accounts whose status was read once in this process to learn who is signed in. */
  const identityAsked = new Set<string>()
  const noteQuota = (id: string, read: Result.Result<Quota, unknown>) => {
    if (read._tag === 'Success' && read.success.state === 'known') quotaFailed.delete(id)
    else quotaFailed.add(id)
  }

  /**
   * A known quota proves the credential works, so the status read is skipped. After a quota read that failed, the next
   * one is not expected to stand in for the status read, so both start at once instead of one after the other (up to 5 s
   * per account on the owner's server). Vibe's quota read runs its status read itself.
   */
  const readSignInAndQuota = (account: Account, due: DueReads) =>
    Effect.gen(function* () {
      const id = account.id
      if (due.quota && due.status && account.kind !== 'vibe' && quotaFailed.has(id)) {
        const [read] = yield* Effect.all([Effect.result(quota(id)), Effect.ignore(status(id))], { concurrency: 2 })
        noteQuota(id, read)
        return
      }
      if (due.quota) {
        const read = yield* Effect.result(quota(id))
        noteQuota(id, read)
        if (account.kind === 'vibe') return // Its quota read already checked the profile sign-in.
        if (read._tag === 'Success' && read.success.state === 'known') {
          const state = yield* deps.store.state(id)
          // A usage read names nobody, and only the login's name tells two entries of it apart from two logins. It is worth a
          // process of its own only where the provider bills past the plan, so what one entry spends must stop the other.
          const billsPastPlan = read.success.extraUsage?.enabled === true
          if (due.status && billsPastPlan && account.kind === 'claude' && state.auth?.identity === undefined && !identityAsked.has(id)) {
            identityAsked.add(id)
            yield* Effect.ignore(status(id))
            return
          }
          const keyUnconfirmed = account.kind === 'api' && state.auth?.providerAnswer !== 'accepted'
          if (!due.status && !keyUnconfirmed) return
          yield* deps.store.saveAuth({
            account: id,
            state: 'authenticated',
            method: account.kind === 'api' ? 'api-key' : (state.auth?.method ?? null),
            detail:
              account.kind === 'api'
                ? `${account.provider} accepted the account key`
                : state.auth?.state === 'authenticated'
                  ? state.auth.detail
                  : 'signed in (its CLI answered a usage read)',
            ...(account.kind === 'api' ? { providerAnswer: 'accepted' as const } : {}),
            ...loginOf(state.auth),
            ...SignInEndDate.kept(state.auth, read.success.checkedAt),
            checkedAt: read.success.checkedAt,
          })
          yield* signalSignedIn()
          return
        }
      }
      if (due.status) yield* Effect.ignore(status(id))
    })

  /** Asks the CLI for the date the sign-in ends, when the reads before it did not learn it. No answer leaves what was proven. */
  const askSignInEnd = (account: Account) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis
      const proven = (yield* deps.store.state(account.id)).auth
      if (proven === null || signInEndAskAt(account, proven, now) > now) return
      endTriedAt.set(account.id, now)
      const read = yield* Effect.result(status(account.id))
      if (read._tag === 'Failure' || read.success.state === 'unknown') yield* deps.store.saveAuth(proven)
    })

  const readAccount = (account: Account, due: DueReads) =>
    readSignInAndQuota(account, due).pipe(Effect.andThen(due.signInEnd ? askSignInEnd(account) : Effect.void))

  /**
   * Starts the reads an account needs, unless they already run: concurrent selects share one read per account. The read
   * runs in the plugin scope, so a caller that stops waiting (a select past its deadline) does not cancel it.
   */
  const refreshing = (stored: StoredAccount, due: DueReads) =>
    Effect.gen(function* () {
      const id = stored.account.id
      const running = inFlight.get(id)
      if (running !== undefined) return running
      const done = Deferred.makeUnsafe<void>()
      inFlight.set(id, done)
      yield* readAccount(stored.account, due).pipe(
        permits.withPermit,
        Effect.catchCause(cause => Effect.logWarning('could not refresh the account readings; routing keeps the recorded ones', { account: id, cause })),
        Effect.ensuring(
          Effect.andThen(
            Effect.sync(() => inFlight.delete(id)),
            Deferred.succeed(done, undefined),
          ),
        ),
        Effect.withSpan('accounts refresh account', { attributes: { 'account.id': id, status: due.status, quota: due.quota, 'sign-in-end': due.signInEnd } }),
        Effect.forkIn(deps.scope),
      )

      return done
    })

  /** `asksSignInEnd` is false for a select: a turn's start never waits for a date, the refresh after it asks. */
  const startDueReads = (accounts: ReadonlyArray<StoredAccount>, now: number, asksSignInEnd: boolean) =>
    Effect.gen(function* () {
      const states = yield* deps.store.states(accounts.map(stored => stored.account.id))
      const stale = accounts.flatMap(stored => {
        const state = states.get(stored.account.id)
        if (state === undefined) return []
        const read = readsDue(stored, state, now)
        const due = { ...read, signInEnd: asksSignInEnd && read.signInEnd }
        return due.status || due.quota || due.signInEnd ? [{ stored, due }] : []
      })
      return yield* Effect.forEach(stale, entry => refreshing(entry.stored, entry.due))
    })

  const awaitAll = (pending: ReadonlyArray<Deferred.Deferred<void>>) => Effect.forEach(pending, Deferred.await, { concurrency: 'unbounded', discard: true })

  /**
   * Reads these accounts' quota and waits for it: the one read on a turn's path, taken only when nothing else could run
   * the turn without a chance of being billed.
   */
  const readNow = Effect.fn('accounts read before a turn')(function* (ids: ReadonlyArray<string>) {
    const stored = (yield* deps.store.list({})).filter(entry => ids.includes(entry.account.id))
    const pending = yield* Effect.forEach(stored, entry => refreshing(entry, { status: false, quota: true, signInEnd: false }))
    yield* awaitAll(pending).pipe(Effect.timeoutOption(deps.settings.quotaReadTimeout))
    yield* Effect.annotateCurrentSpan({ 'accounts.count': stored.length })
  })

  /**
   * Whether a turn already running on this account has to stop. A reading that no longer proves room is taken again first.
   * A maximum with no current proof ends the turn at its next step. A confirmed crossing stops it immediately.
   */
  const planCheck = Effect.fn('accounts plan check')(function* (id: string, model: string | null) {
    const look = Effect.gen(function* () {
      const found = yield* deps.store.get(id)
      if (Option.isNone(found)) return { verdict: null, due: false, now: 0 }
      const quota = (yield* deps.store.state(id)).quota
      const now = yield* Clock.currentTimeMillis
      const verdict = PlanGuard.verdict({
        account: found.value.account,
        maximumReadingAgeMs: deps.settings.maximumReadingAgeMs,
        quota,
        now,
        stopBefore: deps.settings.stopBeforeFullPercent,
        model,
      })
      // Only a new reading can show that the provider started to bill, so a guarded account is read on while a turn runs.
      const due =
        quota !== null &&
        (found.value.account.maximums !== undefined || PlanGuard.applies(found.value.account, quota)) &&
        now - PlanGuard.readAt(quota) >= deps.settings.quotaTtlMs

      return { verdict, due: verdict._tag === 'unknown' || verdict._tag === 'old' || (verdict._tag === 'clear' && due), now }
    })
    const first = yield* look
    if (first.due) yield* readNow([id])
    const { verdict, now } = first.due ? yield* look : first
    yield* Effect.annotateCurrentSpan({ 'account.id': id, verdict: verdict?._tag ?? 'unread' })

    return {
      stop:
        verdict?._tag === 'unknown'
          ? { atStep: true, until: null, message: `stopped on account ${id}: ${PlanGuard.reason(verdict, now)}` }
          : verdict?._tag === 'maximum' || verdict?._tag === 'full' || verdict?._tag === 'billed'
            ? {
                until: verdict.until,
                message: `stopped on account ${id}: plan spent${verdict.until === null ? '' : ` until ${new Date(verdict.until).toISOString()}`} (${PlanGuard.reason(verdict, now)})`,
              }
            : null,
      nextCheckMs: planCheckEveryMs,
    }
  })

  const refresh = Effect.fn('accounts refresh')(function* (filter: { readonly kind?: AccountKind; readonly host?: string }) {
    const accounts = yield* deps.store.list({ ...filter, enabled: true })
    const pending = yield* startDueReads(accounts, yield* Clock.currentTimeMillis, true)
    yield* awaitAll(pending)
    yield* Effect.annotateCurrentSpan({ 'accounts.count': accounts.length, 'reads.count': pending.length })
    return yield* list(filter)
  })

  /**
   * Schedules the due reads of one kind and host in the plugin scope and returns at once: a turn's admission decides on
   * the readings already recorded and never waits on, or competes with, a CLI read (one `claude` start took seconds at
   * load 40–60). The reads start `admissionRefreshDelay` later, once the turn's own CLI is up.
   */
  const refreshInBackground = (filter: { readonly kind?: AccountKind; readonly host?: string }) =>
    Effect.gen(function* () {
      const accounts = yield* deps.store.list({ ...filter, enabled: true })
      const pending = yield* startDueReads(accounts, yield* Clock.currentTimeMillis, true)
      yield* Effect.annotateCurrentSpan({ 'accounts.count': accounts.length, 'reads.count': pending.length })
    }).pipe(
      Effect.delay(deps.settings.admissionRefreshDelay),
      Effect.withSpan('accounts refresh in background'),
      Effect.catchCause(cause => Effect.logWarning('the background account refresh after a turn failed; the next turn retries', { cause })),
      Effect.forkIn(deps.scope),
      Effect.asVoid,
    )

  /**
   * Why routing skips an account for `route` (the model, its provider's lane, or the kind a CLI turn runs as), or null
   * while it serves it. A hold recorded without a lane (a runtime's refusal) skips the account as before; a reading that
   * names lanes skips only the ones spent, so a spent API credit never takes the Vibe lane with it.
   */
  const quotaRefusal = (input: {
    readonly state: AccountState
    readonly effective: Quota | null
    readonly now: number
    readonly kind: AccountKind
    readonly route: string
  }) => {
    const effective = input.effective
    const blocked = QuotaLanes.blockFor({ quota: effective, now: input.now, route: input.route })
    const heldUntil = input.state.exhaustedUntil !== null && input.state.exhaustedUntil > input.now ? input.state.exhaustedUntil : null
    if (blocked === null && heldUntil === null) return null
    const until = blocked?.until ?? heldUntil
    const reset = until === null ? '' : ` until ${quotaResetLabel(input.kind, until)}`
    // `*` is every route: a single-lane account names no lane, it is simply spent.
    const named =
      blocked === null || blocked.lanes.length === 0 || (blocked.lanes.length === 1 && blocked.lanes[0] === QuotaLanes.everyRoute) ? [] : blocked.lanes
    const lanes = named.length === 0 ? '' : ` for ${named.join(', ')}`
    const spent = blocked === null || blocked.windows.length === 0 ? null : `plan spent: ${blocked.windows.join(', ')}`
    const detail = effective?.reason ?? spent ?? input.state.exhaustedReason
    return { reason: `quota exhausted${lanes}${reset}${detail ? ` (${detail})` : ''}`, until }
  }

  /** The account a person pinned for `thread`, in whatever kind's row it is, among `accounts`. */
  const pinnedForAnyKind = (thread: string, accounts: ReadonlyArray<StoredAccount>) =>
    Effect.gen(function* () {
      const kinds = [...new Set(accounts.map(stored => stored.account.kind))]
      const pinned = new Set(yield* Effect.forEach(kinds, kind => deps.store.pinnedFor(thread, kind)))

      return accounts.find(stored => pinned.has(stored.account.id))?.account.id ?? null
    })

  /** Why no Vibe turn may start (`MistralCredit.vibeRefusal`), from the accounts as stored now. */
  const vibeRefusal = Effect.map(deps.store.list({ kind: 'api' }), stored => MistralCredit.vibeRefusal(stored.map(entry => entry.account)))

  const councilLabel = 'council'

  /**
   * The one ordering `accounts.select` and `accounts.next` share: the person's pin for `thread`, then `warm`, then the
   * routing strategy over the usable accounts. `record: true` (a selection) refreshes stale readings through the CLIs
   * and records the pick (`touch`, `stick`); `record: false` (a preview) reads only what is recorded and writes nothing.
   */
  // Keep the read deadline and routing attributes on the calling select or next span.
  const choose = Effect.fnUntraced(function* (input: ChooseInput, options: { readonly record: boolean }) {
    const kernel = yield* Kernel
    const strategy = input.strategy ?? deps.settings.strategy
    const host = input.host ?? localHost
    const exclude = new Set(input.exclude ?? [])
    const all = yield* deps.store.list({ ...(input.kind === undefined ? {} : { kind: input.kind }), host })
    const vibeOff = input.kind === undefined || input.kind === 'vibe' ? yield* vibeRefusal : null
    /** What a call for this select asks one account to serve: its own provider's lane, or the kind its CLI runs as. */
    const routeOf = (account: Account) => QuotaLanes.routeOf({ kind: account.kind, provider: account.provider, model: input.model })
    const skipped: Array<Skipped> = []
    const considered: Array<StoredAccount> = []
    const tried: Array<string> = []
    for (const stored of all) {
      const account = stored.account
      if (input.only !== undefined && !input.only.includes(account.id)) continue
      if (input.provider !== undefined && account.provider !== input.provider) continue
      if ((input.labels ?? []).some(label => !account.labels.includes(label))) continue
      if (account.labels.includes(councilLabel) && !(input.labels ?? []).includes(councilLabel)) {
        skipped.push({ account: account.id, reason: `kept for councils (label ${councilLabel})` })
        continue
      }
      if (input.model !== undefined && account.models !== undefined && !account.models.includes(input.model)) {
        skipped.push({ account: account.id, reason: `allows only ${account.models.join(', ')}` })
        continue
      }
      if (exclude.has(account.id)) tried.push(account.id)
      else if (!account.enabled) skipped.push({ account: account.id, reason: 'disabled; enable it with accounts.enable' })
      else if (vibeOff !== null && account.kind === 'vibe') skipped.push({ account: account.id, reason: `${vibeOff.reason}; ${vibeOff.hint}` })
      else if (MistralCredit.isOff(account)) skipped.push({ account: account.id, reason: `API credit is off; ${MistralCredit.offHint(account)}` })
      else considered.push(stored)
    }
    const started = yield* Clock.currentTimeMillis
    if (options.record && deps.settings.probeOnSelect && input.awaitReads !== false) {
      const pending = yield* startDueReads(considered, started, false)
      const settled = pending.length === 0 ? true : Option.isSome(yield* awaitAll(pending).pipe(Effect.timeoutOption(deps.settings.probeDeadline)))
      yield* Effect.annotateCurrentSpan({ 'reads.count': pending.length, 'reads.settled': settled })
    }
    const now = yield* Clock.currentTimeMillis
    const prior = input.kind === 'codex' && tried.length > 0 ? yield* deps.store.states(tried) : undefined
    for (const account of tried) {
      const state = prior?.get(account)
      const stored = all.find(entry => entry.account.id === account)
      const refusal =
        state === undefined || stored === undefined
          ? null
          : quotaRefusal({ state, effective: effectiveQuota(state, now), now, kind: stored.account.kind, route: routeOf(stored.account) })
      skipped.push({ account, reason: refusal?.reason ?? 'already tried for this request' })
    }
    const classify = (readings: ReadonlyMap<string, AccountState>, at: number) => {
      const usable: Array<Candidate> = []
      const why: Array<Skipped> = []
      /** Their plan could have filled since the last reading, and the provider would bill it: a read decides. */
      const unproven: Array<string> = []
      const spent: Array<SpentAccount> = []
      for (const stored of considered) {
        const state = readings.get(stored.account.id)
        if (state === undefined) continue
        if (state.auth?.state === 'unauthenticated') {
          why.push({ account: stored.account.id, reason: `signed out: ${state.auth.detail}` })
          continue
        }
        const effective = effectiveQuota(state, at)
        const refusal = quotaRefusal({ state, effective, now: at, kind: stored.account.kind, route: routeOf(stored.account) })
        if (refusal !== null) {
          why.push({ account: stored.account.id, reason: refusal.reason })
          spent.push({ account: stored.account.id, name: stored.account.displayName, kind: stored.account.kind, resetsAt: refusal.until })
          continue
        }
        const guard = PlanGuard.verdict({
          maximumReadingAgeMs: deps.settings.maximumReadingAgeMs,
          account: stored.account,
          quota: state.quota,
          now: at,
          stopBefore: deps.settings.stopBeforeFullPercent,
          model: input.turnModel,
        })
        if (guard !== null && guard._tag !== 'clear') {
          if (guard._tag === 'unknown' || guard._tag === 'old') unproven.push(stored.account.id)
          why.push({ account: stored.account.id, reason: PlanGuard.reason(guard, at) })
          continue
        }
        usable.push({
          account: stored.account,
          remainingPercent: effective?.remainingPercent ?? null,
          lastUsedAt: state.lastUsedAt,
          expiring: expiringOf(state, at),
        })
      }
      return { usable, why, unproven, spent }
    }
    let readings = yield* deps.store.states(considered.map(stored => stored.account.id))
    let at = now
    let reading = classify(readings, at)
    // A person's choice for this thread leads under every strategy while it is a usable candidate; spent or signed out,
    // the ranking stands in and the choice holds for when it is usable again.
    const thread = input.thread
    const chosenForThread =
      thread === undefined ? null : input.kind !== undefined ? yield* deps.store.pinnedFor(thread, input.kind) : yield* pinnedForAnyKind(thread, all)
    // Then the account whose cache holds the conversation: elsewhere the whole prompt is paid for again.
    const leads = [chosenForThread, input.warm ?? null].filter(id => id !== null)
    if (options.record && reading.unproven.length > 0 && (reading.usable.length === 0 || reading.unproven.includes(leads[0] ?? ''))) {
      yield* readNow(reading.unproven)
      readings = yield* deps.store.states(considered.map(stored => stored.account.id))
      at = yield* Clock.currentTimeMillis
      reading = classify(readings, at)
    }
    /**
     * A recorded sign-out can be older than the person's fix: they exported the key, or signed the CLI in again in
     * another shell, and only `accounts.status` would say so today. A turn is about to be refused on that record, so it
     * is re-probed once first: the refusal then names what is true now, and a turn that would work is not dead-ended.
     */
    if (options.record && reading.usable.length === 0) {
      const recorded = yield* deps.store.states(considered.map(stored => stored.account.id))
      const signedOut = considered.filter(stored => recorded.get(stored.account.id)?.auth?.state === 'unauthenticated')
      if (signedOut.length > 0) {
        yield* Effect.forEach(signedOut, stored => Effect.ignore(status(stored.account.id)), { concurrency: 'unbounded', discard: true })
        readings = yield* deps.store.states(considered.map(stored => stored.account.id))
        at = yield* Clock.currentTimeMillis
        reading = classify(readings, at)
      }
    }
    skipped.push(...reading.why)
    const candidates = reading.usable
    const [firstCandidate] = candidates
    if (firstCandidate === undefined)
      return {
        _tag: 'none' as const,
        reason: all.length === 0 ? ('empty' as const) : ('unusable' as const),
        skipped,
        spent: reading.spent,
      }
    const ranked = yield* kernel.invoke(accountsRank, { strategy, kind: input.kind ?? firstCandidate.account.kind, thread: thread ?? null, candidates }).pipe(
      Effect.catchTag('ResolutionError', () =>
        Effect.fail(
          new InvalidAccount({
            message: `no routing strategy named ${strategy}`,
            hint: 'Use priority, most-remaining, expires-first, round-robin or sticky, or load the plugin that contributes that strategy to accounts.rank.',
          }),
        ),
      ),
    )
    const known = new Set(candidates.map(candidate => candidate.account.id))
    const order = [
      ...new Set([...leads.filter(id => known.has(id)), ...ranked.filter(id => known.has(id)), ...candidates.map(candidate => candidate.account.id)]),
    ]
    const chosen = candidates.find(candidate => candidate.account.id === order[0])
    if (chosen === undefined)
      return {
        _tag: 'none' as const,
        reason: 'strategy' as const,
        skipped,
        spent: reading.spent,
      }
    if (options.record) {
      yield* deps.store.touch(chosen.account.id, now)
      if (thread !== undefined) yield* deps.store.stick(thread, input.kind ?? chosen.account.kind, chosen.account.id)
    }
    yield* Effect.annotateCurrentSpan({ 'account.id': chosen.account.id, 'account.kind': chosen.account.kind, strategy, 'candidates.count': candidates.length })

    const accountsById = new Map(candidates.map(candidate => [candidate.account.id, candidate.account] as const))
    const ordered = order.flatMap(id => {
      const account = accountsById.get(id)
      return account === undefined ? [] : [account]
    })
    return {
      _tag: 'chosen' as const,
      by: chosen.account.id === chosenForThread ? ('pinned' as const) : chosen.account.id === input.warm ? ('warm' as const) : ('ranked' as const),
      account: chosen.account,
      ordered,
      strategy,
      skipped,
      spent: reading.spent,
      states: readings,
      at,
    }
  })

  const select = Effect.fn('accounts select')(function* (
    input: SelectInput & {
      readonly awaitReads?: boolean
      readonly only?: ReadonlyArray<string> | undefined
      /** The model a CLI turn runs on, null when nobody named one: its own full week is billed like the plan's. */
      readonly turnModel?: string | null
      /** The account whose prompt cache still holds the thread's conversation. */
      readonly warm?: string | undefined
    },
  ) {
    const host = input.host ?? localHost
    const outcome = yield* choose(input, { record: true })
    if (outcome._tag === 'none')
      return yield* new NoAccountAvailable({ kind: input.kind, skipped: outcome.skipped, hint: noAccountHint(outcome.reason, input.kind, host) })
    const selection: Selection = {
      account: outcome.account,
      strategy: outcome.strategy,
      by: outcome.by,
      alternatives: outcome.ordered.slice(1).map(account => account.id),
      skipped: outcome.skipped,
    }

    return selection
  })

  /** The account the next turn would use, from recorded readings only: it touches, sticks and probes nothing. */
  const next = Effect.fn('accounts next')(function* (input: { readonly thread?: string | undefined; readonly kind?: AccountKind | undefined }) {
    const outcome = yield* choose(input, { record: false })
    if (outcome._tag === 'none') return { next: null, others: [], spent: outcome.spent }
    const pick = (account: Account): NextPick => {
      const state = outcome.states.get(account.id)
      const effective = state === undefined ? null : effectiveQuota(state, outcome.at)
      const window = effective === null ? undefined : QuotaSummary.bindingWindow(effective.windows, outcome.at)
      return {
        account: account.id,
        name: account.displayName,
        kind: account.kind,
        usedPercent: window?.usedPercent ?? null,
        resetsAt: window?.resetsAt ?? null,
        window: window?.label ?? null,
      }
    }
    const [first, ...others] = outcome.ordered

    return {
      next: first === undefined ? null : pick(first),
      others: others.map(pick),
      spent: outcome.spent,
    }
  })

  return {
    list,
    detect,
    adopt,
    add,
    declare,
    status,
    quota,
    setEnabled,
    enable,
    update,
    move,
    recovery,
    clearRefusal,
    remove,
    markRefused,
    observeRateLimits,
    refresh,
    refreshInBackground,
    readNow,
    planCheck,
    login,
    vibeRefusal,
    select,
    next,
    environmentOf,
    leaseEnvironmentOf,
    makePrivateDirectory,
    ownsProfile,
  }
}
