import { Host, ProcessStanding } from '@notrecode/host'
import { captureProcessTail } from '@notrecode/kernel/bounded-output'
import { notreCommandFor } from '@notrecode/runtime'
import { ServerPriority } from '@notrecode/runtime-contracts/server-priority'
import { Duration, Effect, Option, Schedule } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import { cliErrors } from '../errors.ts'
import { lastServe } from '../last-serve.ts'
import { Output, render } from '../output.ts'
import { serveGuard } from '../serve-guard.ts'
import { served } from '../served.ts'

/**
 * `notre serve status` and `notre serve stop` (research/serve-backend-split-2026-12-18.md, S0): the serving process of
 * this home, read from its record and its lock without starting anything, and a stop that signals only a pid both of
 * them name. A recorded pid alone is not proof: after a crash the OS can hand that pid to another program.
 */

type ServeState =
  | { readonly _tag: 'Stopped' }
  | {
      readonly _tag: 'Serving'
      readonly pid: number
      /** Its priority: 0 is normal, above it lowered; `undefined` when the OS does not say. */
      readonly niceness: number | undefined
      /** The machine itself runs it after everything else (Linux's idle class), whatever shell started it. */
      readonly idleClass: boolean
      readonly url: string
      readonly build: string | undefined
      readonly version: string | undefined
      /** The systemd unit that runs it, `undefined` when none does. */
      readonly unit: string | undefined
      /** `guard` when the guard on a Mac started it, `undefined` when a person or an agent did. */
      readonly startedBy: string | undefined
      /** Whether `GET /health` answers: a wedged server is still this home's server. */
      readonly answers: boolean
    }
  /** The record names a live pid the lock does not: a takeover in progress, or a recycled pid. */
  | { readonly _tag: 'Unverified'; readonly pid: number; readonly lockPid: number | undefined }

const answers = (url: string) =>
  HttpClient.get(`${url}/health`).pipe(
    Effect.map(response => response.status === 200),
    Effect.timeoutOption('2 seconds'),
    Effect.map(Option.getOrElse(() => false)),
    Effect.orElseSucceed(() => false),
  )

const inspect = Effect.fn('serve inspect')(function* (home: string) {
  const host = yield* Host
  const record = yield* served.recorded(home).pipe(Effect.orElseSucceed(() => Option.none()))
  const stopped: ServeState = { _tag: 'Stopped' }
  if (Option.isNone(record) || !(yield* host.isAlive(record.value.pid))) return stopped
  const lockPid = Option.getOrUndefined(yield* served.holder(home).pipe(Effect.orElseSucceed(() => Option.none<number>())))
  const unverified: ServeState = { _tag: 'Unverified', pid: record.value.pid, lockPid }
  if (lockPid !== record.value.pid) return unverified
  // Both files are the old server's after a crash: its number may be another program's now.
  if (!(yield* served.heldLive(home))) return stopped
  const url = record.value.url.replace(/\/$/u, '')
  const reachable = yield* answers(url).pipe(Effect.provide(FetchHttpClient.layer))
  const serving: ServeState = {
    _tag: 'Serving',
    pid: record.value.pid,
    ...(yield* ProcessStanding.of(record.value.pid)),
    url,
    build: record.value.build,
    version: record.value.version,
    unit: record.value.unit,
    startedBy: record.value.startedBy,
    answers: reachable,
  }

  return serving
})

/** What `notre serve stop` does: nothing, refuse, signal the pid (then stop its unit), or stop the unit outright. */
type StopPlan =
  | { readonly _tag: 'Nothing' }
  | { readonly _tag: 'Refused'; readonly pid: number; readonly lockPid: number | undefined }
  | { readonly _tag: 'Signal'; readonly pid: number; readonly signal: 'SIGTERM' | 'SIGUSR2'; readonly unit: ReadonlyArray<string> | undefined }
  | { readonly _tag: 'Unit'; readonly pid: number; readonly argv: ReadonlyArray<string> }

/** The command that stops the unit and keeps its manager from starting it again until the next login or boot. */
const unitStop = (unit: string): ReadonlyArray<string> => ['systemctl', '--user', 'stop', unit]

/**
 * SIGTERM is Ctrl-C: the server stops at once and warm CLI turns stay with their keepers. SIGUSR2 is the takeover drain
 * with no successor: it stops starting work, lets the port go and exits once its runs finished their step. A unit is
 * stopped through its manager, after the drain when one was asked, so it does not start the server again.
 */
const planStop = (input: { readonly state: ServeState; readonly drain: boolean }): StopPlan => {
  if (input.state._tag === 'Stopped') return { _tag: 'Nothing' }
  if (input.state._tag === 'Unverified') return { _tag: 'Refused', pid: input.state.pid, lockPid: input.state.lockPid }
  const unit = input.state.unit === undefined ? undefined : unitStop(input.state.unit)
  if (input.drain) return { _tag: 'Signal', pid: input.state.pid, signal: 'SIGUSR2', unit }
  if (unit !== undefined) return { _tag: 'Unit', pid: input.state.pid, argv: unit }
  return { _tag: 'Signal', pid: input.state.pid, signal: 'SIGTERM', unit: undefined }
}

const howItRuns = (state: { readonly unit: string | undefined; readonly startedBy: string | undefined }) => {
  if (state.unit !== undefined) return `service unit ${state.unit}`
  if (state.startedBy === undefined) return 'terminal or agent (no service unit)'
  return `started by the ${state.startedBy}. macOS may give it other permissions (files, screen, microphone) than a server started in Terminal; if something is refused, run \`notre serve --restart\` in Terminal`
}

