import { BackgroundCommands } from '@notrecode/agent-loop/background-commands'
import { AgentLoopFailure, agentBackgroundCommands, agentInterrupt, agentRun, agentsGet, agentStopBackgroundCommand } from '@notrecode/agent-loop/contracts'
import { deliveryUncertain } from '@notrecode/agent-loop/delivery-uncertain'
import { agentTurnEnding, agentTurnRoom, QueueFailure } from '@notrecode/agent-loop/queue'
import { ThreadSettings } from '@notrecode/agent-loop/thread-settings'
import { agentExternalRoom } from '@notrecode/agent-runtime-contracts/accounts'
import { accountsOfProfile } from '@notrecode/agent-runtime-contracts/profile-accounts'
import { Host } from '@notrecode/host'
import { contribute, type Contribution, type EachContribution } from '@notrecode/kernel/contribution'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { callingAgent } from '@notrecode/runtime-contracts/calling-agent'
import { shellThreadJobs } from '@notrecode/tools-core/contracts'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import {
  type RunDetail,
  RunStateConflict,
  RunStates,
  runsStop,
  runsGet,
  runsList,
  runsRecord,
  runsRecover,
  runsRelease,
  runsRetry,
  runsWatch,
} from '@notrecode/runs/contracts'
import { Effect, FileSystem, Option, Path, Stream } from 'effect'
import { ClaudeSessions } from '../claude-session.ts'
import { ExternalReceipt, intentStep, launchStep, warmStep } from '../external-receipt.ts'
import { KeeperClient } from '../keeper/client.ts'
import { ExternalThreadHistory } from '../history.ts'
import { cliModel } from '../protocols.ts'
import { profileUnlessDeleted } from '../profile-accounts.ts'
import { threadRoute } from '../thread-route.ts'
import { StopTask } from '../stop-task.ts'
import { UnreadNotice } from '../unread-notice.ts'
import { runErrorTags, runsFailure } from './run-common.ts'
import type { ContributionDomain, RuntimeSources } from './sources.ts'

/** The run id an automatic resume of a lost turn starts under: derived from the lost run, so one loss resumes at most once. */
const handoverResumePrefix = 'handover-resume-'

const isTurnKind = (kind: string) => kind === 'agent.turn' || (kind.startsWith('agent.external.') && !kind.endsWith('.background'))

/**
 * Resumes a turn that failed as `delivery uncertain` (its CLI may have run, its outcome was never journaled) as a new run
 * on the same thread: `agent.run` with `retry` resumes the thread's stored session, so the model sees the tool calls that
 * completed, and sends the latest input again. None while the run's keeper still runs: re-driving the run re-attaches to
 * it instead. Refused once a later turn ran on the thread (the queue moves on after such a failure): that turn already
 * resumed the session, and the latest input is its message, which must not be sent twice.
 */
