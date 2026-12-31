import { Cause, Context, Deferred, Duration, Effect, Exit, Fiber, identity, Layer, Option, Scope, Semaphore, Stream, SubscriptionRef } from 'effect'
import { type ApprovalIssuerShape, CurrentApproval, makeApprovalIssuer } from './approval.ts'
import { IssuerClaimRef, makeIssuerClaim } from './approval-claim.ts'
import { ArrangementSlotRef, type ArrangementSpec, rearrangeSpec } from './arrangement.ts'
import { EncodedBoundary } from './boundary.ts'
import { erase, type ErasedValue } from './erase.ts'
import type { Contribution, EachContribution } from './contribution.ts'
import { GenerationRejected, generationRejectedMessage, type InvokeError, PlanDrift, ResolutionError, resolutionError } from './errors.ts'
import { errorHints } from './hints.ts'
import { IdempotencyStore, makeIdempotency, makeMemoryIdempotencyStore } from './idempotency.ts'
import {
  CallerGrant,
  callerIsPerson,
  CallerOwner,
  CallerSession,
  CurrentInvocation,
  type Invocation,
  type ScopeChain,
  type ScopeLevel,
  type ScopeRanking,
  scopeRanking,
} from './invocation.ts'
import {
  type GenerationInfo,
  type InvokeOptions,
  Kernel,
  KernelHandle,
  KernelNotReady,
  type KernelOptions,
  type KernelWatch,
  type EncodedStream,
  type KernelShape,
  type PinRef,
  PlanObserver,
  AbsentOperation,
  OnlyJudged,
  type ReloadOptions,
} from './kernel-service.ts'
import { CurrentPin } from './pin.ts'
import { BootTrace } from './boot-trace.ts'
import { DecisionLog } from './explain.ts'
import { ContentHash } from './hash.ts'
import type { AnyOperation, OperationDef, StreamKind, UnaryKind } from './operation.ts'
import { isStreamingOperation, isUnaryOperation } from './operation-kind.ts'
import { type CompiledPlan, compilePlan, ObserverStart, orderContributions, type Registered, startObserversAtOnce } from './plan.ts'
import { makePlanCache, type PlanCache } from './plan-cache.ts'
import type { Plugin } from './plugin.ts'
import { coreScopeModel } from './vocabulary.ts'

interface Generation {
  readonly id: number
  readonly info: GenerationInfo
  /** The plugin objects this generation was built from, so `refresh` can rebuild it with the same set. */
  readonly plugins: ReadonlyArray<Plugin<unknown>>
  readonly pluginKeys: ReadonlyArray<string>
  readonly scopes: ReadonlyArray<Scope.Closeable>
  readonly operations: ReadonlyMap<string, AnyOperation>
  readonly contributions: ReadonlyMap<string, ReadonlyArray<Registered>>
  /** What the plugins registered before any arrangement, so `explain` can preview another one. */
  readonly raw: ReadonlyMap<string, ReadonlyArray<Registered>>
  /** Contributions an arrangement disabled, per operation, with the reason `explain` reports. */
  readonly disabled: ReadonlyMap<string, ReadonlyArray<Skipped>>
  /** Plans that do not depend on the invocation (no scoped or matched contributions): resolved once, no lookup key. */
  readonly invariant: Map<string, CompiledPlan | ResolutionError>
  /** Plans keyed by the invocation (scope chain, participant, match key): bounded, least recently used dropped first. */
  readonly plans: PlanCache<CompiledPlan | ResolutionError>
  inflight: number
  pins: number
  retired: boolean
  /** Done once `retired`: what `KernelHandle.retired` of this generation's setups waits on. */
  readonly replaced: Deferred.Deferred<void>
}

const emptyList: ReadonlyArray<Registered> = []

/** Why a setup failed, in the plugin's own words: its error's `message`, then its `cause`'s `message` when that adds a reason, then its `hint` when it carries one. No final period: a caller adds its own sentence. */
const setupFailureReason = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  if (typeof error !== 'object' || error === null || !('message' in error) || typeof error.message !== 'string' || error.message === '') return String(cause)
  const causeMessage =
    'cause' in error && error.cause instanceof Error && error.cause.message !== '' && !error.message.includes(error.cause.message)
      ? error.cause.message
      : undefined
  const sentences = [
    error.message,
    ...(causeMessage === undefined ? [] : [causeMessage]),
    ...('hint' in error && typeof error.hint === 'string' ? [error.hint] : []),
  ]
  return sentences.map(sentence => sentence.replace(/\.$/u, '')).join('. ')
}

interface Skipped {
  readonly contribution: string
  readonly why: string
}

/**
 * Applies the arrangements of one generation to what the plugins registered: disabled contributions are dropped (and
 * reported), the others get their new band, constraints, strength or scope, marked with who changed them.
 */
const applyArrangements = (raw: ReadonlyMap<string, ReadonlyArray<Registered>>, arrangements: ReadonlyArray<ArrangementSpec>) => {
  const contributions = new Map<string, Array<Registered>>()
  const disabled = new Map<string, Array<Skipped>>()
  for (const [operationId, items] of raw) {
    const kept: Array<Registered> = []
    for (const item of items) {
      let spec = item.spec
      const by: Array<string> = []
      let off: Skipped | undefined
      for (const arrangement of arrangements) {
        const change = arrangement.rearrange({ id: item.id, pluginId: item.pluginId, operationId, phase: item.spec.phase })
        if (change === undefined) continue
        if (change.disabled !== undefined) {
          off = { contribution: item.id, why: `disabled by ${change.by}: ${change.disabled}` }
          break
        }
        spec = rearrangeSpec(spec, change)
        by.push(change.by)
      }
      if (off !== undefined) {
        disabled.set(operationId, [...(disabled.get(operationId) ?? []), off])
        continue
      }
      kept.push(by.length === 0 ? item : { ...item, spec, arrangedBy: by.join(', ') })
    }
    contributions.set(operationId, kept)
  }
  return { contributions, disabled }
}

