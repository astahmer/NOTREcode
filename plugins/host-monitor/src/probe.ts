import { ParsedCommand } from '@notrecode/host'
import { Duration, Effect, FileSystem, Stream } from 'effect'
import type { ChildProcessSpawner } from 'effect/process'

/** A probe that did not answer, or answered something this build cannot read, in the user's words and with what would make it answer. */
export interface ProbeFailure {
  readonly probe: string
  readonly reason: string
  readonly hint: string
}

const probeOutputLimit = 4 * 1024 * 1024
const probeTimeout = Duration.seconds(5)

/** An answer that parses to nothing is a probe that failed: a counter read as 0 says the machine is idle when nobody knows. */
export const unreadable = (probe: string, program: string): ProbeFailure => ({
  probe,
  reason: `${program} answered in a form this version cannot read`,
  hint: `Update NOTREcode on that machine; if it stays, report it with what \`${program}\` prints there.`,
})

const platformHint = (platform: string, program: string) =>
  platform === 'linux'
    ? `Check that \`${program}\` answers in a shell on that machine and that /proc is mounted; until then this reading stays empty.`
    : platform === 'win32'
      ? 'NOTREcode cannot read this on Windows yet.'
      : `Check that \`${program}\` answers in a shell on that machine (it ships with macOS); until then this reading stays empty.`

/** What reads this machine: a system program's output or a `/proc` file, each failing with a line the Host panel can show. */
export const makeProbes = (options: {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fs: FileSystem.FileSystem
  readonly platform: string
}) => {
  /** `started` collects the pids run, so a process table read at the same time can name them as the server's own. */
  const run = (started: Set<number>, probe: string, command: string, args: ReadonlyArray<string>): Effect.Effect<string, ProbeFailure> =>
    Effect.gen(function* () {
      const hint = platformHint(options.platform, command)
      const handle = yield* options.spawner
        .spawn(ParsedCommand.make(command, args, { stdin: 'ignore', stdout: 'pipe', stderr: 'ignore', forceKillAfter: '1 second' }))
        .pipe(Effect.mapError(() => ({ probe, reason: `${command} could not be started`, hint })))
      started.add(Number(handle.pid))
      const collected = yield* Effect.all(
        [
          handle.stdout.pipe(
            Stream.decodeText(),
            Stream.runFold(
              () => '',
              (text, chunk) => (text.length >= probeOutputLimit ? text : text + chunk),
            ),
          ),
          handle.exitCode,
        ],
        { concurrency: 'unbounded' },
      ).pipe(
        Effect.mapError(() => ({ probe, reason: `${command} could not be read`, hint })),
        Effect.timeoutOption(probeTimeout),
      )
      if (collected._tag === 'None') return yield* Effect.fail({ probe, reason: `${command} did not answer in ${Duration.format(probeTimeout)}`, hint })
      const [stdout, exitCode] = collected.value
      if (Number(exitCode) !== 0) return yield* Effect.fail({ probe, reason: `${command} exited ${Number(exitCode)}`, hint })

      return stdout
    }).pipe(Effect.scoped)

  const read = (probe: string, path: string): Effect.Effect<string, ProbeFailure> =>
    options.fs.readFileString(path).pipe(Effect.mapError(() => ({ probe, reason: `${path} could not be read`, hint: platformHint(options.platform, path) })))

  return { run, read }
}
