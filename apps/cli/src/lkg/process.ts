import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Duration, Effect } from 'effect'

export interface Captured {
  readonly exitCode: number
  readonly stdout: string
  readonly stderr: string
}

/** A gate's test run prints the most; its tail explains a failure, and a megabyte of it is plenty. */
const maxOutputBytes = 1024 * 1024

/**
 * `captureProcessTail` as the update gate reads it: a check, never a failure. Past `timeout` the child is killed and the
 * result is exit code -1 with the reason on stderr, and a program that cannot start is exit -1 with why, so a hung or
 * missing candidate fails its check instead of failing or hanging the gate.
 */
export const capture = (options: {
  readonly command: string
  readonly args: ReadonlyArray<string>
  readonly cwd: string
  readonly env?: Readonly<Record<string, string>>
  readonly timeout?: Duration.Input
}) => {
  const timeout = options.timeout ?? '60 seconds'
  return captureProcessTail({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    timeout,
    maxBytes: maxOutputBytes,
  }).pipe(
    Effect.map((run): Captured =>
      run.timedOut
        ? { stdout: run.stdout, stderr: `${run.stderr}\ntimed out after ${Duration.format(Duration.fromInputUnsafe(timeout))}`.trim(), exitCode: -1 }
        : { stdout: run.stdout, stderr: run.stderr, exitCode: run.exitCode ?? -1 },
    ),
    Effect.catch(error => Effect.succeed<Captured>({ stdout: '', stderr: String(error), exitCode: -1 })),
  )
}

/** `a b 'c d'`: arguments as a person would retype them in a POSIX shell. */
export const shellQuote = (args: ReadonlyArray<string>) => args.map(arg => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", `'\\''`)}'`)).join(' ')