const defaultPlanCacheCapacity = 1_024

/** 64-bit content address (two FNV-1a passes): stable across processes, enough to tell plugin sets apart. */
const identityOf = (parts: ReadonlyArray<string>): string => {
  const text = parts.join('\n')
  return `${ContentHash.short(text)}${ContentHash.short(`notrecode:${text}`)}`
}

/**
 * What one loaded plugin defines and contributes, as a content address: its operations (id, version, kind) and its
 * direct contributions (operation, phase, name), so a run record names a plugin whose surface changed under one
 * version. Cross-cutting (`contributeEach`) contributions are left out: they vary with the other plugins loaded.
 */
const pluginHashes = (
  loaded: ReadonlyArray<{ readonly id: string; readonly version: string }>,
  plugins: ReadonlyArray<Plugin<unknown>>,
  registered: ReadonlyMap<string, ReadonlyArray<Registered>>,
): ReadonlyMap<string, string> => {
  const parts = new Map<string, Array<string>>(loaded.map(plugin => [plugin.id, [`${plugin.id}@${plugin.version}`]]))
  for (const plugin of plugins)
    for (const operation of plugin.operations ?? []) parts.get(plugin.id)?.push(`op ${operation.id}@${operation.version ?? ''}:${operation.kind}`)
  for (const [operationId, items] of registered) for (const item of items) parts.get(item.pluginId)?.push(`${operationId}:${item.spec.phase}:${item.spec.name}`)
  return new Map([...parts].map(([pluginId, keys]) => [pluginId, identityOf(keys.sort())]))
}

const isInvariant = (items: ReadonlyArray<Registered>): boolean => items.every(item => item.spec.scope === undefined && item.spec.match === undefined)

const validate = (
  operations: ReadonlyMap<string, AnyOperation>,
  contributions: ReadonlyMap<string, ReadonlyArray<Registered>>,
  scopes: ScopeRanking,
): Array<ResolutionError> => {
  const errors: Array<ResolutionError> = []
  for (const [operationId, items] of contributions) {
    if (!operations.has(operationId)) {
      errors.push(
        resolutionError({
          operationId,
          kind: 'UnknownOperation',
          involved: items.map(item => item.id),
          // Named, so the plugin to fix is in the message: a plugin that removed an operation and kept a contribution to it.
          message: `contributions target unknown operation ${operationId}: ${items.map(item => item.id).join(', ')}`,
        }),
      )
      continue
    }
    const ids = new Set(items.map(item => item.id))
    for (const item of items) {
      const spec = item.spec
      const rank = scopes.rank(spec.scope?.level)
      if (rank < 0) {
        errors.push(
          resolutionError({
            operationId,
            kind: 'UnknownScope',
            involved: [item.id],
            message: `${item.id} is scoped to level ${spec.scope?.level}, which the scope model does not register (${scopes.levels.join(', ')})`,
          }),
        )
        continue
      }
      if (spec.phase === 'impl' && spec.strength === 'force' && rank > scopes.forceFloor) {
        errors.push(
          resolutionError({
            operationId,
            kind: 'ForceBelowFloor',
            involved: [item.id],
            message: `${item.id} uses strength force below ${scopes.levels[scopes.forceFloor] ?? scopes.root} scope`,
          }),
        )
      }
      if (spec.phase === 'prepare' || spec.phase === 'around' || spec.phase === 'finalize') {
        const dangling = [...(spec.before ?? []), ...(spec.after ?? [])].filter(target => !ids.has(target))
        if (dangling.length > 0) {
          errors.push(
            resolutionError({
              operationId,
              kind: 'DanglingConstraint',
              involved: [item.id, ...dangling],
              message: `${item.id} orders itself against unknown ${dangling.join(', ')}`,
            }),
          )
        }
      }
    }
    for (const phase of ['prepare', 'around', 'finalize'] as const) {
      const ordered = orderContributions(
        operationId,
        items.filter((item): item is Parameters<typeof orderContributions>[1][number] => item.spec.phase === phase),
        scopes,
      )
      if (ordered instanceof ResolutionError) errors.push(ordered)
    }
    const impls = items.filter(item => item.spec.phase === 'impl')
    for (const [index, left] of impls.entries()) {
      for (const right of impls.slice(index + 1)) {
        if (left.spec.phase !== 'impl' || right.spec.phase !== 'impl') continue
        const sameSlot =
          (left.spec.strength ?? 'normal') === (right.spec.strength ?? 'normal') &&
          left.spec.scope?.level === right.spec.scope?.level &&
          left.spec.scope?.id === right.spec.scope?.id &&
          JSON.stringify(left.spec.match) === JSON.stringify(right.spec.match)
        const ordered = left.spec.overrides?.includes(right.id) || right.spec.overrides?.includes(left.id)
        if (sameSlot && !ordered) {
          errors.push(
            resolutionError({
              operationId,
              kind: 'ImplConflict',
              involved: [left.id, right.id].sort(),
              message: `${left.id} and ${right.id} both replace ${operationId} at the same scope and strength; add \`overrides\` or change a scope`,
            }),
          )
        }
      }
    }
  }
  return errors
}

/** The generation whose plugin setups (and the fibers they fork) run with this context; undefined everywhere else. */
const SetupGeneration = Context.Reference<number | undefined>('notrecode/SetupGeneration', { defaultValue: () => undefined })

