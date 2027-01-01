import {
  type Capture,
  type CaptureOutcome,
  type Projector,
  type ReplayLimits,
  replayFormatVersion,
  type ReplayManifest,
  type ReplayProjectors,
  type ReplayWriteFailed,
  Scrub,
  startCapture,
} from '@notrecode/replay'
import type { TuiLoopFrame, TuiLoopMessage } from '@notrecode/cli-plugin/tui'
import { Effect, Option, Ref, SubscriptionRef } from 'effect'
import { recordingConnection } from './connection.ts'
import { ReplayUnsettled } from './divergence.ts'
import { maskFrameText } from '@notrecode/cli-plugin/tui'
import type { TuiFrame } from './frames.ts'
import { isInjected } from './messages.ts'
import type { TuiConnection } from './tui-connection.ts'
import { makeRecordWriter } from './writer.ts'

/**
 * Records a real TUI session into a `.notrereplay`. The live connection is wrapped ({@link recordingConnection}) so every
 * call and answer is written; the loop's two seams say where each message came from — `input` for what the user did,
 * `generated` for what an answer produced — which is exactly the `ui-input` / `witness` split a replay needs, and the
 * frame seam writes one `render` boundary per frame drawn. Nothing about the session changes: same loop, same kernel,
 * same screen.
 *
 * Three things a recording deliberately does not declare: a plugin generation, because the replay connection has no
 * generation stream (a generation is live state, not a recorded answer); the terminal's own lease, for the same reason,
 * so its chip and its messages stay out of the archive; and the cells of a frame, because a payload is never a place for
 * what the session showed — the expected frames live in a fixture next to the archive (plan 3.3.3).
 */

type TuiMessageOrigin = 'input' | 'generated'

export interface TuiRecordingOptions {
  /** The size the session starts at, written first so a replay does not have to guess it (the manifest has no viewport). */
  readonly size: { readonly columns: number; readonly rows: number }
  /** Which operations may record their payloads, and which of their fields: the allowlist a capture writes through. */
  readonly projectors: ReadonlyArray<Projector>
  readonly producer: { readonly name: string; readonly revision?: string; readonly build?: string }
  readonly seed?: number
  readonly limits?: ReplayLimits
}

export interface TuiRecording {
  /** The live connection, wrapped: every call and answer lands in the archive, unchanged for the caller. */
  readonly connection: (live: TuiConnection) => TuiConnection
  readonly onMessage: (msg: TuiLoopMessage, origin: TuiMessageOrigin) => Effect.Effect<void>
  readonly onFrame: (frame: TuiLoopFrame) => Effect.Effect<void>
  /** Every frame the session drew, in order: what a replay's own frames are compared against. */
  readonly frames: Effect.Effect<ReadonlyArray<TuiFrame>>
  /** The archive's bytes, its footer and the gaps that made it incomplete. */
  readonly finish: (options?: { readonly durationMillis?: number }) => Effect.Effect<CaptureOutcome>
  /** The ceiling the capture stopped at, or none. */
  readonly stopped: Effect.Effect<Option.Option<string>>
  readonly gaps: Effect.Effect<ReadonlyArray<{ readonly operation: string; readonly field: string; readonly reason: string }>>
  /** The unary calls still in flight: the recording owns the question "may this session stop here?". */
  readonly pending: Effect.Effect<ReadonlyArray<string>>
  /**
   * Waits until the loop is quiescent — no unary call in flight and nothing recorded for a moment — so an archive ends
   * at a boundary rather than between a message and the call it starts. A wait that never settles fails with
   * `ReplayUnsettled`, saying what it waited for, never a silent pass.
   */
  readonly settled: (options?: { readonly timeoutMs?: number }) => Effect.Effect<void, ReplayUnsettled>
}

/** A wait on the real clock, outside any Effect body: a harness builds its TestClock so nothing advances on its own. */
const after = (milliseconds: number) => new Promise<void>(resolve => setTimeout(resolve, milliseconds))
const realSleep = (milliseconds: number): Effect.Effect<void> => Effect.promise(() => after(milliseconds))

