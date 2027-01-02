import { pluginKvTransfer } from '@notrecode/storage/plugin-kv'
import { ConfigStore, type ConfigStoreShape, LiveConfig, RuntimeConfig, TrustStore } from '@notrecode/runtime-contracts/services'
import { contribute } from '@notrecode/kernel/contribution'
import { isLoaded, KernelHandle, type KernelHandleShape } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { processState } from '@notrecode/kernel/process-state'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { SettingsRehearsal } from '@notrecode/runtime-contracts/settings-rehearsal'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { type BuiltinPlugin, Secrets } from '@notrecode/runtime'
import { Config, ConfigProvider, Context, Effect, FileSystem, Layer, Option, Path, PubSub, Schema, Semaphore, Stream } from 'effect'
import {
  configChanges,
  configDiff,
  configExport,
  configGet,
  configImport,
  configValues,
  configLocation,
  configSchema,
  configSearch,
  configSet,
  configHistory,
  configRevert,
  configUndo,
  configUnset,
  configWrite,
  operations,
} from './contracts.ts'
import { entries as catalogRows } from './exposures.ts'
import { ConfigHistory } from './history.ts'
import {
  codeSettingsSection,
  fleetSwitchCommand,
  historyPanel,
  keybindingsSettingsSection,
  portableSettingsSection,
  profileSettingsSection,
} from './ui-metadata.ts'
import type { ConfigChange } from './contracts.ts'
import {
  profileOperations,
  profilesCreate,
  profilesDiff,
  profilesExport,
  profilesGet,
  profilesImport,
  profilesList,
  profilesRemove,
  profilesUpdate,
  profilesUse,
  ProfileRefused,
  type ProfileWritten,
} from './profile-contracts.ts'
import { profileExposures } from './profile-exposures.ts'
import { PersonalFields, type PersonalViewer } from './personal.ts'
import { makeProfileService } from './profiles.ts'
import { SettingsCatalog } from './registry.ts'
import { PortableSections } from './sections.ts'
import { ConfigAccess, type LiveOutcome, makeConfigService } from './service.ts'
import { ConfigStores } from './store.ts'

export interface ConfigPluginOptions {
  /** The built-in list the runtime booted with: their switches and config Schemas become settings. */
  readonly builtins: ReadonlyArray<BuiltinPlugin>
  /** Where documents live. Default: the runtime's `ConfigStore` (the one it boots and live-reloads from). */
  readonly store?: Layer.Layer<ConfigStore>
}

/** A plugin manager list (`plugins.list`, `packs.list`), when an operation serves it; `null` keeps the caller working without one. */
const listFrom = (handle: KernelHandleShape, operation: 'plugins.list' | 'packs.list', without: string) =>
  Effect.gen(function* () {
    const kernel = yield* handle.current
    if (!(yield* isLoaded(kernel, operation))) return null
    const listed = yield* kernel.invokeEncoded(operation, {})
    return yield* Schema.decodeUnknownEffect(Schema.Json)(listed)
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning(`${operation} failed; ${without}. Check \`notre ops run ${operation}\`.`, cause), null)))

const installedFrom = (handle: KernelHandleShape) => listFrom(handle, 'plugins.list', 'the export carries no installed plugin list')

const decodeGrants = Schema.decodeUnknownEffect(Schema.Array(Schema.Struct({ id: Schema.String, granted: Schema.Array(Schema.String) })))

const grantsFrom = (handle: KernelHandleShape) =>
  Effect.gen(function* () {
    const kernel = yield* handle.current
    if (!(yield* isLoaded(kernel, 'plugins.permissions'))) return null
    const listed = yield* kernel.invokeEncoded('plugins.permissions', {})
    return yield* decodeGrants(listed)
  }).pipe(Effect.catchCause(() => Effect.succeed(null)))

/** `sharing.status`'s answer, as far as the way back to solo reads it: the mode the home is in. */
const decodeSharingMode = Schema.decodeUnknownOption(Schema.Struct({ mode: Schema.String }))

