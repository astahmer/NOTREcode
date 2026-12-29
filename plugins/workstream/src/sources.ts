import { contribute, type Contribution } from '@notrecode/kernel/contribution'
import type { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Cause, Effect, Schema } from 'effect'

/**
 * The joined work list (plans/work/one-work-model.md): every plugin that keeps work puts its rows in the Workstreams list
 * by registering a source, and workstream names none of them. A source turned off with its plugin takes its rows with it.
 * This module is all another plugin loads to register one.
 */

/** The states every source's own word maps to, in the order a list draws them. */
export const WorkState = Schema.Literals(['active', 'review', 'to-do', 'done', 'dropped'])
export type WorkState = typeof WorkState.Type

export const workStateWords = {
  active: 'Active',
  review: 'Review',
  'to-do': 'To do',
  done: 'Done',
  dropped: 'Dropped',
} as const satisfies Record<WorkState, string>

/** Work nobody has to look at again: a list folds it, and a source that leaves rows out leaves these out first. */
export class WorkStates {
  static isSettled(state: WorkState): boolean {
    return state === 'done' || state === 'dropped'
  }
}

export const WorkSource = Schema.Struct({
  id: Schema.NonEmptyString,
  /** What a row says it comes from (`Backlog`), and what the source filter lists. */
  title: Schema.NonEmptyString,
  /** An icon name of the page's set. */
  icon: Schema.String,
  /** The subscription a list follows to read this source again, by id; null for a source nothing announces. */
  watch: Schema.NullOr(Schema.String),
  /** The operation that puts its rows in another order, by id: it takes `{ ids, after }`, `after` null for the top. Without one its rows have no grip. */
  reorder: Schema.optionalKey(Schema.NonEmptyString),
})
export type WorkSource = typeof WorkSource.Type

/** The panel a row opens: its own plugin's, on that row. */
const OpenPanel = Schema.Struct({ kind: Schema.String, params: Schema.Record(Schema.String, Schema.String) })

export const SourceRow = Schema.Struct({
  /** Its id within its source. */
  id: Schema.NonEmptyString,
  /** How a person cites it (`b:k3f9`): what Copy id copies and a filter finds. A row never shows it. */
  ref: Schema.String,
  title: Schema.String,
  state: WorkState,
  /** The state in the source's own word (`Doing`, `Waiting for an answer`). */
  word: Schema.String,
  /** What it waits on the person for, in words; null when it waits on nobody. */
  attention: Schema.NullOr(Schema.String),
  /** Who works on it, by name. */
  owner: Schema.NullOr(Schema.String),
  /** When it last changed, in ms; null when its source does not know. */
  at: Schema.NullOr(Schema.Int),
  open: Schema.NullOr(OpenPanel),
  /**
   * Its place among the rows a person puts in order together (a plan's queue, a column): rows of one state and one `in`
   * keep the order of `at`. `in` starts with the source's id or a path, so two sources never share one by accident.
   */
  place: Schema.optionalKey(Schema.Struct({ in: Schema.NonEmptyString, at: Schema.Int })),
})
export type SourceRow = typeof SourceRow.Type

/**
 * What one source says about another source's row (a shared task about its backlog item). It carries no title: a caller
 * who may not read the row must not learn its title from the line.
 */
export const SourceLine = Schema.Struct({
  of: Schema.Struct({ source: Schema.String, id: Schema.String }),
  text: Schema.String,
  /** What it speaks of is over, so a row still open says so beside it. */
  over: Schema.Boolean,
})
export type SourceLine = typeof SourceLine.Type

/** A line on its way to its row, with the source that wrote it: what a list draws its icon from. */
const WaitingLine = Schema.Struct({ ...SourceLine.fields, by: Schema.String })
type WaitingLine = typeof WaitingLine.Type

