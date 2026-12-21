import type { Participant } from '@notrecode/kernel/invocation'
import type { AnyOperation } from '@notrecode/kernel/operation'
import {
  Archive,
  Codec,
  type ReplayConnectionInterface,
  type ReplayMalformed,
  type ReplayManifest,
  type ReplayRecord,
  type ReplayUnsupported,
  replayConnection,
  VirtualTime,
} from '@notrecode/replay'
import { Cause, Effect, Layer, Option, Schema, Scope, Stream } from 'effect'
import { Recording, ThreadViewMessage, type ThreadViewModel, ThreadViewPart, type ThreadViewStep } from '@notrecode/threads/web/thread-view-part'
import { replayKernel, replayParticipant, replayTransport } from './transport.ts'

/**
 * Plays a `.notrereplay` through the real thread view: its dispatch (`ThreadViewPart.update`), its Commands and its
 * Subscriptions, with `@notrecode/replay`'s strict connection answering every call. The archive's `ui-input` records are
 * what the page dispatched, so playback is a fold of recorded inputs through the same update the browser runs;
 * `witness` records name the Messages those inputs generated, and the player checks the view produced them once — it
 * never injects a generated Message a second time. Nothing here mounts a socket, a kernel, a process or a file.
 *
 * Scope, stated rather than assumed: the pilot covers the thread view's dispatch, its Commands and its connection
 * streams (`messages.watch`, `agent.events`, and the open-time `runs.list` read). Effect UI islands, the draft's Yjs
 * document and IME/selection state are not projected, and a `render` record is reported as unsupported instead of being
 * claimed as a frame.
 */

/** A disagreement between the recording and this run: the archive's input could not be read, or its witness differs. */
export class ReplayViewDivergence extends Schema.TaggedError<ReplayViewDivergence>()('ReplayViewDivergence', {
  kind: Schema.Literals(['missing', 'extra', 'mismatch', 'unexpected', 'exhausted']),
  /** The record involved, absent when the archive simply ended. */
  seq: Schema.optionalKey(Schema.Int),
  path: Schema.String,
  /** Both sides named by shape or by message tag, never by payload text: a divergence is safe to show and to log. */
  expected: Schema.String,
  actual: Schema.String,
  hint: Schema.String,
}) {}

/** One recorded dispatch and the view it left behind, so two executions compare the same waypoints. */
type ReplayMarker = {
  readonly seq: number
  readonly tag: string
  readonly model: ThreadViewModel
}

export interface ReplayRun {
  readonly manifest: ReplayManifest
  /** The view after the last record the run read. */
  readonly model: ThreadViewModel
  readonly markers: ReadonlyArray<ReplayMarker>
  /** The Messages the view generated, in production order: the archive's `witness` records must name exactly these. */
  readonly produced: ReadonlyArray<string>
  /** Records this pilot does not play, by kind and seq: reported, never silently ignored. */
  readonly unsupported: ReadonlyArray<string>
}

export interface ReplayThreadOptions {
  /** The exported NDJSON of a `.notrereplay` v1 archive. */
  readonly archive: string
  /** The operation contracts this build has, for the recorded calls to be decoded through. */
  readonly operations: ReadonlyArray<AnyOperation>
  /** Who the view reads as; defaults to {@link replayParticipant}. */
  readonly participant?: Participant
  /** The open thread, when the archive holds no call naming it. */
  readonly thread?: { readonly threadId: string; readonly title: string }
}

export interface ThreadReplay {
  readonly manifest: ReplayManifest
  readonly records: ReadonlyArray<ReplayRecord>
  readonly thread: { readonly threadId: string; readonly title: string }
  /** The forward fold from a clean view: `until` stops after that record's seq, which is how a player seeks back. */
  readonly run: (until?: number) => Effect.Effect<ReplayRun, ReplayViewDivergence>
}

/** The kind of a Message, decoded through the schema the view's dispatch reads it with. */
type ViewMessage = ThreadViewMessage

const divergent = (fields: {
  readonly kind: ReplayViewDivergence['kind']
  readonly seq?: number
  readonly path: string
  readonly expected: string
  readonly actual: string
}): ReplayViewDivergence =>
  new ReplayViewDivergence({
    ...fields,
    hint: 'This page reproduces a recording exactly: make the same action as the recording at this point, or export the session again from the build that ran it.',
  })

const shapeOf = (value: Schema.Json | undefined): string => {
  if (value === undefined) return 'undefined'
  if (value === null) return 'null'
  if (Array.isArray(value)) return `array(${value.length})`
  return Schema.is(Schema.String)(value) ? 'string' : 'object'
}

/** The fields of a call's input that can name the thread a recording was made in. */
const ThreadNaming = Schema.Struct({
  thread: Schema.optionalKey(Schema.String),
  threadId: Schema.optionalKey(Schema.String),
})

