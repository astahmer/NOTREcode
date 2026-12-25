import { contributeEach } from '@notrecode/kernel/contribution'
import { ContentHash } from '@notrecode/kernel/hash'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { defineOperation } from '@notrecode/kernel/operation'
import { Cause, Clock, Effect, Exit, Option, Schema } from 'effect'
import { jsonByteSize } from './json-size.ts'
import { callerName, surfaceName } from './trace-store.ts'

const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** Repeats whose earlier answer was at most this old, and what making them again cost. */
const Repeated = Schema.Struct({
  calls: Count,
  /** Milliseconds the repeated calls lasted together, waiting included: not processor time. */
  ms: Schema.Number,
  /** Size of their answers as JSON. */
  bytes: Count,
})

const RepeatRow = Schema.Struct({
  operationId: Schema.String,
  caller: Schema.String,
  /** The work the call was made from, `null` when nothing traced made it. */
  via: Schema.NullOr(Schema.String),
  /** Every call of this caller that was compared, repeated or not. */
  calls: Count,
  within1s: Repeated,
  /** Includes the repeats within 1 s. */
  within10s: Repeated,
  /** Includes the repeats within 10 s. */
  within60s: Repeated,
})
type RepeatRow = typeof RepeatRow.Type

const RepeatsQuery = Schema.Struct({
  /** What puts a row first, over the 60 s window. Default `time`. */
  sort: Schema.optionalKey(Schema.Literals(['time', 'bytes', 'calls'])),
  operation: Schema.optionalKey(Schema.NonEmptyString),
  /** Rows answered. Default 20. */
  limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
})
type RepeatsQuery = typeof RepeatsQuery.Type

const RepeatsAnswer = Schema.Struct({
  /** False while the counter is off: then nothing was counted, which is not the same as nothing repeated. */
  counting: Schema.Boolean,
  /** Epoch milliseconds the counting started, `null` while it is off. */
  since: Schema.NullOr(Count),
  repeats: Schema.Array(RepeatRow),
  /** Reads compared so far, repeated or not: with 0, an empty `repeats` says nothing about repeats. */
  compared: Count,
  /** Calls left out: their input or answer has no JSON form to compare. */
  uncompared: Count,
  /** Earlier answers dropped before their 60 s were over because too many were held: a repeat of one was missed. */
  forgotten: Count,
})

export const analyticsRepeats = defineOperation({
  id: 'analytics.repeats',
  kind: 'query',
  exposure: ['default'],
  description:
    'Work this process did again for nothing: reads called again with the same input that gave the same answer (or the same error) within 1, 10 and 60 seconds, per operation and caller, with the time and bytes the repeats cost. Counted in memory since the process started, only while the setting `repeats` of the tracing plugin is on. Use it to find a caller that polls, or asks once per row. Keeps hashes, never an input or an answer.',
  input: RepeatsQuery,
  output: RepeatsAnswer,
})

const longestMillis = 60_000

/** What is kept of a call to recognise the next one: a hash of its answer, and when that answer was given. */
interface Answered {
  readonly answer: string
  readonly at: number
}

class NoJsonForm extends Error {}

/** `JSON.stringify` writes `{}` for every map and set, which would make two different answers look the same. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- a `JSON.stringify` replacer: it is handed every member of any operation's input or answer
const comparable = (_key: string, value: unknown) => {
  if (value instanceof Map || value instanceof Set) throw new NoJsonForm()

  return value
}

/** A hash of the value as JSON; `undefined` for a value with no JSON form. */
// oxlint-disable-next-line antislop/no-unknown-parameters -- hashes any operation's input or answer
const fingerprint = (value: unknown): string | undefined => {
  try {
    return ContentHash.long(JSON.stringify(value, comparable) ?? '')
  } catch {
    return undefined
  }
}

const nothing: typeof Repeated.Type = { calls: 0, ms: 0, bytes: 0 }

export interface RepeatCounterOptions {
  /** Earlier answers held at once, 60 s each at most. Default 20,000. */
  readonly maxHeld?: number
  /** Operations whose calls are not counted. */
  readonly skip?: ReadonlyArray<string>
}

/**
 * Counts reads that were made again for nothing. Each finished read leaves a hash of its answer for 60 s under its
 * operation, scope and input; the next one with the same three and the same answer is a repeat, charged to the caller
 * that made it. A different answer is new information, so it only replaces the hash. A stream and a mutation are never
 * counted: one is followed, the other is asked for its effect.
 *
 * It writes every answer to JSON once more, so it runs only while someone looks for repeats.
 */
