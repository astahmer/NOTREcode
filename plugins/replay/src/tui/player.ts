import type { TuiColorDepth, LentTuiLoop, TuiLoopMessage } from '@notrecode/cli-plugin/tui'
import type { Participant } from '@notrecode/kernel/invocation'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { Archive, Codec, type ReplayMalformed, type ReplayManifest, type ReplayRecord, type ReplayUnsupported, VirtualTime } from '@notrecode/replay'
import { Cause, Effect, Option, Ref, Schema, type Scope, Stream } from 'effect'
import { archiveConnection, type EndedCall } from './archive-connection.ts'
import { diverged, ReplayDefect, TuiReplayDivergence } from './divergence.ts'
import { makeFramePainter, type TuiFrame } from './frames.ts'
import { InjectedMessage } from './messages.ts'

/**
 * Plays a `.notrereplay` through the TUI's real loop, lent as data (`LentTuiLoop`, `@notrecode/cli-plugin/tui`): `step` (the
 * update, with the mouse resolved against the frame the user saw), `view`, the painter, the commands and the
 * subscriptions — the loop's own code, folded over the archive's records. Every answer comes from the recording (`archive-connection.ts`), so nothing here can reach a
 * kernel, a socket, a process, the clipboard or a file, and a missing, extra, reordered or different value stops the
 * fold with the seq and the field path instead of falling back to a live read (plan 3.1.2).
 *
 * Why a fold rather than the TUI runtime's queue: the runtime drains whatever arrived per frame, so two live runs batch
 * differently under load. The archive already holds the only order that matters — the recorder's — so folding its
 * records makes the frames and the command transcript reproducible, which is what a fixture can assert. The recorder
 * (`recorder.ts`) wraps the real runtime with the same seams, and its frames are what this fold has to reach.
 *
 * Scope, stated rather than assumed: a recorded input is a decoded one (the byte decoders have their own tests and are
 * not replayed), a `Poll` view that ticks on a timer is not part of the pilot, and a plugin generation is live-only. The
 * pilot covers keys, synthetic pastes, clicks against the last frame, resizes, overlapping replies, cancellation and the
 * subscriptions a thread opens.
 */

/**
 * The operation behind a subscription the loop opens, so a recorded call can be matched to the view that wanted it. A
 * `Poll` ticks on a timer and a replay's clock only moves with the recording's records, and a `Generations` stream is
 * live state a recording does not carry: neither is part of a replay.
 */
const operationOfTag = new Map([
  ['Threads', 'threads.watch'],
  ['Messages', 'messages.watch'],
  ['AgentEvents', 'agent.events'],
  ['Run', 'runs.watch'],
])

/**
 * One subscription the fold has open: its puller, and whether the model stopped wanting it — a dropped subscription
 * keeps delivering until the recording's own `cancel` lands.
 */
interface OpenSubscription {
  readonly key: string
  readonly pull: Effect.Effect<ReadonlyArray<TuiLoopMessage>, Cause.Done<void>, Scope.Scope>
  dropped: boolean
}

/**
 * A command the model emitted whose answer the recording holds later: a Ctrl+C asks to interrupt, and the archive
 * answers that call after the frame the user saw. It runs where its answer sits, never at the input that asked.
 */
interface StagedCommand {
  readonly command: unknown
  readonly emitted: Array<TuiLoopMessage>
}

type ReplayError = TuiReplayDivergence | ReplayMalformed | ReplayUnsupported

export interface TuiReplayRun {
  readonly manifest: ReplayManifest
  /** The model after the last record the run read: the loop's own value, opaque here. */
  readonly model: unknown
  /** One frame per user-visible boundary: before each recorded input, and once after the last record. */
  readonly frames: ReadonlyArray<TuiFrame>
  /** Every command the model produced, in order: the transcript two runs — and a seek — must share. */
  readonly transcript: ReadonlyArray<string>
  /** Every message an operation or a subscription answered: the archive's witnesses must name exactly these. */
  readonly produced: ReadonlyArray<string>
  /** The frame boundaries the archive declared and the fold reached. */
  readonly boundaries: number
  /** Subscriptions the run left open: a recording that stopped mid-session has them, and so does its replay. */
  readonly open: ReadonlyArray<string>
  /**
   * Where the recording ran out: a session stops when the user does, so the last unary call it holds may have no answer.
   * The fold plays up to that call and says so, instead of claiming a drift the recording never had.
   */
  readonly endedAt: Option.Option<EndedCall>
}

