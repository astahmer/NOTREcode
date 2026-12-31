import { serveLogLeftovers } from './serve-log.ts'
import { LiveConfig, PendingRestart, RuntimeConfig, TrustError, TrustInfo, TrustStore } from '@notrecode/runtime-contracts/services'
import { contribute } from '@notrecode/kernel/contribution'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { ResolutionError } from '@notrecode/kernel/errors'
import { callerRootedAtOwner, CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { definePlugin } from '@notrecode/kernel/plugin'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import { contractManifest, ContractManifestSchema } from '@notrecode/language-host/manifest'
import { Effect, FileSystem, Option, Path, Schema, Stream } from 'effect'
import { Digest } from 'effect/crypto'
import { ApprovalMode, ConfiguredParticipant, PluginLoad, PluginSourceConfig } from './config.ts'
import { configResolve } from './config-resolve.ts'
import { trustGrant, trustRevoke, trustStatus } from './trust.ts'
import { OwnerTokens } from './owner-token.ts'
import { OwnerTokenFailure, serverOwnerToken } from './owner-token-operation.ts'
import { pluginSwitch } from './plugin-switch.ts'
import { pluginsDisable, pluginsEnable, pluginsList } from './plugin-switch-contracts.ts'
import { NotificationAudienceUnsupported, notificationsAudience } from '@notrecode/runtime-contracts/notifications'
import {
  HotUpdate,
  serveHot,
  serveRestart,
  type ServeRestarted,
  ServeRestartFailed,
  serveRestartFailure,
  ServerUptime,
} from '@notrecode/runtime-contracts/serve-restart'
import { InstallationReadFailed, type InstallationReads, lkgStatus, serveStatus } from '@notrecode/runtime-contracts/installation-reads'
import { type RestartAsk, RestartAsks } from './restart-asks.ts'
import { RestartFailures } from './restart-failure.ts'
import { soloAudience } from './solo-audience.ts'
import { entries as catalogRows } from './runtime-exposures.ts'
import { httpStreams, httpStreamsBase } from '@notrecode/runtime-contracts/http-streams'
import { contributeUi } from '@notrecode/runtime-contracts/ui'
import { personOnlyGuard } from '@notrecode/runtime-contracts/person-only'
import { PersonalFields } from '@notrecode/runtime-contracts/personal-fields'

export const Profile = Schema.Literals(['local', 'server', 'worker'])
export type Profile = typeof Profile.Type

/** What a running installation is: no secrets, only paths, switches, references and the identity local calls run as. */
export const RuntimeInfo = Schema.Struct({
  profile: Profile,
  home: Schema.String,
  project: Schema.NullOr(Schema.String),
  participant: ConfiguredParticipant,
  sqlite: Schema.String,
  plugins: Schema.Struct({ load: PluginLoad, sources: Schema.Array(PluginSourceConfig), builtin: Schema.Array(Schema.String) }),
  approvals: ApprovalMode,
  /** Project trust: `null` without a project. */
  trust: Schema.NullOr(TrustInfo),
  /** Milliseconds from loading config to a ready kernel with storage, plugins and recovery started. `null` while booting. */
  bootMillis: Schema.NullOr(Schema.Number),
  server: Schema.NullOr(Schema.Struct({ url: Schema.String, wsUrl: Schema.String })),
  /** How long the server has served and the updates it took in since its cold start; `null` in a process that serves nothing. */
  uptime: Schema.NullOr(ServerUptime),
  /** Settings saved since boot that this process keeps at their old value until it restarts (`dataDir`, `sqlite`, …). */
  pendingRestart: Schema.Array(PendingRestart),
  /** `notre serve --hot`: where its last web rebuild stands (`serve.hot` follows it); `null` when not hot. */
  hot: Schema.NullOr(HotUpdate),
})
export type RuntimeInfo = typeof RuntimeInfo.Type

export const runtimeInfo = defineOperation({
  id: 'runtime.info',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'Running profile, home, project, local caller, database file, plugin sources, enabled built-ins, approval mode, project trust, boot time, server address and uptime, restarts and hot reloads since cold start, settings pending restart and --hot status.',
  input: Schema.Struct({}),
  output: RuntimeInfo,
})

/** The kernel's `PlanExplanation` as a Schema, so the plan of any operation can cross the CLI and the transport. */
export const PlanExplanationSchema = Schema.Struct({
  operationId: Schema.String,
  generation: Schema.Number,
  planHash: Schema.String,
  direct: Schema.Boolean,
  steps: Schema.Array(
    Schema.Struct({
      contribution: Schema.String,
      plugin: Schema.String,
      phase: Schema.String,
      scope: Schema.String,
      band: Schema.optionalKey(Schema.String),
      placedBy: Schema.Array(Schema.String),
    }),
  ),
  impl: Schema.Struct({
    winner: Schema.String,
    previous: Schema.optionalKey(Schema.String),
    shadowed: Schema.Array(Schema.Struct({ contribution: Schema.String, lostBecause: Schema.String })),
  }),
  skipped: Schema.Array(Schema.Struct({ contribution: Schema.String, why: Schema.String })),
})

export const operationsExplain = defineOperation({
  id: 'operations.explain',
  kind: 'query',
  exposure: ['default'],
  description:
    'Explains the plan an operation resolves to for the caller in the current generation: the winning implementation, what it shadowed, every guard, decorator and observer in order and why it sits there, and contributions skipped for this caller. Pass `input` to resolve match keys the way that input would.',
  input: Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Unknown) }),
  output: PlanExplanationSchema,
  error: ResolutionError,
})

