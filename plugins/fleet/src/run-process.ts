import { Host } from '@notrecode/host'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { Duration, Effect } from 'effect'
import type { TestResult } from './contracts.ts'

interface ProcessOutcome {
  readonly status: 'exited' | 'timedOut'
  /** Null when the process died from a signal rather than exiting (a timeout kills its process group). */
  readonly exitCode: number | null
  readonly stdout: string
  readonly stderr: string
  readonly durationMs: number
}

const testOutputLimit = 2_000

/** A command's output is capped the same way a test file's is: the tail is what explains a failure. */
export const commandOutputLimit = 10_000

/**
 * Runs one process and keeps the tail of its stdout and stderr (`captureProcessTail`): a timeout closes the scope, which
 * kills the process group. A program the platform cannot spawn reads as exit 127 with the reason on stderr, like a shell.
 */
export const runProcess = Effect.fn('fleet run-process')(function* (input: {
  readonly command: string
  readonly args?: ReadonlyArray<string> | undefined
  readonly directory: string
  readonly shell?: boolean | undefined
  readonly timeoutMs?: number | undefined
  readonly outputLimit: number
}) {
  const startedAt = performance.now()
  const captured = yield* Effect.result(
    captureProcessTail({
      command: input.command,
      args: input.args,
      cwd: input.directory,
      shell: input.shell,
      timeout: input.timeoutMs === undefined ? Duration.infinity : Duration.millis(input.timeoutMs),
      maxBytes: input.outputLimit,
    }),
  )

  const durationMs = performance.now() - startedAt
  if (captured._tag === 'Failure') return { status: 'exited', exitCode: 127, stdout: '', stderr: captured.failure.message, durationMs } satisfies ProcessOutcome
  const run = captured.success
  return { status: run.timedOut ? 'timedOut' : 'exited', exitCode: run.exitCode, stdout: run.stdout, stderr: run.stderr, durationMs } satisfies ProcessOutcome
})

/**
 * Runs one test file inside `directory`, as `node <file>` by default; the worker and the local placement share this.
 * `command` is the installation's argv template for that file: every element has `{file}` replaced by `path`, the first
 * is the program and the rest its arguments, with no shell in between.
 */
export const runTestFile = Effect.fn('test file run')(function* (input: {
  readonly directory: string
  readonly path: string
  readonly ranOn: string
  readonly timeoutMs?: number | undefined
  /** This process's executable by default, which is the same Node the caller runs. */
  readonly execPath?: string | undefined
  /** `["pnpm", "exec", "vitest", "run", "{file}"]`: the program, then its arguments. Unset runs `node <file>`. */
  readonly command?: ReadonlyArray<string> | undefined
}) {
  const host = yield* Host
  const expanded = input.command?.map(part => part.replaceAll('{file}', input.path))
  const outcome = yield* runProcess({
    command: expanded?.[0] ?? input.execPath ?? host.execPath,
    args: expanded === undefined ? [input.path] : expanded.slice(1),
    directory: input.directory,
    timeoutMs: input.timeoutMs,
    outputLimit: testOutputLimit,
  })

  const result: TestResult = {
    path: input.path,
    exitCode: outcome.exitCode ?? 1,
    output: `${outcome.stdout}\n${outcome.stderr}`.trim().slice(0, testOutputLimit),
    durationMs: outcome.durationMs,
    ranOn: input.ranOn,
  }
  return result
})
