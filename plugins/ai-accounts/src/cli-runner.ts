import { type WireError } from '@notrecode/kernel/errors'
import { Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Deferred, Duration, Effect, Fiber, Option, PlatformError, Queue, Record, Ref, Schema, Stream } from 'effect'
import { ChildProcess, type ChildProcessSpawner } from 'effect/process'
import type { CliOutput, ProfileEnvironment } from './drivers.ts'
import { ShellCommands } from './drivers.ts'

/** Bounded output kept per stream: enough for a status or usage reply, never a whole session or one unbounded line. */
const maxLines = 200
const maxLineBytes = 64 * 1024
const maxCapturedBytes = 1024 * 1024
/**
 * An exchange answers in one line, and a cut answer is no answer: Claude Code's usage reply names the account's sessions
 * too and grew to 95,799 characters on one login (2026-12-24), so its line may be as long as the stream's own bound.
 */
const lineCapOf = (call: Pick<CliCall, 'done'>) => (call.done === undefined ? maxLineBytes : maxCapturedBytes)

/** What one stream kept so far: the line it is in, whether that line went past its cap, and the bytes it emitted. */
interface LineBuffer {
  readonly line: Uint8Array
  readonly truncated: boolean
  readonly captured: number
}

const emptyLineBuffer = (): LineBuffer => ({ line: new Uint8Array(0), truncated: false, captured: 0 })

const concatBytes = (left: Uint8Array, right: Uint8Array) => {
  const merged = new Uint8Array(left.length + right.length)
  merged.set(left)
  merged.set(right, left.length)
  return merged
}

/**
 * Splits child output on newlines without buffering a line past `lineCap` or a stream past `maxCapturedBytes`: a
 * child that writes 144 MB in 2 s with no newline must not grow this process's heap (2026-11-26).
 */
const splitLines =
  (lineCap: number) =>
  (state: LineBuffer, chunk: Uint8Array): readonly [LineBuffer, ReadonlyArray<string>] => {
    const decoder = new TextDecoder()
    const lines: string[] = []
    let line = state.line
    let truncated = state.truncated
    let captured = state.captured
    const emit = () => {
      if (line.length === 0) return
      const room = maxCapturedBytes - captured
      const kept = line.length <= room ? line : line.subarray(0, room)
      if (kept.length === 0) return
      lines.push(decoder.decode(kept))
      captured += kept.length
    }
    let offset = 0
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset)
      const end = newline === -1 ? chunk.length : newline
      if (!truncated) {
        const segment = chunk.subarray(offset, end)
        const room = lineCap - line.length
        line = concatBytes(line, segment.length <= room ? segment : segment.subarray(0, room))
        truncated = segment.length > room
      }
      if (newline === -1) break
      emit()
      line = new Uint8Array(0)
      truncated = false
      offset = newline + 1
    }
    return [{ line, truncated, captured }, lines]
  }

const splitBounded = splitLines(maxLineBytes)

/** The last line of a stream without a trailing newline, cut and capped like every other line. */
const flushBounded = (state: LineBuffer): ReadonlyArray<string> => {
  if (state.line.length === 0) return []
  const room = maxCapturedBytes - state.captured
  const kept = state.line.length <= room ? state.line : state.line.subarray(0, room)
  return kept.length === 0 ? [] : [new TextDecoder().decode(kept)]
}

const frameHeader = /content-length: *(\d+)/iu

/**
 * Splits the messages of a CLI that frames its JSON-RPC as language servers do (`Content-Length: n`, a blank line, then
 * n bytes with no newline after them), so an answer is seen when it arrives and not when the next one starts. The buffer
 * keeps the stream's bounds: a message past `maxCapturedBytes` ends the reading instead of growing the heap.
 */