const resumeUncertain = Effect.fn('lost turn resume')(function* (sources: RuntimeSources, input: { readonly failed: RunDetail; readonly runId?: string }) {
  const kernel = yield* Kernel
  const failed = input.failed
  const turn = sources.decodeTurnInput(failed.input)
  if (Option.isNone(turn)) return Option.none<RunDetail>()
  if (sources.keeperHome !== null) {
    const kept = yield* KeeperClient.find({ home: sources.keeperHome, runId: failed.runId }).pipe(
      Effect.provideService(FileSystem.FileSystem, sources.fileSystem),
      Effect.provideService(Path.Path, sources.path),
    )
    if (Option.isSome(kept)) return Option.none<RunDetail>()
  }
  const onThread = yield* kernel.invoke(runsList, { threadId: turn.value.threadId, limit: 200 })
  const later = onThread.find(run => run.runId !== failed.runId && isTurnKind(run.kind) && run.createdAt > failed.createdAt)
  if (later !== undefined)
    return yield* new RunStateConflict({
      runId: failed.runId,
      state: 'failed',
      message: `a later turn (${later.runId}) ran on this thread after this one was lost, and it already resumed the session: resuming this one would send that turn's message twice`,
      hint: `Read the thread, then send what is still missing as a new message (agent.run on thread ${turn.value.threadId}).`,
    })
  const resumed: typeof agentRun.input.Type = {
    threadId: turn.value.threadId,
    agent: sources.definition.id,
    wait: true,
    retry: true,
    ...(yield* profileUnlessDeleted(turn)),
  }
  const named: typeof agentRun.input.Type = input.runId === undefined ? resumed : { ...resumed, runId: input.runId }
  const again: typeof agentRun.input.Type = turn.value.model === undefined ? named : { ...named, model: turn.value.model }
  const started = yield* sources.start(again).pipe(
    Effect.mapError(
      error =>
        new RunStateConflict({
          runId: failed.runId,
          state: 'failed',
          message: `this turn's delivery was uncertain, and resuming it as a new run failed: ${error.message !== '' ? error.message : error._tag}`,
          hint:
            error.hint ??
            `Start it yourself: notre ops run agent.run '{"threadId":"${turn.value.threadId}","agent":"${sources.definition.id}","retry":true,"wait":true}'.`,
        }),
    ),
  )

  return Option.some(yield* kernel.invoke(runsGet, { runId: started.runId }))
})

/**
 * With `handoverRetry: "auto"`: once a turn of this runtime failed as `delivery uncertain` (a serve handover or drain that
 * stopped its CLI, a keeper that died), it is resumed once, as Retry would. A resume that is itself lost is not resumed
 * again; a quota, sign-in or provider failure ends with its own reason and never reaches here.
 */
export const resumeAfterLoss = Effect.fn('lost turn auto resume')(
  function* (sources: RuntimeSources, lost: { readonly runId: string }) {
    if (sources.definition.handoverRetry !== 'auto' || lost.runId.startsWith(handoverResumePrefix)) return
    const kernel = yield* Kernel
    yield* kernel.stream(runsWatch, { runId: lost.runId }).pipe(
      Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
      Stream.runHead,
    )
    const failed = yield* kernel.invoke(runsGet, { runId: lost.runId })
    if (failed.state !== 'failed' || !(failed.reason ?? '').includes(deliveryUncertain)) return
    yield* resumeUncertain(sources, { failed, runId: `${handoverResumePrefix}${lost.runId}` })
  },
  (effect, sources, lost) =>
    effect.pipe(
      Effect.ensuring(Effect.sync(() => sources.resuming.delete(lost.runId))),
      Effect.catchCause(cause => Effect.logWarning('a turn lost to a restart was not resumed on its own; Retry resumes it', { runId: lost.runId, cause })),
    ),
)

/**
 * Stops the CLI a run past its redrive cap left behind, through its keeper, and says so for the run's failure. The note
 * carries `delivery uncertain`: the CLI may have worked past what the run recorded, so Retry resumes its session instead
 * of driving the old run (`resumeUncertain`). None when there is nothing to stop: no keeper, a session another live turn
 * uses, or a CLI that already ended or answered, whose lines a retry still settles from and whose keeper leaves alone.
 */