/** One operation of the live registry as a client sees it: who wins today and what it costs to call. */
const OperationRow = Schema.Struct({
  id: Schema.String,
  kind: Schema.String,
  description: Schema.String,
  approval: Schema.Boolean,
  /** A seam one plugin provides for another: with no provider enabled it is unprovided, not unresolved. */
  seam: Schema.Boolean,
  implementedBy: Schema.NullOr(Schema.String),
  contributions: Schema.Int,
  direct: Schema.Boolean,
  unresolved: Schema.NullOr(Schema.String),
})

export const operationsList = defineOperation({
  id: 'operations.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'The live operation registry of the current generation: each operation with the contribution that implements it for the caller, how many contributions its plan has, whether it compiles to its implementation directly, and why it cannot resolve. Filter by id prefix or kind. operations.explain shows one plan in detail.',
  input: Schema.Struct({
    prefix: Schema.optionalKey(Schema.String),
    kind: Schema.optionalKey(Schema.Literals(['query', 'mutation', 'stream', 'subscription'])),
  }),
  output: Schema.Struct({ generation: Schema.Number, operations: Schema.Array(OperationRow) }),
})

export const operationsContracts = defineOperation({
  id: 'operations.contracts',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The language-neutral contract of operations in the current generation: JSON Schema (draft 2020-12) for each input, output and error, with a fingerprint that changes exactly when a caller or a plugin in another language must re-check compatibility. Pass `ids` to describe only those operations; omit it for all.',
  input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: ContractManifestSchema,
  error: ResolutionError,
})

/** What `serve.restart` answers in a process that runs no `notre serve`: the command that asks the one that does. */
const noServerHere = new ServeRestartFailed({
  message: 'this process runs no `notre serve`, so it has no server to restart',
  hint: 'Run `notre serve --restart`: it asks the `notre serve` this home runs; start one with `notre serve` if none is running.',
})

/** What the two installation reads answer in a program that embeds the runtime without the CLI's readers. */
const noReader = (command: string) => () =>
  Effect.fail(new InstallationReadFailed({ message: 'this program cannot read that', hint: `Run \`${command}\` in a terminal on this machine.` }))

const noReads: InstallationReads = {
  serve: noReader('notre serve status'),
  lkg: noReader('notre lkg status'),
}

/** The operations the runtime's own plugin defines in every process. */
export const runtimeOperations = [
  runtimeInfo,
  operationsExplain,
  operationsList,
  operationsContracts,
  trustStatus,
  trustGrant,
  trustRevoke,
  configResolve,
  serverOwnerToken,
  serveRestart,
  serveRestartFailure,
  serveStatus,
  lkgStatus,
  serveHot,
  pluginsList,
  pluginsEnable,
  pluginsDisable,
  notificationsAudience,
  httpStreams,
] as const

