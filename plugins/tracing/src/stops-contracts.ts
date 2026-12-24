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
})

const Stop = Schema.Struct({
  /** Epoch milliseconds it began, to about 0.1 s. */
  at: Count,
  ms: Count,
  /** How many programs wanted a processor on this machine, over the last minute. `null` where the system does not say. */
  load: Schema.NullOr(Schema.Number),
  pid: Schema.NullOr(Schema.Int),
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
    'When the server answered nobody, and what it was running then: each stretch of 250 ms or more in which its one thread was held, with the operations and database statements that held it, their own time without waiting, and the load of the machine. Use it first when pages are slow or empty. Kept for days, unlike traces. A stop with little named work means the machine gave the server no time, or work outside any operation. Needs the tracing plugin with its store.',
  input: Query,
  output: Answer,
  error: TraceStoreError,
})
