import { ExternalTurnInput, ExternalTurnOutput } from '@notrecode/agent-runtime-contracts/turn'
import type { Contribution } from '@notrecode/kernel/contribution'
import { Duration, Effect, Schema } from 'effect'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/** The background work one warm session reports after its turn settled: the thread, the session and its running tasks. */
const BackgroundWork = Schema.Struct({
  threadId: Schema.String,
  keeperId: Schema.String,
  after: Schema.Int,
  tasks: Schema.Int,
})

export const backgroundEventOf = (work: { readonly keeperId: string; readonly after: number }) => `agent.background:${work.keeperId}:${String(work.after)}`

export const backgroundRunIdOf = (work: { readonly keeperId: string; readonly after: number }) => `background-${work.keeperId}-${String(work.after)}`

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
    run: sources.body,
  }),
  ...sources.runKind({
    kind: sources.backgroundKind,
    description: "A warm CLI session's background work after its turn settled: waits until the session reports it ended.",
    input: BackgroundWork,
    output: Schema.Struct({}),
    // Spends nothing: it only waits for the session this runtime already runs.
    startOperation: null,
    ownerOnly: true,
    // It only waits for an event the current runtime still delivers, so a restart onto other plugins continues it.
    repinOnDrift: true,
    run: work =>
      sources
        .awaitEvent(backgroundEventOf(work), {
          key: 'background',
          timeout: Duration.millis(sources.definition.claudeBackgroundPinMs ?? 1_800_000),
          reason: {
            label: work.tasks === 1 ? 'A background task is still running' : `${String(work.tasks)} background tasks are still running`,
            detail: `${sources.definition.id} reports their end on this thread`,
            hint: null,
            attempt: null,
            attempts: null,
            retryNow: null,
          },
        })
        .pipe(Effect.as({})),
  }),
]

export const runKindsDomain: ContributionDomain = { file: 'run-kinds.ts', order: 3, build: runKinds }
