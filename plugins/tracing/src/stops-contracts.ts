import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { TraceStoreError } from './traces-contracts.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

export const StopWork = Schema.Struct({
  /** An operation (`op threads.list`), a named span, or the text of a database statement without its values. */
  name: Schema.String,
  /** Who sent the statement; `null` for anything else, and where it is not known. */
  caller: Schema.NullOr(Schema.String),
  /** The time it held the server itself, without waiting. */
  ms: Count,
  /** How many calls or statements of this name that was. `null` in a stop recorded before they were counted. */
  times: Schema.NullOr(Count),
  /** The time of the longest of them. `null` where `times` is. */
  longestMs: Schema.NullOr(Count),
})

/** What the process did in one stop, with the tenth of a second before it. */
export const StopUsed = Schema.Struct({
  /** Processor time of the server's one thread. */
  cpuMs: Count,
  /** The part of `cpuMs` spent in the operating system. */
  systemMs: Count,
  /** Time spent collecting memory. */
  collectMs: Count,
  /** Times the process gave up its processor to wait, all its threads together. */
  waits: Count,
  /** Times the system took the processor away, all its threads together. */
  takenOff: Count,
  /** Reads that went to the disk. `null` where the system does not count them, as on macOS; a Mac's older stops say 0. */
  diskReads: Schema.NullOr(Count),
  /** Memory pages that came from the disk. An ordinary file read is not one. */
  pageFaults: Count,
})
export type StopUse = typeof StopUsed.Type

/**
 * `computing`: the server's own work took half of the stop or more. `memory`: collecting memory did. `disk`: it hardly
 * computed and waited often. `waiting`: it hardly computed and seldom waited, so it was given no processor or one thing blocked it.
 */
const Cause = Schema.Literals(['computing', 'memory', 'disk', 'waiting'])
export type StopCause = typeof Cause.Type

export const Stop = Schema.Struct({
  /** Epoch milliseconds it began, to about 0.1 s. */
  at: Count,
  ms: Count,
  /** How many programs wanted a processor on this machine, over the last minute. `null` where the system does not say. */
  load: Schema.NullOr(Schema.Number),
  pid: Schema.NullOr(Schema.Int),
  /** What `used` points to. `null` where nothing was read. */
  cause: Schema.NullOr(Cause),
  used: Schema.NullOr(StopUsed),
  /** What ran, longest first, five at most. What is missing up to `ms` had no name. */
  work: Schema.Array(StopWork),
})
export type ServerStop = typeof Stop.Type

const Query = Schema.Struct({
  since: Schema.optionalKey(Count).annotate({ description: 'Epoch milliseconds, inclusive. Default one hour ago.' }),
  sort: Schema.optionalKey(Schema.Literals(['longest', 'newest'])).annotate({ description: 'Which stops come first. Default longest.' }),
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 1_000 }))).annotate({
    description: 'How many stops to answer; the totals count them all. Default 20.',
  }),
})
export type StopsQuery = typeof Query.Type

const Answer = Schema.Struct({
  since: Count,
  until: Count,
  count: Count,
  totalMs: Count,
  longestMs: Count,
  /** Of each minute in the window, how long the server answered nobody. */
  msPerMinute: Count,
  /** Time of these stops no work was named for. */
  unnamedMs: Count,
  /** Stops left out of all of this, because this version cannot read how they were written. */
  unreadable: Count,
  /** The stops by cause, the most time first. */
  causes: Schema.Array(Schema.Struct({ cause: Schema.NullOr(Cause), totalMs: Count, stops: Count })),
  /** The work that took most of these stops, ten at most. */
  work: Schema.Array(Schema.Struct({ name: Schema.String, caller: Schema.NullOr(Schema.String), totalMs: Count, stops: Count })),
  stops: Schema.Array(Stop),
})
export type StopsAnswer = typeof Answer.Type

export const tracesStops = defineOperation({
  id: 'traces.stops',
  kind: 'query',
  exposure: ['admin'],
  description:
    'When the server answered nobody, and what it was running then: each stretch of 250 ms or more in which its one thread was held, with the operations and database statements that held it, their own time without waiting, how many of each there were and the longest one, the load of the machine, and the likely cause: `computing`, `memory` (collecting it), `disk`, or `waiting` (no processor given, or blocked by one thing). Use it first when pages are slow or empty. Kept for days, unlike traces. Needs the tracing plugin with its store.',
  input: Query,
  output: Answer,
  error: TraceStoreError,
})