const releaseCli = Effect.fn('capped turn cli stop')(function* (sources: RuntimeSources, input: { readonly home: string; readonly runId: string }) {
  const kernel = yield* Kernel
  const record = yield* kernel.invoke(runsRecord, { runId: input.runId })
  const warm = Option.flatMap(Option.fromNullishOr(record.entries.findLast(each => each.name === warmStep)), each => ExternalReceipt.readWarm(each.data))
  const keeperId = Option.match(warm, { onNone: () => input.runId, onSome: each => each.keeperId })
  if (ClaudeSessions.liveBusy(keeperId, input.runId)) return Option.none<string>()
  const kept = yield* KeeperClient.find({ home: input.home, runId: keeperId })
  if (Option.isNone(kept) || kept.value.answering === false) return Option.none<string>()
  // The keeper of a CLI per turn says no `answering`: its spool holds the end instead.
  if (Option.isNone(warm) && Option.exists(yield* KeeperClient.readSpool({ home: input.home, runId: keeperId }), each => each.exit !== null))
    return Option.none<string>()
  const stopped = yield* KeeperClient.stop(kept.value).pipe(Effect.timeout('15 seconds'), Effect.option)
  // A keeper that had started no CLI yet: nothing ran, and Retry starts the turn as new.
  if (kept.value.childPid === null) return Option.none<string>()
  // Another server's turn goes on in this session: nothing of this run was left open.
  if (Option.contains(stopped, 'kept')) return Option.none<string>()
  const cli = `its ${sources.definition.id} CLI was still open`

  return Option.some(
    Option.isSome(stopped)
      ? `${cli} and was stopped (${deliveryUncertain}: it may have done more than this run recorded), and a retry goes on in the same CLI session`
      : `${cli} and did not confirm that it stopped (${deliveryUncertain}): look for \`notre keeper ${keeperId}\` among the running processes`,
  )
})

/** The failures of a turn whose CLI or keeper went away under it: its session closed, the turn did not fail on its own. */
const sessionClosed = [
  'before it printed the result line of its turn',
  'the external agent exited with a signal',
  'the keeper of this turn closed the connection',
  'the keeper of this turn did not answer as a keeper',
]

/** Whether a turn's session closed under it. Not twice in a row: a CLI that dies at every start would eat the whole queue. */
const closedUnder = Effect.fnUntraced(function* (failed: RunDetail) {
  if (failed.threadId === null || !sessionClosed.some(text => (failed.reason ?? '').includes(text))) return false
  const kernel = yield* Kernel
  const turns = yield* kernel.invoke(runsList, { kind: failed.kind, threadId: failed.threadId, limit: 20 })
  const before = turns.filter(run => run.createdAt < failed.createdAt && !run.runId.startsWith('wake-')).toSorted((a, b) => b.createdAt - a.createdAt)[0]

  return before?.state !== 'failed'
})

/**
 * Whether the CLI of a turn that settled still works on it. Proof of its end: it never started, its keeper says it
 * answered or ended, or its keeper is gone with its process group. A CLI with no keeper (a worker, an app-server) leaves
 * no such proof: `unknown`.
 */
const workerOf = Effect.fnUntraced(function* (sources: RuntimeSources, runId: string) {
  if (sources.resuming.has(runId) || sources.cliProcesses.has(runId)) return 'running' as const
  const kernel = yield* Kernel
  const record = yield* kernel.invoke(runsRecord, { runId })
  const entry = (name: string) => Option.fromNullishOr(record.entries.findLast(each => each.name === name))
  const intent = Option.flatMap(entry(intentStep), each => ExternalReceipt.readIntent(each.data))
  const launch = Option.flatMap(entry(launchStep), each => ExternalReceipt.readLaunch(each.data))
  const warm = Option.flatMap(entry(warmStep), each => ExternalReceipt.readWarm(each.data))
  if (Option.isNone(warm) && !Option.exists(intent, each => ExternalReceipt.mayHaveRun({ intent: each, launch }))) return 'gone' as const
  const home = sources.keeperHome
  if (home === null || (Option.isNone(warm) && !Option.exists(intent, each => each.fenced))) return 'unknown' as const
  const keeper = { home, runId: Option.match(warm, { onNone: () => runId, onSome: each => each.keeperId }) }
  const live = yield* KeeperClient.find(keeper)
  const kept = Option.isSome(live) ? live : yield* KeeperClient.recorded(keeper)
  // A keeper takes its record away only once its CLI ended.
  if (Option.isNone(kept) || kept.value.childPid === null) return 'gone' as const
  if (Option.isSome(live)) {
    if (kept.value.answering === false) return 'gone' as const
    const ended = Option.isNone(warm) && Option.exists(yield* KeeperClient.readSpool(keeper), each => each.exit !== null)

    return ended ? ('gone' as const) : ('running' as const)
  }

  return (yield* (yield* Host).isGroupAlive(kept.value.childPid)) ? ('running' as const) : ('gone' as const)
})

