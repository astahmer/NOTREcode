import { Effect, Option, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import { DeviceOperationFailed } from '../domain/device-errors.ts'
import type { DeviceCockpitOperationError } from '../domain/device-errors.ts'

export interface CommandOptions {
  readonly stdin?: string
  readonly timeoutMs: number
  readonly maxOutputBytes?: number
}

export interface CommandResult {
  readonly stdout: Uint8Array
  readonly stderr: string
  readonly exitCode: number | null
  readonly signal: string | null
}

export interface CommandRunner {
  readonly run: (command: string, args: ReadonlyArray<string>, options: CommandOptions) => Effect.Effect<CommandResult, DeviceCockpitOperationError>
}

export interface CommandEnvironment {
  readonly [key: string]: string | undefined
}

export interface SpawnCommandRunnerOptions {
  readonly describeCommand?: (command: string, args: ReadonlyArray<string>) => string
}

const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

const secondsOf = (timeoutMs: number): number => (timeoutMs >= 1000 ? Math.round(timeoutMs / 100) / 10 : timeoutMs / 1000)

export const pickCommandEnvironment = (env: CommandEnvironment, keys: ReadonlyArray<string>): CommandEnvironment => {
  const result: Record<string, string> = {}
  for (const key of keys) {
    const value = env[key]
    if (value !== undefined && value !== '') {
      result[key] = value
    }
  }
  return result
}

/** A host command timeout follows wall-clock time, also when tests run the Effect under a TestClock. */
const wallClockTimeout = (timeoutMs: number): Effect.Effect<void> =>
  Effect.callback(resume => {
    const timer = globalThis.setTimeout(() => resume(Effect.void), timeoutMs)
    return Effect.sync(() => {
      globalThis.clearTimeout(timer)
    })
  })

const decode = (chunks: ReadonlyArray<Uint8Array>): string => {
  const decoder = new TextDecoder()
  let text = ''
  for (const chunk of chunks) {
    text += decoder.decode(chunk, { stream: true })
  }
  return text + decoder.decode()
}

export const makeSpawnCommandRunner = (
  env: CommandEnvironment,
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  runnerOptions: SpawnCommandRunnerOptions = {},
): CommandRunner => ({
  run: (command, args, options) =>
    Effect.scoped(
      Effect.gen(function* () {
        const described = runnerOptions.describeCommand === undefined ? command : runnerOptions.describeCommand(command, args)
        const maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
        const handle = yield* spawner
          .spawn(
            ChildProcess.make(command, [...args], {
              env: { ...env },
              extendEnv: false,
              shell: false,
              stdin: options.stdin === undefined ? 'ignore' : Stream.encodeText(Stream.make(options.stdin)),
              stdout: 'pipe',
              stderr: 'pipe',
              forceKillAfter: '1 second',
            }),
          )
          .pipe(
            Effect.mapError(
              error =>
                new DeviceOperationFailed({
                  message: `Could not run ${command}: ${error.message}`,
                }),
            ),
          )

        const collectOrRefuse = (stream: Stream.Stream<Uint8Array, unknown>) =>
          Effect.gen(function* () {
            const chunks: Array<Uint8Array> = []
            let total = 0
            const refused = yield* stream.pipe(
              Stream.runForEach(chunk =>
                Effect.gen(function* () {
                  total += chunk.length
                  if (total > maxOutputBytes) {
                    return yield* Effect.fail(
                      new DeviceOperationFailed({
                        message: `\`${described}\` wrote too much output`,
                      }),
                    )
                  }
                  chunks.push(chunk)
                }),
              ),
              Effect.as(undefined),
              Effect.catch(error =>
                Effect.succeed(
                  error instanceof DeviceOperationFailed ? error : new DeviceOperationFailed({ message: `\`${described}\` output could not be read` }),
                ),
              ),
            )
            if (refused !== undefined) {
              return yield* Effect.fail(refused)
            }

            return chunks
          })

        const collected = Effect.all([handle.exitStatus, collectOrRefuse(handle.stdout), collectOrRefuse(handle.stderr)], {
          concurrency: 'unbounded',
        })
        const outcome = yield* Effect.raceFirst(
          collected.pipe(
            Effect.map(Option.some),
            Effect.onError(() => handle.kill({ killSignal: 'SIGKILL', forceKillAfter: '100 millis' }).pipe(Effect.ignore)),
          ),
          wallClockTimeout(options.timeoutMs).pipe(Effect.as(Option.none())),
        )
        if (Option.isNone(outcome)) {
          yield* handle.kill({ killSignal: 'SIGKILL', forceKillAfter: '100 millis' }).pipe(Effect.ignore)
          return yield* new DeviceOperationFailed({
            message: `\`${described}\` timed out after ${secondsOf(options.timeoutMs)} s`,
          })
        }
        const [status, stdoutChunks, stderrChunks] = outcome.value
        const stdout = new Uint8Array(stdoutChunks.reduce((size, chunk) => size + chunk.length, 0))
        let offset = 0
        for (const chunk of stdoutChunks) {
          stdout.set(chunk, offset)
          offset += chunk.length
        }

        return {
          stdout,
          stderr: decode(stderrChunks),
          exitCode: status._tag === 'Exited' ? Number(status.code) : null,
          signal: status._tag === 'Signaled' ? status.signal : null,
        }
      }).pipe(
        Effect.mapError(error =>
          error instanceof DeviceOperationFailed
            ? error
            : new DeviceOperationFailed({
                message: `Could not run ${command}: ${error.message}`,
              }),
        ),
      ),
    ),
})