interface BuildSettings {
  // oxlint-disable-next-line typescript/no-explicit-any -- services captured at makeKernel; reload's plugins are checked against them at runtime
  readonly services: Context.Context<any>
  readonly planCache: PlanCacheFactory
  readonly scopes: ScopeRanking
  readonly approvals: { readonly issuer: ApprovalIssuerShape; readonly trusted: ReadonlySet<string> }
  readonly arrangers: ReadonlySet<string>
  readonly watch: KernelWatch | undefined
  readonly replaced: Deferred.Deferred<void>
}

const buildGeneration = Effect.fn('generation build')(function* (
  id: number,
  plugins: ReadonlyArray<Plugin<unknown>>,
  previous: GenerationInfo | undefined,
  settings: BuildSettings,
  opened: Array<Scope.Closeable>,
) {
  const diagnostics: Array<string> = []
  // The issuer goes only to the setups of plugins the composition root trusts; an id loaded twice gets it in neither,
  // so a plugin cannot obtain it by claiming a trusted id.
  const loadedIds = plugins.map(plugin => plugin.id)
  const claimed = new Set(loadedIds.filter((pluginId, index) => settings.approvals.trusted.has(pluginId) && loadedIds.indexOf(pluginId) !== index))
  for (const pluginId of claimed) diagnostics.push(`plugin id ${pluginId} is loaded more than once: no copy of it may issue permission grants`)
  const duplicateArrangers = new Set(loadedIds.filter((pluginId, index) => settings.arrangers.has(pluginId) && loadedIds.indexOf(pluginId) !== index))
  for (const pluginId of duplicateArrangers) diagnostics.push(`plugin id ${pluginId} is loaded more than once: no copy of it may rearrange contributions`)
  // One arrangement per arranger plugin, applied in plugin id order so load order never decides.
  const offered = new Map<string, ArrangementSpec>()
  const servicesFor = (plugin: Plugin<unknown>) =>
    settings.arrangers.has(plugin.id) && !duplicateArrangers.has(plugin.id)
      ? Context.add(settings.services, ArrangementSlotRef, {
          offer: spec => {
            offered.set(plugin.id, spec)
            return true
          },
        })
      : settings.services
  const runSetup = (plugin: Plugin<unknown>, scope: Scope.Closeable) => {
    // Set up for everyone: neither who caused this reload nor what was approved for them stays with the plugin. One that
    // keeps the context it was set up with would answer every later caller as that one.
    const setup = Effect.updateContext(
      Scope.provide(plugin.setup, scope),
      Context.omit(CurrentApproval, CurrentInvocation, CallerGrant, CallerOwner, CallerSession),
    )
    const services = servicesFor(plugin)
    if (!settings.approvals.trusted.has(plugin.id) || claimed.has(plugin.id)) return Effect.provideContext(setup, services)
    const issuance = makeIssuerClaim(settings.approvals.issuer)
    return Effect.provideContext(setup, Context.add(services, IssuerClaimRef, issuance.claim)).pipe(Effect.ensuring(issuance.close))
  }
  const scopes: Array<Scope.Closeable> = []
  const operations = new Map<string, AnyOperation>()
  const registered = new Map<string, Array<Registered>>()
  const errors: Array<ResolutionError> = []
  const loaded: Array<{ readonly id: string; readonly version: string }> = []
  const crossCutting: Array<{ readonly pluginId: string; readonly each: EachContribution }> = []
  const register = (pluginId: string, operationId: string, spec: Contribution['spec'], each: boolean) => {
    settings.watch?.contributed?.({ pluginId, operationId, name: spec.name, each })
    const list = registered.get(operationId) ?? []
    list.push({ id: `${pluginId}/${spec.name}`, pluginId, spec })
    registered.set(operationId, list)
  }
  // Forked unbounded the setups overlap on one thread, so each `plugin setup` row also measured every other setup's
  // synchronous CPU and its wait on the one SQLite connection. Under the trace they run one at a time (a row is its
  // own time, and the rows add up to the `plugin setups` row that wraps them); untraced boots stay concurrent.
  const setups = yield* BootTrace.phase(
    'plugin setups',
    Effect.forEach(
      plugins,
      plugin =>
        Effect.gen(function* () {
          const scope = yield* Scope.make()
          opened.push(scope)
          const exit = yield* BootTrace.phase('plugin setup', Effect.exit(runSetup(plugin, scope)), plugin.id)

          return { plugin, scope, exit }
        }),
      { concurrency: BootTrace.enabled() ? 1 : 'unbounded' },
    ),
  )
  for (const { plugin, scope, exit } of setups) {
    if (Exit.isFailure(exit)) {
      diagnostics.push(`plugin ${plugin.id} failed to set up and was excluded: ${setupFailureReason(exit.cause)}`)
      yield* Scope.close(scope, Exit.void)
      continue
    }
    scopes.push(scope)
    loaded.push({ id: plugin.id, version: plugin.version })
    for (const operation of plugin.operations ?? []) {
      const existing = operations.get(operation.id)
      if (existing && existing !== operation) {
        errors.push(
          resolutionError({
            operationId: operation.id,
            kind: 'DuplicateOperation',
            involved: [plugin.id],
            message: `${plugin.id} redefines ${operation.id}`,
          }),
        )
      }
      operations.set(operation.id, operation)
    }
    for (const contribution of exit.value) {
      if ('select' in contribution) {
        crossCutting.push({ pluginId: plugin.id, each: contribution })
        continue
      }
      register(plugin.id, contribution.operationId, contribution.spec, false)
    }
  }
  const registration = yield* BootTrace.phase(
    'registry build',
    Effect.sync(() => {
      // Before cross-cutting contributions: those depend on which other plugins loaded, not on this plugin.
      const hashes = pluginHashes(loaded, plugins, registered)
      for (const { pluginId, each } of crossCutting) {
        const target = each.only === undefined ? undefined : operations.get(each.only)
        const candidates = each.only === undefined ? operations.values() : target === undefined ? [] : [target]
        for (const operation of candidates) if (each.select(operation)) register(pluginId, operation.id, each.build(operation), true)
      }
      const arrangements = [...offered]
        .filter(([pluginId]) => loaded.some(plugin => plugin.id === pluginId))
        .sort(([left], [right]) => left.localeCompare(right))
      const { contributions, disabled } = applyArrangements(
        registered,
        arrangements.map(([, spec]) => spec),
      )
      errors.push(...validate(operations, contributions, settings.scopes))
      if (settings.watch?.absent !== undefined)
        for (const operationId of contributions.keys()) if (!operations.has(operationId)) settings.watch.absent(operationId)
      for (const operationId of operations.keys()) {
        if (!(contributions.get(operationId) ?? []).some(item => item.spec.phase === 'impl')) diagnostics.push(`operation ${operationId} has no implementation`)
      }
      // Guards and observers do not change what a pinned run does (guards always come from the current generation), so
      // only plugins that define operations or contribute behavior are part of the identity a durable run pins.
      const definers = new Set(plugins.filter(plugin => (plugin.operations ?? []).length > 0).map(plugin => plugin.id))
      const behavioral = new Set(
        [...contributions.values()]
          .flat()
          .filter(item => item.spec.phase !== 'admit' && item.spec.phase !== 'observe')
          .map(item => item.pluginId),
      )
      const pluginKeys = loaded
        .filter(plugin => definers.has(plugin.id) || behavioral.has(plugin.id))
        .map(plugin => `${plugin.id}@${plugin.version}`)
        .sort()
      const operationKeys = [...operations.values()].map(operation => `${operation.id}@${operation.version ?? ''}`).sort()
      const before = new Map((previous?.plugins ?? []).map(plugin => [plugin.id, plugin.version]))
      const after = new Map(loaded.map(plugin => [plugin.id, plugin.version]))
      const generation: Generation = {
        id,
        info: {
          id,
          // An arrangement changes what runs, so it is part of what a pin names; without one the identity is unchanged.
          identity: identityOf([
            ...pluginKeys,
            '|',
            ...operationKeys,
            ...(arrangements.length === 0 ? [] : ['|', ...arrangements.map(([pluginId, spec]) => `${pluginId}:${spec.identity}`)]),
          ]),
          plugins: loaded.map(plugin => ({ ...plugin, hash: hashes.get(plugin.id) ?? '' })),
          changes: {
            added: [...after.keys()].filter(key => !before.has(key)).sort(),
            removed: [...before.keys()].filter(key => !after.has(key)).sort(),
            changed: [...after]
              .filter(([key, version]) => before.has(key) && before.get(key) !== version)
              .map(([key]) => key)
              .sort(),
          },
          diagnostics,
        },
        plugins,
        pluginKeys,
        scopes,
        operations,
        contributions,
        raw: registered,
        disabled,
        invariant: new Map(),
        plans: settings.planCache(),
        inflight: 0,
        pins: 0,
        retired: false,
        replaced: settings.replaced,
      }
      return { generation, errors }
    }),
  )

  return registration
})

