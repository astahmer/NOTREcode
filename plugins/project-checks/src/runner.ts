import { boundedOutput } from '@notrecode/kernel/bounded-output'
import { redactText } from '@notrecode/runtime-contracts/text'
import { Clock, Duration, Effect, Option, PlatformError, Schedule, Schema } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import type { CheckDefinition, CheckResult } from './contracts.ts'
import { TestReport } from './report.ts'

export const defaultTimeoutMs = 120_000

/** How a host says no to a fork for the moment: the process or descriptor table is full, the command is not wrong. */
const refusedForNowCodes = new Set(['EAGAIN', 'ENOMEM', 'EMFILE', 'ENFILE'])

/** The errno code a refused spawn carries: the host's own `EAGAIN`, `ENOMEM`, `EMFILE` or `ENFILE`. */
const RefusalCause = Schema.Struct({ code: Schema.String })
const decodeRefusal = Schema.decodeUnknownOption(RefusalCause)
const codeOf = (cause: unknown): string | undefined => Option.map(decodeRefusal(cause), refusal => refusal.code).pipe(Option.getOrUndefined)

/** True when the host, never the check, is why the spawn failed: try it again rather than call the tool missing. */
const refusedForNow = (error: PlatformError.PlatformError): boolean =>
  error.reason._tag !== 'BadArgument' && refusedForNowCodes.has(codeOf(error.reason.cause) ?? '')

/**
 * Runs one check without a shell in `cwd`, killing it after its timeout. A spawn the host refuses for the moment (a
 * loaded machine out of processes) is tried again inside the check's own timeout, so load slows a check instead of
 * recording a tool the project has as missing. A command that cannot start is an `error` result, not a failure of the
 * run: the receipt says what to fix. The test report is parsed from the whole kept output, so the summary (and the
 * timeout-only evidence in it) survives even when `outputTail` is 0. `isolation` says the check ran the project's
 * `timeoutRerunArgs` instead of its own `args`; a killed run stays `timed-out`, with no test report.
 */
export const runCheck = (input: {
  readonly check: CheckDefinition
  readonly cwd: string
  readonly outputTail: number
  readonly isolation?: 'isolated' | undefined
}) =>
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
    const check = input.check
    const timeoutMs = check.timeoutMs ?? defaultTimeoutMs
    const keep = Math.max(input.outputTail, 64 * 1024)
    const startedAt = yield* Clock.currentTimeMillis
    const result = (fields: { readonly status: CheckResult['status']; readonly exitCode: number | null; readonly output: string }) =>
      Effect.map(Clock.currentTimeMillis, (now): CheckResult => {
        const recorded: CheckResult = {
          checkId: check.id,
          label: check.label ?? check.id,
          status: fields.status,
          required: check.required ?? true,
          exitCode: fields.exitCode,
          startedAt,
          durationMs: Math.max(0, now - startedAt),
          output: input.outputTail === 0 ? '' : redactText(fields.output).text.slice(-input.outputTail),
          tests: TestReport.parse(fields.output),
        }
        return input.isolation === undefined ? recorded : { ...recorded, isolation: input.isolation }
      })
    const ran = yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* spawner.spawn(
          ChildProcess.make(check.command, [...(check.args ?? [])], { cwd: input.cwd, extendEnv: true, stdin: 'ignore', forceKillAfter: '2 seconds' }),
        )
        // The window is this check's own: `outputTail` is what the receipt keeps, never less than 64 KiB so the test
        // report still parses.
        const window = boundedOutput({ maxBytes: keep })
        const [exitCode, stdout, stderr] = yield* Effect.all([handle.exitCode, window.capture(handle.stdout), window.capture(handle.stderr)], {
          concurrency: 'unbounded',
        })

        return { exitCode: Number(exitCode), output: [stdout, stderr].filter(text => text !== '').join('\n') }
      }),
    ).pipe(
      Effect.retry({ while: refusedForNow, schedule: Schedule.spaced('100 millis'), times: 2 }),
      Effect.timeoutOption(Duration.millis(timeoutMs)),
      Effect.result,
    )
    if (ran._tag === 'Failure')
      return yield* result({
        status: 'error',
        exitCode: null,
        output: `${check.command} could not start: ${ran.failure.message}. Check that it is installed and on PATH (or give an absolute path), and that the directory exists.`,
      })
    if (Option.isNone(ran.success))
      return yield* result({ status: 'timed-out', exitCode: null, output: `killed after ${timeoutMs} ms; raise this check's timeoutMs or speed it up.` })
    return yield* result({
      status: ran.success.value.exitCode === 0 ? 'passed' : 'failed',
      exitCode: ran.success.value.exitCode,
      output: ran.success.value.output,
    })
  }).pipe(Effect.withSpan('check run', { attributes: { check: input.check.id } }))
