import type { KernelShape } from '@notrecode/kernel/kernel-service'
import type { Plugin } from '@notrecode/kernel/plugin'
import { makeDefectMeter } from '@notrecode/plugin-host/defect-meter'
import { Cause, Duration, Effect, FiberMap, Option, Record, Ref, type Scope, Stream, SubscriptionRef } from 'effect'

/**
 * The reads every surface needs whatever else is on: the thread list, the plugin list the web's plugin UI waits on, the
 * UI contributions and the settings. A built-in that makes one of them fail or stall broke the others (AGENTS rule 6).
 */
const coreReads = ['threads.list', 'plugins.list', 'ui.contributions', 'config.schema'] as const

/** How long each core read may take right after a built-in is switched on. Default: fifteen seconds. */
const defaultHealthBudget = Duration.seconds(15)

export interface BuiltinProbationOptions {
  readonly kernel: KernelShape
  /** `plugins.probation`: `null` turns it off. */
  readonly probation: { readonly windowSeconds: number; readonly maxDefects: number } | null
  readonly healthBudget?: Duration.Input | undefined
  /** Turns the built-in off again the way a person would (`plugins.disable`), so the config file says it too. */
  readonly disable: (id: string) => Effect.Effect<unknown, unknown>
}

/**
 * Make-before-break for a built-in switched on while running, after its generation swapped in: it is on probation for
 * `plugins.probation.windowSeconds`. The core reads must answer within the health budget, and its own contributions may
 * throw fewer than `maxDefects` defects; otherwise it is turned off again and the reason names it and the way back.
 */
export const makeBuiltinProbation = Effect.fn('builtin probation make')(function* (
  options: BuiltinProbationOptions,
): Effect.fn.Return<BuiltinProbation, never, Scope.Scope> {
  const meter = yield* makeDefectMeter
  const watching = yield* Ref.make<ReadonlySet<string>>(new Set())
  const reverted = yield* Ref.make<Record.ReadonlyRecord<string, string>>({})
  const probes = yield* FiberMap.make<string>()
  const budget = Duration.fromInputUnsafe(options.healthBudget ?? defaultHealthBudget)

  /** The first core read that failed or stalled, or `none` when every one answered in time. */
  const health = Effect.forEach(
    coreReads,
    id =>
      options.kernel.invokeEncoded(id, {}).pipe(
        Effect.timeoutOption(budget),
        Effect.map(answer => (Option.isNone(answer) ? Option.some(`${id} did not answer within ${Duration.format(budget)}`) : Option.none())),
        // A read nobody serves (its plugin is off) is not this built-in's fault.
        Effect.catchTag('ResolutionError', () => Effect.succeed(Option.none<string>())),
        Effect.catchCause(cause => Effect.succeed(Option.some(`${id} failed: ${Cause.pretty(cause).split('\n')[0] ?? 'a defect'}`))),
      ),
    { concurrency: 'unbounded' },
  ).pipe(Effect.map(results => Option.firstSomeOf(results)))

  const revert = (id: string, reason: string) =>
    Effect.gen(function* () {
      const message = `${id} was turned off again: ${reason}. Run \`notre plugins info ${id}\` for what it needs, then \`notre plugins enable ${id}\` once it is fixed.`
      yield* Ref.update(reverted, current => ({ ...current, [id]: message }))
      yield* Effect.logWarning(message)
      yield* options.disable(id).pipe(Effect.catchCause(cause => Effect.logWarning(`${id} could not be turned off again: ${String(cause)}`)))
    }).pipe(Effect.withSpan('builtin probation revert', { attributes: { plugin: id } }))

  const probe = (id: string, probation: NonNullable<BuiltinProbationOptions['probation']>) =>
    Effect.gen(function* () {
      yield* SubscriptionRef.update(meter.counts, counts => new Map(counts).set(id, 0))
      const defects = SubscriptionRef.changes(meter.counts).pipe(
        Stream.filter(counts => (counts.get(id) ?? 0) >= probation.maxDefects),
        Stream.runHead,
        Effect.as(Option.some(`it threw ${probation.maxDefects === 1 ? 'a defect' : `${probation.maxDefects} defects`} during probation`)),
      )
      const sick = Effect.flatMap(health, found => (Option.isSome(found) ? Effect.succeed(found) : Effect.never))
      const window = Effect.as(Effect.sleep(Duration.seconds(probation.windowSeconds)), Option.none<string>())
      const verdict = yield* Effect.raceAll([defects, sick, window])
      yield* Ref.update(watching, current => new Set([...current].filter(each => each !== id)))
      if (Option.isSome(verdict)) yield* revert(id, verdict.value)
    }).pipe(Effect.withSpan('builtin probation', { attributes: { plugin: id } }))

  return {
    instrument: (id, plugin) =>
      Effect.map(Ref.get(watching), probing =>
        probing.has(id) ? { ...plugin, setup: Effect.map(plugin.setup, contributions => contributions.map(each => meter.instrument(id, each))) } : plugin,
      ),
    watch: ids =>
      Effect.gen(function* () {
        if (options.probation === null || ids.length === 0) return
        // A built-in switched off and on again may still be on its earlier probation. That probe is stopped first, so it
        // can neither take the built-in off the watch list this switch-on needs nor report a verdict about a generation
        // that is gone (both found by a TLA+ model of this probation, 2026-12-20).
        yield* Effect.forEach(ids, id => FiberMap.remove(probes, id), { discard: true })
        yield* Ref.update(watching, current => new Set([...current, ...ids]))
        yield* Ref.update(reverted, current => Record.filter(current, (_version, id) => !ids.includes(id)))
      }),
    start: ids =>
      Effect.gen(function* () {
        const probation = options.probation
        if (probation === null) return
        yield* Effect.forEach(ids, id => FiberMap.run(probes, id, probe(id, probation)), { discard: true })
      }),
    reverted: Ref.get(reverted),
  } satisfies BuiltinProbation
})

export interface BuiltinProbation {
  /** The plugin as the generation loads it: metered while its built-in is on probation. */
  readonly instrument: <R>(id: string, plugin: Plugin<R>) => Effect.Effect<Plugin<R>>
  /**
   * Puts built-ins on probation before their generation builds, so their contributions are metered from the start. A probe
   * still running from an earlier switch-on of the same built-in is stopped.
   */
  readonly watch: (ids: ReadonlyArray<string>) => Effect.Effect<void>
  /** Starts the probation of built-ins whose generation now serves. */
  readonly start: (ids: ReadonlyArray<string>) => Effect.Effect<void>
  /** Built-in id → why it was turned off again and how to bring it back. */
  readonly reverted: Effect.Effect<Record.ReadonlyRecord<string, string>>
}