/** `sharing.status`'s answer as `config.get` reads it: whether the installation shares. */
const decodeSharingOn = Schema.decodeUnknownOption(Schema.Struct({ on: Schema.Boolean }))

/**
 * Whether the installation shares, as the plugin manager's `sharing.status` resolves it. `undefined` without that
 * operation or when it fails: `config.get` then keeps the shipped defaults rather than claim a value it could not read.
 */
const sharingOf = (handle: KernelHandleShape) =>
  Effect.gen(function* () {
    const kernel = yield* handle.current
    if (!(yield* isLoaded(kernel, 'sharing.status'))) return undefined
    const status = decodeSharingOn(yield* kernel.invokeEncoded('sharing.status', {}))

    return Option.getOrUndefined(status)?.on
  }).pipe(Effect.orElseSucceed((): boolean | undefined => undefined))

/** A refusal's encoded body, one field at a time: a body whose hint is missing still says why, and the other way round. */
const decodeRefusalMessage = Schema.decodeUnknownOption(Schema.Struct({ message: Schema.String }))
const decodeRefusalHint = Schema.decodeUnknownOption(Schema.Struct({ hint: Schema.String }))

/**
 * Back to solo through the plugin manager's `sharing.stop` before `minimal` is written (multiplayer M64, D155): a home
 * that shares stops sharing as Switch back to solo does, and a refusal (a page, a thread or a guest still shared) comes
 * back with the plugin manager's own reason and hint. A solo home, or a build without the plugin manager, calls nothing.
 */
const backToSoloThrough = (handle: KernelHandleShape) =>
  Effect.gen(function* () {
    const kernel = yield* handle.current
    if (!(yield* isLoaded(kernel, 'sharing.stop'))) return false
    const status = decodeSharingMode(yield* kernel.invokeEncoded('sharing.status', {}))
    if (Option.getOrUndefined(status)?.mode === 'solo') return false
    yield* kernel.invokeEncoded('sharing.stop', {})

    return true
  }).pipe(
    Effect.catch(error => {
      const body = error._tag === 'OperationFailed' ? error.error : error
      const message = Option.getOrUndefined(decodeRefusalMessage(body))?.message
      const hint = Option.getOrUndefined(decodeRefusalHint(body))?.hint
      return Effect.fail(
        new ProfileRefused({
          name: 'minimal',
          message: `minimal is the solo set, and going back to solo failed: ${message ?? error._tag}`,
          hint: hint ?? 'Switch back to solo in Settings › Sharing (`notre sharing stop`) to see what still shares.',
        }),
      )
    }),
  )

// One `config.changes` hub per store. The runtime's store outlives its generations while each live write builds the next
// one (and this plugin with it): a hub of the generation's own would leave every open `config.changes` subscriber on the
// generation it started on, deaf to the writes the next ones serve.
const changeHubs = processState({ key: '@notrecode/config/plugin#changeHubs', make: () => new WeakMap<ConfigStoreShape, PubSub.PubSub<ConfigChange>>() })

const changeHubOf = (store: ConfigStoreShape) =>
  Effect.suspend(() => {
    const known = changeHubs.get(store)
    if (known !== undefined) return Effect.succeed(known)
    // audit-justified unbounded-queue: one change per config write, at human speed; watchers need every scope that changed
    return Effect.map(PubSub.unbounded<ConfigChange>(), hub => {
      changeHubs.set(store, hub)
      return hub
    })
  })

// One write lock per store: each live apply builds a new config service, while two writes through the same store must
// still run one at a time from their store write through their live apply and any put-back.
const writeLocks = processState({ key: '@notrecode/config/plugin#writeLocks', make: () => new WeakMap<ConfigStoreShape, Semaphore.Semaphore>() })

const writeLockOf = (store: ConfigStoreShape) =>
  Effect.suspend(() => {
    const known = writeLocks.get(store)
    if (known !== undefined) return Effect.succeed(known)
    return Effect.map(Semaphore.make(1), lock => {
      writeLocks.set(store, lock)
      return lock
    })
  })

