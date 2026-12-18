import { type FleetExecInput, fleetExec } from '../../plugins/fleet/src/index.ts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { Deferred, Duration, Effect, Schema, Stream } from 'effect'
import { hasSummaryLine, redIdOfLine, shardBusyMarker, shardStartedMarker, type ShardTranscript } from './shards.ts'

export class RemoteTestFailure extends Schema.TaggedError<RemoteTestFailure>()('RemoteTestFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** Enough context to read a failure in the merged report, far short of a whole suite log. */
const transcriptTail = 16_384
const transcriptLines = 12

const tailLines = (text: string) =>
  text
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-transcriptLines)
    .map(line => line.slice(0, 240))

const appliedLine = (applied: { readonly changed: number; readonly conflicts: ReadonlyArray<string>; readonly truncated: boolean }) =>
  [
    `[remote] wrote ${String(applied.changed)} file${applied.changed === 1 ? '' : 's'} the shard changed back into this workspace`,
    ...(applied.truncated ? [' (cut at the size cap: run the rest again)'] : []),
    ...(applied.conflicts.length === 0 ? [] : [`; left ${applied.conflicts.join(', ')} as they were: this workspace changed them meanwhile`]),
    '\n',
  ].join('')

/** Emits complete lines from a chunked stream; the caller flushes a partial tail when the stream ends. */
const lineScanner = (onLine: (line: string) => void) => {
  let pending = ''
  return {
    feed: (text: string) => {
      pending += text
      const cut = pending.lastIndexOf('\n')
      if (cut === -1) return
      const complete = pending.slice(0, cut).split('\n')
      pending = pending.slice(cut + 1)
      for (const line of complete) onLine(line)
    },
    flush: () => {
      if (pending === '') return
      onLine(pending)
      pending = ''
    },
  }
}

export const runOnWorker = Effect.fn('remote tests stream')(function* <E, R>(input: {
  readonly kernel: KernelShape
  readonly command: FleetExecInput
  readonly stdout: (text: string) => Effect.Effect<void, E, R>
  readonly stderr: (text: string) => Effect.Effect<void, E, R>
  /**
   * How long the shard may run once `worker.sh` says it started. The clock starts at that line, not when the run was
   * queued: a shard that waits behind another run on its host must not spend its wall waiting (2026-12-14). Unset means
   * no wall here; the `worker.sh` side then answers only to the command's own timeout.
   */
  readonly wallMs?: number | undefined
}) {
  let stdout = ''
  let stderr = ''
  let hasSummary = false
  let busy = false
  const reds = new Set<string>()
  const scan = lineScanner(line => {
    if (hasSummaryLine(line)) hasSummary = true
    const red = redIdOfLine(line)
    if (red !== undefined) reds.add(red)
  })
  const scanner = {
    feed: (text: string) => {
      if (text.includes(shardBusyMarker)) busy = true
      scan.feed(text)
    },
    flush: () => scan.flush(),
  }
  // `worker.sh` writes the marker once it holds its slot lock: the wall starts there, never at the queue.
  const started = yield* Deferred.make<void>()
  const frames = input.kernel.stream(fleetExec, input.command).pipe(
    Stream.tap(event => {
      if (event._tag === 'Stdout') {
        stdout = (stdout + event.text).slice(-transcriptTail)
        scanner.feed(event.text)
        return input.stdout(event.text)
      }
      if (event._tag === 'Stderr') {
        stderr = (stderr + event.text).slice(-transcriptTail)
        scanner.feed(event.text)
        if (event.text.includes(shardStartedMarker)) return Deferred.succeed(started, undefined).pipe(Effect.andThen(input.stderr(event.text)), Effect.asVoid)
        return input.stderr(event.text)
      }
      // What the shard rewrote (a `NOTRECODE_SCREENSHOTS=1` recording) is already back in this workspace: say so.
      if (event._tag === 'Applied' && (event.changed > 0 || event.conflicts.length > 0)) return input.stderr(appliedLine(event))
      return Effect.void
    }),
  )
  const ahead =
    input.wallMs === undefined
      ? undefined
      : Effect.gen(function* () {
          yield* Deferred.await(started)
          yield* Effect.sleep(Duration.millis(input.wallMs ?? 0))

          return 'timedOut' as const
        })
  const exit = yield* ahead === undefined
    ? frames.pipe(
        Stream.filter(event => event._tag === 'Exited'),
        Stream.runHead,
      )
    : Effect.race(
        frames.pipe(
          Stream.filter(event => event._tag === 'Exited'),
          Stream.runHead,
        ),
        ahead,
      )
  scanner.flush()
  const transcript: ShardTranscript = { stdout: tailLines(stdout), stderr: tailLines(stderr) }
  if (exit === 'timedOut')
    return {
      exitCode: 1,
      worker: input.command.workerId,
      timedOut: true,
      transcript,
      reds: [...reds].sort(),
      hasSummary,
      busy: false,
      summary: [
        ...transcript.stderr,
        ...transcript.stdout,
        `the shard ran past its ${String(Math.round((input.wallMs ?? 0) / 1000))}s wall after it started`,
      ].slice(-5),
    }
  if (exit._tag === 'None')
    return yield* new RemoteTestFailure({ message: 'worker ended the stream without an exit status', hint: 'Retry; if it repeats, check the worker stream.' })

  const status = exit.value
  return {
    exitCode: status.exitCode ?? (status.timedOut ? 124 : 1),
    worker: status.ranOn,
    timedOut: status.timedOut,
    transcript,
    reds: [...reds].sort(),
    hasSummary,
    busy: busy || status.exitCode === 75,
    summary: [...transcript.stderr, ...transcript.stdout].slice(-5),
  }
})
