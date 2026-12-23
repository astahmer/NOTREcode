import { ConfigStore, PluginControl } from '@notrecode/runtime-contracts/services'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { definePlugin } from '@notrecode/kernel/plugin'
import type { RenderSpec } from '@notrecode/runtime-contracts/exposure-presentation'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { KeyIdentities } from '@notrecode/federation/identity'
import { Clock, Context, Duration, Effect, FiberHandle, type FileSystem, Layer, Option, Path, Ref, Schema, Semaphore } from 'effect'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { serveRestart } from '@notrecode/runtime-contracts/serve-restart'
import { type AutoRestart, type AutoRestartOn, autoRestartOnFor, followLand, LandingReading, watchLands, LandPolicy, restartWhenIdle } from './auto-restart.ts'
import * as Digest from 'effect/crypto/Digest'
import { Base64 } from 'effect/encoding'
import * as Signature from 'effect/crypto/Signature'
import * as SecureRandom from 'effect/crypto/SecureRandom'
import { FetchHttpClient, HttpClient } from 'effect/http'
import type { ChildProcessSpawner } from 'effect/process'
import {
  onboardingExplainRepo,
  onboardingPlace,
  onboardingSkip,
  onboardingStatus,
  operations,
  packsExport,
  packsInstall,
  packsList,
  packsPreview,
  packsRemove,
  packsUpdate,
  presetsApply,
  presetsInstall,
  presetsInstallPreview,
  presetsList,
  presetsPreview,
  pluginsConfigure,
  pluginsDisable,
  pluginsEnable,
  pluginsInfo,
  pluginsAnatomy,
  pluginsAsset,
  pluginsImpact,
  pluginsAllowNetwork,
  pluginsConformance,
  pluginsCreate,
  pluginsPublish,
  pluginsCatalog,
  pluginsCatalogAddSource,
  pluginsCatalogCheckSource,
  pluginsCatalogRemoveSource,
  pluginsCatalogSources,
  type CatalogSource,
  pluginsRecommended,
  pluginsApplyRecommended,
  pluginsWhatsNew,
  pluginsWhatsNewAck,
  installationFetchUpdates,
  installationUpdate,
  installationKeepLocalChanges,
  installationDropLocalChanges,
  type UpdateApplied,
  installationUpdates,
  installationWatch,
  installationVersion,
  pluginsInstall,
  pluginsIsolation,
  pluginsList,
  pluginsPermissions,
  pluginsRemove,
  pluginsSync,
  pluginsFollowRevert,
  pluginsUpdate,
  PluginManagerError,
  PluginOperationFailed,
  sharingStart,
  sharingStatus,
  sharingStop,
  SharingStopRefused,
} from './contracts.ts'
import { CheckoutUpdate } from './checkout-update.ts'
import { makeManager, managerId } from './manager.ts'
import { PersonalConfig } from './personal-config.ts'
import { scaffold } from './create.ts'
import { Marketplace } from './marketplace.ts'
import { matchesMarketQuery } from './market-match.ts'
import { PluginIndex } from './plugin-index.ts'
import { Recommended } from './recommended.ts'
import { Publish } from './publish.ts'
import { FirstTask } from './first-task.ts'
import { Grants } from './grants.ts'
import { Sources } from './sources.ts'
import { Store } from './store.ts'
import { catalogEntries as catalogRows, installationUpdatesRender } from './exposures.ts'
import {
  discoverPanel,
  joinTeamCommand,
  joinTeamPanel,
  firstRunCard,
  firstVisit,
  packsPanel,
  pluginPanel,
  pluginRowKind,
  pluginsSettingsSection,
  setupSettingsSection,
  sharingSettingsSection,
  updateChip,
  shareEntry,
  shareThreadCommand,
  sharingModeStatusItem,
  sharingStatusItem,
  updatePanel,
  whatsNewPanel,
} from './ui-metadata.ts'
import { makeWhatsNew } from './whats-new.ts'

const isManagerError = Schema.is(PluginManagerError)

/** Platform, crypto and apply failures reach callers as `PluginOperationFailed`, always with a recovery hint. */
const normalize = (error: { readonly message: string; readonly hint?: unknown }): PluginManagerError =>
  isManagerError(error)
    ? error
    : new PluginOperationFailed({
        message: error.message,
        hint: typeof error.hint === 'string' ? error.hint : 'Check the NOTREcode home directory (NOTRECODE_HOME) and its permissions, then retry.',
      })

/**
 * `notre sharing status` / `notre sharing start`: the first Share from a terminal, saying what it loads before it does,
 * and (M62) an opt-in plugin this machine would use that is off, with the command that turns it on.
 */
