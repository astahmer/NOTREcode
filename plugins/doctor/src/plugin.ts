import { PluginControl, RuntimeConfig } from '@notrecode/runtime-contracts/services'
import { contribute } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { databaseSize } from '@notrecode/runtime-contracts/database-size'
import { healthList } from '@notrecode/runtime-contracts/health'
import { pluginsHistory } from '@notrecode/plugin-host/contracts'
import { Host, LockHolder, ProcessStanding } from '@notrecode/host'
import { Cause, Clock, Config, Effect, FileSystem, Option, Path, Random, Schema } from 'effect'
import { Dns, NetAddress } from 'effect/net'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { ConfigLayers, InvalidConfig, RuntimeProfile } from '@notrecode/runtime/config'
import { distributionBuiltins } from '@notrecode/runtime/builtins'
import { LeftoverBuiltins } from '@notrecode/runtime/builtin-leftovers'
import { type DoctorFinding, InstallationFeedbackFailed, installationDoctor, installationFeedback } from '@notrecode/runtime-contracts/doctor'
import { notrecodeVersion } from '@notrecode/runtime-contracts/build-stamp'
import { redactText } from '@notrecode/runtime-contracts/redaction'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { Toolchain } from '@notrecode/toolchain/toolchain'
import { runtimeInfo } from '@notrecode/runtime/runtime-operations'
import { trustStatus } from '@notrecode/runtime/trust'
import { ServerPriority } from '@notrecode/runtime-contracts/server-priority'
import { notreCommandFor } from '@notrecode/runtime-contracts/notre-command'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { aliasLevelOf, aliasWordPath, declaredAliasLetters, resolveAliasClaims } from '@notrecode/runtime-contracts/cli-aliases'
import { kebab } from '@notrecode/runtime-contracts/kebab'
import { LastQueryRoute, lastQueryRouteFile, readFileSettings, type QueryRouteReason } from '@notrecode/runtime-contracts/cli-settings'
import { nodeDns } from './node.ts'

const megabytes = (bytes: number) => Math.round(bytes / (1024 * 1024))

const ok = (check: string, summary: string): DoctorFinding => ({ check, status: 'ok', summary, hint: null })
const skipped = (check: string, summary: string): DoctorFinding => ({ check, status: 'skipped', summary, hint: null })
const warn = (check: string, summary: string, hint: string): DoctorFinding => ({ check, status: 'warn', summary, hint })
const fail = (check: string, summary: string, hint: string): DoctorFinding => ({ check, status: 'fail', summary, hint })

/** The worst status, ignoring `skipped`: a check whose plugin is off is not a problem, so it never raises `worst`. */
const worstOf = (findings: ReadonlyArray<DoctorFinding>): 'ok' | 'warn' | 'fail' =>
  findings.reduce<'ok' | 'warn' | 'fail'>((current, finding) => {
    if (finding.status === 'fail') return 'fail'
    if (finding.status === 'warn') return current === 'fail' ? 'fail' : 'warn'
    return current
  }, 'ok')

const defaultDiskWarnMegabytes = 1024

/**
 * A probe that answers `false` instead of throwing the doctor off: a home that will not take a file, or a database that
 * will not answer, is what the doctor reports, never what stops it. The cause is logged first so a defect inside a platform service stays visible in
 * the trace, while an interrupt still ends the run instead of reading as a failed check.
 */
const probeFalse = <A, E, R>(self: Effect.Effect<A, E, R>): Effect.Effect<A | boolean, never, R> =>
  self.pipe(
    Effect.tapCause(cause => (Cause.hasInterrupts(cause) ? Effect.void : Effect.logWarning('installation probe failed', cause))),
    // An interrupt is the person stopping `notre doctor`, not a broken installation: it ends the run instead of reading as
    // an unwritable home. Every other cause is logged above and answered as a failed probe.
    Effect.catchCause(cause => (Cause.hasInterrupts(cause) ? Effect.interrupt : Effect.succeed(false))),
  )

/**
 * The name the `network` check resolves: a public A record. A resolver that answers means this machine reaches the
 * network, which is what every command that fetches needs; a name the installation configures would test nothing.
 */
const networkProbeHost = 'example.com'

/** A lookup slower than this is what a person calls offline, and `notre doctor` answers even with no route out. */
const networkProbeBudget = '4 seconds'

/** What a failed encoded call carries: a kernel error keeps the operation's error inside its `error` field. */
const FailedCall = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(Schema.Unknown),
})
const decodeFailedCall = Schema.decodeUnknownOption(FailedCall)

/** A failure's one-line detail, from the outermost message or the operation error a kernel error wraps. */
const failureText = (error: unknown) => {
  if (error instanceof Error && error.message !== '') return error.message
  const failed = Option.getOrUndefined(decodeFailedCall(error))
  if (failed === undefined) return String(error)
  if (failed.message !== undefined && failed.message !== '') return failed.message
  const inner = Option.getOrUndefined(decodeFailedCall(failed.error))
  return inner?.message ?? (typeof failed.error === 'string' ? failed.error : undefined) ?? failed.hint ?? failed._tag ?? 'the call failed'
}

/** The stored auth of one account, decoded locally so the `accounts` check needs no ai-accounts dependency. */
const AccountsView = Schema.Array(
  Schema.Struct({
    account: Schema.Struct({ id: Schema.String, enabled: Schema.Boolean }),
    auth: Schema.NullOr(Schema.Struct({ state: Schema.String, detail: Schema.String })),
  }),
)

const RemovedAccounts = Schema.Array(Schema.Struct({ id: Schema.String, removedAt: Schema.Int }))

/** `harness.versions` as far as the `clis` check needs it, decoded locally so the check needs no ai-accounts dependency. */
const ClisView = Schema.Array(
  Schema.Struct({
    provider: Schema.String,
    executable: Schema.String,
    version: Schema.optionalKey(Schema.String),
    tested: Schema.optionalKey(Schema.String),
    testedAgainst: Schema.optionalKey(Schema.String),
  }),
)