export interface TuiReplayOptions {
  /** The exported NDJSON of a `.notrereplay` v1 archive. */
  readonly archive: string
  /** The TUI loop the archive folds through. */
  readonly loop: LentTuiLoop
  /** The operation contracts this build has, for the recorded calls to be decoded through. */
  readonly operations: ReadonlyArray<AnyOperation>
  readonly participant?: Participant
  /** The frame painter's color depth: a recording declares cells and bytes, and bytes are compared per depth. */
  readonly color?: TuiColorDepth
}

export interface TuiReplay {
  readonly manifest: ReplayManifest
  readonly records: ReadonlyArray<ReplayRecord>
  /**
   * Folds the records up to `until` from a clean model: seeking back is a re-fold, never a reverse of a live effect. A
   * prefix ends where the cut is — a call the prefix does not hold is reported in `endedAt`, never as a drift.
   */
  readonly run: (until?: number) => Effect.Effect<TuiReplayRun, ReplayError, Scope.Scope>
}

/** The archive's participant: a capture carries no identity, so a replay is a viewer. */
const replayViewer: Participant = { id: 'replay', kind: 'human' }

const play = Effect.fn('replay play')(function* (input: {
  /** The records this run folds: a seek hands it the prefix, and a whole run every record. */
  readonly records: ReadonlyArray<ReplayRecord>
  /** The whole archive, cut or not: which record declared a delivery does not depend on where the user seeked. */
  readonly tape: ReadonlyArray<ReplayRecord>
  readonly manifest: ReplayManifest
  readonly operations: ReadonlyArray<AnyOperation>
  readonly participant: Participant
  readonly loop: LentTuiLoop
  readonly color: TuiColorDepth
  readonly until: number
}): Effect.fn.Return<TuiReplayRun, ReplayError, Scope.Scope> {
  const found = yield* Ref.make<Option.Option<TuiReplayDivergence>>(Option.none())
  const archive = yield* archiveConnection({
    records: input.records,
    tape: input.tape,
    operations: input.operations,
    participant: input.participant,
    prefix: input.until !== Number.POSITIVE_INFINITY,
    // A Command turns an error into a `Failed` message, which is right live and wrong here: the fold stops at the record.
    divergence: divergence => Ref.update(found, current => (Option.isSome(current) ? current : Option.some(divergence))),
  })
  const cli = archive.connection
  const clock = yield* VirtualTime.clock({
    wallOriginMillis: input.manifest.wallOriginMillis,
    monotonicOriginNanos: input.manifest.monotonicOriginNanos,
  })
  const loop = input.loop
  const painter = makeFramePainter({ loop, depth: input.color })
  /** The answered messages the recording holds, by tag: a run must produce each of them exactly once, in any order. */
  const remainingWitnesses = input.records.filter(record => record.kind === 'witness')
  let model = loop.initial({ width: 80, height: 24 })
  let hits = loop.view(model).hits
  let boundaries = 0
  const frames: Array<TuiFrame> = []
  const produced: Array<string> = []
  const transcript: Array<string> = []
  const opened = new Map<string, OpenSubscription>()
  /** Messages a pull read before their record, by the seq of the record that declared them: dispatched where they sit. */
  const parked = new Map<number, Array<TuiLoopMessage>>()
  /** The item records each call delivers, in tape order: a pull's answer belongs to the last one it read. */
  const deliveries = new Map<string, ReadonlyArray<number>>()
  /** How many of a call's deliveries the fold has read: the next pull reads on from there. */
  const reads = new Map<string, number>()
  /** Commands the model asked for that the recording answers later, in the order the model asked for them. */
  const staged: Array<StagedCommand> = []
  /** Answers a staged command emitted, waiting for the witness record that declared them. */
  const held: Array<TuiLoopMessage> = []
  /** Subscriptions the recording ended by key: the runtime keeps their finished fiber, so the fold keeps the key too. */
  const finished = new Map<string, string>()
  /** Calls whose stream this fold stopped reading: their stop record is expected, not a surprise. */
  const retired = new Set<string>()
  const isWhole = input.until === Number.POSITIVE_INFINITY
  /** Where the recording stopped answering: set once the fold reaches a call the archive holds no answer for. */
  let endedAt: Option.Option<EndedCall> = Option.none()
  /** The ended call a seek's cut caused on a stream: the cut left its next delivery out, not the session's end. */
  let cutStream: Option.Option<EndedCall> = Option.none()

  /** Stops the fold where the recording stopped: everything from here on belongs to a session nobody recorded. */
  const haltIfEnded = (): Effect.Effect<boolean> =>
    Effect.gen(function* () {
      if (Option.isSome(endedAt)) return true
      const reached = yield* archive.ended

      if (Option.isNone(reached)) return false
      // A stream the cut ended is not a session that ended: the prefix holds every record up to the cut, so they fold.
      if (Option.isSome(cutStream) && cutStream.value.seq === reached.value.seq && cutStream.value.operation === reached.value.operation) return false
      endedAt = reached
      return true
    })

  const failIfDiverged = (): Effect.Effect<void, TuiReplayDivergence> =>
    Effect.gen(function* () {
      const divergence = yield* Ref.get(found)
      if (Option.isSome(divergence)) return yield* Effect.fail(divergence.value)
    })

  const draw = (): Effect.Effect<void> =>
    Effect.suspend(() => {
      const seen = loop.view(model)
      hits = seen.hits
      return Effect.map(painter.paint(seen.drawn), capture => void frames.push(capture))
    })

  /**
   * An answered message is checked against the recording once and folded in. Witnesses are matched by tag rather than
   * by position: the runtime forks a command per message, so two independent answers can complete in either order
   * between two recordings of the same session. Every recorded answer still has to be produced exactly once, and an
   * answer the recording does not hold is the divergence the pilot must catch.
   */
  const expectWitness = (msg: TuiLoopMessage): Effect.Effect<void, TuiReplayDivergence> =>
    Effect.gen(function* () {
      // A lease is live state, like a generation: the replay answers one itself and the recording declares none.
      if (msg._tag === 'Paired' || msg._tag === 'PairEnded') return
      // The sharing mode and the shared slash aliases are read again after each generation, and a replay has none: the
      // first read folds in, uncounted.
      if (msg._tag === 'SharingRead' || msg._tag === 'AliasesLoaded') return
      // A comment's text module is code this build loads itself, not an answer: recordings hold none.
      if (msg._tag === 'CommentLoaded') return
      produced.push(msg._tag)
      const at = remainingWitnesses.findIndex(witness => witness.kind === 'witness' && witness.message === msg._tag)
      if (at === -1)
        return yield* Effect.fail(
          diverged({ kind: 'extra', operation: msg._tag, path: 'witness', expected: 'a message the recording answered', actual: msg._tag }),
        )
      remainingWitnesses.splice(at, 1)
    })

  const runCommandOf = (command: Parameters<LentTuiLoop['commandName']>[0]): Effect.Effect<void, ReplayError, Scope.Scope> =>
    Effect.gen(function* () {
      if (yield* haltIfEnded()) return
      transcript.push(loop.commandName(command))
      // The interrupt is the one command the recording answers after the frame the user saw: it runs where its
      // recorded answer sits, so the screen keeps the state the session had while it was in flight.
      if (loop.isInterrupt(command)) {
        staged.push({ command, emitted: [] })
        return
      }
      const emitted: Array<TuiLoopMessage> = []
      const pendingBefore = (yield* archive.pending).size
      yield* loop.runCommand(cli, command, msg => Effect.sync(() => void emitted.push(msg)))
      // The call had no recorded answer, so its `Failed` message is where the replay stops, not a witness it must match.
      if (yield* haltIfEnded()) return
      // Still in flight when the session ended: live, it emitted nothing the recording saw, and the session went on.
      if ((yield* archive.pending).size > pendingBefore) return
      yield* failIfDiverged()
      for (const msg of emitted) yield* dispatch(msg, true)
    })

  /** The operation a recorded answer belongs to: the tape names it on the call, never on the answer. */
  const operationOfCall = (call: string): string | undefined => {
    const found = input.records.find(record => record.kind === 'call' && record.call === call)
    return found?.kind === 'call' ? found.operation : undefined
  }

  /**
   * Runs the staged command the recording answered here. A call is matched by the record it belongs to, so the answer
   * drives the fold at its own seq — a Notice the recording never held would have nothing to run against.
   */
  const answerStaged = (call: string): Effect.Effect<void, ReplayError, Scope.Scope> =>
    Effect.gen(function* () {
      const [entry] = staged
      if (entry === undefined) return
      if (operationOfCall(call) !== 'agent.interrupt') return
      if ((yield* archive.claimed).has(call)) return
      staged.shift()
      yield* loop.runCommand(cli, entry.command, msg => Effect.sync(() => void entry.emitted.push(msg)))
      if (yield* haltIfEnded()) return
      yield* failIfDiverged()
      held.push(...entry.emitted)
      entry.emitted.length = 0
    })

  /** The item records this run has not read yet, by seq: a pull's own progress, as the archive counts it. */
  const unreadSeqs = (): Effect.Effect<ReadonlySet<number>> => Effect.map(archive.unreadItems, items => new Set(items.map(record => record.seq)))

  /** The item records a call delivers, in tape order. Read from the whole archive: a seek never moves a delivery. */
  const deliveriesOf = (call: string): ReadonlyArray<number> => {
    const known = deliveries.get(call)
    if (known !== undefined) return known
    const seqs = input.tape.flatMap(record => (record.kind === 'item' && record.call === call ? [record.seq] : []))
    deliveries.set(call, seqs)
    return seqs
  }

  /** The messages parked at a record, taken once, as the fold reaches that record. */
  const takeParked = (seq: number): ReadonlyArray<TuiLoopMessage> => {
    const found = parked.get(seq) ?? []
    parked.delete(seq)
    return found
  }

  /**
   * Parks the answer a pull just read at the record that declared it. A stream's own code may drop an element (a run's
   * activity is not a lifecycle), so one pull can pass several of a call's deliveries: its answer belongs to the last
   * one it read, and dispatching it anywhere else would show a state the tape had not reached yet. Returns the record
   * the answer belongs to, so the fold reads it back here when that record is the one it is on.
   */
  const parkRead = (call: string, consumed: number, arrived: ReadonlyArray<TuiLoopMessage>): Effect.Effect<number | undefined> =>
    Effect.suspend(() => {
      const already = reads.get(call) ?? 0
      reads.set(call, already + consumed)
      if (arrived.length === 0) return Effect.succeed(undefined)
      const at = deliveriesOf(call)[already + consumed - 1]
      if (at === undefined)
        return Effect.die(
          new ReplayDefect({
            message: `a stream answered no recorded delivery for ${call}: this fold and the archive disagree on what it read`,
            hint: 'Run `notre replay record` again: an archive whose stream deliveries do not line up cannot be replayed as it was.',
          }),
        )
      parked.set(at, [...(parked.get(at) ?? []), ...arrived])
      return Effect.succeed(at)
    })

  /** Opens the subscriptions the model wants and drops the ones it does not, as the runtime does after every batch. */
  const reconcile = (): Effect.Effect<void, ReplayError, Scope.Scope> =>
    Effect.gen(function* () {
      if (yield* haltIfEnded()) return
      const wanted = loop.subscriptions(model)
      const keys = new Set(wanted.map(subscription => loop.subscriptionKey(subscription)))
      // The runtime interrupts a subscription when the model stops wanting it, but the recording keeps the deliveries
      // that were already queued: the fold reads them where they sit and drops the stream at its recorded `cancel`.
      // A subscription the recording ended is not reopened while the model still wants it, because the runtime keeps
      // the finished fiber in its map too; only wanting it again after not wanting it starts a new call.
      for (const key of finished.keys()) if (!keys.has(key)) finished.delete(key)
      for (const entry of opened.values()) if (!keys.has(entry.key)) entry.dropped = true
      // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- a subscription is opened against the recording in the loop own order
      for (const subscription of wanted) {
        const operation = operationOfTag.get(loop.subscriptionTag(subscription))
        if (operation === undefined) continue
        const key = loop.subscriptionKey(subscription)
        if (finished.has(key)) continue
        if ([...opened.values()].some(entry => entry.key === key && !entry.dropped)) continue
        const before = yield* archive.claimed
        const unreadBefore = yield* unreadSeqs()
        const pull = yield* Stream.toPull(loop.subscribe(cli, subscription)).pipe(Effect.result)
        if (pull._tag === 'Failure') {
          yield* failIfDiverged()
          return yield* Effect.fail(diverged({ kind: 'unexpected', operation, path: 'call', expected: `a recorded call for ${operation}`, actual: 'none' }))
        }
        // The first element is read here but dispatched where its record sits, so the tape's order is the one applied.
        // A stream that ended at once reads as an empty first batch, not as a stop.
        const first = yield* pull.success.pipe(Effect.result)
        if (yield* haltIfEnded()) return
        yield* failIfDiverged()
        // The call a subscription made is the one it just claimed: `toPull` only acquires, the stream's own `unwrap`
        // runs on the first pull, so the recorded id is known once that pull returned.
        const after = yield* archive.claimed
        const call = [...after].find(claimedCall => !before.has(claimedCall))
        if (call === undefined)
          return yield* Effect.fail(diverged({ kind: 'unexpected', operation, path: 'call', expected: `a recorded call for ${operation}`, actual: 'none' }))
        const unreadAfter = yield* unreadSeqs()
        yield* parkRead(call, [...unreadBefore].filter(seq => !unreadAfter.has(seq)).length, first._tag === 'Success' ? [...first.success] : [])
        opened.set(call, { key, pull: pull.success, dropped: false })
      }
    })

  /**
   * One message through the loop, at the frame the user was looking at: a click's target comes from `hits`, the regions
   * of the frame this fold last drew, never from a later model (the runtime's own rule).
   */
  const dispatch = (msg: TuiLoopMessage, generated: boolean): Effect.Effect<void, ReplayError, Scope.Scope> =>
    Effect.gen(function* () {
      if (yield* haltIfEnded()) return
      if (generated) yield* expectWitness(msg)
      const next = loop.step(model, msg, hits)
      model = next.model
      for (const command of next.commands) yield* runCommandOf(command)
      yield* failIfDiverged()
    })

  const runFold = Effect.gen(function* () {
    // The runtime forks `Connect` before its first batch; the recording holds its answer where it arrived.
    yield* runCommandOf({ _tag: 'Connect' })

    // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop -- the recording defines the order the fold replays
    for (const record of input.records) {
      // Once the recording ran out of answers, nothing after it belongs to the session the user had.
      if (yield* haltIfEnded()) break
      // The virtual clock only refuses a backward offset, which a recording cannot contain.
      yield* clock.advanceTo(record.offsetNanos).pipe(
        Effect.mapError(() =>
          diverged({
            kind: 'mismatch',
            seq: record.seq,
            path: 'offsetNanos',
            expected: 'a virtual clock that moves forward',
            actual: 'an offset before the record before it',
          }),
        ),
      )
      if (record.kind === 'ui-input') {
        yield* draw()
        const decoded = Schema.decodeUnknownOption(InjectedMessage)(record.input)
        if (Option.isNone(decoded))
          return yield* Effect.fail(
            diverged({ kind: 'mismatch', seq: record.seq, path: 'input', expected: 'a recorded key, paste, click or resize', actual: 'another shape' }),
          )
        yield* dispatch(decoded.value, false)
        continue
      }
      if (record.kind === 'render') {
        boundaries += 1
        // The runtime applies a whole batch, then reconciles what the model now wants and draws one frame, so a render
        // record is where this fold opens and drops subscriptions too: reconciling after every message would open a
        // subscription for a state the loop never saw (the run that ended a message before the next one re-read it).
        yield* reconcile()
        continue
      }
      if (record.kind === 'item') {
        // What a pull read before its record waits for it: the tape's order is the one the model sees, so a delivery
        // the recording declared here is dispatched here and never earlier.
        const here = takeParked(record.seq)
        if (here.length > 0) {
          for (const msg of here) yield* dispatch(msg, true)
          continue
        }
        const entry = opened.get(record.call)
        if (entry === undefined) {
          if (retired.has(record.call)) continue
          return yield* Effect.fail(
            diverged({ kind: 'unexpected', seq: record.seq, path: 'call', expected: 'a subscription this run opened', actual: record.call }),
          )
        }
        const unreadBefore = yield* unreadSeqs()
        // An earlier pull already read this delivery ahead of its record: it was dispatched there, not here.
        if (!unreadBefore.has(record.seq)) continue
        const endedBefore = yield* archive.ended
        const pulled = yield* entry.pull.pipe(Effect.result)
        const endedAfter = yield* archive.ended
        // The seek's cut left this stream no next delivery: it stops here, and the frames the prefix holds still fold.
        // The message the loop turns that cut into is the cut itself, never something the session said.
        if (!isWhole && Option.isNone(endedBefore) && Option.isSome(endedAfter)) {
          finished.set(entry.key, record.call)
          opened.delete(record.call)
          retired.add(record.call)
          cutStream = endedAfter
          continue
        }
        if (pulled._tag === 'Failure') continue
        const unreadAfter = yield* unreadSeqs()
        const read = [...unreadBefore].filter(seq => !unreadAfter.has(seq)).length
        const at = yield* parkRead(record.call, read, [...pulled.success])
        if (at !== record.seq) continue
        for (const msg of takeParked(record.seq)) yield* dispatch(msg, true)
        continue
      }
      if (record.kind === 'end' || record.kind === 'cancel') {
        const entry = opened.get(record.call)
        if (entry !== undefined) finished.set(entry.key, record.call)
        opened.delete(record.call)
        retired.add(record.call)
      }
      // A staged command runs where the recording answered it, never at the input that asked for it.
      if (record.kind === 'result' || record.kind === 'fail') {
        yield* answerStaged(record.call)
        // `call`, `result` and `fail` records are claimed by the call that made them, in `archive-connection.ts`.
        continue
      }
      if (record.kind === 'witness') {
        // An answer a staged command emitted lands at the witness that declared it, and at no earlier frame.
        const at = held.findIndex(msg => msg._tag === record.message)
        if (at === -1) continue
        const [msg] = held.splice(at, 1)
        if (msg !== undefined) yield* dispatch(msg, true)
      }
      // A `call` record is claimed by the call that makes it, in `archive-connection.ts`.
    }

    yield* failIfDiverged()
    // A whole archive must be fully explained: every answered message produced, every call asked for, every item read.
    const whole = isWhole && Option.isNone(endedAt)
    const missing = remainingWitnesses.find(witness => witness.kind === 'witness')
    if (whole && missing !== undefined && missing.kind === 'witness')
      return yield* Effect.fail(
        diverged({ kind: 'missing', seq: missing.seq, operation: 'tui', path: 'witness', expected: missing.message, actual: 'nothing produced it' }),
      )
    const claimed = yield* archive.claimed
    // `sharing.status` and the shared slash alias table are asked once more per generation, which a replay never sees:
    // those reads have no caller here.
    const inputKeyOf = (input: Schema.Json): string | undefined =>
      typeof input === 'object' && input !== null && !Array.isArray(input) && 'key' in input && typeof input.key === 'string'
        ? input.key
        : undefined
    const generationRead = (record: ReplayRecord): boolean =>
      record.kind === 'call' &&
      (record.operation === 'sharing.status' || (record.operation === 'config.resolve' && inputKeyOf(record.input) === 'cli-repl.aliases'))
    const unclaimed = input.records.find(record => !generationRead(record) && record.kind === 'call' && !claimed.has(record.call))
    if (whole && unclaimed !== undefined && unclaimed.kind === 'call')
      return yield* Effect.fail(
        diverged({
          kind: 'missing',
          seq: unclaimed.seq,
          operation: unclaimed.operation,
          path: 'call',
          expected: `a call this run makes to ${unclaimed.operation}`,
          actual: 'nothing asked for it',
        }),
      )
    const [unread] = yield* archive.unreadItems
    if (whole && unread !== undefined && unread.kind === 'item')
      return yield* Effect.fail(
        diverged({ kind: 'missing', seq: unread.seq, operation: 'tui', path: 'item', expected: `the delivery of ${unread.call}`, actual: 'nothing read it' }),
      )
    yield* draw()

    return {
      manifest: input.manifest,
      model,
      frames,
      transcript,
      produced,
      boundaries,
      open: [...opened.values()].filter(entry => !entry.dropped).map(entry => entry.key),
      endedAt,
    }
  })

  return yield* VirtualTime.with({ clock, seed: input.manifest.seed, effect: runFold })
})

