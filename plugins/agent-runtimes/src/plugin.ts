import { agentEventsTopic, type AgentInfo, AgentLoopFailure, AgentNotFound, agentRun, agentsGet, agentsList, NothingToRun } from '@notrecode/agent-loop'
import { liveGoalRounds, nothingToRunHint, ThreadModelRoute } from '@notrecode/agent-loop/contracts'
import { agentQueueAdd } from '@notrecode/agent-loop/queue'
import { EventBus } from '@notrecode/events-bus'
import { Host, LaunchPriority } from '@notrecode/host'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import {
  awaitEvent,
  makeApprovalGrants,
  runKind,
  RunScope,
  runsCancel,
  runsGet,
  runsList,
  runsRecord,
  runsSignal,
  runsStart,
  runsWatch,
  type RunSummary,
} from '@notrecode/runs'
import { type MessagePart, messagesList, messagesSend, ThreadArchived, threadsGet } from '@notrecode/threads/contracts'
import { ChildProcessSpawner } from 'effect/process'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { Cause, Config, Deferred, Duration, Effect, Exit, FiberSet, FileSystem, Option, Path, Schema, Semaphore, Stream } from 'effect'
import { agentCodexGuardHook } from '@notrecode/agent-runtime-contracts/accounts'
import { agentExternalCli, agentExternalModels, type ExternalCli } from '@notrecode/agent-runtime-contracts/cli'
import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import { claudeCodeProtocolId, codexProtocolId, externalTurnKindOf, vibeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import { type ExternalProtocol, protocolRegistry, UnknownProtocol } from '@notrecode/agent-runtime-contracts/protocol'
import { type ExternalAgentDefinition, ExternalAgentDefinition as ExternalAgentDefinitionSchema } from '@notrecode/agent-runtime-contracts/runtime-options'
import { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import { Efforts, ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { ExternalThreadHistory, steeredPartKind } from './history.ts'
import { ClaudeCliPolicy, cliModel, codexAppServerProtocol, Protocols } from './protocols.ts'
import { McpGateway, PlainChatRoot } from './mcp-gateway.ts'
import { codexGuardHook } from './codex-hook-trust.ts'
import { artifactScheme, decodeArtifactBytes, externalTurnBody, type TurnDeps } from './turn.ts'
import { ExternalReceipt, warmStep } from './external-receipt.ts'
import { cliInstalled } from './cli-installed.ts'
import { CliLedger, makeCliLedger } from './cli-ledger.ts'
import { KeeperClient } from './keeper/client.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { ClaudeSessions, type WarmTurn } from './claude-session.ts'
import { claudeCacheLifetimeMs, claudeCacheWarmDefaultMs, claudeCacheWarmMinPromptTokens, makeCliCacheWarmer } from './cli-cache-warm.ts'
import { agentExternalSessionsUnposted, agentExternalSessionsWake, WarmSpool } from './warm-unposted.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { agentRunDomain } from './contributions/agent-run.ts'
import { agentsDomain } from './contributions/agents.ts'
import { inventoryDomain } from './contributions/inventory.ts'
import { activeStates, runErrorTags, runsFailure } from './contributions/run-common.ts'
import { backgroundStepFailed } from './background-step-failed.ts'
import { unreadNotResumed } from './unread-not-resumed.ts'
import { backgroundEventOf, backgroundRunIdOf, runKindsDomain } from './contributions/run-kinds.ts'
import { resumeAfterLoss, runsControlDomain } from './contributions/runs-control.ts'
import type { ContributionDomain, RuntimeSources } from './contributions/sources.ts'
import { steeringDomain } from './contributions/steering.ts'
import { viewsDomain } from './contributions/views.ts'
import { warmDomain } from './contributions/warm.ts'

/**
 * The domain modules under `contributions/`, one coherent group of this runtime's contributions each: a new
 * contribution joins its domain's file instead of the one shared tail every feature used to edit. The composed order is
 * this list by `order`, and a test proves it is the registration this plugin had before the split.
 */
export const runtimeContributionDomains: ReadonlyArray<ContributionDomain> = [
  viewsDomain,
  inventoryDomain,
  runKindsDomain,
  agentRunDomain,
  agentsDomain,
  steeringDomain,
  runsControlDomain,
  warmDomain,
]

const decodeTurnInput = Schema.decodeUnknownOption(ExternalTurnInput)

/** A wake a warm session's turn left pending: the turn, the session line it settled at and its tasks still running. */
/**
 * A warm session's background work after its turn settled, as a run of its own: it waits until the session reports the
 * work ended, so the thread reads as working meanwhile (owner 2026-12-11: a session still running tasks looked idle).
 * Its own kind, so `activeRun` never joins it and a new message still starts a turn.
 */
const PendingWake = Schema.Struct({
  turn: ExternalTurnInput,
  keeperId: Schema.String,
  after: Schema.Int,
  taskIds: Schema.Array(Schema.String),
  /**
   * The process watching it: while that one lives, no other re-arms it. A `notre mcp serve` boot that re-armed the
   * server's wake drove it with none of the server's live turns in view, beside one, and died with it (thread 77c9093f).
   */
  armedPid: Schema.optionalKey(Schema.Int),
})
type PendingWake = typeof PendingWake.Type
const encodePendingWake = Schema.encodeSync(Schema.fromJsonString(PendingWake))
const decodePendingWake = Schema.decodeUnknownOption(Schema.fromJsonString(PendingWake))

/** A warm session's line after its turn that may mean background work reported: a task's end or the CLI's own next result. */
const decodeLateLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({ type: Schema.Literal('system'), subtype: Schema.Literal('task_notification'), task_id: Schema.optionalKey(Schema.String) }),
      Schema.Struct({ type: Schema.Literal('result') }),
    ]),
  ),
)

/**
 * Whether a late line wakes the session's thread: the CLI's own next result, or the end of a task the settled turn left
 * running. A task a subagent started for itself ends inside that subagent, and the CLI starts no turn for it, so a wake
 * on it waited for an answer that never came (owner 2026-12-14: "Working · Thinking" for minutes).
 */
const wakesOn = (taskIds: ReadonlyArray<string>) => (text: string) =>
  Option.exists(decodeLateLine(text), line => line.type === 'result' || line.task_id === undefined || taskIds.includes(line.task_id))

/** How many idle warm Claude Code sessions this machine keeps by default (`ClaudeSessions.idleCapFor`, D1.6). */
const warmIdleDefault = Effect.map(
  Effect.flatMap(Effect.service(Host), host => host.totalMemory),
  ClaudeSessions.idleCapFor,
)

/**
 * The installation's strict quota mode: a turn checks an account's own reading before it starts a CLI, waits on disk for
 * the reset a spent plan names, and never runs the CLI's ambient login. Read once per claim, then carried by the turn.
 */
const externalQuotaHolds = 'NOTRECODE_EXTERNAL_QUOTA_HOLDS'

/** The executor a turn runs as: the worker that holds `account`, that account, and the model it was asked for. */
type TurnExecution = (typeof ExternalTurnInput.Type)['execution']

/** This process's claim on one thread's turn, taken before the journal has the row. */
interface TurnClaim {
  readonly runId: string
  readonly execution: TurnExecution
}

/** What a call may join: a turn this process claimed but has not recorded yet, or one the journal already holds. */
interface JoinedTurn {
  readonly runId: string
  readonly state: RunSummary['state']
  readonly execution: TurnExecution
}

/** After this agent claimed or started a run for the thread, a later call joins it instead of spawning a second CLI. */
/** Why a turn opens a new CLI session although the thread recorded one (`ExternalTurnInput.freshCause`). */
const freshCauseOf = (input: { readonly neverResumes: boolean; readonly asked: boolean; readonly dropped: boolean }) => {
  if (input.neverResumes) return 'never-resumes' as const
  if (input.asked) return 'asked' as const
  if (input.dropped) return 'model-changed' as const
  return undefined
}

/** A quota follow-up's run id: its place in the chain and the turn a person started, so one failure never starts two. */
const quotaResumePrefix = 'quota-resume-'
/** Follow-ups in a row for one message; the next turn a person starts begins a new chain. */
const maxQuotaResumes = 3