/** A saved agent as a turn carries it: its profile, and the model that turn names for it. */
type TurnAgent = { readonly profile: string; readonly model?: string }

/** The saved agent's profile, for its accounts; one deleted since it was read counts as no saved agent. */
const profileFor = Effect.fnUntraced(function* (id: string) {
  return yield* (yield* Kernel).invoke(agentsGet, { id }).pipe(
    Effect.asSome,
    Effect.catchTag('AgentNotFound', () => Effect.succeedNone),
    Effect.catch(() =>
      Effect.fail(
        new AgentLoopFailure({
          message: `the agent profile ${id} could not be read, so the accounts it runs on are not known`,
          hint: "Pick the agent again in the composer's agent select (`notre agents list` names them).",
        }),
      ),
    ),
  )
})

/**
 * Until when a turn started now would wait: it runs on the model and the account the thread asks for at that moment, not
 * on those of the turn that waits. A turn that carries a saved agent runs on that agent's model and accounts wherever the
 * thread's route names none, the precedence `plugin.ts` gives a turn. Null while no account plugin answers for this agent.
 */
export const roomFor = Effect.fnUntraced(function* (
  definition: RuntimeSources['definition'],
  threadId: string,
  saved: Option.Option<TurnAgent> = Option.none(),
) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(agentExternalRoom.id)))) return { waitsUntil: null }
  const agent = definition.id
  const profile = Option.isNone(saved) ? undefined : Option.getOrUndefined(yield* profileFor(saved.value.profile))
  const savedModel = profile === undefined || Option.isNone(saved) ? undefined : saved.value.model
  const { ambientModel, storedRoute, kept } = yield* threadRoute({ threadId, agent })
  const route = savedModel === undefined || savedModel === storedRoute?.model ? kept : undefined
  const asked = route?.model ?? savedModel ?? ambientModel
  const requested = asked === undefined ? undefined : Option.getOrUndefined(cliModel(agent, asked))
  const session = requested === undefined && definition.resume !== false ? yield* ExternalThreadHistory.latestSession({ threadId, read: [], agent }) : null
  const turn = { agent, threadId, model: requested ?? session?.model ?? definition.model ?? null }
  const waitOf = (account?: string) =>
    Effect.map(kernel.invoke(agentExternalRoom, account === undefined ? turn : { ...turn, requiredAccount: account }), room => room.waitsUntil)

  const ofProfile = accountsOfProfile(profile, agent, savedModel)
  const only = route?.account ?? ofProfile.account
  if (only !== undefined) return { waitsUntil: yield* waitOf(only) }
  if (ofProfile.accounts === undefined || ofProfile.accounts.rest === 'any') return { waitsUntil: yield* waitOf() }

  const answers = yield* Effect.forEach(ofProfile.accounts.ids, waitOf, { concurrency: 'unbounded' })
  const waits = answers.filter(wait => wait !== null)
  if (waits.length === 0) return { waitsUntil: null }
  // Null is "has room" as well as "cannot be used": every account asked at once tells an unusable one from real room.
  if (waits.length < answers.length && (yield* waitOf()) === null) return { waitsUntil: null }

  return { waitsUntil: Math.min(...waits) }
})

