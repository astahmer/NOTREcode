import { type ConformanceReport, type IsolationTarget, runConformance } from '@notrecode/conformance'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type AnyOperation } from '@notrecode/kernel/operation'
import { definePlugin, type Plugin } from '@notrecode/kernel/plugin'
import { type Exposure, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { type BuiltinPlugin, local, type RuntimeServices } from '@notrecode/runtime'
import { ConfigProvider, Effect, FileSystem, Layer, Schema } from 'effect'
import { PluginOperationFailed } from './contracts.ts'

const isOperationFailed = Schema.is(PluginOperationFailed)

/** What every channel classifies by: the plugins' own marks plus the harness catalog. Empty without the mcp built-in. */
const exposuresOf = (kernel: KernelShape) => kernel.invoke(toolsExposed, {}).pipe(Effect.orElseSucceed((): ReadonlyArray<Exposure> => []))

const resolved = (entry: BuiltinPlugin, config: Schema.Json) =>
  entry.resolve(config).pipe(
    Effect.mapError(
      error =>
        new PluginOperationFailed({
          message: `the config of ${entry.id} does not decode: ${error.message}`,
          hint: `Fix plugins.builtin.${entry.id}.config (notre plugins info ${entry.id} shows its schema), then run the conformance again.`,
        }),
    ),
  )

/**
 * A built-in entry's plugins through the suite, each beside the other plugins of its entry and the entries its manifest
 * requires, inside a scratch runtime on a temporary home: the setups run against a throwaway database, never this
 * installation's data.
 */
export const builtinConformance = (options: {
  readonly catalog: ReadonlyArray<BuiltinPlugin>
  readonly entry: BuiltinPlugin
  readonly config: Schema.Json | null
}) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem
      const home = yield* fs.makeTempDirectoryScoped({ prefix: 'notrecode-conformance-' })
      const scratch = local({ project: null, builtins: () => options.catalog, pluginLoad: 'off', eventsBackend: 'in-process' }).pipe(
        Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: { NOTRECODE_HOME: home } }))),
      )
      return yield* Effect.gen(function* () {
        const exposures = yield* exposuresOf(yield* Kernel)
        const members = yield* resolved(options.entry, options.config ?? {})
        const required = options.catalog.filter(entry =>
          (options.entry.manifest?.requires?.plugins ?? []).some(each => (typeof each === 'string' ? each : each.id) === entry.id),
        )
        const requires = (yield* Effect.forEach(required, entry =>
          Effect.orElseSucceed(entry.resolve({}), (): ReadonlyArray<Plugin<RuntimeServices>> => []),
        )).flat()
        return yield* Effect.forEach(members, plugin =>
          runConformance(plugin, { exposures, requires, companions: members.filter(other => other.id !== plugin.id) }),
        )
      }).pipe(
        Effect.provide(scratch),
        Effect.mapError(error =>
          isOperationFailed(error)
            ? error
            : new PluginOperationFailed({
                message: `the scratch runtime for the conformance run did not boot: ${error instanceof Error ? error.message : String(error)}`,
                hint: 'Check that the temporary folder is writable and that this build ships the SQLite driver (the Node runtime does), then retry.',
              }),
        ),
      )
    }),
  ).pipe(Effect.withSpan('plugins conformance', { attributes: { plugin: options.entry.id, kind: 'builtin' } }))

/**
 * An installed or hot plugin, from the operations it serves in this generation: its code is never loaded a second time
 * in this process (an installed plugin may be untrusted), so setup and reload are not checked here. An installed plugin
 * is loaded once more the way the plugin host runs it untrusted, with exactly the permissions its manifest requests.
 */
export const servedConformance = (options: {
  readonly id: string
  readonly version: string
  readonly operations: ReadonlyArray<AnyOperation>
  readonly kernel: KernelShape
  readonly isolation: IsolationTarget | undefined
}) =>
  Effect.gen(function* () {
    const served = definePlugin({ id: options.id, version: options.version, operations: options.operations, setup: Effect.succeed([]) })
    const base = { exposures: yield* exposuresOf(options.kernel), skip: ['isolated-setup', 'hot-reload'] as const }
    const report: ConformanceReport =
      options.isolation === undefined ? yield* runConformance(served, base) : yield* runConformance(served, { ...base, isolation: options.isolation })

    return [report]
  }).pipe(Effect.withSpan('plugins conformance', { attributes: { plugin: options.id, kind: 'served' } }))