const defaultCloseTimeout = Duration.seconds(10)

/**
 * Closes each plugin scope of a generation in turn, waiting at most `timeout` for each. A finalizer that never finishes
 * would otherwise hold whoever closes the generation (a reload, under the reload lock) forever: past the bound its close
 * keeps running detached, a warning names the plugin, and the next scope closes.
 */
const closeGeneration = (generation: Generation, timeout: Duration.Duration) =>
  Effect.forEach(
    generation.scopes,
    (scope, index) =>
      Effect.flatMap(Effect.forkDetach(Scope.close(scope, Exit.void)), fiber =>
        Effect.flatMap(Effect.timeoutOption(Fiber.await(fiber), timeout), closed =>
          Option.isSome(closed)
            ? Effect.void
            : Effect.logWarning(
                `plugin ${generation.info.plugins[index]?.id ?? '(unknown)'} did not close its scope of generation ${generation.id} within ${Duration.format(timeout)}: a finalizer is slow or never finishes; its close keeps running in the background`,
              ),
        ),
      ),
    { discard: true },
  )

/** Only registered levels key a plan: a contribution can only be scoped to those, so other entries cannot change it. */
const invocationKey = (levels: ReadonlyArray<ScopeLevel>, invocation: Invocation, key: string | undefined): string => {
  let text = ''
  for (const level of levels) text += `${invocation.scope[level] ?? ''}|`
  return `${text}${invocation.participant.kind}:${invocation.participant.id}|${key ?? ''}`
}

/**
 * The scope an agent's repeat key belongs to, every level and in one order: one agent works in many threads at once, and
 * the same key in another is another intent. Its scope comes from the turn that makes the call, so a retry keeps it.
 */
const scopeKey = (scope: ScopeChain): string => JSON.stringify(Object.entries(scope).sort(([left], [right]) => (left < right ? -1 : 1)))

type PlanCacheFactory = () => PlanCache<CompiledPlan | ResolutionError>

/** The union of services a list of plugins needs, so plugins with different needs can be loaded together. */
// oxlint-disable-next-line typescript/no-explicit-any -- matches any plugin to read its requirement
type ServicesOf<P> = P extends Plugin<infer R> ? R : never

