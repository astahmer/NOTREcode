import { Caller, defineCliCommand, failure, Output, render } from '@notrecode/cli-plugin'
import { type RunSummary, runsResume, runsRetry } from '@notrecode/runs/contracts'
import { Effect, Schema } from 'effect'
import { type Placement, placement } from './placement.ts'

/**
 * `runs.retry` and `runs.resume` drive the run in the process that calls them until it rests. Called from a one-shot
 * `notre`, that was this process, beside the serve that would have kept the run going: closing the terminal stopped a
 * retried turn (M52 review). These commands place the call as `notre chat` places a turn (`placement.decide`), so this
 * home's `notre serve` drives the run when it takes the work, and `--local` keeps it here.
 */
const again = Effect.fn('runs again')(function* (options: {
  readonly verb: 'retry' | 'resume'
  readonly runId: string
  readonly rePin: boolean | undefined
  readonly placement: Placement
}) {
  const caller = yield* Caller
  const out = yield* Output
  // A run placed where it always ran (no serve) says nothing, so a script reading these lines sees what it always saw.
  const placed =
    options.placement._tag === 'Here' && options.placement.why === 'alone'
      ? undefined
      : placement.line(options.placement, caller.remote, { run: options.runId })
  if (placed !== undefined) yield* out.status(placed)
  const served = placement.servedOf(options.placement, caller.remote)
  const input = options.rePin === undefined ? { runId: options.runId } : { runId: options.runId, rePin: options.rePin }
  const call = options.verb === 'retry' ? caller.invoke(runsRetry, input) : caller.invoke(runsResume, input)
  const run: RunSummary = yield* served === undefined ? call : call.pipe(Effect.onInterrupt(() => out.status(placement.detachedRun(served.url, options.runId))))
  yield* render(
    run,
    Effect.gen(function* () {
      yield* out.line(`${options.verb === 'retry' ? 'retrying' : 'resumed'}\t${run.state}`)
      if (options.verb === 'retry' && run.reason !== null) yield* out.status(run.reason)
    }),
  )
  // A retry that left the run failed is a failed command: the reason above names what to run instead (qs-2026-12-11).
  if (options.verb === 'retry' && run.state === 'failed')
    return yield* failure(
      'notre runs retry reported state failed',
      'The retry did not get the run past its failure: the line above says why and what to run instead (`notre runs show <run-id>` has the rest).',
    )
})

const args = Schema.Struct({ id: Schema.String.annotate({ description: 'Run id (default: $NOTRE_RUN_ID).' }) })

const flags = (rePin: string) =>
  Schema.Struct({
    rePin: Schema.optionalKey(Schema.Boolean.annotate({ description: rePin })),
    local: Schema.optionalKey(
      Schema.Boolean.annotate({ description: "Drive the run in this process even when this home's `notre serve` runs; it then stops with this command." }),
    ),
  })

export const runsRetryCommand = defineCliCommand({
  args,
  flags: flags('Run on the current plugins (the default); false keeps the plugins the run was pinned to.'),
  env: { id: 'NOTRE_RUN_ID' },
  prepare: ({ flags }) => placement.decide({ local: flags.local === true }),
  run: ({ args, flags, prepared }) => again({ verb: 'retry', runId: args.id, rePin: flags.rePin, placement: prepared }),
})

export const runsResumeCommand = defineCliCommand({
  args,
  flags: flags('Resume on the current plugins instead of the ones the run was pinned to (after PlanDrift).'),
  env: { id: 'NOTRE_RUN_ID' },
  prepare: ({ flags }) => placement.decide({ local: flags.local === true }),
  run: ({ args, flags, prepared }) => again({ verb: 'resume', runId: args.id, rePin: flags.rePin, placement: prepared }),
})
