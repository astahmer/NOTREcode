import { claudeCodeAgentId, sessionSpentKind } from '@notrecode/agent-runtime-contracts/ids'
import { ExternalSpent } from '@notrecode/agent-runtime-contracts/turn'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { messagesList } from '@notrecode/threads/contracts'
import type { threadsMessagesAway } from '@notrecode/threads/contracts/message-archive'
import { MessagePages } from '@notrecode/threads/message-pages'
import { type Duration, Effect, Option, Schema, Stream } from 'effect'
import { SqlClient } from 'effect/sql'
import type { WrongCall } from './usage-contracts.ts'
import { UsageQuiet, type QuietTimes } from './usage-quiet.ts'

/**
 * Finds stored Claude Code calls that count spending a second time. It only reads. Three faults, all repaired since, left
 * such calls:
 *
 * - `resumed-total` (until 26 December 2026): after a resume the CLI first repeats its session's restored total, which was
 *   stored as one more call. Nothing was spent.
 * - `running-total` (11 to 17 December 2026): each turn on a warm process stored the process's whole total.
 * - `keep-warm` (until 26 December 2026): a call that only keeps the prompt cache warm stored its session's total with it.
 *
 * The proof is the marker a turn posts just before it stores a call: the session's running total. A CLI that says what each
 * turn spent leaves that total where it was, so a stored call that moved it went in as a running total. How fast the tokens
 * came proves nothing: a call's duration starts at the turn's previous result, so many right ones look impossibly fast.
 */

type Amounts = WrongCall['recorded']
type Finding = Pick<WrongCall, 'fault' | 'certainty' | 'proof' | 'should'>

const amountNames = ['inputTokens', 'outputTokens', 'cachedTokens', 'cacheWriteTokens', 'costMicros'] as const
const nothing: Amounts = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, costMicros: 0 }

const claudeCode = `agent:${claudeCodeAgentId}`
/** Rows of one step: a few milliseconds of a busy server. */
const callsPerStep = 200
const markersPerStep = 100
/** A call is stored right after its marker; a busy server can put seconds between them. */
const markerWithinMs = 10_000
/** No model writes this many tokens a second: a reason to look, never a proof. */
const tooFastPerSecond = 1000
/** A keep-warm call asks for one word. */
const keepWarmOutput = 200
/** The warm process of 2026-12-11 (`8b6ed47367e`) and the repair of its totals on 2026-12-17 (`6fc9def7f56`), a day later at most live. */
const runningTotals = { from: Date.UTC(2026, 11, 11), to: Date.UTC(2026, 11, 18) }
/** Calls in a row that each hold at least all of the one before: a few happen by chance, as a prompt grows. */
const risingUnclear = 3
const risingLikely = 5

const CallRow = Schema.Struct({
  id: Schema.Number,
  at: Schema.Number,
  run: Schema.NullOr(Schema.String),
  model: Schema.String,
  purpose: Schema.NullOr(Schema.String),
  durationMs: Schema.NullOr(Schema.Number),
  inputTokens: Schema.Number,
  outputTokens: Schema.Number,
  cachedTokens: Schema.Number,
  cacheWriteTokens: Schema.Number,
  costMicros: Schema.Number,
})
type CallRow = typeof CallRow.Type
const decodeCalls = Schema.decodeUnknownEffect(Schema.Array(CallRow))
const decodePlaces = Schema.decodeUnknownEffect(
  Schema.Array(Schema.Struct({ id: Schema.Number, at: Schema.Number, thread: Schema.NullOr(Schema.String), participant: Schema.String })),
)

const decodeMarkerPage = Schema.decodeUnknownEffect(
  Schema.Struct({
    messages: Schema.Array(
      Schema.Struct({
        at: Schema.Number,
        correlationId: Schema.String,
        parts: Schema.Array(Schema.Struct({ _tag: Schema.String, kind: Schema.optionalKey(Schema.String), data: Schema.optionalKey(Schema.Unknown) })),
      }),
    ),
    next: Schema.NullOr(Schema.Number),
  }),
)
const decodeAway = Schema.decodeUnknownEffect(Schema.Struct({ away: Schema.Array(Schema.String) }))
const decodeSpent = Schema.decodeUnknownOption(Schema.Struct({ agent: Schema.Literal(claudeCodeAgentId), sessionId: Schema.String, spent: ExternalSpent }))
const isThreadNotFound = Schema.is(Schema.Struct({ _tag: Schema.Literal('OperationFailed'), error: Schema.Struct({ _tag: Schema.Literal('ThreadNotFound') }) }))

/** A session's running total as a turn posted it. */
interface Marker {
  readonly at: number
  readonly run: string
  readonly session: string
  readonly total: Amounts
  /** What the total grew by since the session's previous marker; undefined when it stayed where it was. */
  readonly grew: Amounts | undefined
  /** The size of the session's latest prompt; null when the CLI named none. */
  readonly prompt: number | null
}

