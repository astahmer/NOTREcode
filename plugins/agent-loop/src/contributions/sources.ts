import type { Contribution, EachContribution } from '@notrecode/kernel/contribution'
import type { InvokeError } from '@notrecode/kernel/errors'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import type { Effect, Scope, Semaphore, Stream } from 'effect'
import type { AgentEvent, AgentModelMissing } from '../contracts.ts'
import type { FrozenPrefixes } from '../prompt-prefix.ts'
import type { QuestionsOptions } from '../question-contracts.ts'
import type { ResolvedAgent, resolveSettings } from '../settings.ts'
import type { makeSteering } from '../steering.ts'
import type { turnBody } from '../turn.ts'
import type { TurnSummaryOptions } from '../turn-summary-contracts.ts'

/**
 * The turn's bookkeeping this process shares across domains: the turns it started, the ones whose journal ended and
 * the locks that keep one thread to one turn. `plugin.ts` makes it once; the domain modules read it through the sources
 * object, so no domain owns another domain's state.
 */
export interface TurnState {
  /** Turns this process started and whose follow-up check has not finished, by thread. */
  readonly active: Map<string, string>
  /** Turns whose journal ended (their body is returning): `agent.run` never joins them, even before the run settles. */
  readonly ended: Set<string>
  readonly lockFor: (threadId: string) => Semaphore.Semaphore
}

/** The `agent.turn` run body, built once from the loop's settings and the process's bookkeeping. */
type TurnBody = ReturnType<typeof turnBody>

/** The steering record `agent.steer` writes and the turn body reads. */
type Steering = ReturnType<typeof makeSteering>

/** One delivery of the partial turn events as the bus reports it: a value at its offset, or one gap signal. */
type TurnDelivery =
  | { readonly _tag: 'Event'; readonly offset: number; readonly value: AgentEvent }
  | { readonly _tag: 'Lagged'; readonly missedFrom: number; readonly resumeCursor: number; readonly restarted?: true }

/** The run kind's own authoring helper: `runs.kinds` is registered by `runs`, the loop declares one. */
type RunKind = (typeof import('@notrecode/runs/authoring'))['runKind']

/** A turn's model choice can fail on the agent's own missing model, or on the kernel resolving `models.recommend`. */
type ModelChoiceError = AgentModelMissing | InvokeError

/** How the loop's settings resolved once (`resolveSettings`): agents, models, prompt cache and tool policy. */
type ResolvedSettings = ReturnType<typeof resolveSettings>

/**
 * What the domain modules under `contributions/` read: the loop's resolved settings, the turn bookkeeping this process
 * shares, and the one or two values a domain needs from an import that must stay in `plugin.ts` (the run kind, the turn
 * body, the bus), because a plugin's non-contract import may not spread into its domains. `plugin.ts` builds the object
 * once; its list of domains is the composed order.
 */
export interface AgentLoopSources {
  readonly settings: ResolvedSettings
  readonly turnState: TurnState
  /** The plugin's own scope, so a turn's follow-up drive outlives the call that started it. */
  readonly forkScope: Scope.Scope
  readonly steering: Steering
  /** The `agent.turn` run body: model calls and tool calls on a thread until the model stops. */
  readonly body: TurnBody
  readonly runKind: RunKind
  /** The partial turn events, `after` an offset a reconnecting client saw. */
  readonly subscribeEvents: (after: number | undefined) => Effect.Effect<Stream.Stream<TurnDelivery>, never, Scope.Scope>
  /** The newest offset the bus knows, read before a turn publishes anything: where its events begin. */
  readonly busHead: Effect.Effect<number>
  /** The frozen prompt prefixes the prompt cache keeps stable, when it is on. */
  readonly prefixes: FrozenPrefixes | undefined
  /** A turn's model choice: the caller's, else the thread's, else the preset's, else `models.recommend`'s. */
  readonly modelFor: (agent: ResolvedAgent, requested: string | undefined) => Effect.Effect<string, ModelChoiceError, Kernel>
  /** The turn summary settings the plugin decoded (`turnSummary` in its config). */
  readonly turnSummary: TurnSummaryOptions
  /** Whether questions are on, and their options (`questions` in its config). */
  readonly questions: { readonly enabled: boolean; readonly options: QuestionsOptions }
  /** Whether the message queue is on, and its waits between tries of a message refused for now (`queue` in its config). */
  readonly queue: {
    readonly enabled: boolean
    readonly retryMillis: ReadonlyArray<number> | undefined
    readonly claimMillis: number | undefined
    /** How much text of waiting automatic messages one turn reads. */
    readonly combineChars: number | undefined
    /** How long messages behind a cut-off turn wait for the proof that its process is gone. */
    readonly proofMillis: number | undefined
  }
}

/** A domain build's errors: a settings Schema, or the storage client its tables are made with. */
type ContributionError = import('effect').Schema.SchemaError | import('effect/sql/SqlError').SqlError

/** A domain build's services: the SQLite client the loop's tables live in, and the scope its followers run in. */
type ContributionRequirements = import('effect/sql').SqlClient.SqlClient | Scope.Scope

/** One module of `contributions/`: a coherent group of the loop's contributions, and the order it composes in. */
export interface ContributionDomain {
  /** The file this domain lives in, as `contributions/` lists it. */
  readonly file: string
  /** Its place in the composed contribution list, ascending. */
  readonly order: number
  readonly build: (sources: AgentLoopSources) => Effect.Effect<ReadonlyArray<Contribution | EachContribution>, ContributionError, ContributionRequirements>
}
