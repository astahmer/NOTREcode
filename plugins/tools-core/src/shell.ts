import { contribute } from '@notrecode/kernel/contribution'
import { type WireError } from '@notrecode/kernel/errors'
import { CallerGrant, CurrentInvocation, type Invocation, Participants, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { AwaitedResult } from '@notrecode/runtime-contracts/awaited-result'
import { callingAgent } from '@notrecode/runtime-contracts/calling-agent'
import { CommandText } from '@notrecode/runtime-contracts/command-text'
import { CommandHandoff, CommandNotice, MessageWaiting } from '@notrecode/runtime-contracts/message-waiting'
import { OutputSoFar } from '@notrecode/runtime-contracts/output-so-far'
import { makeOscScanner, type TerminalNotification } from '@notrecode/inbox/osc'
import {
  Clock,
  Config,
  Context,
  Deferred,
  Duration,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  type PlatformError,
  Record,
  type Scope,
  Semaphore,
  Stream,
} from 'effect'
import { ChildProcess, ChildProcessSpawner } from 'effect/process'
import {
  CommandLimitReached,
  JobLimitReached,
  JobNotFound,
  type ShellJob,
  shellEndThreadJobs,
  shellEnvironment,
  shellKill,
  shellOutput,
  shellRun,
  type shellStatuses,
  shellThreadJobs,
  ShellFailure,
} from './contracts.ts'
import type { ToolLimits } from './limits.ts'
import { type LostJobs, shortCommand } from './lost-jobs.ts'
import { publishShellOsc } from './notification.ts'
import { withoutContextVariables } from './context-env.ts'
import { claimSpawnSlot, releaseSpawnSlot } from './spawn-guard.ts'
import type { Resolver } from './workspace.ts'
import { repositoryHolder } from './repository-wait.ts'
import type { ToolsConfig } from './builtin.ts'
import { WrittenCommand } from './written-command.ts'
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

/** The human a call acts for: a person is themselves, an agent or trigger the person behind it. */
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
  const short = shortCommand(input.command)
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
  pid?: number
  warning?: string
  readonly warnAfter: number
  readonly id: string
  /** Names the job across processes, where `id` starts again at `job-1`. */
  readonly key: string
  /** As its caller wrote it, without what the harness puts around it to run it (`WrittenCommand`). */
  readonly command: string
  /** The thread whose agent started the job; `null` when a person started it outside any thread. */
  readonly thread: string | null
  /** Who started it: the agent whose turn asked (`callingAgent`), else the caller itself. */
  readonly startedBy: string
  readonly startedAt: number
  /** Null while it runs. */
  endedAt: number | null
  readonly stdout: Tail
  readonly stderr: Tail
  status: ShellStatus
  exitCode: number | null
  /** The thread's agent read the job's end or stopped the job itself, so nothing is left to tell it. */
  seen: boolean
  /** Agent reads that wait for the end right now: they answer with it. */
  waiting: number
  /** A person stopped the job, which its agent does not know. */
  stoppedByPerson: boolean
  /** The server closing stopped the job: the next start tells its thread (`lost-jobs.ts`). */
  stoppedByServer: boolean
  readonly done: Deferred.Deferred<void>
  fiber: Fiber.Fiber<void> | undefined
}