/** A read's answer as its caller may see it: other people's rows of a per-person setting left out for a non-owner. */
const viewed = <A, E, R>(read: Effect.Effect<A, E, R>, narrow: (answer: A, me: PersonalViewer) => A) =>
  Effect.flatMap(ConfigAccess.narrowedTo, me => (me === null ? read : Effect.map(read, answer => narrow(answer, me))))

/** A profile `profiles.create` or `profiles.update` wrote, as a non-owner may read it back: the document and its diff narrowed. */
const profileWritten = (written: ProfileWritten, me: PersonalViewer): ProfileWritten => ({
  ...written,
  document: PersonalFields.profileDocument(written.document, me),
  diff: written.diff.map(row => PersonalFields.profileDiff(row, me)),
})

/**
 * Settings as operations (`config.*`) over a `ConfigStore`. Reads what the runtime reads at boot, through the same
 * rules, so `config.get` names where every effective value came from.
 */
export const configPlugin = (options: ConfigPluginOptions) =>
  definePlugin({
    id: 'config',
    version: '0.1.0',
    operations: [...operations, ...profileOperations],
    setup: Effect.gen(function* () {
      const transfer = yield* pluginKvTransfer
      const runtime = yield* RuntimeConfig
      const trust = yield* TrustStore
      const secrets = yield* Secrets
      const handle = yield* KernelHandle
      const runtimeStore = yield* Effect.serviceOption(ConfigStore)
      const store =
        options.store !== undefined
          ? Context.get(yield* Layer.build(options.store), ConfigStore)
          : Option.isSome(runtimeStore)
            ? runtimeStore.value
            : yield* ConfigStores.file({ home: runtime.home, dataDir: runtime.dataDir })
      // Writes through the runtime's own store apply to the running generation; a separate store only saves.
      const live = options.store === undefined ? yield* Effect.serviceOption(LiveConfig) : Option.none()
      const applyLive = Option.map(
        live,
        each => (applyOptions?: { readonly force?: boolean }) =>
          each.apply(applyOptions).pipe(
            Effect.map((applied): LiveOutcome => ({
              applied: { generation: applied.generation, pendingRestart: applied.pendingRestart, failed: null },
              refused: false,
            })),
            Effect.catch(error =>
              Effect.succeed<LiveOutcome>({
                applied: { generation: null, pendingRestart: [], failed: { message: error.message, hint: error.hint } },
                refused: error.refused,
              }),
            ),
          ),
      )
      // A home on disk keeps the undo log beside its data; a store with no file system (a worker) keeps none.
      const files = Option.all({ fs: yield* Effect.serviceOption(FileSystem.FileSystem), path: yield* Effect.serviceOption(Path.Path) })
      // The environment the runtime booted with, not the caller's: `config.get` names the variables this process sees.
      const environment = yield* ConfigProvider.ConfigProvider
      // Built on first use: a boot that never touches configuration pays nothing for the registry.
      const service = yield* Effect.cached(
        Effect.gen(function* () {
          const registry = SettingsCatalog.make({ builtins: options.builtins })
          const names = [...registry.environment, 'NOTRECODE_PROFILE', 'NOTRECODE_SAFE']
          const values = yield* Effect.forEach(names, name => Effect.map(Config.option(Config.String(name)), value => [name, value] as const))
          const env = new Map(values.flatMap(([name, value]) => (Option.isSome(value) ? [[name, value.value] as const] : [])))
          const projectActive = (project: string) =>
            trust.status(project).pipe(
              Effect.map(report => report.status === 'trusted'),
              Effect.orElseSucceed(() => false),
            )
          const writeLock = yield* writeLockOf(store)
          const config = yield* makeConfigService({
            transfer,
            registry,
            store,
            writeLock,
            project: runtime.project,
            projectActive,
            env: name => env.get(name),
            secretExists: alias =>
              secrets.resolve(`secret:${alias}`).pipe(
                Effect.as(true),
                Effect.orElseSucceed(() => false),
              ),
            installedPlugins: installedFrom(handle),
            installedGrants: grantsFrom(handle),
            sharing: sharingOf(handle),
            builtins: options.builtins,
            sections: PortableSections.fromKernel(handle.current),
            home: runtime.home,
            history: Option.isNone(files)
              ? undefined
              : yield* ConfigHistory.file(files.value.path.join(runtime.dataDir, 'config-history.json')).pipe(
                  Effect.provideService(FileSystem.FileSystem, files.value.fs),
                  Effect.provideService(Path.Path, files.value.path),
                ),
            ...(Option.isSome(applyLive) ? { applyLive: applyLive.value } : {}),
            changes: yield* changeHubOf(store),
          })

          const profiles = makeProfileService({
            config,
            registry,
            store,
            writeLock,
            project: runtime.project,
            projectActive,
            env: name => env.get(name),
            packs: listFrom(handle, 'packs.list', 'profiles.create cannot read packs'),
            backToSolo: backToSoloThrough(handle),
          })
          return { config, profiles }
        }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment), Effect.orDie),
      )

      const settingsOf = Effect.map(service, each => each.config)
      const profiles = Effect.map(service, each => each.profiles)
      return [
        whenLoaded(exposeTools({ name: 'config-catalog', defaults: true, entries: catalogRows })),
        contribute(configSchema).impl({ name: 'registry', run: input => Effect.flatMap(settingsOf, config => config.schema(input)) }),
        contribute(configGet).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.get(input)),
              (answer, me) => ({ ...answer, settings: answer.settings.map(setting => PersonalFields.setting(setting, me)) }),
            ),
        }),
        contribute(configValues).impl({
          name: 'store',
          run: input => Effect.flatMap(settingsOf, config => config.values(input)),
        }),
        // A write answers with the whole setting before and after, so it narrows as a read does (PR #82 review 2, point 4).
        contribute(configSet).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(settingsOf, each => each.set(input)),
            ),
        }),
        contribute(configSet).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.set(input)),
              PersonalFields.setResult,
            ),
        }),
        contribute(configUnset).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(settingsOf, each => each.unset(input)),
            ),
        }),
        contribute(configUnset).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.unset(input)),
              PersonalFields.setResult,
            ),
        }),
        contribute(configUndo).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(settingsOf, each => each.undo(input)),
            ),
        }),
        contribute(configUndo).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.undo(input)),
              (answer, me) => ({
                ...PersonalFields.putBack(answer, answer.undone, me),
                undone: answer.undone === null ? null : PersonalFields.setResult(answer.undone, me),
              }),
            ),
        }),
        contribute(configRevert).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(settingsOf, each => each.revert(input)),
            ),
        }),
        contribute(configRevert).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.revert(input)),
              (answer, me) => ({ ...PersonalFields.putBack(answer, answer.reverted, me), reverted: PersonalFields.setResult(answer.reverted, me) }),
            ),
        }),
        contribute(configHistory).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.history(input)),
              (rows, me) => rows.map(row => PersonalFields.history(row, me)),
            ),
        }),
        contribute(configDiff).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.diff(input)),
              (answer, me) => ({
                ...answer,
                groups: answer.groups.map(group => ({ ...group, settings: group.settings.map(entry => PersonalFields.diff(entry, me)) })),
              }),
            ),
        }),
        contribute(configSearch).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.search(input)),
              (answer, me) => ({ ...answer, hits: answer.hits.map(hit => ({ ...hit, setting: PersonalFields.setting(hit.setting, me) })) }),
            ),
        }),
        // The share string packs the narrowed settings: narrowing after it is packed would leave the rows in the share.
        contribute(configExport).impl({
          name: 'store',
          run: input =>
            Effect.flatMap(ConfigAccess.narrowedTo, me =>
              Effect.flatMap(settingsOf, config =>
                me === null ? config.export(input) : config.export(input, setting => PersonalFields.exported(setting, me)),
              ),
            ),
        }),
        contribute(configImport).admit({
          name: 'person-settings',
          guard: input => Effect.flatMap(settingsOf, config => config.mayImport(input)),
        }),
        contribute(configImport).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.import(input)),
              (answer, me) => ({ ...answer, changes: answer.changes.map(change => PersonalFields.importChange(change, me)) }),
            ),
        }),
        contribute(configWrite).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(settingsOf, each => each.write(input)),
            ),
        }),
        contribute(configWrite).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.write(input)),
              (answer, me) => ({ ...answer, changes: answer.changes.map(change => PersonalFields.importChange(change, me)) }),
            ),
        }),
        contribute(configLocation).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(settingsOf, config => config.location(input)),
              (answer, me) => ({ ...answer, document: PersonalFields.scopeDocument(answer.document, me) }),
            ),
        }),
        contribute(configChanges).impl({
          name: 'pubsub',
          run: () =>
            Stream.unwrap(
              Effect.flatMap(ConfigAccess.narrowedTo, me =>
                Effect.map(settingsOf, config => (me === null ? config.changes : Stream.map(config.changes, change => PersonalFields.change(change, me)))),
              ),
            ),
        }),
        contribute(profilesList).impl({ name: 'store', run: input => Effect.flatMap(profiles, each => each.list(input)) }),
        // A profile saved before M51 may still hold everyone's mail address: its reads narrow like `config.get` (M56).
        contribute(profilesGet).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(profiles, each => each.get(input)),
              (detail, me) => ({
                ...detail,
                document: PersonalFields.profileDocument(detail.document, me),
                effective: PersonalFields.profileConfig(detail.effective, me),
                diff: detail.diff.map(row => PersonalFields.profileDiff(row, me)),
              }),
            ),
        }),
        contribute(profilesDiff).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(profiles, each => each.diff(input)),
              (answer, me) => ({ ...answer, rows: answer.rows.map(row => PersonalFields.profileDiff(row, me)) }),
            ),
        }),
        contribute(profilesCreate).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(profiles, each => each.create(input)),
            ),
        }),
        contribute(profilesCreate).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(profiles, each => each.create(input)),
              profileWritten,
            ),
        }),
        contribute(profilesUse).impl({ name: 'store', run: input => Effect.flatMap(profiles, each => each.use(input)) }),
        contribute(profilesExport).impl({
          name: 'store',
          run: input =>
            Effect.flatMap(ConfigAccess.narrowedTo, me =>
              Effect.flatMap(profiles, each =>
                me === null ? each.export(input) : each.export(input, document => PersonalFields.profileDocument(document, me)),
              ),
            ),
        }),
        contribute(profilesImport).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(profiles, each => each.import(input)),
            ),
        }),
        contribute(profilesImport).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(profiles, each => each.import(input)),
              (answer, me) => ({ ...answer, diff: answer.diff.map(row => PersonalFields.profileDiff(row, me)) }),
            ),
        }),
        contribute(profilesRemove).impl({ name: 'store', run: input => Effect.flatMap(profiles, each => each.remove(input)) }),
        // The edited profile comes back whole, so it narrows as `profiles.get` does (PR #82 review 2, point 4).
        contribute(profilesUpdate).admit({
          name: 'person-settings',
          guard: input =>
            SettingsRehearsal.verdict(
              Option.some(store),
              Effect.flatMap(profiles, each => each.update(input)),
            ),
        }),
        contribute(profilesUpdate).impl({
          name: 'store',
          run: input =>
            viewed(
              Effect.flatMap(profiles, each => each.update(input)),
              profileWritten,
            ),
        }),
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        ...[exposeTools({ name: 'profiles', entries: profileExposures })].map(whenLoaded),
        contributeUi({
          plugin: 'config',
          entries: [profileSettingsSection, portableSettingsSection, codeSettingsSection, keybindingsSettingsSection, historyPanel, fleetSwitchCommand],
        }),
      ]
    }),
  })
