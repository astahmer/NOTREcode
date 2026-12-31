import { defineCliCommand, failure, Output, render, Server } from '@notrecode/cli-plugin'
import { Config, Effect, Option, Schema } from 'effect'
import { fleetRun, type FleetRunInput } from '../contracts.ts'
import { onFleet } from './fleet.ts'

/** A comma list as the labels a worker advertises (`gpu,region=eu`); spaces around a comma are the caller's typing. */
const labelsOf = (text: string | undefined): ReadonlyArray<string> =>
  (text ?? '')
    .split(',')
    .map(label => label.trim())
    .filter(label => label !== '')

/** The operation's own input, as this command fills it: the fields the caller named, and nothing else. */
interface AskedRun {
  command: string
  cwd?: string
  labels?: ReadonlyArray<string>
  placement?: 'auto' | 'local' | 'remote'
  timeoutMs?: number
  workerId?: string
  workspace?: string
  thread?: string
}

/**
 * What the coordinator was asked, spelled as the operation's own input: a flag the caller left out is absent, so the
 * operation's defaults hold (its placement `auto`, its `commandTimeoutMs`, this installation's project).
 */
const inputOf = (options: {
  readonly command: ReadonlyArray<string>
  readonly cwd: string | undefined
  readonly labels: ReadonlyArray<string>
  readonly placement: 'auto' | 'local' | 'remote' | undefined
  readonly timeoutMs: number | undefined
  readonly workerId: string | undefined
  readonly workspace: string | undefined
  readonly thread: string | undefined
}): FleetRunInput => {
  const asked: AskedRun = { command: options.command.join(' ') }
  if (options.cwd !== undefined) asked.cwd = options.cwd
  if (options.labels.length > 0) asked.labels = options.labels
  if (options.placement !== undefined) asked.placement = options.placement
  if (options.timeoutMs !== undefined) asked.timeoutMs = options.timeoutMs
  if (options.workerId !== undefined) asked.workerId = options.workerId
  if (options.workspace !== undefined) asked.workspace = options.workspace
  if (options.thread !== undefined) asked.thread = options.thread
  return asked
}

/**
 * `notre fleet run <command…>`: one shell command through the coordinator, which places it on an eligible worker or here.
 * The command's own output stays byte for byte (stdout on stdout, stderr on stderr) and the status lines beside it say
 * where it ran and why; a non-zero exit is this command's failure, so a script reads the exit code it already knows.
 */
export const fleetRunCommand = defineCliCommand({
  args: Schema.Struct({
    // Optional so a bare `notre fleet run` says what it lacks in words, instead of effect/cli's "Missing required argument".
    command: Schema.optionalKey(
      Schema.Array(Schema.String).annotate({
        description:
          'The shell command, word by word (`notre fleet run -- uname -a`); it runs through the shell of the target (/bin/sh, or cmd.exe on Windows).',
      }),
    ),
  }),
  flags: Schema.Struct({
    worker: Schema.optionalKey(
      Schema.String.annotate({ description: 'Run on this worker id. An unknown or disconnected id fails instead of falling back here.' }),
    ),
    labels: Schema.optionalKey(
      Schema.String.annotate({
        description: 'Run only on a worker advertising every label, comma-separated (`gpu,region=eu`). A requirement: never falls back here.',
      }),
    ),
    cwd: Schema.optionalKey(Schema.String.annotate({ description: 'Working folder inside the workspace snapshot (`.` by default).' })),
    workspace: Schema.optionalKey(
      Schema.String.annotate({ description: "Folder on the server's machine to copy to the worker. Without it the command runs there in an empty folder." }),
    ),
    placement: Schema.optionalKey(
      Schema.Literals(['auto', 'local', 'remote']).annotate({
        description: 'auto (default): a worker when one is eligible, here otherwise. remote: require a worker. local: run here.',
      }),
    ),
    timeout: Schema.optionalKey(
      Schema.Int.annotate({ description: 'Stop the process group after this many milliseconds. Default: the fleet command timeout.' }),
    ),
  }),
  run: ({ args, flags }) =>
    Effect.gen(function* () {
      const server = yield* Server
      const out = yield* Output
      const command = args.command ?? []
      if (command.length === 0)
        return yield* failure(
          'notre fleet run needs a command',
          'Run `notre fleet run -- <command>`, e.g. `notre fleet run -- uname -a`; `--workspace <folder>` sends a project along.',
        )
      // Inside a turn the host that runs it shows the turn's thread: the call itself reaches the coordinator with none.
      const thread = yield* Config.option(Config.String('NOTRE_THREAD_ID')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
      const answer = yield* onFleet(
        server.invoke(
          fleetRun,
          inputOf({
            command,
            cwd: flags.cwd,
            labels: labelsOf(flags.labels),
            placement: flags.placement,
            timeoutMs: flags.timeout,
            workerId: flags.worker,
            workspace: flags.workspace,
            thread: Option.getOrUndefined(thread),
          }),
        ),
      )
      const { placement, result } = answer
      const code = result.exitCode === null ? 'signal' : `${result.exitCode}`
      yield* render(
        answer,
        Effect.gen(function* () {
          // The command's own streams, unchanged: a caller redirects them the way it would a local shell's.
          if (result.stdout !== '') yield* out.write(result.stdout)
          if (result.stderr !== '') yield* out.diagnostic(result.stderr)
          yield* out.status(`${placement.chosen} (${placement.reason}): ${placement.summary}`)
          // Whole milliseconds, as the operation's own rendering rounds it: a shell's runtime is not read to the microsecond.
          yield* out.status(`exit ${code} on ${result.ranOn} in ${Math.round(result.durationMs)} ms`)
        }),
      )
      if (result.status === 'timedOut')
        return yield* failure(
          `the command timed out on ${result.ranOn}`,
          'Its output is above; give it longer with `notre fleet run --timeout <ms> -- <command>`, or fix what hangs.',
        )
      if (result.exitCode === 0) return
      return yield* failure(`the command exited ${code} on ${result.ranOn}`, 'Its output is above; fix it and run notre fleet run again.')
    }),
})
