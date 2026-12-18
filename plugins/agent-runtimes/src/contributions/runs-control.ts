import { agentInterrupt, agentRun } from '@notrecode/agent-loop/contracts'
import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { RunStateConflict, RunStates, runsCancel, runsGet, runsRecord, runsRecover, runsRetry } from '@notrecode/runs/contracts'
import { Effect, FileSystem, Option, Path } from 'effect'
import { ExternalReceipt, intentStep, launchStep } from '../external-receipt.ts'
import { KeeperClient } from '../keeper/client.ts'
import { runErrorTags, runsFailure } from './run-common.ts'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/** The runs of this runtime, as the plugin that owns them sees them: retried, cancelled, recovered, interrupted. */
const runsControl = (sources: RuntimeSources): ReadonlyArray<Contribution> => [
  /**
   * Retrying a turn whose CLI provably never started (its dispatch went through a keeper and no launch was committed)
   * starts the turn again as a new run on the same thread and session: re-driving the failed run would refuse on its own
   * dispatch forever, and nothing ran, so nothing repeats. Like a re-drive, it answers once the new run settled.
   */
  contribute(runsRetry).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel.invoke(runsGet, { runId: input.runId })
        if (detail.kind !== sources.kind || detail.state !== 'failed') return yield* next(input)
        const record = yield* kernel.invoke(runsRecord, { runId: input.runId })
        const entry = (name: string) => Option.fromNullishOr(record.entries.find(each => each.name === name))
        const intent = Option.flatMap(entry(intentStep), each => ExternalReceipt.readIntent(each.data))
        const launch = Option.flatMap(entry(launchStep), each => ExternalReceipt.readLaunch(each.data))
        const turn = sources.decodeTurnInput(detail.input)
        if (Option.isNone(intent) || Option.isNone(turn) || ExternalReceipt.mayHaveRun({ intent: intent.value, launch })) return yield* next(input)
        // A turn that ran with no session (a fresh one, as the failure hints print) starts with none again: its message
        // may be one an earlier turn answered, which only a fresh session sends again.
        const resumed: typeof agentRun.input.Type = { threadId: turn.value.threadId, agent: sources.definition.id, wait: true }
        const plain: typeof agentRun.input.Type = turn.value.sessionId === null ? { ...resumed, freshSession: true } : resumed
        const again: typeof agentRun.input.Type = turn.value.model === undefined ? plain : { ...plain, model: turn.value.model }
        const started = yield* sources.start(again).pipe(
          Effect.mapError(
            error =>
              new RunStateConflict({
                runId: input.runId,
                state: 'failed',
                // `NothingToRun` carries no message of its own: the reason is never left empty.
                message: `the turn's CLI never started, and starting it again as a new run failed: ${error.message !== '' ? error.message : error._tag === 'NothingToRun' ? 'no message on the thread is waiting for an answer' : error._tag}`,
                hint:
                  error.hint ??
                  `Start it yourself: notre ops run agent.run '{"threadId":"${turn.value.threadId}","agent":"${sources.definition.id}","wait":true}'.`,
              }),
          ),
        )

        return yield* kernel.invoke(runsGet, { runId: started.runId })
      }),
  }),
  /**
   * `runs.cancel` journals a signal the drive reads at its next boundary, which a CLI turn reaches only when its CLI
   * ends: so the CLI of a cancelled turn is stopped here, through the connection this server follows it on, or through
   * its keeper when no drive here follows it (a run cancelled after a restart).
   */
  contribute(runsCancel).finalize({
    name: sources.definition.id,
    map: output =>
      Effect.gen(function* () {
        if (output.run.kind !== sources.kind) return output
        const kill = sources.kills.get(output.run.runId)
        if (kill !== undefined) {
          yield* kill
          return output
        }
        // Cancelled between its first step and its CLI's start: the CLI that starts next is stopped as it registers.
        if (!RunStates.isTerminal(output.run.state)) sources.stopOnRegister(output.run.runId)
        if (sources.keeperHome === null) return output
        const kept = yield* KeeperClient.find({ home: sources.keeperHome, runId: output.run.runId })
        if (Option.isSome(kept)) yield* KeeperClient.stop(kept.value).pipe(Effect.timeout('15 seconds'), Effect.ignore)

        return output
      }).pipe(Effect.provideService(FileSystem.FileSystem, sources.fileSystem), Effect.provideService(Path.Path, sources.path)),
  }),
  contribute(runsRecover).observe({
    name: `${sources.definition.id}-keeper-spools`,
    tap: event => (event._tag === 'Succeeded' ? Effect.andThen(sources.sweepSpools, sources.rearmWakes) : Effect.void),
  }),
  // The successor's pass after the server it replaced exited (serve-handoff `recoverUnclaimed`) is the first moment
  // nothing refuses a start any more; it opens the pass rather than ending it, because a pass rides adopted turns for hours.
  // A wake that server's drain gate refused is re-armed here too, with the pid that armed it gone.
  contribute(runsRecover).observe({
    name: `${sources.definition.id}-unread-input`,
    tap: event => (event._tag === 'Started' ? Effect.andThen(sources.rearmWakes, sources.resumeUnread) : Effect.void),
  }),
  // The native interrupt expects an `agent.turn`; this one handles external turns without replacing it.
  contribute(agentInterrupt).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel
          .invoke(runsGet, { runId: input.runId })
          .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
        // Only this agent's runs: another external runtime (or the native loop) handles its own.
        if (detail === null || detail.kind !== sources.kind) return yield* next(input)
        // Record the cancel first: a CLI killed before the signal is journaled could reach the settle boundary and
        // complete the run before the cancel is seen.
        const cancel = { runId: input.runId, force: input.force === true }
        const cancelled = yield* kernel
          .invoke(runsCancel, input.reason === undefined ? cancel : { ...cancel, reason: input.reason })
          .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
        const kill = sources.kills.get(input.runId)
        if (kill !== undefined) yield* kill

        return { runId: input.runId, state: cancelled.run.state }
      }),
  }),
]

export const runsControlDomain: ContributionDomain = { file: 'runs-control.ts', order: 7, build: runsControl }
