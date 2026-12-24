import { Cause, Effect } from 'effect'
import { BackgroundRuns } from './contributions/run-kinds.ts'

/** The tag of the error a cause failed with, never its fields: a failure may carry a run's input or a token. */
const errorTagOf = (cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' ? error._tag : 'Defect'
}

/**
 * A background-work run's start or wake signal that failed. A failed signal can leave the run parked or out of its wait
 * with nothing driving it (2026-12-16 02:36), so it warns with what `runs.get` needs and only the error's tag.
 */
export const backgroundStepFailed =
  (options: {
    readonly step: 'start' | 'signal'
    readonly kind: string
    readonly work: { readonly threadId: string; readonly keeperId: string; readonly after: number }
  }) =>
  (cause: Cause.Cause<unknown>) => {
    const runId = BackgroundRuns.runIdOf(options.work)
    return Effect.logWarning(
      `the background-work run ${runId} was not ${options.step === 'start' ? 'started' : 'woken'}; inspect it with \`notre runs show ${runId}\``,
    ).pipe(
      Effect.annotateLogs({
        event: 'agent.background.failed',
        step: options.step,
        runId,
        kind: options.kind,
        threadId: options.work.threadId,
        errorTag: errorTagOf(cause),
      }),
    )
  }