export const startTuiRecording = Effect.fn('tui recording start')(function* (options: TuiRecordingOptions): Effect.fn.Return<TuiRecording, ReplayWriteFailed> {
  const manifest: ReplayManifest = {
    kind: 'manifest',
    formatVersion: replayFormatVersion,
    recordVersion: 1,
    producer: options.producer,
    surface: 'tui',
    // A TUI records the ids its answers carry; nothing in the loop mints one from a clock or a seed.
    idScheme: 'recorded',
    seed: options.seed ?? 0,
    wallOriginMillis: 0,
    monotonicOriginNanos: 0,
    capturePolicy: { version: 1, projectors: [] },
  }
  const projectors: ReplayProjectors = Scrub.projectors(options.projectors)
  const capture: Capture = yield* startCapture({ manifest, projectors }, options.limits)
  const sink = yield* makeRecordWriter({ capture })
  const frames = yield* Ref.make<ReadonlyArray<TuiFrame>>([])
  const inflight = yield* SubscriptionRef.make<ReadonlyArray<string>>([])
  /** A counter of records written: quiescence is "nothing new for a moment", not a fixed delay. */
  const signal = yield* Ref.make(0)
  const ask = (call: string) => SubscriptionRef.update(inflight, calls => [...calls, call])
  const answer = (call: string) => SubscriptionRef.update(inflight, calls => calls.filter(current => current !== call))
  // The size the session starts at is the first thing a replay needs: no manifest field carries a viewport.
  yield* sink.writer.input({ _tag: 'Resized', width: options.size.columns, height: options.size.rows })

  return {
    connection: live =>
      recordingConnection({
        connection: live,
        writer: sink.writer,
        projectors,
        gap: capture.gap,
        nextCall: sink.nextCall,
        onAsked: ask,
        onAnswered: answer,
      }),
    onMessage: (msg, origin) =>
      Effect.gen(function* () {
        yield* Ref.update(signal, beats => beats + 1)
        if (origin === 'input') {
          if (isInjected(msg)) yield* sink.writer.input(msg)
          else yield* capture.gap({ operation: 'tui.input', field: msg._tag, reason: 'not-recordable' })
          return
        }
        // A generation and a terminal lease are live-only: nothing in the archive answers them, so nothing expects them.
        // The sharing mode and the shared slash aliases are read again after each generation: how often a session read
        // them says nothing to a replay.
        if (
          msg._tag === 'Generation' ||
          msg._tag === 'Paired' ||
          msg._tag === 'PairEnded' ||
          msg._tag === 'SharingRead' ||
          msg._tag === 'AliasesLoaded' ||
          msg._tag === 'CommentLoaded'
        )
          return
        yield* sink.writer.witness(msg._tag)
      }),
    onFrame: frame =>
      Effect.gen(function* () {
        yield* Ref.update(signal, beats => beats + 1)
        const index = (yield* Ref.get(frames)).length
        yield* Ref.update(frames, drawn => [...drawn, { index, width: frame.width, height: frame.height, text: maskFrameText(frame.text), bytes: frame.bytes }])
        yield* sink.writer.render(index)
      }),
    frames: Ref.get(frames),
    finish: finishOptions => capture.finish(finishOptions),
    stopped: sink.stopped,
    gaps: Effect.map(capture.gaps, gaps => [...gaps]),
    pending: SubscriptionRef.get(inflight),
    settled: settleOptions =>
      Effect.gen(function* () {
        // Quiescence, not speed: the loop is done when nothing is in flight *and* nothing new arrived for a couple of
        // checks — the live loop forks a Command after a batch, so an empty in-flight list alone can be a moment
        // between two batches. A session stopped before then would lose the call its last witness produced.
        const limit = settleOptions?.timeoutMs ?? 5_000
        const step = 20
        let waited = 0
        let quiet = 0
        let beats = yield* Ref.get(signal)
        while (waited < limit) {
          yield* realSleep(step)
          waited += step
          const calls = yield* SubscriptionRef.get(inflight)
          const now = yield* Ref.get(signal)
          if (calls.length === 0 && now === beats) {
            quiet += 1
            if (quiet >= 2) return
          } else quiet = 0
          beats = now
        }
        const calls = yield* SubscriptionRef.get(inflight)
        return yield* Effect.fail(
          new ReplayUnsettled({
            message: `the session never settled after ${limit} ms: ${calls.length === 0 ? 'records kept arriving' : `still in flight: ${calls.join(', ')}`}`,
            hint: 'Stop the session, then export it again: an archive written between a message and the call it starts replays to a different last frame.',
          }),
        )
      }),
  }
})
