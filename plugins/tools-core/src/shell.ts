import { contribute } from '@notrecode/kernel/contribution'
import { type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { makeOscScanner, type TerminalNotification } from '@notrecode/inbox/osc'
import { Clock, Config, Context, Deferred, Duration, Effect, Fiber, Layer, Option, type PlatformError, Record, type Scope, Semaphore, Stream } from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  CommandLimitReached,
  JobLimitReached,
  JobNotFound,
  type ShellJob,
  shellEnvironment,
  shellKill,
  shellOutput,
  shellRun,
  type shellStatuses,
  ShellFailure,
} from './contracts.ts'
import type { ToolLimits } from './limits.ts'
import { publishShellOsc } from './notification.ts'
import { claimSpawnSlot, releaseSpawnSlot } from './spawn-guard.ts'
import type { Resolver } from './workspace.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

type ShellStatus = (typeof shellStatuses)[number]

/** Keeps the last `limit` bytes of a stream: errors and summaries come last. */
const makeTail = (limit: number) => {
  const chunks: Array<Uint8Array> = []
  let kept = 0
  let dropped = 0
  return {
    push: (chunk: Uint8Array) => {
      chunks.push(chunk)
      kept += chunk.length
      while (chunks.length > 1 && kept - (chunks[0]?.length ?? 0) >= limit) {
        const first = chunks.shift()
        kept -= first?.length ?? 0
        dropped += first?.length ?? 0
      }
    },
    snapshot: () => {
      const all = new Uint8Array(kept)
      let offset = 0
      for (const chunk of chunks) {
        all.set(chunk, offset)
        offset += chunk.length
      }
      const excess = Math.max(0, kept - limit)
      const text = new TextDecoder().decode(all.subarray(excess))
      // A cut can split a multi-byte character; drop its undecodable remainder rather than show a replacement glyph.
      return { text: excess > 0 ? text.replace(/^\uFFFD+/u, '') : text, dropped: dropped + excess }
    },
  }
}

type Tail = ReturnType<typeof makeTail>

/**
 * Strips terminal notification escapes (OSC 9/99/777) from one output stream before it reaches its tail, and hands each
 * notification to `notify`. A sequence split across chunks is held until it completes.
 */
const escapeFilter = (tail: Tail, notify: (found: ReadonlyArray<TerminalNotification>) => Effect.Effect<void>) => {
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const scanner = makeOscScanner()
  return {
    push: (chunk: Uint8Array) =>
      Effect.suspend(() => {
        const result = scanner.push(decoder.decode(chunk, { stream: true }))
        if (result.text !== '') tail.push(encoder.encode(result.text))
        return result.notifications.length === 0 ? Effect.void : notify(result.notifications)
      }),
    end: Effect.sync(() => {
      const rest = scanner.flush() + decoder.decode()
      if (rest !== '') tail.push(encoder.encode(rest))
    }),
  }
}

/** The human a call acts for: a person is themselves, an agent or automation the person behind it. */
const humanBehind = (participant: Invocation['participant']): string | null => {
  if (participant.kind === 'human') return participant.id
  return participant.onBehalfOf?.kind === 'human' ? participant.onBehalfOf.id : null
}

/**
 * Records a command's terminal notifications for the human behind the call as one neutral event each, which a center
 * stores if one is loaded. `index` counts the escapes of one execution, so the same escape never becomes two rows, and
 * `execution` names that spawn, so the same command run twice is two notices.
 */
const notifyTerminal = (input: { readonly command: string; readonly execution: string }) => {
  const short = input.command.length <= 200 ? input.command : `${input.command.slice(0, 199)}…`
  let index = 0
  return (found: ReadonlyArray<TerminalNotification>) =>
    Effect.gen(function* () {
      if (found.length === 0) return
      const kernel = yield* Effect.serviceOption(Kernel)
      if (kernel._tag === 'None') return
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      const recipient = invocation._tag === 'Some' ? humanBehind(invocation.value.participant) : null
      if (recipient === null) return
      const thread = invocation._tag === 'Some' ? (invocation.value.scope.thread ?? null) : null
      yield* Effect.forEach(
        found,
        notification =>
          publishShellOsc({
            execution: input.execution,
            command: short,
            thread,
            recipient,
            index: index++,
            title: notification.title,
            body: notification.body,
          }).pipe(Effect.provideService(Kernel, kernel.value)),
        { discard: true },
      )
    }).pipe(
      Effect.catchCause(cause =>
        Effect.logWarning('shell.run: a terminal notification could not be recorded; the output is unaffected', { cause: String(cause) }),
      ),
    )
}

