import { Duration, Effect, Fiber, Option, Schema, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { ToCompletion } from './command-to-completion.ts'

/**
 * What a command's output reads as once a caller bounds it: the tail of it, with the count of what was dropped, because
 * the end of a failure says why. `decode` takes the chunks a capture already holds; `capture` reads a stream into the
 * same text while keeping at most `maxBytes` in memory. Both answer byte for byte the same.
 */
export interface BoundedOutput {
  readonly decode: (chunks: ReadonlyArray<Uint8Array>) => string
  readonly capture: <E, R>(stream: Stream.Stream<Uint8Array, E, R>) => Effect.Effect<string, E, R>
  /** `capture`, and whether anything was dropped. */
  readonly captureTail: <E, R>(stream: Stream.Stream<Uint8Array, E, R>) => Effect.Effect<{ readonly text: string; readonly truncated: boolean }, E, R>
}

const decoder = new TextDecoder()

/**
 * Bounds one command's output at `maxBytes`: the whole text while it fits, else its last `maxBytes` bytes behind a line
 * naming what was dropped. The cut lands on a byte, and a leading partial character's continuation bytes are skipped,
 * so it is never printed as `U+FFFD`; a replacement character the command printed is kept. `maxBytes` may differ per
 * call (a `jj file list` on a monorepo prints far more paths than a diff does).
 */
export const boundedOutput = (options: { readonly maxBytes: number }): BoundedOutput => {
  /** `kept` is the tail of `droppedBefore + kept.length` bytes that arrived. */
  const report = (kept: Uint8Array, droppedBefore: number): string => {
    const dropped = Math.max(0, droppedBefore + kept.length - options.maxBytes)
    if (dropped === 0) return decoder.decode(kept)
    let start = Math.max(0, kept.length - options.maxBytes)
    // A UTF-8 character is at most 4 bytes: skipping up to 3 continuation bytes lands past the cut's partial one, and
    // stops before anything that starts a character of its own (a printed `U+FFFD` starts with `0xEF`).
    for (let skipped = 0; skipped < 3 && start < kept.length && ((kept[start] ?? 0) & 0xc0) === 0x80; skipped += 1) {
      start += 1
    }
    return `… (${dropped} bytes dropped)\n${decoder.decode(kept.subarray(start))}`
  }

  const concatenate = (chunks: ReadonlyArray<Uint8Array>): Uint8Array => {
    const bytes = new Uint8Array(chunks.reduce((size, chunk) => size + chunk.length, 0))
    let offset = 0
    for (const chunk of chunks) {
      bytes.set(chunk, offset)
      offset += chunk.length
    }
    return bytes
  }

  /** The kept tail of a stream: its chunks, their total size, and how many bytes left the window. */
  interface OutputWindow {
    readonly chunks: ReadonlyArray<Uint8Array>
    readonly size: number
    readonly dropped: number
  }

  const captureTail = <E, R>(stream: Stream.Stream<Uint8Array, E, R>) =>
    Stream.runFold(
      stream,
      (): OutputWindow => ({ chunks: [], size: 0, dropped: 0 }),
      (state, chunk) => {
        const chunks = [...state.chunks, chunk]
        let size = state.size + chunk.length
        let dropped = state.dropped
        // Whole chunks leave, oldest first, while the window still holds `maxBytes`: never a partial one, so the text
        // stays exact. The window keeps at most `maxBytes` plus the last chunk's length.
        while (chunks.length > 1 && size - (chunks[0]?.length ?? 0) >= options.maxBytes) {
          const first = chunks.shift()
          size -= first?.length ?? 0
          dropped += first?.length ?? 0
        }
        return { chunks, size, dropped }
      },
    ).pipe(
      Effect.map(state => {
        const kept = concatenate(state.chunks)
        return { text: report(kept, state.dropped), truncated: state.dropped + kept.length > options.maxBytes }
      }),
    )

  return {
    decode: chunks => report(concatenate(chunks), 0),
    capture: stream => Effect.map(captureTail(stream), tail => tail.text),
    captureTail,
  }
}

/**
 * A command printed more than its caller reads, and the caller needs all of it: the part that was kept would read as a
 * whole answer. It names the program and the limit, never a word of the output, which may be a secret.
 */
// audit-justified error-hint: the message ends with the next step, because most callers pass on the message alone.
export class OutputCut extends Schema.TaggedError<OutputCut>()('OutputCut', {
  subject: Schema.String,
  maxBytes: Schema.Number,
  message: Schema.String,
}) {
  static readonly of = (input: { readonly subject: string; readonly maxBytes: number }) =>
    new OutputCut({
      ...input,
      message: `${input.subject} printed more than the ${input.maxBytes} bytes read from it, so its answer was not used; ask it for less, or run it in a terminal to see all of it`,
    })
}

/** One process run: its exit code (`null` when a signal or the timeout ended it), and the bounded tail of each stream. */
interface CapturedProcess {
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  /** Either stream passed `maxBytes`, so its text starts with what was dropped. */
  readonly truncated: boolean
  /** `stdout` passed `maxBytes`. */
  readonly stdoutCut: boolean
  /** The timeout passed: the process group was killed and the streams hold what it printed until then, or, for a run that `writes`, it goes on and they are empty. */
  readonly timedOut: boolean
}

const leftRunning: CapturedProcess = { exitCode: null, stdout: '', stderr: '', truncated: false, stdoutCut: false, timedOut: true }

interface ProcessRun {
  readonly command: string
  readonly args?: ReadonlyArray<string> | undefined
  readonly cwd?: string | undefined
  readonly env?: Readonly<Record<string, string | undefined>> | undefined
  /** Run `command` through the platform shell; only for a command line a person wrote. */
  readonly shell?: boolean | undefined
  /** Text written to the child's stdin, then closed; omitted leaves stdin ignored. */
  readonly stdin?: string | undefined
  readonly timeout: Duration.Input
  readonly maxBytes: number
  /**
   * The command rewrites a repository's refs: neither the timeout nor a caller that goes away kills it (`ToCompletion`), so
   * `timeout` is only how long the caller waits.
   */
  readonly writes?: boolean | undefined
}

const programOf = (input: ProcessRun) => input.command.split(/\s/u)[0] ?? input.command

/**
 * Runs one program to its end and keeps the end of both streams, for a caller that shows a log or the last lines of a
 * failure and loses nothing by the cut; one that reads a list or a value uses `captureProcess`. Never a terminal prompt
 * (`stdin` is closed after the optional `stdin` text is written, or ignored); past `timeout` the process group gets
 * SIGTERM, then SIGKILL a second later, and the answer says
 * `timedOut` with what it printed until then. A program the platform cannot spawn fails with its `PlatformError`. A command
 * that `writes` a repository is never killed. Long-lived supervised processes do not belong here.
 */
export const captureProcessTail = Effect.fn('process run')(function* (input: ProcessRun) {
  yield* Effect.annotateCurrentSpan({ command: programOf(input) })
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const stdout = boundedOutput({ maxBytes: input.maxBytes })
  const stderr = boundedOutput({ maxBytes: input.maxBytes })
  const run = Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(input.command, [...(input.args ?? [])], {
          cwd: input.cwd,
          env: input.env,
          extendEnv: true,
          shell: input.shell ?? false,
          stdin: input.stdin === undefined ? 'ignore' : { stream: Stream.make(new TextEncoder().encode(input.stdin)), endOnDone: true },
          forceKillAfter: '1 second',
        }),
      )
      const out = yield* Effect.forkScoped(stdout.captureTail(handle.stdout))
      const err = yield* Effect.forkScoped(stderr.captureTail(handle.stderr))
      const exited = yield* handle.exitCode.pipe(
        Effect.map((code): number | null => Number(code)),
        Effect.orElseSucceed(() => null),
        Effect.timeoutOption(input.writes === true ? Duration.infinity : input.timeout),
      )
      if (Option.isNone(exited)) yield* Effect.ignore(handle.kill({ forceKillAfter: '1 second' }))
      const [outTail, errTail] = yield* Effect.all([Fiber.join(out), Fiber.join(err)])

      return {
        exitCode: Option.getOrNull(exited),
        stdout: outTail.text,
        stderr: errTail.text,
        truncated: outTail.truncated || errTail.truncated,
        stdoutCut: outTail.truncated,
        timedOut: Option.isNone(exited),
      } satisfies CapturedProcess
    }),
  )
  const captured = input.writes === true ? Option.getOrElse(yield* ToCompletion.within(run, input.timeout), () => leftRunning) : yield* run
  yield* Effect.annotateCurrentSpan({ exitCode: captured.exitCode ?? (captured.timedOut ? 'timeout' : 'signal') })

  return captured
})

/**
 * Runs one program to its end and answers all it printed: the runner for a caller that reads a list or a value. A stdout
 * longer than `maxBytes` fails with `OutputCut`; a long stderr keeps its end, which says why a command failed. A run past
 * its timeout has no answer to cut, so it says `timedOut`. The rest is `captureProcessTail`.
 */
export const captureProcess = (input: ProcessRun) =>
  Effect.flatMap(captureProcessTail(input), captured =>
    captured.stdoutCut && !captured.timedOut ? Effect.fail(OutputCut.of({ subject: programOf(input), maxBytes: input.maxBytes })) : Effect.succeed(captured),
  )
