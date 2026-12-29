import { contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { runsGet } from '@notrecode/runs'
import { Effect, Option, Schema } from 'effect'
import type { SqlClient } from 'effect/sql'
import { RunStates } from '@notrecode/runs/contracts'
import { type ChildAnswer, runAnswer } from './run-answer.ts'

/**
 * The seam a settled child reaches its coordinator through, without the coordinator polling `agent.children`: a
 * `child-settled` entry on `agent.context.inject`, keyed by the child run id, holding the title, the run state and one
 * bounded line of the child's answer. The agent loop posts the entries it has not posted before as a reminder after the
 * cached prefix, so a coordinator woken by `delegation.report` reads what settled in its own thread.
 *
 * Built with `contributeEach`, by operation id: `agent.context.inject` belongs to the agent-loop plugin and delegation
 * does not depend on it (a kernel may run delegation without the loop). A `finalize` only appends entries, so this plugin
 * never removes or changes another plugin's.
 */

/**
 * One runtime context entry, the shape `agent.context.inject` collects: this plugin appends `child-settled` entries and
 * passes every other plugin's through untouched.
 */
interface InjectedEntry {
  readonly kind: string
  readonly key: string
  readonly text: string
  readonly source: string
}

/** The step asking for the snapshot: the thread whose next model call it is. */
interface InjectStep {
  readonly threadId: string
}

/** The states a run never leaves: what `child-settled` reports. */

/** The most a `child-settled` entry says, a status and one line, never a transcript: `maxEntryChars` code points. */
const maxEntryChars = 300

const Row = Schema.Struct({ child_thread: Schema.String, run_id: Schema.String, title: Schema.String })
const decodeRows = Schema.decodeUnknownEffect(Schema.Array(Row))

export interface ChildSettledDeps {
  readonly sql: SqlClient.SqlClient
  /** The child's last answer, with its time, as `delegation.report` reads it: `null` when it never answered. */
  readonly lastAnswer: (threadId: string) => Effect.Effect<ChildAnswer | null, never, Kernel>
}

// Code points, not UTF-16 code units: this text becomes prompt bytes, and a cut through a surrogate pair would leave a
// lone surrogate in the coordinator's context.
const oneLine = (text: string, max: number) => {
  const flat = text.replaceAll(/\s+/g, ' ').trim()
  const points = Array.from(flat)
  return points.length <= max ? flat : `${points.slice(0, Math.max(0, max - 1)).join('')}…`
}

/** `apples — completed: apples: 3`, bounded: the whole entry stays one line of at most `maxEntryChars`. */
export const childSettledText = (child: { readonly title: string; readonly state: string; readonly reason: string | null; readonly result: string | null }) =>
  oneLine(
    `${child.title} — ${child.state}${child.reason === null ? '' : ` (${child.reason})`}${child.result === null ? '' : `: ${child.result}`}`,
    maxEntryChars,
  )

/** Every settled child of one thread, oldest first; a child still running contributes nothing. */
const settledChildren = Effect.fn('settled children')(function* (deps: ChildSettledDeps, parentThreadId: string) {
  const kernel = yield* Kernel
  const rows = yield* Effect.flatMap(
    deps.sql`SELECT child_thread, run_id, title FROM delegations WHERE parent_thread = ${parentThreadId} ORDER BY created_at, rowid`,
    decodeRows,
  )
  const entries = yield* Effect.forEach(
    rows,
    row =>
      Effect.gen(function* () {
        const run = yield* Effect.option(kernel.invoke(runsGet, { runId: row.run_id }))
        if (Option.isNone(run) || !RunStates.isTerminal(run.value.state)) return []
        const reason = Option.getOrNull(Option.flatMap(run, detail => Option.fromNullishOr(detail.reason)))
        const result = runAnswer({ answer: yield* deps.lastAnswer(row.child_thread), run: run.value })

        const entry: InjectedEntry = {
          kind: 'child-settled',
          key: row.run_id,
          text: childSettledText({ title: row.title, state: run.value.state, reason, result }),
          source: 'delegation/child-settled',
        }
        return [entry]
      }),
    { concurrency: 4 },
  )

  return entries.flat()
})

/**
 * Appends one `child-settled` entry per settled child of the thread the step belongs to. A query that fails contributes
 * nothing: a coordinator's turn must not stop because its children could not be described.
 */
export const childSettled = (deps: ChildSettledDeps): EachContribution =>
  contributeEach({
    select: operation => operation.id === 'agent.context.inject',
    build: () => ({
      phase: 'finalize',
      name: 'child-settled',
      map: (output: ReadonlyArray<InjectedEntry>, input: InjectStep) =>
        Effect.gen(function* () {
          const settled = yield* settledChildren(deps, input.threadId).pipe(
            Effect.catchCause(cause => Effect.as(Effect.logWarning('delegation did not describe its settled children', cause), [])),
          )

          // Last contribution per kind and key wins, so appending is enough: agent-loop compares this snapshot with what
          // it already posted and posts only what changed.
          return settled.length === 0 ? output : [...output, ...settled]
        }),
    }),
  })
