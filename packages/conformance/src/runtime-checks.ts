import { GenerationRejected } from '@notrecode/kernel/errors'
import { makeKernel } from '@notrecode/kernel/kernel'
import { type KernelOptions, type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Plugin } from '@notrecode/kernel/plugin'
import { type Exposure, toolsExposed } from '@notrecode/runtime-contracts/exposure'
import { Cause, Effect, Exit } from 'effect'
import { exposureBase } from './exposure-base.ts'
import { type CheckResult, type Finding, Results } from './report.ts'

/** An encoded call that must succeed after each load: `{ operation: 'notes.list', input: {} }`. */
export interface SmokeCall {
  readonly operation: string
  readonly input: unknown
}

/** A plugin wrapped so the check can count its setups and the scopes the kernel closed. */
const counted = <R>(plugin: Plugin<R>) => {
  const counts = { setups: 0, closes: 0 }
  const wrapped: Plugin<R> = {
    id: plugin.id,
    // Getters: a plugin may publish operations or a version it learns at runtime (the MCP client plugin does).
    get version() {
      return plugin.version
    },
    get operations() {
      return plugin.operations ?? []
    },
    setup: Effect.gen(function* () {
      counts.setups++
      yield* Effect.addFinalizer(() => Effect.sync(() => counts.closes++))
      return yield* plugin.setup
    }),
  }
  return { wrapped, counts }
}

const describeCause = (cause: Cause.Cause<unknown>) => {
  const squashed = Cause.squash(cause)
  if (squashed instanceof GenerationRejected) return squashed.errors.map(each => `${each.kind} ${each.operationId}: ${each.message}`).join('; ')
  if (typeof squashed === 'object' && squashed !== null && 'message' in squashed && typeof squashed.message === 'string') {
    const hint = 'hint' in squashed && typeof squashed.hint === 'string' ? ` (hint: ${squashed.hint})` : ''
    return `${squashed.message}${hint}`
  }
  return Cause.pretty(cause).split('\n')[0] ?? 'failed'
}

const smoke = (kernel: KernelShape, calls: ReadonlyArray<SmokeCall>, when: string) =>
  Effect.forEach(calls, call =>
    Effect.map(Effect.exit(kernel.invokeEncoded(call.operation, call.input)), (exit): ReadonlyArray<Finding> =>
      Exit.isSuccess(exit)
        ? []
        : [
            {
              severity: 'error',
              operation: call.operation,
              message: `the smoke call failed ${when}: ${describeCause(exit.cause)}`,
              fix: 'Make the operation work with only the services and plugins the conformance run provides, or fix the smoke input.',
            },
          ],
    ),
  ).pipe(Effect.map(results => results.flat()))

export interface RuntimeCheckOptions<R> {
  readonly plugin: Plugin<R>
  /** Plugins the target declares it needs (`requires.plugins`); nothing else is loaded beside it. */
  readonly requires: ReadonlyArray<Plugin<R>>
  /** Plugins that ship with the target (one built-in entry): loaded and unloaded together with it. */
  readonly companions: ReadonlyArray<Plugin<R>>
  readonly smoke: ReadonlyArray<SmokeCall>
  readonly kernel?: KernelOptions | undefined
}

export interface RuntimeChecks {
  readonly isolated: CheckResult
  readonly hotReload: CheckResult
  /** The marks the plugin contributed with `exposeTools`; `undefined` when its setup failed. */
  readonly exposures: ReadonlyArray<Exposure> | undefined
}

/**
 * `isolated-setup`: the plugin loads in a fresh kernel with only its declared requirements and the services the caller
 * provides, and every smoke call succeeds. `hot-reload`: it unloads and loads again twice, make-before-break, with its
 * setup scope closed at each unload and its operations and smoke calls working after each load.
 */