const same = (left: Amounts, right: Amounts) => amountNames.every(name => left[name] === right[name])
const holds = (whole: Amounts, part: Amounts) => amountNames.every(name => whole[name] >= part[name])

/** What a running total grew by, as the turn that stored it counted: `Spend.since` in the agent runtimes. */
const since = (total: Amounts, base: Amounts): Amounts => {
  const less = (name: (typeof amountNames)[number]) => Math.max(0, total[name] - base[name])
  const [inputTokens, cachedTokens] = [less('inputTokens'), less('cachedTokens')]

  return {
    inputTokens,
    outputTokens: less('outputTokens'),
    cachedTokens,
    cacheWriteTokens: Math.min(less('cacheWriteTokens'), Math.max(0, inputTokens - cachedTokens)),
    costMicros: less('costMicros'),
  }
}

const amountsOf = (row: CallRow): Amounts => ({
  inputTokens: row.inputTokens,
  outputTokens: row.outputTokens,
  cachedTokens: row.cachedTokens,
  cacheWriteTokens: row.cacheWriteTokens,
  costMicros: row.costMicros,
})
const tooFast = (call: CallRow) => call.durationMs !== null && call.outputTokens * 1000 > tooFastPerSecond * Math.max(1, call.durationMs)

/** The days `days` names, a day or a month, as the times from which and before which their calls were made. */
const periodOf = (days: string) => {
  const [year = 0, month = 1, day] = days.split('-').map(Number)

  return day === undefined
    ? { from: Date.UTC(year, month - 1, 1), to: Date.UTC(year, month, 1) }
    : { from: Date.UTC(year, month - 1, day), to: Date.UTC(year, month - 1, day + 1) }
}
interface Period {
  readonly from: number
  readonly to: number
}
interface Quiet {
  readonly pause: Duration.Input
  readonly times: QuietTimes
}

/** The threads Claude Code made calls in, a few rows at a time. */
const threadsOf = Effect.fnUntraced(function* (period: Period, quiet: Quiet) {
  const sql = yield* SqlClient.SqlClient
  const threads = new Set<string>()
  let after = { at: period.from, id: 0 }
  let more = true
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each step starts where the one before it ended, and the server answers in between
  while (more) {
    yield* UsageQuiet.giveWayWithin(quiet)
    const read = Effect.suspend(
      () => sql`SELECT id, at, thread, participant FROM usage_entries
        WHERE (at, id) > (${after.at}, ${after.id}) AND at < ${period.to} ORDER BY at, id LIMIT ${callsPerStep}`,
    )
    const rows = yield* UsageQuiet.step(quiet.times, Effect.flatMap(read, decodePlaces))
    for (const { thread, participant } of rows) if (thread !== null && participant === claudeCode) threads.add(thread)
    after = rows.at(-1) ?? after
    more = rows.length === callsPerStep
  }

  return threads
})

/** The markers of a thread's Claude Code sessions, the oldest first. A deleted thread has none left. */
const markersOf = Effect.fnUntraced(function* (thread: string, period: Period, quiet: Quiet) {
  const kernel = yield* Kernel
  const markers: Array<Marker> = []
  const totals = new Map<string, Amounts>()
  const read = (input: typeof messagesList.input.Type) =>
    Effect.andThen(
      UsageQuiet.giveWayWithin(quiet),
      UsageQuiet.step(quiet.times, Effect.flatMap(kernel.invokeEncoded('messages.list', input), decodeMarkerPage)),
    )
  const query = { thread, extension: sessionSpentKind, limit: markersPerStep } as const
  yield* MessagePages.each(read, { query, why: 'the running totals of its Claude Code sessions' }).pipe(
    Stream.takeUntil(page => (page.messages.at(-1)?.at ?? 0) >= period.to),
    Stream.runForEach(page =>
      Effect.sync(() => {
        for (const { at, correlationId, parts } of page.messages)
          for (const part of parts) {
            const marker = part.kind === sessionSpentKind ? Option.getOrUndefined(decodeSpent(part.data)) : undefined
            if (marker === undefined) continue
            const { lastCall, cacheWriteTokens = 0, inputTokens, outputTokens, cachedTokens, costMicros } = marker.spent
            const total = { inputTokens, outputTokens, cachedTokens, cacheWriteTokens, costMicros }
            const before = totals.get(marker.sessionId) ?? nothing
            // A process started again counts from zero: its total fell below the last one.
            const grew = same(total, before) ? undefined : since(total, total.inputTokens < before.inputTokens ? nothing : before)
            markers.push({ at, run: correlationId, session: marker.sessionId, total, grew, prompt: lastCall?.tokens ?? null })
            totals.set(marker.sessionId, total)
          }
      }),
    ),
    Effect.catch(error => (isThreadNotFound(error) ? Effect.void : Effect.fail(error))),
  )

  return markers
})