/**
 * The runtime's own plugin; always loaded, like the plugin host's. `restart` is the `notre serve` process's own successor
 * start (`apps/cli/src/serve-handoff.ts`): `serve.restart` is defined here in every process, so a run's pinned plugin
 * identity is the same in `notre serve` and in a one-shot command that approves it.
 */
export const runtimePlugin = (
  info: Effect.Effect<RuntimeInfo>,
  project: string | null = null,
  restart: (ask: RestartAsk) => Effect.Effect<ServeRestarted, ServeRestartFailed> = () => Effect.fail(noServerHere),
  /** `serve.hot`: the hot server's web rebuilds, current first; `null` once in a process that is not hot. */
  hot: Stream.Stream<HotUpdate | null> = Stream.make(null),
  reads: InstallationReads = noReads,
) =>
  definePlugin({
    id: 'runtime',
    version: '0.1.0',
    operations: [...runtimeOperations],
    setup: Effect.gen(function* () {
      const trust = yield* TrustStore
      const live = yield* LiveConfig
      const runtimeConfig = yield* RuntimeConfig
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path

      const projectOf = (requested: string | undefined): Effect.Effect<string, TrustError> =>
        requested !== undefined
          ? Effect.succeed(requested)
          : project === null
            ? Effect.fail(
                new TrustError({
                  reason: 'this runtime has no project, so trust needs an explicit project path',
                  hint: 'Pass { "project": "/path/to/repo" }, or run the runtime from the project folder.',
                }),
              )
            : Effect.succeed(project)
      return [
        ...serveLogLeftovers(runtimeConfig.home, fs, path),
        // The harness catalog's runtime rows: this plugin impls them, so its own setup marks them (composition wave 6c).
        whenLoaded(exposeTools({ name: 'runtime-catalog', defaults: true, entries: catalogRows })),
        ...(yield* pluginSwitch),
        personOnlyGuard,
        httpStreamsBase,
        contribute(runtimeInfo).impl({ name: 'runtime', run: () => info }),
        contribute(serveHot).impl({ name: 'runtime', run: () => hot }),
        contributeUi({
          plugin: 'runtime',
          entries: [
            {
              _tag: 'ComposerCommand',
              plugin: 'runtime',
              id: 'runtime.status',
              slash: 'status',
              title: 'Status',
              description: 'The profile, home, project, plugins and server this installation runs with',
              icon: 'activity',
              section: 'commands',
              run: { _tag: 'Operation', operation: 'runtime.info', input: {} },
            },
          ],
        }),
        // What no roster plugin's `around` decided: refused with the plugins that decide audiences, never guessed. A solo
        // installation (`sharing.ts`) loads no roster, yet its owner must still hear about their own runs: there, every
        // audience but Team is the owner, as membership answers it before the first organization.
        contribute(notificationsAudience).impl({
          name: 'undecided',
          run: request =>
            Effect.gen(function* () {
              const config = yield* live.current
              const caller = (yield* CurrentInvocation).participant
              const ids = config.sharing === false ? soloAudience({ request, owners: ['local', config.participant.id], caller: caller.id }) : []
              if (ids.length > 0) return ids.map(id => ({ id, kind: 'human' as const, installation: caller.installation ?? null }))
              return yield* new NotificationAudienceUnsupported({
                audience: request.audience._tag,
                message: `no loaded plugin decides the ${request.audience._tag} audience`,
                hint: 'Enable members (Owner, Thread, Participant, Caller) with `notre plugins enable members`, or team (Team) with `notre plugins enable team`: an audience is a selector, never a broadcast.',
              })
            }),
        }),
        // A per-person setting (`inbox.email`) resolves whole only for the owner: anyone else reads their own row of it, as
        // `config.get` answers them (PR #82 review, must-fix 3: `config.resolve inbox.email` named every member's address).
        contribute(configResolve).impl({
          name: 'live',
          run: input =>
            Effect.flatMap(live.resolve(input), resolved =>
              PersonalFields.covers(resolved.key)
                ? Effect.gen(function* () {
                    if (yield* callerRootedAtOwner) return resolved
                    const me = PersonalFields.viewerOf((yield* CurrentInvocation).participant)

                    return { ...resolved, value: PersonalFields.value(resolved.key, resolved.value, me) }
                  })
                : Effect.succeed(resolved),
            ),
        }),
        contribute(operationsExplain).impl({
          name: 'runtime',
          run: request =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const operation = yield* kernel.operation(request.operation)
              // Explained for the caller: participant-matched contributions (an agent-only redaction) show as applied or skipped.
              return yield* kernel.explain(operation, yield* CurrentInvocation, request.input)
            }),
        }),
        contribute(operationsList).impl({
          name: 'runtime',
          run: request =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const invocation = yield* CurrentInvocation
              const generation = yield* kernel.generation
              const operations = [...(yield* kernel.operations)]
                .filter(
                  operation =>
                    (request.prefix === undefined || operation.id.startsWith(request.prefix)) &&
                    (request.kind === undefined || operation.kind === request.kind),
                )
                .sort((left, right) => left.id.localeCompare(right.id))

              const row = (
                operation: (typeof operations)[number],
                explained: { implementedBy: string | null; contributions: number; direct: boolean; unresolved: string | null },
              ) => ({
                id: operation.id,
                kind: operation.kind,
                description: operation.description ?? '',
                approval: operation.approval === true,
                seam: operation.seam === true,
                ...explained,
              })
              return {
                generation: generation.id,
                operations: yield* Effect.forEach(operations, operation =>
                  kernel.explain(operation, invocation).pipe(
                    Effect.map(plan =>
                      row(operation, {
                        implementedBy: plan.impl.winner,
                        contributions: plan.steps.length,
                        direct: plan.direct,
                        unresolved: null,
                      }),
                    ),
                    // An operation nothing implements is listed with the reason, never hidden: that is what an operator looks for.
                    Effect.catchTag('ResolutionError', error =>
                      Effect.succeed(row(operation, { implementedBy: null, contributions: 0, direct: false, unresolved: error.message })),
                    ),
                  ),
                ),
              }
            }),
        }),
        contribute(operationsContracts).impl({
          name: 'runtime',
          run: request =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const operations = request.ids === undefined ? yield* kernel.operations : yield* Effect.forEach(request.ids, id => kernel.operation(id))
              return yield* contractManifest(operations).pipe(Effect.provide(Digest.layerWebCrypto))
            }),
        }),
        contribute(trustStatus).impl({
          name: 'store',
          run: input => Effect.flatMap(projectOf(input.project), next => trust.status(next)),
        }),
        contribute(trustGrant).impl({
          name: 'store',
          run: input => Effect.flatMap(projectOf(input.project), next => trust.grant({ project: next, confirm: input.confirm })),
        }),
        contribute(trustRevoke).impl({ name: 'store', run: input => Effect.flatMap(projectOf(input.project), next => trust.revoke({ project: next })) }),
        contribute(serveRestart).impl({
          name: 'runtime',
          run: ({ reason }) => Effect.flatMap(CurrentInvocation, invocation => restart({ by: RestartAsks.byInvocation(invocation), reason })),
        }),
        contribute(serveRestartFailure).impl({
          name: 'runtime',
          run: () =>
            RestartFailures.read(runtimeConfig.home).pipe(
              Effect.map(Option.getOrNull),
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
            ),
        }),
        contribute(serveStatus).impl({ name: 'runtime', run: () => reads.serve(runtimeConfig) }),
        contribute(lkgStatus).impl({ name: 'runtime', run: () => reads.lkg(runtimeConfig) }),
        contribute(serverOwnerToken).impl({
          name: 'runtime',
          run: () =>
            OwnerTokens.ensure({ home: runtimeConfig.home, participant: runtimeConfig.participant }).pipe(
              Effect.provideService(FileSystem.FileSystem, fs),
              Effect.provideService(Path.Path, path),
              Effect.mapError(
                error =>
                  new OwnerTokenFailure({
                    reason: `the owner token could not be written: ${error instanceof Error ? error.message : String(error)}`,
                    hint: 'Check that NOTRECODE_HOME is readable and writable, then run `notre serve` again or `notre setup`.',
                  }),
              ),
            ),
        }),
      ]
    }),
  })