export const sharingStatusRender: RenderSpec = {
  _tag: 'Text',
  lines: [
    '{summary}',
    // The profile by name (M61): a solo home that selected none is on `minimal`, the solo set's name.
    { when: '{profile}', lines: ['profile: {profile}'] },
    { each: 'adds', lines: ['  + {name} ({id})'] },
    { when: '{adds|join:, }', lines: ['`notre sharing start` turns them on, `notre sharing start --team` with presence and multiplayer'] },
    { each: 'holds', lines: ['  still shared: {label}'] },
    { each: 'optional', lines: ['  {name} ({id}) is off: {note}. Turn it on: `{command}`'] },
    // Each mode's set (M55), with the switches the person wrote themselves, which neither mode overrides.
    {
      each: 'sets',
      where: { field: 'profile', equals: 'solo' },
      lines: ['solo (minimal) leaves off:', { each: 'plugins', lines: ['  {name} ({id}){yours|map:on= stays on by your own switch}'] }],
    },
    {
      each: 'sets',
      where: { field: 'profile', equals: 'team' },
      lines: ['team turns on:', { each: 'plugins', lines: ['  {name} ({id}){yours|map:off= stays off by your own switch}'] }],
    },
  ],
}

/** Offered as tools to agents and MCP callers; the destructive ones carry the MCP warning and require `confirm: true`. */
const exposures = exposeTools({
  name: managerId,
  entries: [
    ...[pluginsList, pluginsInfo, pluginsAsset, pluginsPermissions, packsPreview, packsExport, presetsPreview, presetsInstallPreview, onboardingStatus].map(
      operation => ({
        _tag: 'Tool' as const,
        operation: operation.id,
      }),
    ),
    {
      _tag: 'Tool' as const,
      operation: pluginsAnatomy.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{name} ({id}) · {area} · {status}',
          { when: '{operations|join:, }', lines: ['serves: {operations|join:, }'] },
          { each: 'contributions', lines: ['  {phase|pad:8} {operation}'] },
          { each: 'ui', lines: ['  ui {kind|pad:16} {title}[[ in {slot}]]'] },
          { each: 'cli', lines: ['  {command} — {summary}'] },
          { when: '{settings|join:, }', lines: ['settings: {settings|join:, }'] },
          { each: 'requires', lines: ['needs {id}[[ {range}]]: {on|map:true=on,*=off}[[ {found}]]'] },
          { when: '{dependents.turnsOff|join:, }', lines: ['turns off with it: {dependents.turnsOff|join:, }'] },
          { when: '{dependents.degrades|join:, }', lines: ['loses a feature: {dependents.degrades|join:, }'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsImpact.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { when: '{core|yes:x}', lines: ['{id} is a core plugin: it cannot be turned off'] },
          {
            when: '{turnsOff|join:, }',
            lines: ['turns off with it: {turnsOff|join:, }', '`notre plugins disable {id} --with-dependents` turns them off together'],
          },
          { when: '{degrades|join:, }', lines: ['loses a feature: {degrades|join:, }'] },
          { each: 'ui', empty: 'no UI disappears', lines: ['  ui {plugin}: {kind} {title}[[ in {slot}]]'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsIsolation.id,
      render: {
        _tag: 'Text' as const,
        lines: ['Network sandbox: {sandbox}', '{detail}', { when: '{refused|join:, }', lines: ['refused: {refused|join:, }'] }, '{hint}'],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: presetsList.id,
      cli: { path: ['presets', 'catalog'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: ['{name} · {version} · {source} — {description}', { when: '{plugins|join:, }', lines: ['    plugins: {plugins|join:, }'] }],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: packsList.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: [
              '{applied|map:true=●,false=○} {name}[[@{version}]]  ({origin})[[  installed {installed.at|time|head:10}]]  {description}',
              { when: '{contents.plugins|join:, }', lines: ['    plugins: {contents.plugins|join:, }'] },
              { when: '{contents.agents|join:, }', lines: ['    agents: {contents.agents|join:, }'] },
              { when: '{contents.skills|join:, }', lines: ['    skills: {contents.skills|join:, }'] },
              { when: '{contents.triggers|join:, }', lines: ['    triggers: {contents.triggers|join:, }'] },
              { when: '{contents.mcpServers|join:, }', lines: ['    mcp: {contents.mcpServers|join:, }'] },
              { when: '{contents.prompts|join:, }', lines: ['    prompts: {contents.prompts|join:, }'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsSync.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: '',
            lines: ['{id}: {fetched|map:true=fetched,false=present} {integrity|head:19}\u2026'],
            empty: 'plugins.lock.json lists no plugins',
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCreate.id,
      cli: { positional: ['id'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          'created {id} in {directory} ({operation})',
          { when: '{tests|present:x}', lines: ['tests {tests.passed|map:true=passed,*=failed} (exit {tests.exitCode})'] },
          { when: '{tests.passed|no:x}', lines: ['{tests.output}'] },
          { when: '{activated|present:x}', lines: ['activated {activated.id} {activated.version} · generation {activated.generation.generation}'] },
          '{next}',
        ],
      },
    },
    ...[
      pluginsInstall,
      pluginsUpdate,
      pluginsEnable,
      pluginsDisable,
      pluginsConfigure,
      packsUpdate,
      presetsApply,
      presetsInstall,
      onboardingSkip,
      pluginsAllowNetwork,
    ].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
    })),
    { _tag: 'Tool' as const, operation: sharingStatus.id, render: sharingStatusRender },
    {
      _tag: 'Tool' as const,
      operation: sharingStart.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', empty: 'Sharing was already on: nothing written', lines: ['wrote {file}: {change}'] },
          '{status.summary}',
          { when: '{status.profile}', lines: ['profile: {status.profile}'] },
        ],
      },
    },
    // `notre sharing stop`: back to solo, or the refusal with each thing still shared (the error's message and hint).
    {
      _tag: 'Tool' as const,
      operation: sharingStop.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', empty: 'Already solo: nothing written', lines: ['wrote {file}: {change}'] },
          { each: 'kept', lines: ['kept: {label}'] },
          '{status.summary}',
          // Back to the solo set, by its name (M61): `minimal` unless the person selected another profile.
          { when: '{status.profile}', lines: ['profile: {status.profile}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingPlace.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          { when: '{screen}', lines: ['setup resumes at {screen}, on the web or with `notre setup`'] },
          { when: '{screen|missing:x}', lines: ['setup finished: the place is forgotten'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: onboardingExplainRepo.id,
      render: { _tag: 'Text' as const, lines: ['started {title} as thread {id} (run {runId}); follow it with `notre threads tail {id}`'] },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsConformance.id,
      cli: { positional: ['plugin'], verdict: { field: 'passed', fail: ['false'] } },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{plugin} ({kind}): {passed|map:true=conforms,*=fails}',
          {
            each: 'reports',
            lines: [
              '{plugin}@{version} ({operations|count} operations)',
              {
                each: 'checks',
                lines: [
                  '  {status|map:pass=ok,fail=FAIL,*=skip|pad:4} {check}[[ — {note}]]',
                  { each: 'findings', lines: ['       {severity|map:error=✗,*=!} [[{operation}: ]]{message} → {fix}'] },
                ],
              },
            ],
          },
          { status: '{method}' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalog.id,
      cli: { positional: ['query'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'entries',
            empty: 'No plugin matches; try fewer words.',
            lines: ['{status|map:enabled=●,*=○} {name|pad:24} {description|brief:96}[[ · {features|count} features]]'],
          },
          { each: 'packs', lines: ['◍ {name|pad:24} {description|brief:96} · pack from {listedBy}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalogSources.id,
      cli: { positional: ['source'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'sources',
            empty: 'No catalog source: notre plugins catalog add-source <url>',
            lines: [
              '{state|map:fresh=●,stale=◐,*=○} {name|pad:20} {state|pad:12} {releases} plugins[[ +{new|map:0=} new]]  {url}',
              { when: '{shadowed|join:, }', lines: ['    shadowed by an earlier source: {shadowed|join:, }'] },
              { when: '{detail|present:x}', lines: ['    {detail}'] },
            ],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsCatalogCheckSource.id,
      cli: { positional: ['url'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{source.state|map:fresh=●,stale=◐,*=○} {source.state} {source.releases} plugins  {source.url}',
          { when: '{source.detail|present:x}', lines: ['    {source.detail}'] },
          { each: 'adds', empty: 'Nothing new: this installation has every plugin it lists.', lines: ['  + {name} ({id})'] },
          { each: 'shadowed', lines: ['  = {name} ({id}) already here or listed earlier'] },
          { status: 'notre plugins catalog add-source <url> adds it' },
        ],
      },
    },
    ...[
      { operation: pluginsCatalogAddSource, positional: 'url' },
      { operation: pluginsCatalogRemoveSource, positional: 'source' },
    ].map(each => ({
      _tag: 'Tool' as const,
      operation: each.operation.id,
      cli: { positional: [each.positional] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'files', lines: ['wrote {file}'] },
          { each: 'sources', empty: 'Discover reads no catalog now.', lines: ['  {url}[[ ({name})]]'] },
          { status: '`notre plugins catalog sources` shows whether each one answers' },
        ],
      },
    })),
    {
      _tag: 'Tool' as const,
      operation: pluginsRecommended.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'choices',
            empty: 'Nothing left to recommend: every recommended plugin is on.',
            lines: ['{kind|map:index=+,*=○} {name|pad:24} {pitch|brief:96}'],
          },
          { status: '{decided|map:true=answered,*=not answered yet: notre setup}' },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsApplyRecommended.id,
      cli: { positional: ['ids'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          { each: 'enabled', lines: ['on        {.}'] },
          { each: 'installed', lines: ['installed {.}'] },
          { each: 'pending', lines: ['left      {id}: {reason} → {command}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsPublish.id,
      cli: { positional: ['path'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          '{id} {version} → {source|default:no GitHub remote yet}',
          {
            when: '{index.file|present:x}',
            lines: [
              '  entry     {entry.source} {entry.integrity|head:19}…',
              '            manifest {entry.manifest}',
              '  index     {index.file} ({index.action}, {index.plugins} plugins)',
            ],
          },
          { each: 'checks', lines: ['  {ok|map:true=ok,*=--|pad:3} {check|pad:9} {detail}[[ → {fix}]]'] },
          '{next}',
        ],
      },
    },
    { _tag: 'Tool' as const, operation: pluginsRemove.id, destructive: true },
    { _tag: 'Tool' as const, operation: packsInstall.id, destructive: true },
    {
      _tag: 'Tool' as const,
      operation: packsRemove.id,
      destructive: true,
      cli: { positional: ['name'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          'removed pack {pack}',
          { each: 'items', lines: ['  {outcome|pad:8} {kind} {id}[[ ({reason})]]'] },
          { each: 'files', lines: ['  {file}: {change}'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsWhatsNew.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'notes',
            empty: 'Nothing new: every change note of the plugins here is read.',
            lines: ['{plugin} {version} ({date})', { each: 'lines', lines: ['  - {.}'] }],
          },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: installationVersion.id,
      render: {
        _tag: 'Text' as const,
        lines: ['NOTREcode {version}[[ · {commit|head:12}]][[ · released {releasedAt}]]', { when: '{commitUrl|present:x}', lines: ['{commitUrl}'] }],
      },
    },
    ...[installationUpdates, installationFetchUpdates].map(operation => ({
      _tag: 'Tool' as const,
      operation: operation.id,
      render: installationUpdatesRender,
    })),
    {
      _tag: 'Tool' as const,
      operation: installationUpdate.id,
      render: {
        _tag: 'Text' as const,
        lines: ['updated {from} → {to} ({count} revisions)', 'next:', { each: 'next', lines: ['  {.}'] }],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: installationKeepLocalChanges.id,
      render: { _tag: 'Text' as const, lines: ['set aside {files|count} file(s) in {kept}', 'bring them back: {reapply}'] },
    },
    {
      _tag: 'Tool' as const,
      operation: installationDropLocalChanges.id,
      render: {
        _tag: 'Text' as const,
        lines: [
          '{applied|yes:dropped}{applied|no:would drop}:',
          { each: 'files', lines: ['  {.}'] },
          { when: '{applied|no:x}', lines: ['`notre installation drop-local-changes --confirm` drops them.'] },
        ],
      },
    },
    {
      _tag: 'Tool' as const,
      operation: pluginsWhatsNewAck.id,
      cli: { path: ['plugins', 'whats-new', 'ack'], positional: ['through'] },
      render: {
        _tag: 'Text' as const,
        lines: [
          {
            each: 'notes',
            empty: 'Marked read: nothing is left unread.',
            lines: ['still unread: {plugin} {version}'],
          },
        ],
      },
    },
  ],
})

/** The config written back, as the JSON `plugins.configure` takes: undefined keys dropped. */
/** What `runs.driving` answers, read only when the runs plugin is loaded. */
const DrivingRuns = Schema.Struct({ runIds: Schema.Array(Schema.String) })

const configJson = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Json))

/**
 * Plugin management as operations: list, info, install (local, git, npm) with a lockfile, update, sync, remove,
 * enable, disable, configure, packs and onboarding. Every change is written to the config files and applied as one
 * generation through the runtime's `PluginControl`, so the CLI, the web UI, agents and MCP callers all change plugins
 * the same way, and a rejected change leaves the files as they were.
 */
export const makePluginManagerPlugin = (options: {
  readonly updates: {
    readonly checkout?: string | undefined
    readonly remote?: string | undefined
    readonly branch?: string | undefined
    readonly autoRestart?: AutoRestart | undefined
    readonly autoRestartOn?: AutoRestartOn | undefined
    readonly coalesceMinutes?: number | undefined
    readonly batchSeconds?: number | undefined
    readonly minimumUptimeMinutes?: number | undefined
  }
  readonly catalog: {
    readonly enabled?: boolean | undefined
    readonly sources?: ReadonlyArray<CatalogSource> | undefined
    readonly maxAgeHours?: number | undefined
  }
  /** The ids the first run offers and Discover marks recommended; absent, the catalog pages decide. */
  readonly recommended?: ReadonlyArray<string> | undefined
}) =>
  definePlugin({
    id: managerId,
    version: '0.1.0',
    operations,
    setup: Effect.gen(function* () {
      const control = yield* PluginControl
      const path = yield* Path.Path
      const services = PersonalConfig.unviewed(
        yield* Effect.context<FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner | PluginControl | ConfigStore>(),
      )
      const digest = yield* Layer.build(Digest.layerWebCrypto)
      const manager = yield* makeManager({ cwd: control.project ?? path.resolve('.') })
      const active = yield* control.active
      const run = <A, E extends { readonly message: string }, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.mapError(normalize), Effect.provideContext(digest), Effect.provideContext(services))
      // The read cursor of a fresh installation starts where its lockfile left it: written once, and only when a plugin
      // has no cursor yet, so a plugin that appears later still shows its note. A failure here costs a repeated note, never
      // the manager: the first `plugins.whatsNew` that cannot read the cursor says so with its fix.
      const whatsNew = yield* makeWhatsNew({ home: control.home, plugins: () => run(manager.list({})) }).pipe(Effect.provideContext(services))
      yield* Effect.ignore(whatsNew.baseline().pipe(Effect.provideContext(services)))
      // The checkout notrecode runs from, found once: a release binary or an npm install has none, and says so.
      const followedBranch = options.updates.branch ?? 'main'
      const runningCheckout = yield* CheckoutUpdate.running
      // The installed checkout is the one `updates.checkout` names, and only while this server runs from it.
      const installed =
        options.updates.checkout !== undefined && runningCheckout !== null && path.resolve(options.updates.checkout) === path.resolve(runningCheckout)
      // A second update while the first still waits for idle replaces that wait: one restart runs the newest build.
      const pendingRestart = yield* FiberHandle.make<void>()
      const autoRestart = options.updates.autoRestart ?? 'idle'
      // This process's start is its last restart, not the config edit that rebuilt this generation; the oldest land
      // still waiting is cleared only by the restart, which ends this process.
      const oldestPendingLand = yield* Ref.make<{ readonly oldestLandAt: number; readonly newestLandAt: number } | null>(null)
      const startedAt = globalThis.performance.timeOrigin
      const checkoutDirectory = options.updates.checkout ?? runningCheckout
      const checkoutUpdate = yield* CheckoutUpdate.make({
        checkout: checkoutDirectory,
        remote: options.updates.remote ?? 'origin',
        branch: followedBranch,
        restartPlan: Effect.map(Ref.get(oldestPendingLand), pending =>
          LandPolicy.restartPlan({ mode: autoRestart, updates: options.updates, startedAt, pending }),
        ),
      }).pipe(Effect.provideContext(services))
      const handle = yield* KernelHandle
      // A config edit builds a new generation, and a run still pins the retired one open (make-before-break) with this
      // setup's loops and its old `autoRestart`: only the generation that serves follows lands and restarts.
      const ownGeneration = yield* Effect.cached(Effect.flatMap(handle.ready, kernel => Effect.map(kernel.generation, info => info.id)))
      yield* Effect.forkScoped(ownGeneration)
      const servingGeneration = Effect.flatMap(ownGeneration, own =>
        Effect.flatMap(handle.ready, kernel => Effect.map(kernel.generation, info => info.id === own)),
      )
      // A server that handed its address to a successor keeps its kernel to drain its runs; with none left it looks idle,
      // so without this it would pull the next land and restart the successor (2026-12-19 06:50).
      const stillServes = Effect.zipWith(servingGeneration, control.holdsAddress, (serving, holds) => serving && holds)
      const hot = control.hotSources
      // A `--hot` server's watcher waits while the update rewrites its checkout: a plugin or web land is served in place as
      // soon as the checkout moved, anything else by the restart below, never by a takeover halfway through an install.
      const applyUpdate =
        hot === null
          ? run(checkoutUpdate.apply())
          : Effect.andThen(
              hot.hold,
              run(
                checkoutUpdate.apply({
                  moved: ({ directory, files }) =>
                    LandPolicy.reachOf({
                      files,
                      hot: true,
                      covers: served => hot.covers({ root: directory, files: served }),
                    }).pipe(Effect.flatMap(reach => (reach === 'in-place' ? hot.release({ reload: true }) : Effect.void))),
                }),
              ).pipe(Effect.ensuring(hot.release({ reload: false }))),
            )
      const scheduleRestart = (applied: UpdateApplied) =>
        Effect.gen(function* () {
          if (autoRestart === 'off') return
          const restart = yield* LandPolicy.restartsAfter({
            applied,
            hot: hot !== null,
            covers: files => (hot === null || checkoutDirectory === null ? Effect.succeed(false) : hot.covers({ root: checkoutDirectory, files })),
          })
          if (!restart) return
          const kernel = yield* Kernel
          const runsDriving = Effect.option(kernel.operation('runs.driving')).pipe(
            Effect.flatMap(found =>
              Option.isNone(found)
                ? Effect.succeed([])
                : kernel.invokeEncoded('runs.driving', {}).pipe(
                    Effect.flatMap(Schema.decodeUnknownEffect(DrivingRuns)),
                    Effect.map(answer => answer.runIds),
                  ),
            ),
          )
          const landedAt = yield* Clock.currentTimeMillis
          const pending = yield* Ref.modify(oldestPendingLand, current => {
            const next = current === null ? { oldestLandAt: landedAt, newestLandAt: landedAt } : { oldestLandAt: current.oldestLandAt, newestLandAt: landedAt }
            return [next, next]
          })
          const restartAt = LandPolicy.restartWindow({
            ...LandPolicy.pacing(options.updates),
            startedAt,
            oldestLandAt: pending.oldestLandAt,
            newestLandAt: pending.newestLandAt,
          })
          yield* FiberHandle.run(
            pendingRestart,
            restartWhenIdle({
              mode: autoRestart,
              driving: runsDriving,
              checkEvery: '5 seconds',
              earliestAt: restartAt.earliestAt,
              latestAt: restartAt.latestAt,
              current: stillServes,
              restart: kernel.invoke(serveRestart, {}).pipe(
                Effect.asVoid,
                Effect.catchCause(cause =>
                  Effect.logWarning('plugin-manager: the restart after an update did not start; `notre serve --restart` runs it', cause),
                ),
              ),
            }),
          )
        })
      if (autoRestart !== 'off' && autoRestartOnFor({ configured: options.updates.autoRestartOn, branch: followedBranch, installed }) === 'land') {
        // One look at a time: a pushed verdict and the fallback fetch landing together must not update the checkout twice.
        const oneLook = yield* Semaphore.make(1)
        const look = Effect.flatMap(handle.ready, kernel =>
          Effect.provideService(
            oneLook.withPermits(1)(followLand({ fetch: run(checkoutUpdate.fetch()), apply: applyUpdate, restart: scheduleRestart, current: stillServes })),
            Kernel,
            kernel,
          ),
        )
        // Sleep first: a boot never pays for a fetch.
        yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep('3 minutes'), look)))
        const landingHistory = Effect.flatMap(handle.ready, kernel =>
          kernel.invokeEncoded('landing.history', { limit: 20 }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(LandingReading))),
        )
        yield* Effect.forkScoped(watchLands({ history: landingHistory, onLand: look, every: '30 seconds' }))
      }
      const providedHttp = yield* Effect.serviceOption(HttpClient.HttpClient)
      const http = Option.isSome(providedHttp) ? providedHttp.value : Context.get(yield* Layer.build(FetchHttpClient.layer), HttpClient.HttpClient)
      const identities = Context.get(
        yield* Layer.build(KeyIdentities.layer.pipe(Layer.provide(Signature.layerWebCrypto), Layer.provide(SecureRandom.layerWebCrypto))),
        KeyIdentities,
      )
      const index = yield* PluginIndex.make({
        home: control.home,
        sources: options.catalog.enabled === false ? [] : (options.catalog.sources ?? PluginIndex.defaultSources),
        maxAge: Duration.hours(options.catalog.maxAgeHours ?? 6),
        timeout: Duration.seconds(5),
        http,
        identities,
      }).pipe(Effect.provideContext(services))
      // The "Updated" a card shows: the commit date of the last commit touching each plugin's own directory, read the
      // first time a catalog answers and kept for the run, so a boot that never opens Discover never runs git. A build
      // outside a checkout (a package, a release binary) has no history to read and shows no date.
      const updated = yield* Ref.make<Option.Option<ReadonlyMap<string, number>>>(Option.none())

      const updatedDates = Effect.gen(function* () {
        const cached = yield* Ref.get(updated)
        if (Option.isSome(cached)) return cached.value
        const dates = yield* run(
          Effect.gen(function* () {
            const root = yield* Marketplace.checkoutRoot(new URL(import.meta.url))
            const plugins = yield* manager.list({})
            return yield* Marketplace.updatedDates({ root, ids: plugins.map(plugin => plugin.id) })
          }),
        ).pipe(Effect.orElseSucceed(() => new Map<string, number>()))
        yield* Ref.set(updated, Option.some(dates))

        return dates
      })
      const catalogOf = (refresh: boolean) =>
        Effect.gen(function* () {
          const [plugins, lines, indexed, updated] = yield* Effect.all([manager.list({}), Marketplace.data, index.read({ refresh }), updatedDates], {
            concurrency: 'unbounded',
          })

          const entries = Marketplace.catalog({ plugins, lines, releases: indexed.releases, query: '', updated })
          const recommended = options.recommended
          return {
            entries: recommended === undefined ? entries : entries.map(entry => ({ ...entry, recommended: recommended.includes(entry.id) })),
            packs: Marketplace.packCatalog(indexed.packs),
            sources: indexed.sources,
          }
        })
      // Writing the sources writes this plugin's whole config, so the keys this generation runs with are written back too.
      const configuredSources = options.catalog.sources ?? PluginIndex.defaultSources
      const writeSources = (sources: ReadonlyArray<CatalogSource>) =>
        Effect.gen(function* () {
          const catalog = { ...options.catalog, sources }
          // Undefined keys drop out of the JSON written.
          const config = { updates: options.updates, catalog, recommended: options.recommended }
          const result = yield* manager.configure({ id: managerId, config: configJson(JSON.stringify(config)) })

          return { id: result.id, files: result.files, generation: result.generation, sources }
        })
      const recommended = Recommended.make({ catalog: catalogOf(false), manager })
      const contributions: ReadonlyArray<Contribution> = [
        contribute(pluginsList).impl({ name: 'manager', run: input => run(manager.list(input)) }),
        contribute(pluginsInfo).impl({ name: 'manager', run: input => PersonalConfig.viewed(run(manager.info(input)), PersonalConfig.info) }),
        contribute(pluginsAnatomy).impl({ name: 'manager', run: input => run(manager.anatomy(input)) }),
        contribute(pluginsImpact).impl({ name: 'manager', run: input => run(manager.impact(input)) }),
        contribute(pluginsAsset).impl({
          name: 'manager',
          run: input =>
            PluginIndex.isRemote(input.file)
              ? run(
                  index.screenshot(input).pipe(
                    Effect.map(shot => ({
                      id: input.id,
                      file: input.file,
                      mediaType: shot.mediaType,
                      base64: Base64.encode(shot.bytes),
                      size: shot.bytes.length,
                    })),
                  ),
                )
              : run(manager.asset(input)),
        }),
        contribute(pluginsPermissions).impl({ name: 'manager', run: input => run(manager.permissions(input)) }),
        contribute(pluginsInstall).impl({ name: 'manager', run: input => run(manager.install(input)) }),
        contribute(pluginsUpdate).impl({ name: 'manager', run: input => run(manager.update(input)) }),
        contribute(pluginsSync).impl({ name: 'manager', run: () => run(manager.sync) }),
        contribute(pluginsFollowRevert).impl({ name: 'manager', run: input => run(manager.followRevert(input)) }),
        contribute(pluginsRemove).impl({ name: 'manager', run: input => run(manager.remove(input)) }),
        contribute(pluginsEnable).impl({ name: 'manager', run: input => run(manager.enable(input)) }),
        contribute(pluginsDisable).impl({ name: 'manager', run: input => run(manager.disable(input)) }),
        contribute(pluginsConfigure).impl({ name: 'manager', run: input => run(manager.configure(input)) }),
        contribute(sharingStatus).impl({ name: 'manager', run: () => run(manager.sharingStatus) }),
        contribute(sharingStart).impl({ name: 'manager', run: input => run(manager.sharingStart(input)) }),
        // A refusal keeps its tag and its holds: Settings lists them, and normalizing would turn them into a bare message.
        contribute(sharingStop).impl({
          name: 'manager',
          run: () =>
            manager.sharingStop.pipe(
              Effect.mapError(error => (error instanceof SharingStopRefused ? error : normalize(error))),
              Effect.provideContext(digest),
              Effect.provideContext(services),
            ),
        }),
        contribute(pluginsWhatsNew).impl({ name: 'manager', run: input => run(whatsNew.read(input)) }),
        contribute(pluginsWhatsNewAck).impl({ name: 'manager', run: input => run(whatsNew.ack(input)) }),
        contribute(installationUpdates).impl({ name: 'manager', run: () => run(checkoutUpdate.status()) }),
        contribute(installationWatch).impl({ name: 'manager', run: () => checkoutUpdate.changes }),
        contribute(installationVersion).impl({ name: 'manager', run: () => checkoutUpdate.version() }),
        contribute(installationFetchUpdates).impl({ name: 'manager', run: () => run(checkoutUpdate.fetch()) }),
        contribute(installationUpdate).impl({ name: 'manager', run: () => applyUpdate }),
        contribute(installationUpdate).finalize({ name: 'auto-restart', map: applied => Effect.as(scheduleRestart(applied), applied) }),
        contribute(installationKeepLocalChanges).impl({ name: 'manager', run: () => run(checkoutUpdate.keep()) }),
        contribute(installationDropLocalChanges).impl({ name: 'manager', run: input => run(checkoutUpdate.drop(input)) }),
        contribute(packsList).impl({ name: 'manager', run: () => PersonalConfig.viewed(run(manager.packsList), PersonalConfig.summaries) }),
        contribute(packsPreview).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsPreview(input))) }),
        contribute(packsInstall).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsInstall(input))) }),
        contribute(packsRemove).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsRemove(input))) }),
        contribute(packsUpdate).impl({ name: 'manager', run: input => PersonalConfig.planned(run(manager.packsUpdate(input))) }),
        contribute(packsExport).impl({ name: 'manager', run: input => PersonalConfig.viewed(run(manager.packsExport(input)), PersonalConfig.pack) }),
        contribute(presetsList).impl({ name: 'manager', run: () => run(manager.presetsList) }),
        contribute(presetsPreview).impl({ name: 'manager', run: input => run(manager.presetsPreview(input)) }),
        contribute(presetsApply).impl({ name: 'manager', run: input => run(manager.presetsApply(input)) }),
        contribute(presetsInstallPreview).impl({ name: 'manager', run: input => run(manager.presetsInstallPreview(input)) }),
        contribute(presetsInstall).impl({ name: 'manager', run: input => run(manager.presetsInstall(input)) }),
        contribute(onboardingStatus).impl({ name: 'manager', run: input => run(manager.onboarding(input)) }),
        contribute(onboardingSkip).impl({ name: 'manager', run: input => run(manager.skipStep(input)) }),
        contribute(onboardingPlace).impl({ name: 'manager', run: input => run(manager.placeSetup(input)) }),
        contribute(onboardingExplainRepo).impl({ name: 'manager', run: input => FirstTask.explainRepo(input) }),
        contribute(pluginsIsolation).impl({ name: 'manager', run: () => run(manager.isolation) }),
        contribute(pluginsAllowNetwork).impl({ name: 'manager', run: input => run(manager.allowNetwork(input)) }),
        contribute(pluginsConformance).impl({ name: 'manager', run: input => run(manager.conformance(input)) }),
        contribute(pluginsCatalog).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const whole = yield* catalogOf(input.refresh === true)

                return {
                  entries: whole.entries.filter(entry => matchesMarketQuery(entry, input.query ?? '')),
                  packs: whole.packs,
                  sources: whole.sources,
                }
              }),
            ),
        }),
        contribute(pluginsCatalogSources).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                // `source` refreshes one registry and leaves the others on their cached copies (registries.md S8).
                const only =
                  input.source === undefined
                    ? undefined
                    : configuredSources.find(each => each.url === input.source || PluginIndex.nameOf(each) === input.source)
                if (input.source !== undefined && only === undefined)
                  return yield* Store.failed(
                    `${input.source} is not a catalog source`,
                    `Pick one of ${configuredSources.map(PluginIndex.nameOf).join(', ') || 'none'} (\`notre plugins catalog sources\`).`,
                  )
                const read = yield* index.read({ refresh: input.refresh === true, only: only?.url })

                return { sources: read.sources }
              }),
            ),
        }),
        contribute(pluginsCatalogCheckSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const probe = yield* index.probe({ url: input.url })
                const [installed, existing] = yield* Effect.all([manager.list({}), index.read({ refresh: false })], { concurrency: 'unbounded' })
                const known = new Set([...installed.map(plugin => plugin.id), ...existing.releases.map(release => release.release.id)])
                const named = (release: { readonly release: { readonly id: string; readonly name: string } }) => ({
                  id: release.release.id,
                  name: release.release.name,
                })

                return {
                  source: probe.status,
                  adds: probe.releases.filter(release => !known.has(release.release.id)).map(named),
                  shadowed: probe.releases.filter(release => known.has(release.release.id)).map(named),
                }
              }),
            ),
        }),
        contribute(pluginsCatalogAddSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                if (PluginIndex.resolveSource(input.url) === null)
                  return yield* Store.failed(
                    `${input.url} is not a catalog source`,
                    'Give an https URL of a notrecode.catalog.json, or github:owner/repo[#ref][:path].',
                  )
                const added: CatalogSource = input.name === undefined ? { url: input.url } : { url: input.url, name: input.name }
                const name = PluginIndex.nameOf(added)
                const clash = configuredSources.find(each => each.url === input.url || PluginIndex.nameOf(each) === name)
                if (clash !== undefined)
                  return yield* Store.failed(
                    `${clash.url === input.url ? input.url : `a source named ${name}`} is already a catalog source`,
                    'See them with `notre plugins catalog sources`; pass another --name to add the same host twice.',
                  )
                return yield* writeSources([...configuredSources, added])
              }),
            ),
        }),
        contribute(pluginsCatalogRemoveSource).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const kept = configuredSources.filter(each => each.url !== input.source && PluginIndex.nameOf(each) !== input.source)
                if (kept.length === configuredSources.length)
                  return yield* Store.failed(
                    `${input.source} is not a catalog source`,
                    `Pick one of ${configuredSources.map(PluginIndex.nameOf).join(', ') || 'none'} (\`notre plugins catalog sources\`).`,
                  )
                return yield* writeSources(kept)
              }),
            ),
        }),
        contribute(pluginsRecommended).impl({ name: 'manager', run: () => run(recommended.list) }),
        contribute(pluginsApplyRecommended).impl({ name: 'manager', run: input => run(recommended.apply(input)) }),
        contribute(pluginsPublish).impl({
          name: 'manager',
          run: input =>
            run(
              Publish.plan({
                path: input.path,
                cwd: path.resolve('.'),
                push: input.push === true,
                index: input.index,
                write: input.write === true,
              }),
            ),
        }),
        contribute(pluginsCreate).impl({
          name: 'manager',
          run: input =>
            run(
              Effect.gen(function* () {
                const directory =
                  input.directory ??
                  (control.project === null ? path.join(control.home, 'plugin-src', input.id) : path.join(control.project, '.notrecode', 'plugins', input.id))
                const created = yield* scaffold({ input, directory, testTimeout: '120 seconds' })
                // Isolated with what the manifest declares unless the caller explicitly passes `trusted`.
                const grant = input.grant ?? Grants.requestedOf(yield* Sources.readManifest(created.directory))
                const install = ['notre plugins install', created.directory, ...grant.map(token => `--grant ${token}`)].join(' ')
                const testsPassed = created.tests?.passed === true || input.test === false
                const activated = input.activate === true && testsPassed ? yield* manager.install({ source: created.directory, grant }) : null

                const next =
                  activated !== null
                    ? `Live: try \`notre ops run ${created.operation} '{"name":"Ada"}'\`; after editing, \`notre plugins update ${input.id}\`.`
                    : created.tests !== null && !created.tests.passed
                      ? `Tests failed: fix the files under ${created.directory}, re-run them (\`${created.tests.command.join(' ')}\`), then activate with \`${install}\`.`
                      : `Edit the files, then activate with \`${install}\` (or call plugins.create again with activate: true for a new plugin).`
                return { ...created, id: input.id, activated, next }
              }),
            ),
        }),
      ]
      // `tools.exposed` belongs to the mcp built-in; marking without it would target an operation this generation lacks.
      const ui = contributeUi({
        plugin: managerId,
        entries: [
          pluginsSettingsSection,
          setupSettingsSection,
          sharingSettingsSection,
          discoverPanel,
          packsPanel,
          pluginPanel,
          whatsNewPanel,
          updatePanel,
          updateChip,
          shareEntry,
          shareThreadCommand,
          joinTeamPanel,
          joinTeamCommand,
          sharingStatusItem,
          sharingModeStatusItem,
          pluginRowKind,
          firstRunCard,
          firstVisit,
        ],
      })
      const catalog = whenLoaded(exposeTools({ name: 'plugin-manager-catalog', defaults: true, entries: catalogRows }))
      return active.builtin.includes('mcp') ? [...contributions, exposures, catalog, ui] : [...contributions, ui]
    }),
  })