const status = Effect.fn('serve status')(function* () {
  const out = yield* Output
  const home = yield* served.home
  const state = yield* inspect(home)
  const command = yield* notreCommandFor({ home })
  const guard = yield* serveGuard.inspect(home)
  yield* render(
    { home, ...state, guard: guard ?? null },
    Effect.gen(function* () {
      const guardLines = guard === undefined ? [] : serveGuard.lines(guard)
      if (state._tag === 'Stopped') {
        const stopped = Option.getOrUndefined(yield* lastServe.read(home))?.stopped
        yield* out.line(
          `no notre serve runs for ${home}${stopped === undefined ? '' : `, stopped on purpose at ${serveGuard.when(stopped.at)} (${stopped.by})`}; \`notre serve\` starts one`,
        )
        return yield* Effect.forEach(guardLines, out.line, { discard: true })
      }
      if (state._tag === 'Unverified')
        return yield* out.line(
          `pid ${String(state.pid)} is recorded as this home's notre serve, but the lock names ${state.lockPid === undefined ? 'no live pid' : `pid ${String(state.lockPid)}`}: a takeover in progress, or a recycled pid. Run \`notre serve status\` again in a few seconds.`,
        )
      yield* out.line(`serving ${state.url}${state.answers ? '' : ' (not answering /health)'}`)
      yield* out.line(`pid: ${String(state.pid)}`)
      if (ServerPriority.lowered(state)) yield* out.line(`priority: ${ServerPriority.summary(state)}. ${ServerPriority.hint(state, command)}`)
      yield* out.line(`build: ${state.build ?? 'unknown'}${state.version === undefined ? '' : ` (${state.version})`}`)
      yield* out.line(`runs as: ${howItRuns(state)}`)
      yield* out.line(`home: ${home}`)
      yield* Effect.forEach(guardLines, out.line, { discard: true })
    }),
  )
})

const exitWait = Effect.fn('serve exit wait')(function* (input: { readonly pid: number; readonly within: Duration.Duration }) {
  const host = yield* Host
  return yield* host
    .isAlive(input.pid)
    .pipe(Effect.repeat({ schedule: Schedule.spaced('200 millis'), while: alive => alive }), Effect.timeoutOption(input.within), Effect.map(Option.isSome))
})

const runUnitStop = (argv: ReadonlyArray<string>) =>
  captureProcessTail({ command: argv[0] ?? '', args: argv.slice(1), timeout: '60 seconds', maxBytes: 16 * 1024 }).pipe(
    Effect.flatMap(run =>
      run.exitCode === 0
        ? Effect.void
        : Effect.fail(
            cliErrors.failure(
              `${argv.join(' ')} answered ${String(run.exitCode)}: ${run.stderr.trim()}`,
              'Read why with `notre serve status`, then run that command yourself.',
              'not_applied',
            ),
          ),
    ),
  )

const stop = Effect.fn('serve stop')(function* (options: { readonly drain: boolean }) {
  const out = yield* Output
  const host = yield* Host
  const home = yield* served.home
  const plan = planStop({ state: yield* inspect(home), drain: options.drain })
  // Before the signal: once the server is gone, the guard on a Mac may look at any moment (`../serve-guard.ts`). Also with
  // none running, or a guard that is about to start one after a crash would go on.
  if (plan._tag !== 'Refused')
    yield* lastServe
      .markStopped({ home, by: 'notre serve stop' })
      .pipe(
        Effect.mapError(error =>
          cliErrors.failure(
            `could not note that the server is stopped on purpose: ${error.message}; nothing was stopped`,
            `Check that ${home} can be written and has free space, then run it again.`,
            'not_applied',
          ),
        ),
      )
  if (plan._tag === 'Nothing') return yield* render({ home, stopped: false, running: false }, out.line(`no notre serve runs for ${home}; nothing to stop`))
  if (plan._tag === 'Refused')
    return yield* Effect.fail(
      cliErrors.failure(
        `pid ${String(plan.pid)} is recorded as this home's notre serve, but the lock names ${plan.lockPid === undefined ? 'no live pid' : `pid ${String(plan.lockPid)}`}, so it was not signalled`,
        'A takeover may be in progress: run `notre serve status` again in a few seconds.',
        'not_applied',
      ),
    )
  if (plan._tag === 'Unit') {
    yield* out.status(`stopping ${plan.argv.join(' ')}`)
    yield* runUnitStop(plan.argv)
  }
  if (plan._tag === 'Signal') {
    yield* out.status(
      plan.signal === 'SIGUSR2' ? `draining pid ${String(plan.pid)}: runs finish their current step, then it exits` : `stopping pid ${String(plan.pid)}`,
    )
    yield* host.signal({ pid: plan.pid, signal: plan.signal })
  }
  // The drain waits for steps up to the server's own cap (`NOTRECODE_SERVE_DRAIN_MS`, 15 min by default).
  const exited = yield* exitWait({ pid: plan.pid, within: plan._tag === 'Signal' && plan.signal === 'SIGUSR2' ? Duration.minutes(16) : Duration.seconds(30) })
  if (plan._tag === 'Signal' && plan.unit !== undefined) yield* runUnitStop(plan.unit)
  if (!exited)
    return yield* Effect.fail(
      cliErrors.failure(
        `pid ${String(plan.pid)} is still running`,
        `Run \`notre serve status\`; \`kill ${String(plan.pid)}\` stops it at once.`,
        'not_applied',
      ),
    )
  const unit = plan._tag === 'Unit' ? plan.argv : plan.unit
  yield* render(
    { home, stopped: true, pid: plan.pid, drained: options.drain, unit: unit?.join(' ') ?? null },
    out.line(
      `stopped notre serve (pid ${String(plan.pid)})${unit === undefined ? '' : `; its unit starts it again at the next login or boot unless \`notre serve install --remove\``}`,
    ),
  )
})

export const serveControl = { inspect, planStop, status, stop } as const