const splitFramed = (state: LineBuffer, chunk: Uint8Array): readonly [LineBuffer, ReadonlyArray<string>] => {
  if (state.truncated) return [state, []]
  const decoder = new TextDecoder()
  const messages: string[] = []
  let captured = state.captured
  let rest = concatBytes(state.line, chunk)
  while (true) {
    // The header is ASCII, so one character is one byte up to the blank line.
    const blank = rest.findIndex((byte, index) => byte === 13 && rest[index + 1] === 10 && rest[index + 2] === 13 && rest[index + 3] === 10)
    if (blank === -1) break
    const length = Number(frameHeader.exec(decoder.decode(rest.subarray(0, blank)))?.[1] ?? 0)
    const start = blank + 4
    if (captured + length > maxCapturedBytes) return [{ line: new Uint8Array(0), truncated: true, captured }, messages]
    if (rest.length < start + length) break
    if (length > 0) messages.push(decoder.decode(rest.subarray(start, start + length)))
    captured += length
    rest = rest.slice(start + length)
  }
  // Only a message being received may wait here: its header was checked above, so anything longer is not this protocol.
  if (rest.length > maxCapturedBytes + maxLineBytes) return [{ line: new Uint8Array(0), truncated: true, captured }, messages]
  return [{ line: rest, truncated: false, captured }, messages]
}

/** Framed output ends with its last whole message: what is left is a cut one. */
const flushOf = (call: Pick<CliCall, 'framed'>) => (state: LineBuffer) => (call.framed === true ? [] : flushBounded(state))
const splitOf = (call: Pick<CliCall, 'framed' | 'done'>) => (call.framed === true ? splitFramed : splitLines(lineCapOf(call)))

/** One request as the CLI reads it on stdin: a line, or a framed message. */
const wire = (call: Pick<CliCall, 'framed'>, line: string) =>
  call.framed === true ? `Content-Length: ${new TextEncoder().encode(line).length}\r\n\r\n${line}` : `${line}\n`

interface CliCall {
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly environment: ProfileEnvironment
  readonly cwd?: string | undefined
  /** Lines written to stdin, which then stays open until `done` matches or the process exits. */
  readonly stdin?: ReadonlyArray<string> | undefined
  /** `stdin` and stdout carry `Content-Length` framed messages instead of lines; `done` then sees one message at a time. */
  readonly framed?: boolean | undefined
  /** On fleet workers, opt out of EOF after the fixed input when it cancels the protocol exchange. */
  readonly keepStdinOpen?: boolean | undefined
  /** Lines to write back after an output line, for an exchange whose next request needs an answer. Only a CLI here takes it. */
  readonly reply?: ((line: string) => ReadonlyArray<string>) | undefined
  readonly done?: ((line: string) => boolean) | undefined
  readonly timeout: Duration.Input
}

/** Why a CLI could not answer. Messages name the binary and the next step, never its output. */
class CliUnavailable extends Schema.TaggedError<CliUnavailable>()('CliUnavailable', {
  message: Schema.String,
  hint: Schema.String,
  /** The call ran out of its bound instead of answering: a reading can report `unknown` rather than fail the command. */
  timedOut: Schema.optionalKey(Schema.Boolean),
}) {}

export interface CliRunner {
  readonly run: (call: CliCall) => Effect.Effect<CliOutput, CliUnavailable, Kernel>
}

const environmentOf = (environment: ProfileEnvironment): Record.ReadonlyRecord<string, string | undefined> =>
  Record.map(environment, value => value ?? undefined)

const bounded = (lines: Ref.Ref<ReadonlyArray<string>>, line: string) =>
  Ref.update(lines, current => (current.length >= maxLines ? current : [...current, line]))