/** The run id of the follow-up a quota failure starts, or null once the chain reached its cap. */
const quotaResumeOf = (failedRunId: string) => {
  const chained = /^quota-resume-(?<depth>\d+)-(?<root>.+)$/u.exec(failedRunId)?.groups
  const depth = chained?.depth === undefined ? 0 : Number(chained.depth)
  const root = chained?.root ?? failedRunId
  return depth >= maxQuotaResumes ? null : `${quotaResumePrefix}${depth + 1}-${root}`
}

/** The quota follow-ups still waiting for their reset on a thread, of any external agent. */
const parkedQuotaFollowUps = Effect.fn('parked quota follow-ups')(function* (threadId: string) {
  const kernel = yield* Kernel
  const waiting = yield* kernel
    .invoke(runsList, { threadId, states: ['waiting'], limit: 50 })
    .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))

  return waiting.flatMap(run => (run.runId.startsWith(quotaResumePrefix) ? [run.runId] : []))
})

const activeRun = Effect.fn('active run')(function* (threadId: string, agent: string) {
  const kernel = yield* Kernel
  const runs = yield* kernel
    .invoke(runsList, { kind: externalTurnKindOf(agent), threadId, states: [...activeStates], limit: 10 })
    .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
  for (const run of runs) {
    const detail = yield* kernel.invoke(runsGet, { runId: run.runId }).pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))
    const input = decodeTurnInput(detail.input)
    // A wake run only reads its session and writes nothing to it: a message that joined one was never delivered (thread
    // 77c9093f). A new turn folds the wake instead.
    if (input._tag === 'Some' && input.value.agent === agent && input.value.wake === undefined)
      return { runId: run.runId, state: run.state, execution: input.value.execution } satisfies JoinedTurn
  }

  return null
})

/**
 * Whether a caller naming `asked` joins `recorded`: the same worker, the same account and the same requested model. An
 * absent recorded binding is no match, because nothing proves the turn runs where the caller asked.
 */
const sameExecution = (asked: NonNullable<TurnExecution>, recorded: TurnExecution) =>
  recorded !== undefined && recorded.workerId === asked.workerId && recorded.account === asked.account && recorded.model === asked.model

/** The state of a claimed turn: the journal's once it recorded the row, `queued` while it has not. */
const claimedState = (runId: string) =>
  Effect.fn('claimed turn read')(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invoke(runsGet, { runId }).pipe(
      Effect.map(run => run.state),
      Effect.catchTag('RunNotFound', () => Effect.succeed<RunSummary['state']>('queued')),
      Effect.catchTag(['UnknownRunKind', 'RunStateConflict', 'JournalError', 'StaleEpoch'], error => Effect.fail(runsFailure(error))),
    )
  })()

/** The one refusal a mismatched join gets: the run that holds the thread, how to watch it, and no second CLI. */
const joinRefusal = (runId: string, asked: NonNullable<TurnExecution>, recorded: TurnExecution) =>
  new AgentLoopFailure({
    message:
      recorded === undefined
        ? `run ${runId} already holds this thread and recorded no executor, so a turn bound to ${asked.account} on ${asked.workerId} was not started`
        : `run ${runId} already holds this thread as ${recorded.account} on ${recorded.workerId}, so a turn bound to ${asked.account} on ${asked.workerId} was not started`,
    hint: `Watch run ${runId} with runs.watch and inspect the executor it recorded with runs.get, or call agent.run without \`execution\` to join it as it already runs.`,
  })

const infoOf = (definition: ExternalAgentDefinition): AgentInfo => ({
  id: definition.id,
  description: definition.description,
  model: definition.model ?? null,
  systemPrompt: '',
  // The CLI runs its own tools; notrecode offers it none, and includes no notrecode prompt.
  tools: [],
  approvalMode: 'inherit',
  maxSteps: 50,
  isDefault: false,
  // A native model id cannot run here: the CLI takes only its own provider's ids, and its ids run nowhere else.
  external: true,
})

/**
 * The model choice a journaled turn carries: an absent `model`/`selectedModel` is a turn that selected none, which is not
 * the same as one that selected a value, so each is left out rather than written as undefined.
 */
const choiceOf = (model: string | undefined, selectedModel: string | undefined): Pick<typeof ExternalTurnInput.Type, 'model' | 'selectedModel'> => {
  if (model !== undefined && selectedModel !== undefined) return { model, selectedModel }
  if (model !== undefined) return { model }
  if (selectedModel !== undefined) return { selectedModel }
  return {}
}

/**
 * The generic external-agent runtime: one `agent.run` impl for `definition.id`, its own `agent.external.<id>` run kind, an
 * `agents.list`/`agents.get` entry, and an `agent.interrupt` that kills the CLI's process group. The two built-ins
 * (`claudeCodeRuntime`, `codexRuntime`) only choose the protocol, id and defaults. The protocols it may name come from
 * the `Protocols` layer; `extra.protocols` adds to them for this one runtime, for a test or a one-off adapter.
 */
const isCodexProtocol = (protocol: string) => protocol === codexProtocolId || protocol === codexAppServerProtocol.id

