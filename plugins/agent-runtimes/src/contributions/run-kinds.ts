import { claudeBackgroundPinDefaultMs } from '@notrecode/agent-runtime-contracts/runtime-options'
import { ExternalTurnInput, ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import type { Contribution } from '@notrecode/kernel/contribution'
import type { WaitOutcome } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { Duration, Effect, Option, Schema } from 'effect'
import { type WakePlace, WarmSpool } from '../warm-unposted.ts'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/** The background work one warm session reports after its turn settled: the thread, the session and its running tasks. */
export const BackgroundWork = Schema.Struct({
  threadId: Schema.String,
  keeperId: Schema.String,
  /** The keeper process of the CLI that runs them; absent on a run an earlier build started. */
  cli: Schema.optionalKey(Schema.Int),
  after: Schema.Int,
  tasks: Schema.Int,
  /** What the tasks are, for the ones the CLI named; absent on a run an earlier build started. */
  names: Schema.optionalKey(Schema.Array(Schema.String)),
})

/** What a background run waits for, naming one of them: `Run the unit tests and 2 more background commands`. */
const backgroundLabel = (work: { readonly tasks: number; readonly names?: ReadonlyArray<string> }): string => {
  const name = work.names?.map(each => TextKit.clip({ text: each.replaceAll(/\s+/gu, ' ').trim(), max: 60 })).find(each => each !== '')
  if (name === undefined) return TextKit.plural({ count: work.tasks, one: 'background command' })
  return work.tasks > 1 ? `${name} and ${TextKit.plural({ count: work.tasks - 1, one: 'more background command' })}` : name
}

/** What its session's watcher tells the background run: the wake run that reads the session first, or that nothing is left to wait for. */
export interface BackgroundReport {
  readonly [key: string]: string | null
  readonly waitsFor: string | null
}
const decodeReport = Schema.decodeUnknownOption(Schema.Struct({ waitsFor: Schema.NullOr(Schema.String) }))

const backgroundEventOf = (work: WakePlace) => `agent.background:${WarmSpool.placeOf(work, ':')}`

const backgroundRunIdOf = (work: WakePlace) => `background-${WarmSpool.placeOf(work, '-')}`

/** How a background run is named: its id, the event that ends its wait, and what its row says meanwhile. */
export class BackgroundRuns {
  static readonly eventOf = backgroundEventOf
  static readonly runIdOf = backgroundRunIdOf
  static readonly label = backgroundLabel
}

const waitsFor = (outcome: WaitOutcome) =>
  outcome._tag === 'Received' ? Option.getOrNull(Option.map(decodeReport(outcome.data), report => report.waitsFor)) : null

const plainReason = { hint: null, attempt: null, attempts: null, retryNow: null }

/**
 * The two run kinds this runtime owns: one CLI turn on a thread, and the background work a warm session keeps running
 * after its turn settled (its own kind, so `activeRun` never joins it and a new message still starts a turn).
 */
const runKinds = (sources: RuntimeSources): ReadonlyArray<Contribution> => [
  ...sources.runKind({
    kind: sources.kind,
    description: 'One external agent CLI turn on a thread: spawn the CLI in the workspace, post its output, record its usage.',
    input: ExternalTurnInput,
    output: ExternalTurnOutput,
    startOperation: sources.agentRunId,
    // The CLI runs on the owner's subscription login: only a caller rooted at the owner starts it, never a grant.
    ownerOnly: true,
    // Its CLI outlives the server under its keeper: failing the run over a plugin gone at the restart would leave that CLI
    // running with nobody to answer it, so the next server re-attaches on its own plugins (run 12a11f76, 33 min).
    repinOnDrift: true,
    run: sources.body,
  }),
  ...sources.runKind({
    kind: sources.backgroundKind,
    description: "A warm CLI session's background work after its turn ended: waits until the session reports it ended.",
    input: BackgroundWork,
    output: Schema.Struct({}),
    // Spends nothing: it only waits for the session this runtime already runs.
    startOperation: null,
    ownerOnly: true,
    // It only waits for an event the current runtime still delivers, so a restart onto other plugins continues it.
    repinOnDrift: true,
    run: work =>
      Effect.gen(function* () {
        const timeout = Duration.millis(sources.definition.claudeBackgroundPinMs ?? claudeBackgroundPinDefaultMs)
        const outcome = yield* sources.awaitEvent(backgroundEventOf(work), {
          key: 'background',
          timeout,
          reason: {
            ...plainReason,
            label: backgroundLabel(work),
            detail: `${sources.definition.id} reports their end on this thread. Stop leaves them running. Background commands, beside the thread, stops one; Force stop, offered while a turn runs, ends them all.`,
          },
        })
        let first = waitsFor(outcome)
        // The work reported while another wake reads the session: this one's turn comes when that run has ended.
        for (let turn = 1; first !== null; turn += 1)
          first = waitsFor(
            yield* sources.awaitEvent(backgroundEventOf(work), {
              key: `reader:${String(turn)}`,
              reason: { ...plainReason, label: 'Waiting for an earlier report to be posted', detail: `Run ${first} reads the same session and goes first` },
            }),
          )

        return {}
      }),
  }),
]

export const runKindsDomain: ContributionDomain = { file: 'run-kinds.ts', order: 3, build: runKinds }
