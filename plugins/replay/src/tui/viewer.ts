import type { TuiColorDepth, LentTuiLoop } from '@notrecode/cli-plugin/tui'
import type { AnyOperation } from '@notrecode/kernel/operation'
import { ReplayMalformed, type ReplayUnsupported } from '@notrecode/replay'
import { Effect, Queue, Stream } from 'effect'
import * as Terminal from 'effect/Terminal'
import type { TuiReplayDivergence } from './divergence.ts'
import { tuiReplay, type TuiReplayRun } from './player.ts'

/**
 * A `.notrereplay` opened the way a person opens a recording: the TUI's own frames, drawn in full screen, with the
 * controls an offline player can offer — play/pause, one frame at a time, jump to the first or last frame, quit. The
 * frames come from `player.ts`, which folds the archive through the real loop, so what the viewer shows is what the
 * session drew, not a reconstruction. Nothing here calls a kernel: `tuiReplay` serves every answer from the archive.
 */

/** What the viewer offers: one control per key, so a test drives it the way a terminal does. */
export const viewerControls = {
  play: 'space',
  next: 'right',
  previous: 'left',
  first: 'home',
  last: 'end',
  quit: 'q',
} as const

type Signal = 'next' | 'previous' | 'first' | 'last' | 'toggle' | 'quit'

export interface TuiReplayViewerOptions {
  /** The archive's text (`.notrereplay`), as read from disk. */
  readonly archive: string
  /** What the session is called in the terminal title and the exit line: the path a person opened. */
  readonly name: string
  /** The TUI loop the recording folds through, and whose input decoder and screen bytes the player uses. */
  readonly loop: LentTuiLoop
  readonly color: TuiColorDepth
  /** The operation contracts the recorded calls decode through: the replay plugin's list of what a TUI session calls. */
  readonly operations: ReadonlyArray<AnyOperation>
  /** How long one frame stays on screen while playing. */
  readonly frameMillis?: number
}

export interface TuiReplayViewer {
  /** The run the frames came from: what a scripted session prints or checks after the viewer closes. */
  readonly run: TuiReplayRun
  /** The frames the player drew, in order. */
  readonly frames: TuiReplayRun['frames']
}

const signalOf = (key: { readonly id: string; readonly text: string }): Signal | undefined => {
  if (key.id === 'char') {
    if (key.text === ' ') return 'toggle'
    if (key.text === 'q') return 'quit'
    return undefined
  }
  if (key.id === 'space') return 'toggle'
  if (key.id === 'q') return 'quit'
  if (key.id === 'right') return 'next'
  if (key.id === 'left') return 'previous'
  if (key.id === 'home') return 'first'
  if (key.id === 'end') return 'last'
  if (key.id === 'escape' || key.id === 'ctrl+c') return 'quit'
  return undefined
}

/** The title a terminal shows for the player: the file, the frame, and the keys — never absent, so a recording cannot be
 * mistaken for a live session in a terminal tab either. */
const titleOf = (options: { readonly name: string; readonly index: number; readonly total: number }) =>
  `\u001b]0; replay ${options.name} — frame ${options.index + 1}/${options.total} · space play/pause · ← → step · q quit\u0007`

/**
 * Opens an archive in the TUI player and returns once the person quits. The first frame is drawn paused, so a short
 * recording is read at its own pace; `space` plays it at `frameMillis` per frame, the arrows step, `home`/`end` jump.
 */
/** Why opening an archive can fail: a file that does not decode, a build that cannot read it, a recording the fold
 * disagrees with, or an export that captured nothing. Every one of them is shown to the person; none is retried against
 * a live kernel. */
export type TuiReplayFailure = TuiReplayDivergence | ReplayMalformed | ReplayUnsupported

/** An archive with no record after its manifest: the session was stopped before it drew anything, so there is no frame
 * to play. It is the export going wrong, not a defect in this build, and the hint names the one thing to do about it. */