/** Runs the CLI here: the profile is selected by environment only, the process is killed when the call ends. */
const localRunner = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service']): CliRunner => ({
  run: call =>
    Effect.scoped(
      Effect.gen(function* () {
        const encoder = new TextEncoder()
        const replies = yield* Queue.unbounded<string>()
        // No lines means closed stdin, not an open pipe: a one-reply command that prints once it sees end-of-file would
        // otherwise wait until the probe's bound and read `unknown`. A worker already does this (`stdin: 'ignore'`).
        const stdin =
          call.stdin === undefined || call.stdin.length === 0
            ? ('ignore' as const)
            : {
                stream: Stream.concat(Stream.fromIterable(call.stdin), Stream.fromQueue(replies)).pipe(Stream.map(line => encoder.encode(wire(call, line)))),
                endOnDone: false,
              }
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(call.binary, [...call.args], {
              cwd: call.cwd,
              env: environmentOf(call.environment),
              extendEnv: true,
              stdin,
              stdout: 'pipe',
              stderr: 'pipe',
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              () =>
                new CliUnavailable({
                  message: `could not start ${call.binary}`,
                  hint: `Install ${call.binary} and put it on PATH, or set the plugin's cli.<kind>.binary option to its absolute path.`,
                }),
            ),
          )
        const stdout = yield* Ref.make<ReadonlyArray<string>>([])
        const stderr = yield* Ref.make<ReadonlyArray<string>>([])
        const answered = yield* Deferred.make<void>()
        const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>, into: Ref.Ref<ReadonlyArray<string>>, watch: boolean) =>
          stream.pipe(
            Stream.mapAccum(emptyLineBuffer, watch ? splitOf(call) : splitBounded, { onHalt: watch ? flushOf(call) : flushBounded }),
            Stream.runForEach(line =>
              Effect.gen(function* () {
                yield* bounded(into, line)
                if (!watch) return
                yield* Queue.offerAll(replies, call.reply?.(line) ?? [])
                if (call.done?.(line) === true) yield* Deferred.succeed(answered, undefined)
              }),
            ),
            Effect.catchIf(PlatformError.isPlatformError, () => Effect.void),
          )
        const exited = Effect.all([handle.exitCode, drain(handle.stdout, stdout, true), drain(handle.stderr, stderr, false)], {
          concurrency: 'unbounded',
        }).pipe(
          Effect.map(([code]) => Option.some(Number(code))),
          Effect.catchIf(PlatformError.isPlatformError, () => Effect.succeed(Option.none<number>())),
        )
        const outcome = yield* Effect.raceFirst(
          exited.pipe(Effect.map(code => ({ _tag: 'Exited' as const, code }))),
          Deferred.await(answered).pipe(Effect.as({ _tag: 'Answered' as const })),
        ).pipe(Effect.timeoutOption(call.timeout))
        if (Option.isNone(outcome))
          return yield* new CliUnavailable({
            message: `${call.binary} did not answer within ${Duration.format(Duration.fromInputUnsafe(call.timeout))}`,
            hint: `Run the command by hand in the account's profile to see what it waits for (a first-run prompt, an update), or raise the plugin's probeTimeoutMs option.`,
            timedOut: true,
          })

        return {
          exitCode: outcome.value._tag === 'Exited' ? Option.getOrNull(outcome.value.code) : null,
          stdout: yield* Ref.get(stdout),
          stderr: yield* Ref.get(stderr),
        }
      }),
    ).pipe(Effect.withSpan('account cli run', { attributes: { binary: call.binary, 'args.count': call.args.length } })),
})

/** Runs the login command attached to this process's terminal, so the CLI's own prompts and browser hand-off work. */
const interactive = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], call: Omit<CliCall, 'stdin' | 'done'>) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(call.binary, [...call.args], {
          cwd: call.cwd,
          env: environmentOf(call.environment),
          extendEnv: true,
          stdin: 'inherit',
          stdout: 'inherit',
          stderr: 'inherit',
          forceKillAfter: '1 second',
        }),
      )
      const killGroup = Effect.ignore(handle.kill({ forceKillAfter: '1 second' }))

      return Number(yield* handle.exitCode.pipe(Effect.onInterrupt(() => killGroup)))
    }),
  ).pipe(
    Effect.timeoutOption(call.timeout),
    Effect.mapError(
      () =>
        new CliUnavailable({
          message: `could not run ${call.binary} interactively`,
          hint: `Install ${call.binary}, or use mode: 'instructions' and run the returned command yourself.`,
        }),
    ),
    Effect.withSpan('account cli login', { attributes: { binary: call.binary } }),
  )