interface Job {
  readonly id: string
  readonly command: string
  /** The thread whose agent started the job; `null` when a person started it outside any thread. */
  readonly thread: string | null
  readonly stdout: Tail
  readonly stderr: Tail
  status: ShellStatus
  exitCode: number | null
  readonly done: Deferred.Deferred<void>
  fiber: Fiber.Fiber<void> | undefined
}

/**
 * Background jobs and the scope they run in. Provided once at the entry point, so a job outlives plugin reloads; the
 * scope closes with the runtime and kills whatever still runs.
 */
export class ShellJobs extends Context.Service<
  ShellJobs,
  { readonly scope: Scope.Scope; readonly jobs: Map<string, Job>; readonly nextId: () => string; readonly lock: Semaphore.Semaphore }
>()('notrecode/tools-core/ShellJobs') {
  static readonly layer: Layer.Layer<ShellJobs> = Layer.effect(
    ShellJobs,
    Effect.gen(function* () {
      let counter = 0
      return { scope: yield* Effect.scope, jobs: new Map<string, Job>(), nextId: () => `job-${++counter}`, lock: Semaphore.makeUnsafe(1) }
    }),
  )
}

/**
 * The ownership ledger's two write operations, called by id: a background job outlives the call that started it, so it is
 * recorded under the thread or the person that asked for it and dropped again when it ends (`leftovers.own` and
 * `leftovers.disown`, `@notrecode/leftovers`). Called by id and never imported, because an installation without that plugin
 * starts and stops its jobs exactly as before, and a ledger that cannot be written is a line in the debug log, never a
 * refused command.
 */
const jobOwnershipId = (job: { readonly id: string; readonly startedAt: number }) => `owned:process/${job.id}@${job.startedAt}`

const ledgerWrite = (effect: Effect.Effect<unknown, WireError, Kernel>) =>
  effect.pipe(
    // An installation without the leftovers plugin answers `UnknownOperation`; that and every other ledger failure are
    // one debug line: the job this describes starts and stops either way.
    Effect.catchCause(cause =>
      Effect.logDebug('shell.run: the ownership ledger did not take this background job; the job runs and stops either way', {
        cause: String(cause),
      }),
    ),
  )

/** Records one background job: the command a person would look for in a process list, where it runs, and who asked. */
const recordJob = Effect.fn('job record')(function* (job: { readonly id: string; readonly startedAt: number; readonly command: string; readonly cwd: string }) {
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation
  return yield* ledgerWrite(
    kernel.invokeEncoded('leftovers.own', {
      kind: 'process',
      key: `${job.id}@${job.startedAt}`,
      title: `background job ${job.id}`,
      detail: `${job.command} in ${job.cwd}`,
      owner: {
        thread: invocation.scope.thread ?? null,
        by: { id: invocation.participant.id, kind: invocation.participant.kind },
        test: false,
        // The job is a child of this process, so the record carries no pid of its own to prove later.
        pid: null,
        since: job.startedAt,
      },
      pid: null,
    }),
  )
})

/** Drops the record of a job that exited or was killed: nothing outlives the owner that asked for it. */
const forgetJob = (id: string) => Kernel.pipe(Effect.flatMap(kernel => ledgerWrite(kernel.invokeEncoded('leftovers.disown', { id }))))

/** Names that usually hold credentials. The shell gets everything else, so tools behave as in the user's terminal. */
const secretName = /SECRET|TOKEN|PASSW|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|DSN/iu
/** Matches the pattern but carries a socket path, not a secret: version control over SSH needs it. */
const keptNames = new Set(['SSH_AUTH_SOCK'])

const withoutSecrets = (environment: Record.ReadonlyRecord<string, string | undefined>) =>
  Record.filter(environment, (value, name): value is string => value !== undefined && !(secretName.test(name) && !keptNames.has(name)))

interface Outcome {
  readonly status: ShellStatus
  readonly exitCode: number | null
}

