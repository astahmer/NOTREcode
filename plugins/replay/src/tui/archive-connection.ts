import type { Participant } from '@notrecode/kernel/invocation'
import type { AnyOperation, OperationDef, StreamKind, UnaryKind } from '@notrecode/kernel/operation'
import { ApprovalRequired, InvalidInput, OperationDenied, PlanDrift, ResolutionError } from '@notrecode/kernel/errors'
import { Drift, type ReplayRecord } from '@notrecode/replay'
import { ProtocolError } from '@notrecode/transport/client'
import { Effect, Option, Ref, Result, Schema, Stream } from 'effect'
import { diverged, replayHint, TuiReplayDivergence } from './divergence.ts'
import type { EncodedCallError, TuiConnection } from './tui-connection.ts'

/**
 * An archive, as the `TuiConnection` a running TUI calls (plan 3.1.2: the recorded answers are what drives the real loop).
 *
 * Each call this run makes is claimed against the recording by **what was asked**, never by arrival order: the operation
 * and its projected input must match a recorded call that nothing has claimed yet, and its recorded answer (or failure,
 * or stream deliveries) is what travels back. That is stricter than "the next record", and it has to be: the runtime
 * forks a Command per message, so a recording of two concurrent calls interleaves them, while a replay that had to claim
 * them in one fixed sequence would demand the same scheduling luck twice. `@notrecode/replay`'s own scheduler is sequential
 * by design (the web player's dispatch is), so this adapter asks for the same strictness per call and adds the two claims
 * the fold then checks: every recorded call was asked for, and every recorded delivery was read.
 *
 * Nothing here can reach a kernel, a socket, a process, the clipboard or a file: an answer exists only if the recording
 * holds it, and a missing, extra, reordered or different value stops the call with the seq and the field path.
 */

/** The errors a kernel answers with, which a recording stores encoded: what a call by contract can fail with. */
const InvokeFailure = Schema.Union([OperationDenied, ApprovalRequired, ResolutionError, InvalidInput, PlanDrift])
type InvokeFailure = typeof InvokeFailure.Type

type CallRecord = Extract<ReplayRecord, { readonly kind: 'call' }>
type AnswerRecord = Extract<ReplayRecord, { readonly kind: 'result' | 'fail' }>

const isCallRecord = (record: ReplayRecord): record is CallRecord => record.kind === 'call'
const isAnswerRecord = (record: ReplayRecord): record is AnswerRecord => record.kind === 'result' || record.kind === 'fail'

const contractDrift = (operationId: string, message: string) => new ProtocolError({ kind: 'contract', message: `${operationId}: ${message}` })

export interface ArchiveConnectionOptions {
  readonly records: ReadonlyArray<ReplayRecord>
  /**
   * The whole archive, cut or not. A unary call is answered when the fold makes it, wherever its answer sits on the
   * tape: a whole run borrows a later answer the same way, so a seek reads it too and draws the frames the whole run drew.
   */
  readonly tape: ReadonlyArray<ReplayRecord>
  readonly operations: ReadonlyArray<AnyOperation>
  readonly participant: Participant
  /**
   * Whether this run stops inside the recording: a seek folds the records up to a seq, so a call or delivery past
   * that point is where the prefix ends, not a drift. A whole run still treats it as the archive running out.
   */
  readonly prefix: boolean
  /**
   * Called with each divergence before the call fails. A Command turns an error into a `Failed` message, which is right
   * for a live session and wrong for a replay: the fold reads this to stop at the record instead of drawing a frame the
   * recording never had.
   */
  readonly divergence: (found: TuiReplayDivergence) => Effect.Effect<void>
}

/** Where the recording stopped answering: the last call it holds, which the fold plays up to (never past). */
export interface EndedCall {
  readonly seq: number
  readonly operation: string
  /** The call the recording holds no answer for, when the fold reached an actual call. */
  readonly call?: string
}

export interface ArchiveConnection {
  readonly connection: TuiConnection
  /** The calls this run asked for: a recorded call nobody asked for is a divergence, not a silently ignored record. */
  readonly claimed: Effect.Effect<ReadonlySet<string>>
  /**
   * The call the archive has no answer for, if the fold reached one: a session stops when its user does, so the last
   * unary call can be recorded unanswered. The fold ends there and says so instead of claiming a drift.
   */
  readonly ended: Effect.Effect<Option.Option<EndedCall>>
  /** Recorded items this run never read: a recorded delivery must be delivered, or the replay stops saying so. */
  readonly unreadItems: Effect.Effect<ReadonlyArray<ReplayRecord>>
  /**
   * Unary calls the recording never answered while the session went on recording: live, their command was still in
   * flight when the session ended, so the fold drops what they emit and keeps folding the records after them.
   */
  readonly pending: Effect.Effect<ReadonlySet<string>>
}

