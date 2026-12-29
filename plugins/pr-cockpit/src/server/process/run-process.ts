import { Duration, Effect, Option, Schema, Stream } from 'effect'
import type { ChildProcess, ChildProcessSpawner } from 'effect/process'

export interface FinishedProcess {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

export class ProcessNotInstalled extends Schema.TaggedError<ProcessNotInstalled, { readonly brand: unique symbol }>()('ProcessNotInstalled', {
  executable: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Install the program and make sure it is on your PATH, then retry.'))),
}) {}

export class ProcessRunFailed extends Schema.TaggedError<ProcessRunFailed, { readonly brand: unique symbol }>()('ProcessRunFailed', {
  executable: Schema.String,
  message: Schema.String,
  hint: Schema.String.pipe(Schema.withConstructorDefault(Effect.succeed('Check the program installation and what it printed, then retry.'))),
}) {}

const outputLimit = 64_000

const collectText = <E>(stream: Stream.Stream<Uint8Array, E>) =>
  Stream.runFold(
    Stream.decodeText(stream),
    () => '',
    (text, chunk) => (text.length > outputLimit ? text : text + chunk),
  )

export const runProcessToCompletion = (
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  command: ChildProcess.StandardCommand,
  timeout: Duration.Input = Duration.seconds(30),
): Effect.Effect<FinishedProcess, ProcessNotInstalled | ProcessRunFailed> =>
  Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(command)
      const [exitCode, stdout, stderr] = yield* Effect.all([handle.exitCode, collectText(handle.stdout), collectText(handle.stderr)], {
        concurrency: 'unbounded',
      })

      return { exitCode: Number(exitCode), stdout, stderr }
    }),
  ).pipe(
    Effect.timeoutOption(timeout),
    Effect.mapError(error =>
      error.reason._tag === 'NotFound'
        ? new ProcessNotInstalled({ executable: command.command, message: `Process not installed: ${command.command} is not on the PATH` })
        : new ProcessRunFailed({ executable: command.command, message: `Process run failed: ${command.command}: ${error.message}` }),
    ),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new ProcessRunFailed({ executable: command.command, message: `Process run failed: ${command.command} timed out` })),
        onSome: Effect.succeed,
      }),
    ),
    Effect.withSpan('process run', { attributes: { executable: command.command } }),
  )
