import { contribute, type EachContribution } from '@notrecode/kernel/contribution'
import { CurrentInvocation } from '@notrecode/kernel/invocation'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { type RunEvent, runsChildren, runsGet, runsList, type RunSummary, runsTimeline, runsWatch } from '@notrecode/runs/contracts'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { type ThreadWake, threadsFacts, threadsPlacementFacts } from '@notrecode/threads/facts'
import { Effect, Option, Schema, Struct } from 'effect'
import type { ThreadReadsOptions } from './thread-rows.ts'

/** The event a CLI session's background work waits on, and so the waits that name one of its jobs. */
const jobEvent = 'agent.background:'
type Wait = RunSummary['pendingWait'] | undefined
const namesJob = (wait: Wait): boolean => wait?.event?.startsWith(jobEvent) === true && wait.reason !== undefined

/** The same wait, saying how many jobs it is for where that is known, and naming none. */
const unnamed = <W extends Wait>(wait: W, jobs?: number): W =>
  wait === null || wait === undefined || wait.reason === undefined
    ? wait
    : { ...wait, reason: { ...wait.reason, label: jobs === undefined ? 'Background commands' : TextKit.plural({ count: jobs, one: 'background command' }) } }

const unnamedRun = <Run extends Pick<RunSummary, 'pendingWait' | 'backgroundTasks'>>(run: Run): Run =>
  namesJob(run.pendingWait) ? { ...run, pendingWait: unnamed(run.pendingWait, run.backgroundTasks) } : run

const decodeNamed = Schema.decodeUnknownOption(
  Schema.StructWithRest(Schema.Struct({ keeperId: Schema.String, names: Schema.Array(Schema.String) }), [Schema.Record(Schema.String, Schema.Json)]),
)
/** What a run was started with, without the names of the jobs it waits for. */
const unnamedInput = (input: Schema.Json): Schema.Json =>
  Option.match(decodeNamed(input), { onNone: () => input, onSome: ({ names: _names, ...others }) => others })

const unnamedEvent = (row: RunEvent): RunEvent =>
  row.event._tag === 'Lifecycle' && row.event.pendingWait !== undefined ? { ...row, event: { ...row.event, pendingWait: unnamed(row.event.pendingWait) } } : row

const withoutCommand = <Row extends { readonly wake: ThreadWake | null }>(row: Row): Row =>
  row.wake === null ? row : { ...row, wake: Struct.omit(row.wake, ['detail']) }

/**
 * A background job is named by its command or by what the agent said of it: the arguments of a tool call. So what a run
 * or a thread waits for names it only to whoever may approve the thread's calls, and tells everyone else how many jobs
 * there are. The thread rows, the rows at work and the subagents' rows read the runs as their caller, so they follow.
 */
export const makeJobNames = (options: ThreadReadsOptions): ReadonlyArray<EachContribution> => {
  /** The value as it is for whoever may approve in its thread, else what `hide` leaves of it. */
  const shown = <A>(value: A, thread: Effect.Effect<string | null | undefined, unknown, Kernel>, hide: (value: A) => A): Effect.Effect<A, never, Kernel> =>
    Effect.gen(function* () {
      if (yield* options.readsAll(yield* CurrentInvocation)) return value
      const id = yield* Effect.orElseSucceed(thread, () => null)
      const whole = typeof id === 'string' && (yield* options.approvesIn(id))

      return whole ? value : hide(value)
    })
  // Few runs wait on a job and few threads on a command, so few are asked about.
  const run = <Run extends RunSummary>(row: Run) =>
    namesJob(row.pendingWait) ? shown(row, Effect.succeed(row.threadId), unnamedRun<Run>) : Effect.succeed(row)
  const thread = <Row extends { readonly thread: string; readonly wake: ThreadWake | null }>(row: Row) =>
    row.wake?.detail === undefined ? Effect.succeed(row) : shown(row, Effect.succeed(row.thread), withoutCommand<Row>)
  const element = (row: RunEvent) =>
    row.event._tag === 'Lifecycle' && namesJob(row.event.pendingWait) ? shown(row, options.threadOfRun(row.runId), unnamedEvent) : Effect.succeed(row)
  const how = { name: 'job-names', band: 'policy' } as const

  return [
    whenLoaded(contribute(runsList).finalize({ ...how, map: rows => Effect.forEach(rows, run) })),
    whenLoaded(contribute(runsChildren).finalize({ ...how, map: rows => Effect.forEach(rows, run) })),
    whenLoaded(contribute(runsTimeline).finalize({ ...how, map: output => Effect.map(run(output.run), row => ({ ...output, run: row })) })),
    whenLoaded(contribute(runsWatch).finalize({ ...how, map: element })),
    whenLoaded(
      contribute(runsGet).finalize({
        ...how,
        map: output =>
          Option.isNone(decodeNamed(output.input)) && !namesJob(output.pendingWait)
            ? Effect.succeed(output)
            : shown(output, Effect.succeed(output.threadId), detail => ({ ...unnamedRun(detail), input: unnamedInput(detail.input) })),
      }),
    ),
    whenLoaded(contribute(threadsFacts).finalize({ ...how, map: output => Effect.map(Effect.forEach(output.facts, thread), facts => ({ facts })) })),
    whenLoaded(contribute(threadsPlacementFacts).finalize({ ...how, map: output => Effect.map(Effect.forEach(output.facts, thread), facts => ({ facts })) })),
  ]
}