/**
 * Background commands and the scope they run in. Provided once at the entry point, so a job outlives plugin reloads; the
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
 * The ownership ledger's two write operations, called by id: a background command outlives the call that started it, so it is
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
      Effect.logDebug('shell.run: the ownership ledger did not take this background command; the job runs and stops either way', {
        cause: String(cause),
      }),
    ),
  )

/** Records one background command: the command a person would look for in a process list, where it runs, and who asked. */
const recordJob = Effect.fn('job record')(function* (job: { readonly id: string; readonly startedAt: number; readonly command: string; readonly cwd: string }) {
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation
  return yield* ledgerWrite(
    kernel.invokeEncoded('leftovers.own', {
      kind: 'process',
      key: `${job.id}@${job.startedAt}`,
      title: `background command ${job.id}`,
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
export const forgetJob = (id: string) => Kernel.pipe(Effect.flatMap(kernel => ledgerWrite(kernel.invokeEncoded('leftovers.disown', { id }))))

/** How a job ended, in the words its thread reads. */
const endOf = (job: Job): string => {
  if (job.status === 'exited') return `ended with exit code ${String(job.exitCode)}`
  if (job.status === 'timedOut') return 'was stopped at its timeout'
  if (job.status === 'killed') return 'was stopped by a person'
  return 'could not start'
}

/** Says when a job ended, once, to whoever waits for it. */
const settleJob = Effect.fnUntraced(function* (job: Job) {
  job.endedAt ??= yield* Clock.currentTimeMillis
  yield* Deferred.succeed(job.done, undefined)
})

/**
 * Tells the thread whose agent started a job that it ended: one queued message, sent at once on an idle thread and after
 * the running turn otherwise (`agent.queue.add`, called by id: without the agent loop the job is only read with
 * shell.output). Silent when the agent already knows the end, and when the server stopping is what killed the job: the
 * next server says that one.
 */
const announceEnd = Effect.fn('job end announce')(function* (job: Job) {
  if (job.seen || job.waiting > 0 || (job.status === 'killed' && !job.stoppedByPerson)) return
  const kernel = yield* Kernel
  const invocation = yield* CurrentInvocation
  yield* kernel
    .invokeEncoded('agent.queue.add', {
      threadId: job.thread,
      text: `Background command ${job.id} ${endOf(job)}: ${shortCommand(job.command)}\n\nRead its output with shell.output (jobId "${job.id}").`,
      clientId: `shell-job:${job.id}@${job.startedAt}`,
    })
    .pipe(
      withInvocation({
        participant: { id: 'tools-core', kind: 'automation', onBehalfOf: invocation.participant },
        scope: invocation.scope,
        correlationId: `shell-job:${job.id}`,
      }),
      Effect.provideService(CallerGrant, undefined),
      Effect.catchCause(cause =>
        Effect.logWarning(`shell.run: the end of ${job.id} could not be posted to its thread; read it with shell.output`, { cause: String(cause) }),
      ),
    )
})

/** Names that usually hold credentials. The shell gets everything else, so tools behave as in the user's terminal. */
const secretName = /SECRET|TOKEN|PASSW|PASSPHRASE|API_?KEY|ACCESS_?KEY|PRIVATE_?KEY|CREDENTIAL|AUTH|COOKIE|SESSION|DSN/iu
/** Matches the pattern but carries a socket path, not a secret: version control over SSH needs it. */
const keptNames = new Set(['SSH_AUTH_SOCK'])

const withoutSecrets = (environment: Record.ReadonlyRecord<string, string | undefined>) =>
  Record.filter(withoutContextVariables(environment), (_value, name) => !(secretName.test(name) && !keptNames.has(name)))

interface Outcome {
  readonly status: ShellStatus
  readonly exitCode: number | null
}

export interface ShellOptions {
  readonly warningMs?: ToolsConfig['shellWarningMs']
  /** Base environment before secrets are removed. */
  readonly environment: Record.ReadonlyRecord<string, string | undefined>
  /** `true` runs `/bin/sh -c`; a path names another POSIX shell. */
  readonly shell: boolean | string
  /** A foreground command past its timeout keeps running as a background command instead of being killed. Default false. */
  readonly timedOutToBackground?: boolean | undefined
  /**
   * How long a foreground command of an agent's turn holds that turn before it goes on as a background command, in
   * milliseconds; 0 never moves one. Default 30 s, as for Claude Code (`agent-runtimes.claudeDetachAfterMs`).
   */
  readonly detachAfterMs?: number | undefined
}

const warningDelay = (command: string, limits: ShellOptions['warningMs']) => {
  const words = command.trim().split(/\s+/u)
  if (words[0]?.split('/').at(-1) === 'jj') {
    if (words[1] === 'status' || words[1] === 'st') return limits?.jjStatus ?? 10_000
    if (words[1] === 'workspace' && words[2] === 'add') return limits?.workspaceCreation ?? 60_000
  }
  return limits?.general ?? 60_000
}

const defaultDetachAfterMs = 30_000

/**
 * How long a command runs before a person's waiting message moves it to the background: a quick one ends sooner than the
 * agent could read about its job.
 */
const makesWayAfterMs = 2_000

/** How long a stopped command's process group has to clean up (git and package managers hold lock files) before it is killed. */
const endGrace = '3 seconds'

export const shellContributions = Effect.fn('shell contributions')(function* (options: {
  readonly resolve: Resolver
  readonly limits: ToolLimits
  readonly shell: Partial<ShellOptions> | undefined
  /** The commands arrive wrapped by the sandbox. */
  readonly sandboxed: boolean
  /** Where a server writes down the jobs it runs for agents, so a stop that ends them is told; absent, none is. */
  readonly lost: LostJobs | undefined
}) {
  const fs = yield* FileSystem.FileSystem
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const registry = yield* ShellJobs
  const { resolve, limits, lost } = options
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
    readonly job?: Job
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
              ChildProcess.make(params.command, { cwd: params.cwd, env, extendEnv: false, shell, stdin: 'ignore', forceKillAfter: endGrace }),
            )
            if (params.job) params.job.pid = handle.pid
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

  /** What a command cut in the foreground leaves its turn, once it ended: what it printed until then. */
  const leaveOutput = (tails: { readonly stdout: Tail; readonly stderr: Tail }) =>
    Effect.flatMap(OutputSoFar, leave => leave({ _tag: 'Completed', status: 'killed', exitCode: null, ...output(tails) }))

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
      hint: `${running} background command(s) already run (the limit is ${limits.shellMaxBackgroundJobs}). Wait for one with shell.output (wait: true) or stop one with shell.kill, then start this again.`,
    })

  const startJob = (params: {
    readonly command: string
    readonly cwd: string
    readonly stdout: Tail
    readonly stderr: Tail
    readonly timeoutMs: number | undefined
  }) =>
    Effect.gen(function* () {
      const command = WrittenCommand.of(params.command, { sandboxed: options.sandboxed })
      const startedAt = yield* Clock.currentTimeMillis
      const invocation = yield* CurrentInvocation
      const job: Job = {
        id: registry.nextId(),
        key: WallClock.randomId(),
        warnAfter: warningDelay(command, options.shell?.warningMs),
        command,
        thread: invocation.scope.thread ?? null,
        startedBy: (yield* callingAgent) ?? invocation.participant.id,
        startedAt,
        endedAt: null,
        stdout: params.stdout,
        stderr: params.stderr,
        status: 'running',
        exitCode: null,
        seen: false,
        waiting: 0,
        stoppedByPerson: false,
        stoppedByServer: false,
        done: yield* Deferred.make<void>(),
        fiber: undefined,
      }
      // Who asked for it: the ledger is what names this job once that thread is archived or that person's CLI is gone.
      yield* recordJob({ id: job.id, startedAt, command, cwd: params.cwd })
      const ownership = jobOwnershipId({ id: job.id, startedAt })
      const spawned = yield* Deferred.make<void>()
      let failure: ShellFailure | CommandLimitReached | undefined
      job.fiber = yield* run({
        command: params.command,
        cwd: params.cwd,
        stdout: params.stdout,
        stderr: params.stderr,
        timeoutMs: params.timeoutMs,
        job,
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
          Effect.suspend(() => {
            job.status = 'killed'
            job.stoppedByServer = !job.seen && !job.stoppedByPerson

            return job.stoppedByServer && lost !== undefined ? lost.stopped(job.key) : Effect.void
          }),
        ),
        Effect.ensuring(Effect.all([settleJob(job), forgetJob(ownership)], { discard: true })),
        Effect.forkIn(registry.scope),
      )

      return { job, spawned, failure: () => failure }
    })

  const watch = Effect.fnUntraced(function* (job: Job, foreground: boolean) {
    const elapsed = (yield* Clock.currentTimeMillis) - job.startedAt
    if (elapsed < job.warnAfter) yield* Effect.sleep(job.warnAfter - elapsed)
    if (job.status !== 'running') return
    const seconds = Math.floor(((yield* Clock.currentTimeMillis) - job.startedAt) / 1000)
    const holder = job.pid !== undefined && /^(?:\S+\/)?jj\s/u.test(job.command) ? yield* repositoryHolder(fs, job.pid) : undefined
    if (job.status !== 'running') return
    job.warning = holder === undefined ? 'Taking longer than usual' : 'Taking longer than usual · waiting for the repository lock'
    const action = foreground
      ? 'No background slot is free. The command stays in the foreground. Leave it running or stop the call.'
      : 'Read output with shell.output, stop with shell.kill or leave it running.'
    const notify = yield* CommandNotice
    notify(`${job.id} (${CommandText.name(job.command)}) · ${seconds}s · ${job.warning}${holder === undefined ? '' : ` (PID ${holder})`}. ${action}`)
  })

  const observeJob = Effect.fnUntraced(function* (job: Job, foreground: boolean) {
    if ((yield* Clock.currentTimeMillis) - job.startedAt >= job.warnAfter) return yield* watch(job, foreground)
    yield* Effect.raceFirst(Deferred.await(job.done), watch(job, foreground)).pipe(Effect.forkIn(registry.scope))
  })

  /** Keeps a job for shell.output and shell.kill, and tells the thread of the agent that started it when it ends. */
  const keepJob = (start: { readonly job: Job }) =>
    Effect.gen(function* () {
      const { job } = start
      const { startedAt } = job
      registry.jobs.set(job.id, job)
      yield* observeJob(job, false)
      const invocation = yield* CurrentInvocation
      if (invocation.participant.kind !== 'agent' || job.thread === null) return
      if (lost !== undefined) {
        const pid = job.pid === undefined ? null : Number(job.pid)
        const ownership = jobOwnershipId({ id: job.id, startedAt })
        yield* lost.keep({ key: job.key, id: job.id, ownership, command: job.command, pid, startedAt, thread: job.thread, invocation })
      }
      yield* Effect.forkIn(
        Effect.gen(function* () {
          yield* Deferred.await(job.done)
          yield* announceEnd(job)
          // Dropped only after the thread was told: a server that dies in between leaves the row for the next one.
          if (lost !== undefined && !job.stoppedByServer) yield* lost.forget(job.key)
        }),
        registry.scope,
      )
    })

  /**
   * How this foreground call may leave its turn, or `undefined` when it holds it to its end: after `afterMs` (`null` when
   * its own timeout comes first), or once a person's message waits. Only an agent's turn is moved on: a person, or a
   * program whose next step reads the result, waits for what it asked for. `onTimeout: "kill"` keeps a command in the
   * foreground.
   */
  const detachOf = Effect.fnUntraced(function* (input: typeof shellRun.input.Type) {
    const invocation = yield* CurrentInvocation
    const configured = options.shell?.detachAfterMs ?? defaultDetachAfterMs
    const after = Math.min(configured, warningDelay(WrittenCommand.of(input.command, { sandboxed: options.sandboxed }), options.shell?.warningMs))
    const inTurn = invocation.participant.kind === 'agent' && invocation.scope.thread !== undefined
    if (!inTurn || after === 0 || input.onTimeout === 'kill' || (yield* AwaitedResult)) return undefined
    const own = timeoutOf(input.timeoutMs, undefined)

    return { afterMs: own !== undefined && own <= after ? null : after }
  })

  const runShell = contribute(shellRun).impl({
    name: 'run',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const cwd = (yield* resolve(input.cwd ?? '.')).absolute
        const tails = { stdout: makeTail(limits.shellOutputBytes), stderr: makeTail(limits.shellOutputBytes) }
        const keepOnTimeout = (input.onTimeout ?? (options.shell?.timedOutToBackground === true ? 'background' : 'kill')) === 'background'
        const detach = yield* detachOf(input)
        const startedAt = yield* Clock.currentTimeMillis
        const took = Effect.map(Clock.currentTimeMillis, now => ({ durationMs: Math.max(0, now - startedAt) }))
        if (input.background !== true && !keepOnTimeout && detach === undefined) {
          const outcome = yield* run({ command: input.command, cwd, ...tails, timeoutMs: timeoutOf(input.timeoutMs, limits.shellTimeoutMs) }).pipe(
            Effect.onInterrupt(() => leaveOutput(tails)),
          )
          return { _tag: 'Completed', ...outcome, ...output(tails), ...(yield* took) } as const
        }
        if (input.background !== true) {
          const timeoutMs = timeoutOf(input.timeoutMs, limits.shellTimeoutMs) ?? limits.shellMaxTimeoutMs
          // The wait and the deadline are two things: a command that is moved keeps the timeout its caller named, and one
          // whose caller named none is no longer held to the foreground's default.
          const deadlineMs = keepOnTimeout ? undefined : timeoutOf(input.timeoutMs, undefined)
          const waitMs = detach === undefined || detach.afterMs === null ? timeoutMs : Math.min(timeoutMs, detach.afterMs)
          const makesWay = detach === undefined ? Effect.never : Effect.andThen(Effect.sleep(makesWayAfterMs), yield* MessageWaiting)
          const start = yield* startJob({ command: input.command, cwd, ...tails, timeoutMs: deadlineMs })
          const stop = Effect.suspend(() => (start.job.fiber === undefined ? Effect.void : Fiber.interrupt(start.job.fiber)))
          const offer = yield* CommandHandoff
          let requested = false
          const immediate =
            detach === undefined || offer === undefined
              ? Effect.never
              : Effect.andThen(
                  offer(stop),
                  Effect.sync(() => {
                    requested = true
                  }),
                )
          // Until it is kept as a job the command belongs to this call: a stopped turn stops it.
          /** Whether the command ended before its wait did, or before it made way for a message. */
          const settle = (leave: Effect.Effect<void>) =>
            Effect.raceFirst(Effect.as(Deferred.await(start.job.done), true), Effect.as(leave, false)).pipe(
              Effect.onInterrupt(() => Effect.andThen(stop, leaveOutput(tails))),
            )
          const completed = Effect.gen(function* () {
            const failure = start.failure()
            if (failure !== undefined) return yield* failure
            const outcome: Outcome = { status: start.job.status, exitCode: start.job.exitCode }
            yield* Effect.annotateCurrentSpan('shell.status', outcome.status)
            if (outcome.exitCode !== null) yield* Effect.annotateCurrentSpan('shell.exit_code', outcome.exitCode)

            return { _tag: 'Completed', ...outcome, ...output(tails), ...(yield* took) } as const
          })
          // A command whose own timeout comes first is ended by it, so only a message moves it.
          const waited = detach?.afterMs === null && !keepOnTimeout ? Effect.never : Effect.sleep(waitMs)
          if (yield* settle(Effect.raceFirst(waited, Effect.raceFirst(immediate, makesWay)))) return yield* completed
          const keep = registry.lock.withPermit(
            Effect.gen(function* () {
              const running = runningJobs()
              if (running >= limits.shellMaxBackgroundJobs) return { kept: false as const, running }
              yield* keepJob(start)

              return { kept: true as const, running }
            }),
          )
          let capacity = yield* keep
          if (!capacity.kept && !requested) {
            start.job.stderr.push(new TextEncoder().encode('\nNo background slot is free. Staying in the foreground.\n'))
            yield* observeJob(start.job, true)
            // A message sent now still moves it, if a slot is free by then.
            if (yield* settle(immediate)) return yield* completed
            capacity = yield* keep
          }
          if (!capacity.kept) {
            yield* stop
            start.job.stderr.push(
              new TextEncoder().encode(`\nCould not move to the background. The command was stopped. ${jobLimitError(capacity.running).hint}\n`),
            )
            return { _tag: 'Completed', status: start.job.status, exitCode: start.job.exitCode, ...output(tails) } as const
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

            yield* keepJob(start)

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
      const hidden =
        job !== undefined && job.thread !== null && !Participants.actsAsPerson(call.invocation.participant) && call.invocation.scope.thread !== job.thread
      return job === undefined || hidden
        ? Effect.fail(
            new JobNotFound({ jobId: call.jobId, hint: 'No such background command in this installation: start one with shell.run and background: true.' }),
          )
        : Effect.succeed(job)
    })

  const readOutput = contribute(shellOutput).impl({
    name: 'output',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const job = yield* findJob({ jobId: input.jobId, invocation })
        const byAgent = invocation.participant.kind === 'agent'
        if (input.wait === true) {
          if (byAgent) job.waiting++
          yield* Effect.timeoutOption(Deferred.await(job.done), Duration.millis(timeoutOf(input.timeoutMs, limits.shellTimeoutMs) ?? 0)).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                if (!byAgent) return
                job.waiting--
                // Said in the same step, so the announcement never finds a waiter gone and its answer not yet given.
                if (job.status !== 'running') job.seen = true
              }),
            ),
          )
        }
        const read = snapshot(job)
        if (byAgent && read.status !== 'running') job.seen = true

        return read
      }),
  })

  const endJob = Effect.fnUntraced(function* (job: Job) {
    if (job.fiber !== undefined) yield* Fiber.interrupt(job.fiber)
    // A fiber interrupted before its first step runs no handlers: settle the job here too.
    if (job.status === 'running') job.status = 'killed'
    yield* settleJob(job)
  })

  const kill = contribute(shellKill).impl({
    name: 'kill',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        const invocation = yield* CurrentInvocation
        const job = yield* findJob({ jobId: input.jobId, invocation })
        // Said before the job ends: its announcement reads who stopped it.
        if (invocation.participant.kind === 'agent') job.seen = true
        else if (job.status === 'running') job.stoppedByPerson = true
        yield* endJob(job)

        return snapshot(job)
      }),
  })

  const running = (matches: (job: Job) => boolean) => Array.from(registry.jobs.values()).filter(job => job.status === 'running' && matches(job))
  const named = (job: Job) => ({
    ...(job.status === 'running' && job.warning !== undefined ? { warning: job.warning } : {}),
    jobId: job.id,
    name: CommandText.name(job.command),
    startedAt: job.startedAt,
    startedBy: job.startedBy,
  })

  const threadJobs = contribute(shellThreadJobs).impl({
    name: 'thread-jobs',
    strength: 'default',
    run: input =>
      Effect.sync(() => ({
        own: running(job => job.thread === input.threadId).map(named),
        unattributed: running(job => job.thread === null).map(named),
        ended: Array.from(registry.jobs.values()).flatMap(job =>
          job.thread === input.threadId && job.endedAt !== null ? [{ ...named(job), endedAt: job.endedAt, status: job.status, exitCode: job.exitCode }] : [],
        ),
      })),
  })

  const endThreadJobs = contribute(shellEndThreadJobs).impl({
    name: 'end-thread-jobs',
    strength: 'default',
    run: input =>
      Effect.gen(function* () {
        // Under the lock a start takes: a job kept meanwhile is either in this list or started after the stop.
        const jobs = yield* registry.lock.withPermit(
          Effect.sync(() => running(job => job.thread === input.threadId && (input.jobId === undefined || job.id === input.jobId))),
        )
        yield* Effect.forEach(
          jobs,
          job =>
            Effect.suspend(() => {
              // The caller tells the thread, so no message of its own starts a new turn after the stop.
              job.seen = true
              return endJob(job)
            }),
          { concurrency: 'unbounded', discard: true },
        )

        return { ended: jobs.map(named) }
      }),
  })

  return [runShell, readOutput, kill, threadJobs, endThreadJobs, ...(lost === undefined ? [] : [lost.onRecover])]
})