export const archiveConnection = Effect.fn('archive connection')(function* (options: ArchiveConnectionOptions): Effect.fn.Return<ArchiveConnection> {
  const known = new Map(options.operations.map(operation => [operation.id, operation]))
  const claimed = yield* Ref.make<ReadonlySet<string>>(new Set())
  const read = yield* Ref.make<ReadonlySet<number>>(new Set())
  const ended = yield* Ref.make<Option.Option<EndedCall>>(Option.none())
  const pending = yield* Ref.make<ReadonlySet<string>>(new Set())
  const calls = options.records.filter(isCallRecord)
  const answers = options.tape.filter(isAnswerRecord)
  const lastSeq = options.tape.reduce((last, record) => (record.kind === 'call' || record.kind === 'ui-input' ? Math.max(last, record.seq) : last), -1)

  /** The resolution failure the TUI already understands for "this call has no answer here". */
  const stop = (found: TuiReplayDivergence): Effect.Effect<never, ResolutionError> =>
    Effect.andThen(
      options.divergence(found),
      Effect.fail(
        new ResolutionError({
          operationId: found.operation,
          kind: 'MissingImpl',
          involved: ['replay', found.operation],
          message: `the replay diverged at ${found.path} (${found.kind}${found.seq === undefined ? '' : `, seq ${found.seq}`})`,
          hint: replayHint,
        }),
      ),
    )

  /**
   * Claims the recorded call this run is making: same operation, same projected input, and nothing else claimed. A
   * call for the same operation but another input is drift, and the field that differs is what a reader needs.
   */
  const claim = <A>(operationId: string, schema: Schema.Codec<A, unknown>, input: A): Effect.Effect<CallRecord, ResolutionError | ProtocolError> =>
    Effect.gen(function* () {
      if (!known.has(operationId) && !calls.some(record => record.operation === operationId))
        return yield* stop(
          diverged({
            kind: 'unexpected',
            operation: operationId,
            path: 'operation',
            expected: [...known.keys()].sort().join(', '),
            actual: operationId,
          }),
        )
      const encoded = yield* Schema.encodeEffect(Schema.toCodecJson(schema))(input).pipe(
        Effect.mapError(() => contractDrift(operationId, 'the input does not match the operation contract, so it cannot be compared with a recording')),
      )
      const taken = yield* Ref.get(claimed)
      const candidates = calls.filter(record => record.operation === operationId && !taken.has(record.call))
      const match = candidates.find(record => Drift.firstDifference({ path: 'input', expected: record.input, actual: encoded }) === undefined)
      if (match !== undefined) {
        yield* Ref.update(claimed, current => new Set([...current, match.call]))
        return match
      }
      const [other] = candidates
      if (other === undefined)
        return yield* options.prefix
          ? prefixEnd(operationId)
          : stop(diverged({ kind: 'extra', operation: operationId, path: 'call', expected: `a recorded call for ${operationId}`, actual: 'none' }))
      const difference = Drift.firstDifference({ path: 'input', expected: other.input, actual: encoded }) ?? { path: 'input', kind: 'value' }
      return yield* stop(
        diverged({
          kind: 'mismatch',
          seq: other.seq,
          operation: operationId,
          path: difference.path,
          expected: 'the recorded input',
          actual: 'another input',
        }),
      )
    })

  const decodeAs = <O>(operationId: string, schema: Schema.Codec<O, unknown>, recorded: Schema.Json): Effect.Effect<O, ProtocolError> =>
    Schema.decodeUnknownEffect(Schema.toCodecJson(schema))(recorded).pipe(
      Effect.mapError(() => contractDrift(operationId, "the recorded value does not match this build's Schema")),
    )

  /** A recorded failure keeps its own tag and hint: a missing plugin must still read as `Unavailable` in the UI. */
  const recordedFailure = <I, O, E, K extends UnaryKind | StreamKind>(
    operation: OperationDef<I, O, E, K>,
    recorded: Schema.Json,
  ): Effect.Effect<never, E | ProtocolError | InvokeFailure> =>
    Effect.gen(function* () {
      const kernel = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(InvokeFailure))(recorded).pipe(Effect.result)
      if (kernel._tag === 'Success') return yield* Effect.fail(kernel.success)
      const own = operation.error
      if (own === undefined) return yield* Effect.fail(contractDrift(operation.id, 'the recording failed here, but this build declares no error Schema'))
      const failure = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(own))(recorded).pipe(Effect.result)
      if (failure._tag === 'Success') return yield* Effect.fail(failure.success)
      return yield* Effect.fail(contractDrift(operation.id, "the failure this recording holds matches neither a kernel error nor this build's error Schema"))
    })

  /**
   * A recorded failure of a call made by id (`ui.statusItems`, a screen's own operation) keeps its tag
   * too: the plugin the session ran without hides its rows instead of drawing a banner, so a drift here would replay a
   * `Failed` the session never showed. This build knows no error Schema for a by-id call, so the failure is one the
   * kernel classifies, and anything else is drift.
   */
  const recordedEncodedFailure = (operationId: string, recorded: Schema.Json): Effect.Effect<never, EncodedCallError> =>
    Effect.gen(function* () {
      const kernel = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(InvokeFailure))(recorded).pipe(Effect.result)
      if (kernel._tag === 'Success') return yield* Effect.fail(kernel.success)
      return yield* Effect.fail(contractDrift(operationId, 'the failure this recording holds matches no error this build reads'))
    })

  const markRead = (seq: number) => Ref.update(read, current => new Set([...current, seq]))

  /**
   * The recording ran out of answers here: a session stops when its user does, so its last unary call may have no
   * answer. That is not drift, and the fold must not invent one — it stops at the call and reports where.
   */
  const unanswered = (record: CallRecord): Effect.Effect<never, ResolutionError> =>
    Effect.andThen(
      record.seq < lastSeq
        ? Ref.update(pending, current => new Set([...current, record.call]))
        : Ref.set(ended, Option.some({ seq: record.seq, call: record.call, operation: record.operation })),
      Effect.fail(
        new ResolutionError({
          operationId: record.operation,
          kind: 'MissingImpl',
          involved: ['replay', record.operation],
          message: `the recording ends before ${record.call} (${record.operation}) answered`,
          hint: replayHint,
        }),
      ),
    )

  /**
   * A cut prefix ended before the call this run makes: the seek's own boundary, not a disagreement with the recording.
   * The fold halts where the prefix stops instead of reading an absence as drift (a whole run keeps the strict check).
   */
  const prefixEnd = (operationId: string): Effect.Effect<never, ResolutionError> =>
    Effect.andThen(
      Ref.set(ended, Option.some({ seq: options.records[options.records.length - 1]?.seq ?? 0, operation: operationId })),
      Effect.fail(
        new ResolutionError({
          operationId,
          kind: 'MissingImpl',
          involved: ['replay', operationId],
          message: `the recording is cut before ${operationId} was called`,
          hint: replayHint,
        }),
      ),
    )

  /**
   * The lease a replay hands its terminal. A recording does not declare one (it is live state, like a generation), so
   * the connection answers a fixed lease, decoded through `tui.pair`'s own output Schema: the chip the captured
   * frames show is the one this run draws.
   */
  const replayLease: Schema.Json = {
    _tag: 'Opened',
    pairing: '11111111-2222-3333-4444-555555555555',
    expiresAt: 1_766_000_000_000,
    participant: 'owner',
  }

  const connection: TuiConnection = {
    channel: 'remote',
    participant: Effect.succeed(options.participant),
    invoke: <I, O, E>(operation: OperationDef<I, O, E, UnaryKind>, input: NoInfer<I>) =>
      Effect.gen(function* () {
        if (operation.id === 'tui.pair') return yield* decodeAs(operation.id, operation.output, replayLease)
        const record = yield* claim(operation.id, operation.input, input)
        const answer = answers.find(candidate => candidate.call === record.call)
        if (answer === undefined) return yield* unanswered(record)
        yield* markRead(answer.seq)
        if (answer.kind === 'fail') return yield* recordedFailure(operation, answer.error)
        return yield* decodeAs(operation.id, operation.output, answer.output)
      }),
    stream: <I, O, E>(operation: OperationDef<I, O, E, StreamKind>, input: NoInfer<I>) =>
      Stream.unwrap(
        Effect.gen(function* () {
          // The replay lease is never offered work: a recording leaves the lease's follow out, like the lease itself.
          if (operation.id === 'tui.offers') return Stream.empty
          const claimed = yield* claim(operation.id, operation.input, input)
          const deliveries = options.records.filter(
            record => (record.kind === 'item' || record.kind === 'end' || record.kind === 'cancel') && record.call === claimed.call,
          )
          const cursor = yield* Ref.make(0)

          const next = Effect.gen(function* () {
            const at = yield* Ref.getAndUpdate(cursor, current => current + 1)
            const record = deliveries[at]
            if (record === undefined)
              return yield* options.prefix
                ? prefixEnd(operation.id)
                : stop(
                    diverged({
                      kind: 'exhausted',
                      operation: operation.id,
                      path: 'records',
                      expected: `the next delivery for ${claimed.call}`,
                      actual: 'end of recording',
                    }),
                  )
            yield* markRead(record.seq)

            if (record.kind !== 'item') return { _tag: 'stop' as const }
            return { _tag: 'item' as const, output: yield* decodeAs(operation.id, operation.output, record.item) }
          })
          return Stream.fromEffectRepeat(next).pipe(
            Stream.takeUntil(delivery => delivery._tag === 'stop'),
            Stream.filterMap(delivery => (delivery._tag === 'item' ? Result.succeed(delivery.output) : Result.fail(undefined))),
          )
        }),
      ),
    invokeEncoded: (operationId, input) =>
      operationId === 'tui.pair'
        ? Effect.succeed(replayLease)
        : Effect.gen(function* () {
            // A session recorded before the terminal asked this holds no answer: its mode stays unknown, as on a server that
            // does not say, and nothing it drew depended on it.
            if (operationId === 'sharing.status' && !options.tape.some(record => record.kind === 'call' && record.operation === operationId))
              return yield* Effect.fail(
                new ResolutionError({
                  operationId,
                  kind: 'MissingImpl',
                  involved: ['replay', operationId],
                  message: 'this recording never asked whether the installation is shared',
                  hint: replayHint,
                }),
              )
            // A call by id names an operation a plugin declared (a card's query, a draft's suggestions): with no contract
            // here, the recorded JSON is compared and answered as it is.
            const claimed = yield* claim(operationId, known.get(operationId)?.input ?? Schema.Json, input)
            const answer = options.records.filter(isAnswerRecord).find(record => record.call === claimed.call)
            if (answer === undefined) return yield* unanswered(claimed)
            yield* markRead(answer.seq)
            if (answer.kind === 'fail') return yield* recordedEncodedFailure(operationId, answer.error)

            return answer.output
          }),
    streamEncoded: (operationId, input) =>
      Stream.unwrap(
        Effect.gen(function* () {
          const operation = known.get(operationId)
          if (operation === undefined)
            return Stream.fail(
              yield* stop(diverged({ kind: 'unexpected', operation: operationId, path: 'operation', expected: 'a known operation', actual: operationId })),
            )
          const claimed = yield* claim(operationId, operation.input, input)
          const deliveries = options.records.filter(
            record => (record.kind === 'item' || record.kind === 'end' || record.kind === 'cancel') && record.call === claimed.call,
          )
          const cursor = yield* Ref.make(0)

          return Stream.fromEffectRepeat(
            Effect.gen(function* () {
              const at = yield* Ref.getAndUpdate(cursor, current => current + 1)
              const record = deliveries[at]
              if (record === undefined)
                return yield* options.prefix
                  ? prefixEnd(operationId)
                  : stop(
                      diverged({
                        kind: 'exhausted',
                        operation: operationId,
                        path: 'records',
                        expected: `the next delivery for ${claimed.call}`,
                        actual: 'end of recording',
                      }),
                    )
              yield* markRead(record.seq)

              if (record.kind !== 'item') return { _tag: 'stop' as const }
              return { _tag: 'item' as const, value: record.item }
            }),
          ).pipe(
            Stream.takeUntil(delivery => delivery._tag === 'stop'),
            Stream.filterMap(delivery => (delivery._tag === 'item' ? Result.succeed(delivery.value) : Result.fail(undefined))),
          )
        }),
      ),
    close: Effect.void,
  }

  return {
    connection,
    claimed: Ref.get(claimed),
    ended: Ref.get(ended),
    pending: Ref.get(pending),
    unreadItems: Effect.gen(function* () {
      const readSeqs = yield* Ref.get(read)

      return options.records.filter(record => record.kind === 'item' && !readSeqs.has(record.seq))
    }),
  }
})