const FleetRunReply = Schema.Struct({
  result: Schema.Struct({ exitCode: Schema.NullOr(Schema.Number), stdout: Schema.String, stderr: Schema.String }),
})
const decodeFleetReply = Schema.decodeUnknownEffect(FleetRunReply)

const capturedLines = (text: string) => {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const lines: string[] = []
  let captured = 0
  for (const line of text.split('\n')) {
    if (line === '' || lines.length >= maxLines || captured >= maxCapturedBytes) continue
    const kept = encoder.encode(line).subarray(0, Math.min(maxLineBytes, maxCapturedBytes - captured))
    if (kept.length === 0) continue
    lines.push(decoder.decode(kept))
    captured += kept.length
  }
  return lines
}

/**
 * A one-shot CLI boots its own kernel, where the fleet never loads: the coordinator is hosted by the server profile. So a
 * `ResolutionError` means this process has no fleet, and the fix is to reach the server that has one, not to load a plugin
 * here. Both fleet calls say the same thing, because it is the same missing piece.
 */
const noFleetHint =
  'Worker accounts are reached through the server that hosts the fleet: run the same command with --remote (or --remote-url <serve>). If no server hosts one yet: notre config set fleet.enabled true, then notre serve.'

/**
 * Runs a command on a fleet worker through `fleet.run` (called by id, so the fleet plugin stays optional). One shell
 * command, no stdin: good for status, not for the quota exchanges.
 */
const fleetStatus = (workerId: string, call: CliCall): Effect.Effect<CliOutput, CliUnavailable, Kernel> =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const command = ShellCommands.script({ environment: call.environment, command: [call.binary, ...call.args] })
    const reply = yield* kernel
      .invokeEncoded('fleet.run', { command, workerId, placement: 'remote', timeoutMs: Duration.toMillis(Duration.fromInputUnsafe(call.timeout)) })
      .pipe(
        Participants.asPartOf('ai-accounts'),
        Effect.mapError(
          error =>
            new CliUnavailable({
              message:
                error._tag === 'ResolutionError'
                  ? `this process has no fleet to reach worker ${workerId} (fleet.run is not loaded here)`
                  : `fleet.run on worker ${workerId} failed (${error._tag})`,
              hint:
                error._tag === 'ResolutionError' ? noFleetHint : `Check that worker ${workerId} is connected (fleet.workers) and has ${call.binary} installed.`,
            }),
        ),
      )
    const decoded = yield* decodeFleetReply(reply).pipe(
      Effect.mapError(() => new CliUnavailable({ message: 'fleet.run answered in an unknown shape', hint: 'Update the fleet plugin.' })),
    )

    return { exitCode: decoded.result.exitCode, stdout: capturedLines(decoded.result.stdout), stderr: capturedLines(decoded.result.stderr) }
  }).pipe(Effect.withSpan('account cli remote run', { attributes: { binary: call.binary, worker: workerId } }))

/** One frame of `fleet.exec`, in its JSON shape: a local copy, so ai-accounts calls the operation by id and never imports fleet. */
const FleetExecEvent = Schema.Union([
  Schema.TaggedStruct('Stdout', { text: Schema.String }),
  Schema.TaggedStruct('Stderr', { text: Schema.String }),
  /** The files the program changed, which this caller never wants back: the exchange is a reading. */
  Schema.TaggedStruct('Applied', { changed: Schema.Number, conflicts: Schema.Array(Schema.String), truncated: Schema.Boolean }),
  Schema.TaggedStruct('Exited', {
    exitCode: Schema.NullOr(Schema.Number),
    signal: Schema.NullOr(Schema.String),
    timedOut: Schema.Boolean,
    ranOn: Schema.String,
  }),
])
type FleetExecEvent = typeof FleetExecEvent.Type
const decodeExecEvent = Schema.decodeUnknownEffect(Schema.toCodecJson(FleetExecEvent))

