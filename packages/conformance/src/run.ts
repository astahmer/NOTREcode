import type { KernelOptions } from '@notrecode/kernel/kernel-service'
import type { Plugin } from '@notrecode/kernel/plugin'
import type { Exposure } from '@notrecode/runtime-contracts/exposure'
import { Effect, type FileSystem, type Path } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'
import { ContractChecks } from './contract-checks.ts'
import { exposureBase } from './exposure-base.ts'
import { checkIsolatedGrants, type IsolationTarget } from './isolation.ts'
import { type CheckId, type CheckResult, ConformanceFailed, type ConformanceReport, failedChecks, formatReport, Results } from './report.ts'
import { runtimeChecks, type SmokeCall } from './runtime-checks.ts'
import { checkNoNodeImports } from './source-checks.ts'

export interface ConformanceOptions<R> {
  /** Plugins the target declares in `requires.plugins`: loaded beside it, nothing else is. */
  readonly requires?: ReadonlyArray<Plugin<R>>
  /** Plugins shipped with the target (the other plugins of one built-in entry): loaded and unloaded together with it. */
  readonly companions?: ReadonlyArray<Plugin<R>>
  /** Exposure entries kept outside the plugin (a catalog such as the harness exposures); merged with its own marks. */
  readonly exposures?: ReadonlyArray<Exposure>
  /** The plugin's source directory, scanned for Node built-in imports. Without it `no-node-imports` is skipped. */
  readonly sources?: { readonly directory: string; readonly allow?: ReadonlyArray<string> }
  /** How it runs as an untrusted installed plugin. Without it `isolated-grants` is skipped (built-ins run in-process). */
  readonly isolation?: IsolationTarget
  /** Encoded calls that must succeed in isolation and after every reload. */
  readonly smoke?: ReadonlyArray<SmokeCall>
  readonly kernel?: KernelOptions
  readonly skip?: ReadonlyArray<CheckId>
}

/**
 * Runs the plugin conformance suite: what every plugin, first or third party, must satisfy to be a notrecode plugin
 * (PRINCIPLES.md, AGENTS.md "Writing plugins"). Never fails: the report says what passed, failed or was skipped and
 * why; `assertConformance` turns failures into an error.
 *
 * `R` is what the plugin's setup needs; provide it (and `FileSystem`, `Path`, `ChildProcessSpawner`, e.g. with
 * `NodeServices.layer`) around the call.
 */
export const runConformance = <R>(
  plugin: Plugin<R>,
  options: ConformanceOptions<R> = {},
): Effect.Effect<ConformanceReport, never, R | FileSystem.FileSystem | Path.Path | ChildProcessSpawner.ChildProcessSpawner> =>
  Effect.gen(function* () {
    const skip = new Set(options.skip ?? [])
    const operations = plugin.operations ?? []
    const runtime = yield* runtimeChecks({
      plugin,
      requires: options.requires ?? [],
      companions: options.companions ?? [],
      smoke: options.smoke ?? [],
      kernel: options.kernel,
    })
    const exposures = [...(options.exposures ?? []), ...(runtime.exposures ?? [])]
    const exposureNote = runtime.exposures === undefined ? 'its own exposeTools marks were not read: the setup failed' : undefined
    const sources = options.sources
    const isolation = options.isolation
    const results: ReadonlyArray<CheckResult> = [
      ContractChecks.serialize(operations),
      ContractChecks.writesSayWhen(operations, exposures),
      ContractChecks.destructiveConfirm(operations, exposures),
      ContractChecks.errorsHint(operations),
      ContractChecks.exposureClassified(operations, exposures, exposureNote),
      runtime.isolated,
      isolation === undefined
        ? Results.skipped('isolated-grants', 'no isolation target: pass `isolation` for an installable plugin (built-ins run in-process)')
        : skip.has('isolated-grants')
          ? Results.skipped('isolated-grants', 'skipped by the caller')
          : yield* checkIsolatedGrants({
              id: plugin.id,
              version: plugin.version,
              operations: operations.map(operation => operation.id),
              target: isolation,
              base: [exposureBase, ...(isolation.requires ?? [])],
            }),
      sources === undefined ? Results.skipped('no-node-imports', 'no `sources` folder given') : yield* checkNoNodeImports(sources),
      runtime.hotReload,
    ]

    return {
      plugin: plugin.id,
      version: plugin.version,
      operations: operations.map(operation => operation.id),
      checks: results.map(result => (skip.has(result.check) && result.status !== 'skip' ? Results.skipped(result.check, 'skipped by the caller') : result)),
    }
  }).pipe(Effect.withSpan('conformance run', { attributes: { plugin: plugin.id, operations: plugin.operations?.length ?? 0 } }))

/** `runConformance`, failing with `ConformanceFailed` (the formatted report in `report`) when any check failed. */
export const assertConformance = <R>(plugin: Plugin<R>, options: ConformanceOptions<R> = {}) =>
  Effect.flatMap(runConformance(plugin, options), report => {
    const failed = failedChecks(report)
    return failed.length === 0
      ? Effect.succeed(report)
      : Effect.fail(
          new ConformanceFailed({
            plugin: report.plugin,
            checks: failed,
            report: formatReport(report),
            hint: `Fix the findings listed in report (each names its fix), or pass skip: [${failed.map(check => `'${check}'`).join(', ')}] with the reason in your test.`,
          }),
        )
  })