/** What one source answers: `more` when it left rows out, `behind` when its stages are the last known ones and a refresh runs. */
export interface SourceAnswer {
  readonly rows?: ReadonlyArray<SourceRow>
  readonly lines?: ReadonlyArray<SourceLine>
  readonly more?: boolean
  readonly behind?: boolean
}

/** The reason a source's stages are the last known ones: its board reads new commits behind the answer. */
const behindReason = 'Reading new commits. Read again for the latest stages.'

/** How much of a source an answer holds: every row, only some, or none with the reason. */
export const SourceStatus = Schema.Struct({
  id: Schema.String,
  title: Schema.String,
  state: Schema.Literals(['complete', 'more', 'behind', 'failed']),
  /** Why it could not be read or why its stages are the last known ones, and what to do; empty when it is complete. */
  reason: Schema.String,
})
export type SourceStatus = typeof SourceStatus.Type

/** What another source says under a row, in words, and which source says it. */
const RowLine = Schema.Struct({ by: Schema.String, text: Schema.String })

export const WorkRow = Schema.Struct({ ...SourceRow.fields, source: Schema.String, lines: Schema.Array(RowLine) })
export type WorkRow = typeof WorkRow.Type

export const WorkRows = Schema.Struct({
  sources: Schema.Array(SourceStatus),
  rows: Schema.Array(WorkRow),
  /** Lines about rows this answer does not hold: not read, left out, or not the caller's to see. */
  unplaced: Schema.Array(WaitingLine),
})
export type WorkRows = typeof WorkRows.Type

export const workstreamSources = defineOperation({
  id: 'workstream.sources',
  kind: 'query',
  description:
    'Which plugins put rows in the Workstreams list: each source with its title, its icon and the subscription that announces its changes. A plugin that is off is not listed. Read-only.',
  input: Schema.Struct({}),
  output: Schema.Array(WorkSource),
})

export class WorkSourceUnknown extends Schema.TaggedError<WorkSourceUnknown>()('WorkSourceUnknown', { message: Schema.String, hint: Schema.String }) {}

export const workstreamRows = defineOperation({
  id: 'workstream.rows',
  kind: 'query',
  description:
    'The work of every source in one list: work files and asks, backlog items and what other plugins add, each with its state (active, review, to-do, done, dropped), its source’s own word for it, who works on it and what it waits on you for. A shared task is a line under its backlog item, never a second row. `source` reads one source alone (workstream.sources lists them). Every source says whether it answered in full, in part or not at all, and one that fails or is slow never holds the others back. Read-only.',
  input: Schema.Struct({
    source: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'One source’s id; every source when omitted.' }),
    waitMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 10, maximum: 60_000 }))).annotate({
      description: 'How long one source may take before the answer goes on without it, in ms. Default 8000.',
    }),
  }),
  output: WorkRows,
  error: WorkSourceUnknown,
  matchKey: input => input.source ?? '',
})

const defaultWaitMs = 8000

/** The states' order first, then what changed last; a row with no date comes after the dated ones. */
const byState = (left: WorkRow, right: WorkRow) =>
  WorkState.literals.indexOf(left.state) - WorkState.literals.indexOf(right.state) || (right.at ?? -1) - (left.at ?? -1)

/**
 * Rows a person puts in order keep that order: they stand where the date sort put their group's rows, dealt out by place,
 * so a plan's queue reads top to bottom while every other row stays where its date says.
 */
const inPlace = (rows: ReadonlyArray<WorkRow>): ReadonlyArray<WorkRow> => {
  const groupOf = (row: WorkRow) => (row.place === undefined ? '' : placeOf(row.state, row.place.in))
  const groups = Map.groupBy(
    rows.filter(row => row.place !== undefined),
    groupOf,
  )
  const dealt = new Map([...groups].map(([key, each]) => [key, each.toSorted((left, right) => (left.place?.at ?? 0) - (right.place?.at ?? 0)).values()]))
  return rows.map(row => dealt.get(groupOf(row))?.next().value ?? row)
}

