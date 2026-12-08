import { runsList } from '@maocode/runs/contracts'
import { contributeUi } from '@maocode/runtime-contracts/ui'
import { accountsPanel, accountsSettingsSection, accountStatusChips, harnessesSettingsSection, routeChip } from './ui-metadata.ts'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalModels,
  agentExternalRateLimits,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
  type ExternalModelCatalog,
  harnessVersionTargets,
} from '@maocode/agent-runtime-contracts'
import { callerRootedAtOwner, contribute, definePlugin, Kernel, KernelHandle, Verdict, whenLoaded } from '@maocode/kernel'
import { exposeTools } from '@maocode/mcp/contracts'
import { Secrets } from '@maocode/models'
import { modelsLimits, modelsList } from '@maocode/models/contracts'
import { RuntimeLocations, RuntimeProfile } from '@maocode/runtime-contracts/profile'
import { registerSecretBackend } from '@maocode/runtime-contracts/secret-backends'
import { migrate } from '@maocode/storage'
import { Clock, Config, Context, Effect, FileSystem, Layer, Option, Path, Ref, Schema, Scope } from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { accountModelsExposures, makeAccountModels, modelsCaller } from './account-models.ts'
import { type AccountsSettings, makeAccounts } from './accounts.ts'
import { accountsImportFrom } from './import-contracts.ts'
import { importFromDsh, importFromExposure } from './import-dsh.ts'
import { dshCredentialsBackend, dshLocations } from './dsh-credentials.ts'
import {
  type Account,
  accountsAdd,
  accountsAdopt,
  accountsDeclare,
  accountsDetect,
  accountsDisable,
  accountsEnable,
  accountsList,
  accountsLogin,
  accountsMarkRefused,
  accountsModels,
  accountsObserveRateLimits,
  accountsOperations,
  accountsQuota,
  accountsRank,
  accountsRefresh,
  accountsRemove,
  accountsSelect,
  accountsStatus,
  type AccountView,
  localHost,
  NoAccountAvailable,
  type Skipped,
  accountsWorking,
  AccountStoreFailure,
  accountsThread,
  AccountKind,
  accountsUseForThread,
  AccountNotFound,
} from './contracts.ts'
import {
  accountPanelOperations,
  accountsUpdate,
  accountsMove,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsRecovery,
  accountsClearRefusal,
} from './panel-contracts.ts'
import { type AccountCatalog, makeModelCuration } from './model-curation.ts'
import { type CatalogReading, type CliKind, readCatalog } from './cli-catalog.ts'
import { maintainedModelIds } from './maintained-models.ts'
import { CliRunners } from './cli-runner.ts'
import { Logins } from './detect.ts'
import { drivers } from './drivers.ts'
import { accountQuotaSource } from './quota-source.ts'
import { strictAccount, strictQuota } from './strict-quota.ts'
import { rankBy } from './strategies.ts'
import { makeProvision } from './provision.ts'
import { ProvisionCryptoLayer } from './provision-seal.ts'
import { ProvisionTransport } from './provision-transport.ts'
import {
  accountsProvisionApprove,
  accountsProvisionList,
  accountsProvisionPlan,
  accountsProvisionReceive,
  accountsProvisionRevoke,
  accountsProvisionSend,
  provisionOperations,
} from './provision-contracts.ts'
import { provisionPolicy } from './provision-policy.ts'
import { rewriteAccountIdReferences } from './account-id-sweep.ts'
import { makeProvisionStore, provisionMigrations } from './provision-store.ts'
import { makeStore, migrations } from './store.ts'
import { makeUpdatePlans, updatePlanMigrations } from './update-plans.ts'
import { subscriptionRoute } from './subscription-route.ts'
import { adoptRuntimes } from './adopt-runtimes.ts'
import { closeHarnessUpdateNotices, scheduledHarnessUpdateCheck } from './update-check.ts'
import { harnessVersions } from './version-contract.ts'
import { makeVersionInventory } from './version-inventory.ts'
import { harnessUpdate, harnessUpdateNow, harnessUpdatePlan, HarnessUpdateUnavailable } from './version-update-contract.ts'
import { makeVersionUpdate } from './version-update.ts'
import { harnessInstallContributions, harnessInstallOperations, makeHarnessInstall } from './harness-install.ts'
import {
  harnessFleetPlan,
  harnessFleetUpdate,
  harnessGrant,
  harnessGrantRevoke,
  harnessGrants,
  harnessPeerEnroll,
  harnessPeerRemove,
  harnessPeers,
  harnessReceipts,
  type MaintenanceRefused,
  type MaintenanceStoreFailure,
  maintenanceOperations,
} from './maintenance-contract.ts'
import { makeMaintenance, MaintenancePeers } from './maintenance.ts'
import { transportMaintenancePeers } from './maintenance-channel.ts'
import { localMachineId, makeMaintenanceStore, maintenanceMigrations } from './maintenance-store.ts'
import { makeReleaseTrust, releaseTrustSettings } from './release-trust.ts'
import { releasesVerify } from './release-trust-contract.ts'

import { AiAccountsOptions } from './options.ts'

export { AiAccountsOptions }

const defaultAgents = {
  'claude-code': 'claude',
  codex: 'codex',
  opencode: 'opencode',
  copilot: 'copilot',
  vibe: 'vibe',
} satisfies Record<string, Exclude<AccountKind, 'api'>>
const minute = 60_000

/**
 * The owner at this machine plans and updates without asking anyone; a remote caller needs the grant its owner issued
 * here. A refusal is reported through the operation's own error type, so the CLI, the web UI and an agent read one
 * message and one hint, and nothing is attempted.
 */
/**
 * The fleet's channel to enrolled machines: the one an installation already provides (a test, a future pairing channel),
 * else the transport every peer's own `mao serve` answers on. Provided only when absent, so a channel chosen elsewhere is
 * never overridden by this default.
 */
const withFleetChannel = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.serviceOption(MaintenancePeers), provided => (Option.isSome(provided) ? effect : Effect.provide(effect, transportMaintenancePeers)))

const grantGate = (check: Effect.Effect<void, MaintenanceRefused | MaintenanceStoreFailure>) =>
  check.pipe(Effect.mapError(error => new HarnessUpdateUnavailable({ message: error.message, hint: error.hint })))

/** The installation home this process serves (`MAOCODE_HOME`, else `$HOME/.maocode`): a rename has files to follow there. */
const installationHome = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* Config.option(Config.String('MAOCODE_HOME'))
  if (Option.isSome(home) && home.value.trim() !== '') return Option.some(path.resolve(home.value))
  return Option.map(yield* Config.option(Config.String('HOME')), found => path.join(found, '.maocode'))
})

