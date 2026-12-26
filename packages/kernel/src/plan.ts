import { Cause, Context, Effect, Exit, Option, Schema, Stream } from 'effect'
import { erase, type ErasedValue } from './erase.ts'
import { type Band, bands, type ContributionSpec, type ObserveEvent, strengths, Verdict } from './contribution.ts'
import { ApprovalRequired, InvalidInput, OperationDenied, ResolutionError, resolutionError } from './errors.ts'
import { type ApprovalIssuerShape, CurrentApproval } from './approval.ts'
import { errorHints } from './hints.ts'
import { DecisionLog, type PlanExplanation, type PlanStep } from './explain.ts'
import { ContentHash } from './hash.ts'
import { CurrentInvocation, type Invocation, type ScopeRanking } from './invocation.ts'
import type { Kernel } from './kernel-service.ts'
import type { AnyOperation, Kind } from './operation.ts'
import { isStreamingOperation } from './operation-kind.ts'

// oxlint-disable-next-line typescript/no-explicit-any -- the registry stores contributions of every operation type
type AnySpec = ContributionSpec<any, any, any, Kind>
type SpecOf<P extends AnySpec['phase']> = Extract<AnySpec, { readonly phase: P }>

export interface Registered<S extends AnySpec = AnySpec> {
  readonly id: string
  readonly pluginId: string
  readonly spec: S
  /** Who rearranged it (a composition), shown first in `placedBy`. */
  readonly arrangedBy?: string
}

/** A compiled pipeline's result: an Effect for a unary operation, a Stream for a streaming one, both type-erased. */
type PlanOutput = Effect.Effect<unknown, unknown, Kernel> | Stream.Stream<unknown, unknown, Kernel>

/** One compiled pipeline. `run` returns an Effect for unary operations and a Stream for streaming ones. */
export interface CompiledPlan {
  readonly run: (input: ErasedValue) => PlanOutput
  readonly explanation: PlanExplanation
}

const scopeLabel = (spec: AnySpec, scopes: ScopeRanking): string => (spec.scope ? `${spec.scope.level}:${spec.scope.id}` : scopes.root)
const levelOf = (spec: AnySpec, scopes: ScopeRanking) => spec.scope?.level ?? scopes.root

/** Why a contribution does not apply to this invocation, or undefined when it applies. */
const skipReason = (spec: AnySpec, invocation: Invocation, key: string | undefined): string | undefined => {
  if (spec.scope && invocation.scope[spec.scope.level] !== spec.scope.id) return `scope ${spec.scope.level}:${spec.scope.id} not in chain`
  const match = spec.match
  if (!match) return undefined
  if (match.keys && (key === undefined || !match.keys.includes(key))) return `match key ${key ?? '(none)'} not in [${match.keys.join(', ')}]`
  const participant = match.participant
  if (participant === undefined) return undefined
  if (typeof participant === 'string') return invocation.participant.kind === participant ? undefined : `participant kind ${invocation.participant.kind}`
  return invocation.participant.id === participant.id ? undefined : `participant ${invocation.participant.id}`
}

type Ordered = Registered<SpecOf<'prepare'> | SpecOf<'around'> | SpecOf<'finalize'>>

const bandIndex = (spec: Ordered['spec']): number => bands.indexOf(spec.band ?? 'default')

const compareTie =
  (scopes: ScopeRanking) =>
  (left: Ordered, right: Ordered): number =>
    bandIndex(left.spec) - bandIndex(right.spec) ||
    scopes.rank(left.spec.scope?.level) - scopes.rank(right.spec.scope?.level) ||
    left.id.localeCompare(right.id)

/**
 * Deterministic order: bands first, then before/after constraints (Kahn), then authority and id as tie-breaks.
 * Load order never matters. Constraints naming contributions outside this plan are ignored here; `validate`
 * reports ids unknown to the whole generation.
 */