/** The runs of this runtime, as the plugin that owns them sees them: retried, cancelled, recovered, interrupted. */
const runsControl = (sources: RuntimeSources): ReadonlyArray<Contribution | EachContribution> => [
  // The queue asks how a turn ended before it sends what waits behind it: this runtime knows its own CLIs.
  whenLoaded(
    contribute(agentTurnEnding).around({
      name: sources.definition.id,
      band: 'policy',
      wrap: next => input =>
        Effect.gen(function* () {
          const ending = yield* next(input)
          const detail = yield* (yield* Kernel).invoke(runsGet, { runId: input.runId })
          if (detail.kind !== sources.kind || detail.state !== 'failed') return ending
          const cutOff = ending.cutOff || (yield* closedUnder(detail))

          return cutOff ? { cutOff, worker: yield* workerOf(sources, input.runId) } : ending
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, sources.fileSystem),
          Effect.provideService(Path.Path, sources.path),
          Effect.mapError(error =>
            error._tag === 'QueueFailure'
              ? error
              : new QueueFailure({
                  message: `how turn ${input.runId} ended could not be read: ${error.message}`,
                  hint: `Read it with \`notre runs show ${input.runId}\`.`,
                }),
          ),
        ),
    }),
  ),
  // The queue asks whether Send now would wait for the same refill: the accounts of this runtime's CLI answer.
  whenLoaded(
    contribute(agentTurnRoom).around({
      name: sources.definition.id,
      band: 'policy',
      wrap: next => input =>
        Effect.gen(function* () {
          const detail = yield* (yield* Kernel).invoke(runsGet, { runId: input.runId })
          const turn = detail.kind === sources.kind ? sources.decodeTurnInput(detail.input) : Option.none()
          if (Option.isNone(turn)) return yield* next(input)
          const { threadId } = turn.value

          // Send now starts its turn as the saved agent the thread has then.
          return yield* roomFor(sources.definition, threadId, yield* ThreadSettings.savedAgentFor(threadId, sources.definition.id))
        }).pipe(
          Effect.mapError(error =>
            error._tag === 'QueueFailure'
              ? error
              : new QueueFailure({
                  message: `whether an account has room for a turn in place of ${input.runId} could not be read: ${error.message}`,
                  hint: 'See what each account has left with `notre accounts list`.',
                }),
          ),
        ),
    }),
  ),
  /**
   * Retrying a turn whose CLI provably never started (its dispatch went through a keeper and no launch was committed)
   * starts the turn again as a new run on the same thread and session: re-driving the failed run would refuse on its own
   * dispatch forever, and nothing ran, so nothing repeats. A turn lost as `delivery uncertain` is resumed the same way, in
   * its session (`resumeUncertain`). Like a re-drive, it answers once the new run settled.
   */
  contribute(runsRetry).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel.invoke(runsGet, { runId: input.runId })
        if (detail.kind !== sources.kind || detail.state !== 'failed') return yield* next(input)
        const record = yield* kernel.invoke(runsRecord, { runId: input.runId })
        const entry = (name: string) => Option.fromNullishOr(record.entries.find(each => each.name === name))
        const intent = Option.flatMap(entry(intentStep), each => ExternalReceipt.readIntent(each.data))
        const launch = Option.flatMap(entry(launchStep), each => ExternalReceipt.readLaunch(each.data))
        const turn = sources.decodeTurnInput(detail.input)
        if (Option.isNone(intent) || Option.isNone(turn)) return yield* next(input)
        if (ExternalReceipt.mayHaveRun({ intent: intent.value, launch })) {
          // A re-drive reads the same intent and refuses again: a lost turn is resumed as a new run instead.
          if (!(detail.reason ?? '').includes(deliveryUncertain)) return yield* next(input)
          const resumed = yield* resumeUncertain(sources, { failed: detail })
          return Option.isSome(resumed) ? resumed.value : yield* next(input)
        }
        // A turn that ran with no session (a fresh one, as the failure hints print) starts with none again: its message
        // may be one an earlier turn answered, which only a fresh session sends again.
        const resumed: typeof agentRun.input.Type = {
          threadId: turn.value.threadId,
          agent: sources.definition.id,
          wait: true,
          ...(yield* profileUnlessDeleted(turn)),
        }
        const plain: typeof agentRun.input.Type = turn.value.sessionId === null ? { ...resumed, freshSession: true } : resumed
        const again: typeof agentRun.input.Type = turn.value.model === undefined ? plain : { ...plain, model: turn.value.model }
        const started = yield* sources.start(again).pipe(
          Effect.mapError(
            error =>
              new RunStateConflict({
                runId: input.runId,
                state: 'failed',
                // `NothingToRun` carries no message of its own: the reason is never left empty.
                message: `the turn's CLI never started, and starting it again as a new run failed: ${error.message !== '' ? error.message : error._tag === 'NothingToRun' ? 'no message on the thread is waiting for an answer' : error._tag}`,
                hint:
                  error.hint ??
                  `Start it yourself: notre ops run agent.run '{"threadId":"${turn.value.threadId}","agent":"${sources.definition.id}","wait":true}'.`,
              }),
          ),
        )

        return yield* kernel.invoke(runsGet, { runId: started.runId })
      }),
  }),
  /**
   * `runs.stop` journals a signal the drive reads at its next boundary, which a CLI turn reaches only when its CLI
   * ends: so the CLI of a cancelled turn is stopped here, through the connection this server follows it on, or through
   * its keeper when no drive here follows it (a run cancelled after a restart). A CLI that reads an interrupt ends its
   * turn and stays, with its background commands; `force` ends the CLI and all of them, and the thread names them.
   */
  contribute(runsStop).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const forced = input.force === true
        // Read first: a forced cancel takes the run from its drive, which ends the CLI as it leaves.
        const ended = forced ? (sources.kills.get(input.runId)?.background?.() ?? []) : []
        const output = yield* next(input)
        if (output.run.kind !== sources.kind) return output
        const cli = sources.kills.get(input.runId)
        if (cli !== undefined) yield* forced ? cli.kill : (cli.interrupt ?? cli.kill)
        if (ended.length > 0 && output.run.threadId !== null)
          yield* UnreadNotice.forceStopEnded({ threadId: output.run.threadId, agent: sources.definition.id, runId: input.runId, ended }).pipe(
            Effect.catchCause(cause => Effect.logWarning('the background commands a Force stop ended could not be named on the thread', { cause })),
          )
        // A CLI this run starts after the press (its first, or one more after a lost session or a refused account) is
        // stopped as it registers.
        if (!RunStates.isTerminal(output.run.state)) sources.stopOnRegister(input.runId, forced)
        if (cli !== undefined) return output
        if (sources.keeperHome === null) return output
        const kept = yield* KeeperClient.find({ home: sources.keeperHome, runId: output.run.runId })
        if (Option.isSome(kept)) yield* KeeperClient.stop(kept.value).pipe(Effect.timeout('15 seconds'), Effect.ignore)

        return output
      }).pipe(Effect.provideService(FileSystem.FileSystem, sources.fileSystem), Effect.provideService(Path.Path, sources.path)),
  }),
  contribute(runsRelease).finalize({
    name: sources.definition.id,
    map: (output, input) => {
      const home = sources.keeperHome
      if (input.kind !== sources.kind || home === null) return Effect.succeed(output)

      return releaseCli(sources, { home, runId: input.runId }).pipe(
        Effect.provideService(FileSystem.FileSystem, sources.fileSystem),
        Effect.provideService(Path.Path, sources.path),
        Effect.catchTag(runErrorTags, error =>
          Effect.as(
            Effect.logWarning("a capped turn's CLI could not be looked up, so it was not stopped", { runId: input.runId, error }),
            Option.none<string>(),
          ),
        ),
        Effect.map(Option.match({ onNone: () => output, onSome: note => ({ notes: [...output.notes, note] }) })),
      )
    },
  }),
  contribute(runsRecover).observe({
    name: `${sources.definition.id}-keeper-wakes-after-recovery`,
    tap: event => (event._tag === 'Succeeded' ? sources.rearmWakes : Effect.void),
  }),
  // The successor's pass after the server it replaced exited (serve-handoff `recoverUnclaimed`) is the first moment
  // nothing refuses a start any more; it opens the pass rather than ending it, because a pass rides adopted turns for hours.
  // A wake that server's drain gate refused is re-armed here too, with the pid that armed it gone.
  contribute(runsRecover).observe({
    name: `${sources.definition.id}-unread-input`,
    tap: event => (event._tag === 'Started' ? Effect.andThen(sources.rearmWakes, sources.resumeUnread) : Effect.void),
  }),
  // The native interrupt expects an `agent.turn`; this one handles external turns without replacing it.
  contribute(agentInterrupt).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel
          .invoke(runsGet, { runId: input.runId })
          .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
        // Only this agent's runs: another external runtime (or the native loop) handles its own.
        if (detail === null || detail.kind !== sources.kind) return yield* next(input)
        // `runs.stop` records the cancel, then stops the CLI: one stopped before the signal is journaled could reach the
        // settle boundary and complete the run before the cancel is seen.
        const cancel = { runId: input.runId, force: input.force === true }
        const cancelled = yield* kernel
          .invoke(runsStop, input.reason === undefined ? cancel : { ...cancel, reason: input.reason })
          .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))

        return { runId: input.runId, state: cancelled.run.state }
      }),
  }),
  whenLoaded(
    contribute(shellThreadJobs).around({
      name: sources.definition.id,
      band: 'policy',
      wrap: next => input =>
        Effect.gen(function* () {
          const jobs = yield* next(input)
          const home = sources.keeperHome
          if (!input.includeSessionCalls || !sources.isClaudeCode || home === null) return jobs
          const records = yield* Effect.forEach(yield* ClaudeSessions.sessionIds(home), runId => KeeperClient.find({ home, runId }), { concurrency: 4 })
          const calls = records.flatMap(record =>
            Option.isSome(record) && record.value.threadId === input.threadId ? (record.value.background?.callIds ?? []) : [],
          )

          return { ...jobs, sessionCalls: [...(jobs.sessionCalls ?? []), ...calls] }
        }).pipe(Effect.provideService(FileSystem.FileSystem, sources.fileSystem), Effect.provideService(Path.Path, sources.path)),
    }),
  ),
  contribute(agentBackgroundCommands).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const detail = yield* kernel
          .invoke(runsGet, { runId: input.runId })
          .pipe(Effect.catchTag(runErrorTags, error => (error._tag === 'RunNotFound' ? Effect.succeed(null) : Effect.fail(runsFailure(error)))))
        if (detail === null || detail.kind !== sources.kind) return yield* next(input)
        // Only a CLI this server follows, and that reports its background work, can name it.
        const tasks = sources.kills.get(input.runId)?.background?.()
        const found = { ends: tasks ?? [], leaves: [], known: tasks !== undefined || RunStates.isTerminal(detail.state) }

        return { ...found, text: BackgroundCommands.beforePress(found) }
      }),
  }),
  /** A command Claude Code runs is stopped through the thread's session, in a turn or between turns; any other id is not its own. */
  contribute(agentStopBackgroundCommand).around({
    name: sources.definition.id,
    band: 'policy',
    wrap: next => input =>
      Effect.gen(function* () {
        const home = sources.keeperHome
        if (home === null || !sources.isClaudeCode) return yield* next(input)
        const outcome = yield* StopTask.stop({ home, threadId: input.threadId, callId: input.id, agent: yield* callingAgent }).pipe(
          Effect.provideService(FileSystem.FileSystem, sources.fileSystem),
          Effect.provideService(Path.Path, sources.path),
        )

        return yield* Option.isSome(outcome) ? StopTask.said(outcome.value) : next(input)
      }),
  }),
]

export const runsControlDomain: ContributionDomain = { file: 'runs-control.ts', order: 7, build: runsControl }