export const runtimeChecks = <R>(options: RuntimeCheckOptions<R>): Effect.Effect<RuntimeChecks, never, R> =>
  Effect.scoped(
    Effect.gen(function* () {
      const target = counted(options.plugin)
      const definesExposed = [options.plugin, ...options.companions, ...options.requires].some(plugin =>
        (plugin.operations ?? []).some(operation => operation.id === toolsExposed.id),
      )
      const support: ReadonlyArray<Plugin<R>> = definesExposed ? options.requires : [...options.requires, exposureBase]
      const ownOperations = (options.plugin.operations ?? []).map(operation => operation.id)
      const supportOperations = new Set(support.flatMap(plugin => (plugin.operations ?? []).map(operation => operation.id)))

      const booted = yield* Effect.exit(makeKernel([...support, ...options.companions, target.wrapped], options.kernel))
      if (Exit.isFailure(booted)) {
        const finding: Finding = {
          severity: 'error',
          message: `the kernel rejected the generation: ${describeCause(booted.cause)}`,
          fix: 'UnknownOperation: list the plugin that defines it in requires.plugins (its manifest). DuplicateImpl: resolve it with overrides, a scope or a strength.',
        }
        return {
          isolated: Results.of('isolated-setup', [finding]),
          hotReload: Results.of('hot-reload', [{ ...finding, message: 'not attempted: the plugin never loaded' }]),
          exposures: undefined,
        }
      }
      const kernel = booted.value
      const generation = yield* kernel.generation
      const failedSetup = generation.diagnostics.filter(line => line.startsWith(`plugin ${options.plugin.id} failed to set up`))
      const unimplemented = ownOperations.filter(id => generation.diagnostics.includes(`operation ${id} has no implementation`))
      const supportFailures = generation.diagnostics.filter(line => / failed to set up/u.test(line) && !line.startsWith(`plugin ${options.plugin.id} `))
      const isolatedFindings: Array<Finding> = [
        ...failedSetup.map((line): Finding => ({
          severity: 'error',
          message: line.slice(0, 600),
          fix: 'Declare what the setup needs: a service in the plugin type (provided by the entry point) or a plugin in requires.plugins; do not invoke undeclared operations during setup.',
        })),
        ...supportFailures.map((line): Finding => ({
          severity: 'error',
          message: `a required plugin failed: ${line.slice(0, 400)}`,
          fix: 'Run conformance on that plugin first.',
        })),
        ...unimplemented.map((id): Finding => ({
          severity: 'warn',
          operation: id,
          message: 'no implementation when loaded alone',
          fix: 'Implement it in this plugin, or list the plugin that implements it in requires.plugins (a contract published for others to implement is fine).',
        })),
      ]
      if (failedSetup.length > 0) {
        return {
          isolated: Results.of('isolated-setup', isolatedFindings),
          hotReload: Results.of('hot-reload', [
            { severity: 'error', message: 'not attempted: the setup failed in isolation', fix: 'Fix isolated-setup first.' },
          ]),
          exposures: undefined,
        }
      }
      isolatedFindings.push(...(yield* smoke(kernel, options.smoke, 'in isolation')))
      const exposed = yield* Effect.exit(kernel.invoke(toolsExposed, {}))
      const exposures = Exit.isSuccess(exposed) ? exposed.value : undefined

      const reloadFindings: Array<Finding> = []
      const fail = (message: string, fix: string) => reloadFindings.push({ severity: 'error', message, fix })
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each round depends on the previous generation
      for (const round of [1, 2]) {
        const unloaded = yield* Effect.exit(kernel.reload(support, { awaitRetired: true }))
        if (Exit.isFailure(unloaded)) {
          fail(
            `unload ${round} was rejected: ${describeCause(unloaded.cause)}`,
            'Nothing else may depend on the plugin being loaded; declare optional operations as such.',
          )
          break
        }
        if (target.counts.closes !== round)
          fail(
            `unload ${round} left the setup scope open (${target.counts.closes} closes for ${target.counts.setups} setups)`,
            'Acquire resources with Scope (acquireRelease, forkScoped) so the generation closes them.',
          )
        const lingering = yield* Effect.forEach(
          ownOperations.filter(id => !supportOperations.has(id)),
          id => Effect.map(Effect.exit(kernel.operation(id)), exit => (Exit.isSuccess(exit) ? [id] : [])),
        )
        if (lingering.flat().length > 0)
          fail(
            `after unload ${round} its operations still resolve: ${lingering.flat().join(', ')}`,
            'Operations must come from `operations` of a loaded plugin only.',
          )

        const loaded = yield* Effect.exit(kernel.reload([...support, ...options.companions, target.wrapped]))
        if (Exit.isFailure(loaded)) {
          fail(
            `load ${round + 1} was rejected: ${describeCause(loaded.cause)}`,
            'A second setup must not collide with state the first left behind (global registries, fixed ports, singletons).',
          )
          break
        }
        const failed = loaded.value.diagnostics.filter(line => line.startsWith(`plugin ${options.plugin.id} failed to set up`))
        if (failed.length > 0) {
          fail(
            `load ${round + 1} failed: ${failed.join('; ').slice(0, 600)}`,
            'A second setup must not collide with state the first left behind (global registries, fixed ports, singletons).',
          )
          break
        }
        if (target.counts.setups !== round + 1) fail(`load ${round + 1} did not run the setup again`, 'Keep all per-generation state inside setup.')
        reloadFindings.push(...(yield* smoke(kernel, options.smoke, `after reload ${round}`)))
      }

      return { isolated: Results.of('isolated-setup', isolatedFindings), hotReload: Results.of('hot-reload', reloadFindings), exposures }
    }),
  )