/**
 * A recording carries no "which thread was open" field yet, so the thread is read from the first call that names one
 * (`messages.watch { thread }`, `runs.list { threadId }`). An archive that names none needs it passed in.
 */
const threadOf = (records: ReadonlyArray<ReplayRecord>): { readonly threadId: string; readonly title: string } | undefined => {
  for (const record of records) {
    if (record.kind !== 'call') continue
    const named = Schema.decodeUnknownOption(ThreadNaming)(record.input)
    if (Option.isNone(named)) continue
    const threadId = named.value.thread ?? named.value.threadId
    if (threadId !== undefined && threadId !== '') return { threadId, title: '' }
  }
  return undefined
}

/** A recorded frame is not part of the pilot: the shell's render boundary is not instrumented yet. */
const isUnsupported = (record: ReplayRecord): boolean => record.kind === 'render'

const decodeInput = Effect.fn('input decode')(function* (
  record: Extract<ReplayRecord, { readonly kind: 'ui-input' }>,
): Effect.fn.Return<ViewMessage, ReplayViewDivergence> {
  const decoded = Schema.decodeUnknownOption(ThreadViewMessage)(record.input)
  if (Option.isNone(decoded))
    return yield* divergent({
      kind: 'mismatch',
      seq: record.seq,
      path: 'input',
      expected: 'a ThreadView Message',
      actual: shapeOf(record.input),
    })

  return decoded.value
})