/** A line's words under its row. */
const rowLine = (line: WaitingLine, row: Pick<SourceRow, 'state'>) => ({
  by: line.by,
  text: line.over && !WorkStates.isSettled(row.state) ? `${line.text}, item still open` : line.text,
})

const placeOf = (source: string, id: string) => JSON.stringify([source, id])

/**
 * Several answers as one, each line under the row it speaks of. Pure, and the same answer whether the parts are joined at
 * once or as they arrive, so the server and a view that reads source by source draw one list.
 */
const joinWork = (parts: ReadonlyArray<WorkRows>): WorkRows => {
  const rows = parts.flatMap(part => part.rows)
  const known = new Set(rows.map(row => placeOf(row.source, row.id)))
  const waiting = parts.flatMap(part => part.unplaced)
  const placed = Map.groupBy(waiting, line => placeOf(line.of.source, line.of.id))

  return {
    sources: parts.flatMap(part => part.sources),
    rows: inPlace(
      rows
        .map(row => {
          const added = placed.get(placeOf(row.source, row.id))
          return added === undefined ? row : { ...row, lines: [...row.lines, ...added.map(line => rowLine(line, row))] }
        })
        .toSorted(byState),
    ),
    unplaced: waiting.filter(line => !known.has(placeOf(line.of.source, line.of.id))),
  }
}

const statusOf = (source: WorkSource, state: SourceStatus['state'], reason = ''): SourceStatus => ({ id: source.id, title: source.title, state, reason })

const failedSource = (source: Pick<WorkSource, 'id' | 'title'>, reason: string): WorkRows => ({
  sources: [{ id: source.id, title: source.title, state: 'failed', reason }],
  rows: [],
  unplaced: [],
})

const Hinted = Schema.Struct({ hint: Schema.NonEmptyString })
const isHinted = Schema.is(Hinted)

/** The way back out of a failed read, in its own words when it has some. */
const reasonOf = (source: WorkSource, cause: Cause.Cause<unknown>) => {
  const error = Cause.squash(cause)
  return `Could not read ${source.title}. ${isHinted(error) ? error.hint : 'Try again.'}`
}

/**
 * Registers a source of the joined list: put the result in its plugin's setup, each one through `whenLoaded` when that
 * plugin also runs without workstream. `read` runs as the caller, so what its operations hide from that caller stays
 * hidden here. A read that fails or takes too long becomes the reason the source has no rows, never the list's failure.
 */
const defineWorkSource = (definition: {
  readonly source: WorkSource
  readonly read: Effect.Effect<SourceAnswer, unknown, Kernel>
}): ReadonlyArray<Contribution> => {
  const { source, read } = definition
  return [
    contribute(workstreamSources).finalize({
      name: source.id,
      map: sources => Effect.succeed([...sources.filter(each => each.id !== source.id), source]),
    }),
    contribute(workstreamRows).impl({
      name: source.id,
      match: { keys: [source.id] },
      run: ({ waitMs = defaultWaitMs }) =>
        read.pipe(
          Effect.map(({ rows = [], lines = [], more = false, behind = false }) =>
            joinWork([
              {
                sources: [behind ? statusOf(source, 'behind', behindReason) : statusOf(source, more ? 'more' : 'complete')],
                rows: rows.map(row => ({ ...row, source: source.id, lines: [] })),
                unplaced: lines.map(line => ({ ...line, by: source.id })),
              },
            ]),
          ),
          Effect.timeoutOrElse({
            duration: waitMs,
            orElse: () => Effect.succeed(failedSource(source, `${source.title} took longer than ${String(Math.ceil(waitMs / 1000))} s to answer. Try again.`)),
          }),
          Effect.catchCause(cause => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.succeed(failedSource(source, reasonOf(source, cause))))),
          Effect.withSpan('workstream source read', { attributes: { source: source.id } }),
        ),
    }),
  ]
}

/** The joined list's helpers, grouped for the plugins that feed it. */
export const WorkSources = { joinWork, failedSource, defineWorkSource }