export interface ShellOptions {
  /** Base environment before secrets are removed. */
  readonly environment: Record.ReadonlyRecord<string, string | undefined>
  /** `true` runs `/bin/sh -c`; a path names another POSIX shell. */
  readonly shell: boolean | string
  /** A foreground command past its timeout keeps running as a background job instead of being killed. Default false. */
  readonly timedOutToBackground?: boolean | undefined
}

export const shellContributions = Effect.fn('shell contributions')(function* (options: {
  readonly resolve: Resolver
  readonly limits: ToolLimits
  readonly shell: Partial<ShellOptions> | undefined
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const registry = yield* ShellJobs
  const { resolve, limits } = options
  /** `NOTRECODE_SHELL` names a POSIX shell to use instead of the platform default (cmd.exe on Windows): Git Bash there. */
  const namedShell = yield* Config.option(Config.String('NOTRECODE_SHELL')).pipe(Effect.orElseSucceed(() => Option.none<string>()))
  const shell = options.shell?.shell ?? (Option.getOrElse(namedShell, () => '') || true)
  /**
   * Resolved per call: a shared server answers with the calling thread's terminal environment, this process's when it
   * has no session. An explicit `environment` option wins, so a test or an embedder can pin it.
   */
  const environment = Effect.gen(function* () {
    if (options.shell?.environment !== undefined) return withoutSecrets(options.shell.environment)
    const kernel = yield* Kernel

    return withoutSecrets((yield* kernel.invoke(shellEnvironment, {})).env)
  })

  const run = (params: {
    readonly command: string
    readonly cwd: string
    readonly stdout: Tail
    readonly stderr: Tail
    readonly timeoutMs: number | undefined
    readonly spawned?: Deferred.Deferred<void>
  }) =>
    Effect.gen(function* () {
      const decision = yield* claimSpawnSlot(params.command)
      if (decision._tag === 'Refused')
        return yield* new CommandLimitReached({
          command: decision.command,
          limit: decision.limit.command,
          max: decision.limit.max,
          running: decision.running,
          reason: decision.reason,
          message: decision.message,
          hint: decision.hint,
        })
      const release = decision._tag === 'Granted' ? releaseSpawnSlot(decision.ticket) : Effect.void
      return yield* Effect.gen(function* () {
        const env = yield* environment
        // One spawn is one execution, named before the process starts: the escapes it prints belong to this launch,
        // so the same command run again is a second notice rather than a replay of the first.
        const execution = WallClock.randomId()
        const outcome = yield* Effect.scoped(
          Effect.gen(function* () {
            const handle = yield* spawner.spawn(
              ChildProcess.make(params.command, { cwd: params.cwd, env, extendEnv: false, shell, stdin: 'ignore', forceKillAfter: '1 second' }),
            )
            if (params.spawned !== undefined) yield* Deferred.succeed(params.spawned, undefined)
            const notify = notifyTerminal({ command: params.command, execution })
            const drain = (stream: Stream.Stream<Uint8Array, PlatformError.PlatformError>, tail: Tail) => {
              const filter = escapeFilter(tail, notify)
              return Effect.ensuring(Stream.runForEach(stream, filter.push), filter.end)
            }
            const finished = Effect.all([handle.exitCode, drain(handle.stdout, params.stdout), drain(handle.stderr, params.stderr)], {
              concurrency: 'unbounded',
            }).pipe(Effect.map(([exitCode]): Outcome => ({ status: 'exited', exitCode: Number(exitCode) })))
            // On timeout the scope closes, which kills the process group and waits for it.
            const finishedOutcome =
              params.timeoutMs === undefined
                ? yield* finished
                : Option.getOrElse(yield* Effect.timeoutOption(finished, Duration.millis(params.timeoutMs)), (): Outcome => ({
                    status: 'timedOut',
                    exitCode: null,
                  }))

            return finishedOutcome
          }),
        )
        // A command that exits nonzero is still a successful effect, so the outcome is recorded on the span as data: the
        // status always, the exit code only when the child exited. Nothing else of the call goes with it.
        yield* Effect.annotateCurrentSpan('shell.status', outcome.status)
        if (outcome.exitCode !== null) yield* Effect.annotateCurrentSpan('shell.exit_code', outcome.exitCode)

        return outcome
      }).pipe(
        Effect.mapError(error =>
          error instanceof CommandLimitReached
            ? error
            : new ShellFailure({
                command: params.command,
                message: error.message,
                hint: 'The command could not start or its output could not be read. Check that `cwd` exists and the program is installed.',
              }),
        ),
        // The slot stays held until the scope closed and the child's group is gone.
        Effect.ensuring(release),
      )
    }).pipe(Effect.withSpan('shell run'))

  const output = (tails: { readonly stdout: Tail; readonly stderr: Tail }) => {
    const stdout = tails.stdout.snapshot()
    const stderr = tails.stderr.snapshot()
    return { stdout: stdout.text, stderr: stderr.text, stdoutDropped: stdout.dropped, stderrDropped: stderr.dropped }
  }

  const snapshot = (job: Job): ShellJob => ({ jobId: job.id, command: job.command, status: job.status, exitCode: job.exitCode, ...output(job) })

  const timeoutOf = (requested: number | undefined, fallback: number | undefined) => {
    const timeout = requested ?? fallback
    return timeout === undefined ? undefined : Math.min(timeout, limits.shellMaxTimeoutMs)
  }

  const runningJobs = () => Array.from(registry.jobs.values()).filter(job => job.status === 'running').length

  const jobLimitError = (running: number) =>
    new JobLimitReached({
      running,
      limit: limits.shellMaxBackgroundJobs,
      hint: `${running} background job(s) already run (the limit is ${limits.shellMaxBackgroundJobs}). Wait for one with shell.output (wait: true) or stop one with shell.kill, then start this again.`,
    })

  const startJob = (params: {
    readonly command: string
    readonly cwd: string
    readonly stdout: Tail
    readonly stderr: Tail
    readonly timeoutMs: number | undefined
  }) =>
    Effect.gen(function* () {
      const job: Job = {
        id: registry.nextId(),
        command: params.command,
        thread: (yield* CurrentInvocation).scope.thread ?? null,
        stdout: params.stdout,
        stderr: params.stderr,
        status: 'running',
        exitCode: null,
        done: yield* Deferred.make<void>(),
        fiber: undefined,
      }
      const startedAt = yield* Clock.currentTimeMillis
      // Who asked for it: the ledger is what names this job once that thread is archived or that person's CLI is gone.
      yield* recordJob({ id: job.id, startedAt, command: params.command, cwd: params.cwd })
      const ownership = jobOwnershipId({ id: job.id, startedAt })
      const spawned = yield* Deferred.make<void>()
      let failure: ShellFailure | CommandLimitReached | undefined
      job.fiber = yield* run({
        command: params.command,
        cwd: params.cwd,
        stdout: params.stdout,
        stderr: params.stderr,
        timeoutMs: params.timeoutMs,
        spawned,
      }).pipe(
        Effect.matchEffect({
          onSuccess: outcome =>
            Effect.sync(() => {
              job.status = outcome.status
              job.exitCode = outcome.exitCode
            }),
          onFailure: error =>
            Effect.sync(() => {
              failure = error
              job.status = 'spawnFailed'
              job.stderr.push(new TextEncoder().encode(`\n${error.message}\n`))
            }),
        }),
        Effect.onInterrupt(() =>
          Effect.sync(() => {
            job.status = 'killed'
          }),
        ),
        Effect.ensuring(Effect.all([Deferred.succeed(job.done, undefined), forgetJob(ownership)], { discard: true })),
        Effect.forkIn(registry.scope),
      )

      return { job, spawned, failure: () => failure }
    })

  const runShell = contribute(shellRun).impl({
    name: 'run',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const cwd = (yield* resolve(input.cwd ?? '.')).absolute
        const tails = { stdout: makeTail(limits.shellOutputBytes), stderr: makeTail(limits.shellOutputBytes) }
        const keepOnTimeout = (input.onTimeout ?? (options.shell?.timedOutToBackground === true ? 'background' : 'kill')) === 'background'
        if (input.background !== true && !keepOnTimeout) {
          const outcome = yield* run({ command: input.command, cwd, ...tails, timeoutMs: timeoutOf(input.timeoutMs, limits.shellTimeoutMs) })
          return { _tag: 'Completed', ...outcome, ...output(tails) } as const
        }
        if (input.background !== true) {
          const start = yield* startJob({ command: input.command, cwd, ...tails, timeoutMs: undefined })
          const timeoutMs = timeoutOf(input.timeoutMs, limits.shellTimeoutMs)
          const settled =
            timeoutMs === undefined
              ? Option.some(yield* Deferred.await(start.job.done))
              : yield* Effect.timeoutOption(Deferred.await(start.job.done), Duration.millis(timeoutMs))
          if (Option.isSome(settled)) {
            const failure = start.failure()
            if (failure !== undefined) return yield* failure
            const outcome: Outcome = { status: start.job.status, exitCode: start.job.exitCode }
            yield* Effect.annotateCurrentSpan('shell.status', outcome.status)
            if (outcome.exitCode !== null) yield* Effect.annotateCurrentSpan('shell.exit_code', outcome.exitCode)
            return { _tag: 'Completed', ...outcome, ...output(tails) } as const
          }
          const capacity = yield* registry.lock.withPermit(
            Effect.sync(() => {
              const running = runningJobs()
              if (running >= limits.shellMaxBackgroundJobs) return { kept: false as const, running }
              registry.jobs.set(start.job.id, start.job)
              return { kept: true as const, running }
            }),
          )
          if (!capacity.kept) {
            if (start.job.fiber !== undefined) yield* Fiber.interrupt(start.job.fiber)
            start.job.stderr.push(new TextEncoder().encode(`\n${jobLimitError(capacity.running).hint}\n`))
            return { _tag: 'Completed', status: 'timedOut', exitCode: null, ...output(tails) } as const
          }
          return { _tag: 'Backgrounded', jobId: start.job.id, status: start.job.status, exitCode: start.job.exitCode, ...output(tails) } as const
        }
        return yield* registry.lock.withPermit(
          Effect.gen(function* () {
            const running = runningJobs()
            if (running >= limits.shellMaxBackgroundJobs) return yield* jobLimitError(running)
            const start = yield* startJob({ command: input.command, cwd, ...tails, timeoutMs: timeoutOf(input.timeoutMs, undefined) })
            // Returns once the process runs, so a job id always names a live or finished process and a spawn failure reaches the caller.
            yield* Effect.raceFirst(Deferred.await(start.spawned), Deferred.await(start.job.done))
            const failure = start.failure()
            if (failure !== undefined && !(yield* Deferred.isDone(start.spawned))) return yield* failure

            registry.jobs.set(start.job.id, start.job)
            return { _tag: 'Started', jobId: start.job.id } as const
          }),
        )
      }),
  })

  /**
   * A job belongs to the thread whose agent started it: its output is a build or a deploy log and its process is that
   * thread's server. Another thread's agent gets the answer a missing id gets, so a job's existence never crosses
   * threads; a person reaches every job, and a job started outside a thread belongs to nobody in particular.
   */
  const findJob = (call: { readonly jobId: string; readonly invocation: Invocation }) =>
    Effect.suspend(() => {
      const job = registry.jobs.get(call.jobId)
      const hidden = job !== undefined && job.thread !== null && call.invocation.participant.kind !== 'human' && call.invocation.scope.thread !== job.thread
      return job === undefined || hidden
        ? Effect.fail(
            new JobNotFound({ jobId: call.jobId, hint: 'No such background job in this installation: start one with shell.run and background: true.' }),
          )
        : Effect.succeed(job)
    })

  const readOutput = contribute(shellOutput).impl({
    name: 'output',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const job = yield* findJob({ jobId: input.jobId, invocation: yield* CurrentInvocation })
        if (input.wait === true) yield* Effect.timeoutOption(Deferred.await(job.done), Duration.millis(timeoutOf(input.timeoutMs, limits.shellTimeoutMs) ?? 0))

        return snapshot(job)
      }),
  })

  const kill = contribute(shellKill).impl({
    name: 'kill',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const job = yield* findJob({ jobId: input.jobId, invocation: yield* CurrentInvocation })
        if (job.fiber !== undefined) yield* Fiber.interrupt(job.fiber)
        // A fiber interrupted before its first step runs no handlers: settle the job here too.
        if (job.status === 'running') job.status = 'killed'
        yield* Deferred.succeed(job.done, undefined)

        return snapshot(job)
      }),
  })

  return [runShell, readOutput, kill]
})