/** A thread's Claude Code calls, the oldest first. */
const callsOf = Effect.fnUntraced(function* (thread: string, period: Period, quiet: Quiet) {
  const sql = yield* SqlClient.SqlClient
  const calls: Array<CallRow> = []
  let after = { at: period.from, id: 0 }
  let more = true
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- each step starts where the one before it ended, and the server answers in between
  while (more) {
    yield* UsageQuiet.giveWayWithin(quiet)
    const read = Effect.suspend(
      () => sql`SELECT id, at, run_id AS "run", model, purpose, duration_ms AS "durationMs", input_tokens AS "inputTokens", output_tokens AS "outputTokens",
          cached_tokens AS "cachedTokens", cache_write_tokens AS "cacheWriteTokens", cost_micros AS "costMicros", participant
        FROM usage_entries WHERE thread = ${thread} AND (at, id) > (${after.at}, ${after.id}) AND at < ${period.to} ORDER BY at, id LIMIT ${callsPerStep}`,
    )
    const rows = yield* UsageQuiet.step(quiet.times, read)
    const decoded = yield* decodeCalls(rows)
    for (const [index, call] of decoded.entries()) if (rows[index]?.['participant'] === claudeCode) calls.push(call)
    after = decoded.at(-1) ?? after
    more = decoded.length === callsPerStep
  }

  return calls
})

/** The marker posted for each call: the last one before it, of its own run, that no earlier call took. */
const markerOfCalls = (calls: ReadonlyArray<CallRow>, markers: ReadonlyArray<Marker>) => {
  const found = new Map<CallRow, Marker>()
  const taken = new Set<Marker>()
  let upTo = 0
  for (const call of calls) {
    while ((markers[upTo]?.at ?? Infinity) <= call.at) upTo += 1
    for (let index = upTo - 1; index >= 0; index -= 1) {
      const marker = markers[index]
      if (marker === undefined || marker.at < call.at - markerWithinMs) break
      if (taken.has(marker) || (call.run !== null && call.run !== marker.run)) continue
      found.set(call, marker)
      taken.add(marker)
      break
    }
  }

  return found
}

/** A turn's call, by the marker it moved. `alone`: the session's CLI said before what a turn alone spent. */
const resumedTotal = (call: CallRow, marker: Marker | undefined, alone: boolean): Finding | undefined => {
  const unclear = { fault: 'resumed-total', certainty: 'unclear', should: null } as const
  if (marker === undefined) return tooFast(call) ? { ...unclear, proof: 'too fast for a model, and no running total was kept beside it' } : undefined
  if (marker.grew === undefined) return undefined
  if (!same(amountsOf(call), marker.grew))
    return tooFast(call) ? { ...unclear, proof: "too fast for a model, and its session's running total grew by something else" } : undefined
  if (alone)
    return {
      fault: 'resumed-total',
      certainty: 'proven',
      proof: "exactly what its session's running total grew by, in a session whose CLI reports each turn alone",
      should: nothing,
    }

  // A CLI that reports only running totals stores right calls this way.
  return tooFast(call)
    ? {
        fault: 'resumed-total',
        certainty: 'likely',
        proof: "exactly what its session's running total grew by, and too fast for a model; no earlier turn shows how its CLI reports",
        should: nothing,
      }
    : undefined
}

/** A keep-warm call that wrote more than its one word, by the session's total before it. */
const keepWarm = (call: CallRow, marker: Marker | undefined): Finding | undefined => {
  if (call.outputTokens <= keepWarmOutput) return undefined
  const recorded = amountsOf(call)
  const unclear = { fault: 'keep-warm', certainty: 'unclear', should: null } as const
  if (marker === undefined || marker.total.outputTokens === 0 || !holds(recorded, marker.total))
    return { ...unclear, proof: "long for a call that asks for one word, and its session's total is not in it" }
  const own = since(recorded, marker.total)
  if (own.outputTokens > keepWarmOutput) return { ...unclear, proof: "holds its session's total, and what is left is still long for one word" }
  // It sends the session's latest prompt again, and a few words.
  const samePrompt = marker.prompt !== null && Math.abs(own.inputTokens - marker.prompt) <= marker.prompt / 10

  return samePrompt
    ? { fault: 'keep-warm', certainty: 'proven', proof: "its session's total and one more reading of the session's latest prompt", should: own }
    : { fault: 'keep-warm', certainty: 'likely', proof: "its session's total and a one-word answer; the size of its prompt does not confirm it", should: own }
}