/** The project whose `.maocode` config may name an account (`MAOCODE_PROJECT`, else the turn's `MAO_PROJECT`). */
const projectOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const configured = yield* Config.option(Config.String('MAOCODE_PROJECT'))
  const fromTurn = yield* Config.option(Config.String('MAO_PROJECT'))
  return Option.map(
    Option.orElse(configured, () => fromTurn),
    found => path.resolve(found),
  )
})

const defaultProfilesRoot = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* installationHome
  if (Option.isSome(home)) return path.join(home.value, 'ai-accounts', 'profiles')
  const user = yield* Config.String('HOME')
  return path.join(user, '.maocode', 'ai-accounts', 'profiles')
})

/**
 * Several subscription and API-key accounts per provider, each CLI account in its own profile directory, chosen per
 * turn by a strategy, with quota fallback. Subscriptions are only ever used through the provider's official CLI.
 * Setup needs `SqlClient`, `FileSystem`, `Path` and a `ChildProcessSpawner`; `Secrets` (from `@maocode/models`) is
 * optional and checks API-key accounts.
 */
export const aiAccountsPlugin = (options: AiAccountsOptions = {}) =>
  definePlugin({
    id: 'ai-accounts',
    version: '0.1.0',
    operations: [
      ...accountsOperations,
      accountsImportFrom,
      ...accountPanelOperations,
      ...provisionOperations,
      agentExternalAccount,
      agentExternalAccountFailed,
      agentExternalModels,
      agentExternalRateLimits,
      harnessVersionTargets,
      harnessVersions,
      harnessUpdatePlan,
      harnessUpdateNow,
      harnessUpdate,
      ...harnessInstallOperations,
      ...maintenanceOperations,
      releasesVerify,
    ],
    setup: Effect.gen(function* () {
      const decoded = yield* Schema.decodeUnknownEffect(AiAccountsOptions)(options)
      const inventory = yield* makeVersionInventory(decoded)
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'ai-accounts', migrations: [...migrations, ...updatePlanMigrations, ...maintenanceMigrations, ...provisionMigrations] })
      // A one-time id rename (`010-ai-accounts-slugs`) leaves references behind in other plugins' rows and in the config
      // files; this pass follows them, then clears the mapping. A boot with nothing to rename reads one table name.
      const locations = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeLocations))
      yield* rewriteAccountIdReferences({
        home: locations?.home ?? Option.getOrNull(yield* installationHome),
        project: locations?.project ?? Option.getOrNull(yield* projectOf),
      })
      const store = makeStore(sql)
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const maintenance = makeMaintenance({
        store: makeMaintenanceStore(sql),
        machineId: decoded.machineId ?? (yield* localMachineId({ fs, path })),
        planTtlMs: decoded.updatePlanTtlMs ?? 10 * minute,
      })
      const releaseTrust = makeReleaseTrust({
        fs,
        path,
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        settings: releaseTrustSettings(decoded.releaseTrust),
        timeoutMs: decoded.releaseTrustTimeoutMs ?? 30_000,
      })
      const update = makeVersionUpdate({
        inventory,
        plans: makeUpdatePlans(sql),
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        fs,
        path,
        managerTimeoutMs: decoded.managerTimeoutMs ?? 10 * minute,
        planTtlMs: decoded.updatePlanTtlMs ?? 10 * minute,
        nixFlake: decoded.nixFlake,
      })
      // Installing a CLI maocode is missing is its own seam: the plan names the vendor's documented step, the install
      // runs it once after one approval, and the CLI signs in itself afterwards.
      const install = yield* makeHarnessInstall()
      // The accounts the active user profile declares: references only, reconciled into this store on first use.
      const profile = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeProfile))
      const settings: AccountsSettings = {
        profilesRoot: decoded.profilesRoot ?? (yield* defaultProfilesRoot),
        strategy: decoded.strategy ?? 'priority',
        statusTtlMs: decoded.statusTtlMs ?? 5 * minute,
        quotaTtlMs: decoded.quotaTtlMs ?? 5 * minute,
        exhaustedCooldownMs: decoded.exhaustedCooldownMs ?? 15 * minute,
        probeOnSelect: decoded.probeOnSelect ?? true,
        probeDeadline: decoded.probeDeadlineMs ?? 2_000,
        probeTimeout: decoded.probeTimeoutMs ?? 5_000,
        cliTimeout: decoded.cliTimeoutMs ?? 20_000,
        loginTimeout: decoded.loginTimeoutMs ?? 15 * minute,
        cli: decoded.cli ?? {},
        vibeAppServer: decoded.vibeAppServer,
        defaultProfiles: yield* Logins.defaults(yield* Path.Path),
        declarations: profile?.accounts ?? [],
      }
      const accounts = makeAccounts({
        store,
        settings,
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        fs: yield* FileSystem.FileSystem,
        path: yield* Path.Path,
        secrets: yield* Effect.serviceOption(Secrets),
        http: yield* Effect.serviceOption(HttpClient.HttpClient),
        scope: yield* Scope.Scope,
      })
      // One enabled account's model catalogue, read by its own CLI inside its profile: the same environment selection and
      // configured binary the status and quota reads use, bounded like them.
      const models = makeAccountModels({
        store,
        spawner: yield* ChildProcessSpawner.ChildProcessSpawner,
        environmentOf: accounts.environmentOf,
        cli: settings.cli.opencode,
        timeout: decoded.probeTimeoutMs ?? 5_000,
      })
      // Provisioning seals with these, built once here so a receipt digest and a derived key are the same on every run of
      // this process. The transport is a different plugin's: without one `accounts.provision.send` refuses and the
      // approval stands.
      const crypto = yield* Layer.build(Layer.mergeAll(Digest.layerWebCrypto, SecureRandom.layerWebCrypto, ProvisionCryptoLayer))
      const provision = makeProvision({
        store: makeProvisionStore(sql),
        accounts: store,
        policy: provisionPolicy,
        random: Context.get(crypto, SecureRandom.SecureRandom),
        digest: Context.get(crypto, Digest.Digest),
        secrets: yield* Effect.serviceOption(Secrets),
        transport: yield* Effect.serviceOption(ProvisionTransport),
        crypto,
        now: Clock.currentTimeMillis,
      })
      if (decoded.refreshIntervalMs !== undefined) {
        const every = decoded.refreshIntervalMs
        const refreshRemote = decoded.refreshRemote === true
        const handle = yield* KernelHandle
        // This machine first, alone unless the installation opted in: a remote read spends that worker's time and needs
        // it connected, so it never happens behind the owner's back.
        const sweep = Effect.gen(function* () {
          const kernel = yield* handle.ready
          yield* kernel.invoke(accountsRefresh, { host: localHost })
          if (!refreshRemote) return
          const listed = yield* kernel.invoke(accountsList, {})
          const hosts = [...new Set(listed.map(view => view.account.host).filter(host => host !== localHost))]
          yield* Effect.forEach(
            hosts,
            host =>
              kernel
                .invoke(accountsRefresh, { host })
                .pipe(Effect.catchCause(cause => Effect.logWarning('background refresh of a remote host failed; the next sweep retries', { host, cause }))),
            { concurrency: 2, discard: true },
          )
        }).pipe(Effect.catchCause(cause => Effect.logWarning('background account refresh failed; the next one retries', { cause })))
        // Sleep first: a boot never pays for process starts.
        yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(every), sweep)))
      }
      if (decoded.updateCheckIntervalMs !== undefined) {
        const every = decoded.updateCheckIntervalMs
        const handle = yield* KernelHandle
        // Ready first: the check reads this plugin's own plan, and a pass that ran before it registered would find none.
        const look = Effect.flatMap(handle.ready, kernel => Effect.provideService(scheduledHarnessUpdateCheck, Kernel, kernel))
        // Sleep first, like the account sweep: a boot never pays for registry requests and version probes.
        yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(every), look)))
      }
      const agents: Readonly<Record<string, CliKind>> = decoded.agents ?? defaultAgents
      const remoteTurns = decoded.remoteTurns ?? false

      /**
       * The first read of the store reconciles what the active profile declares, once per process: `mao accounts list`,
       * doctor and a turn then see the person's own ids. Idempotent; a declaration that cannot be honoured stays
       * reported by `accounts.declare` and doctor instead of failing the read.
       */
      const reconciled = Ref.makeUnsafe(false)
      const reconciling: Effect.Effect<void, never, Kernel> = Ref.get(reconciled).pipe(
        Effect.flatMap(done =>
          done || settings.declarations.length === 0
            ? Effect.void
            : Ref.set(reconciled, true).pipe(
                Effect.andThen(accounts.declare({})),
                Effect.tap(result =>
                  result.manual.length === 0
                    ? Effect.void
                    : Effect.logWarning('some accounts the active profile declares need a person to add them', {
                        manual: result.manual.map(each => each.command),
                      }),
                ),
                Effect.catchCause(cause =>
                  Effect.logWarning('the accounts this profile declares could not be reconciled; `mao accounts declare` retries', { cause }),
                ),
                Effect.asVoid,
              ),
        ),
      )

      /** The lease that selects one profile: `local` here, or the worker whose copy of the workspace holds it. */
      const leaseFor = (account: Account, host: string): ExternalAccountLease =>
        host === localHost
          ? { account: account.id, environment: accounts.leaseEnvironmentOf(account) }
          : { account: account.id, environment: accounts.leaseEnvironmentOf(account), host }

      interface StrictLeaseInput {
        readonly threadId: string
        readonly exclude: ReadonlyArray<string>
        readonly requiredAccount?: string | undefined
        /** The Vibe login the turn runs (`agent-runtimes.auth`): `oidc` is proven only by that sign-in's own reading. */
        readonly vibeAuth?: 'oidc' | 'cli' | undefined
      }

      /** The hosts a strict lease may use: this machine, then the workers holding an account of this kind (opt-in). */
      const strictHosts = (kind: CliKind) =>
        Effect.gen(function* () {
          if (remoteTurns !== true) return [localHost]
          const stored = yield* store.list({ kind })
          return [localHost, ...new Set(stored.map(entry => entry.account.host).filter(host => host !== localHost))]
        })

      /** What a strict refusal says: every account it skipped, and the one reset a caller may wait for. */
      const strictRefusal = (
        agent: string,
        kind: CliKind,
        skipped: ReadonlyArray<Skipped>,
        resetAt: number | null,
        elsewhere: ReadonlyArray<string>,
        signInHint?: string | undefined,
      ) => {
        /** The way out: the confirmed reset first, then the sign-in the turn itself needed, then the host it lives on. */
        const hintOf = () => {
          if (resetAt !== null)
            return `Every otherwise eligible ${kind} account is spent; the earliest resets at ${new Date(resetAt).toISOString()}. Wait for it, or add another account with accounts.add.`
          if (signInHint !== undefined) return signInHint
          if (elsewhere.length > 0)
            return `Its profile lives on ${elsewhere.join(', ')}, and turns on workers are off: set this plugin's remoteTurns option, or add a local account with accounts.add.`
          return `Add a ${kind} account (accounts.add), sign it in (accounts.login), enable it (accounts.enable), then read it once (accounts.quota) and retry.`
        }
        const refused = {
          agent,
          message: `no ${kind} account can take a strict ${agent} turn: ${skipped.length === 0 ? 'there is none' : skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}`,
          hint: hintOf(),
        }
        // Only a confirmed finite quota hold names a reset: every other refusal omits the field rather than sending null.
        return resetAt === null ? new ExternalAccountUnavailable(refused) : new ExternalAccountUnavailable({ ...refused, resetAt })
      }

      type StrictAnswer =
        | { readonly _tag: 'Lease'; readonly lease: ExternalAccountLease }
        | { readonly _tag: 'None'; readonly skipped: ReadonlyArray<Skipped>; readonly resetAt: number | null; readonly signInHint?: string | undefined }

      const noStrictAnswer = (skipped: ReadonlyArray<Skipped>, resetAt: number | null, signInHint?: string | undefined): StrictAnswer => ({
        _tag: 'None',
        skipped,
        resetAt,
        signInHint,
      })

      /**
       * One host's strict answer. The readings that are stale here are re-read through the official CLIs first (bounded,
       * and only for this kind and host); what a read could not refresh stays as recorded and is refused below rather
       * than trusted. Only the eligible accounts reach `accounts.select`, and the account it returns is checked again
       * before it becomes a lease.
       */
      const strictAt = (agent: string, kind: CliKind, host: string, input: StrictLeaseInput) =>
        Effect.gen(function* () {
          // Bounded: past the probe deadline the recorded readings decide, so a slow CLI never holds the lease.
          yield* accounts.refresh({ kind, host }).pipe(Effect.timeoutOption(settings.probeDeadline), Effect.ignore)
          const views = yield* accounts.list({ kind, host })
          const now = yield* Clock.currentTimeMillis
          const readings = views.map(view => ({ view, now, quotaTtlMs: settings.quotaTtlMs, vibeAuth: input.vibeAuth }))
          const verdict = strictQuota(readings)
          /** The others are what `select` must not pick: a strategy never sees them as candidates. */
          const excluding = (allowed: ReadonlyArray<string>) => [
            ...new Set([...input.exclude, ...views.map(view => view.account.id).filter(id => !allowed.includes(id))]),
          ]
          /** Rank the one candidate set and keep the reasons a refusal lists: a strict turn never hides its answer. */
          const choose = (allowed: ReadonlyArray<string>): Effect.Effect<StrictAnswer, ExternalAccountUnavailable, Kernel> =>
            accounts.select({ kind, host, thread: input.threadId, exclude: excluding(allowed) }).pipe(
              Effect.map((selection): StrictAnswer => ({ _tag: 'Lease', lease: leaseFor(selection.account, host) })),
              Effect.catch(error =>
                error._tag === 'NoAccountAvailable'
                  ? Effect.succeed(noStrictAnswer(error.skipped, null))
                  : Effect.fail(
                      new ExternalAccountUnavailable({
                        agent,
                        message: `could not rank the ${kind} accounts: ${error.message === '' ? error._tag : error.message}`,
                        hint: error.hint ?? 'Fix the routing settings (the accounts.select strategy) or the accounts table, then retry.',
                      }),
                    ),
              ),
            )
          const confirm = (answer: StrictAnswer) =>
            Effect.gen(function* () {
              if (answer._tag === 'None') return answer
              const again = (yield* accounts.list({ kind, host })).find(view => view.account.id === answer.lease.account)
              const checked =
                again === undefined
                  ? null
                  : strictAccount({ view: again, now: yield* Clock.currentTimeMillis, quotaTtlMs: settings.quotaTtlMs, vibeAuth: input.vibeAuth })
              if (checked === null) return noStrictAnswer(verdict.skipped, null, verdict.hint ?? undefined)
              if (checked._tag === 'Held') return noStrictAnswer([{ account: checked.id, reason: checked.reason }], checked.resetAt)
              if (checked._tag === 'Ineligible') return noStrictAnswer([checked.skipped], null, checked.hint)
              if (checked.quota === 'unreported') return { ...answer, lease: { ...answer.lease, quota: checked.quota } }
              return answer
            })
          const required = input.requiredAccount
          if (required !== undefined) {
            const wanted = readings.find(reading => reading.view.account.id === required)
            // An id this host does not hold is answered by the caller, which knows the kind and the host it lives on.
            if (wanted === undefined) return noStrictAnswer([], null)
            const state = strictAccount(wanted)
            if (state._tag === 'Held') return noStrictAnswer([{ account: required, reason: state.reason }], state.resetAt)
            if (state._tag === 'Ineligible') return noStrictAnswer([state.skipped], null, state.hint)
            const answer = yield* choose([required])
            if (answer._tag === 'None') return answer
            // The ranking may not hand back another account: a required account is leased as itself or not at all.
            return answer.lease.account === required
              ? yield* confirm(answer)
              : noStrictAnswer([{ account: required, reason: 'the ranking returned another account' }], null)
          }
          if (verdict.eligible.length === 0) return noStrictAnswer(verdict.skipped, verdict.resetAt, verdict.hint ?? undefined)
          const answer = yield* choose(verdict.eligible)
          if (answer._tag === 'None') return noStrictAnswer([...verdict.skipped, ...answer.skipped], verdict.resetAt)
          return yield* confirm(answer)
        })

      /**
       * A strict lease: no ambient login, no paid overage, and no failed quota read. A signed-in CLI that cannot report quota is explicit.
       * An exact `requiredAccount` is answered as itself, or refused with the reason and its own reset.
       */
      const strictLease = (agent: string, kind: CliKind, input: StrictLeaseInput) =>
        Effect.gen(function* () {
          const refuse = (skipped: ReadonlyArray<Skipped>, resetAt: number | null, elsewhere: ReadonlyArray<string> = [], signInHint?: string | undefined) =>
            Effect.fail(strictRefusal(agent, kind, skipped, resetAt, elsewhere, signInHint))
          const required = input.requiredAccount
          if (required !== undefined) {
            const entry = (yield* store.list({})).find(stored => stored.account.id === required)
            if (entry === undefined) return yield* refuse([{ account: required, reason: 'no such account; list them with accounts.list' }], null)
            if (entry.account.kind !== kind)
              return yield* refuse([{ account: required, reason: `it is a ${entry.account.kind} account, and ${agent} runs a ${kind} CLI` }], null)
            if (entry.account.host !== localHost && remoteTurns !== true)
              return yield* refuse([{ account: required, reason: `its profile lives on ${entry.account.host}, and turns on workers are off` }], null, [
                entry.account.host,
              ])
            const answer = yield* strictAt(agent, kind, entry.account.host, input)
            return answer._tag === 'Lease' ? answer.lease : yield* refuse(answer.skipped, answer.resetAt, [], answer.signInHint)
          }
          const hosts = yield* strictHosts(kind)
          const skipped: Array<Skipped> = []
          const holds: Array<number> = []
          /** The way out a skipped account's own sign-in needs: the first one names a step the caller can take. */
          let signInHint: string | undefined
          // Sequential and early-exit on purpose: the first host with an eligible account answers the turn.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const host of hosts) {
            const answer = yield* strictAt(agent, kind, host, input)
            if (answer._tag === 'Lease') return answer.lease
            skipped.push(...answer.skipped)
            if (answer.resetAt !== null) holds.push(answer.resetAt)
            if (signInHint === undefined) signInHint = answer.signInHint
          }
          const elsewhere =
            remoteTurns === true ? [] : [...new Set((yield* store.list({ kind })).map(stored => stored.account.host))].filter(host => host !== localHost)
          return yield* refuse(skipped, holds.length === 0 ? null : Math.min(...holds), elsewhere, signInHint)
        })

      const strategies = [
        contribute(harnessVersionTargets).impl({ name: 'runtime-targets', run: () => Effect.succeed([]) }),
        contribute(harnessVersions).impl({ name: 'local-inventory', run: input => inventory.read({ refresh: input.refresh }) }),
        // A remote caller reads a plan and runs an update only under a grant this machine's owner issued, checked against
        // the transport's authenticated identity, never against a field of the input. A refusal is reported through the
        // operation's own error type, so every channel renders the same message and hint.
        contribute(harnessUpdatePlan).impl({
          name: 'local-installer',
          run: input => grantGate(maintenance.requireGrant({ providers: input.providers })).pipe(Effect.andThen(update.plan(input))),
        }),
        contribute(harnessUpdateNow).impl({
          name: 'local-installer',
          run: input =>
            grantGate(maintenance.requireGrant({ providers: input.providers })).pipe(
              Effect.andThen(update.updateNow(input)),
              Effect.tap(closeHarnessUpdateNotices),
            ),
        }),
        contribute(harnessUpdate).impl({
          name: 'local-installer',
          run: input =>
            grantGate(maintenance.requireGrant({ providers: input.providers })).pipe(Effect.andThen(update.run(input)), Effect.tap(closeHarnessUpdateNotices)),
        }),
        contribute(harnessGrants).impl({ name: 'sqlite', run: () => maintenance.grants() }),
        contribute(harnessGrant).impl({
          name: 'sqlite',
          run: input => maintenance.requireOwner().pipe(Effect.andThen(maintenance.issueGrant(input))),
        }),
        contribute(harnessGrantRevoke).impl({
          name: 'sqlite',
          run: input => maintenance.requireOwner().pipe(Effect.andThen(maintenance.revokeGrant(input.grantId))),
        }),
        contribute(harnessPeers).impl({ name: 'sqlite', run: () => maintenance.peers() }),
        contribute(harnessPeerEnroll).impl({
          name: 'sqlite',
          run: input => maintenance.requireOwner().pipe(Effect.andThen(maintenance.enrollPeer(input))),
        }),
        contribute(harnessPeerRemove).impl({
          name: 'sqlite',
          run: input => maintenance.requireOwner().pipe(Effect.andThen(maintenance.removePeer(input.peerId)), Effect.as({ removed: true })),
        }),
        contribute(harnessReceipts).impl({ name: 'sqlite', run: input => maintenance.receiptsOf(input.limit) }),
        contribute(harnessFleetPlan).impl({ name: 'peers', run: input => withFleetChannel(maintenance.fleetPlan(input)) }),
        contribute(harnessFleetUpdate).impl({
          name: 'peers',
          run: input => withFleetChannel(maintenance.fleetUpdate({ planId: input.planId, peers: input.peers })),
        }),
        contribute(releasesVerify).impl({ name: 'sha256-sum', run: input => releaseTrust.verify(input) }),
        contribute(accountsRank).impl({ name: 'priority', match: { keys: ['priority'] }, run: input => Effect.succeed(rankBy.priority(input.candidates)) }),
        contribute(accountsRank).impl({
          name: 'most-remaining',
          match: { keys: ['most-remaining'] },
          run: input => Effect.succeed(rankBy.mostRemaining(input.candidates)),
        }),
        contribute(accountsRank).impl({
          name: 'round-robin',
          match: { keys: ['round-robin'] },
          run: input => Effect.succeed(rankBy.roundRobin(input.candidates)),
        }),
        contribute(accountsRank).impl({
          name: 'sticky',
          match: { keys: ['sticky'] },
          run: input =>
            Effect.map(input.thread === null ? Effect.succeed(null) : store.sticky(input.thread, input.kind), pinned =>
              rankBy.sticky(input.candidates, pinned),
            ),
        }),
      ]

      /**
       * Each CLI profile's model catalog, recorded with the time it was read. Only `agents.list { includeModels: true }`
       * (through `agent.external.models`) starts a read; a turn's lease filter reads this record and never starts a
       * process, so routing stays off the discovery path and an idle CLI is never spawned behind a turn.
       */
      const catalogs = yield* Ref.make<Readonly<Record<string, { readonly reading: CatalogReading; readonly at: number }>>>({})
      const catalogTtl = decoded.catalogTtlMs ?? 10 * minute
      const catalogTimeout = decoded.catalogTimeoutMs ?? 5_000
      const localRunner = CliRunners.local(yield* ChildProcessSpawner.ChildProcessSpawner)
      /** The CLI to ask for a kind's catalog: the plugin's override, else the driver's own CLI. */
      const cliOf = (kind: CliKind) => {
        const override = decoded.cli?.[kind]
        return {
          binary: override?.binary ?? drivers[kind].binary,
          args: override?.args ?? [],
          // Every kind offers the ids this plugin keeps for it before anyone reads its CLI, so a fresh installation always has
          // models to pick; `cli.<kind>.models` replaces the list whole, and either stays `configured` until a read answers.
          configured: override?.models ?? maintainedModelIds[kind],
        }
      }
      const isCliKind = (kind: AccountKind): kind is CliKind => kind !== 'api'
      /**
       * One profile's catalog, re-read when its record is older than the TTL. A profile that lives on a worker is not
       * read here: a remote read would spend that machine's time without the owner asking.
       */
      const catalogOf = (account: Account, read = true): Effect.Effect<CatalogReading, never, Kernel> =>
        Effect.gen(function* () {
          if (!isCliKind(account.kind) || account.profileDir === null || account.host !== localHost)
            return { ids: [], state: 'unavailable', detail: 'this account has no local CLI profile to read a catalog from' }
          const kind = account.kind
          const key = `${kind}:${account.id}`
          const recorded = (yield* Ref.get(catalogs))[key]
          const now = yield* Clock.currentTimeMillis
          if (recorded !== undefined && now - recorded.at < catalogTtl) return recorded.reading
          // Listing models never starts a CLI (owner round 37): the last reading, however old, else nothing yet.
          if (!read) {
            const configured = cliOf(kind).configured
            return (
              recorded?.reading ??
              (configured.length === 0
                ? { ids: [], state: 'unavailable', detail: `${kind} models not read yet: AI accounts reads them.` }
                : { ids: configured, state: 'configured', detail: `${kind} models: the ${configured.length} id(s) AI accounts keeps, until its CLI is read.` })
            )
          }
          const cli = cliOf(kind)
          const reading = yield* readCatalog({
            kind,
            binary: cli.binary,
            args: cli.args,
            configured: cli.configured,
            environment: accounts.environmentOf(account),
            runner: localRunner,
            timeout: catalogTimeout,
          })
          yield* Ref.update(catalogs, current => ({ ...current, [key]: { reading, at: now } }))
          return reading
        })
      /**
       * The prefix the model catalog files a CLI's models under, so `models.limits` can name their windows (`gpt-6-luna`
       * → `openai/gpt-6-luna`); OpenCode's ids carry their own provider, Copilot's catalog names no single one.
       */
      const catalogPrefix = {
        codex: 'openai',
        claude: 'anthropic',
        vibe: 'mistral',
        opencode: '',
        copilot: null,
        api: '',
      } satisfies Readonly<Record<AccountKind, string | null>>
      /** Whether `id` is an operation of this kernel: the models plugin is optional next to ai-accounts. */
      const hasOperation = (id: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          return Option.isSome(yield* Effect.option(kernel.operation(id)))
        })
      const windowOf = (account: Account, id: string): Effect.Effect<number | null, never, Kernel> => {
        const prefix = catalogPrefix[account.kind]
        if (prefix === null) return Effect.succeed(null)
        return Effect.gen(function* () {
          const kernel = yield* Kernel
          return yield* kernel.invoke(modelsLimits, { model: prefix === '' ? id : `${prefix}/${id}` }).pipe(
            Effect.map(limits => limits?.contextWindow ?? null),
            Effect.orElseSucceed(() => null),
          )
        })
      }
      /** One account's model list for the AI accounts panel: its CLI's catalog, or models.list for an API key's provider. */
      const curationCatalog = (account: Account): Effect.Effect<AccountCatalog, never, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const limitsKnown = yield* hasOperation(modelsLimits.id)
          if (account.kind === 'api') {
            if (!(yield* hasOperation(modelsList.id)) || account.provider === null)
              return { models: [], state: 'unavailable', detail: 'No models plugin lists this provider.' }
            const listed = yield* kernel.invoke(modelsList, { provider: account.provider }).pipe(Effect.orElseSucceed(() => []))
            return {
              models: listed.map(model => ({ id: model.id, contextWindow: model.contextWindow ?? null })),
              state: 'discovered',
              detail: `${listed.length} models from ${account.provider}.`,
            }
          }
          const reading = yield* catalogOf(account)
          const models = yield* Effect.forEach(
            reading.ids,
            id => Effect.map(limitsKnown ? windowOf(account, id) : Effect.succeed(null), contextWindow => ({ id, contextWindow })),
            { concurrency: 8 },
          )
          return { models, state: reading.state, detail: reading.detail }
        })
      const curation = makeModelCuration({ store, catalogOf: curationCatalog })
      /** A catalog nobody could read: the agent's row stays, with the reason and no invented ids. */
      const noCatalog = (detail: string): ExternalModelCatalog => ({ choices: [], state: 'unavailable', detail })
      /** Whether a recorded reading says who can run a model: a read that listed nothing is not evidence either way. */
      const usable = (view: AccountView) => view.account.enabled && view.auth?.state !== 'unauthenticated' && (view.quota === null || !view.quota.exhausted)
      /**
       * The catalog of one external agent: every enabled profile of the kind it runs as, merged by model id. A read that
       * listed nothing contributes nothing: the merged state says how far the read got, so a picker never calls a
       * configured id discovered.
       */
      const catalogFor = (agent: string, start: boolean): Effect.Effect<ExternalModelCatalog, never, Kernel> =>
        Effect.gen(function* () {
          const kind = agents[agent]
          if (kind === undefined) return noCatalog(`${agent} runs no subscription CLI, so it has no model catalog.`)
          const views = (yield* accounts.list({ kind, host: localHost })).filter(view => view.account.enabled)
          if (views.length === 0)
            return noCatalog(`No enabled ${kind} account: add one (accounts.add), sign it in (accounts.login), then enable it (accounts.enable).`)
          const read = yield* Effect.forEach(
            views,
            view =>
              Effect.all({ reading: catalogOf(view.account, start), hidden: curation.hiddenOf(view.account.id) }).pipe(
                Effect.map(found => ({ view, reading: found.reading, hidden: new Set(found.hidden) })),
              ),
            { concurrency: 'unbounded' },
          )
          const merged = new Map<string, { source: 'discovered' | 'configured'; accounts: Array<string>; available: boolean }>()
          // A model the account's own settings hide (the AI accounts panel's Show model) is not offered through it.
          for (const { view, reading, hidden } of read)
            for (const id of reading.ids.filter(candidate => !hidden.has(candidate))) {
              const known = merged.get(id) ?? {
                source: reading.state === 'discovered' ? ('discovered' as const) : ('configured' as const),
                accounts: [],
                available: false,
              }
              merged.set(id, {
                source: known.source === 'discovered' || reading.state === 'discovered' ? 'discovered' : 'configured',
                accounts: [...known.accounts, view.account.id],
                available: known.available || usable(view),
              })
            }
          const states = read.map(entry => entry.reading.state)
          const state: ExternalModelCatalog['state'] = states.includes('discovered')
            ? 'discovered'
            : states.includes('configured')
              ? 'configured'
              : 'unavailable'
          const details = [...new Set(read.map(entry => entry.reading.detail))]
          return {
            choices: [...merged].map(([id, choice]) => ({ id, ...choice })),
            state,
            detail: details.slice(0, 2).join(' '),
          }
        }).pipe(
          // A store that cannot be read leaves the catalog unknown instead of failing `agents.list`: a picker then shows
          // the agent's own row, and the account commands report the store's own failure.
          Effect.catch(error => Effect.succeed(noCatalog(error.message))),
        )
      /**
       * A subscription login is the owner's: only a caller rooted at the owner leases one (the person at the keyboard, the
       * owner's session, or a trigger, agent or task they started). A turn a grant started keeps API keys and free routes.
       */
      const ownerSubscription = Effect.map(callerRootedAtOwner, owner =>
        owner
          ? Verdict.allow
          : Verdict.deny(
              "a subscription account is the owner's: only the installation owner, or a trigger, agent or task the owner started, may lease one; a paired device, token, guest or other installation runs on an API key instead (`mao accounts add --kind api`)",
            ),
      )
      const agentIntegration = Object.entries(agents).flatMap(([agent, kind]) => [
        contribute(agentExternalAccount).impl({
          name: `account-${agent}`,
          match: { keys: [agent] },
          run: input =>
            Effect.gen(function* () {
              // A strict caller froze its quota: an account whose own reading proves headroom, or a refusal naming the
              // reset that makes one ready. Never the ambient login, which would spend a quota nobody checked.
              if (input.strictQuota === true)
                return yield* strictLease(agent, kind, {
                  threadId: input.threadId,
                  exclude: input.exclude,
                  requiredAccount: input.requiredAccount,
                  vibeAuth: input.vibeAuth,
                })
              const configured = yield* store.list({ kind, host: localHost })
              // No local account of that kind: the CLI keeps its own default login, as without this plugin (a remote one
              // only when the installation opted in, since the turn then runs on that worker).
              if (configured.length === 0 && remoteTurns !== true) return { account: null, environment: {} }
              /**
               * A turn that asks for a model only lands on a profile whose recorded catalog lists it: a positive snapshot
               * from an earlier `agents.list { includeModels: true }`, never a read here. A profile nobody has read stays
               * eligible, so an unread account is never silently dropped for a model nobody checked.
               */
              const unlisted =
                input.model === undefined
                  ? []
                  : Object.entries(yield* Ref.get(catalogs))
                      // Only a reading the CLI itself answered can drop a profile: a declared list (`cli.<kind>.models`, or
                      // the aliases a CLI documents) says what an installation can name, not what a profile cannot run, and
                      // an alias never matches an exact id (`opus` against `claude-opus-4-1`).
                      .filter(
                        ([key, entry]) =>
                          entry.reading.state === 'discovered' &&
                          key.startsWith(`${kind}:`) &&
                          entry.reading.ids.length > 0 &&
                          !entry.reading.ids.includes(input.model ?? ''),
                      )
                      .map(([key]) => key.slice(kind.length + 1))
              const excluded = [...new Set([...input.exclude, ...unlisted])]
              /** The lease for `host`, which is `local` here or the worker whose CLI profile the account uses. */
              const leaseAt = (host: string) =>
                accounts.select({ kind, host, thread: input.threadId, exclude: excluded }).pipe(
                  Effect.map((selection): ExternalAccountLease => leaseFor(selection.account, host)),
                  Effect.result,
                )
              const local = yield* leaseAt(localHost)
              if (local._tag === 'Success') return local.success
              if (remoteTurns !== true || local.failure._tag !== 'NoAccountAvailable') return yield* local.failure
              // The local profiles are spent or signed out: try the workers holding one, in account order, and keep the
              // first answer. Their refusals are collected too, so the failure names every account that was skipped.
              const hosts = [...new Set((yield* store.list({ kind })).map(stored => stored.account.host))].filter(host => host !== localHost)
              const skipped: Array<Skipped> = [...local.failure.skipped]
              // Sequential and early-exit on purpose: the first worker with a usable account answers, and no later host's
              // rounds are recorded for a turn it does not run.
              // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
              for (const host of hosts) {
                const attempt = yield* leaseAt(host)
                if (attempt._tag === 'Success') return attempt.success
                if (attempt.failure._tag === 'NoAccountAvailable') skipped.push(...attempt.failure.skipped)
              }
              return yield* new NoAccountAvailable({
                kind,
                skipped,
                // Nothing to sign in or enable: the way out is adding an account, the local hint already says where.
                hint:
                  skipped.length === 0
                    ? local.failure.hint
                    : 'Sign the skipped accounts in (accounts.login), enable one (accounts.enable), wait for a reset, or add another account.',
              })
            }).pipe(
              Effect.catchTags({
                NoAccountAvailable: error =>
                  Effect.fail(
                    new ExternalAccountUnavailable({
                      agent,
                      message: `no ${kind} account can run ${agent}: ${error.skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}`,
                      hint: error.hint,
                    }),
                  ),
                AccountStoreFailure: error => Effect.fail(new ExternalAccountUnavailable({ agent, message: error.message, hint: error.hint })),
                InvalidAccount: error => Effect.fail(new ExternalAccountUnavailable({ agent, message: error.message, hint: error.hint })),
              }),
            ),
        }),
        contribute(agentExternalModels).impl({ name: `models-${agent}`, match: { keys: [agent] }, run: input => catalogFor(agent, input.read === true) }),
        contribute(agentExternalRateLimits).impl({
          name: `account-rate-limits-${agent}`,
          match: { keys: [agent] },
          run: input =>
            accounts.observeRateLimits({ account: input.account, windows: input.windows }).pipe(
              Effect.as({}),
              Effect.catch(error =>
                Effect.as(
                  Effect.logWarning('could not record the rate limits a turn reported; routing keeps the last reading', {
                    account: input.account,
                    error: error._tag,
                  }),
                  {},
                ),
              ),
            ),
        }),
        contribute(agentExternalAccountFailed).impl({
          name: `account-failed-${agent}`,
          match: { keys: [agent] },
          run: input =>
            accounts.markRefused({ account: input.account, refusal: input.reason, message: input.message.slice(0, 500) }).pipe(
              Effect.as({ retry: true }),
              Effect.catch(error =>
                Effect.as(Effect.logWarning('could not record the refused account; not retrying another one', { account: input.account, error: error._tag }), {
                  retry: false,
                }),
              ),
            ),
        }),
      ])

      // An external agent no `agents` entry maps (a custom `externalAgentPlugin`) keeps its CLI's own login, as
      // without this plugin; the keyed impls above win for the mapped ones (normal beats default strength).
      // An agent this plugin's `agents` option does not map has no CLI profile to read: an empty catalog, so a picker
      // shows the agent's own row and no invented model beside it.
      const unmappedModels = contribute(agentExternalModels).impl({
        name: 'models-unmapped',
        strength: 'default',
        run: () => Effect.succeed({ choices: [], state: 'unavailable' as const, detail: 'this agent runs no subscription CLI account.' }),
      })
      const unmapped = contribute(agentExternalAccount).impl({
        name: 'account-unmapped',
        strength: 'default',
        run: input =>
          // Strict quota has no account to prove headroom here, and the CLI's own login is exactly what it forbids.
          input.strictQuota === true
            ? Effect.fail(
                new ExternalAccountUnavailable({
                  agent: input.agent,
                  message: `${input.agent} maps to no subscription CLI account of this plugin, so a strict quota turn has nothing to lease.`,
                  hint: "Map the agent to one of this plugin's agents (claude-code, codex, opencode, copilot, vibe) in its agents option, or turn strict quota off for this turn.",
                }),
              )
            : Effect.succeed({ account: null, environment: {} }),
      })

      // The keys DSH saved, read at call time for a `secret:NAME` nothing else holds (an account imported from DSH).
      const dshCredentials = decoded.dshCredentials === false ? undefined : Option.getOrUndefined(yield* dshLocations)
      return [
        // The status bar's account chips: a kernel without the layout plugin skips them (`contributeUi` is guarded).
        contributeUi({ plugin: 'ai-accounts', entries: [accountStatusChips, routeChip, accountsPanel, accountsSettingsSection, harnessesSettingsSection] }),
        unmapped,
        unmappedModels,
        contribute(accountsList).impl({ name: 'sqlite', run: input => reconciling.pipe(Effect.andThen(accounts.list(input))) }),
        contribute(accountsThread).impl({
          name: 'sqlite',
          run: input =>
            store.routedFor(input.thread).pipe(
              Effect.map(rows => ({
                accounts: rows.flatMap(row =>
                  Schema.is(AccountKind)(row.kind) ? [{ kind: row.kind, account: row.account_id, pinned: row.pinned === 1 }] : [],
                ),
              })),
            ),
        }),
        contribute(accountsUseForThread).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const found = yield* store.get(input.account)
              if (Option.isNone(found)) return yield* new AccountNotFound({ account: input.account, hint: 'Pick an account `mao accounts list` prints.' })
              const kind = found.value.account.kind
              yield* store.pin(input.thread, kind, input.release === true ? null : input.account)
              return { thread: input.thread, kind, account: input.account, pinned: input.release !== true }
            }),
        }),
        contribute(accountsWorking).impl({
          name: 'sqlite',
          run: () =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              // A kernel without runs has nothing going: every account works for no thread.
              if (Option.isNone(yield* Effect.option(kernel.operation(runsList.id)))) return []
              const active = yield* kernel.invoke(runsList, { states: ['queued', 'running', 'waiting', 'parked'], limit: 500 })
              const threads = [...new Set(active.flatMap(run => (run.threadId === null ? [] : [run.threadId])))]
              const byAccount = new Map<string, Set<string>>()
              for (const row of yield* store.routed(threads)) byAccount.set(row.account_id, (byAccount.get(row.account_id) ?? new Set()).add(row.thread_id))
              return [...byAccount].map(([account, served]) => ({ account, threads: [...served] }))
            }).pipe(
              Effect.mapError(error =>
                error._tag === 'AccountStoreFailure'
                  ? error
                  : new AccountStoreFailure({
                      message: `read the running turns: ${error._tag}`,
                      hint: 'Check `mao runs list`, then open the status bar again.',
                    }),
              ),
            ),
        }),
        contribute(accountsAdd).impl({ name: 'sqlite', run: input => accounts.add(input) }),
        contribute(accountsDetect).impl({ name: 'files', run: () => reconciling.pipe(Effect.andThen(accounts.detect())) }),
        contribute(accountsAdopt).impl({
          name: 'sqlite',
          run: input => Effect.map(accounts.adopt(input), adopted => ({ ...adopted, runtimesEnabled: false })),
        }),
        contribute(accountsImportFrom).impl({
          name: 'dsh',
          run: input => importFromDsh(input).pipe(Effect.provideService(FileSystem.FileSystem, fs), Effect.provideService(Path.Path, path)),
        }),
        contribute(accountsDeclare).impl({ name: 'sqlite', run: input => accounts.declare(input) }),
        contribute(accountsLogin).impl({ name: 'cli', run: input => accounts.login(input) }),
        contribute(accountsStatus).impl({ name: 'cli', run: input => accounts.status(input.account) }),
        contribute(accountsModels).admit({ name: 'person-or-granted', guard: () => modelsCaller }),
        contribute(accountsModels).impl({ name: 'opencode-cli', run: input => models.models(input.account) }),
        contribute(accountsQuota).impl({ name: 'cli', run: input => accounts.quota(input.account) }),
        contribute(accountsEnable).impl({ name: 'sqlite', run: input => accounts.enable(input) }),
        contribute(accountsDisable).impl({ name: 'sqlite', run: input => accounts.setEnabled(false)(input.account) }),
        contribute(accountsUpdate).impl({ name: 'sqlite', run: input => accounts.update(input) }),
        contribute(accountsMove).impl({ name: 'sqlite', run: input => accounts.move(input) }),
        contribute(accountsRecovery).impl({ name: 'sqlite', run: input => accounts.recovery(input) }),
        contribute(accountsClearRefusal).impl({ name: 'sqlite', run: input => accounts.clearRefusal(input) }),
        contribute(accountsModelSettings).impl({ name: 'catalog', run: input => curation.read(input) }),
        contribute(accountsModelSettingsUpdate).impl({ name: 'catalog', run: input => curation.update(input) }),
        contribute(accountsRemove).impl({ name: 'sqlite', run: input => accounts.remove(input) }),
        contribute(accountsMarkRefused).impl({ name: 'sqlite', run: input => accounts.markRefused(input) }),
        contribute(accountsObserveRateLimits).impl({ name: 'sqlite', run: input => accounts.observeRateLimits(input) }),
        contribute(accountsRefresh).impl({ name: 'cli', run: input => accounts.refresh(input) }),
        contribute(accountsSelect).impl({ name: 'strategies', run: input => accounts.select(input) }),
        contribute(accountsSelect).admit({
          name: 'owner-subscription',
          guard: input => (input.kind === 'api' ? Effect.succeed(Verdict.allow) : ownerSubscription),
        }),
        contribute(agentExternalAccount).admit({
          name: 'owner-subscription',
          guard: input => (agents[input.agent] === undefined ? Effect.succeed(Verdict.allow) : ownerSubscription),
        }),
        contribute(accountsProvisionPlan).impl({ name: 'receipts', run: input => provision.plan(input) }),
        contribute(accountsProvisionApprove).impl({ name: 'receipts', run: input => provision.approve(input) }),
        contribute(accountsProvisionSend).impl({ name: 'receipts', run: input => provision.send(input) }),
        contribute(accountsProvisionReceive).impl({ name: 'receipts', run: input => provision.receive(input) }),
        contribute(accountsProvisionRevoke).impl({ name: 'receipts', run: input => provision.revoke(input) }),
        contribute(accountsProvisionList).impl({ name: 'receipts', run: input => provision.list(input) }),
        ...strategies,
        ...harnessInstallContributions(install),
        ...agentIntegration,
        whenLoaded(exposeTools({ name: 'ai-accounts', entries: [...accountModelsExposures, importFromExposure] })),
        ...(dshCredentials === undefined ? [] : registerSecretBackend(dshCredentialsBackend({ ...dshCredentials, fs }))),
        subscriptionRoute({ agents, list: accounts.list({ host: localHost }), status: accounts.status }),
        adoptRuntimes(agents),
        ...accountQuotaSource.map(whenLoaded),
      ]
    }),
  })
