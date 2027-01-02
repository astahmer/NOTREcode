import type { AccountSet } from '@notrecode/runtime-contracts/account-choice'
import { Efforts, type ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import {
  accountsPanel,
  accountsSettingsSection,
  accountStatusChips,
  harnessesSettingsSection,
  quotaPanel,
  routeChip,
  setupAccounts,
  usageHiddenCommand,
} from './ui-metadata.ts'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalModelAllowed,
  agentExternalPlanCheck,
  agentExternalRateLimits,
  agentExternalRoom,
  agentExternalSessionCarry,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import { agentExternalCli, agentExternalModels, type ExternalModelCatalog } from '@notrecode/agent-runtime-contracts/cli'
import { harnessVersionTargets } from '@notrecode/agent-runtime-contracts/version-targets'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { following } from '@notrecode/kernel/following'
import { CallerGrant, callerIsPerson, callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { Secrets } from '@notrecode/runtime-contracts/secrets'
import { modelsLimits, modelsList, modelsListRender } from '@notrecode/models/contracts'
import { RuntimeLocations, RuntimeProfile } from '@notrecode/runtime-contracts/profile'
import { HostLifetime } from '@notrecode/runtime-contracts/services'
import { registerSecretBackend } from '@notrecode/runtime-contracts/secret-backends'
import { migrate } from '@notrecode/storage'
import { Clock, Config, Context, Effect, FileSystem, Layer, Option, Path, PubSub, RcRef, Ref, Result, Schema, Scope, Semaphore, Stream } from 'effect'
import { Digest, SecureRandom } from 'effect/crypto'
import { HttpClient } from 'effect/http'
import { Host } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import { SqlClient } from 'effect/sql'
import { accountModelsExposures, makeAccountModels, modelsCaller } from './account-models.ts'
import { entries as accountsRows } from './exposures.ts'
import { guardHookContributions, guardHookExposures } from './codex-guard-hook.ts'
import { type AccountsSettings, makeAccounts } from './accounts.ts'
import { QuotaLanes } from './quota-lanes.ts'
import { accountsImportFrom } from './import-contracts.ts'
import { dshImportStep, importFromDsh, importFromExposure } from './import-dsh.ts'
import { dshCredentialsBackend, dshLocations } from './dsh-credentials.ts'
import {
  type Account,
  accountsAdd,
  accountsAdopt,
  accountsMergeHomes,
  accountsDeclare,
  accountsDetect,
  accountsDisable,
  accountsEnable,
  type AccountChange,
  accountAnnouncement,
  accountsList,
  accountsWatch,
  accountsSignIn,
  accountsMarkRefused,
  accountsModels,
  accountsNext,
  accountsObserveRateLimits,
  accountsOperations,
  accountsQuota,
  accountsRank,
  accountsRefresh,
  accountsRemove,
  accountsRemoved,
  accountsSelect,
  accountsStatus,
  type Selection,
  type AccountView,
  localHost,
  NoAccountAvailable,
  type Skipped,
  accountsWorking,
  accountsQuotaHistory,
  accountsThread,
  type AccountKind,
  accountsUseForThread,
  AccountNotFound,
  InvalidAccount,
} from './contracts.ts'
import {
  accountPanelOperations,
  accountsUpdate,
  accountsMove,
  accountsModelSettings,
  accountsModelSettingsUpdate,
  accountsModelsAllowed,
  accountsModelsAllow,
  accountsRecovery,
  accountsClearRefusal,
  guardHookOperations,
} from './panel-contracts.ts'
import { ProviderLists } from './provider-models.ts'
import { type AccountCatalog, makeModelCuration } from './model-curation.ts'
import { type ClaudeAllowRecord, ClaudeProfileSettings } from './claude-settings.ts'
import { ApprovedChanges, type ChangedSetting, type ChangeStep, type ChangeUndo } from '@notrecode/runtime-contracts/approved-changes'
import { configResolve } from '@notrecode/runtime-contracts/config-resolve'
import { PersonGate, type PersonGateStep } from '@notrecode/runtime-contracts/person-only'
import { carryClaudeTrust } from './claude-trust.ts'
import { AntigravityModels } from './antigravity-models.ts'
import { type CatalogReading, type CliKind, profileModelCacheOf, readCatalog, withAllowedModels } from './cli-catalog.ts'
import { maintainedAliases, maintainedEffortsOf, maintainedModelIds } from './maintained-models.ts'
import { CliRunners } from './cli-runner.ts'
import { shareWorkingChanges, threadAccounts, workingNow } from './working.ts'
import { Logins } from './detect.ts'
import { drivers } from './drivers.ts'
import { accountQuotaSource } from './quota-source.ts'
import { quotaResetLabel } from './quota-reset-label.ts'
import { SpendingGuard } from './spending-guard.ts'
import { PlanGuard } from './plan-guard.ts'
import { strictAccount, strictQuota } from './strict-quota.ts'
import { rankBy } from './strategies.ts'
import { makeProvision } from './provision.ts'
import { accountPickedInRoute, accountsAgentStopsAt } from './thread-agent.ts'
import { threadFactsContribution } from './thread-facts.ts'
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
import { homesDoctor, mergeHomes } from './merge-homes.ts'
import { makeProvisionStore, provisionMigrations } from './provision-store.ts'
import { SessionCarry } from './session-carry.ts'
import { makeStore, migrations } from './store.ts'
import { makeVibeCredit } from './vibe-credit.ts'
import { MistralCredit } from './mistral-credit.ts'
import { catalogMigrations, makeCatalogStore } from './catalog-store.ts'
import { makeUpdatePlans, updatePlanMigrations } from './update-plans.ts'
import { agentNames, answersVia, healthyAlternative, subscriptionRoute } from './subscription-route.ts'
import { adoptRuntimes } from './adopt-runtimes.ts'
import { signInEndNotices } from './sign-in-end-notice.ts'
import { closeHarnessUpdateNotices, scheduledHarnessUpdateCheck } from './update-check.ts'
import { harnessVersions } from './version-contract.ts'
import { makeProbeStore, probeMigrations } from './version-probe-store.ts'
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

import { defaultAgents } from './default-agents.ts'
import { AiAccountsOptions } from './options.ts'

export { AiAccountsOptions }

const minute = 60_000

/**
 * The one setting a provider's list lives in: the `cli` field of this plugin's config, `cli.<kind>.only` under it. Every
 * account of a provider follows it, so it is written whole and read at every call rather than copied into an account.
 */
const providerListKey = 'ai-accounts.cli'

/** A call as a kept change stores it: the operation and its input, as JSON. */
const step = <Input extends Schema.Codec<unknown, unknown>>(operation: { readonly id: string; readonly input: Input }, input: Input['Type']) =>
  Effect.map(Effect.orDie(Schema.encodeUnknownEffect(Schema.toCodecJson(operation.input))(input)), (encoded): ChangeStep => ({
    operationId: operation.id,
    input: encoded,
  }))

/**
 * The owner at this machine plans and updates without asking anyone; a remote caller needs the grant its owner issued
 * here. A refusal is reported through the operation's own error type, so the CLI, the web UI and an agent read one
 * message and one hint, and nothing is attempted.
 */
/**
 * The fleet's channel to enrolled machines: the one an installation already provides (a test, a future pairing channel),
 * else the transport every peer's own `notre serve` answers on. Provided only when absent, so a channel chosen elsewhere is
 * never overridden by this default.
 */
const withFleetChannel = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.flatMap(Effect.serviceOption(MaintenancePeers), provided => (Option.isSome(provided) ? effect : Effect.provide(effect, transportMaintenancePeers)))

const grantGate = (check: Effect.Effect<void, MaintenanceRefused | MaintenanceStoreFailure>) =>
  check.pipe(Effect.mapError(error => new HarnessUpdateUnavailable({ message: error.message, hint: error.hint })))

/** The installation home this process serves (`NOTRECODE_HOME`, else `$HOME/.notrecode`): a rename has files to follow there. */
const installationHome = Effect.gen(function* () {
  const path = yield* Path.Path
  const home = yield* Config.option(Config.String('NOTRECODE_HOME'))

  if (Option.isSome(home) && home.value.trim() !== '') return Option.some(path.resolve(home.value))
  return Option.map(yield* Config.option(Config.String('HOME')), found => path.join(found, '.notrecode'))
})

/** The project whose `.notrecode` config may name an account (`NOTRECODE_PROJECT`, else the turn's `NOTRE_PROJECT`). */
const projectOf = Effect.gen(function* () {
  const path = yield* Path.Path
  const configured = yield* Config.option(Config.String('NOTRECODE_PROJECT'))
  const fromTurn = yield* Config.option(Config.String('NOTRE_PROJECT'))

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

  return path.join(user, '.notrecode', 'ai-accounts', 'profiles')
})

/**
 * Several subscription and API-key accounts per provider, each CLI account in its own profile directory, chosen per
 * turn by a strategy, with quota fallback. Subscriptions are only ever used through the provider's official CLI.
 * Setup needs `SqlClient`, `FileSystem`, `Path` and a `ChildProcessSpawner`; `Secrets` (from `@notrecode/models`) is
 * optional and checks API-key accounts.
 */
export const aiAccountsPlugin = (options: AiAccountsOptions = {}) =>
  definePlugin({
    id: 'ai-accounts',
    version: '0.1.0',
    operations: [
      ...accountsOperations,
      ...guardHookOperations,
      accountsImportFrom,
      ...accountPanelOperations,
      ...provisionOperations,
      agentExternalAccount,
      agentExternalAccountFailed,
      agentExternalCli,
      agentExternalSessionCarry,
      agentExternalModels,
      agentExternalModelAllowed,
      agentExternalRateLimits,
      agentExternalPlanCheck,
      agentExternalRoom,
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
      const sql = yield* SqlClient.SqlClient
      yield* migrate({
        plugin: 'ai-accounts',
        migrations: [...migrations, ...updatePlanMigrations, ...maintenanceMigrations, ...provisionMigrations, ...probeMigrations, ...catalogMigrations],
      })
      // The probe cache lives in the installation database, so `notre doctor` and `notre harness versions` answer from
      // what an earlier process read instead of spawning every CLI again.
      const inventory = yield* makeVersionInventory(decoded, makeProbeStore(sql))
      // A one-time id rename (`010-ai-accounts-slugs`) leaves references behind in other plugins' rows and in the config
      // files; this pass follows them, then clears the mapping. A boot with nothing to rename reads one table name.
      const locations = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeLocations))
      const referencePlaces = {
        home: locations?.home ?? Option.getOrNull(yield* installationHome),
        project: locations?.project ?? Option.getOrNull(yield* projectOf),
      }
      yield* rewriteAccountIdReferences(referencePlaces)
      const store = makeStore({ sql, changed: yield* PubSub.unbounded<AccountChange>() })
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const host = yield* Host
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
      // Installing a CLI notrecode is missing is its own seam: the plan names the vendor's documented step, the install
      // runs it once after one approval, and the CLI signs in itself afterwards.
      const install = yield* makeHarnessInstall()
      // The accounts the active profile declares: references only, reconciled into this store on first use.
      const profile = Option.getOrUndefined(yield* Effect.serviceOption(RuntimeProfile))
      const settings: AccountsSettings = {
        profilesRoot: decoded.profilesRoot ?? (yield* defaultProfilesRoot),
        strategy: decoded.strategy ?? 'priority',
        statusTtlMs: decoded.statusTtlMs ?? 5 * minute,
        keyStatusTtlMs: decoded.keyStatusTtlMs ?? 6 * 60 * minute,
        maximumReadingAgeMs: decoded.maximumReadingAgeMs ?? 30 * minute,
        quotaTtlMs: decoded.quotaTtlMs ?? 5 * minute,
        exhaustedQuotaTtlMs: decoded.exhaustedQuotaTtlMs ?? 60 * minute,
        exhaustedCooldownMs: decoded.exhaustedCooldownMs ?? 15 * minute,
        stopBeforeFullPercent: decoded.stopBeforeFullPercent ?? 2,
        probeOnSelect: decoded.probeOnSelect ?? true,
        probeDeadline: decoded.probeDeadlineMs ?? 2_000,
        admissionRefreshDelay: decoded.admissionRefreshDelayMs ?? 3_000,
        probeTimeout: decoded.probeTimeoutMs ?? 5_000,
        quotaReadTimeout: decoded.quotaReadTimeoutMs ?? 30_000,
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
        oneShot: (yield* HostLifetime).submitOnly === true,
      })
      const vibeCredit = makeVibeCredit({
        accounts,
        path: yield* Path.Path,
        profilesRoot: settings.profilesRoot,
        quotaTtlMs: settings.quotaTtlMs,
        stopBefore: settings.stopBeforeFullPercent,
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
        yield* Effect.forkScoped(sweep.pipe(repeatWhileCurrent(handle, every, { waitFirst: true })))
      }
      if (decoded.updateCheckIntervalMs !== undefined) {
        const every = decoded.updateCheckIntervalMs
        const handle = yield* KernelHandle
        // Ready first: the check reads this plugin's own plan, and a pass that ran before it registered would find none.
        const look = Effect.flatMap(handle.ready, kernel => Effect.provideService(scheduledHarnessUpdateCheck, Kernel, kernel))
        // Sleep first, like the account sweep: a boot never pays for registry requests and version probes.
        yield* Effect.forkScoped(look.pipe(repeatWhileCurrent(handle, every, { waitFirst: true })))
      }
      if (decoded.signInEndNotice !== false) {
        const handle = yield* KernelHandle
        const timeZone = decoded.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone
        const notices = signInEndNotices({ store, timeZone })
        const look = Effect.flatMap(handle.ready, kernel => Effect.provideService(notices, Kernel, kernel))
        // Sleep first: a command that ends at once never looks.
        yield* Effect.forkScoped(look.pipe(repeatWhileCurrent(handle, decoded.signInEndCheckMs ?? 10 * minute, { waitFirst: true })))
      }
      const agents: Readonly<Record<string, CliKind>> = decoded.agents ?? defaultAgents
      // One comparison for every open page; it stops with the last one.
      const otherServerChanges = yield* PubSub.unbounded<AccountChange>()
      const comparing = yield* RcRef.make({
        acquire: store.followOtherServers({
          every: decoded.followOtherServersMs ?? 5_000,
          found: changes => PubSub.publishAll(otherServerChanges, changes),
        }),
      })
      // One reading of who works per change, however many pages are open; it stops with the last one.
      const workingAccounts = yield* PubSub.unbounded<AccountChange>()
      const countWorking = yield* shareWorkingChanges({ store, agents, found: change => PubSub.publish(workingAccounts, change) })
      const remoteTurns = decoded.remoteTurns ?? false

      /**
       * The first read of the store reconciles what the active profile declares, once per process: `notre accounts list`,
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
                  Effect.logWarning('the accounts this profile declares could not be reconciled; `notre accounts declare` retries', { cause }),
                ),
                Effect.asVoid,
              ),
        ),
      )

      /** One lock per profile: the pass at a start and a lease can meet on the same file, and both read then write. */
      const settingsLockCreation = yield* Semaphore.make(1)
      const settingsLocks = yield* Ref.make(new Map<string, Semaphore.Semaphore>())
      const settingsLockFor = (profileDir: string) =>
        settingsLockCreation.withPermit(
          Effect.gen(function* () {
            const held = (yield* Ref.get(settingsLocks)).get(profileDir)
            if (held !== undefined) return held
            const made = yield* Semaphore.make(1)
            yield* Ref.update(settingsLocks, locks => new Map(locks).set(profileDir, made))

            return made
          }),
        )

      /** What one profile's pass left: the keys it could not give back, and whether that file has to be written again. */
      interface ProfileSettled {
        readonly left: ReadonlyArray<string>
        readonly failed: boolean
      }

      const nothingSettled: ProfileSettled = { left: [], failed: false }
      /** A profile whose settings could not be written: it keeps the earlier list, so it has to be written again. */
      const unsettled: ProfileSettled = { left: [], failed: true }

      /**
       * One local Claude profile's `settings.json` carries the models this installation allows, so the CLI's own `/fast`
       * cannot switch the session onto another one, and says `fastMode: false` unless a person allows fast mode there, so
       * no turn pays its price, and `switchModelsOnFlag: false` unless they let a flagged turn move to a fallback model —
       * and a `claude` run beside us with that profile is held to all three. What the file held before the first write is
       * recorded in this plugin's store, so taking our settings away gives a person their own values back — and a profile we never wrote, or one they changed since, is never touched. What a pass could not
       * finish is answered, never swallowed: `left` is what stays, `failed` a profile that has to be written again.
       */
      const applyProfileSettings = (
        profileDir: string,
        /** The list to write there; the setting as this generation reads it when nobody names one. */
        models?: ReadonlyArray<string> | undefined,
      ): Effect.Effect<ProfileSettled> =>
        Effect.flatMap(settingsLockFor(profileDir), lock => lock.withPermit(applyProfileSettingsWithinLock(profileDir, models)))

      const applyProfileSettingsWithinLock = (profileDir: string, models?: ReadonlyArray<string> | undefined) =>
        Effect.gen(function* () {
          const { only, fastMode, switchModelsOnFlag } = cliOf('claude')
          const read = yield* Effect.result(store.claudeAllowRecord(profileDir))
          // A read that failed leaves the record alone: with keys to write they are still written, but recording them now
          // could overwrite what the file held before us with our own values.
          if (Result.isFailure(read))
            yield* Effect.logWarning('the settings record of a Claude profile could not be read: our settings are written and the record left as it is', {
              profile: profileDir,
              error: read.failure,
            })
          const record = Result.isSuccess(read) ? read.success : undefined
          const outcome = yield* ClaudeProfileSettings.write(profileDir, { models: models ?? only, fastMode, switchModelsOnFlag }, record)
          if (outcome.leftInPlace.length > 0)
            yield* Effect.logWarning(
              `a Claude profile keeps the settings this installation never recorded writing (${profileDir}): remove ${outcome.leftInPlace.join(' and ')} from its settings.json by hand to lift them`,
            )
          if (outcome.record === undefined || record === undefined) return { left: outcome.leftInPlace, failed: outcome.failed }
          if (ClaudeProfileSettings.recordToStore(outcome.record) === ClaudeProfileSettings.recordToStore(record))
            return { left: outcome.leftInPlace, failed: outcome.failed }
          yield* outcome.record === null ? store.forgetClaudeAllow(profileDir) : store.recordClaudeAllow(profileDir, outcome.record)

          return { left: outcome.leftInPlace, failed: outcome.failed }
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fs),
          Effect.provideService(Path.Path, path),
          // A profile we could not write is said out loud and counted: an answer that reads as done while a profile still
          // carries the earlier list is the one thing a change must never say.
          Effect.catchCause(cause =>
            Effect.as(
              Effect.logWarning('the settings were not written into a Claude profile; the next pass retries', { profile: profileDir, cause: String(cause) }),
              unsettled,
            ),
          ),
        )

      /**
       * Before a local Claude turn: the profile trusts the folders the person trusts in their own Claude, and its settings
       * carry the models this installation allows, fast mode off and no fallback model on a flagged turn.
       */
      const prepareLease = (account: Account, host: string) =>
        account.kind === 'claude' && host === localHost && account.profileDir !== null
          ? carryClaudeTrust(account.profileDir).pipe(
              Effect.andThen(Effect.asVoid(applyProfileSettings(account.profileDir))),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            )
          : Effect.void

      /**
       * The profile a person just added, adopted or enabled carries these settings from that moment, before its first
       * turn — an adopted login included, which otherwise waits for the next start.
       */
      const writeClaudeProfileOf = (account: Account): Effect.Effect<ProfileSettled> =>
        account.kind === 'claude' && account.enabled && account.host === localHost && account.profileDir !== null
          ? applyProfileSettings(account.profileDir)
          : Effect.succeed(nothingSettled)

      /**
       * Every enabled local Claude profile, not only the one a turn is about to use: an account nobody has run yet has no
       * settings.json, so a `claude` run beside us with that profile would offer every model, fast mode included. A boot
       * never waits for it.
       */
      const applyProfileSettingsToEveryProfile = Effect.gen(function* () {
        const stored = yield* store.list({ kind: 'claude', host: localHost, enabled: true })
        yield* Effect.forEach(stored, entry => (entry.account.profileDir === null ? Effect.void : applyProfileSettings(entry.account.profileDir)), {
          concurrency: 2,
          discard: true,
        })
      }).pipe(
        Effect.catchCause(cause => Effect.logWarning('our settings were not written into every enabled Claude profile; the next start retries', { cause })),
      )
      yield* Effect.forkScoped(applyProfileSettingsToEveryProfile)

      /**
       * The same pass, awaited by a change of the list so it takes effect on every Claude profile at once — answering the
       * accounts whose profile keeps keys this installation cannot prove it wrote, which a cleared list does not lift,
       * and counting the profiles the write did not reach, which the next start retries.
       */
      const settleEveryClaudeProfile = (models: ReadonlyArray<string>) =>
        Effect.gen(function* () {
          const stored = yield* store.list({ kind: 'claude', host: localHost, enabled: true })
          const settled = yield* Effect.forEach(
            stored,
            entry =>
              entry.account.profileDir === null
                ? Effect.succeed({ account: entry.account.id, ...nothingSettled })
                : Effect.map(applyProfileSettings(entry.account.profileDir, models), outcome => ({ account: entry.account.id, ...outcome })),
            { concurrency: 2 },
          )
          const kept = settled.filter(entry => entry.left.length > 0)

          return {
            accounts: kept.map(entry => entry.account),
            keys: [...new Set(kept.flatMap(entry => [...entry.left]))],
            failed: settled.filter(entry => entry.failed).length,
          }
        })

      /**
       * The lease that selects one profile: `local` here, or the worker whose copy of the workspace holds it. `model` is
       * the id the turn runs when it named none and the provider's list decided one (`modelForUnnamed`), carried on the
       * lease so the runtime passes it to the CLI and records it.
       */
      const leaseFor = (account: Account, host: string, model?: string | null | undefined): Effect.Effect<ExternalAccountLease> => {
        const decided = model === null || model === undefined ? {} : { model }
        return host === localHost
          ? Effect.map(accounts.ownsProfile(account), ownsHome => ({
              account: account.id,
              environment: accounts.leaseEnvironmentOf(account),
              ownsHome,
              ...decided,
            }))
          : Effect.succeed({ account: account.id, environment: accounts.leaseEnvironmentOf(account), host, ...decided })
      }

      /** The lease of a selected account, with why it was that one. `ineligible`: accounts dropped before the ranking, with their real reason. */
      const leaseSelected = (
        selection: Selection,
        host: string,
        model: string | null | undefined,
        ineligible: ReadonlyArray<Skipped>,
      ): Effect.Effect<ExternalAccountLease> => {
        const dropped = new Set(ineligible.map(entry => entry.account))
        const skipped = [...ineligible, ...selection.skipped.filter(entry => !dropped.has(entry.account))]

        return Effect.map(leaseFor(selection.account, host, model), lease => ({
          ...lease,
          pick: { by: selection.by, strategy: selection.by === 'ranked' ? selection.strategy : null, skipped },
        }))
      }

      /** The lease a later step found, naming the accounts the steps before it could not use too. */
      const afterSkipping = (lease: ExternalAccountLease, before: ReadonlyArray<Skipped>): ExternalAccountLease =>
        lease.pick === undefined || before.length === 0 ? lease : { ...lease, pick: { ...lease.pick, skipped: [...before, ...lease.pick.skipped] } }

      /** One step of an agent's account set: the accounts tried together, `best` first or by the installation's strategy. */
      interface AccountTier {
        readonly only: ReadonlyArray<string>
        readonly best: boolean
      }

      /** What a tier adds to `accounts.select`. */
      const tierSelect = (tier: AccountTier | undefined) =>
        tier === undefined ? {} : tier.best ? { only: tier.only, strategy: 'most-remaining' } : { only: tier.only }

      interface StrictLeaseInput {
        readonly threadId: string
        readonly exclude: ReadonlyArray<string>
        readonly requiredAccount?: string | undefined
        /** The model the turn runs on; null when nobody named one. */
        readonly model: string | null
        /** The account whose prompt cache still holds the thread's conversation. */
        readonly warm?: string | undefined
        /** The accounts the lease may use, and how they are ranked: one step of an agent's account set. */
        readonly tier?: AccountTier | undefined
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
      const codexQuotaRecovery = 'Add another login with `notre accounts add --kind codex`, or choose an available model from `notre models list`.'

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
            return kind === 'codex'
              ? (signInHint ?? codexQuotaRecovery)
              : `Every otherwise eligible ${kind} account is spent; the earliest resets at ${quotaResetLabel(kind, resetAt)}. Wait for it, or add another account with accounts.add.`
          if (signInHint !== undefined) return signInHint
          if (elsewhere.length > 0)
            return `Its profile lives on ${elsewhere.join(', ')}, and turns on workers are off: set this plugin's remoteTurns option, or add a local account with accounts.add.`
          return `Add a ${kind} account (accounts.add), sign it in (accounts.signIn), enable it (accounts.enable), then read it once (accounts.quota) and retry.`
        }
        const refused = {
          agent,
          message: `no ${kind} account can take a strict ${agent} turn: ${skipped.length === 0 ? 'there is none' : skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}`,
          hint: hintOf(),
          skipped,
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

      const weighed = { maximumReadingAgeMs: settings.maximumReadingAgeMs, quotaTtlMs: settings.quotaTtlMs, stopBefore: settings.stopBeforeFullPercent }

      /**
       * One host's strict answer, from the readings already recorded: stale ones are re-read in the background, never
       * waited on. Only the eligible accounts reach `accounts.select`, and the account it returns is checked again before
       * it becomes a lease.
       */
      const strictAt = (agent: string, kind: CliKind, host: string, input: StrictLeaseInput) =>
        Effect.gen(function* () {
          // Never a quota read on the turn's path: the recorded readings decide (a stale or unread one is unknown, not spent),
          // and the due reads run in the background for the next turn and the accounts cards. Vibe alone needs its own
          // sign-in proven first (its fallback is another login), so its reads stay bounded by the probe deadline.
          if (kind === 'vibe') yield* accounts.refresh({ kind, host }).pipe(Effect.timeoutOption(settings.probeDeadline), Effect.ignore)
          else yield* accounts.refreshInBackground({ kind, host })
          const tier = input.tier?.only
          const required = input.requiredAccount
          // A turn that names no model runs one the list keeps: decided here, where the lease is made, so the id rides it
          // however this path was entered (a bound turn, a re-lease after a spent account). `strictLease` already refused
          // when nothing in the list can run, so a refusal here is only ever that one, answered once.
          const decided = yield* modelForUnnamed({ agent, kind, model: input.model })
          const runModel = decided._tag === 'chosen' ? decided.model : (input.model ?? null)
          const look = Effect.gen(function* () {
            const views = (yield* accounts.list({ kind, host })).filter(view => tier === undefined || tier.includes(view.account.id))
            const now = yield* Clock.currentTimeMillis
            const readings = views.map(view => ({ view, now, ...weighed, model: input.model, vibeAuth: input.vibeAuth }))

            return { views, readings, verdict: strictQuota(readings) }
          })
          const first = yield* look
          const chosen = required ?? (yield* store.pinnedFor(input.threadId, kind)) ?? input.warm ?? null
          const { unproven, eligible } = first.verdict
          const waitsForRead = chosen !== null && unproven.includes(chosen) ? [chosen] : required === undefined && eligible.length === 0 ? unproven : []
          // The one exception to "never a read on the turn's path": the provider would bill what the reading cannot rule out.
          if (waitsForRead.length > 0) yield* accounts.readNow(waitsForRead)
          const { views, readings, verdict } = waitsForRead.length > 0 ? yield* look : first
          /** The others are what `select` must not pick: a strategy never sees them as candidates. */
          const excluding = (allowed: ReadonlyArray<string>) => [
            ...new Set([...input.exclude, ...views.map(view => view.account.id).filter(id => !allowed.includes(id))]),
          ]
          /** Rank the one candidate set and keep the reasons a refusal lists: a strict turn never hides its answer. */
          const choose = (allowed: ReadonlyArray<string>): Effect.Effect<StrictAnswer, ExternalAccountUnavailable, Kernel> =>
            accounts
              .select({
                kind,
                host,
                thread: input.threadId,
                exclude: excluding(allowed),
                awaitReads: false,
                turnModel: input.model,
                warm: input.warm,
                ...tierSelect(input.tier),
              })
              .pipe(
                Effect.tap(selection => prepareLease(selection.account, host)),
                Effect.flatMap(selection => leaseSelected(selection, host, decided._tag === 'chosen' ? decided.model : null, verdict.skipped)),
                Effect.map((lease): StrictAnswer => ({ _tag: 'Lease', lease })),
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
                  : strictAccount({ view: again, now: yield* Clock.currentTimeMillis, ...weighed, model: runModel, vibeAuth: input.vibeAuth })

              if (checked === null) return noStrictAnswer(verdict.skipped, null, verdict.hint ?? undefined)
              if (checked._tag === 'Held') return noStrictAnswer([{ account: checked.id, reason: checked.reason }], checked.resetAt)
              if (checked._tag === 'Unproven') return noStrictAnswer([{ account: checked.id, reason: checked.reason }], null)
              if (checked._tag === 'Ineligible') return noStrictAnswer([checked.skipped], null, checked.hint)
              if (checked.quota !== 'known') return { ...answer, lease: { ...answer.lease, quota: checked.quota } }
              return answer
            })
          if (required !== undefined) {
            const wanted = readings.find(reading => reading.view.account.id === required)
            // An id this host does not hold is answered by the caller, which knows the kind and the host it lives on.
            if (wanted === undefined) return noStrictAnswer([], null)
            const state = strictAccount(wanted)
            if (state._tag === 'Held') return noStrictAnswer([{ account: required, reason: state.reason }], state.resetAt)
            if (state._tag === 'Unproven') return noStrictAnswer([{ account: required, reason: state.reason }], null)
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

      /** The credit fallback's own failures, in the words a strict refusal uses. */
      const strictCredit = <A, R>(agent: string, credit: Effect.Effect<A, { readonly message: string; readonly hint?: string | undefined }, R>) =>
        Effect.mapError(
          credit,
          error =>
            new ExternalAccountUnavailable({
              agent,
              message: `could not rank the Mistral API-key accounts: ${error.message}`,
              hint: error.hint ?? 'Fix the routing settings (the accounts.select strategy) or the accounts table, then retry.',
            }),
        )

      /**
       * A strict lease: no ambient login and no known spent plan. A quota nobody could read runs as `unknown` (the CLI refuses
       * a plan that is really spent); a signed-in CLI that cannot report quota is `unreported`.
       * An exact `requiredAccount` is answered as itself, or refused with the reason and its own reset.
       */
      const strictLease = (agent: string, kind: CliKind, input: StrictLeaseInput) =>
        Effect.gen(function* () {
          const refuse = (skipped: ReadonlyArray<Skipped>, resetAt: number | null, elsewhere: ReadonlyArray<string> = [], signInHint?: string | undefined) =>
            Effect.gen(function* () {
              const alternative = kind === 'codex' && resetAt !== null ? yield* healthyAlternative({ agents, list: accounts.list({}), refused: kind }) : null
              return yield* strictRefusal(agent, kind, skipped, resetAt, elsewhere, alternative ?? signInHint)
            })
          // `ai-accounts.cli.<kind>.only` bounds a strict turn exactly as it bounds a plain one: a model it leaves out takes
          // no account, however fresh a reading is. A turn that names none runs one the list keeps, decided here, before any
          // lease, so the routing is the first guard and the runtime's own model check is the second.
          const unnamed = yield* modelForUnnamed({ agent, kind, model: input.model })
          if (unnamed._tag === 'refused') {
            const local = yield* store.list({ kind, host: localHost })
            return yield* refuse(
              local.length === 0
                ? [{ account: kind, reason: unnamed.error.message }]
                : local.map(stored => ({ account: stored.account.id, reason: unnamed.error.message })),
              null,
              [],
              unnamed.error.hint,
            )
          }

          const { only } = cliOf(kind)
          if (input.model !== null && !(yield* allowsModel(kind, input.model))) {
            const reason = `${input.model} is not one of the models ai-accounts.cli.${kind}.only allows (${only.join(', ')})`
            const local = yield* store.list({ kind, host: localHost })
            return yield* refuse(local.length === 0 ? [{ account: kind, reason }] : local.map(stored => ({ account: stored.account.id, reason })), null)
          }
          // A folded id (accounts.mergeHomes) still names its account: the turn leases the account its CLI home is.
          const asked = input.requiredAccount
          const required = asked === undefined ? undefined : Option.match(yield* store.get(asked), { onNone: () => asked, onSome: found => found.account.id })
          if (required !== undefined) {
            const entry = (yield* store.list({})).find(stored => stored.account.id === required)
            if (entry === undefined) return yield* refuse([{ account: required, reason: 'no such account; list them with accounts.list' }], null)
            // The key account a spent Vibe subscription fell back to, asked for again by the turn that was admitted on it.
            if (kind === 'vibe' && MistralCredit.bills(entry.account) && entry.account.host === localHost) {
              const credit = yield* strictCredit(agent, vibeCredit.lease({ exclude: input.exclude, only: required }))
              return credit._tag === 'Lease' ? credit.lease : yield* refuse(credit.skipped, null)
            }
            if (entry.account.kind !== kind)
              return yield* refuse([{ account: required, reason: `it is a ${entry.account.kind} account, and ${agent} runs a ${kind} CLI` }], null)
            if (entry.account.host !== localHost && remoteTurns !== true)
              return yield* refuse([{ account: required, reason: `its profile lives on ${entry.account.host}, and turns on workers are off` }], null, [
                entry.account.host,
              ])
            const answer = yield* strictAt(agent, kind, entry.account.host, { ...input, requiredAccount: required })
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
            if (answer._tag === 'Lease') return afterSkipping(answer.lease, skipped)
            skipped.push(...answer.skipped)
            if (answer.resetAt !== null) holds.push(answer.resetAt)
            if (signInHint === undefined) signInHint = answer.signInHint
          }
          // An agent bound to named accounts never reaches a key it did not name: `leaseFromSet` decides past its last step.
          if (kind === 'vibe' && input.tier === undefined) {
            const credit = yield* strictCredit(agent, vibeCredit.afterSubscription({ exclude: input.exclude }))
            if (credit._tag === 'Lease') return credit.lease
            skipped.push(...credit.skipped)
          }
          const elsewhere =
            remoteTurns === true ? [] : [...new Set((yield* store.list({ kind })).map(stored => stored.account.host))].filter(host => host !== localHost)
          return yield* refuse(skipped, holds.length === 0 ? null : Math.min(...holds), elsewhere, signInHint)
        })

      type LeaseInput = typeof agentExternalAccount.input.Type

      /**
       * A turn that names no model on a provider whose list is set: the list decides, never whatever that CLI would run on
       * its own. `named` when the turn names a model or no list is set; `chosen` with the id the turn runs otherwise — the
       * first the list allows that the provider still offers, and the first of the list when nothing was ever read for it;
       * `refused` only when every id of the list is one the provider no longer offers, so nothing in it can run.
       *
       * This is why a turn no longer stops for naming no model: the owner's own Claude list is set, and threads, wakes,
       * titles and resumed sessions reach this with no model at all. The chosen id rides the lease, so the runtime hands it
       * to the CLI and records it on the turn — a model nobody can name afterwards is the thing to avoid, not a nameless one.
       */
      const modelForUnnamed = (input: { readonly kind: CliKind; readonly agent: string; readonly model: string | null | undefined }) =>
        Effect.gen(function* () {
          const { only } = cliOf(input.kind)
          if (only.length === 0 || (input.model !== null && input.model !== undefined)) return { _tag: 'named' } as const
          const readings = Object.entries(yield* Ref.get(catalogs)).filter(
            ([key, entry]) => key.startsWith(`${input.kind}:`) && entry.reading.state === 'discovered' && entry.reading.ids.length > 0,
          )
          const offered = [...new Set(readings.flatMap(([, entry]) => entry.reading.ids))]
          const chosen = ProviderLists.runnable({ list: only, offered })
          if (chosen !== null) return { _tag: 'chosen', model: chosen } as const
          const held = yield* store.list({ kind: input.kind })
          const { message, hint } = ProviderLists.noneListed({ kind: input.kind, only, listed: offered })

          return {
            _tag: 'refused',
            error: new ExternalAccountUnavailable({
              agent: input.agent,
              message: `${message}${held.length === 0 ? `; no ${input.kind} account is added either, so the CLI's own login has nothing to run` : ''}`,
              hint,
            }),
          } as const
        })

      /** The account of `kind` a turn of `agent` runs as, within `tier` when one is named. */
      const leaseOne = (agent: string, kind: CliKind, input: LeaseInput, tier: AccountTier | undefined) =>
        Effect.gen(function* () {
          // A strict caller froze its quota: an account whose own reading proves headroom, or a refusal naming the
          // reset that makes one ready. Never the ambient login, which would spend a quota nobody checked.
          if (input.strictQuota === true)
            return yield* strictLease(agent, kind, {
              threadId: input.threadId,
              exclude: input.exclude,
              requiredAccount: input.requiredAccount,
              model: input.model ?? null,
              warm: input.warmAccount,
              tier,
              vibeAuth: input.vibeAuth,
            })
          /**
           * A turn that asks for a model only lands on a profile whose recorded catalog lists it: a positive snapshot
           * from an earlier `agents.list { includeModels: true }`, never a read here. A profile nobody has read stays
           * eligible, so an unread account is never silently dropped for a model nobody checked.
           */
          const { extraModels, only } = cliOf(kind)
          /**
           * `ai-accounts.cli.<kind>.only` is an allow-list of what this kind may run at all. A model it leaves out takes no profile
           * on this machine or on a worker, and it is never handed to the CLI's own login either: the refusal names the
           * list and the two ways out, so a turn that would run an unblessed model says so before anything starts. A turn
           * that names no model runs one the list keeps, decided here and carried on the lease.
           */
          const unnamed = yield* modelForUnnamed({ agent, kind, model: input.model })
          if (unnamed._tag === 'refused') return yield* unnamed.error
          if (input.model !== undefined && !(yield* allowsModel(kind, input.model))) {
            const held = yield* store.list({ kind })
            return yield* new ExternalAccountUnavailable({
              agent,
              message: `${input.model} is not one of the models ai-accounts.cli.${kind}.only allows (${ProviderLists.describe(only)}): ${
                held.length === 0 ? `no ${kind} account is added, so the CLI's own login would have run it` : `no ${kind} account may run it`
              }`,
              hint: `Allow it again with \`notre accounts models allow ${kind} --allow ${input.model}\`, or run this turn on one of the models the list keeps (${ProviderLists.describe(only)}).`,
            })
          }
          const configured = yield* store.list({ kind, host: localHost })
          // No local account of that kind: the CLI keeps its own default login, as without this plugin (a remote one
          // only when the installation opted in, since the turn then runs on that worker). A turn without a model still
          // runs the one the list keeps, that login included.
          if (tier === undefined && configured.length === 0 && remoteTurns !== true)
            return { account: null, environment: {}, ...(unnamed._tag === 'chosen' ? { model: unnamed.model } : {}) }
          const unlisted =
            input.model === undefined || extraModels.includes(input.model)
              ? []
              : Object.entries(yield* Ref.get(catalogs))
                  // Only a reading the CLI itself answered can drop a profile: a declared list (`cli.<kind>.models`, or
                  // the aliases a CLI documents) says what an installation can name, not what a profile cannot run, and
                  // an alias never matches an exact id (`opus` against `claude-opus-4-1`). A restored reading may predate
                  // a CLI update, so it fills the picker but drops nobody.
                  .filter(
                    ([key, entry]) =>
                      entry.restored !== true &&
                      entry.reading.state === 'discovered' &&
                      key.startsWith(`${kind}:`) &&
                      entry.reading.ids.length > 0 &&
                      !entry.reading.ids.includes(input.model ?? '') &&
                      !(kind === 'antigravity' && AntigravityModels.namesLevelOf(input.model ?? '', entry.reading.efforts)),
                  )
                  .map(([key]) => key.slice(kind.length + 1))
          const excluded = [...new Set([...input.exclude, ...unlisted])]
          /** The lease for `host`, which is `local` here or the worker whose CLI profile the account uses. */
          const leaseAt = (host: string) =>
            accounts.refreshInBackground({ kind, host }).pipe(
              Effect.andThen(
                accounts.select({
                  kind,
                  host,
                  thread: input.threadId,
                  exclude: excluded,
                  awaitReads: false,
                  turnModel: input.model ?? null,
                  warm: input.warmAccount,
                  ...tierSelect(tier),
                }),
              ),
              Effect.tap(selection => prepareLease(selection.account, host)),
              Effect.flatMap(selection => leaseSelected(selection, host, unnamed._tag === 'chosen' ? unnamed.model : null, [])),
              Effect.result,
            )
          const local = yield* leaseAt(localHost)
          if (local._tag === 'Success') return local.success
          if (local.failure._tag !== 'NoAccountAvailable') return yield* local.failure
          /** The refusal once no subscription is left: a spent Vibe one hands its turn to a Mistral API key first. */
          const creditOr = (refused: NoAccountAvailable) =>
            Effect.gen(function* () {
              if (kind !== 'vibe' || tier !== undefined) return yield* refused
              const credit = yield* vibeCredit.afterSubscription({ exclude: input.exclude })
              if (credit._tag === 'Lease') return credit.lease
              return yield* new NoAccountAvailable({ kind, skipped: [...refused.skipped, ...credit.skipped], hint: refused.hint })
            })
          if (remoteTurns !== true) return yield* creditOr(local.failure)
          // The local profiles are spent or signed out: try the workers holding one, in account order, and keep the
          // first answer. Their refusals are collected too, so the failure names every account that was skipped.
          const hosts = [...new Set((yield* store.list({ kind })).map(stored => stored.account.host))].filter(host => host !== localHost)
          const skipped: Array<Skipped> = [...local.failure.skipped]
          // Sequential and early-exit on purpose: the first worker with a usable account answers, and no later host's
          // rounds are recorded for a turn it does not run.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const host of hosts) {
            const attempt = yield* leaseAt(host)
            if (attempt._tag === 'Success') return afterSkipping(attempt.success, skipped)
            if (attempt.failure._tag === 'NoAccountAvailable') skipped.push(...attempt.failure.skipped)
          }
          const refused = new NoAccountAvailable({
            kind,
            skipped,
            // Nothing to sign in or enable: the way out is adding an account, the local hint already says where.
            hint:
              skipped.length === 0
                ? local.failure.hint
                : 'Sign the skipped accounts in (accounts.signIn), enable one (accounts.enable), wait for a reset, or add another account.',
          })
          return yield* creditOr(refused)
        }).pipe(
          Effect.catchTags({
            NoAccountAvailable: error =>
              Effect.flatMap(
                healthyAlternative({ agents, list: accounts.list({}), refused: kind }),
                // The error already names every account that was skipped; when another adopted login is healthy,
                // that route is the next step, not "sign one in or add another account" (QA 2026-12-09).
                alternative =>
                  Effect.fail(
                    new ExternalAccountUnavailable({
                      agent,
                      message: `no ${kind} account can run ${agent}: ${error.skipped.map(entry => `${entry.account} (${entry.reason})`).join('; ')}`,
                      hint:
                        kind === 'codex' && error.skipped.some(entry => entry.reason.startsWith('quota exhausted'))
                          ? (alternative ?? codexQuotaRecovery)
                          : alternative === null
                            ? error.hint
                            : `${error.hint} ${alternative}`,
                      skipped: error.skipped,
                    }),
                  ),
              ),
            AccountStoreFailure: error => Effect.fail(new ExternalAccountUnavailable({ agent, message: error.message, hint: error.hint })),
            InvalidAccount: error => Effect.fail(new ExternalAccountUnavailable({ agent, message: error.message, hint: error.hint })),
          }),
        )

      /** The id an account answers to now: a folded id (accounts.mergeHomes) still names its account. */
      const accountIdNow = (id: string) => Effect.map(store.get(id), Option.match({ onNone: () => id, onSome: found => found.account.id }))

      /**
       * An agent pinned to several accounts leases them one step at a time, so a spent one is passed over without ever
       * reaching an account the agent did not name. The refusal lists every step's reasons and the earliest reset.
       */
      const leaseFromSet = (agent: string, kind: CliKind, input: LeaseInput, set: AccountSet) =>
        Effect.gen(function* () {
          const named = [...new Set(yield* Effect.forEach(set.ids, accountIdNow))]
          // A profile on a worker counts only where turns may run on workers.
          const reachable = (yield* store.list({ kind })).filter(entry => entry.account.host === localHost || remoteTurns === true)
          const stored = reachable.map(entry => entry.account.id)
          const known = named.filter(id => stored.includes(id))
          const others = set.rest === 'any' ? stored.filter(id => !named.includes(id)) : []
          // The account a person chose for this thread leads, then the one whose cache holds it, wherever the agent may use them.
          const leads = [yield* store.pinnedFor(input.threadId, kind), input.warmAccount ?? null]
          const lead = [...new Set(leads)].flatMap(id => (id !== null && [...known, ...others].includes(id) ? [id] : []))
          const rest = known.filter(id => !lead.includes(id))
          const listed: ReadonlyArray<AccountTier> = set.order === 'best' ? [{ only: rest, best: true }] : rest.map(id => ({ only: [id], best: false }))
          const first: ReadonlyArray<AccountTier> = lead.map(id => ({ only: [id], best: false }))
          const tiers = [...first, ...listed, { only: others.filter(id => !lead.includes(id)), best: true }].filter(tier => tier.only.length > 0)
          const refusals: Array<ExternalAccountUnavailable> = []
          // Sequential and early-exit on purpose: the first step with a usable account answers the turn.
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const tier of tiers) {
            const answer = yield* leaseOne(agent, kind, input, tier).pipe(
              Effect.map(Result.succeed),
              Effect.catchTag('ExternalAccountUnavailable', refusal => Effect.succeed(Result.fail(refusal))),
            )
            if (answer._tag === 'Success') {
              const lease = afterSkipping(
                answer.success,
                refusals.flatMap(refusal => refusal.skipped ?? []),
              )
              // One account at a time has nothing to rank: the agent's own list is what ordered it.
              const inListOrder = lease.pick?.by === 'ranked' && !tier.best
              return inListOrder ? { ...lease, pick: { ...lease.pick, strategy: 'listed' } } : lease
            }
            refusals.push(answer.failure)
          }
          // Only an agent that may go on to any other account goes on to API credit.
          const credit = kind === 'vibe' && set.rest === 'any' ? yield* strictCredit(agent, vibeCredit.afterSubscription({ exclude: input.exclude })) : null
          if (credit?._tag === 'Lease') return credit.lease
          const unpaid = (credit?.skipped ?? []).map(entry => `${entry.account} (${entry.reason})`)
          const missing = named.filter(id => !stored.includes(id)).map(id => `${id} is no ${kind} account a turn can use here`)
          const resets = refusals.flatMap(refusal => (refusal.resetAt === undefined ? [] : [refusal.resetAt]))
          const refused = {
            agent,
            message: [`this agent runs only as ${named.join(', ')}`, ...missing, ...refusals.map(refusal => refusal.message), ...unpaid].join('; '),
            hint: `${refusals[0]?.hint ?? 'Add the account (accounts.add).'} Or change the accounts this agent may use on its page (Agents).`,
          }

          return yield* new ExternalAccountUnavailable(resets.length === 0 ? refused : { ...refused, resetAt: Math.min(...resets) })
        })

      /**
       * Until when a strict turn would wait, from the recorded readings alone: the lease's own verdict without its reads, its
       * choice or its record. One account with room, or one whose reading proves nothing, and there is nothing to say.
       */
      const roomAt = (kind: CliKind, input: typeof agentExternalRoom.input.Type) =>
        Effect.gen(function* () {
          // No reset brings a switched-off lane back: the lease refuses it at once instead.
          if (kind === 'vibe' && (yield* accounts.vibeRefusal) !== null) return { waitsUntil: null, proven: false }
          const required = input.requiredAccount === undefined ? undefined : yield* accountIdNow(input.requiredAccount)
          const listed = yield* Effect.forEach(yield* strictHosts(kind), host => accounts.list({ kind, host }))
          const now = yield* Clock.currentTimeMillis
          const views = listed.flat().filter(view => required === undefined || view.account.id === required)
          const verdict = strictQuota(views.map(view => ({ view, now, ...weighed, model: input.model })))

          return { waitsUntil: verdict.eligible.length + verdict.unproven.length > 0 ? null : verdict.resetAt, proven: verdict.proven }
        })

      /** `agent.external.account`: one named account, an agent's own set, or any usable account of the kind. */
      const leaseAccount = (agent: string, kind: CliKind, input: LeaseInput) =>
        Effect.gen(function* () {
          // Before any other rule: the CLI's own login, a named account, a spent plan's API key and a strict wait all end here.
          const vibeOff = kind === 'vibe' ? yield* accounts.vibeRefusal : null
          if (vibeOff !== null)
            return yield* new ExternalAccountUnavailable({ agent, message: `no Vibe turn can start: ${vibeOff.reason}`, hint: vibeOff.hint })
          const set = input.accounts
          if (input.requiredAccount === undefined)
            return yield* set === undefined ? leaseOne(agent, kind, input, undefined) : leaseFromSet(agent, kind, input, set)
          const required = yield* accountIdNow(input.requiredAccount)
          if (set !== undefined && set.rest !== 'any' && !(yield* Effect.forEach(set.ids, accountIdNow)).includes(required))
            return yield* new ExternalAccountUnavailable({
              agent,
              message: `this agent runs only as ${set.ids.join(', ')}, never as ${required}`,
              hint: 'Change the accounts this agent may use on its page (Agents), or run the turn with another agent.',
            })

          // A turn on API credit asks for its key account again by id: `strictLease` knows it, whatever the turn's own quota rule.
          const onCredit = kind === 'vibe' && Option.exists(yield* store.get(required), found => MistralCredit.bills(found.account))
          const lease =
            onCredit || input.strictQuota === true
              ? yield* leaseOne(agent, kind, { ...input, strictQuota: true }, undefined)
              : yield* leaseOne(agent, kind, input, { only: [required], best: false })

          // The ranking saw this one account only: what it says about the others is not why the turn runs here.
          return { ...lease, pick: { by: 'named' as const, strategy: null, skipped: [] } }
        }).pipe(
          Effect.flatMap(lease =>
            Effect.gen(function* () {
              const pin = yield* store.pinnedFor(input.threadId, kind)
              if (pin === null || pin === lease.account || lease.account === null) return lease
              const found = yield* store.get(pin)
              if (Option.isNone(found) || found.value.account.maximums === undefined) return lease
              const now = yield* Clock.currentTimeMillis
              const guard = PlanGuard.verdict({ account: found.value.account, quota: (yield* store.state(pin)).quota, now, ...weighed })

              return guard._tag === 'maximum'
                ? { ...lease, pinNotice: `${pin} reached its ${guard.labels.join(', ')}. This thread continues on ${lease.account}.` }
                : lease
            }),
          ),
          Effect.catchTag('AccountStoreFailure', error => Effect.fail(new ExternalAccountUnavailable({ agent, message: error.message, hint: error.hint }))),
        )

      const strategies = [
        contribute(harnessVersionTargets).impl({ name: 'runtime-targets', run: () => Effect.succeed([]) }),
        contribute(harnessVersions).impl({
          name: 'local-inventory',
          run: input => inventory.read({ refresh: input.refresh, recordedOnly: input.recordedOnly }),
        }),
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
          name: 'expires-first',
          match: { keys: ['expires-first'] },
          run: input => Effect.map(Clock.currentTimeMillis, now => rankBy.expiresFirst(input.candidates, now)),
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
       * process, so routing stays off the discovery path and an idle CLI is never spawned behind a turn. A discovered
       * catalog is stored too, so a plugin reload or a restart starts from it (`restored`) instead of the kept ids.
       */
      const catalogStore = makeCatalogStore(sql)
      const catalogs = yield* Ref.make<Readonly<Record<string, { readonly reading: CatalogReading; readonly at: number; readonly restored?: boolean }>>>(
        Object.fromEntries((yield* catalogStore.all).map(({ kind, accountId, reading, at }) => [`${kind}:${accountId}`, { reading, at, restored: true }])),
      )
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
          configuredAliases: kind === 'claude' ? maintainedAliases.claude : {},
          extraModels: override?.extraModels ?? [],
          // The allow-list, if the person set one: what this kind's profiles may offer and run, whatever a read answers.
          only: override?.only ?? [],
          // Whether the person allows Claude Code's fast mode in this kind's profiles: off unless they say so.
          fastMode: override?.fastMode ?? false,
          // Whether the person lets Claude Code move a flagged turn onto a fallback model: off unless they say so.
          switchModelsOnFlag: override?.switchModelsOnFlag ?? false,
        }
      }
      /**
       * Whether `ai-accounts.cli.<kind>.only` lets this kind run `model`. agy reports the model it runs with its level
       * (`gemini-4-neon-high`) and an older thread may name it so: that is the listed `gemini-4-neon`, unless agy lists the
       * whole id as a model of its own.
       */
      const allowsModel = (kind: CliKind, model: string) =>
        Effect.gen(function* () {
          const { only } = cliOf(kind)
          if (only.length === 0 || only.includes(model)) return true
          const base = kind === 'antigravity' ? AntigravityModels.withoutLevel(model) : undefined
          if (base === undefined || !only.includes(base)) return false
          return !Object.entries(yield* Ref.get(catalogs)).some(([key, entry]) => key.startsWith(`${kind}:`) && entry.reading.ids.includes(model))
        })
      const isCliKind = (kind: AccountKind): kind is CliKind => kind !== 'api'
      /**
       * One profile's catalog, re-read when its record is older than the TTL. A profile that lives on a worker is not
       * read here: a remote read would spend that machine's time without the owner asking.
       */
      const catalogOf = (account: Account, read = true): Effect.Effect<CatalogReading, never, Kernel> => {
        const kind = account.kind
        if (!isCliKind(kind) || account.profileDir === null || account.host !== localHost)
          return Effect.succeed({ ids: [], state: 'unavailable', detail: 'this account has no local CLI profile to read a catalog from' })
        // The installation's additions follow whatever answered, and are never recorded as what the CLI listed. The
        // allow-list cuts the result last, so neither the read nor those additions can offer an id it leaves out.
        return Effect.map(profileCatalogOf({ account, kind, profileDir: account.profileDir, read }), reading => {
          const { extraModels, only } = cliOf(kind)
          return withAllowedModels({ reading, extraModels, only, kind })
        })
      }
      const profileCatalogOf = (input: {
        readonly account: Account
        readonly kind: CliKind
        readonly profileDir: string
        readonly read: boolean
      }): Effect.Effect<CatalogReading, never, Kernel> =>
        Effect.gen(function* () {
          const { account, kind, profileDir, read } = input
          const key = `${kind}:${account.id}`
          const lastRead = (yield* Ref.get(catalogs))[key]
          // Codex and Vibe refresh their own cache when they run: a newer fetch there beats this plugin's last read, with no
          // process, and a CLI with no catalog read of its own answers from its cache however old.
          const cache = profileModelCacheOf(kind)
          const cached =
            cache === undefined ? Option.none() : Option.flatMap(yield* Effect.option(fs.readFileString(path.join(profileDir, cache.file))), cache.parse)
          if (cache?.alone === true && Option.isSome(cached)) return cached.value.reading
          const recorded = Option.isSome(cached) && (lastRead === undefined || cached.value.at > lastRead.at) ? cached.value : lastRead
          const now = yield* Clock.currentTimeMillis
          if (recorded !== undefined && now - recorded.at < catalogTtl) return recorded.reading
          // Listing models never starts a CLI (owner round 37): the last reading, however old, else nothing yet.
          if (!read) {
            const { configured, configuredAliases } = cliOf(kind)
            return (
              recorded?.reading ??
              (configured.length === 0
                ? { ids: [], state: 'unread', detail: `${kind} models not read yet: AI accounts reads them.` }
                : {
                    ids: configured,
                    aliases: configuredAliases,
                    state: 'configured',
                    detail: `${kind} models: the ${configured.length} id(s) AI accounts keeps, until its CLI is read.`,
                  })
            )
          }
          return yield* readProfileCatalog({ account, kind, profileDir, timeout: catalogTimeout })
        })
      /** Starts one profile's CLI for its catalog and records the answer. `keepLast`: a read that failed leaves the last list. */
      const readProfileCatalog = (input: {
        readonly account: Account
        readonly kind: CliKind
        readonly profileDir: string
        readonly timeout: number
        readonly keepLast?: boolean
      }): Effect.Effect<CatalogReading, never, Kernel> =>
        Effect.gen(function* () {
          const { account, kind, profileDir } = input
          const key = `${kind}:${account.id}`
          const now = yield* Clock.currentTimeMillis
          const cli = cliOf(kind)
          const reading = yield* readCatalog({
            kind,
            binary: cli.binary,
            args: cli.args,
            configured: cli.configured,
            configuredAliases: cli.configuredAliases,
            environment: accounts.environmentOf(account),
            directory: profileDir,
            runner: localRunner,
            timeout: input.timeout,
          })
          const last = (yield* Ref.get(catalogs))[key]
          if (input.keepLast === true && reading.state !== 'discovered' && last?.reading.state === 'discovered') {
            yield* Ref.update(catalogs, current => ({ ...current, [key]: { ...last, at: now } }))
            return last.reading
          }
          yield* Ref.update(catalogs, current => ({ ...current, [key]: { reading, at: now } }))
          yield* catalogStore
            .put({ accountId: account.id, reading, at: now })
            .pipe(Effect.catch(cause => Effect.logDebug('the model catalog was read but not stored; a reload reads it again', cause)))

          return reading
        })
      /**
       * Listing models never starts a CLI, and an Antigravity list always has kept ids to show, so nothing would ever ask
       * agy for the models Google added since. `catalogFollowMs` reads it that often, away from pickers and turns.
       */
      const catalogFollow = decoded.catalogFollowMs
      const followCatalogs = Effect.gen(function* () {
        if (catalogFollow === undefined || decoded.cli?.antigravity?.models !== undefined) return
        const held = yield* store.list({ kind: 'antigravity', host: localHost, enabled: true })
        yield* Effect.forEach(
          held,
          ({ account }) =>
            Effect.gen(function* () {
              const last = (yield* Ref.get(catalogs))[`antigravity:${account.id}`]
              // A login that did not answer yet may be signed in by now: it is asked again within the hour.
              const every = last?.reading.state === 'discovered' ? catalogFollow : Math.min(catalogFollow, 60 * minute)
              if (account.profileDir === null || (last !== undefined && (yield* Clock.currentTimeMillis) - last.at < every)) return
              yield* readProfileCatalog({
                account,
                kind: 'antigravity',
                profileDir: account.profileDir,
                // Nobody waits on this read, and it goes through the network: a slow line gets longer than a picker would give it.
                timeout: Math.max(catalogTimeout, 20_000),
                keepLast: true,
              })
            }),
          { discard: true },
        )
      }).pipe(Effect.catchCause(cause => Effect.logWarning('the background model list read failed; the next one retries', { cause })))
      if (catalogFollow !== undefined && Object.values(agents).includes('antigravity')) {
        const handle = yield* KernelHandle
        const look = Effect.flatMap(handle.ready, kernel => Effect.provideService(followCatalogs, Kernel, kernel))
        // Sleep first: a boot never pays for a process start, and a command that ends at once never reads.
        yield* Effect.forkScoped(look.pipe(repeatWhileCurrent(handle, Math.min(catalogFollow, 10 * minute), { waitFirst: true })))
      }
      /**
       * What a provider's list is read from, and where it bites: the list set now (`null` when nobody set one), the ids
       * that provider's CLI offers, the aliases among them, and the accounts that follow it. Reads the recorded catalog
       * only, so it never starts a CLI.
       */
      const providerListState = (kind: CliKind) =>
        Effect.gen(function* () {
          const stored = yield* store.list({ kind })
          const { only, configured, configuredAliases } = cliOf(kind)
          const local = stored.filter(entry => entry.account.host === localHost && entry.account.enabled && entry.account.profileDir !== null)
          const first = local[0]
          const catalog =
            first === undefined
              ? { ids: configured, aliases: configuredAliases }
              : yield* Effect.map(profileCatalogOf({ account: first.account, kind, profileDir: first.account.profileDir ?? '', read: false }), read => ({
                  ids: read.ids,
                  aliases: read.aliases,
                }))

          return { stored, local, list: only.length === 0 ? null : [...only], offered: [...catalog.ids], aliases: catalog.aliases }
        })

      /**
       * Whether a profile's record says it carries `list`: the list we wrote into it, or no list at all once it was
       * cleared. A record that shows neither still leaves a list of ours in that file, so the profile counts as one that
       * does not carry the list and a person is told rather than promised.
       */
      const profileCarriesList = (record: ClaudeAllowRecord | null, list: ReadonlyArray<string> | null) => {
        const wrote = record?.wrote.availableModels
        if (list === null) return wrote === undefined

        return wrote !== undefined && JSON.stringify(wrote) === JSON.stringify(list)
      }

      /**
       * One provider's allowed models, for the row the Accounts page draws: the list a person set, the ids that
       * provider's CLI answers (its recorded catalog, or the ids this build keeps when nobody read it), the accounts
       * that follow it, and how many of them do not carry it yet. Never starts a CLI.
       */
      const providerModelsOf = (kind: AccountKind, saved?: { readonly list: ReadonlyArray<string> | null }) =>
        Effect.gen(function* () {
          if (!isCliKind(kind))
            return yield* new InvalidAccount({
              message: 'a provider list covers the subscription CLIs; an API key limits itself',
              hint: 'Limit an API-key account to named models with `notre accounts update <id> --models …` (accounts.update).',
            })
          const state = yield* providerListState(kind)
          // A change answers the list it just saved: this generation read the setting before that write, and the next
          // generation (the one a saved setting applies to) reads the same list from it.
          const { stored, local, offered, aliases } = state
          const list = saved === undefined ? state.list : saved.list
          // A Claude profile carries the list itself, so one that cannot show it is one whose own `claude` still offers
          // the models the list leaves out — a profile that never took it, and a profile still holding a cleared list.
          const outOfSync =
            kind !== 'claude'
              ? 0
              : (yield* Effect.forEach(
                  local,
                  entry => Effect.map(store.claudeAllowRecord(entry.account.profileDir ?? ''), record => !profileCarriesList(record, list)),
                  { concurrency: 2 },
                )).filter(missing => missing).length

          return ProviderLists.answer({
            kind,
            accounts: stored.map(entry => entry.account.id),
            list,
            catalog: { ids: offered, aliases },
            enforcedBy: kind === 'claude' ? 'claude-profile' : 'app',
            outOfSync,
          })
        })
      /** Where a change an agent asks for is kept; absent on a bare kernel, where a yes covers the call itself. */
      const kept = Option.getOrUndefined(yield* Effect.serviceOption(ApprovedChanges))
      /**
       * The `ai-accounts.cli` field as it applies now, read through `config.resolve` so a profile's or a project's value
       * counts: a write states the whole field, and stating one from the boot config alone would drop them.
       */
      const cliFieldNow: Effect.Effect<Schema.Json, never, Kernel> = Effect.gen(function* () {
        if (!(yield* hasOperation(configResolve.id))) return null
        const kernel = yield* Kernel

        return yield* kernel.invoke(configResolve, { key: providerListKey }).pipe(
          Effect.map(resolved => resolved.value),
          Effect.orElseSucceed(() => null),
        )
      })
      /**
       * Writes one provider's list where every account reads it: the plugin's own `cli` setting, through the config
       * plugin, which validates it before anything is stored. Every other provider and every other field of this one is
       * written back as it stands, and `null` takes this provider's `only` away, so every model is allowed again.
       */
      const writeProviderList = (kind: CliKind, value: ReadonlyArray<string> | null) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const written = ProviderLists.write(yield* cliFieldNow, kind, value)

          return yield* kernel.invokeEncoded(written.step.operationId, written.step.input).pipe(
            Effect.mapError(
              error =>
                new InvalidAccount({
                  message: `the ${kind} list could not be saved: ${
                    'message' in error && typeof error.message === 'string' && error.message !== '' ? error.message : error._tag
                  }`,
                  hint: 'Every setting is written by the config plugin: `notre plugins enable config`, or `notre accounts models allow` once it is on.',
                }),
            ),
          )
        })

      /**
       * What one change of a list writes, as the card asks for it: the whole `ai-accounts.cli` field before and after,
       * the query that says what holds now, and the call that puts the field back. The service writes the value a person
       * was shown and refuses one that moved in between, so nobody approves one list and gets another.
       */
      const listSetting = (kind: CliKind, saved: ReadonlyArray<string> | null) =>
        Effect.gen(function* () {
          const before = yield* cliFieldNow
          const written = ProviderLists.write(before, kind, saved)
          const read = yield* step(configResolve, { key: providerListKey })
          const back: ChangeStep =
            before === null
              ? { operationId: 'config.unset', input: { key: providerListKey } }
              : { operationId: 'config.set', input: { key: providerListKey, value: before } }
          const setting: ChangedSetting = { key: providerListKey, before, after: written.value, read, write: written.step }
          const undo: ChangeUndo = { steps: [back], read }

          return { setting, undo }
        })

      /**
       * What a refused yes says: a field that moved after the person was asked is asked again, and any other refusal of
       * the service (a yes already used, a day gone) keeps its own words and the next step it names.
       */
      const notSaved = (kind: CliKind, error: { readonly message: string; readonly hint: string }) =>
        error.message.includes('changed after the person was asked')
          ? new InvalidAccount({
              message: `the ${kind} list changed since this was asked, ask again`,
              hint: 'Nothing was written: ask for the change again, and the card shows the list as it stands now.',
            })
          : new InvalidAccount({ message: error.message, hint: error.hint })

      /**
       * What a settled change says when a profile did not take the list: the list is saved, so a person is not promised
       * a limit that is not there yet.
       */
      const unsettledNote = (failed: number | null): string => {
        if (failed === 0) return ''
        if (failed === null) return 'The list is saved, but its Claude profiles could not be settled: they keep the earlier list until the next start.'

        return `${failed === 1 ? '1 Claude profile' : `${failed} Claude profiles`} could not be written: ${
          failed === 1 ? 'it keeps' : 'they keep'
        } the earlier list until the next start.`
      }

      /** The write one answered change makes, and the provider as it reads afterwards. */
      const applyProviderModels = (change: typeof accountsModelsAllow.input.Type) =>
        Effect.gen(function* () {
          if (!isCliKind(change.kind))
            return yield* new InvalidAccount({
              message: 'a provider list covers the subscription CLIs; an API key limits itself',
              hint: 'Limit an API-key account to named models with `notre accounts update <id> --models …` (accounts.update).',
            })
          const kind = change.kind
          const { list, offered, aliases } = yield* providerListState(kind)
          const after = ProviderLists.after({ list, offered, aliases, change })
          const refusal = ProviderLists.refusal({ kind, after })
          // A change that cannot be applied never reaches a card: an answer would only be met with an error.
          if (refusal !== null) return yield* new InvalidAccount(refusal)
          if (after._tag === 'unchanged') {
            const answer = yield* providerModelsOf(kind)

            return {
              ...answer,
              note:
                after.why === 'every model'
                  ? `every ${kind} model is already allowed, so nothing changes`
                  : `the ${kind} list already holds those models, so nothing changes`,
            }
          }
          const saved = after._tag === 'list' ? after.ids : null
          // What a person said yes to is what is written: the service stores the value the card showed, and refuses a
          // field that moved since instead of writing under a yes nobody gave for it. A call with no yes behind it (a
          // person's own change) writes the list as it stands now.
          const request = yield* kept === undefined ? Effect.succeed(undefined) : kept.covered
          if (kept === undefined || request === undefined) yield* writeProviderList(kind, saved)
          else yield* kept.save(request).pipe(Effect.mapError(error => notSaved(kind, error)))
          // Claude Code keeps its own copy of the list in every profile: a change of the list takes effect on all of them
          // now, and a profile that keeps keys we cannot prove we wrote is named rather than reported as lifted.
          const left: { readonly accounts: ReadonlyArray<string>; readonly keys: ReadonlyArray<string>; readonly failed: number | null } =
            kind === 'claude'
              ? yield* settleEveryClaudeProfile(saved ?? []).pipe(Effect.orElseSucceed(() => ({ accounts: [], keys: [], failed: null })))
              : { accounts: [], keys: [], failed: 0 }
          const note = [ProviderLists.leftInPlaceNote(left.accounts, left.keys), unsettledNote(left.failed)].filter(line => line !== '').join(' ')
          const leftInPlace = { accounts: [...left.accounts], keys: [...left.keys] }
          const answer = yield* providerModelsOf(kind, { list: saved })

          return note === '' ? { ...answer, leftInPlace } : { ...answer, leftInPlace, note }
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
        antigravity: null,
        api: '',
      } satisfies Readonly<Record<AccountKind, string | null>>
      /** Whether `id` is an operation of this kernel: the models plugin is optional next to ai-accounts. */
      const hasOperation = (id: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel

          return Option.isSome(yield* Effect.option(kernel.operation(id)))
        })
      /** The reasoning efforts `id` takes on a kind's CLI: what its last reading says, else what this plugin keeps for it. */
      const effortsOf = (kind: CliKind, reading: CatalogReading, id: string): ReadonlyArray<ReasoningEffort> =>
        reading.efforts?.[id] ?? maintainedEffortsOf(kind, id)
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
              models: listed.map(model => ({ id: model.id, contextWindow: model.contextWindow ?? null, efforts: model.efforts ?? [] })),
              state: 'discovered',
              detail: `${listed.length} models from ${account.provider}.`,
            }
          }
          const { kind } = account
          const reading = yield* catalogOf(account)
          const models = yield* Effect.forEach(
            reading.ids,
            id =>
              Effect.map(limitsKnown ? windowOf(account, id) : Effect.succeed(null), contextWindow => ({
                id,
                contextWindow,
                efforts: effortsOf(kind, reading, id),
              })),
            { concurrency: 8 },
          )

          return { models, state: reading.state, detail: reading.detail }
        })
      const curation = makeModelCuration({ agents, store, catalogOf: curationCatalog })
      /** A catalog nobody could read: the agent's row stays, with the reason and no invented ids. */
      const noCatalog = (detail: string): ExternalModelCatalog => ({ choices: [], state: 'unavailable', detail })
      /**
       * Whether a recorded reading says who can run a model: a read that listed nothing is not evidence either way, and
       * only the lane the agent's CLI runs as decides (a spent API credit beside a live Vibe allowance keeps it usable).
       */
      const usable = (view: AccountView, now: number) =>
        view.account.enabled &&
        view.auth?.state !== 'unauthenticated' &&
        QuotaLanes.blockFor({ quota: view.quota, now, route: QuotaLanes.routeOf({ kind: view.account.kind, provider: view.account.provider }) }) === null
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
            return noCatalog(`No enabled ${kind} account: add one (accounts.add), sign it in (accounts.signIn), then enable it (accounts.enable).`)
          const now = yield* Clock.currentTimeMillis
          const read = yield* Effect.forEach(
            views,
            view =>
              Effect.flatMap(catalogOf(view.account, start), reading =>
                Effect.map(curation.pickerChoicesOf(view.account.id, reading.ids), offered => ({ view, reading, offered })),
              ),
            { concurrency: 'unbounded' },
          )

          const merged = new Map<
            string,
            {
              source: 'discovered' | 'configured'
              accounts: Array<string>
              available: boolean
              efforts: ReadonlyArray<ReasoningEffort>
              favorite: boolean
              position: number
            }
          >()
          // Each account offers its ids as its Models tab lists them: hidden ones left out, favourites first, then its own
          // order. Merged, a favourite on any account leads, then the best place any account gives the model.
          for (const { view, reading, offered } of read)
            offered.forEach(({ id, favorite }, position) => {
              const listed = reading.state === 'discovered' && !(reading.extra ?? []).includes(id)
              const known = merged.get(id) ?? {
                source: listed ? ('discovered' as const) : ('configured' as const),
                accounts: [],
                available: false,
                efforts: [],
                favorite: false,
                position,
              }
              merged.set(id, {
                source: known.source === 'discovered' || listed ? 'discovered' : 'configured',
                accounts: [...known.accounts, view.account.id],
                available: known.available || usable(view, now),
                efforts: Efforts.among([...known.efforts, ...effortsOf(kind, reading, id)]),
                favorite: known.favorite || favorite,
                position: Math.min(known.position, position),
              })
            })
          // An alias resolves to what the first reading that names it says: one CLI build per machine answers the same.
          const descriptions = new Map<string, string>()
          for (const { reading } of read)
            for (const [id, text] of Object.entries(reading.descriptions ?? {})) if (!descriptions.has(id)) descriptions.set(id, text)
          const resolved = new Map<string, string>()
          for (const { reading } of read) for (const [alias, id] of Object.entries(reading.aliases ?? {})) if (!resolved.has(alias)) resolved.set(alias, id)
          const states = read.map(entry => entry.reading.state)
          // The furthest any profile's read got: one discovered list wins over configured ids, those over an unread one.
          const state: ExternalModelCatalog['state'] =
            (['discovered', 'configured', 'unread', 'excluded'] as const).find(each => states.includes(each)) ?? 'unavailable'
          const details = [...new Set(read.map(entry => entry.reading.detail))]
          return {
            choices: [...merged]
              .toSorted(([, left], [, right]) => Number(right.favorite) - Number(left.favorite) || left.position - right.position)
              .map(([id, { source, accounts, available, efforts }]) => {
                const resolves = resolved.get(id)
                const description = descriptions.get(id) ?? (resolves === undefined ? undefined : descriptions.get(resolves))
                return {
                  id,
                  source,
                  accounts,
                  available,
                  efforts,
                  ...(description === undefined ? {} : { description }),
                  ...(resolves === undefined ? {} : { resolves }),
                }
              }),
            state,
            detail: details.slice(0, 2).join(' '),
          }
        }).pipe(
          // A store that cannot be read leaves the catalog unknown instead of failing `agents.list`: a picker then shows
          // the agent's own row, and the account commands report the store's own failure.
          Effect.catch(error => Effect.succeed(noCatalog(error.message))),
        )
      /**
       * A UI read of the owner's accounts: a caller that reached this kernel through a server needs `accounts.next` in
       * its grant; the person at this machine (and the owner's own session, which hands no grant) may ask. An invited
       * guest holds neither, and the refusal names the way in.
       */
      const nextCaller = Effect.gen(function* () {
        const grant = yield* CallerGrant
        if (grant === undefined || grant.has(accountsNext.id)) return Verdict.allow

        return Verdict.deny(
          'accounts.next reads the account quotas of this installation: open the web UI (`notre serve`) as the owner, or grant this caller accounts.next.',
        )
      })
      /**
       * A subscription login is the owner's: only a caller rooted at the owner leases one (the person at the keyboard, the
       * owner's session, or a trigger, agent or task they started). A turn a grant started keeps API keys and free routes.
       */
      const ownerSubscription = Effect.map(callerRootedAtOwner, owner =>
        owner
          ? Verdict.allow
          : Verdict.deny(
              "a subscription account is the owner's: only the installation owner, or a trigger, agent or task the owner started, may lease one; a paired device, token, guest or other installation runs on an API key instead (`notre accounts add --kind api`)",
            ),
      )
      const agentIntegration = Object.entries(agents).flatMap(([agent, kind]) => [
        // The runtime starts the CLI this plugin reads accounts with, so `cli.<kind>.binary` is one setting for both.
        contribute(agentExternalCli).impl({
          name: `cli-${agent}`,
          match: { keys: [agent] },
          run: () => {
            const override = decoded.cli?.[kind]
            // A model list alone leaves the runtime on its own CLI: only a binary or leading args change what it starts.
            return Effect.succeed(
              override === undefined || (override.binary === undefined && override.args === undefined)
                ? null
                : { binary: override.binary ?? drivers[kind].binary, args: override.args ?? [] },
            )
          },
        }),
        contribute(agentExternalAccount).impl({ name: `account-${agent}`, match: { keys: [agent] }, run: input => leaseAccount(agent, kind, input) }),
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
        contribute(agentExternalPlanCheck).impl({
          name: `plan-check-${agent}`,
          match: { keys: [agent] },
          run: input =>
            accounts.planCheck(input.account, input.model).pipe(
              Effect.catch(error =>
                Effect.as(
                  Effect.logWarning('could not check the plan of a running turn; it goes on and is checked again', {
                    account: input.account,
                    error: error._tag,
                  }),
                  { stop: null, nextCheckMs: 60_000 },
                ),
              ),
            ),
        }),
        // A CLI may move a session to a model of its own accord (Claude Code's fast mode switches a model that takes no
        // fast mode to one that does): the runtime asks this before it adopts what the CLI reported.
        contribute(agentExternalModelAllowed).impl({
          name: `model-allowed-${agent}`,
          match: { keys: [agent] },
          run: input =>
            Effect.gen(function* () {
              if (yield* allowsModel(kind, input.model)) return { allowed: true, message: '' }
              const where = input.account === null ? `on ${kind} CLI sessions` : `on the ${kind} account ${input.account}`

              return {
                allowed: false,
                message: `${input.model} is not one of the models this installation allows ${where} (ai-accounts.cli.${kind}.only holds ${cliOf(kind).only.join(', ')}).`,
              }
            }),
        }),
        contribute(agentExternalRoom).impl({
          name: `room-${agent}`,
          match: { keys: [agent] },
          run: input =>
            roomAt(kind, input).pipe(
              Effect.catch(error =>
                Effect.as(Effect.logWarning('could not read whether an account has room; nothing is claimed about it', { agent, error: error._tag }), {
                  waitsUntil: null,
                  proven: false,
                }),
              ),
            ),
        }),
        contribute(agentExternalAccountFailed).impl({
          name: `account-failed-${agent}`,
          match: { keys: [agent] },
          run: input =>
            accounts.markRefused({ account: input.account, refusal: input.reason, message: input.message.slice(0, 500) }).pipe(
              // A per-model quota spends one group of models, not the account: the turn fails with the CLI's own message.
              Effect.as({ retry: input.reason !== 'quota' || drivers[kind].quotaPerModel !== true }),
              Effect.catch(error =>
                Effect.as(Effect.logWarning('could not record the refused account; not retrying another one', { account: input.account, error: error._tag }), {
                  retry: false,
                }),
              ),
            ),
        }),
        contribute(agentExternalSessionCarry).impl({
          name: `session-carry-${agent}`,
          match: { keys: [agent] },
          run: input =>
            Effect.gen(function* () {
              /** The profile an account's CLI keeps its sessions in, on this machine; the default login's for null. */
              const profileOf = (account: string | null) =>
                account === null
                  ? Effect.succeed(settings.defaultProfiles[kind])
                  : Effect.map(store.get(account), found =>
                      Option.isSome(found) && found.value.account.host === localHost ? found.value.account.profileDir : null,
                    )
              if (kind !== 'claude') return { carried: false, detail: `${kind} sessions are not carried between profiles` }
              const from = yield* profileOf(input.from)
              const to = yield* profileOf(input.to)
              if (from === null || to === null) return { carried: false, detail: 'both profiles must live on this machine' }
              if (from === to) return { carried: true, detail: 'both accounts share one profile' }
              return yield* SessionCarry.claude({ fs, path, spawner, platform: host.platform, from, to, sessionId: input.sessionId })
            }).pipe(Effect.catch(error => Effect.succeed({ carried: false, detail: `the session could not be copied: ${error.message}` }))),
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
      const unmappedCli = contribute(agentExternalCli).impl({ name: 'cli-unmapped', strength: 'default', run: () => Effect.succeed(null) })

      // The keys DSH saved, read at call time for a `secret:NAME` nothing else holds (an account imported from DSH).
      const dshCredentials = decoded.dshCredentials === false ? undefined : Option.getOrUndefined(yield* dshLocations)

      return [
        // The status bar's account chips: a kernel without the layout plugin skips them (`contributeUi` is guarded).
        contributeUi({
          plugin: 'ai-accounts',
          entries: [
            accountStatusChips,
            routeChip,
            setupAccounts,
            accountsPanel,
            quotaPanel,
            accountsSettingsSection,
            harnessesSettingsSection,
            usageHiddenCommand,
          ],
        }),
        unmapped,
        unmappedModels,
        unmappedCli,
        contribute(accountAnnouncement).impl({ name: 'no-announcement', run: () => Effect.succeed(null) }),
        contribute(accountsList).impl({ name: 'sqlite', run: input => reconciling.pipe(Effect.andThen(accounts.list(input))) }),
        contribute(accountsRemoved).impl({ name: 'sqlite', run: input => store.removalsFor(input.ids) }),
        contribute(accountsWatch).impl({
          name: 'pubsub',
          run: () =>
            Stream.unwrap(
              Effect.gen(function* () {
                const changes = yield* PubSub.subscribe(store.changes)
                const elsewhere = yield* PubSub.subscribe(otherServerChanges)
                const working = yield* PubSub.subscribe(workingAccounts)
                // Its own changes pass meanwhile; the watch follows once each of the three does.
                const all = Effect.all([RcRef.get(comparing), countWorking], { concurrency: 'unbounded' })
                yield* Effect.forkScoped(Effect.andThen(all, following(accountsWatch)))

                return Stream.mergeAll([Stream.fromSubscription(changes), Stream.fromSubscription(elsewhere), Stream.fromSubscription(working)], {
                  concurrency: 'unbounded',
                })
              }),
            ),
        }),
        threadFactsContribution,
        contribute(accountsThread).impl({
          name: 'sqlite',
          run: input => Effect.map(threadAccounts(store, agents, input.thread), found => ({ accounts: found })),
        }),
        contribute(accountsUseForThread).impl({
          name: 'sqlite',
          run: input =>
            Effect.gen(function* () {
              const found = yield* store.get(input.account)
              if (Option.isNone(found)) return yield* new AccountNotFound({ account: input.account, hint: 'Pick an account `notre accounts list` prints.' })
              const { id, kind } = found.value.account
              const runtimes = Object.entries(agents).flatMap(([agent, runs]) => (runs === kind ? [agent] : []))
              const limit = input.release === true ? null : yield* accountsAgentStopsAt(input.thread, runtimes)
              if (limit !== null && !(yield* Effect.forEach(limit.ids, accountIdNow)).includes(id))
                return yield* new InvalidAccount({
                  message: `${limit.agent}, the agent of this thread, runs only as ${limit.ids.join(', ')}, so ${id} was not chosen`,
                  hint: 'Choose one of those, or change the accounts this agent may use on its page (Agents).',
                })
              // Who pins: a person's call is a person's pin, anything else (an agent's turn, a service) is an agent's.
              const setBy = (yield* callerIsPerson) ? 'person' : 'agent'
              yield* store.pin(input.thread, kind, input.release === true ? null : input.account, setBy)
              const answer = { thread: input.thread, kind, account: input.account, pinned: input.release !== true }
              const overruledBy = input.release === true ? null : yield* accountPickedInRoute(input.thread, runtimes)

              return overruledBy === null || overruledBy === id ? answer : { ...answer, overruledBy }
            }),
        }),
        contribute(accountsQuotaHistory).impl({
          name: 'sqlite',
          run: input => Effect.map(store.quotaHistory(input), readings => ({ readings })),
        }),
        contribute(accountsWorking).impl({
          name: 'sqlite',
          run: () => Effect.map(workingNow(store, agents), byAccount => [...byAccount].map(([account, served]) => ({ account, threads: [...served] }))),
        }),
        contribute(accountsAdd).admit({ name: 'spending-person-only', guard: input => SpendingGuard.isForAPerson(accountsAdd.id, input.id, input) }),
        contribute(accountsAdd).impl({
          name: 'sqlite',
          // A profile a person adds carries this installation's settings from that moment: a `claude` run beside us in it
          // offers no model the list leaves out, and fast mode and the flagged-turn fallback are off there too, before its
          // first turn.
          run: input =>
            accounts.add(input).pipe(
              Effect.tap(added => writeClaudeProfileOf(added)),
              Effect.tap(() => SpendingGuard.tell(accountsAdd.id, input.id, input)),
            ),
        }),
        contribute(accountsDetect).impl({ name: 'files', run: () => reconciling.pipe(Effect.andThen(accounts.detect())) }),
        contribute(accountsAdopt).impl({
          name: 'sqlite',
          // An adopted login is a profile a person may run from that moment, so it carries this installation's settings at
          // once, as a profile `accounts.add` makes does — rather than waiting for the next start.
          run: input =>
            accounts.adopt(input).pipe(
              Effect.tap(adopted => Effect.forEach(adopted.adopted, account => writeClaudeProfileOf(account), { concurrency: 2, discard: true })),
              Effect.map(adopted => ({ ...adopted, runtimesEnabled: false })),
            ),
        }),
        contribute(accountsMergeHomes).impl({
          name: 'sqlite',
          run: input =>
            mergeHomes({ store, apply: input.apply === true, locations: referencePlaces }).pipe(
              Effect.provideService(SqlClient.SqlClient, sql),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
        }),
        homesDoctor(store),
        contribute(accountsImportFrom).impl({
          name: 'dsh',
          run: input =>
            importFromDsh(input).pipe(
              // Only an applied import changes accounts; a preview changes nothing and tells nobody.
              Effect.tap(() => (input.apply === true ? PersonGate.tell(dshImportStep) : Effect.void)),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
        }),
        contribute(accountsDeclare).impl({ name: 'sqlite', run: input => accounts.declare(input) }),
        contribute(accountsSignIn).impl({ name: 'cli', run: input => accounts.login(input) }),
        contribute(accountsStatus).impl({ name: 'cli', run: input => accounts.status(input.account) }),
        contribute(accountsModels).admit({ name: 'person-or-granted', guard: () => modelsCaller }),
        contribute(accountsModels).impl({ name: 'opencode-cli', run: input => models.models(input.account) }),
        ...guardHookContributions(store),
        contribute(accountsQuota).impl({ name: 'cli', run: input => accounts.quota(input.account) }),
        contribute(accountsEnable).impl({ name: 'sqlite', run: input => accounts.enable(input).pipe(Effect.tap(added => writeClaudeProfileOf(added))) }),
        contribute(accountsDisable).impl({ name: 'sqlite', run: input => accounts.setEnabled(false)(input.account) }),
        contribute(accountsUpdate).admit({
          name: 'spending-person-only',
          guard: input => {
            const window = input.maximumWindow
            if (window === undefined) return SpendingGuard.isForAPerson(accountsUpdate.id, input.account, input)
            return store.get(input.account).pipe(
              Effect.flatMap(found =>
                SpendingGuard.isForAPerson(accountsUpdate.id, input.account, input, Option.getOrUndefined(found)?.account.maximums?.[window]),
              ),
              Effect.catch(() => Effect.succeed(Verdict.deny('Refresh AI accounts and try again.'))),
            )
          },
        }),
        contribute(accountsUpdate).admit({
          name: 'vibe-lane-person-only',
          guard: input => SpendingGuard.vibeLaneIsForAPerson(accountsUpdate.id, input.account, input),
        }),
        contribute(accountsUpdate).impl({
          name: 'sqlite',
          run: input =>
            accounts
              .update(input)
              .pipe(
                Effect.tap(() =>
                  Effect.all([
                    SpendingGuard.tell(accountsUpdate.id, input.account, input),
                    SpendingGuard.vibeLaneTell(accountsUpdate.id, input.account, input),
                  ]),
                ),
              ),
        }),
        contribute(accountsMove).impl({ name: 'sqlite', run: input => accounts.move(input) }),
        contribute(accountsRecovery).impl({ name: 'sqlite', run: input => accounts.recovery(input) }),
        contribute(accountsClearRefusal).impl({ name: 'sqlite', run: input => accounts.clearRefusal(input) }),
        contribute(accountsModelSettings).impl({ name: 'catalog', run: input => curation.read(input) }),
        contribute(accountsModelSettingsUpdate).impl({ name: 'catalog', run: input => curation.update(input) }),
        contribute(accountsModelsAllowed).impl({ name: 'allow-list', run: input => providerModelsOf(input.kind) }),
        contribute(accountsModelsAllow).impl({ name: 'allow-list', run: input => applyProviderModels(input) }),
        // A provider's list changes what every account of it may run, so an agent asks and a person answers: the card
        // names the provider, every model before and after with every id written out, and says it covers every account of
        // that provider. The answer covers that one request, and the next change is asked again.
        contribute(accountsModelsAllow).admit({
          name: 'a-person-answers',
          guard: change =>
            Effect.gen(function* () {
              const { participant } = yield* CurrentInvocation
              // A person acting for themselves answers their own change; an agent, and an agent acting for a person, is
              // asked like any other caller. A model list can spend money (an API-billed model), so full access never
              // skips the ask: `stays` is `money`.
              const step: PersonGateStep = {
                operation: accountsModelsAllow.id,
                step: 'change the models it allows: `accounts.models.allow`',
                undo: 'change the list back: `accounts.models.allow` with the models it had',
                stays: 'money',
              }
              if (yield* PersonGate.allows(step)) return Verdict.allow
              if (!isCliKind(change.kind)) return Verdict.allow
              const kind = change.kind
              const { stored, list, offered, aliases } = yield* providerListState(kind)
              const after = ProviderLists.after({ list, offered, aliases, change })
              const refusal = ProviderLists.refusal({ kind, after })
              // A change that cannot be applied asks nobody: a yes would be answered with an error.
              if (refusal !== null) return Verdict.deny(`${refusal.message}. ${refusal.hint}`)
              // Nothing to write, and nothing to answer: `allow` on a provider nobody limited leaves every model allowed.
              if (after._tag === 'unchanged') return Verdict.allow
              const saved = after._tag === 'list' ? after.ids : null
              const card = {
                title: `Change the models ${kind} allows`,
                // One ask per provider: a second change of the same list is another ask against another stamp.
                target: `provider-models:${kind}`,
                stamp: ProviderLists.stamp({ kind, list, after }),
                rows: [
                  { label: 'Models allowed', now: ProviderLists.full(list, kind), after: ProviderLists.full(saved, kind) },
                  { label: 'What changes', now: '—', after: ProviderLists.describeChange({ kind, before: list, after, offered, aliases }) },
                ],
                notes: [
                  ...(kind === 'claude' ? ['Each Claude Code profile is rewritten at the same time, so its own picker offers the same models.'] : []),
                  ...(stored.length === 0 ? [`No ${kind} account exists yet: the list applies to the first one added.`] : []),
                ],
              }
              const reason = `${participant.kind} ${participant.id} asks to change which models ${kind} allows: ${ProviderLists.describeChange({ kind, before: list, after, offered, aliases })}. Applies to every ${kind} account, now and later.`
              if (kept === undefined) return Verdict.ask(reason, card)
              const { setting, undo } = yield* listSetting(kind, saved)

              return Verdict.ask(reason, yield* kept.open({ operationId: accountsModelsAllow.id, input: change, change: card, setting, undo }))
            }).pipe(
              // A guard answers a verdict, never an error: an accounts table this call cannot read refuses the change
              // rather than letting it through unasked.
              Effect.catchCause(cause =>
                Effect.as(
                  Effect.logWarning('the accounts could not be read, so a change of the list was not put to a person', { cause }),
                  Verdict.deny('the accounts could not be read, so this change was not put to a person: retry when the accounts table is readable.'),
                ),
              ),
            ),
        }),
        contribute(accountsRemove).impl({ name: 'sqlite', run: input => accounts.remove(input) }),
        contribute(accountsMarkRefused).impl({ name: 'sqlite', run: input => accounts.markRefused(input) }),
        contribute(accountsObserveRateLimits).impl({ name: 'sqlite', run: input => accounts.observeRateLimits(input) }),
        contribute(accountsRefresh).impl({ name: 'cli', run: input => accounts.refresh(input) }),
        contribute(accountsNext).admit({ name: 'granted', guard: () => nextCaller }),
        contribute(accountsNext).impl({ name: 'store', run: input => accounts.next(input) }),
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
        whenLoaded(
          contribute(modelsListRender).around({
            name: 'subscription-cli-catalog',
            wrap: next => input =>
              Effect.gen(function* () {
                const args = Schema.decodeUnknownOption(modelsList.input)(input.input)
                const provider = Option.getOrUndefined(args)?.provider
                const requested = ['codex', 'claude-code'].filter(agent => provider === undefined || agent === provider)
                if (requested.length === 0) return yield* next(input)
                const kernel = yield* Kernel
                const catalogs = yield* Effect.forEach(requested, agent =>
                  kernel.invoke(agentExternalModels, { agent }).pipe(
                    Effect.map(catalog => catalog.choices.map(choice => ({ agent, choice }))),
                    Effect.orElseSucceed(() => []),
                  ),
                )
                const choices = catalogs.flat()
                if (choices.length === 0) return yield* next(input)
                const rows = choices
                  .toSorted((left, right) => Number(right.choice.available) - Number(left.choice.available))
                  .map(({ agent, choice }) => ({
                    status: false,
                    text: `${choice.available ? 'ready' : 'unavailable'}\t${choice.id.includes('/') ? choice.id : `${agent}/${choice.id}`}\t${agent}\t${agentNames.get(agent) ?? agent} CLI`,
                  }))
                // These routes run a CLI, not models.invoke. Keep them out of the native provider list and recommender.
                if (provider !== undefined && Array.isArray(input.output) && input.output.length === 0) return { lines: rows }
                const rendered = yield* next(input)

                // A signed-in subscription's models before the rows no account serves, spent ones included (QA 2026-12-11
                // codex-b D: they sat last under 54 `no account` rows). They name the route and whether it answers now, so
                // the `ready … (codex) answers via` line would only repeat them, or contradict them once the quota is spent.
                const replaced = [...new Set(choices.map(row => answersVia(row.agent)))]
                return {
                  lines: [...rows, ...rendered.lines.filter(line => !replaced.some(answer => line.text.includes(answer)))],
                }
              }),
          }),
        ),
        whenLoaded(exposeTools({ name: 'ai-accounts', entries: [...accountModelsExposures, ...guardHookExposures, importFromExposure] })),
        // The harness catalog's accounts rows, next to their operations since wave 6c: marked `harnessDefault` so
        // `mcp.defaultExposures: false` still drops them.
        whenLoaded(exposeTools({ name: 'ai-accounts-catalog', defaults: true, entries: accountsRows })),
        ...(dshCredentials === undefined ? [] : registerSecretBackend(dshCredentialsBackend({ ...dshCredentials, fs }))),
        subscriptionRoute({ agents, list: accounts.list({ host: localHost }), status: accounts.status }),
        ...adoptRuntimes(agents),
        ...accountQuotaSource.map(whenLoaded),
      ]
    }),
  })