/** The calls that hold a warm process's whole total: each at least all of the one before. No total was kept beside them, so none is proven. */
const runningTotal = (calls: ReadonlyArray<CallRow>) => {
  const found = new Map<CallRow, Finding>()
  const close = (chain: ReadonlyArray<CallRow>) => {
    if (chain.length < risingUnclear) return
    const likely = chain.length >= risingLikely
    // The first of them is the process's first turn, stored right.
    for (const [index, call] of chain.entries()) {
      const before = chain[index - 1]
      if (before === undefined) continue
      found.set(call, {
        fault: 'running-total',
        certainty: likely ? 'likely' : 'unclear',
        proof: `one of ${chain.length} calls in a row that each hold at least all of the one before`,
        should: likely ? since(amountsOf(call), amountsOf(before)) : null,
      })
    }
  }
  const chains = new Map<string, Array<CallRow>>()
  for (const call of calls) {
    // The version with this fault stored no purpose of its own and no cache writes.
    if (call.at < runningTotals.from || call.at >= runningTotals.to || (call.purpose ?? 'other') !== 'other' || call.cacheWriteTokens > 0) continue
    const chain = chains.get(call.model) ?? []
    const last = chain.at(-1)
    if (last !== undefined && (!holds(amountsOf(call), amountsOf(last)) || same(amountsOf(call), amountsOf(last)))) {
      close(chain)
      chains.set(call.model, [call])
    } else {
      chain.push(call)
      chains.set(call.model, chain)
    }
  }
  for (const chain of chains.values()) close(chain)

  return found
}

/** What is wrong with a thread's calls, each named once: by the fault with a marker for proof before the one without. */
const findingsOf = (calls: ReadonlyArray<CallRow>, markers: ReadonlyArray<Marker>) => {
  const found = new Map<CallRow, Finding>()
  const turns = calls.filter(call => call.purpose !== 'cache-warm')
  const markerOf = markerOfCalls(turns, markers)
  const rising = runningTotal(turns)
  const alone = new Set<string>()
  for (const call of calls) {
    const marker = markerOf.get(call)
    const finding =
      call.purpose === 'cache-warm'
        ? keepWarm(
            call,
            markers.findLast(({ at }) => at <= call.at),
          )
        : resumedTotal(call, marker, marker !== undefined && alone.has(marker.session))
    const chosen = finding === undefined || finding.certainty === 'unclear' ? (rising.get(call) ?? finding) : finding
    if (chosen !== undefined) found.set(call, chosen)
    if (marker !== undefined && marker.grew === undefined) alone.add(marker.session)
  }

  return found
}

/** Every stored Claude Code call of `days` that one of the faults explains, or may explain, the oldest first. */
const run = Effect.fn('usage check')(function* (options: { readonly days: string; readonly pause: Duration.Input }) {
  const period = periodOf(options.days)
  const quiet: Quiet = { pause: options.pause, times: { longestHoldMs: 0, longestWaitMs: 0 } }
  const wrong: Array<WrongCall> = []
  const unread: Array<string> = []
  const kernel = yield* Kernel
  let checked = 0
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- one thread at a time bounds memory, and the server answers in between
  for (const thread of yield* threadsOf(period, quiet)) {
    // Reading a thread whose messages moved to a file would write them back: this only looks, so it leaves them there.
    const { away } = yield* kernel
      .invokeEncoded('threads.messagesAway', { threads: [thread] } satisfies typeof threadsMessagesAway.input.Type)
      .pipe(Effect.flatMap(decodeAway))
    unread.push(...away)
    const markers = away.length > 0 ? [] : yield* markersOf(thread, period, quiet)
    // Earlier turns of the same sessions show how their CLI reports.
    const calls = yield* callsOf(thread, { from: Math.min(period.from, markers[0]?.at ?? period.from), to: period.to }, quiet)
    checked += calls.filter(call => call.at >= period.from).length
    for (const [call, finding] of findingsOf(calls, markers))
      if (call.at >= period.from) wrong.push({ id: call.id, at: call.at, thread, run: call.run, ...finding, recorded: amountsOf(call) })
  }
  yield* Effect.annotateCurrentSpan({
    'usage.check.calls': checked,
    'usage.check.wrong': wrong.length,
    'usage.check.longestHoldMs': quiet.times.longestHoldMs,
    'usage.check.longestWaitMs': quiet.times.longestWaitMs,
  })

  return {
    days: options.days,
    checked,
    wrong: wrong.toSorted((left, right) => left.at - right.at || left.id - right.id),
    unread,
    longestHoldMs: Math.ceil(quiet.times.longestHoldMs),
  }
})

/** The search for stored calls that count spending a second time. */
export class UsageCheck {
  static readonly run = run
  static readonly periodOf = periodOf
}