export const makeRepeatCounter = Effect.fn('repeats make')(function* (options: RepeatCounterOptions = {}) {
  const maxHeld = options.maxHeld ?? 20_000
  const since = yield* Clock.currentTimeMillis
  /** Oldest answer first: a new one is always put at the end. */
  const held = new Map<string, Answered>()
  const rows = new Map<string, RepeatRow>()
  let compared = 0
  let uncompared = 0
  let forgotten = 0

  const hold = (key: string, answered: Answered) => {
    held.delete(key)
    held.set(key, answered)
    for (const [oldest, { at }] of held) {
      const expired = answered.at - at > longestMillis
      if (!expired && held.size <= maxHeld) break
      if (!expired) forgotten += 1
      held.delete(oldest)
    }
  }

  const count = (call: {
    readonly operationId: string
    readonly invocation: Invocation
    readonly via: string | null
    readonly input: string | undefined
    readonly answer: string | undefined
    readonly bytes: () => number
    readonly startedAt: number
    readonly endedAt: number
  }) => {
    if (call.input === undefined || call.answer === undefined) {
      uncompared += 1
      return
    }
    compared += 1
    const key = JSON.stringify([call.operationId, call.invocation.scope, call.input])
    const before = held.get(key)
    hold(key, { answer: call.answer, at: call.endedAt })

    const caller = callerName(call.invocation.participant.id)
    const rowKey = JSON.stringify([call.operationId, caller, call.via])
    const row = rows.get(rowKey) ?? {
      operationId: call.operationId,
      caller,
      via: call.via,
      calls: 0,
      within1s: nothing,
      within10s: nothing,
      within60s: nothing,
    }
    // Two reads that ran side by side are as repeated as it gets: the second asked before the first had answered.
    const age = before?.answer === call.answer ? Math.max(0, call.startedAt - before.at) : Number.POSITIVE_INFINITY
    const bytes = age <= longestMillis ? call.bytes() : 0
    const add = (window: typeof Repeated.Type, millis: number) =>
      age <= millis ? { calls: window.calls + 1, ms: window.ms + (call.endedAt - call.startedAt), bytes: window.bytes + bytes } : window
    rows.set(rowKey, {
      ...row,
      calls: row.calls + 1,
      within1s: add(row.within1s, 1_000),
      within10s: add(row.within10s, 10_000),
      within60s: add(row.within60s, longestMillis),
    })
  }

  const contribution = contributeEach({
    select: operation => operation.kind === 'query' && options.skip?.includes(operation.id) !== true,
    build: operation => ({
      phase: 'around',
      name: 'repeats',
      wrap: next => input => {
        const run = next(input)
        if (!Effect.isEffect(run)) return run

        return Effect.gen(function* () {
          const invocation = yield* CurrentInvocation
          // Inside the call's own span, whose parent is the work that made the call.
          const span = yield* Effect.option(Effect.currentSpan)
          const parent = Option.flatMap(span, own => own.parent)
          const surface = invocation.channel === undefined ? null : callerName(surfaceName(invocation.channel))
          const via = Option.isSome(parent) && parent.value._tag === 'Span' ? callerName(parent.value.name) : surface
          const startedAt = yield* Clock.currentTimeMillis
          const exit = yield* Effect.exit(run)
          const endedAt = yield* Clock.currentTimeMillis
          if (Exit.isSuccess(exit) || !Cause.hasInterrupts(exit.cause)) {
            const error = Exit.isSuccess(exit) ? undefined : Cause.squash(exit.cause)
            const answer = Exit.isSuccess(exit) ? fingerprint({ answer: exit.value }) : fingerprint({ error, text: String(error) })
            const bytes = () => (Exit.isSuccess(exit) ? jsonByteSize(exit.value) : 0)
            count({ operationId: operation.id, invocation, via, input: fingerprint(input), answer, bytes, startedAt, endedAt })
          }

          return yield* exit
        })
      },
    }),
  })

  const report = (query: RepeatsQuery): typeof RepeatsAnswer.Type => {
    const weigh = { time: 'ms', bytes: 'bytes', calls: 'calls' } as const
    const by = weigh[query.sort ?? 'time']
    const repeats = [...rows.values()]
      .filter(row => row.within60s.calls > 0 && (query.operation === undefined || row.operationId === query.operation))
      .sort((left, right) => right.within60s[by] - left.within60s[by] || right.within60s.calls - left.within60s.calls)
      .slice(0, query.limit ?? 20)

    return { counting: true, since, repeats, compared, uncompared, forgotten }
  }

  return { contribution, report }
})

/** The answer while the counter is off. */
export const notCounting: typeof RepeatsAnswer.Type = { counting: false, since: null, repeats: [], compared: 0, uncompared: 0, forgotten: 0 }