export const orderContributions = (
  operationId: string,
  items: ReadonlyArray<Ordered>,
  scopes: ScopeRanking,
): { readonly ordered: ReadonlyArray<Ordered>; readonly placedBy: Map<string, Array<string>> } | ResolutionError => {
  const byId = new Map(items.map(item => [item.id, item]))
  const successors = new Map<string, Set<string>>(items.map(item => [item.id, new Set()]))
  const indegree = new Map<string, number>(items.map(item => [item.id, 0]))
  const placedBy = new Map<string, Array<string>>(items.map(item => [item.id, [`band:${item.spec.band ?? 'default'}`]]))
  const addEdge = (from: string, to: string, label: { readonly on: string; readonly text: string }): ResolutionError | undefined => {
    const source = byId.get(from)
    const target = byId.get(to)
    if (!source || !target) return undefined
    if (bandIndex(source.spec) > bandIndex(target.spec)) {
      return resolutionError({
        operationId,
        kind: 'Cycle',
        involved: [from, to],
        message: `${from} must run before ${to}, but its band is inside ${to}'s band`,
      })
    }
    placedBy.get(label.on)?.push(label.text)
    const next = successors.get(from)
    if (next && !next.has(to)) {
      next.add(to)
      indegree.set(to, (indegree.get(to) ?? 0) + 1)
    }
    return undefined
  }
  for (const item of items) {
    for (const target of item.spec.before ?? []) {
      const error = addEdge(item.id, target, { on: item.id, text: `before:${target}` })
      if (error) return error
    }
    for (const target of item.spec.after ?? []) {
      const error = addEdge(target, item.id, { on: item.id, text: `after:${target}` })
      if (error) return error
    }
  }
  const ready = items.filter(item => indegree.get(item.id) === 0)
  const ordered: Array<Ordered> = []
  const tie = compareTie(scopes)
  while (ready.length > 0) {
    ready.sort(tie)
    const head = ready.shift()
    if (!head) break
    ordered.push(head)
    for (const next of successors.get(head.id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1
      indegree.set(next, remaining)
      const nextItem = byId.get(next)
      if (remaining === 0 && nextItem) ready.push(nextItem)
    }
  }
  if (ordered.length < items.length) {
    const stuck = items.filter(item => !ordered.includes(item)).map(item => item.id)
    return resolutionError({ operationId, kind: 'Cycle', involved: stuck, message: `ordering constraints form a cycle among ${stuck.join(', ')}` })
  }
  for (const item of ordered) placedBy.get(item.id)?.push('tie:authority,id')
  return { ordered, placedBy }
}

type Impl = Registered<SpecOf<'impl'>>

const strengthRank = (impl: Impl): number => strengths.indexOf(impl.spec.strength ?? 'normal')

interface ImplSelection {
  readonly winner: Impl
  readonly previous: Option.Option<ImplSelection>
  readonly shadowed: ReadonlyArray<{ readonly contribution: string; readonly lostBecause: string }>
}

/** Strength, then specificity, then explicit `overrides` edges. A remaining tie is an error, never last-wins. */
const selectImpl = (operationId: string, candidates: ReadonlyArray<Impl>, scopes: ScopeRanking): ImplSelection | ResolutionError => {
  const specificityRank = (impl: Impl): number => scopes.rank(impl.spec.scope?.level)
  if (candidates.length === 0)
    return resolutionError({ operationId, kind: 'MissingImpl', involved: [], message: `no implementation of ${operationId} applies` })
  const overridden = new Set(candidates.flatMap(candidate => candidate.spec.overrides ?? []))
  const live = candidates.filter(candidate => !overridden.has(candidate.id))
  const pool = live.length > 0 ? live : candidates
  const bestStrength = Math.max(...pool.map(strengthRank))
  const strongest = pool.filter(candidate => strengthRank(candidate) === bestStrength)
  const bestSpecificity = Math.max(...strongest.map(specificityRank))
  const top = strongest.filter(candidate => specificityRank(candidate) === bestSpecificity)
  if (top.length > 1) {
    const involved = top.map(candidate => candidate.id).sort()
    return resolutionError({
      operationId,
      kind: 'ImplConflict',
      involved,
      message: `${involved.join(' and ')} both replace ${operationId} with strength ${strengths[bestStrength]} at the same scope; add \`overrides\` or change a scope`,
    })
  }
  const [winner] = top
  if (!winner) return resolutionError({ operationId, kind: 'MissingImpl', involved: [], message: `no implementation of ${operationId} applies` })
  const rest = candidates.filter(candidate => candidate !== winner)
  const previous = rest.length > 0 ? selectImpl(operationId, rest, scopes) : undefined
  const lostBecause = (candidate: Impl): string => {
    if (overridden.has(candidate.id) && winner.spec.overrides?.includes(candidate.id)) return `overridden by ${winner.id}`
    if (strengthRank(candidate) < bestStrength) return `strength ${strengths[strengthRank(candidate)]} < ${strengths[bestStrength]}`
    if (specificityRank(candidate) < bestSpecificity) return `scope ${levelOf(candidate.spec, scopes)} less specific than ${levelOf(winner.spec, scopes)}`
    return `overridden by ${candidates.find(other => other.spec.overrides?.includes(candidate.id))?.id ?? winner.id}`
  }
  return {
    winner,
    previous: previous === undefined || previous instanceof ResolutionError ? Option.none() : Option.some(previous),
    shadowed: rest.map(candidate => ({ contribution: candidate.id, lostBecause: lostBecause(candidate) })),
  }
}

const verdictRank = { Allow: 0, Defer: 1, Ask: 2, Deny: 3 } satisfies Record<Verdict['_tag'], number>

const changeOf = (verdict: Verdict) => (verdict._tag === 'Ask' ? verdict.change : undefined)

/** The stricter verdict decides; among asks the one that describes its change does, so a person never says yes to a change they were not shown. */
const isWorse = (next: Verdict, current: Verdict) =>
  verdictRank[next._tag] > verdictRank[current._tag] ||
  (verdictRank[next._tag] === verdictRank[current._tag] && changeOf(next) !== undefined && changeOf(current) === undefined)

// oxlint-disable-next-line typescript/no-explicit-any -- plans are type-erased; see erase.ts
type Run = (input: any) => PlanOutput

const implRun = (selection: ImplSelection): Run => {
  const previous = Option.map(selection.previous, implRun)
  return input => selection.winner.spec.run(input, previous)
}

/** A detached `observe` contribution that failed or died: it never reaches the caller, so the kernel reports it here. */
export interface ObserverFailure {
  readonly operationId: string
  /** `pluginId/name`. */
  readonly contribution: string
  readonly pluginId: string
  readonly cause: Cause.Cause<unknown>
}

export type ObserverFailureHandler = (failure: ObserverFailure) => Effect.Effect<void, never, Kernel>

/** Without a handler a failed observer is logged, as an unhandled detached fiber would be. */
const logObserverFailure: ObserverFailureHandler = failure =>
  Effect.logWarning(`observer ${failure.contribution} on ${failure.operationId} failed; the call it watched was not affected`, failure.cause)

/**
 * Starts the observers of one event, detached from the call. A storage plugin provides it, because it knows whether the
 * call runs inside its caller's transaction: what a call wrote there is not true before the commit, and the transaction is
 * gone by the time a detached observer uses it.
 */
export interface ObserverStartShape {
  readonly start: (event: ObserveEvent<unknown, unknown, unknown>['_tag'], observers: Effect.Effect<void, never, Kernel>) => Effect.Effect<void, never, Kernel>
}

/** How the kernel starts observers; at once when no plugin provides it. */
export class ObserverStart extends Context.Service<ObserverStart, ObserverStartShape>()('notrecode/ObserverStart') {}

export const startObserversAtOnce: ObserverStartShape = { start: (_event, observers) => Effect.asVoid(Effect.forkDetach(observers)) }

export interface PlanInput {
  readonly operation: AnyOperation
  readonly generation: number
  readonly contributions: ReadonlyArray<Registered>
  /** Guards come from here when set (durable runs pin behavior but re-check guards against the current generation). */
  readonly guards?: ReadonlyArray<Registered>
  readonly invocation: Invocation
  readonly key: string | undefined
  readonly scopes: ScopeRanking
  /** Recognizes the grants the kernel's issuer minted; anything else in `CurrentApproval` is ignored. */
  readonly approverOf: ApprovalIssuerShape['approverOf']
  /** Called for each observer that fails, off the result path; a failing handler is ignored. */
  readonly onObserverFailure?: ObserverFailureHandler
  readonly observerStart: ObserverStartShape
}

export const compilePlan = (plan: PlanInput): CompiledPlan | ResolutionError => {
  const { operation, invocation, key, scopes } = plan
  const skipped: Array<{ readonly contribution: string; readonly why: string }> = []
  const applicable = (items: ReadonlyArray<Registered>) =>
    items.filter(item => {
      const why = skipReason(item.spec, invocation, key)
      if (why) skipped.push({ contribution: item.id, why })
      return why === undefined
    })
  const pick = <P extends AnySpec['phase']>(items: ReadonlyArray<Registered>, phase: P): Array<Registered<SpecOf<P>>> =>
    items.filter((item): item is Registered<SpecOf<P>> => item.spec.phase === phase)

  const behavior = applicable(plan.contributions.filter(item => plan.guards === undefined || item.spec.phase !== 'admit'))
  const admits = plan.guards ? pick(applicable(plan.guards), 'admit') : pick(behavior, 'admit')
  const selection = selectImpl(operation.id, pick(behavior, 'impl'), scopes)
  if (selection instanceof ResolutionError) return selection
  const prepares = orderContributions(operation.id, pick(behavior, 'prepare'), scopes)
  if (prepares instanceof ResolutionError) return prepares
  const arounds = orderContributions(operation.id, pick(behavior, 'around'), scopes)
  if (arounds instanceof ResolutionError) return arounds
  const finalizes = orderContributions(operation.id, pick(behavior, 'finalize'), scopes)
  if (finalizes instanceof ResolutionError) return finalizes
  const observers = pick(behavior, 'observe')

  const step = (item: Registered, extra: { readonly band?: Band; readonly placedBy: ReadonlyArray<string> }): PlanStep => ({
    contribution: item.id,
    plugin: item.pluginId,
    phase: item.spec.phase,
    scope: scopeLabel(item.spec, scopes),
    placedBy: item.arrangedBy === undefined ? extra.placedBy : [`arranged:${item.arrangedBy}`, ...extra.placedBy],
    ...(extra.band ? { band: extra.band } : {}),
  })
  const orderedSteps = (result: { readonly ordered: ReadonlyArray<Ordered>; readonly placedBy: Map<string, Array<string>> }) =>
    result.ordered.map(item => step(item, { band: item.spec.band ?? 'default', placedBy: result.placedBy.get(item.id) ?? [] }))
  const steps: Array<PlanStep> = [
    ...admits.map(item => step(item, { placedBy: ['unordered: verdicts combine as Deny > Ask > Defer > Allow'] })),
    ...orderedSteps(prepares),
    ...orderedSteps(arounds),
    step(selection.winner, { placedBy: ['winner'] }),
    ...orderedSteps(finalizes).reverse(),
    ...observers.map(item => step(item, { placedBy: ['unordered, off the result path'] })),
  ]
  const direct = steps.length === 1
  const planHash = ContentHash.short([plan.generation, operation.id, ...steps.map(entry => entry.contribution)].join('|'))
  const explanation: PlanExplanation = {
    operationId: operation.id,
    generation: plan.generation,
    planHash,
    direct,
    steps,
    impl: {
      winner: selection.winner.id,
      shadowed: selection.shadowed,
      ...(Option.isSome(selection.previous) ? { previous: selection.previous.value.winner.id } : {}),
    },
    skipped,
  }

  const core = implRun(selection)
  if (direct) return { run: core, explanation }

  const chain: Run = arounds.ordered.reduceRight<Run>((next, item) => (item.spec.phase === 'around' ? item.spec.wrap(next) : next), core)
  const finalizers = finalizes.ordered.filter((item): item is Registered<SpecOf<'finalize'>> => item.spec.phase === 'finalize').reverse()
  const preparers = prepares.ordered.filter((item): item is Registered<SpecOf<'prepare'>> => item.spec.phase === 'prepare')
  const isInput = Schema.is(operation.input)

  const reportObserver = plan.onObserverFailure ?? logObserverFailure
  // Each observer is isolated: one that fails is reported and the others still run.
  const tapSafely = (item: Registered<SpecOf<'observe'>>, event: ObserveEvent<unknown, unknown, unknown>) =>
    item.spec
      .tap(event)
      .pipe(
        Effect.catchCause(cause =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.void
            : reportObserver({ operationId: operation.id, contribution: item.id, pluginId: item.pluginId, cause }).pipe(Effect.catchCause(() => Effect.void)),
        ),
      )
  const notify = (event: ObserveEvent<unknown, unknown, unknown>) =>
    observers.length === 0
      ? Effect.void
      : plan.observerStart.start(
          event._tag,
          Effect.forEach(observers, item => tapSafely(item, event), { discard: true }),
        )

  const admit = (input: ErasedValue): Effect.Effect<void, OperationDenied | ApprovalRequired, Kernel> =>
    admits.length === 0
      ? Effect.void
      : Effect.gen(function* () {
          const verdicts = yield* Effect.forEach(admits, item => Effect.map(item.spec.guard(input), verdict => ({ item, verdict })), {
            concurrency: admits.length > 1 ? 'unbounded' : 1,
          })
          const log = yield* DecisionLog
          const current = yield* CurrentInvocation
          let worst: { readonly item: Registered; readonly verdict: Verdict } | undefined
          const allowed = log.recordsAllowed?.() === true
          for (const entry of verdicts) {
            if (allowed || entry.verdict._tag !== 'Allow')
              log.record({ operationId: operation.id, contribution: entry.item.id, verdict: entry.verdict, correlationId: current.correlationId })
            if (!worst || isWorse(entry.verdict, worst.verdict)) worst = entry
          }
          // One card shows one change, so a yes to it would let the other one through unseen.
          const described = verdicts.filter(entry => changeOf(entry.verdict) !== undefined)
          const second = described[1]
          if (worst?.verdict._tag === 'Ask' && second !== undefined)
            worst = { item: second.item, verdict: Verdict.deny(`${described.map(entry => entry.item.id).join(' and ')} each ask about a change of their own`) }
          if (worst?.verdict._tag === 'Deny') {
            yield* notify({ _tag: 'Denied', input, reason: worst.verdict.reason, by: worst.item.id })
            return yield* new OperationDenied({
              operationId: operation.id,
              reason: worst.verdict.reason,
              by: worst.item.id,
              hint: errorHints.denied(operation.id, worst.item.id),
            })
          }
          if (worst?.verdict._tag === 'Ask') {
            const { change } = worst.verdict
            const approvedBy = plan.approverOf(yield* CurrentApproval, { operationId: operation.id, input, change })
            if (approvedBy !== undefined) {
              log.record({
                operationId: operation.id,
                contribution: worst.item.id,
                verdict: { _tag: 'Allow' },
                correlationId: current.correlationId,
                approvedBy,
              })
              return
            }
            yield* notify({ _tag: 'Asked', input, reason: worst.verdict.reason, by: worst.item.id })
            return yield* new ApprovalRequired({
              operationId: operation.id,
              reason: worst.verdict.reason,
              by: worst.item.id,
              hint: errorHints.approval(operation.id),
              ...(change === undefined ? {} : { change }),
            })
          }
        })

  const prepare = (input: ErasedValue) =>
    Effect.gen(function* () {
      yield* admit(input)
      let current = input
      for (const item of preparers) {
        current = yield* item.spec.map(current)
        if (!isInput(current))
          return yield* new InvalidInput({
            operationId: operation.id,
            by: item.id,
            message: 'prepare produced input that does not match the operation schema',
            hint: errorHints.preparedInput(item.id),
          })
      }
      if (current !== input) yield* admit(current)

      return current
    })

  const finalizeOutput = (output: ErasedValue, input: ErasedValue) =>
    finalizers.length === 0
      ? Effect.succeed(output)
      : Effect.reduce(
          finalizers,
          () => output,
          (current, item) => item.spec.map(current, input),
        )

  if (isStreamingOperation(operation)) {
    const run: Run = input =>
      Stream.unwrap(
        Effect.map(prepare(input), prepared => {
          const base: Stream.Stream<unknown, unknown, Kernel> = erase(chain(prepared))
          const finalized = finalizers.length === 0 ? base : Stream.mapEffect(base, output => finalizeOutput(output, prepared))
          if (observers.length === 0) return finalized
          let elements = 0
          return Stream.unwrap(
            Effect.as(
              notify({ _tag: 'Started', input: prepared }),
              finalized.pipe(
                Stream.tap(output => {
                  elements++
                  return notify({ _tag: 'Element', input: prepared, output })
                }),
                Stream.onExit(exit =>
                  Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)
                    ? notify({ _tag: 'Completed', input: prepared, elements })
                    : notify({ _tag: 'Failed', input: prepared, error: Cause.squash(exit.cause) }),
                ),
              ),
            ),
          )
        }),
      )
    return { run, explanation }
  }

  // Compose only the stages this plan has, once, so a plan pays for the phases it uses and nothing else.
  const execute = (prepared: ErasedValue): Effect.Effect<unknown, unknown, Kernel> => erase(chain(prepared))
  const finalized = finalizers.length === 0 ? execute : (prepared: ErasedValue) => Effect.flatMap(execute(prepared), output => finalizeOutput(output, prepared))
  const observed =
    observers.length === 0
      ? finalized
      : (prepared: ErasedValue) =>
          notify({ _tag: 'Started', input: prepared }).pipe(
            Effect.andThen(finalized(prepared)),
            Effect.tap(output => notify({ _tag: 'Succeeded', input: prepared, output })),
            Effect.onError(cause => notify({ _tag: 'Failed', input: prepared, error: Cause.squash(cause) })),
          )
  const run: Run =
    admits.length === 0 && preparers.length === 0
      ? observed
      : preparers.length === 0
        ? input => Effect.andThen(admit(input), observed(input))
        : input => Effect.flatMap(prepare(input), observed)
  return { run, explanation }
}