/** An operation's own error, as far as its recovery path needs to be readable: its tag, message and hint. */
const InnerFailure = Schema.Struct({ _tag: Schema.String, message: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) })
const decodeInnerFailure = Schema.decodeUnknownOption(InnerFailure)

/** A by-id call wraps fleet's own error in `OperationFailed`: its message and hint are the ones a person can act on. */
const exchangeFailure = (workerId: string, error: WireError, binary: string): CliUnavailable => {
  if (error._tag === 'ResolutionError')
    return new CliUnavailable({
      message: `this process has no fleet to reach worker ${workerId} (fleet.exec is not loaded here)`,
      hint: noFleetHint,
    })
  const installed = `Check that worker ${workerId} is connected (fleet.workers) and has ${binary} installed.`
  if (error._tag === 'OperationFailed') {
    const inner = decodeInnerFailure(error.error)
    if (inner._tag === 'Some')
      return new CliUnavailable({
        message: `fleet.exec on worker ${workerId} failed: ${inner.value.message ?? inner.value._tag}`,
        hint: inner.value.hint ?? installed,
      })
  }
  return new CliUnavailable({ message: `fleet.exec on worker ${workerId} failed (${error._tag})`, hint: installed })
}

/**
 * Runs one exchange on a fleet worker through `fleet.exec`, streamed by id: the program gets `call.stdin` on its stdin
 * and its output comes back as it is produced, so a stdin-driven reading works the way its driver needs. The stream ends
 * at the first line `call.done` accepts; interrupting it sends `fleet.exec`'s cancel, which kills the program's process
 * group on the worker.
 */
