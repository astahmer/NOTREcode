import { Duration, Effect, Option, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'

type RecorderName = 'arecord' | 'sox' | 'ffmpeg'

/** One recorder program: its name (which picks args) and the command to spawn (a PATH name, or a test's fixture path). */
interface RecorderChoice {
  readonly name: RecorderName
  readonly command: string
}

/** Every failure in the TUI's dictation path, with what went wrong and the one next step. */
export class VoiceError extends Schema.TaggedError<VoiceError>()('VoiceError', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const candidates: ReadonlyArray<RecorderChoice> = [
  { name: 'arecord', command: 'arecord' },
  { name: 'sox', command: 'sox' },
  { name: 'ffmpeg', command: 'ffmpeg' },
]

const installHint =
  'Install a recorder: `sudo apt install alsa-utils` for arecord, `sudo apt install sox` or `brew install sox` for sox, or `sudo apt install ffmpeg` or `brew install ffmpeg` for ffmpeg — then run /voice again.'

const argsOf = (name: RecorderName, output: string, platform: string): ReadonlyArray<string> => {
  if (name === 'arecord') return ['-q', '-f', 'S16_LE', '-r', '16000', '-c', '1', '-t', 'wav', output]
  if (name === 'sox') return ['-q', '-d', '-c', '1', '-r', '16000', '-t', 'wav', output]
  const input =
    platform === 'darwin' ? ['-f', 'avfoundation', '-i', ':0'] : platform === 'win32' ? ['-f', 'dshow', '-i', 'audio=default'] : ['-f', 'alsa', '-i', 'default']
  return ['-nostdin', '-y', '-loglevel', 'error', ...input, '-ac', '1', '-ar', '16000', '-f', 'wav', output]
}

const probe = (spawner: ChildProcessSpawner.ChildProcessSpawner['Service'], choice: RecorderChoice) =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(
        ChildProcess.make(choice.command, ['--version'], {
          stdin: 'ignore',
          stdout: 'ignore',
          stderr: 'ignore',
          forceKillAfter: Duration.seconds(1),
        }),
      )
      yield* handle.exitCode
    }),
  ).pipe(
    Effect.as(true),
    Effect.catchTag('PlatformError', () => Effect.succeed(false)),
    Effect.timeoutOrElse({ duration: Duration.seconds(2), orElse: () => Effect.succeed(false) }),
  )

const detect = Effect.fn('voice detect recorder')(function* (options: { readonly candidates?: ReadonlyArray<RecorderChoice> } = {}) {
  const spawner = Option.getOrUndefined(yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner))
  if (spawner === undefined) {
    return yield* Effect.fail(
      new VoiceError({
        message: 'recording needs a process runner to start a recorder',
        hint: 'Run `notre tui` from a terminal or the installed app, which provides the process service, then run /voice again.',
      }),
    )
  }
  const choices = options.candidates ?? candidates
  for (const choice of choices) {
    if (yield* probe(spawner, choice)) return choice
  }

  const tried = choices.map(choice => choice.name).join(', ')
  return yield* Effect.fail(new VoiceError({ message: `no recorder found on this machine (tried ${tried})`, hint: installHint }))
})

const start = Effect.fn('voice start recorder')(function* (options: { readonly choice: RecorderChoice; readonly output: string; readonly platform: string }) {
  const spawner = Option.getOrUndefined(yield* Effect.serviceOption(ChildProcessSpawner.ChildProcessSpawner))
  if (spawner === undefined) {
    return yield* Effect.fail(
      new VoiceError({
        message: 'recording needs a process runner to start a recorder',
        hint: 'Run `notre tui` from a terminal or the installed app, which provides the process service, then run /voice again.',
      }),
    )
  }

  return yield* spawner
    .spawn(
      ChildProcess.make(options.choice.command, argsOf(options.choice.name, options.output, options.platform), {
        stdin: 'ignore',
        stdout: 'ignore',
        stderr: 'ignore',
        forceKillAfter: Duration.seconds(2),
      }),
    )
    .pipe(
      Effect.catchTag('PlatformError', cause =>
        Effect.fail(
          new VoiceError({
            message: `could not start the recorder ${options.choice.command}: ${cause.message}`,
            hint:
              cause.reason._tag === 'NotFound'
                ? installHint
                : 'Check that a microphone is available to this terminal and that nothing else holds it, then run /voice again.',
          }),
        ),
      ),
    )
})

const stop = Effect.fn('voice stop recorder')(function* (handle: ChildProcessSpawner.ChildProcessHandle) {
  const running = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false))
  if (!running) return
  yield* handle.kill({ killSignal: 'SIGINT', forceKillAfter: Duration.seconds(2) }).pipe(Effect.ignore)
  const exited = yield* handle.exitCode.pipe(
    Effect.timeoutOption(Duration.seconds(5)),
    Effect.catchCause(() => Effect.succeed(Option.none())),
  )
  if (Option.isNone(exited)) {
    const stillRunning = yield* handle.isRunning.pipe(Effect.orElseSucceed(() => false))
    if (stillRunning) yield* handle.kill({ killSignal: 'SIGKILL' }).pipe(Effect.ignore)
  }
})

/**
 * The recorder seam shared by `/voice` and its tests: the WAV format, the candidate list, argument construction,
 * runtime detection through the real ChildProcessSpawner, starting a process and stopping it with SIGINT.
 */
export class VoiceRecorder {
  static readonly mime = 'audio/wav' as const
  static readonly candidates = candidates
  static readonly installHint = installHint
  static readonly args = argsOf
  static readonly detect = detect
  static readonly start = start
  static readonly stop = stop
}