const nothingToPlay = (name: string) =>
  new ReplayMalformed({
    line: 0,
    reason: `${name} holds no record at all, so there is no frame to draw`,
    hint: `${name} holds nothing to play. Record the session again, let it draw a frame before you stop it, then export it.`,
  })

export const openTuiReplay = (options: TuiReplayViewerOptions): Effect.Effect<TuiReplayViewer, TuiReplayFailure, Terminal.Terminal> =>
  Effect.scoped(
    Effect.gen(function* () {
      const replay = yield* tuiReplay({ archive: options.archive, loop: options.loop, operations: options.operations, color: options.color })
      // A fold of any record draws at least one frame, so the empty case belongs to the archive: nothing to play is a
      // malformed export, never a defect a caller cannot catch.
      if (replay.records.length === 0) return yield* Effect.fail(nothingToPlay(options.name))
      const run = yield* replay.run()
      const frames = run.frames
      const terminal = yield* Terminal.Terminal
      const frameMillis = options.frameMillis ?? 500
      /** The frame the terminal shows now: -1 before the first paint, so the first one is always a full paint. */
      let painted = -1
      const title = (index: number) => terminal.display(titleOf({ name: options.name, index, total: frames.length })).pipe(Effect.ignore)
      /** Draws `target`, replaying from the first frame when the terminal has to go back: a frame's bytes are a diff
       * against the one before it, so stepping backwards a repaint from the recording's own first frame. */
      const paint = (target: number) =>
        Effect.gen(function* () {
          if (target === painted) return
          if (target < painted) {
            yield* terminal.display('\u001b[H\u001b[2J').pipe(Effect.ignore)
            painted = -1
          }
          for (let index = painted + 1; index <= target; index += 1) {
            const frame = frames[index]
            if (frame === undefined) continue
            yield* terminal.display(frame.bytes).pipe(Effect.ignore)
          }
          painted = target
          yield* title(target)
        })

      yield* Effect.acquireRelease(terminal.display(options.loop.enterScreen({ mouse: false })).pipe(Effect.ignore), () =>
        terminal.display(options.loop.exitScreen({ mouse: false })).pipe(Effect.ignore),
      )
      yield* paint(0)

      const signals = yield* Queue.unbounded<Signal>()
      const input = yield* terminal.readInput
      const decode = options.loop.inputDecoder()
      yield* Stream.fromQueue(input).pipe(
        Stream.runForEach(entry =>
          Effect.forEach(
            decode(entry),
            event => {
              if (event._tag !== 'Key' || event.key === undefined) return Effect.void
              const signal = signalOf(event.key)
              return signal === undefined ? Effect.void : Queue.offer(signals, signal).pipe(Effect.asVoid)
            },
            { discard: true },
          ),
        ),
        // The input can end — a script piped its keys in, or the terminal closed. `signals` is FIFO, so a step queued
        // before the end still paints its frame, and the `quit` after it leaves the loop and restores the screen.
        Effect.andThen(Queue.offer(signals, 'quit')),
        Effect.forkScoped,
      )

      let index = 0
      let playing = false
      while (true) {
        const signal = playing
          ? yield* Effect.raceFirst(Queue.take(signals), Effect.sleep(frameMillis).pipe(Effect.as('tick' as const)))
          : yield* Queue.take(signals)
        if (signal === 'quit') break
        if (signal === 'toggle') {
          playing = !playing
          continue
        }
        if (signal === 'tick') {
          if (index >= frames.length - 1) {
            playing = false
            continue
          }
          index += 1
          yield* paint(index)
          continue
        }
        if (signal === 'next') index = Math.min(index + 1, frames.length - 1)
        if (signal === 'previous') index = Math.max(index - 1, 0)
        if (signal === 'first') index = 0
        if (signal === 'last') index = frames.length - 1
        playing = false
        yield* paint(index)
      }

      return { run, frames }
    }),
  )