/**
 * Reads an archive and returns its forward fold. Every `run` starts from a clean model and a fresh connection, so seeking
 * back is a re-fold whose frames equal the ones a full run drew at that seq — with no live effect to reverse.
 */
export const tuiReplay = Effect.fn('tui replay')(function* (options: TuiReplayOptions): Effect.fn.Return<TuiReplay, ReplayMalformed | ReplayUnsupported> {
  const lines = yield* Codec.decodeArchive(options.archive)
  const manifest = Archive.manifestOf(lines)
  if (manifest === undefined)
    return yield* Effect.die(
      new ReplayDefect({
        message: 'the codec accepted an archive with no manifest: export the session again',
        hint: 'Run `notre replay record` again: an archive without a manifest has nothing to replay.',
      }),
    )

  const records = Archive.recordsOf(lines)
  const participant = options.participant ?? replayViewer
  const color = options.color ?? '256'
  return {
    manifest,
    records,
    run: (until?: number) =>
      Effect.scoped(
        play({
          records: records.filter(record => record.seq <= (until ?? Number.POSITIVE_INFINITY)),
          tape: records,
          manifest,
          operations: options.operations,
          participant,
          loop: options.loop,
          color,
          until: until ?? Number.POSITIVE_INFINITY,
        }),
      ),
  }
})