const play = Effect.fn('web play')(function* (input: {
  readonly records: ReadonlyArray<ReplayRecord>
  readonly manifest: ReplayManifest
  readonly operations: ReadonlyArray<AnyOperation>
  readonly participant: Participant
  readonly thread: { readonly threadId: string; readonly title: string }
  /** The last record to read: the fold stops after it, which is how a player seeks back. */
  readonly until: number
}): Effect.fn.Return<ReplayRun, ReplayViewDivergence, Scope.Scope> {
  const until = input.until
  const records = input.records.filter(record => record.seq <= until)
  const witnesses = records.filter(record => record.kind === 'witness')
  const connection: ReplayConnectionInterface = (yield* replayConnection({
    records,
    participant: input.participant,
    operations: input.operations,
  })).connection
  const transport = replayTransport({ connection, participant: input.participant })
  const kernel = replayKernel(transport)
  const clock = yield* VirtualTime.clock({
    wallOriginMillis: input.manifest.wallOriginMillis,
    monotonicOriginNanos: input.manifest.monotonicOriginNanos,
  })

  const services = ThreadViewPart.layer.pipe(Layer.provideMerge(kernel))
  /** Runs a Command the way the page would: under the replay's kernel, clock and seeded Random. */
  const under = (command: ThreadViewStep['commands'][number]): Effect.Effect<ReadonlyArray<ViewMessage>> => {
    const work =
      command._tag === 'Interrupt'
        ? Effect.succeed([])
        : command._tag === 'Effect'
          ? Effect.map(command.effect, message => [message])
          : Stream.runCollect(command.stream)
    return VirtualTime.with({ clock, seed: input.manifest.seed, effect: Effect.provide(work, services) })
  }

  let model = Recording.open(ThreadViewPart.init().model, input.thread.threadId, input.thread.title, undefined)
  const produced: Array<string> = []
  const markers: Array<ReplayMarker> = []
  const unsupported: Array<string> = []
  let witnessAt = 0

  /** A generated Message is checked against the recording once, then dispatched: the witness is never injected. */
  const expectWitness = (message: ViewMessage): Effect.Effect<void, ReplayViewDivergence> =>
    Effect.gen(function* () {
      produced.push(message._tag)
      const witness = witnesses[witnessAt]
      if (witness === undefined) return yield* divergent({ kind: 'extra', path: 'witness', expected: 'no further generated message', actual: message._tag })
      if (witness.message !== message._tag)
        return yield* divergent({
          kind: 'mismatch',
          seq: witness.seq,
          path: 'witness.message',
          expected: witness.message,
          actual: message._tag,
        })
      witnessAt += 1
    })

  /** Dispatches one Message and everything it generates, in the order the runtime would fork the results. */
  const drain = (from: ThreadViewModel, first: ViewMessage): Effect.Effect<ThreadViewModel, ReplayViewDivergence> =>
    Effect.gen(function* () {
      const pending: Array<ViewMessage> = [first]
      let current = from
      for (let next = pending.shift(); next !== undefined; next = pending.shift()) {
        const stepped = ThreadViewPart.update(current, next)
        current = stepped.model
        // The recording's own order: each Command's result is checked against the next witness before the next runs.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a replay reproduces a sequence
        for (const command of stepped.commands) {
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a replay reproduces a sequence
          for (const generated of yield* under(command)) {
            yield* expectWitness(generated)
            pending.push(generated)
          }
        }
      }

      return current
    })

  // The view's open-time read runs before anything recorded can be dispatched: it is what fills `me` and the agent.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a replay reproduces a sequence
  for (const command of ThreadViewPart.init().commands) {
    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a replay reproduces a sequence
    for (const generated of yield* under(command)) {
      yield* expectWitness(generated)
      model = yield* drain(model, generated)
    }
  }

  const streams = Recording.streams(model)
  const pullers = new Map<string, Effect.Effect<ReadonlyArray<ViewMessage>, never>>()
  /** Elements a Subscription produced when it was opened, dispatched later where the archive says they arrived. */
  const held = new Map<string, ReadonlyArray<ViewMessage>>()
  /** A stream that yields one Message from one call (`runs.list`): it delivers where its call is recorded. */
  const oneShot = new Set(['runs.list'])

  // The archive's record order is the whole contract here: batching it would reorder the deliveries.
  // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the recording defines the order
  for (const record of records) {
    // The scheduler's clock only refuses a backward offset (`ReplayOutOfOrder`), which is a divergence in a recording.
    yield* clock.advanceTo(record.offsetNanos).pipe(
      Effect.mapError(() =>
        divergent({
          kind: 'mismatch',
          seq: record.seq,
          path: 'offsetNanos',
          expected: 'a virtual clock that moves forward',
          actual: 'an offset before the record before it',
        }),
      ),
    )
    if (isUnsupported(record)) {
      unsupported.push(`${record.kind}:${record.seq}`)
      continue
    }
    if (record.kind === 'ui-input') {
      const message = yield* decodeInput(record)
      model = yield* drain(model, message)
      markers.push({ seq: record.seq, tag: message._tag, model })
      continue
    }
    if (record.kind === 'call') {
      const entry = streams.find(candidate => candidate.operation === record.operation)
      if (entry === undefined) continue
      // Subscribing claims the call here, where the archive recorded it; its first element waits for its own record.
      const pull = (yield* Stream.provide(entry.stream, kernel).pipe(Stream.toPull)).pipe(
        Effect.catchIf(Cause.isDone, () => Effect.succeed<ReadonlyArray<ViewMessage>>([])),
      )
      pullers.set(record.call, pull)
      if (oneShot.has(record.operation)) {
        for (const message of yield* pull) {
          yield* expectWitness(message)
          model = yield* drain(model, message)
        }
        continue
      }
      held.set(record.call, yield* pull)
      continue
    }
    if (record.kind !== 'item' && record.kind !== 'end' && record.kind !== 'cancel') continue
    const pull = pullers.get(record.call)
    if (pull === undefined)
      return yield* divergent({
        kind: 'unexpected',
        seq: record.seq,
        path: 'call',
        expected: 'a stream this pilot subscribed to',
        actual: record.call,
      })
    // An element subscribed at the call is dispatched where its delivery record sits, so interleaving is the archive's.
    const waiting = held.get(record.call) ?? []
    held.delete(record.call)
    for (const message of waiting.length === 0 ? yield* pull : waiting) {
      yield* expectWitness(message)
      model = yield* drain(model, message)
    }
  }

  if (until === Number.POSITIVE_INFINITY && witnessAt !== witnesses.length) {
    const missing = witnesses[witnessAt]
    if (missing !== undefined)
      return yield* divergent({
        kind: 'missing',
        seq: missing.seq,
        path: 'witness.message',
        expected: missing.message,
        actual: 'nothing was generated',
      })
  }

  return { manifest: input.manifest, model, markers, produced, unsupported }
})

/**
 * Reads an archive and returns its forward fold. Every `run` starts from a clean view and a fresh connection, so seeking
 * back is a re-fold with no live effect to reverse (`run(seq)` equals the marker a full run recorded at that seq).
 */
export const threadReplay = Effect.fn('thread replay')(function* (
  options: ReplayThreadOptions,
): Effect.fn.Return<ThreadReplay, ReplayMalformed | ReplayUnsupported | ReplayViewDivergence> {
  const lines = yield* Codec.decodeArchive(options.archive)
  const manifest = Archive.manifestOf(lines)
  if (manifest === undefined) return yield* divergent({ kind: 'missing', path: 'manifest', expected: 'a manifest line', actual: 'none' })
  const records = Archive.recordsOf(lines)
  const thread = options.thread ?? threadOf(records)
  if (thread === undefined)
    return yield* divergent({
      kind: 'missing',
      path: 'thread',
      expected: 'a recorded call naming its thread',
      actual: 'none',
    })

  const participant = options.participant ?? replayParticipant
  return {
    manifest,
    records,
    thread,
    run: (until?: number) =>
      Effect.scoped(
        play({
          records,
          manifest,
          operations: options.operations,
          participant,
          thread,
          until: until ?? Number.POSITIVE_INFINITY,
        }),
      ),
  }
})
