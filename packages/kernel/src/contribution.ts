import type { Effect, Option } from 'effect'
import type { InvokeError, ProposedChange } from './errors.ts'
import type { ParticipantKind, ScopeRef } from './invocation.ts'
import type { Kernel } from './kernel-service.ts'
import { erase } from './erase.ts'
import type { AnyOperation, Kind, OperationDef, RunOf } from './operation.ts'

export const bands = ['outermost', 'policy', 'caching', 'resilience', 'default', 'transport', 'innermost'] as const
export type Band = (typeof bands)[number]

export const strengths = ['default', 'normal', 'force'] as const
export type Strength = (typeof strengths)[number]

export type Phase = 'admit' | 'prepare' | 'around' | 'impl' | 'finalize' | 'observe'

export type Verdict =
  | { readonly _tag: 'Allow' }
  | { readonly _tag: 'Defer' }
  | { readonly _tag: 'Ask'; readonly reason: string; readonly change?: ProposedChange }
  | { readonly _tag: 'Deny'; readonly reason: string }

export const Verdict = {
  allow: { _tag: 'Allow' } satisfies Verdict,
  defer: { _tag: 'Defer' } satisfies Verdict,
  /** `change` puts what holds now and what would hold after on the card; the yes then covers exactly that change. */
  ask: (reason: string, change?: ProposedChange): Verdict => ({ _tag: 'Ask', reason, ...(change === undefined ? {} : { change }) }),
  deny: (reason: string): Verdict => ({ _tag: 'Deny', reason }),
}

export interface Match {
  /** Matches `operation.matchKey(input)`, e.g. a tool name. */
  readonly keys?: ReadonlyArray<string>
  /** Participant kind or exact participant id. Agents are participants, so this is how a contribution targets one agent. */
  readonly participant?: ParticipantKind | { readonly id: string }
}

interface Meta {
  /** Unique within its plugin; the kernel prefixes it with the plugin id. */
  readonly name: string
  /** Omitted means installation-wide. */
  readonly scope?: ScopeRef
  readonly match?: Match
}

interface OrderedMeta extends Meta {
  readonly band?: Band
  readonly before?: ReadonlyArray<string>
  readonly after?: ReadonlyArray<string>
}

/**
 * What observers see. Unary calls: `Started`, then `Succeeded` or `Failed`. Streams: `Started`, one `Element` per
 * element, then `Completed` (also when the consumer stopped early or was interrupted) or `Failed`. A guard that refuses the call
 * emits `Denied` (a `Deny` verdict) or `Asked` (an `Ask` without a matching approval) instead, before anything runs.
 */
export type ObserveEvent<I, O, E> =
  | { readonly _tag: 'Started'; readonly input: I }
  | { readonly _tag: 'Element'; readonly input: I; readonly output: O }
  | { readonly _tag: 'Succeeded'; readonly input: I; readonly output: O }
  | { readonly _tag: 'Completed'; readonly input: I; readonly elements: number }
  | { readonly _tag: 'Failed'; readonly input: I; readonly error: E | unknown }
  | { readonly _tag: 'Denied' | 'Asked'; readonly input: I; readonly reason: string; readonly by: string }

/** Contributions may fail with the operation's errors or with kernel errors from operations they invoke. */
type Next<I, O, E, K extends Kind> = (input: I) => RunOf<K, O, E | InvokeError, Kernel>

export type ContributionSpec<I, O, E, K extends Kind> =
  | (Meta & { readonly phase: 'admit'; readonly guard: (input: I) => Effect.Effect<Verdict, never, Kernel> })
  | (OrderedMeta & { readonly phase: 'prepare'; readonly map: (input: I) => Effect.Effect<I, E | InvokeError, Kernel> })
  | (OrderedMeta & { readonly phase: 'around'; readonly wrap: (next: Next<I, O, E, K>) => Next<I, O, E, K> })
  | (Meta & {
      readonly phase: 'impl'
      readonly strength?: Strength
      readonly overrides?: ReadonlyArray<string>
      readonly run: (input: I, previous: Option.Option<Next<I, O, E, K>>) => RunOf<K, O, E | InvokeError, Kernel>
    })
  | (OrderedMeta & { readonly phase: 'finalize'; readonly map: (output: O, input: I) => Effect.Effect<O, E | InvokeError, Kernel> })
  | (Meta & { readonly phase: 'observe'; readonly tap: (event: ObserveEvent<I, O, E>) => Effect.Effect<void, never, Kernel> })

/** A contribution bound to its operation. Built with `contribute`, never by hand. */
export interface Contribution {
  readonly operationId: string
  // oxlint-disable-next-line typescript/no-explicit-any -- erased at the registry boundary; `contribute` keeps it typed against the operation
  readonly spec: ContributionSpec<any, any, any, Kind>
}

/**
 * One contribution applied to every operation `select` accepts, for cross-cutting concerns (tracing, audit,
 * rate limits). Expanded when a generation is built, so it also covers operations from other plugins.
 */
export interface EachContribution {
  /** The only operation `select` can accept, when there is one: the kernel looks it up instead of trying every operation. */
  readonly only?: string
  readonly select: (operation: AnyOperation) => boolean
  readonly build: (operation: AnyOperation) => Contribution['spec']
}

export const contributeEach = (each: EachContribution): EachContribution => each

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never

type SpecFor<I, O, E, K extends Kind, P extends Phase> = DistributiveOmit<Extract<ContributionSpec<I, O, E, K>, { readonly phase: P }>, 'phase'>

/**
 * Typed contribution builders. Each one checks the contribution against the operation contract,
 * then erases the types for the registry.
 */
export const contribute = <I, O, E, K extends Kind>(operation: OperationDef<I, O, E, K>) => {
  const bind = (spec: ContributionSpec<I, O, E, K>): Contribution => ({ operationId: operation.id, spec: erase(spec) })
  return {
    admit: (spec: SpecFor<I, O, E, K, 'admit'>) => bind({ ...spec, phase: 'admit' }),
    prepare: (spec: SpecFor<I, O, E, K, 'prepare'>) => bind({ ...spec, phase: 'prepare' }),
    around: (spec: SpecFor<I, O, E, K, 'around'>) => bind({ ...spec, phase: 'around' }),
    impl: (spec: SpecFor<I, O, E, K, 'impl'>) => bind({ ...spec, phase: 'impl' }),
    finalize: (spec: SpecFor<I, O, E, K, 'finalize'>) => bind({ ...spec, phase: 'finalize' }),
    observe: (spec: SpecFor<I, O, E, K, 'observe'>) => bind({ ...spec, phase: 'observe' }),
  }
}