const fleetExchange = (workerId: string, call: CliCall): Effect.Effect<CliOutput, CliUnavailable, Kernel> =>
  Effect.scoped(
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const timeout = Duration.fromInputUnsafe(call.timeout)
      const stdout = yield* Ref.make<ReadonlyArray<string>>([])
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const stdoutBuffer = yield* Ref.make(emptyLineBuffer())
      const stderrBuffer = yield* Ref.make(emptyLineBuffer())
      const answered = yield* Deferred.make<void>()
      const stopped = yield* Ref.make<{ readonly exitCode: number | null; readonly timedOut: boolean } | null>(null)

      const record = (into: Ref.Ref<ReadonlyArray<string>>, watch: boolean, line: string) =>
        Effect.andThen(bounded(into, line), watch && call.done?.(line) === true ? Deferred.succeed(answered, undefined) : Effect.void)

      const feed = (into: Ref.Ref<ReadonlyArray<string>>, buffer: Ref.Ref<LineBuffer>, watch: boolean, text: string) =>
        Effect.gen(function* () {
          const [next, lines] = (watch ? splitOf(call) : splitBounded)(yield* Ref.get(buffer), new TextEncoder().encode(text))
          yield* Ref.set(buffer, next)
          yield* Effect.forEach(lines, line => record(into, watch, line), { discard: true })
        })

      /** A line the CLI left without a newline is still its answer, cut and capped like every other one. */
      const finish = (into: Ref.Ref<ReadonlyArray<string>>, buffer: Ref.Ref<LineBuffer>, watch: boolean) =>
        Effect.gen(function* () {
          const flushed = (watch ? flushOf(call) : flushBounded)(yield* Ref.get(buffer))
          yield* Ref.set(buffer, emptyLineBuffer())
          yield* Effect.forEach(flushed, line => record(into, watch, line), { discard: true })
        })

      const handle = (frame: FleetExecEvent): Effect.Effect<void> =>
        Effect.gen(function* () {
          if (frame._tag === 'Stdout') return yield* feed(stdout, stdoutBuffer, true, frame.text)
          if (frame._tag === 'Stderr') return yield* feed(stderr, stderrBuffer, false, frame.text)
          if (frame._tag === 'Applied') return
          yield* finish(stdout, stdoutBuffer, true)
          yield* finish(stderr, stderrBuffer, false)
          yield* Ref.set(stopped, { exitCode: frame.exitCode, timedOut: frame.timedOut })
        })

      const stdin = call.stdin === undefined || call.stdin.length === 0 ? undefined : call.stdin.map(line => wire(call, line)).join('')
      const exec = {
        workerId,
        binary: call.binary,
        args: [...call.args],
        env: call.environment,
        // The files the program changed belong to nobody here: a reading only wants its output.
        returnEdits: false,
        timeoutMs: Duration.toMillis(timeout),
      }
      // Absent, not empty: a program that reads no stdin sees it closed, as for a local spawn with stdin: 'ignore'.
      const request = stdin === undefined ? exec : call.keepStdinOpen === true ? { ...exec, stdin, keepStdinOpen: true } : { ...exec, stdin }
      const exchange = kernel.streamEncoded('fleet.exec', request).pipe(
        Stream.mapError(error => exchangeFailure(workerId, error, call.binary)),
        Stream.mapEffect(frame =>
          decodeExecEvent(frame).pipe(
            Effect.mapError(
              () =>
                new CliUnavailable({
                  message: 'the worker streamed a frame this plugin does not understand',
                  hint: 'Update NOTREcode on this machine and on the worker (`notre upgrade`) so both speak the same fleet protocol, then retry.',
                }),
            ),
          ),
        ),
        Stream.runForEach(handle),
      )
      const fiber = yield* Effect.forkScoped(exchange)
      const outcome = yield* Effect.raceFirst(
        Fiber.join(fiber).pipe(Effect.as('Exited' as const)),
        Deferred.await(answered).pipe(Effect.as('Answered' as const)),
      ).pipe(Effect.timeoutOption(timeout))
      if (Option.isNone(outcome))
        return yield* new CliUnavailable({
          message: `${call.binary} on worker ${workerId} did not answer within ${Duration.format(timeout)}`,
          hint: `Run the command by hand on ${workerId}, in the account's profile, to see what it waits for (a first-run prompt, an update), or raise the plugin's probeTimeoutMs option.`,
          timedOut: true,
        })
      const ended = yield* Ref.get(stopped)
      if (ended !== null && ended.timedOut)
        return yield* new CliUnavailable({
          message: `${call.binary} on worker ${workerId} ran past its ${Duration.format(timeout)} bound`,
          hint: `Run the command by hand on ${workerId}, in the account's profile, to see what it waits for, or raise the plugin's probeTimeoutMs option.`,
          timedOut: true,
        })

      return { exitCode: ended?.exitCode ?? null, stdout: yield* Ref.get(stdout), stderr: yield* Ref.get(stderr) }
    }),
  ).pipe(Effect.withSpan('account cli remote exchange', { attributes: { binary: call.binary, worker: workerId } }))

/** Runs the CLI on a fleet worker, by id: `fleet.run` for a command that prints and exits, `fleet.exec` for an exchange. */
const fleetRunner = (workerId: string): CliRunner => ({
  run: call => {
    if (call.reply !== undefined)
      return Effect.fail(
        new CliUnavailable({
          message: `${call.binary} on worker ${workerId} cannot be asked a question that depends on its answer`,
          hint: `Run it on ${workerId} itself, where a server there reads it.`,
        }),
      )
    return call.stdin === undefined ? fleetStatus(workerId, call) : fleetExchange(workerId, call)
  },
})

/** Where an account's CLI runs: here, attached to this terminal, or on a fleet worker. */
export class CliRunners {
  static readonly local = localRunner
  static readonly interactive = interactive
  static readonly fleet = fleetRunner
}