/** The pid `<home>/servers/served.json` and `serve.lock` name. Nothing else of the record is read: it holds a credential. */
const ServerPid = Schema.fromJsonString(Schema.Struct({ pid: Schema.Int }))

/** What `config.get` answers for a setting: the first value, by scope precedence. */
const SelectedAgent = Schema.Struct({ settings: Schema.Array(Schema.Struct({ value: Schema.Unknown })) })

/** What the model check reads of each saved agent: whether the native loop runs it on a model of its own. */
const SavedAgents = Schema.Array(
  Schema.Struct({ id: Schema.String, model: Schema.optionalKey(Schema.NullOr(Schema.String)), harness: Schema.optionalKey(Schema.NullOr(Schema.String)) }),
)

/** `models.recommend` as much as this check needs: whether any route can answer a turn, and which one. */
const ModelView = Schema.Struct({
  recommended: Schema.NullOr(Schema.String),
  fallback: Schema.Boolean,
  /** Absent from an older models plugin: a non-fallback recommendation answers either way. */
  usable: Schema.optionalKey(Schema.Boolean),
  /** One sentence per signed-in subscription that answers through its official CLI, as `models.recommend` words it. */
  answering: Schema.optionalKey(Schema.Array(Schema.String)),
})
type ModelView = typeof ModelView.Type

/** What `tools.exposed` says about an operation's command spelling: the fields the `aliases` check reads. */
const AliasExposure = Schema.Struct({
  _tag: Schema.String,
  operation: Schema.optionalKey(Schema.String),
  cli: Schema.optionalKey(
    Schema.Struct({
      path: Schema.optionalKey(Schema.Array(Schema.String)),
      aliases: Schema.optionalKey(Schema.Array(Schema.Union([Schema.String, Schema.Array(Schema.String)]))),
      default: Schema.optionalKey(Schema.Boolean),
    }),
  ),
})
const ExposureView = Schema.Array(AliasExposure)

/** `plugins.list` as far as the check needs it: which plugin serves an operation, and whether it is built in. */
const OwnershipView = Schema.Array(Schema.Struct({ id: Schema.String, kind: Schema.String, exposes: Schema.Array(Schema.String) }))

/** What `plugins.list` reports of each plugin's unmet requirements, decoded locally so the check needs no manager dependency. */
const RequirementsView = Schema.Array(
  Schema.Struct({
    id: Schema.String,
    missing: Schema.Array(
      Schema.Struct({ id: Schema.String, wanted: Schema.optionalKey(Schema.String), found: Schema.optionalKey(Schema.String), fix: Schema.String }),
    ),
  }),
)

/** `notre doctor`: the generated command, MCP tool, agent tool and web palette action of one exposed query. */
const exposures = exposeTools({
  name: 'doctor',
  entries: [
    {
      _tag: 'Tool',
      operation: installationDoctor.id,
      // A failing check is the command's answer, not a caller mistake: print the report, then exit 1 so a script that
      // runs `notre doctor` fails with the installation instead of passing on it.
      cli: { path: ['doctor'], server: {}, verdict: { field: 'worst', fail: ['fail'] }, featured: true },
      render: {
        _tag: 'Text',
        // What is broken first, each with the one command that fixes it, then what merely warns the same way, then how
        // many checks passed — their own words are in `--json`, so a healthy install reads one line, not thirteen. A
        // group header prints once: `{@index|map:1=yes,*=}` keeps it to the first row of its list, and the header's
        // `{@count}` is that whole list, since nothing is cut with `take`.
        lines: [
          {
            each: 'findings',
            where: { field: 'status', equals: 'fail' },
            lines: [{ when: '{@index|map:1=yes,*=}', lines: ['✗ {@count} problem{@count|map:1=,*=s}'] }],
          },
          { each: 'findings', where: { field: 'status', equals: 'fail' }, lines: ['  ✗ {check|pad:10}{summary}', '[[              next: {hint}]]'] },
          {
            each: 'findings',
            where: { field: 'status', equals: 'warn' },
            lines: [{ when: '{@index|map:1=yes,*=}', lines: ['! {@count} warning{@count|map:1=,*=s}'] }],
          },
          { each: 'findings', where: { field: 'status', equals: 'warn' }, lines: ['  ! {check|pad:10}{summary}', '[[              next: {hint}]]'] },
          {
            each: 'findings',
            where: { field: 'status', equals: 'ok' },
            lines: [{ when: '{@index|map:1=yes,*=}', lines: ['✓ {@count} check{@count|map:1=,*=s} ok · --json has the detail'] }],
          },
          // A check whose plugin is off is not a problem, and saying which plugin keeps it honest.
          { each: 'findings', where: { field: 'status', equals: 'skipped' }, lines: ['· {check} skipped: {summary}'] },
        ],
      },
    },
    {
      _tag: 'Tool',
      operation: installationFeedback.id,
      cli: { path: ['feedback'] },
      render: {
        _tag: 'Text',
        lines: ['Wrote diagnostic bundle to {path}', 'Nothing was uploaded or sent; share it only if you choose to.'],
      },
    },
  ],
})

/** `NOTRECODE_LKG_ROOT` when set and non-empty, `<home>/lkg` otherwise: the same rule as `apps/cli/src/lkg/store.ts`. */
const lkgRootOf = Effect.fn('doctor lkg root')(function* (home: string) {
  const path = yield* Path.Path
  const variable = yield* Config.option(Config.String('NOTRECODE_LKG_ROOT')).pipe(Effect.orElseSucceed(() => Option.none<string>()))

  const configured = Option.filter(variable, value => value.length > 0)
  return Option.match(configured, { onNone: () => path.join(home, 'lkg'), onSome: value => path.resolve(value) })
})

/**
 * `installation.doctor`: one exposed query that every channel gets from one declaration (golden rule 3). Each check is a
 * small effect that answers a finding instead of failing, so one broken area never hides the others; a check whose
 * plugin is off answers `skipped`. Other plugins append findings with a `finalize` contribution (golden rule 2).
 */