export const externalAgentPlugin = (options: ExternalAgentDefinition, extra?: { readonly protocols?: ReadonlyArray<ExternalProtocol> }) =>
  definePlugin({
    id: `agent-runtimes-${options.id}`,
    version: '0.1.0',
    operations:
      options.protocol === claudeCodeProtocolId
        ? [agentExternalSessionsUnposted, agentExternalSessionsWake]
        : isCodexProtocol(options.protocol)
          ? [agentCodexGuardHook]
          : [],
    setup: Effect.gen(function* () {
      const definition = yield* Schema.decodeUnknownEffect(ExternalAgentDefinitionSchema)(options)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const bus = yield* EventBus
      // A CLI whose stream cannot name its session or its usage writes a report file instead: its directory and its
      // contents are the caller's filesystem, once per attempt.
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const forkScope = yield* Effect.scope
      // The protocols this boot resolves, from the layer (`Protocols` defaults to the five adapters), plus any a caller
      // hands this one runtime: a provider adds itself instead of editing the built-ins.
      const registry = protocolRegistry([...(yield* Protocols), ...(extra?.protocols ?? [])])
      const resolved = registry.of(definition.protocol)
      if (Option.isNone(resolved))
        return yield* new UnknownProtocol({
          protocol: definition.protocol,
          known: registry.known(),
          hint: `Set this runtime's protocol to one of the loaded ids (${registry.known().join(', ')}), or pass the protocol that speaks this CLI.`,
        })
      const protocol = ClaudeCliPolicy.apply(resolved.value, definition)
      const ownCli: ExternalCli = { binary: definition.binary ?? protocol.binary, args: definition.args ?? [] }
      /**
       * The CLI this runtime runs, read at each use so a changed setting applies without a restart: its own `binary` when
       * its definition names one, else the one the account plugin was configured with (`ai-accounts.cli.<kind>.binary`,
       * through `agent.external.cli`), else its protocol's name on `PATH`. The availability check and every spawn read it,
       * so the agents list and a turn never disagree on which CLI this machine has.
       */
      const currentCli = Effect.gen(function* () {
        if (definition.binary !== undefined) return ownCli
        const kernel = yield* Kernel
        if (Option.isNone(yield* Effect.option(kernel.operation(agentExternalCli.id)))) return ownCli
        const configured = yield* kernel.invoke(agentExternalCli, { agent: definition.id }).pipe(Effect.orElseSucceed(() => null))

        return configured === null ? ownCli : { binary: configured.binary, args: [...configured.args, ...ownCli.args] }
      })
      /**
       * The effort the CLI is started with: a setting, a palette action or a chat command names a level without knowing the
       * model, and a CLI handed one its model does not take fails the turn. The recorded catalog says which it takes; for a
       * model it does not list, or lists no level for, the protocol says what its CLI takes (`ExternalProtocol.efforts`).
       */
      const effortFor = Effect.fn('effort fit')(function* (asked: ReasoningEffort | undefined, model: string) {
        if (asked === undefined) return undefined
        const kernel = yield* Kernel
        const catalog = Option.isNone(yield* Effect.option(kernel.operation(agentExternalModels.id)))
          ? null
          : yield* kernel.invoke(agentExternalModels, { agent: definition.id }).pipe(Effect.orElseSucceed(() => null))
        const listed = catalog?.choices.find(choice => choice.id === model || choice.resolves === model)?.efforts ?? []
        const taken = listed.length > 0 ? listed : protocol.efforts

        return taken === undefined ? asked : Efforts.within(asked, taken)
      })
      /**
       * A steer on a warm session's running turn: posted to the thread, then written to the CLI's stdin named by the
       * message id (`next` joins the turn at its next tool boundary or becomes the next one; `now` interrupts first). The
       * turn waits for its answer too. SteerDelivery events say when the CLI started it (`delivered`) and answered it
       * (`applied`). None when the turn settled before the steer joined it: nothing was posted or written.
       */
      const steerLive = (input: {
        readonly runId: string
        readonly warm: WarmTurn
        readonly parts: ReadonlyArray<MessagePart>
        readonly mode: 'next-step' | 'now'
      }) =>
        Effect.gen(function* () {
          const reservation = yield* input.warm.reserve
          if (Option.isNone(reservation)) return Option.none()
          const kernel = yield* Kernel
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: input.warm.threadId,
              parts: [...input.parts, { _tag: 'Extension', kind: steeredPartKind, data: { runId: input.runId } }],
            })
            .pipe(Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : reservation.value.release)))
          const progress = yield* reservation.value.expect(message.id)
          // A long paste steered in reads as its text, as in a turn's prompt (`ExternalThreadHistory.withTexts`).
          const [read] = yield* ExternalThreadHistory.withTexts([message], (id, maxChars) =>
            kernel.invokeEncoded('artifacts.get', { id, include: 'text', maxChars }),
          )
          const requestId = `req_${WallClock.randomId().replaceAll('-', '').slice(0, 12)}`
          const pictures = message.parts.filter(
            (part): part is Extract<MessagePart, { readonly _tag: 'AttachmentRef' }> =>
              part._tag === 'AttachmentRef' && part.mediaType.startsWith('image/') && part.uri.startsWith(artifactScheme),
          )
          const reads = yield* Effect.forEach(
            pictures,
            picture =>
              kernel.invokeEncoded('artifacts.get', { id: picture.uri.slice(artifactScheme.length), include: 'base64' }).pipe(
                Effect.map(answer => Option.flatMapNullishOr(decodeArtifactBytes(answer), stored => stored.base64)),
                Effect.option,
                Effect.map(inner => Option.getOrElse(inner, () => Option.none<string>())),
              ),
            { concurrency: 'unbounded' },
          )
          const handed = reads.every(Option.isSome)
          const images = handed
            ? pictures.flatMap((picture, index) => {
                const base64 = reads[index]
                return base64 !== undefined && Option.isSome(base64) ? [{ mediaType: picture.mediaType, base64: base64.value }] : []
              })
            : []
          yield* input.warm.write(
            ClaudeSessions.steerInput({
              text: ExternalThreadHistory.steerLine(read ?? message, handed && protocol.images === true),
              images,
              uuid: message.id,
              mode: input.mode,
              requestId,
            }),
          )
          const event = (state: 'queued' | 'delivered' | 'applied') =>
            bus.publish(agentEventsTopic, {
              _tag: 'SteerDelivery',
              runId: input.runId,
              threadId: input.warm.threadId,
              step: 0,
              messageId: message.id,
              messageSeq: message.seq,
              mode: input.mode,
              state,
            })
          yield* event('queued')
          yield* Deferred.await(progress.delivered).pipe(
            Effect.andThen(event('delivered')),
            Effect.andThen(Deferred.await(progress.applied)),
            Effect.andThen(event('applied')),
            Effect.forkIn(forkScope),
          )

          return Option.some({ runId: input.runId, messageSeq: message.seq, messageId: message.id, mode: input.mode, delivered: 'next-step' as const })
        })
      /** Where a pending wake waits on disk, so a server that restarts while the task runs follows it again. */
      const wakeFile = (wake: { readonly keeperId: string; readonly after: number }) =>
        keeperHome === null
          ? null
          : path.join(path.dirname(KeeperClient.recordOf({ path, home: keeperHome, runId: 'any' })), `${wake.keeperId}.${String(wake.after)}.wake.json`)
      /** The pending wake files this process follows now. */
      const watching = new Set<string>()
      /**
       * A warm turn settled while its CLI's background tasks run (S10): wait, attached to the session, for the first sign
       * of their end (a `task_notification`, or the CLI's own next result), then start a wake turn that reads the session
       * from that turn's last line and posts the late output on the thread. Gives up after `backgroundPinMs`. The pending
       * wake (its turn, the session line and the running task ids) is written down first and removed once the wake run
       * exists, and the wake run's id is fixed by the session line, so a restart re-arms it and never starts it twice.
       */
      const followFailed = (cause: Cause.Cause<unknown>) =>
        Effect.logWarning('a background task of a warm Claude Code session was not followed to its end', { cause })
      const watchBackground = (wake: PendingWake, armedBy?: string) => {
        const file = wakeFile(wake)
        // Re-armed at the start and at the end of every recovery pass: a wake this process already follows is not followed twice.
        if (keeperHome === null || file === null || watching.has(file)) return Effect.void
        watching.add(file)
        const release = Effect.sync(() => watching.delete(file))
        return Effect.gen(function* () {
          yield* fileSystem.writeFileString(file, encodePendingWake({ ...wake, armedPid: host.pid }), { mode: 0o600 })
          const kernel = yield* Kernel
          // Shown while the work runs; a re-armed wake finds its run already started (its id is fixed by the session line).
          // Started before the turn settles, so a delegation report of that turn sees the work still running.
          const work = { threadId: wake.turn.threadId, keeperId: wake.keeperId, after: wake.after, tasks: wake.taskIds.length }
          // A refused start means this process starts no run now (a handed-off `notre serve` while its successor is on
          // probation): the wake stays on disk for the server that does, re-armed by its recovery pass or by this one's
          // after a rollback, instead of being followed here into a wake run that is refused too.
          const leftPending = (denied: { readonly by: string }) =>
            Effect.logDebug('a pending wake of a warm Claude Code session is left to the server that starts runs', {
              keeperId: wake.keeperId,
              after: wake.after,
              by: denied.by,
            }).pipe(Effect.as(false))
          const startedHere = yield* kernel
            .invoke(runsStart, { kind: backgroundKind, runId: backgroundRunIdOf(work), input: work, threadId: work.threadId })
            .pipe(
              Effect.as(true),
              Effect.catchTag('OperationDenied', leftPending),
              Effect.catchCause(cause => Effect.as(backgroundStepFailed({ step: 'start', kind: backgroundKind, work })(cause), true)),
            )
          if (!startedHere) return yield* release
          const settled = kernel
            .invoke(runsSignal, { event: backgroundEventOf(work), runId: backgroundRunIdOf(work) })
            .pipe(Effect.catchCause(backgroundStepFailed({ step: 'signal', kind: backgroundKind, work })))
          yield* Effect.gen(function* () {
            const record = yield* KeeperClient.find({ home: keeperHome, runId: wake.keeperId })
            const reported = Option.isNone(record)
              ? // A keeper gone before this watcher attached (restart, reap, OOM) leaves the late lines in its spool: the
                // wake run posts them from there.
                Option.exists(yield* KeeperClient.readSpool({ home: keeperHome, runId: wake.keeperId }), spool =>
                  spool.lines.some(line => line.seq > wake.after && wakesOn(wake.taskIds)(line.text)),
                )
              : yield* KeeperClient.attach({
                  record: record.value,
                  authorize: Effect.void,
                  launch: { input: null, end: false },
                  after: wake.after,
                  // A watcher only reads: it never takes stdin control from a live turn of the session.
                  control: false,
                  onAttached: () => Effect.void,
                  onLine: () => Effect.void,
                  until: text => Effect.succeed(wakesOn(wake.taskIds)(text)),
                }).pipe(
                  Effect.scoped,
                  Effect.timeoutOption(Duration.millis(definition.claudeBackgroundPinMs ?? 1_800_000)),
                  Effect.option,
                  Effect.map(ended => Option.isSome(Option.flatten(ended))),
                )
            // The wake turn starts before the background run ends, so the thread never looks idle between the two.
            const leftOnDisk = yield* Effect.gen(function* () {
              if (!reported) return false
              // A live turn of the thread already reads this session: the wake folds into it instead of attaching over it.
              if (ClaudeSessions.liveBusy(wake.keeperId, armedBy)) return false
              const wakeInput = {
                ...wake.turn,
                wake: armedBy === undefined ? { keeperId: wake.keeperId, after: wake.after } : { keeperId: wake.keeperId, after: wake.after, armedBy },
              }
              const woken = yield* kernel
                .invoke(runsStart, {
                  kind,
                  runId: WarmSpool.wakeRunIdOf(wake),
                  input: wakeInput,
                  threadId: wake.turn.threadId,
                })
                .pipe(Effect.as(true), Effect.catchTag('OperationDenied', leftPending))
              if (!woken) return true
              yield* followUp({ threadId: wake.turn.threadId, through: wake.turn.through })

              return false
            }).pipe(Effect.ensuring(settled))
            if (!leftOnDisk) yield* fileSystem.remove(file).pipe(Effect.ignore)
          }).pipe(Effect.catchCause(followFailed), Effect.ensuring(release), Effect.forkIn(forkScope))
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.onError(() => release),
          Effect.catchCause(followFailed),
          Effect.asVoid,
        )
      }
      /** Every warm session's spool, the one keeper named, or the one spool file named: its keeper id and contents. */
      const sessionSpools = (named: { readonly keeperId?: string | undefined; readonly spool?: string | undefined }) =>
        Effect.gen(function* () {
          const keeperId = named.keeperId
          if (named.spool !== undefined) {
            const fromName = WarmSpool.keeperIdOfSpool(path.basename(named.spool))
            if (Option.isNone(fromName) || (keeperId !== undefined && keeperId !== fromName.value)) return []
            const spool = yield* KeeperClient.readSpoolFile(named.spool)
            return Option.isSome(spool) ? [{ keeperId: fromName.value, spool: spool.value }] : []
          }
          if (keeperHome === null) return []
          const directory = path.dirname(KeeperClient.recordOf({ path, home: keeperHome, runId: 'any' }))
          const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
          const ids = names
            .filter(name => name.startsWith('session-') && name.endsWith('.spool.jsonl'))
            .map(name => name.slice(0, -'.spool.jsonl'.length))
            .filter(id => keeperId === undefined || id === keeperId)
          const spools = yield* Effect.forEach(ids, id => KeeperClient.readSpool({ home: keeperHome, runId: id }).pipe(Effect.map(spool => ({ id, spool }))))

          return spools.flatMap(each => (Option.isSome(each.spool) ? [{ keeperId: each.id, spool: each.spool.value }] : []))
        }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideService(Path.Path, path))
      /**
       * Recovery for a warm session whose own turns went unposted (incident 2026-12-12-warm-unposted): list them, and post
       * them through a wake run started from the session's last acknowledged line.
       */
      const warmRecovery = [
        contribute(agentExternalSessionsUnposted).impl({
          name: definition.id,
          run: input =>
            Effect.map(sessionSpools(input), spools =>
              spools.map(each => ({
                keeperId: each.keeperId,
                acked: each.spool.acked,
                ended: each.spool.exit !== null,
                unposted: [...WarmSpool.unpostedOf(each.spool)],
              })),
            ),
        }),
        contribute(agentExternalSessionsWake).impl({
          name: definition.id,
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const spool = (yield* sessionSpools(input))[0]
              const keeperId = spool?.keeperId ?? input.keeperId ?? ''
              const after = spool?.spool.acked ?? 0
              const keeperAlive =
                input.spool === undefined && keeperHome !== null && Option.isSome(yield* KeeperClient.find({ home: keeperHome, runId: keeperId }))
              const mode = spool !== undefined && spool.spool.exit === null && keeperAlive ? ('wake' as const) : ('recover' as const)
              const runId = mode === 'wake' ? WarmSpool.wakeRunIdOf({ keeperId, after }) : null
              const unposted = spool === undefined ? 0 : WarmSpool.unpostedOf(spool.spool).length
              const refused = (reason: string) => ({ mode, runId, after, unposted, started: false, recovered: 0, reason })
              if (input.keeperId === undefined && input.spool === undefined) return refused('Name the session: its `keeperId`, or the `spool` file it left.')
              if (spool === undefined)
                return refused(
                  input.spool === undefined
                    ? `No warm session keeper ${keeperId} on this server: notre ops run agent.external.sessions.unposted '{}' lists them, and a copied spool is named with "spool".`
                    : `No readable session spool at ${input.spool}: name a session-….spool.jsonl file this server can read.`,
                )
              if (unposted === 0) return refused('Nothing to post: the session printed no answer after the last line a server read.')
              // The thread's own turns name the keeper they ran on: another thread's session is never posted here.
              const runs = [...(yield* kernel.invoke(runsList, { kind, threadId: input.threadId, limit: 1000 }))].sort((a, b) => b.createdAt - a.createdAt)
              const ranOn = (runId: string) =>
                kernel.invoke(runsRecord, { runId }).pipe(
                  Effect.option,
                  Effect.map(record =>
                    Option.exists(record, each =>
                      each.entries.some(
                        entry => entry.name === warmStep && Option.exists(ExternalReceipt.readWarm(entry.data), warm => warm.keeperId === keeperId),
                      ),
                    ),
                  ),
                )
              const owned = yield* Effect.findFirst(runs, run => ranOn(run.runId))
              if (Option.isNone(owned)) return refused(`No turn of thread ${input.threadId} ran on ${keeperId}: pick the thread whose session it is.`)
              const last = yield* Effect.forEach(runs.slice(0, 5), run => kernel.invoke(runsGet, { runId: run.runId }).pipe(Effect.option))
              const turn = last.flatMap(each => (Option.isSome(each) ? Option.toArray(decodeTurnInput(each.value.input)) : []))[0]
              if (turn === undefined) return refused(`Thread ${input.threadId} has no ${definition.id} turn to wake from.`)
              if (!input.confirm) return { mode, runId, after, unposted, started: false, recovered: 0, reason: null }
              if (mode === 'recover') {
                // No model turn: each answer the CLI already printed is posted as the agent's own message, keyed by its line.
                const as = { participant: { id: `agent:${turn.agent}`, kind: 'agent' as const, onBehalfOf: turn.user }, scope: { thread: input.threadId } }
                const posted = yield* Effect.forEach(WarmSpool.recoveredOf(spool.spool), answer =>
                  Effect.gen(function* () {
                    const key = WarmSpool.recoveredKeyOf({ keeperId, seq: answer.seq })
                    const existing = yield* kernel.invoke(messagesList, { thread: input.threadId, correlationId: key, order: 'desc', limit: 1 })
                    if (existing.messages.length > 0) return false
                    yield* kernel
                      .invoke(messagesSend, { thread: input.threadId, parts: [{ _tag: 'Text', text: answer.text }] })
                      .pipe(withInvocation({ ...as, correlationId: key }))

                    return true
                  }),
                )
                return { mode, runId, after, unposted, started: false, recovered: posted.filter(Boolean).length, reason: null }
              }
              yield* kernel.invoke(runsStart, {
                kind,
                runId: WarmSpool.wakeRunIdOf({ keeperId, after }),
                input: { ...turn, wake: { keeperId, after } },
                threadId: input.threadId,
              })

              return { mode, runId, after, unposted, started: true, recovered: 0, reason: null }
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideService(Path.Path, path), Effect.orDie),
        }),
      ]
      /** Whether another process that still runs watches this wake: its live turns are the ones the wake must fold into. */
      const watchedElsewhere = (wake: PendingWake) =>
        wake.armedPid === undefined || wake.armedPid === host.pid ? Effect.succeed(false) : host.isAlive(wake.armedPid)
      /** At boot: every wake a previous server of this home was waiting on, and that no live process watches, is followed again. */
      const rearmWakes = Effect.gen(function* () {
        if (keeperHome === null || protocol.id !== claudeCodeProtocolId) return
        const directory = path.dirname(KeeperClient.recordOf({ path, home: keeperHome, runId: 'any' }))
        const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const pending = yield* Effect.forEach(
          names.filter(name => name.endsWith('.wake.json')),
          name =>
            fileSystem.readFileString(path.join(directory, name)).pipe(
              Effect.map(decodePendingWake),
              Effect.orElseSucceed(() => Option.none<PendingWake>()),
            ),
        )
        yield* Effect.forEach(
          pending.flatMap(each => (Option.isSome(each) ? [each.value] : [])),
          wake => Effect.flatMap(watchedElsewhere(wake), elsewhere => (elsewhere ? Effect.void : watchBackground(wake))),
          { discard: true },
        )
      }).pipe(Effect.catchCause(cause => Effect.logWarning('the pending wakes of warm Claude Code sessions were not re-armed', { cause })))
      /** How to stop each CLI this process started, by run. */
      const kills = new Map<string, Effect.Effect<void>>()
      /** Runs cancelled before their CLI registered a way to stop it: that CLI is stopped as soon as it registers. */
      const stopOnRegister = new Set<string>()
      const runStop = yield* FiberSet.makeRuntime()
      /** Each CLI this process runs on this machine, by run: `harness.processes` names its thread to the host dashboard. */
      const cliProcesses = new Map<string, (typeof harnessProcesses.output.Type)[number]>()
      const locks = new Map<string, Semaphore.Semaphore>()
      const lockFor = (threadId: string) => {
        const lock = locks.get(threadId) ?? Semaphore.makeUnsafe(1)
        locks.set(threadId, lock)
        return lock
      }
      /**
       * The thread's turn as this process claimed it: taken under the thread lock before `runs.start` records the row, so
       * two callers that arrive together join one claim instead of consuming the same prompt twice.
       */
      const claims = new Map<string, TurnClaim>()
      /** The quota follow-ups this process is starting: claimed in strict quota mode, whatever the installation's default. */
      const strictResumes = new Set<string>()
      /** Drops a thread's claim only when it is still that claim's run: the journal owns it once the row exists. */
      const releaseClaim = (threadId: string, runId: string) => {
        if (claims.get(threadId)?.runId === runId) claims.delete(threadId)
      }
      const info = infoOf(definition)
      /**
       * Whether this runtime may be asked for `model`: a model of another runtime (`claude-code/…` asked of codex) is
       * refused with the call that runs it there; another provider's id with no runtime of its own, with the way to pick
       * one of this CLI's models.
       */
      const modelVerdict = (input: { readonly threadId: string; readonly model: string | undefined }) =>
        Effect.gen(function* () {
          if (input.model === undefined || Option.isSome(cliModel(definition.id, input.model))) return Verdict.allow
          const namespace = input.model.split('/', 1)[0] ?? ''
          const kernel = yield* Kernel
          const agents = yield* kernel.invoke(agentsList, {}).pipe(Effect.orElseSucceed(() => []))

          const elsewhere = agents.some(agent => agent.id === namespace)
            ? ` That id names the ${namespace} runtime: notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${namespace}","model":"${input.model}","wait":true}' (or leave the agent out, and the model picks it).`
            : ` Pick a ${definition.id} model instead (notre models list shows the ones this installation can reach).`
          return Verdict.deny(`${definition.id} cannot run ${input.model}: it is another provider's model id, so no turn was started.${elsewhere}`)
        })
      // Each binary is probed at most once a minute: a CLI installed while notrecode runs shows up without a restart, and
      // a newly configured one at once.
      const probes = new Map<string, Effect.Effect<boolean>>()
      const installed = Effect.gen(function* () {
        const { binary } = yield* currentCli
        const probe = probes.get(binary) ?? (yield* Effect.cachedWithTTL(cliInstalled({ fs: fileSystem, path })(binary), '1 minute'))
        probes.set(binary, probe)

        return yield* probe
      })
      const kind = externalTurnKindOf(definition.id)
      const backgroundKind = `${kind}.background`
      const keeperHome = (yield* CliLedger).home
      /**
       * The boot sweep, once `runs.recover` re-drove the runs this home left running (each settles from its keeper or its
       * spool): a spool whose run of this runtime has settled, or no longer exists, is the leftover of a crash between the
       * receipt and `finish`, and is removed with its record.
       */
      const sweepSpools = Effect.gen(function* () {
        if (keeperHome === null) return
        const kernel = yield* Kernel
        yield* KeeperClient.pruneEndLogs({ home: keeperHome })
        const directory = path.dirname(KeeperClient.spoolOf({ path, home: keeperHome, runId: 'any' }))
        const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        // A warm session's spool is read by the turn that resumes it (S11), never swept here; a new session of the same id
        // starts over it.
        const runIds = names.filter(name => name.endsWith('.spool.jsonl') && !name.startsWith('session-')).map(name => name.slice(0, -'.spool.jsonl'.length))
        yield* Effect.forEach(
          runIds,
          runId =>
            Effect.gen(function* () {
              if (Option.isSome(yield* KeeperClient.find({ home: keeperHome, runId }))) return
              const detail = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.option)
              if (Option.isSome(detail) && (detail.value.kind !== kind || !RunStates.isTerminal(detail.value.state))) return
              yield* KeeperClient.finish({ home: keeperHome, runId })
            }),
          { discard: true },
        )
      }).pipe(
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
        Effect.catchCause(cause => Effect.logWarning('the keeper spool sweep did not finish; it runs again at the next boot', { cause })),
      )
      /**
       * Whether this thread wants the follow-up: its own `agent-runtimes.quotaResume`, else the value the generation was
       * built with (the project's or the installation's). A kernel without `config.resolve` keeps the latter.
       */
      const resumeQuotaIn = (threadId: string) =>
        resolveSetting({ key: 'agent-runtimes.quotaResume', threadId, schema: Schema.Boolean, threadOnly: true }).pipe(
          Effect.map(Option.getOrElse((): boolean => definition.quotaResume === true)),
        )
      /**
       * A turn every account refused for quota before any output fails; with `quotaResume` on for its thread, one follow-up
       * reads the same input in strict quota mode, so it parks on the earliest reset the account plugin names and starts a
       * CLI only once an account proves headroom. It waits for the failed run to settle first, whichever drive settles it,
       * and its run id derives from that run, so one failure starts at most one follow-up and a chain stops at
       * `maxQuotaResumes`.
       */
      const resumeAfterQuota = (spent: { readonly runId: string; readonly threadId: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (!(yield* resumeQuotaIn(spent.threadId))) return
          const runId = quotaResumeOf(spent.runId)
          if (runId === null)
            return yield* Effect.logWarning('a turn was refused for quota again after its follow-ups; no further follow-up starts', {
              runId: spent.runId,
              follow: maxQuotaResumes,
            })
          yield* kernel.stream(runsWatch, { runId: spent.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
            Stream.runHead,
          )
          const failed = yield* kernel.invoke(runsGet, { runId: spent.runId })
          if (failed.state !== 'failed') return
          strictResumes.add(runId)
          yield* kernel
            .invoke(agentRun, { threadId: spent.threadId, agent: definition.id, runId })
            .pipe(Effect.ensuring(Effect.sync(() => strictResumes.delete(runId))))
        }).pipe(Effect.catchCause(cause => Effect.logWarning('the follow-up of a turn refused for quota did not start', { cause })))
      // Before any turn of this boot: groups a killed server left running are stopped, and every new one is written down.
      const ledger = yield* makeCliLedger({ fs: fileSystem, path, runtime: definition.id, scope: forkScope })
      const turnDeps: Omit<TurnDeps, 'binary' | 'args'> = {
        protocol,
        model: definition.model,
        accountAttempts: definition.accountAttempts ?? 3,
        auth: definition.auth ?? 'cli',
        requiresAccountPlugin: definition.requiresAccountPlugin === true,
        // Only a remote turn runs it: a local CLI starts in the workspace it already installed its dependencies in.
        remoteSetup: definition.remoteSetup,
        /** Four hours: a worker turn survives a long build, and a lost worker still leaves a limit that ends it. */
        remoteTurnTimeoutMs: definition.remoteTurnTimeoutMs ?? 14_400_000,
        /** One minute (plans/work/claude-runtime.md D9): long enough for a quiet build step, short enough to beat a person's doubt. */
        remoteStallMs: definition.remoteStallMs ?? 60_000,
        /** Two minutes: a keeper on a loaded host (load 27 seen) took longer than 10 s to listen. */
        keeperAttachTimeoutMs: definition.keeperAttachTimeoutMs ?? 120_000,
        keeperLostMs: definition.keeperLostMs,
        /** Ten by default on macOS and Linux (`agent-runtimes.processPriority`): the CLI and every command it starts. */
        launchPriority: LaunchPriority.chosen(definition.launchPriority),
        onBackground: wake => watchBackground({ turn: wake.turn, keeperId: wake.keeperId, after: wake.after, taskIds: [...wake.taskIds] }, wake.runId),
        warmSessions:
          definition.claudeSessions === true && protocol.id === claudeCodeProtocolId
            ? {
                /** Ten minutes: dshfiles keeps 30, t3code 2, opencode 5 (plans/work/claude-runtime.md D1). */
                idleMs: definition.claudeIdleMs ?? 600_000,
                /** Four hours, as t3code pins a session that still runs background work. */
                backgroundPinMs: definition.claudeBackgroundPinMs ?? 1_800_000,
                /** Fifteen minutes: a restart or an update is over long before (plans/09-decisions.md). */
                unansweredMs: definition.claudeUnansweredMs ?? 900_000,
                wakeIdleMs: definition.claudeWakeIdleMs,
                maxWarmIdle: definition.maxWarmIdleSessions ?? (yield* warmIdleDefault),
              }
            : null,
        cacheWarm:
          protocol.id === claudeCodeProtocolId && (definition.claudeCacheWarmMs ?? claudeCacheWarmDefaultMs) > 0
            ? {
                warmer: yield* makeCliCacheWarmer({ concurrency: 2, minPromptTokens: definition.claudeCacheWarmMinTokens ?? claudeCacheWarmMinPromptTokens }),
                lifetimeMs: claudeCacheLifetimeMs,
                durationMs: definition.claudeCacheWarmMs ?? claudeCacheWarmDefaultMs,
              }
            : null,
        globalInstructions: definition.globalInstructions ?? true,
        waitForSignIn: definition.waitForSignIn === true,
        quotaSpent: spent => Effect.asVoid(Effect.forkIn(resumeAfterQuota(spent), forkScope)),
        mcpGateway: yield* McpGateway,
        plainChatRoot: yield* PlainChatRoot,
        publish: event => bus.publish(agentEventsTopic, event),
        spawner,
        fileSystem,
        path,
        register: run => {
          kills.set(run.runId, run.started.kill)
          if (stopOnRegister.delete(run.runId)) runStop(run.started.kill)
          if (run.started.pid === null) return
          cliProcesses.set(run.runId, { pid: run.started.pid, agent: definition.id, thread: run.thread, runId: run.runId })
          // A keeper's CLI outlives this server on purpose: the next boot re-attaches to it, never stops it.
          if (run.started.kept !== true) ledger.record(run.started.pid, run.runId)
        },
        keeperHome,
        remembered: yield* makeApprovalGrants,
        unregister: runId => {
          const pid = cliProcesses.get(runId)?.pid
          if (pid !== undefined) ledger.forget(pid)
          kills.delete(runId)
          cliProcesses.delete(runId)
        },
      }
      // With `handoverRetry: "auto"`, a failed turn is offered to the lost-turn resume, which reads the reason it settles with.
      const body = (input: ExternalTurnInput) =>
        Effect.flatMap(currentCli, cli => externalTurnBody({ ...turnDeps, ...cli })(input)).pipe(
          Effect.tapError(() =>
            definition.handoverRetry === 'auto'
              ? Effect.flatMap(RunScope, scope => Effect.asVoid(Effect.forkIn(resumeAfterLoss(sources, { runId: scope.runId }), forkScope)))
              : Effect.void,
          ),
        )

      /**
       * Once a turn of `threadId` settled, a person's message it never read starts the next one: a message that arrived
       * while that turn was finishing joined it after its prompt was read, and a wake run reads no new input (owner
       * 2026-12-11: such a message waited, unanswered, until the next message). Only input past the settled turn's prompt
       * (`through`) counts, so a turn that failed on its own prompt is not started again.
       */
      const followUp = (input: { readonly threadId: string; readonly through: number }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const messages = yield* liveGoalRounds(
            yield* ExternalThreadHistory.newest({
              threadId: input.threadId,
              enough: read => ExternalThreadHistory.reachesFrontier(read, { agent: definition.id, below: input.through }),
            }),
          )
          const frontier = ExternalThreadHistory.lastOwnSeq(messages, definition.id)
          const pending = ExternalThreadHistory.pendingThrough(messages, { after: frontier, agent: definition.id })
          // Only input that arrived while the turn ran, before its last answer: a message posted after it settled belongs
          // to whoever posts it next, who runs it.
          const lastAnswer = messages.findLast(message => message.author.id === `agent:${definition.id}`)?.seq ?? 0
          const unread = ExternalThreadHistory.pending(messages, { after: input.through, through: lastAnswer, agent: definition.id })
          if (pending === null || unread.length === 0) return
          yield* kernel.invoke(agentRun, { threadId: input.threadId, agent: definition.id })
        }).pipe(Effect.catchCause(cause => Effect.logWarning('a message posted while a turn settled did not start the next turn', { cause })))
      /** Whether the thread holds input its latest turn of this kind never read; if so, starts the turn that reads it. */
      const resumeThread = (latest: { readonly runId: string; readonly threadId: string }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          // An archived thread refuses every turn, so reading it only failed again at each pass (2026-12-20).
          if ((yield* kernel.invoke(threadsGet, { thread: latest.threadId })).archivedAt !== null) return false
          const turn = decodeTurnInput((yield* kernel.invoke(runsGet, { runId: latest.runId })).input)
          if (Option.isNone(turn)) return false
          if (!(yield* ExternalThreadHistory.mayHaveInputPast({ threadId: latest.threadId, through: turn.value.through, agent: definition.id }))) return false
          const messages = yield* liveGoalRounds(
            yield* ExternalThreadHistory.newest({
              threadId: latest.threadId,
              enough: read => ExternalThreadHistory.reachesFrontier(read, { agent: definition.id }),
            }),
          )
          // Input another agent answered since was read there: restarting this one on it replayed a thread that moved on (2026-12-20).
          const after = Math.max(
            ExternalThreadHistory.lastOwnSeq(messages, definition.id),
            ExternalThreadHistory.lastOtherAnswerSeq(messages, definition.id),
            turn.value.through,
          )
          if (ExternalThreadHistory.pendingThrough(messages, { after, agent: definition.id }) === null) return false
          const run = yield* kernel.invoke(agentRun, { threadId: latest.threadId, agent: definition.id })

          return run.started
        }).pipe(Effect.catchCause(cause => Effect.as(unreadNotResumed({ threadId: latest.threadId, cause }), false)))
      /**
       * A handed-off server refuses every `runs.start` while its own turns still settle (serve-handoff's drain gate), so the
       * follow-up of a turn that settled there, or a message sent to it then, was refused and nothing started it again: the
       * input waited until someone posted the next message. A thread idle since before the restart lost a message sent
       * during it the same way. Each recovery pass reads the threads whose latest turn of this kind settled, whenever it
       * settled, and starts a turn where input is left that turn never read; a turn still waiting on its owner is not
       * settled and is left alone. `agent.run` claims per thread, so a racing message or a second pass joins that turn or
       * finds nothing left to run.
       */
      const resumeUnread = Effect.gen(function* () {
        const kernel = yield* Kernel
        const latest = yield* kernel.invoke(runsList, { kind, latestPerThread: true, limit: 200 })
        const settled = latest.flatMap(run => (run.threadId !== null && RunStates.isTerminal(run.state) ? [{ runId: run.runId, threadId: run.threadId }] : []))
        if (settled.length === 0) return
        const started = yield* Effect.forEach(settled, resumeThread, { concurrency: 4 })
        yield* Effect.logInfo('resumed the input turns left unread across a handover', {
          kind,
          settled: settled.length,
          started: started.filter(Boolean).length,
        })
      }).pipe(Effect.catchCause(cause => Effect.logWarning('the input turns left unread across a handover were not resumed', { cause })))
      const start = (input: typeof agentRun.input.Type) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          if (input.agent !== definition.id)
            return yield* new AgentNotFound({
              agent: input.agent ?? 'default',
              known: [definition.id],
              hint: `Call agent.run with agent: "${definition.id}", or load the runtime that serves that agent.`,
            })
          const caller = yield* CurrentInvocation
          if (Option.isNone(yield* Effect.option(kernel.operation(workspaceRoot.id))))
            return yield* new AgentLoopFailure({
              message: 'workspace.root is not registered, so there is no directory to run the external agent in',
              hint: 'Load a workspace plugin (workspace or tools-core) before calling agent.run.',
            })
          const thread = yield* kernel.invoke(threadsGet, { thread: input.threadId })
          if (thread.archivedAt !== null)
            return yield* new ThreadArchived({ thread: thread.id, hint: 'Unarchive the thread with threads.unarchive, then retry.' })
          // Strict quota is an installation's choice and is frozen here, before the claim: a replay after a restart keeps
          // the mode the turn was claimed in, whatever the environment says by then.
          const installationStrict = yield* Config.Boolean(externalQuotaHolds).pipe(
            Config.withDefault(false),
            Effect.orElseSucceed(() => false),
          )
          const strictQuota = installationStrict || (input.runId !== undefined && strictResumes.has(input.runId))
          // The brief of the role this turn carries (`profile`, the composer's agent select), frozen with the turn so a replay
          // keeps the brief it was claimed with.
          const instructions =
            input.profile === undefined
              ? undefined
              : yield* kernel.invoke(agentsGet, { id: input.profile }).pipe(
                  Effect.map(profile => profile.instructions),
                  Effect.catch(() =>
                    Effect.fail(
                      new AgentLoopFailure({
                        message: `the agent profile ${input.profile} could not be read, so its brief cannot ride on this turn`,
                        hint: "Pick the agent again in the composer's agent select (`notre agents list` names them), then send again.",
                      }),
                    ),
                  ),
                )
          // The caller's message is posted under the claim, once nothing refuses the turn: a refused run leaves no message.
          const post = (message: NonNullable<typeof input.message>) =>
            Effect.map(kernel.invoke(messagesSend, { thread: thread.id, parts: message.parts }), posted => ({ messageId: posted.id }))
          const claimed = yield* lockFor(thread.id).withPermit(
            Effect.gen(function* () {
              // The claim under this lock is read before the journal: a caller that arrives while the first one is waiting
              // for `runs.start` to record its row finds no run yet, and must join that claim instead of claiming again.
              const pending = claims.get(thread.id)
              // A claim outlives its run by the moment `runs.start` takes to return: a caller that arrives once the run
              // settled (the queue sends on `completed`) would join a turn that reads nothing more (incident 2026-12-14).
              const pendingState = pending === undefined ? undefined : yield* claimedState(pending.runId)
              const active: JoinedTurn | null =
                pending === undefined || pendingState === undefined || RunStates.isTerminal(pendingState)
                  ? yield* activeRun(thread.id, definition.id)
                  : { runId: pending.runId, state: pendingState, execution: pending.execution }
              // A person who asks for a turn now (a new message, a retry, a fresh session: what a switch of account or
              // provider sends) replaces every quota follow-up still waiting for its reset on the thread, this agent's or
              // another provider's: the turn it starts reads the same messages, and a refusal of it starts a chain of its
              // own. Joining the parked follow-up would leave the switch waiting for a reset it no longer needs.
              const asksNow = input.message !== undefined || input.retry === true || input.freshSession === true
              const parked = asksNow ? yield* parkedQuotaFollowUps(thread.id) : []
              yield* Effect.forEach(
                parked,
                runId =>
                  kernel
                    .invoke(runsCancel, { runId, reason: 'a turn the person asked for replaced this quota follow-up' })
                    .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error)))),
                { discard: true },
              )
              const superseded = active !== null && parked.includes(active.runId)
              const running = superseded ? null : active
              if (running !== null && input.execution !== undefined && !sameExecution(input.execution, running.execution))
                return yield* joinRefusal(running.runId, input.execution, running.execution)
              const joins = running !== null
              const posted = input.message === undefined || (joins && input.message.postWhenJoined === false) ? {} : yield* post(input.message)
              if (joins) return { _tag: 'Joined' as const, ...running, posted }
              const resumes = definition.resume !== false
              // A fresh session with nothing pending resends the latest input, which may sit anywhere back: that rare ask
              // reads the whole thread. Otherwise the newest messages settle the frontier; the session and its spend are
              // found by their markers, which on a long thread can sit thousands of messages back or not at all.
              const read =
                input.freshSession === true || input.retry === true
                  ? yield* ExternalThreadHistory.messages(thread.id)
                  : yield* ExternalThreadHistory.newest({
                      threadId: thread.id,
                      enough: read => ExternalThreadHistory.reachesFrontier(read, { agent: definition.id }),
                    })
              const messages = yield* liveGoalRounds(read)
              const frontier = ExternalThreadHistory.lastOwnSeq(messages, definition.id)
              const pendingThrough = ExternalThreadHistory.pendingThrough(messages, { after: frontier, agent: definition.id })
              // A fresh session or a retry asked for with nothing pending sends the latest input again: the reviewed way out
              // of a turn that failed, stopped or whose delivery is uncertain (its message was already read, so nothing else
              // is pending). A retry keeps the stored session, so the CLI resumes where it stopped.
              const range =
                pendingThrough !== null
                  ? { after: frontier, through: pendingThrough }
                  : input.freshSession === true || input.retry === true
                    ? ExternalThreadHistory.lastInput(messages, definition.id)
                    : null
              if (range === null) return yield* new NothingToRun({ thread: thread.id, hint: nothingToRunHint })
              const after = range.after
              const through = range.through
              // The thread's own `agent-loop.defaultModel` selects the model when the caller names none, read here at the
              // turn's boundary: this turn runs what the thread asked for, not what the next one sets.
              const selected = yield* resolveSetting({ key: 'agent-loop.defaultModel', threadId: thread.id, schema: Schema.String, threadOnly: true })
              const ambient = Option.getOrUndefined(selected)
              // An ambient default from another provider is dropped here, not refused: a thread can hold `opencode-go/…`
              // while this runtime runs its own model (a Claude login beside an opencode-go key), and the runtime's model
              // is what an unasked turn runs. Only the thread's own namespace is kept — never dropped silently as if it
              // were absent — and an explicit `agent.run { model }` is still refused by the turn when it is foreign.
              const ambientModel = ambient === undefined || Option.isSome(cliModel(definition.id, ambient)) ? ambient : undefined
              const storedRoute = Option.getOrUndefined(
                yield* resolveSetting({ key: 'agent-loop.modelRoute', threadId: thread.id, schema: ThreadModelRoute, threadOnly: true }),
              )
              const route = input.route ?? (input.model === undefined || input.model === storedRoute?.model ? storedRoute : undefined)
              const selectedModel = route?.model ?? ambientModel
              // The effort a native turn on this thread would ask for: the caller's, else the thread's setting (and the
              // project's and installation's under it), frozen with the turn like its model.
              const askedEffort =
                route === undefined
                  ? (input.reasoningEffort ??
                    Option.getOrUndefined(yield* resolveSetting({ key: 'agent-loop.reasoningEffort', threadId: thread.id, schema: ReasoningEffort })))
                  : (route.effort ?? undefined)

              const stored =
                !resumes || input.freshSession === true
                  ? null
                  : yield* ExternalThreadHistory.latestSession({ threadId: thread.id, read: messages, agent: definition.id })
              // A CLI that takes a model and an effort only when it opens a session (Vibe) keeps running the ones that session
              // started with: a different one starts a fresh session instead of running the previous one unasked.
              const asked = route?.model ?? input.model ?? selectedModel
              const requested = asked === undefined ? undefined : Option.getOrUndefined(cliModel(definition.id, asked))
              const effort = yield* effortFor(askedEffort, requested ?? stored?.model ?? definition.model ?? protocol.defaultModel)
              const switched = stored !== null && ((requested !== undefined && stored.model !== requested) || stored.effort !== (effort ?? null))
              const session = switched && definition.protocol === vibeProtocolId ? null : stored
              const freshCause = freshCauseOf({
                neverResumes: definition.resume === false,
                asked: input.freshSession === true,
                dropped: stored !== null && session === null,
              })
              const sessionSpent =
                session === null
                  ? null
                  : yield* ExternalThreadHistory.latestSpent({ threadId: thread.id, read: messages, agent: definition.id, sessionId: session.sessionId })
              const runId = input.runId ?? WallClock.randomId()
              // The claim is recorded before the lock is released, with the binding it runs as, so the next caller joins
              // this run id and this executor rather than the empty journal.
              claims.set(thread.id, { runId, execution: input.execution })

              return {
                _tag: 'Claimed' as const,
                runId,
                posted,
                after,
                through,
                session,
                freshCause,
                selectedModel,
                route,
                effort,
                spent: sessionSpent,
              }
            }),
          )
          if (claimed._tag === 'Joined') return { runId: claimed.runId, started: false, state: claimed.state, ...claimed.posted }
          /** The model choice the turn froze: it rides along only when one was made, so an unselected model stays unset. */
          const choice = choiceOf(claimed.route?.model ?? input.model, claimed.selectedModel)
          const fromThread: typeof ExternalTurnInput.Type = {
            threadId: thread.id,
            agent: definition.id,
            user: caller.participant,
            after: claimed.after,
            through: claimed.through,
            sessionId: claimed.session?.sessionId ?? null,
            sessionAccount: claimed.session?.account ?? null,
          }
          const anyAccount: typeof ExternalTurnInput.Type = claimed.freshCause === undefined ? fromThread : { ...fromThread, freshCause: claimed.freshCause }
          // A picked route names the exact account: the turn leases only that one.
          const pinned = claimed.route?.account ?? null
          const unbound: typeof ExternalTurnInput.Type = pinned === null ? anyAccount : { ...anyAccount, account: pinned }
          // The account and worker this turn must run as, journaled with the turn so a replay reads the same binding.
          const opened: typeof ExternalTurnInput.Type = input.execution === undefined ? unbound : { ...unbound, execution: input.execution }
          // A CLI that refuses `--model` on a resume keeps running the alias the session was opened with: the turn
          // carries it, so its messages, its usage and the next marker name that alias and not the runtime's default.
          const session = claimed.session?.model
          const modelled = session === null || session === undefined ? opened : { ...opened, sessionModel: session }
          const based = claimed.spent === null ? modelled : { ...modelled, sessionSpent: claimed.spent }
          const chosen: typeof ExternalTurnInput.Type = { ...based, ...choice }
          const plainTurn: typeof ExternalTurnInput.Type = claimed.effort === undefined ? chosen : { ...chosen, reasoningEffort: claimed.effort }
          // The thread's project rides along so the usage it records is grouped under it.
          const basedTurn: typeof ExternalTurnInput.Type = thread.project === null ? plainTurn : { ...plainTurn, project: thread.project }
          const briefed: typeof ExternalTurnInput.Type = instructions === undefined || instructions === '' ? basedTurn : { ...basedTurn, instructions }
          const turn: typeof ExternalTurnInput.Type = strictQuota ? { ...briefed, strictQuota: true } : briefed
          // A fan-out child (`swarm.run`'s task, a delegated child) is journaled under the caller's run, as a native turn is:
          // without it `runs.children` misses this turn and the thread list cannot nest it under its coordinator.
          const parent = input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }
          const startRun = kernel.invoke(runsStart, { kind, input: turn, threadId: thread.id, runId: claimed.runId, ...parent }).pipe(
            Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))),
            // The claim lives until the journal owns the turn: recorded, this run needs no claim (activeRun finds it), and a
            // refusal or an interrupt before that clears it so the next caller claims a new turn instead of joining nothing.
            Effect.ensuring(Effect.sync(() => releaseClaim(thread.id, claimed.runId))),
            Effect.ensuring(Effect.sync(() => stopOnRegister.delete(claimed.runId))),
            Effect.tap(run =>
              RunStates.isTerminal(run.state) ? Effect.forkIn(followUp({ threadId: thread.id, through: claimed.through }), forkScope) : Effect.void,
            ),
          )
          if (input.wait !== true) {
            // The run row is written before the answer: a caller that does not wait reads `started` as a journaled turn,
            // so a refusal fails this call instead of a forked start that only logs it.
            yield* kernel.invoke(runsStart, { kind, input: turn, threadId: thread.id, runId: claimed.runId, deferDrive: true, ...parent }).pipe(
              Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))),
              Effect.onExit(exit =>
                exit._tag === 'Success'
                  ? Effect.void
                  : Effect.sync(() => {
                      releaseClaim(thread.id, claimed.runId)
                      stopOnRegister.delete(claimed.runId)
                    }),
              ),
            )
            yield* Effect.forkIn(
              startRun.pipe(Effect.catchCause(cause => Effect.logWarning('external agent turn failed outside its run; inspect it with runs.get', cause))),
              forkScope,
            )
            return { runId: claimed.runId, started: true, state: 'queued' as const, ...claimed.posted }
          }
          const run: RunSummary = yield* startRun

          return { runId: run.runId, started: true, state: run.state, ...claimed.posted }
        })

      /**
       * What the domain modules under `contributions/` read: the runtime this boot resolved and the bookkeeping the
       * domains share. `start`, `body` and the model guard stay here, because they are what this plugin wires, not one
       * domain's own business.
       */
      const sources: RuntimeSources = {
        pluginId: `agent-runtimes-${options.id}`,
        definition,
        protocol,
        kind,
        backgroundKind,
        agentRunId: agentRun.id,
        info,
        installed,
        currentCli,
        cliProcesses,
        modelVerdict,
        decodeTurnInput,
        runKind,
        awaitEvent,
        queueAdd: agentQueueAdd,
        start,
        body,
        steerLive,
        queuesSteering: definition.protocol === codexProtocolId || definition.protocol === codexAppServerProtocol.id,
        kills,
        stopOnRegister: runId => {
          stopOnRegister.add(runId)
        },
        keeperHome,
        fileSystem,
        path,
        sweepSpools,
        rearmWakes,
        resumeUnread,
        recoverWarmSessions: warmRecovery,
        isClaudeCode: options.protocol === claudeCodeProtocolId,
      }

      const gateway = yield* McpGateway
      /** The person's own trust action on a Codex home: the CLI and hook command a turn of this runtime would run with. */
      const guardHook = isCodexProtocol(definition.protocol)
        ? [
            contribute(agentCodexGuardHook).impl({
              name: definition.id,
              run: input =>
                Effect.flatMap(currentCli, cli =>
                  codexGuardHook(
                    {
                      spawner,
                      binary: cli.binary,
                      extraArgs: cli.args,
                      gateway,
                      cwd: input.codexHome,
                      environment: { CODEX_HOME: input.codexHome },
                      extendEnv: true,
                      ownsHome: false,
                    },
                    input.action,
                  ),
                ).pipe(
                  Effect.catchTag('ExternalAgentFailure', failure =>
                    Effect.succeed({ state: 'unavailable' as const, command: gateway?.shellHook ?? null, message: failure.message, hint: failure.hint }),
                  ),
                ),
            }),
          ]
        : []

      return [...runtimeContributionDomains.toSorted((left, right) => left.order - right.order).flatMap(domain => domain.build(sources)), ...guardHook]
    }),
  })
