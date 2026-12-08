import { contribute, CurrentInvocation, defineOperation, definePlugin, Kernel, ResolutionError } from '@maocode/kernel'
import { contractManifest, ContractManifestSchema } from '@maocode/language-host/manifest'
import { Effect, FileSystem, Path, Ref, Schema } from 'effect'
import { Digest } from 'effect/crypto'
import { ApprovalMode, ConfiguredParticipant, PluginLoad, PluginSourceConfig, RuntimeConfig } from './config.ts'
import { configResolve } from './config-resolve.ts'
import { LiveConfig, PendingRestart } from './live-config.ts'
import { TrustError, TrustInfo, trustGrant, trustRevoke, TrustStore, trustStatus } from './trust.ts'
import { OwnerTokens } from './owner-token.ts'
import { OwnerTokenFailure, serverOwnerToken } from './owner-token-operation.ts'
import { pluginSwitch } from './plugin-switch.ts'
import { pluginsDisable, pluginsEnable, pluginsList } from './plugin-switch-contracts.ts'
import { NotificationAudienceUnsupported, notificationsAudience } from '@maocode/runtime-contracts/notifications'
import { serveRestart, type ServeRestarted, ServeRestartFailed } from '@maocode/runtime-contracts/serve-restart'
import { httpStreams, httpStreamsBase } from '@maocode/runtime-contracts/http-streams'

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
  /** Settings saved since boot that this process keeps at their old value until it restarts (`dataDir`, `sqlite`, …). */
  pendingRestart: Schema.Array(PendingRestart),
})
export type RuntimeInfo = typeof RuntimeInfo.Type

export const runtimeInfo = defineOperation({
  id: 'runtime.info',
  kind: 'query',
  description:
    'Describes the running installation: profile, home, project, the participant local calls run as, database file, plugin sources, enabled built-ins, approval mode, project trust, boot time, server address and settings waiting for a restart.',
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
  description:
    'The language-neutral contract of operations in the current generation: JSON Schema (draft 2020-12) for each input, output and error, with a fingerprint that changes exactly when a caller or a plugin in another language must re-check compatibility. Pass `ids` to describe only those operations; omit it for all.',
  input: Schema.Struct({ ids: Schema.optionalKey(Schema.Array(Schema.String)) }),
  output: ContractManifestSchema,
  error: ResolutionError,
})

/** What `serve.restart` answers in a process that runs no `mao serve`: the command that asks the one that does. */
const noServerHere = new ServeRestartFailed({
  message: 'this process runs no `mao serve`, so it has no server to restart',
  hint: 'Run `mao serve restart`: it asks the `mao serve` this home runs; start one with `mao serve` if none is running.',
})

/**
 * The runtime's own plugin; always loaded, like the plugin host's. `restart` is the `mao serve` process's own successor
 * start (`apps/cli/src/serve-handoff.ts`): `serve.restart` is defined here in every process, so a run's pinned plugin
 * identity is the same in `mao serve` and in a one-shot command that approves it.
 */
export const runtimePlugin = (
  info: Ref.Ref<RuntimeInfo>,
  project: string | null = null,
  restart: Effect.Effect<ServeRestarted, ServeRestartFailed> = Effect.fail(noServerHere),
) =>
  definePlugin({
    id: 'runtime',
    version: '0.1.0',
    operations: [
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
      pluginsList,
      pluginsEnable,
      pluginsDisable,
      notificationsAudience,
      httpStreams,
    ],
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
                  hint: 'Pass { "project": "/path/to/repo" }, or run the runtime from the project directory.',
                }),
              )
            : Effect.succeed(project)
      return [
        ...(yield* pluginSwitch),
        httpStreamsBase,
        contribute(runtimeInfo).impl({ name: 'runtime', run: () => Ref.get(info) }),
        // What no roster plugin's `around` decided: refused with the plugins that decide audiences, never guessed.
        contribute(notificationsAudience).impl({
          name: 'undecided',
          run: request =>
            Effect.fail(
              new NotificationAudienceUnsupported({
                audience: request.audience._tag,
                message: `no loaded plugin decides the ${request.audience._tag} audience`,
                hint: 'Turn on members (Owner, Thread, Participant, Caller) with `mao plugins enable members`, or team (Team) with `mao plugins enable team`: an audience is a selector, never a broadcast.',
              }),
            ),
        }),
        contribute(configResolve).impl({ name: 'live', run: input => live.resolve(input) }),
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
        contribute(serveRestart).impl({ name: 'runtime', run: () => restart }),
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
                    hint: 'Check that MAOCODE_HOME is readable and writable, then run `mao serve` again or `mao setup`.',
                  }),
              ),
            ),
        }),
      ]
    }),
  })