export const doctorPlugin = definePlugin({
  id: 'doctor',
  version: '0.1.0',
  operations: [installationDoctor, installationFeedback],
  setup: Effect.gen(function* () {
    const config = yield* RuntimeConfig
    const fs = yield* FileSystem.FileSystem
    const path = yield* Path.Path
    const sql = yield* SqlClient.SqlClient
    const control = yield* PluginControl
    // A host without a process service (a Worker, a browser) has no toolchain to read: the check answers `skipped`.
    const spawner = yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner)
    const services = yield* Effect.context<FileSystem.FileSystem | Path.Path | SqlClient.SqlClient>()
    const runtimeOf = Effect.flatMap(Effect.service(Kernel), kernel => kernel.invoke(runtimeInfo, {}))

    const homeCheck = Effect.fn('doctor home')(function* () {
      const probe = path.join(config.home, '.doctor-probe')
      const writable = yield* fs.writeFileString(probe, 'doctor').pipe(Effect.andThen(fs.remove(probe)), Effect.as(true), probeFalse)

      if (writable) return ok('home', `${config.home} is writable`)
      return fail('home', `${config.home} is not writable`, `Make ${config.home} writable or set NOTRECODE_HOME to a folder this user owns.`)
    })

    const databaseCheck = Effect.fn('doctor database')(function* () {
      const database = yield* sql`SELECT 1 AS one`.pipe(Effect.as(true), probeFalse)

      if (database) return ok('database', `${config.sqlite} opens and answers a query`)
      return fail(
        'database',
        `${config.sqlite} does not answer`,
        `Check that ${config.sqlite} is readable, or set dataDir/sqlite in ${config.home}/config.json.`,
      )
    })

    const configCheck = Effect.fn('doctor config')(function* () {
      const runtime = yield* runtimeOf
      // A hand-edited file is not applied to the running process: the settings it booted with stay, so the next boot is
      // the first to see the edit. Load the saved documents the way a boot does and report what would fail there.
      const saved = yield* Effect.result(ConfigLayers.load({ project: config.project, includeProject: runtime.trust?.status === 'trusted' }))

      if (saved._tag === 'Failure') {
        const error = saved.failure
        const hint = Schema.is(InvalidConfig)(error)
          ? `${error.hint} This process keeps the settings it booted with: fix the file before the next restart, then run \`notre doctor\` again.`
          : 'Check that the home and project config files are readable, then run `notre doctor` again.'
        return fail('config', `the saved config would not boot: ${failureText(error)}`, hint)
      }
      // The same facts the boot warning logs (`unknownBuiltins`): a leftover id is skipped, so it is a warning, not a failure.
      const layers = saved.success
      const catalog = yield* distributionBuiltins({ home: config.home })
      const leftover = LeftoverBuiltins.unknownBuiltins({
        builtins: catalog,
        sources: LeftoverBuiltins.builtinSources({
          installation: layers.installation,
          project: layers.project,
          profiles: layers.profile?.builtinDocuments ?? [],
          active: layers.profile?.active.name ?? null,
        }),
      })
      if (leftover.length > 0)
        return warn(
          'config',
          `${leftover.length} saved plugins.builtin id(s) name a plugin this build does not have, and the start skips them: ${leftover.map(LeftoverBuiltins.unknownBuiltinMessage).join(' ')}`,
          `Remove each with the command it names: ${leftover.map(entry => entry.unset).join(' ; ')}`,
        )

      const keys = runtime.pendingRestart.map(each => each.key)
      if (keys.length === 0) return ok('config', `every saved setting applies (${config.home} config decoded)`)
      return warn('config', `${keys.length} saved setting(s) wait for a restart: ${keys.join(', ')}`, `Restart \`notre serve\` so ${keys.join(', ')} apply.`)
    })

    const pluginsCheck = Effect.fn('doctor plugins')(function* () {
      const kernel = yield* Kernel
      // A hand-edited config is applied without a boot check, so an enabled plugin whose manifest requirements are unmet
      // only shows here (and in `plugins.list`): name it with the fix, or nothing tells the user why it does not work.
      // Only a missing operation means the plugin manager is off; a list that cannot be read is not "nothing unmet".
      const listed = yield* kernel.invokeEncoded('plugins.list', {}).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(RequirementsView)(encoded)),
        Effect.map(plugins => ({ _tag: 'listed' as const, unmet: plugins.filter(plugin => plugin.missing.length > 0) })),
        Effect.catchTag('ResolutionError', () => Effect.succeed({ _tag: 'listed' as const, unmet: [] })),
        Effect.catch(error => Effect.succeed({ _tag: 'failed' as const, detail: failureText(error) })),
      )
      if (listed._tag === 'failed')
        return fail(
          'plugins',
          `the plugins could not be listed: ${listed.detail}`,
          'Run `notre plugins list`; if that fails too, check the plugin manager store under the data folder (`notre config get dataDir`), then run `notre doctor` again.',
        )
      const unmet = listed.unmet
      // A requirement an installation left unmet is a warning: the plugin still exists, something it needs is off. A
      // plugin version the host REJECTED is worse (it never served), so it is decided first: an always-warned default
      // installation (cli-repl asking for tools-core) used to return here and hide every failed load behind that warning.
      const fallback = (yield* control.active).importsFallback
      const notes = [
        ...(unmet.length === 0 ? [] : [`${unmet.length} plugin(s) have unmet requirements: ${unmet.map(plugin => plugin.id).join(', ')}`]),
        ...(fallback === null ? [] : [fallback.reason]),
      ]
      const noted = notes.length === 0 ? undefined : notes.join('; ')
      const steps = unmet.flatMap(plugin =>
        plugin.missing.map(item =>
          item.wanted === undefined
            ? `${plugin.id}: ${item.id}\n→ ${item.fix}`
            : `${plugin.id}: ${item.id} wants ${item.wanted}, found ${item.found ?? 'unknown'}\n→ ${item.fix}`,
        ),
      )
      if (fallback !== null) steps.push(fallback.hint)
      const history = yield* kernel.invoke(pluginsHistory, {}).pipe(Effect.catchTag('ResolutionError', () => Effect.succeed(undefined)))

      if (history === undefined) {
        if (noted !== undefined) return warn('plugins', noted, steps.join('\n'))
        return skipped('plugins', 'plugin-host is off')
      }
      const rejected = history.filter(entry => entry.status === 'rejected')
      const reverted = history.filter(entry => entry.status === 'reverted')
      const latest = history.at(-1)
      const serving = latest === undefined ? 'no plugin file was tried' : 'the current set loads'
      /** `1 plugin version`, `2 plugin versions`: a count a person reads, not a schema. */
      const versions = (count: number) => TextKit.plural({ count: count, one: 'plugin version' })
      // A rejected version never served, so there is no version to go back to: the file is what to fix, or the version to
      // forget. `plugins.forget` exists because neither `plugins revert` nor `plugins remove` can clear such an entry.
      if (rejected.length > 0)
        return fail(
          'plugins',
          `${versions(rejected.length)} failed to load; ${serving}`,
          [
            '`notre plugins history` names the file that failed: fix it and the next reload loads it, or drop the versions that never served with `notre plugins forget`.',
            ...(noted === undefined ? [] : [noted, ...steps]),
          ].join('\n'),
        )
      if (noted !== undefined) return warn('plugins', noted, steps.join('\n'))
      if (reverted.length > 0)
        return warn(
          'plugins',
          `${versions(reverted.length)} were reverted; ${serving}`,
          '`notre plugins history`, then `notre plugins revert <id>` or fix the plugin.',
        )
      return ok(
        'plugins',
        history.length === 0 ? 'no plugin file to try: nothing failed to load' : `${versions(history.length)} tried, none failed; ${serving}`,
      )
    })

    const trustCheck = Effect.fn('doctor trust')(function* () {
      const runtime = yield* runtimeOf
      if (runtime.project === null) return ok('trust', 'no project: nothing to trust')
      const kernel = yield* Kernel
      const report = yield* kernel
        .invoke(trustStatus, {})
        .pipe(Effect.catchTag('TrustError', error => Effect.succeed({ status: 'untrusted' as const, hint: error.hint })))

      if (report.status === 'trusted') return ok('trust', `${runtime.project} is trusted`)
      return warn('trust', `${runtime.project} is ${report.status}, so its .notrecode/ does not load`, report.hint ?? '`notre trust` in the project folder.')
    })

    const lkgCheck = Effect.fn('doctor lkg')(function* () {
      const current = path.join(yield* lkgRootOf(config.home), 'current')
      const pinned = yield* fs.exists(current).pipe(Effect.orElseSucceed(() => false))

      if (pinned) return ok('lkg', `last known good build pinned at ${current}`)
      return warn(
        'lkg',
        `no last known good build under ${path.dirname(current)}`,
        '`notre lkg promote` stores this build as the last known good one; `notre lkg --help` lists the rest.',
      )
    })

    const accountsCheck = Effect.fn('doctor accounts')(function* () {
      const kernel = yield* Kernel
      // Only a missing operation means the plugin is off. A store that cannot answer is a real failure: saying "off"
      // would hide every account problem behind a skipped check.
      const listed = yield* kernel.invokeEncoded('accounts.list', {}).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(AccountsView)(encoded)),
        Effect.map(accounts => ({ _tag: 'listed' as const, accounts })),
        Effect.catchTag('ResolutionError', () => Effect.succeed({ _tag: 'off' as const })),
        Effect.catchCause(cause => Effect.succeed({ _tag: 'failed' as const, detail: failureText(Cause.squash(cause)) })),
      )
      if (listed._tag === 'off') return skipped('accounts', 'ai-accounts is off')
      if (listed._tag === 'failed')
        return fail(
          'accounts',
          `the accounts could not be listed: ${listed.detail}`,
          'Run `notre accounts list`; if that fails too, fix the ai-accounts store (`notre config get dataDir` shows the folder) or disable the plugin with `notre plugins disable ai-accounts`.',
        )
      const signedOut = listed.accounts.filter(view => view.account.enabled && view.auth?.state === 'unauthenticated')
      const unknown = listed.accounts.filter(view => view.account.enabled && (view.auth == null || view.auth.state === 'unknown'))
      // Reconciliation deliberately skips a removed id. Asking the person to declare it again cannot clear the warning.
      const declared = Option.getOrElse(yield* Effect.serviceOption(RuntimeProfile), () => null)?.accounts ?? []
      const absent = declared.map(account => account.name).filter(id => !listed.accounts.some(view => view.account.id === id))
      const removed = new Set<string>()
      if (absent.length > 0) {
        const result = yield* kernel.invokeEncoded('accounts.removed', { ids: absent }).pipe(
          Effect.flatMap(Schema.decodeUnknownEffect(RemovedAccounts)),
          // A replacement for accounts.list need not track removals. Only positive evidence suppresses a warning.
          Effect.catchTag('ResolutionError', () => Effect.succeed([])),
          Effect.result,
        )
        if (result._tag === 'Failure')
          return fail(
            'accounts',
            `Could not check which accounts were removed: ${failureText(result.failure)}`,
            'Check that the accounts database is readable under `notre config get dataDir`, then run `notre doctor` again.',
          )
        for (const row of result.success) removed.add(row.id)
      }
      const missing = absent.filter(id => !removed.has(id))
      if (signedOut.length === 0 && missing.length === 0 && unknown.length === 0)
        return ok('accounts', `${listed.accounts.length} account(s), every enabled one signed in`)
      const parts = [
        ...(missing.length === 0 ? [] : [`${missing.length} account(s) the active profile declares are not in the store: ${missing.join(', ')}`]),
        ...(signedOut.length === 0 ? [] : [`${signedOut.length} enabled account(s) are signed out: ${signedOut.map(view => view.account.id).join(', ')}`]),
        ...(unknown.length === 0 ? [] : [`${unknown.length} enabled account(s) have unknown status: ${unknown.map(view => view.account.id).join(', ')}`]),
      ]
      const [firstSignedOut] = signedOut
      const hint =
        missing.length === 0 && firstSignedOut !== undefined
          ? `notre accounts sign-in ${firstSignedOut.account.id}`
          : missing.length === 0 && unknown.length > 0
            ? '`notre accounts status` shows the available sign-in details for an account.'
            : '`notre accounts declare` creates the declared accounts it can (adopting an unused CLI login, or a private profile to sign in to) and names the ones only a person can add; `notre accounts list` shows what exists.'

      return warn('accounts', parts.join('; '), hint)
    })

    /**
     * Each agent CLI against the versions notrecode recorded its output on (plans/work/runtime-hardening.md R2): a newer
     * one may print what notrecode cannot read yet, an older one may lack what it relies on. Reads the cached inventory and
     * never the registry.
     */
    const clisCheck = Effect.fn('doctor clis')(function* () {
      const kernel = yield* Kernel
      // Only rows with recorded versions can drift; probing the rest cost a cold boot seconds (copilot alone ~2 s).
      const listed = yield* kernel.invokeEncoded('harness.versions', { recordedOnly: true }).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(ClisView)(encoded)),
        Effect.map(rows => ({ _tag: 'listed' as const, rows })),
        Effect.catchTag('ResolutionError', () => Effect.succeed({ _tag: 'off' as const })),
        Effect.catchCause(cause => Effect.succeed({ _tag: 'failed' as const, detail: failureText(Cause.squash(cause)) })),
      )

      if (listed._tag === 'off') return skipped('clis', 'ai-accounts is off')
      if (listed._tag === 'failed')
        return warn(
          'clis',
          `the agent CLI versions could not be read: ${listed.detail}`,
          'Run `notre harness versions` to see which CLI does not answer `--version`.',
        )
      const drifted = listed.rows.flatMap(row =>
        (row.tested === 'newer' || row.tested === 'older') && row.version !== undefined && row.testedAgainst !== undefined
          ? [{ provider: row.provider, line: `${row.executable} ${row.version} is ${row.tested} than ${row.testedAgainst}`, recorded: row.testedAgainst }]
          : [],
      )
      const compared = listed.rows.filter(row => row.tested !== undefined).length
      const [first] = drifted
      if (first === undefined) return ok('clis', `${compared} agent CLI(s) at a version notrecode recorded its output on`)
      return warn(
        'clis',
        `${drifted.map(row => row.line).join('; ')}, the nearest version notrecode recorded its output on`,
        `Turns still run. If one loses its answer, \`notre harness plan --providers ${first.provider} --target-version ${first.recorded}\` previews installing the recorded version; then run \`notre doctor\` again.`,
      )
    })

    const modelAnswers = Effect.fn('doctor model answers')(function* () {
      const kernel = yield* Kernel
      type Read<T> = { readonly _tag: 'read'; readonly value: T } | { readonly _tag: 'off' } | { readonly _tag: 'failed'; readonly detail: string }
      // Only a missing operation means the plugin is off. A recommendation that cannot be read is a real failure: calling
      // it "off" would hide every model problem behind a skipped check.
      const picked: Read<ModelView> = yield* kernel.invokeEncoded('models.recommend', {}).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(ModelView)(encoded)),
        Effect.map(view => ({ _tag: 'read' as const, value: view })),
        Effect.catchTag('ResolutionError', () => Effect.succeed({ _tag: 'off' as const })),
        Effect.catch(error => Effect.succeed({ _tag: 'failed' as const, detail: failureText(error) })),
      )

      if (picked._tag === 'off') return ok('model', 'models not loaded in this boot')
      if (picked._tag === 'failed')
        return fail(
          'model',
          `models.recommend could not be read: ${picked.detail}`,
          'Run `notre models list`; if that fails too, fix the models plugin config with `notre plugins configure models`, then run `notre doctor` again.',
        )
      const usable = picked.value.usable ?? !picked.value.fallback
      const answering = picked.value.answering ?? []
      // A subscription is not a model: `recommended` stays `null` while an adopted login answers through its CLI, so the
      // check reads `answering` instead of calling every subscription-only installation "no model account".
      if (!usable || (picked.value.recommended === null && answering.length === 0))
        return warn('model', 'no model account: nothing answers a turn yet', 'notre setup (adopt a login) or notre accounts adopt')
      if (picked.value.recommended === null) return ok('model', answering.join('; '))
      // A fallback answers without a provider, so no account is behind it: naming a signed-in subscription would claim a
      // sign-in the accounts check can see does not exist (a scripted provider in a test, a demo build in a fixture).
      return ok(
        'model',
        picked.value.fallback ? `${picked.value.recommended} answers turns without a model account` : `${picked.value.recommended} answers turns`,
      )
    })

    const modelCheck = Effect.fn('doctor model')(function* () {
      const kernel = yield* Kernel
      const answers = yield* modelAnswers()
      if (answers.status === 'fail') return answers
      // `agent-loop.defaultAgent` is retired: a saved one still loads but no turn runs on it (plans/09-decisions.md), so the
      // owner hears once here that threads now start on what they name, and how to pick that.
      const retired = yield* kernel.invokeEncoded('config.get', { key: 'agent-loop.defaultAgent' }).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(SelectedAgent)(encoded)),
        Effect.map(view => view.settings.map(setting => setting.value).find(value => typeof value === 'string')),
        Effect.orElseSucceed(() => undefined),
      )

      if (retired === undefined) {
        // Owner 2026-12-15: there is no agent without a model. Loading the installation gives a saved one a model, but a
        // project's or a profile's agent is not rewritten: the check names each one whose turns would be refused.
        const saved = yield* kernel.invokeEncoded('config.get', { key: 'agent-loop.agents' }).pipe(
          Effect.flatMap(encoded => Schema.decodeUnknownEffect(SelectedAgent)(encoded)),
          Effect.map(view => Option.getOrElse(Schema.decodeUnknownOption(SavedAgents)(view.settings[0]?.value), () => [])),
          Effect.orElseSucceed(() => []),
        )
        const unmodelled = saved.filter(agent => agent.id !== 'default' && (agent.model ?? '') === '')
        const modelless = unmodelled.filter(agent => (agent.harness ?? null) === null)
        // Owner 2026-12-16 (option b): an agent a CLI harness runs needs a model of that harness's catalog too; with none
        // its turns are refused rather than run on the CLI's own default.
        const onHarness = unmodelled.filter(agent => (agent.harness ?? null) !== null)
        if (modelless.length === 0 && onHarness.length === 0) return answers
        const named = [
          ...(modelless.length === 0
            ? []
            : [
                `${modelless.map(agent => `@${agent.id}`).join(', ')} ${modelless.length === 1 ? 'has' : 'have'} no model: a turn that names ${modelless.length === 1 ? 'it' : 'one'} is refused`,
              ]),
          ...(onHarness.length === 0
            ? []
            : [
                `${onHarness.map(agent => `@${agent.id} (${agent.harness ?? ''})`).join(', ')} ${onHarness.length === 1 ? 'runs' : 'run'} on a CLI harness with no model of its own: a turn that names ${onHarness.length === 1 ? 'it' : 'one'} is refused instead of running the CLI's default`,
              ]),
        ]
        const first = modelless[0] ?? onHarness[0]
        return warn(
          'model',
          named.join('; '),
          `Give each a model: notre agents save --agent.handle ${first?.id ?? '<handle>'} --agent.model <id> (\`notre models list\` shows the native ids; an agent on a harness takes one its harness lists, in its model picker under Agents).`,
        )
      }

      return warn(
        'model',
        `agent-loop.defaultAgent (${retired}) is retired and ignored: a thread starts only on the model or agent it names`,
        'Pick what new threads start on with Use for new threads in the composer model picker (or `notre config set agent-loop.modelRoute` for the installation), then `notre config unset agent-loop.defaultAgent`.',
      )
    })

    const healthCheck = Effect.fn('doctor health')(function* () {
      const kernel = yield* Kernel
      const listed = yield* kernel.invoke(healthList, {}).pipe(
        Effect.catchTag('ResolutionError', () => Effect.succeed(undefined)),
        Effect.catchTag('HealthStoreError', error => Effect.succeed({ entries: [], failure: error })),
      )

      if (listed === undefined) return skipped('health', 'observability is off')
      if ('failure' in listed) return warn('health', listed.failure.reason, listed.failure.hint)
      const failing = listed.entries.filter(entry => entry.state === 'failing')
      const unconfirmed = listed.entries.filter(entry => entry.state === 'unconfirmed').length
      if (failing.length === 0 && unconfirmed === 0) return ok('health', 'no background failure recorded')
      const older = `${unconfirmed} ${unconfirmed === 1 ? 'failure' : 'failures'} not seen since restart`
      if (failing.length === 0)
        return warn('health', older, 'Run `notre health list` to see when each failure last occurred. Check the affected jobs before dismissing them.')
      const [first] = failing
      const count = failing.length === 1 ? '1 background failure' : `${failing.length} background failures`

      return warn(
        'health',
        `${first?.problem ?? 'Background job failed'} (${count}${unconfirmed === 0 ? '' : `, ${older}`})`,
        first?.hint ?? 'Open the health entries with `notre health`.',
      )
    })

    const diskCheck = Effect.fn('doctor disk')(function* (limitMegabytes: number) {
      const size = yield* databaseSize(config.sqlite).pipe(
        Effect.provideService(FileSystem.FileSystem, fs),
        Effect.orElseSucceed(() => 0),
      )

      const used = megabytes(size)
      if (used > limitMegabytes)
        return warn(
          'disk',
          `the database is ${used} MB, over the ${limitMegabytes} MB warning size`,
          '`notre runs prune` and `notre artifacts prune` shrink it.',
        )
      return ok('disk', `the database is ${used} MB of a ${limitMegabytes} MB warning size`)
    })

    /**
     * Which path served the last one-shot query (`cli.queriesViaDaemon`, on by default): the shared daemon, or in-process
     * and why. Only a daemon that was found and did not answer is worth a warning; every other in-process read is the
     * design (no daemon running, the setting off, a boot of its own).
     */
    const queriesCheck = Effect.fn('doctor queries')(function* () {
      const text = yield* fs.readFileString(path.join(config.home, ...lastQueryRouteFile)).pipe(Effect.option)

      const record = Option.flatMap(text, value => Schema.decodeUnknownOption(Schema.fromJsonString(LastQueryRoute))(value))
      if (Option.isNone(record)) return ok('queries', 'no one-shot query recorded yet')
      const { operation, route } = record.value
      const why = {
        'no-daemon': 'no shared daemon was running',
        'setting-off': 'cli.queriesViaDaemon is off',
        'other-boot': '--safe, a profile or an LKG rollback asked for a boot of its own',
        'shared-server-off': 'the shared server is off (cli.sharedServer)',
      } satisfies Record<Exclude<QueryRouteReason, 'daemon' | 'serve' | 'fallback'>, string>
      if (route === 'daemon') return ok('queries', `the last query (${operation}) was served by the shared daemon`)
      if (route === 'serve') return ok('queries', `the last query (${operation}) was served by \`notre serve\``)
      if (route === 'fallback')
        return warn(
          'queries',
          `the last query (${operation}) ran in-process: the running server did not answer`,
          '`notre server status` shows the shared daemon and `notre serve status` the web server; `notre server restart` or `notre serve --restart` replaces one.',
        )
      return ok('queries', `the last query (${operation}) ran in-process: ${why[route]}`)
    })

    // The tools this build drives on the host, each against the floor the manifest declares: a machine can be broken in a
    // way no config file explains.
    const toolsCheck = Effect.fn('doctor tools')(function* () {
      return yield* Toolchain.read({ spawner, project: config.project })
    })

    const maxLogTailChars = 64 * 1024

    const feedbackLogs = Effect.fn('doctor feedback logs')(function* () {
      const logsDirectory = path.join(config.home, 'logs')
      const listed = yield* fs.readDirectory(logsDirectory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
      const files = listed
        .filter(name => name.endsWith('.log'))
        .toSorted()
        .map(name => ({ name: `logs/${name}`, file: path.join(logsDirectory, name) }))
      const supervisor = { name: 'processes/supervisor.log', file: path.join(config.home, 'processes', 'supervisor.log') }
      if (yield* fs.exists(supervisor.file).pipe(Effect.orElseSucceed(() => false))) files.push(supervisor)
      const read = yield* Effect.forEach(files, entry =>
        Effect.gen(function* () {
          const text = yield* fs.readFileString(entry.file).pipe(Effect.option)
          if (Option.isNone(text)) return undefined
          const tail = text.value.length > maxLogTailChars ? text.value.slice(-maxLogTailChars) : text.value

          return { file: entry.name, bytes: text.value.length, truncated: tail.length < text.value.length, text: tail }
        }),
      )

      return read.filter((entry): entry is NonNullable<typeof entry> => entry !== undefined)
    })

    const feedbackBundle = Effect.fn('doctor feedback')(function* (category: string | undefined) {
      const kernel = yield* Kernel
      const now = yield* Clock.currentTimeMillis
      const [report, runtime, logs] = yield* Effect.all([kernel.invoke(installationDoctor, {}), kernel.invoke(runtimeInfo, {}), feedbackLogs()])
      const stamp = new Date(now)
        .toISOString()
        .replaceAll(':', '-')
        .replace(/\.\d{3}Z$/u, 'Z')
      const suffix = (yield* Random.nextIntBetween(0, 0xffff_ffff)).toString(16).padStart(8, '0')
      const directory = path.join(config.home, 'feedback')
      const target = path.join(directory, `notrecode-diagnostics-${stamp}-${suffix}.json`)
      const payload = {
        format: 'notrecode.feedback',
        version: 1,
        generatedAt: new Date(now).toISOString(),
        ...(category === undefined ? {} : { category }),
        notrecode: { version: notrecodeVersion, commit: globalThis.NOTRE_SOURCE_COMMIT ?? null },
        runtime,
        doctor: report,
        logs,
      }
      const text = `${JSON.stringify(payload, (_key: string, value: Schema.Json) => (typeof value === 'string' ? redactText(value).text : value), 2)}\n`
      yield* fs
        .makeDirectory(directory, { recursive: true })
        .pipe(Effect.andThen(fs.writeFileString(target, text, { mode: 0o600 })))
        .pipe(
          Effect.mapError(
            error =>
              new InstallationFeedbackFailed({
                message: `the diagnostic bundle could not be written under ${directory}: ${error.message}`,
                hint: `Check that ${config.home} is writable (the doctor's home check says why), then run /feedback again.`,
              }),
          ),
        )

      return { path: target, bytes: new TextEncoder().encode(text).length }
    })

    /**
     * The one-letter shortcuts plugins claim (`cli.aliases` on an exposure). Two plugins claiming one letter at one level
     * is kept by neither, so `notre <letter>` runs nothing; this names both and the setting that settles it, and skips a
     * clash the installation already settled. Built-in commands keep their letters, so only plugin claims are compared.
     */
    const aliasesCheck = Effect.fn('doctor aliases')(function* () {
      const kernel = yield* Kernel
      const exposures = yield* kernel.invokeEncoded('tools.exposed', {}).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(ExposureView)(encoded)),
        Effect.orElseSucceed((): ReadonlyArray<Schema.Schema.Type<typeof AliasExposure>> => []),
      )
      const wanted = exposures.flatMap(exposure => {
        const operation = exposure.operation
        const cli = exposure.cli
        if (exposure._tag !== 'Tool' || operation === undefined || cli === undefined) return []
        const at = aliasWordPath({ path: cli.path ?? operation.split('.').map(kebab), default: cli.default === true })
        return declaredAliasLetters(cli).map(letter => ({ at, letter, operation }))
      })
      // Only a letter two claims reach for can clash, and reading who serves them costs a plugin list: one claim alone
      // never pays for it, so a healthy installation answers this check from its exposures alone.
      const reached = new Map<string, number>()
      for (const claim of wanted)
        reached.set(`${aliasLevelOf(claim.at)}\u0000${claim.letter}`, (reached.get(`${aliasLevelOf(claim.at)}\u0000${claim.letter}`) ?? 0) + 1)
      if (![...reached.values()].some(count => count > 1)) return ok('aliases', 'no shortcut is claimed by two plugins')
      // Who serves each claimed operation, so a built-in command's letter ranks where the CLI ranks it. An operation no
      // plugin of this build lists is still a plugin's (a plugin the manager does not list, e.g. a profile fixture).
      const owners = yield* kernel.invokeEncoded('plugins.list', {}).pipe(
        Effect.flatMap(encoded => Schema.decodeUnknownEffect(OwnershipView)(encoded)),
        Effect.orElseSucceed((): ReadonlyArray<Schema.Schema.Type<typeof OwnershipView>[number]> => []),
      )
      const ownerOf = new Map(owners.flatMap(plugin => plugin.exposes.map(operation => [operation, plugin] as const)))
      const builtins = new Set(control.catalog.map(plugin => plugin.id))
      const claims = wanted.map(claim => {
        const owner = ownerOf.get(claim.operation)
        const builtin = owner === undefined ? builtins.has(claim.operation.split('.')[0] ?? '') : owner.kind === 'builtin'
        return { ...claim, plugin: builtin ? null : (owner?.id ?? claim.operation) }
      })
      const clashes = resolveAliasClaims(claims).clashes
      if (clashes.length === 0) return ok('aliases', 'no shortcut is claimed by two plugins')
      // A key naming the operation the letter should run settles that clash; only what is still open is a finding.
      const configured = yield* readFileSettings({ home: config.home }).pipe(
        Effect.map(settled => settled.settings.cli?.aliases ?? {}),
        Effect.orElseSucceed((): Readonly<Record<string, string | null>> => ({})),
      )

      const keyOf = (clash: (typeof clashes)[number]) => {
        const level = aliasLevelOf(clash.at.split(' ').filter(word => word.length > 0))
        return level === '' ? clash.letter : `${level}.${clash.letter}`
      }
      const open = clashes.filter(clash => configured[keyOf(clash)] === undefined)
      if (open.length === 0) return ok('aliases', `every shortcut two plugins claimed is settled by cli.aliases (${clashes.length})`)
      const first = open[0]
      const spelled = open.map(clash => `"${clash.letter}" (${clash.claims.map(claim => claim.operation).join(' and ')})`)
      return warn(
        'aliases',
        `${open.length} shortcut${open.length === 1 ? ' is' : 's are'} claimed by two plugins, so neither runs: ${spelled.join(', ')}`,
        `Give it to one of them, the letter then the operation it runs: \`notre config set cli.aliases '{"${first?.letter ?? ''}":"${first?.claims[0]?.operation ?? ''}"}'\`. Or drop the letter from one plugin.`,
      )
    })

    /**
     * Offline-first (VISION 5.11): every local command answers with no route out, so a doctor on a disconnected machine
     * says so in one row with a hint instead of parking on a socket. The probe is bounded — a lookup that outlives the
     * budget is reported as unreachable rather than waited on — and it resolves one name, the cheapest thing that breaks
     * first when a machine loses the network.
     */
    const networkCheck = Effect.fn('doctor network')(function* () {
      const unreachable = (reason: string) => ({ _tag: 'unreachable' as const, reason })
      const probed = yield* Effect.gen(function* () {
        const dns = yield* Dns.Dns
        const addresses = yield* dns.lookup(networkProbeHost)

        return { _tag: 'reachable' as const, addresses: addresses.map(NetAddress.formatIp) }
      }).pipe(
        Effect.provide(nodeDns),
        Effect.timeoutOption(networkProbeBudget),
        Effect.map(Option.match({ onNone: () => unreachable(`no resolver answer within ${networkProbeBudget}`), onSome: view => view })),
        Effect.catchCause(cause => Effect.succeed(unreachable(failureText(Cause.squash(cause))))),
      )

      if (probed._tag === 'reachable') {
        const count = probed.addresses.length
        return ok('network', `the network answers: ${networkProbeHost} resolves to ${TextKit.plural({ count: count, one: 'address', many: 'addresses' })}`)
      }
      return warn(
        'network',
        `the network is unreachable (${probed.reason}), so nothing that fetches will run; every local command still answers`,
        'Nothing to fix for local work. The commands that reach out are `notre update`, `notre setup` and `notre models catalog refresh`: check the connection and the DNS resolver when one of them is needed, then run `notre doctor` again.',
      )
    })

    /** The priority of this home's `notre serve`: a lowered one makes the whole app wait behind builds, and no restart by itself ends it. */
    const serverCheck = Effect.fn('doctor server')(function* () {
      const host = yield* Host
      const pathOf = (file: string) => path.join(config.home, 'servers', file)
      const pidIn = (file: string) => fs.readFileString(pathOf(file)).pipe(Effect.flatMap(Schema.decodeUnknownEffect(ServerPid)), Effect.option)
      const [recorded, held] = yield* Effect.all([pidIn('served.json'), pidIn('serve.lock')])
      // A pid only one of them names may belong to another program by now (`notre serve status` says so), and after a crash
      // of the machine so may one both name.
      const isServed = (pid: number) =>
        Option.isNone(spawner)
          ? host.isAlive(pid)
          : LockHolder.holds({ pid, lock: pathOf('serve.lock') }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner.value),
            )
      if (Option.isNone(recorded) || Option.isNone(held) || recorded.value.pid !== held.value.pid || !(yield* isServed(held.value.pid)))
        return ok('server', 'no `notre serve` runs for this home')
      const standing = yield* ProcessStanding.of(held.value.pid).pipe(Effect.provideService(FileSystem.FileSystem, fs))
      if (!ServerPriority.lowered(standing))
        return ok(
          'server',
          `\`notre serve\` (pid ${String(held.value.pid)}) runs${standing.niceness === undefined ? '; its priority is unknown here' : ' at normal priority'}`,
        )

      return warn(
        'server',
        `\`notre serve\` (pid ${String(held.value.pid)}) ${ServerPriority.summary(standing)}`,
        ServerPriority.hint(standing, yield* notreCommandFor({ home: config.home })),
      )
    })

    const contributions = [
      contribute(installationDoctor).impl({
        name: 'runtime',
        run: input =>
          Effect.gen(function* () {
            const limit = input.diskWarnMegabytes ?? defaultDiskWarnMegabytes
            const findings = yield* Effect.all([
              homeCheck(),
              databaseCheck(),
              serverCheck(),
              configCheck(),
              pluginsCheck(),
              trustCheck(),
              lkgCheck(),
              accountsCheck(),
              clisCheck(),
              modelCheck(),
              healthCheck(),
              diskCheck(limit),
              queriesCheck(),
              toolsCheck(),
              networkCheck(),
              aliasesCheck(),
            ])

            return { worst: worstOf(findings), findings }
          }).pipe(Effect.provideContext(services)),
      }),
      contribute(installationFeedback).impl({ name: 'bundle', run: input => feedbackBundle(input.category) }),
      contributeUi({
        plugin: 'doctor',
        entries: [
          {
            _tag: 'ComposerCommand',
            plugin: 'doctor',
            id: 'doctor.run',
            slash: 'doctor',
            title: 'Doctor',
            description: 'Check this installation and say what to fix',
            icon: 'shield',
            section: 'commands',
            run: { _tag: 'Operation', operation: 'installation.doctor', input: {} },
          },
          {
            _tag: 'ComposerCommand',
            plugin: 'doctor',
            id: 'doctor.feedback',
            slash: 'feedback',
            title: 'Feedback',
            description: 'Write a local diagnostic bundle for a report; nothing is uploaded or sent. Runs only when the person asked.',
            icon: 'shield',
            section: 'commands',
            run: { _tag: 'Operation', operation: 'installation.feedback', input: {} },
          },
        ],
      }),
    ]
    // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
    return (yield* control.active).builtin.includes('mcp') ? [...contributions, exposures] : contributions
  }),
})