// oxlint-disable-next-line typescript/no-explicit-any -- accepts plugins with any requirements; ServicesOf collects them
export const makeKernel = Effect.fn('kernel make')(function* <const P extends ReadonlyArray<Plugin<any>>>(
  plugins: P,
  options?: KernelOptions,
): Effect.fn.Return<KernelShape, GenerationRejected, Scope.Scope | ServicesOf<P[number]>> {
  const planCacheCapacity = Math.max(1, Math.floor(options?.planCacheCapacity ?? defaultPlanCacheCapacity))
  const makeCache = options?.planCachePolicy ?? makePlanCache
  const scopes = scopeRanking(options?.scopes ?? coreScopeModel)
  const issuer = options?.approvalIssuer ?? makeApprovalIssuer()
  const observerStart = Option.getOrElse(yield* Effect.serviceOption(ObserverStart), () => startObserversAtOnce)
  const ready = yield* Deferred.make<KernelShape>()
  let live: KernelShape | undefined
  // Setups capture the handle for fibers they fork; the kernel itself does not exist while generation 1 builds.
  const handle = {
    current: Effect.suspend(() =>
      live === undefined
        ? Effect.fail(
            new KernelNotReady({
              message:
                'the kernel is still building its first generation: fork a fiber that waits on KernelHandle.ready instead of calling the kernel during setup',
              hint: 'Fork a fiber that waits on KernelHandle.ready instead of calling the kernel during setup.',
            }),
          )
        : Effect.succeed(live),
    ),
  }
  const settings: Omit<BuildSettings, 'replaced'> = {
    services: yield* Effect.context<ServicesOf<P[number]>>(),
    planCache: () => makeCache(planCacheCapacity),
    scopes,
    approvals: { issuer, trusted: new Set(options?.approvalIssuers ?? []) },
    arrangers: new Set(options?.arrangers ?? []),
    watch: options?.watch,
  }
  // Reloads build one at a time, so `refresh` never swaps in a set that misses a concurrent reload's plugins.
  const reloadLock = yield* Semaphore.make(1)
  let nextId = 1
  /**
   * A build that does not finish (interrupted by a closing scope, or a defect) closes every setup scope it opened: a
   * setup's forked fibers and timers would otherwise outlive it and keep the process alive. A caller that masks interruption
   * passes its `restore`: only the setups can then be interrupted, never the step that hands the generation over.
   */
  const build = (
    next: ReadonlyArray<Plugin<unknown>>,
    previous: GenerationInfo | undefined,
    activated: Deferred.Deferred<KernelShape>,
    restore: <A, E, R>(effect: Effect.Effect<A, E, R>) => Effect.Effect<A, E, R> = identity,
  ) => {
    const id = nextId++
    const opened: Array<Scope.Closeable> = []
    const replaced = Deferred.makeUnsafe<void>()
    const named = Deferred.makeUnsafe<PinRef>()
    return restore(
      buildGeneration(
        id,
        next,
        previous,
        {
          ...settings,
          replaced,
          services: Context.add(
            Context.add(settings.services, KernelHandle, {
              ...handle,
              ready: Deferred.await(activated),
              own: Effect.andThen(Deferred.await(activated), Deferred.await(named)),
              retired: Deferred.await(replaced),
            }),
            SetupGeneration,
            id,
          ),
        },
        opened,
      ),
    ).pipe(
      Effect.tap(({ generation }) => Deferred.succeed(named, { identity: generation.info.identity, plugins: generation.pluginKeys })),
      Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : Effect.forEach(opened, scope => Scope.close(scope, Exit.void), { discard: true }))),
    )
  }
  const closeTimeout = Duration.fromInputUnsafe(options?.generationCloseTimeout ?? defaultCloseTimeout)
  const first = yield* build(plugins, undefined, ready)
  if (first.errors.length > 0) {
    yield* closeGeneration(first.generation, closeTimeout)
    return yield* new GenerationRejected({
      message: generationRejectedMessage(first.errors),
      errors: first.errors,
      hint: errorHints.rejected,
    })
  }
  let current = first.generation
  const retained = new Map<number, Generation>([[current.id, current]])
  const infoRef = yield* SubscriptionRef.make(current.info)

  /** Closes of retired generations still running; each settles within the close bound. */
  const closing = new Set<Deferred.Deferred<void>>()
  const awaitClosing = Effect.suspend(() => Effect.forEach([...closing], Deferred.await, { discard: true }))

  /**
   * A drained retired generation closes on a fiber of its own, not on the fiber that drained it (the reload that
   * retired it, the last in-flight call, a pin's release): that call answers, and releases the reload lock, whatever
   * the plugins' finalizers do.
   */
  const maybeClose = (generation: Generation) =>
    generation.retired && generation.inflight === 0 && generation.pins === 0
      ? Effect.suspend(() => {
          retained.delete(generation.id)
          const settled = Deferred.makeUnsafe<void>()
          closing.add(settled)
          return Effect.asVoid(
            Effect.forkDetach(
              closeGeneration(generation, closeTimeout).pipe(
                Effect.ensuring(
                  Effect.suspend(() => {
                    closing.delete(settled)
                    return Deferred.succeed(settled, undefined)
                  }),
                ),
              ),
              { uninterruptible: true },
            ),
          )
        })
      : Effect.void

  /** Set once the kernel's scope closes: a generation built meanwhile is closed instead of going live, as nothing would close it later. */
  let closed = false
  yield* Effect.addFinalizer(() => {
    closed = true
    return Effect.andThen(
      Effect.forEach([...retained.values()], generation => closeGeneration(generation, closeTimeout), { discard: true }),
      awaitClosing,
    )
  })

  const resolve = (generation: Generation, operation: AnyOperation, invocation: Invocation, input: unknown): CompiledPlan | ResolutionError => {
    const contributions = generation.contributions.get(operation.id) ?? emptyList
    const pinned = generation !== current
    const guards = pinned ? (current.contributions.get(operation.id) ?? emptyList).filter(item => item.spec.phase === 'admit') : undefined
    // `explain` without an input has nothing to key on: it explains the plan unkeyed contributions give.
    const key = operation.matchKey === undefined || input === undefined ? undefined : operation.matchKey(input)
    const invariant = isInvariant(contributions) && (guards === undefined || isInvariant(guards))
    const cache = invariant ? generation.invariant : generation.plans
    const cacheKey = `${operation.id}#${pinned ? current.id : ''}#${invariant ? '' : invocationKey(scopes.levels, invocation, key)}`
    const cached = cache.get(cacheKey)
    if (cached) return cached
    const compiled = compilePlan({
      operation,
      generation: generation.id,
      contributions,
      invocation,
      key,
      scopes,
      approverOf: issuer.approverOf,
      observerStart,
      ...(options?.onObserverFailure ? { onObserverFailure: options.onObserverFailure } : {}),
      ...(guards ? { guards } : {}),
    })
    cache.set(cacheKey, compiled)
    return compiled
  }

  const unknownOperation = (operation: AnyOperation) =>
    resolutionError({
      operationId: operation.id,
      kind: 'UnknownOperation',
      involved: [],
      message: `${operation.id} is not registered in this generation`,
    })

  /** Fails with `error`, after telling the caller that watches for it (`AbsentOperation`) which operation is not here. */
  const absent = (error: ResolutionError): Effect.Effect<never, ResolutionError> =>
    Effect.flatMap(Effect.service(AbsentOperation), report => {
      settings.watch?.absent?.(error.operationId)

      return report === undefined ? Effect.fail(error) : Effect.andThen(report(error.operationId), Effect.fail(error))
    })

  /** The generation serving a pin: the current one if its identity matches, else the newest retained one that does. */
  const generationFor = (pin: PinRef | undefined): Generation | PlanDrift => {
    if (pin === undefined || current.info.identity === pin.identity) return current
    const match = [...retained.values()].findLast(generation => generation.info.identity === pin.identity)
    if (match) return match
    const now = new Set(current.pluginKeys)
    const then = new Set(pin.plugins)
    const removed = pin.plugins.filter(key => !now.has(key))
    return new PlanDrift({
      expected: pin.identity,
      actual: current.info.identity,
      added: current.pluginKeys.filter(key => !then.has(key)),
      removed,
      hint: errorHints.drift(removed),
    })
  }

  const track = (generation: Generation) =>
    Effect.sync(() => {
      generation.inflight++
    })
  const untrack = (generation: Generation) =>
    Effect.suspend(() => {
      generation.inflight--
      return maybeClose(generation)
    })

  // Guard decisions go to the log the kernel was built with when the caller did not set one of its own, so calls
  // made outside the runtime's fiber (tests, transports, background fibers) still record them.
  const builtLog = Context.get(settings.services, DecisionLog)
  const defaultLog = Context.get(Context.empty(), DecisionLog)
  const withDecisionLog = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    builtLog === defaultLog
      ? effect
      : Effect.flatMap(Effect.service(DecisionLog), log => (log === defaultLog ? Effect.provideService(effect, DecisionLog, builtLog) : effect))

  const lookupIn = (generation: Generation, operationId: string): Effect.Effect<AnyOperation, ResolutionError> => {
    const operation = generation.operations.get(operationId)
    return operation
      ? Effect.succeed(operation)
      : absent(resolutionError({ operationId, kind: 'UnknownOperation', involved: [], message: `${operationId} is not registered in this generation` }))
  }
  const lookup = (operationId: string) => Effect.suspend(() => lookupIn(current, operationId))

  /**
   * The operation an encoded call decodes with: a pinned call (explicit or ambient) uses the contract of the generation
   * that serves its pin, so a stored input still decodes after a reload changed the operation's Schema.
   */
  const encodedOperation = (operationId: string, options: InvokeOptions | undefined) =>
    Effect.flatMap(Effect.service(CurrentPin), (ambient): Effect.Effect<AnyOperation, ResolutionError | PlanDrift> => {
      const pin = options?.pin ?? ambient
      if (pin === undefined) return lookupIn(current, operationId)
      const generation = generationFor(pin)
      return generation instanceof PlanDrift ? Effect.fail(generation) : lookupIn(generation, operationId)
    })

  /**
   * Make-before-break: builds and validates the next generation, then swaps; the old one closes once drained. Only the
   * waits and the setups can be interrupted: a built generation goes live or closes whole, else its loops run on unowned.
   */
  const swap = (nextPlugins: ReadonlyArray<Plugin<unknown>>, options: ReloadOptions | undefined) =>
    Effect.uninterruptibleMask(restore =>
      Effect.gen(function* () {
        // A plugin that leaves and comes back re-acquires what it held (a port, a file lock): the generation it left
        // finishes closing first, within the close bound.
        yield* restore(awaitClosing)
        if (closed) return yield* Effect.interrupt
        const activated = yield* Deferred.make<KernelShape>()
        const built = yield* build(nextPlugins, current.info, activated, restore)
        const missingFrom = (generation: Generation) => {
          const served = new Set(generation.info.plugins.map(plugin => plugin.id))
          return generation.plugins.filter(plugin => !served.has(plugin.id))
        }
        const failingBefore = new Set(missingFrom(current).map(plugin => plugin.id))
        const failedSetups = options?.strict ? missingFrom(built.generation).filter(plugin => !failingBefore.has(plugin.id)) : []
        for (const plugin of failedSetups) {
          built.errors.push(
            resolutionError({
              operationId: '*',
              kind: 'SetupFailed',
              involved: [plugin.id],
              message: built.generation.info.diagnostics.find(line => line.includes(plugin.id)) ?? `${plugin.id} failed to set up`,
            }),
          )
        }
        if (built.errors.length > 0) {
          yield* closeGeneration(built.generation, closeTimeout)
          return yield* new GenerationRejected({
            message: generationRejectedMessage(built.errors),
            errors: built.errors,
            hint: errorHints.rejected,
          })
        }
        if (closed) {
          yield* closeGeneration(built.generation, closeTimeout)
          return yield* Effect.interrupt
        }
        // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: `current` is reassigned below
        const previous = current
        current = built.generation
        retained.set(current.id, current)
        previous.retired = true
        yield* Deferred.succeed(previous.replaced, undefined)
        yield* SubscriptionRef.set(infoRef, current.info)
        yield* Deferred.succeed(activated, kernel)
        yield* maybeClose(previous)
        if (options?.awaitRetired) yield* restore(awaitClosing)

        return current.info
      }),
    )

  /**
   * The plan `operation` would get if `arrangement` replaced every arrangement of the current generation, compiled from
   * what the plugins registered and validated like a generation build, without swapping or caching anything.
   */
  const previewArranged = (operation: AnyOperation, invocation: Invocation, input: ErasedValue, arrangement: ArrangementSpec) => {
    const raw = new Map([[operation.id, current.raw.get(operation.id) ?? emptyList]])
    const arranged = applyArrangements(raw, [arrangement])
    const errors = validate(current.operations, arranged.contributions, scopes)
    const first = errors[0]
    if (first !== undefined) return Effect.fail(first)
    const key = operation.matchKey === undefined || input === undefined ? undefined : operation.matchKey(input)
    const plan = compilePlan({
      operation,
      generation: current.id,
      contributions: arranged.contributions.get(operation.id) ?? emptyList,
      invocation,
      key,
      scopes,
      approverOf: issuer.approverOf,
      observerStart,
    })
    if (plan instanceof ResolutionError) return Effect.fail(plan)
    return Effect.succeed({ ...plan.explanation, skipped: [...plan.explanation.skipped, ...(arranged.disabled.get(operation.id) ?? [])] })
  }

  /**
   * A streamed element as a transport sends it: the encoded output and its resume cursor. The cursor comes from the
   * typed value before encoding, so a transport never decodes an element it just encoded to find it.
   */
  const streamEncodedElements: EncodedStream = (operationId, input, options) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const operation = yield* encodedOperation(operationId, options)
        if (!isStreamingOperation(operation)) {
          return yield* resolutionError({
            operationId,
            kind: 'UnknownOperation',
            involved: [],
            message: `${operationId} is a ${operation.kind}; use invokeEncoded`,
          })
        }
        const decoded = yield* EncodedBoundary.decodeInput(operation, input)

        const resume = operation.resume
        return kernel.stream(operation, decoded, options).pipe(
          Stream.catch(error => Stream.fromEffect(Effect.flatMap(EncodedBoundary.toWire(operation, error), Effect.fail))),
          Stream.mapEffect(output =>
            Effect.map(EncodedBoundary.encodeOutput(operation, output), encoded => ({
              output: encoded,
              cursor: resume === undefined ? undefined : resume.cursor(output),
            })),
          ),
        )
      }),
    )

  // A provided store (`@notrecode/storage/idempotency-store`) keeps answers across a restart; without one the kernel keeps them in memory.
  const idempotency = makeIdempotency(Option.getOrElse(yield* Effect.serviceOption(IdempotencyStore), makeMemoryIdempotencyStore))
  const kernel: KernelShape = {
    invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: I, options?: InvokeOptions): Effect.Effect<O, E | InvokeError> => {
      const execute = (
        generation: Generation,
        plan: CompiledPlan | ResolutionError,
        pin: PinRef | undefined,
        context: Context.Context<never>,
      ): Effect.Effect<O, E | InvokeError> => {
        if (plan instanceof ResolutionError) return Effect.fail(plan)
        settings.watch?.reached?.(plan.explanation.operationId)
        Context.get(context, PlanObserver)?.(plan.explanation)
        const run: Effect.Effect<O, E | InvokeError, Kernel> = erase(plan.run(input))
        const provided = run.pipe(Effect.provideService(Kernel, kernel))
        return Effect.suspend(() => {
          if (options?.currentGeneration !== undefined && (pin !== undefined || current.id !== options.currentGeneration))
            return Effect.fail(
              new PlanDrift({
                expected: String(options.currentGeneration),
                actual: String(current.id),
                added: [],
                removed: [],
                hint: 'Refresh and retry against the current operation generation without a pin.',
              }),
            )
          generation.inflight++
          // A pinned run's nested calls inherit the pin, so a whole durable step stays on one behavior.
          return (pin === undefined ? provided : Effect.provideService(provided, CurrentPin, pin)).pipe(withDecisionLog, Effect.ensuring(untrack(generation)))
        })
      }
      // One context read gives both the ambient pin and the caller; this is the per-call cost of the kernel.
      const dispatched = Effect.flatMap(Effect.context<never>(), context => {
        const pin = options?.pin ?? Context.get(context, CurrentPin)
        if (pin === undefined) {
          const plan = current.invariant.get(`${operation.id}##`)
          if (plan) return execute(current, plan, undefined, context)
        }
        const generation = generationFor(pin)
        if (generation instanceof PlanDrift) return Effect.fail(generation)
        if (!generation.operations.has(operation.id)) return absent(unknownOperation(operation))
        return execute(generation, resolve(generation, operation, Context.get(context, CurrentInvocation), input), pin, context)
      })
      const keyOf = operation.idempotencyKey
      if (keyOf === undefined) return dispatched
      return Effect.flatMap(Effect.zip(Effect.service(CurrentInvocation), callerIsPerson), ([invocation, person]) => {
        const key = keyOf(input, invocation.scope)
        if (key === undefined) return dispatched
        const caller = invocation.participant
        // A person's tabs, reloads and devices come with different scopes and are one intent; an agent is one id at work in many threads.
        const callerKey = [caller.installation ?? '', caller.id, ...(person ? [] : [scopeKey(invocation.scope)])]
        return idempotency.once({
          key: JSON.stringify([...callerKey, operation.id, key]),
          run: dispatched,
          output: operation.output,
        })
      })
    },

    stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: I, options?: { readonly pin?: PinRef }) => {
      const once = (pin: PinRef | undefined, input: I): Stream.Stream<O, E | InvokeError> =>
        Stream.unwrap(
          Effect.flatMap(Effect.context<never>(), (context): Effect.Effect<Stream.Stream<O, E | InvokeError>, PlanDrift | ResolutionError> => {
            const generation = generationFor(pin)
            if (generation instanceof PlanDrift) return Effect.fail(generation)
            if (!generation.operations.has(operation.id)) return absent(unknownOperation(operation))
            const plan = resolve(generation, operation, Context.get(context, CurrentInvocation), input)
            if (plan instanceof ResolutionError) return Effect.fail(plan)
            settings.watch?.reached?.(operation.id)
            Context.get(context, PlanObserver)?.(plan.explanation)
            const stream: Stream.Stream<O, E | InvokeError, Kernel> = erase(plan.run(input))
            const provided = stream.pipe(Stream.provideService(Kernel, kernel))
            const pinned = pin === undefined ? provided : Stream.provideService(provided, CurrentPin, pin)
            // A generation's own background fibers (forked by its setups) end when it closes: their streams must not hold
            // it open, or a follower started in every setup keeps every retired generation alive.
            if (Context.get(context, SetupGeneration) === generation.id) return Effect.succeed(pinned)
            return Effect.as(track(generation), pinned.pipe(Stream.ensuring(untrack(generation))))
          }),
        )
      return Stream.unwrap(
        Effect.map(Effect.service(CurrentPin), ambient => {
          const pin = options?.pin ?? ambient
          if (pin !== undefined || operation.onGenerationChange !== 'restart') return once(pin, input)
          const resume = operation.resume
          let last: string | undefined
          // A generation change interrupts the inner stream; an inner stream that ends on its own ends the whole
          // subscription, so finite subscriptions (log follows) still complete.
          const ended = Symbol('ended')
          return SubscriptionRef.changes(infoRef).pipe(
            Stream.switchMap(() =>
              Stream.concat(
                once(undefined, resume === undefined || last === undefined ? input : resume.from(input, last)),
                Stream.succeed<typeof ended>(ended),
              ),
            ),
            Stream.takeWhile((item): item is O => item !== ended),
            Stream.tap(output =>
              Effect.sync(() => {
                if (resume) last = resume.cursor(output) ?? last
              }),
            ),
          )
        }),
      )
    },

    invokeEncoded: (operationId, input, options) =>
      Effect.gen(function* () {
        const operation = yield* encodedOperation(operationId, options)
        if (!isUnaryOperation(operation)) {
          return yield* resolutionError({
            operationId,
            kind: 'UnknownOperation',
            involved: [],
            message: `${operationId} is a ${operation.kind}; use streamEncoded`,
          })
        }
        const decoded = yield* EncodedBoundary.decodeInput(operation, input)
        const output = yield* kernel
          .invoke(operation, decoded, options)
          .pipe(Effect.catch(error => Effect.flatMap(EncodedBoundary.toWire(operation, error), Effect.fail)))
        return yield* EncodedBoundary.encodeOutput(operation, output)
      }),

    streamEncodedElements,
    streamEncoded: (operationId, input, options) => streamEncodedElements(operationId, input, options).pipe(Stream.map(element => element.output)),

    explain: (operation, invocation, input, options) =>
      Effect.flatMap(Effect.service(CurrentInvocation), ambient => {
        const caller = invocation ?? ambient
        if (options?.arrangement !== undefined) return previewArranged(operation, caller, input, options.arrangement)
        const plan = resolve(current, operation, caller, input)
        if (plan instanceof ResolutionError) return Effect.fail(plan)
        const off = current.disabled.get(operation.id)
        return Effect.succeed(off === undefined ? plan.explanation : { ...plan.explanation, skipped: [...plan.explanation.skipped, ...off] })
      }),

    judge: (operationId, input) =>
      Effect.gen(function* () {
        const operation = yield* encodedOperation(operationId, undefined)
        const decoded = yield* EncodedBoundary.decodeInput(operation, input)
        const generation = generationFor(yield* CurrentPin)
        if (generation instanceof PlanDrift) return yield* generation
        const plan = resolve(generation, operation, yield* CurrentInvocation, decoded)
        if (plan instanceof ResolutionError) return yield* plan
        settings.watch?.reached?.(operationId)
        yield* track(generation)

        return yield* plan
          .judge(decoded)
          .pipe(Effect.provideService(Kernel, kernel), Effect.provideService(OnlyJudged, true), Effect.ensuring(untrack(generation)))
      }),

    operations: Effect.sync(() => [...current.operations.values()]),
    operation: operationId => lookup(operationId),
    generation: Effect.sync(() => current.info),
    planCache: Effect.sync(() => current.plans.stats()),
    generations: SubscriptionRef.changes(infoRef),

    reload: (nextPlugins, options) => reloadLock.withPermit(swap(nextPlugins, options)),

    refresh: options => reloadLock.withPermit(Effect.suspend(() => swap(current.plugins, options))),

    pin: Effect.sync(() => {
      // oxlint-disable-next-line antislop/no-passthrough-variable -- snapshot: release must target this generation even after a reload
      const generation = current
      generation.pins++
      return {
        generation: generation.id,
        identity: generation.info.identity,
        plugins: generation.pluginKeys,
        release: Effect.suspend(() => {
          generation.pins--
          return maybeClose(generation)
        }),
      }
    }),
  }
  live = kernel
  yield* Deferred.succeed(ready, kernel)

  return kernel
})

// oxlint-disable-next-line typescript/no-explicit-any -- see makeKernel
export const layer = <const P extends ReadonlyArray<Plugin<any>>>(
  plugins: P,
  options?: KernelOptions,
): Layer.Layer<Kernel, GenerationRejected, ServicesOf<P[number]>> => Layer.effect(Kernel, makeKernel(plugins, options))
