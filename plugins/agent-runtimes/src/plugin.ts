import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { resolveModelDefaults } from '@notrecode/runtime-contracts/model-defaults'
import {
  type AgentInfo,
  AgentLoopFailure,
  AgentNotFound,
  agentRun,
  agentsGet,
  agentsList,
  NothingToRun,
  postOnce,
  publishAgentEvent,
} from '@notrecode/agent-loop'
import { liveGoalRounds, nothingToRunHint, ThreadModelRoute, turnRunKind } from '@notrecode/agent-loop/contracts'
import { agentQueueAdd, agentTurnRoom } from '@notrecode/agent-loop/queue'
import { ThreadSettings } from '@notrecode/agent-loop/thread-settings'
import { TurnMessages } from '@notrecode/agent-loop/turn-messages'
import { EventBus } from '@notrecode/events-bus'
import { Host, LaunchPriority } from '@notrecode/host'
import { claimApprovalIssuer } from '@notrecode/kernel/approval-claim'
import type { InvokeError } from '@notrecode/kernel/errors'
import { contribute, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CurrentInvocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, KernelHandle } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { repeatWhileCurrent } from '@notrecode/kernel/repeat-while-current'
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
import { type Message, type MessagePart, messagesList, messagesSend, type Thread, ThreadArchived, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { ChildProcessSpawner } from 'effect/process'
import { workspaceRoot } from '@notrecode/tools-core/contracts'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { freeDiskBytes } from '@notrecode/storage/free-disk'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import {
  Cause,
  Clock,
  Config,
  Deferred,
  Duration,
  Effect,
  Exit,
  FiberSet,
  FileSystem,
  Option,
  Path,
  Queue,
  Result,
  Schedule,
  Schema,
  Semaphore,
  Stream,
} from 'effect'
import { agentCodexGuardHook } from '@notrecode/agent-runtime-contracts/accounts'
import { guardHookPersonOnly } from '@notrecode/agent-runtime-contracts/guard-hook-caller'
import { agentExternalCli, agentExternalModels, type ExternalCli } from '@notrecode/agent-runtime-contracts/cli'
import { harnessProcesses } from '@notrecode/agent-runtime-contracts/harness-processes'
import { claudeCodeProtocolId, codexProtocolId, externalTurnKindOf, piProtocolId, vibeProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import { accountsOfProfile } from '@notrecode/agent-runtime-contracts/profile-accounts'
import { type ExternalProtocol, protocolRegistry, UnknownProtocol } from '@notrecode/agent-runtime-contracts/protocol'
import {
  claudeBackgroundPinDefaultMs,
  claudeWakeCheckDefaultMs,
  OutputNotice,
  type ExternalAgentDefinition,
  ExternalAgentDefinition as ExternalAgentDefinitionSchema,
} from '@notrecode/agent-runtime-contracts/runtime-options'
import { ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import { Efforts, ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RoutePick } from '@notrecode/runtime-contracts/route-pick'
import { ExternalThreadHistory, steeredPartKind } from './history.ts'
import { ClaudeShellEnvironment } from './claude-shell-environment.ts'
import { type LocalLaunch, plainLaunch } from './launch-files.ts'
import { leftoverDefaultWaitMs } from './leftover-work.ts'
import { PiCommandLimit, piDefaultCommandLimitMs } from './pi-command-limit.ts'
import { ClaudeCliPolicy, cliModel, codexAppServerProtocol, Protocols } from './protocols.ts'
import { McpGateway, PlainChatRoot } from './mcp-gateway.ts'
import { codexGuardHook } from './codex-hook-trust.ts'
import type { StartedCli } from './process.ts'
import { artifactScheme, decodeArtifactBytes, externalTurnBody, resolveTurnPreset, type TurnDeps } from './turn.ts'
import { cannotHoldAgentToolList, heldToolList } from './tool-list.ts'
import { sweepEnded } from './ended-session.ts'
import { ExternalReceipt, warmStep } from './external-receipt.ts'
import { cliInstalled } from './cli-installed.ts'
import { CliLedger, makeCliLedger } from './cli-ledger.ts'
import { CompactWindowTrials } from './compact-window-trial.ts'
import { defaultTrialMinimumCuts, defaultTrialReadShare, readCounts as readOutputCapCounts, trialStopped } from './output-cap-counts.ts'
import { postOutputCapStopped } from './output-cap-notice.ts'
import { KeeperClient } from './keeper/client.ts'
import type { KeeperRecord } from './keeper/wire.ts'
import { LogNotice } from './keeper/log-notice.ts'
import { RunStates } from '@notrecode/runs/contracts'
import { continuedElsewhere } from '@notrecode/runs/continued-elsewhere'
import { ClaudeSessions, type WarmTurn } from './claude-session.ts'
import { SessionSpool } from './session-spool.ts'
import { agentExternalCacheWarmClaim, cacheWarmClaimOf } from './cache-warm-check.ts'
import { restoreCacheWarm } from './cache-warm-restore.ts'
import { restoredCacheWarmCall } from './cache-warm-restored.ts'
import { claudeCacheLifetimeMs, claudeCacheWarmDefaultMs, claudeCacheWarmMinPromptTokens, makeCliCacheWarmer } from './cli-cache-warm.ts'
import { agentExternalSessionsUnposted, agentExternalSessionsWake, WarmSpool } from './warm-unposted.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'
import { agentRunDomain } from './contributions/agent-run.ts'
import { agentsDomain } from './contributions/agents.ts'
import { inventoryDomain } from './contributions/inventory.ts'
import { activeStates } from './active-states.ts'
import { runErrorTags, runsFailure } from './contributions/run-common.ts'
import { backgroundStepFailed } from './background-step-failed.ts'
import { EarlierHelper, type LostJobs } from './earlier-helper.ts'
import { OutputGuard } from './output-guard.ts'
import { SessionLines } from './session-lines.ts'
import { profileOf } from './profile-accounts.ts'
import { threadRoute } from './thread-route.ts'
import { unreadNotResumed, unreadRefusal } from './unread-not-resumed.ts'
import { UnreadMail, unreadMailMaxAgeDefaultMs, unreadMailSkipsDefault } from './unread-mail.ts'
import { UnreadNotice } from './unread-notice.ts'
import { NothingUnread } from './nothing-unread.ts'
import { UnreadRetry, unreadRetryDefaultMs } from './unread-retry.ts'
import { type BackgroundReport, BackgroundRuns, runKindsDomain } from './contributions/run-kinds.ts'
import { resumeAfterLoss, roomFor, runsControlDomain } from './contributions/runs-control.ts'
import type { ContributionDomain, RuntimeSources } from './contributions/sources.ts'
import { steeringDomain } from './contributions/steering.ts'
import { viewsDomain } from './contributions/views.ts'
import { warmDomain } from './contributions/warm.ts'
import { writersDomain } from './contributions/writers.ts'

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
  writersDomain,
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
  /** The keeper process of the CLI it watches; absent on a wake left by a build that kept none. */
  cli: Schema.optionalKey(Schema.Int),
  /** That process as the run showing the wait is named by; absent on a wake whose run an earlier build started without it. */
  runCli: Schema.optionalKey(Schema.Int),
  after: Schema.Int,
  taskIds: Schema.Array(Schema.String),
  /** What those tasks are; absent on a wake left by a build that kept no names. */
  names: Schema.optionalKey(Schema.Array(Schema.String)),
  /** The file each task's output goes to, by task id; absent on a wake left by a build that kept none. */
  outputs: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
  /** The process groups of that CLI and its commands as last seen: whether a job may still run once its keeper is gone. */
  groups: Schema.optionalKey(Schema.Array(Schema.Int)),
  /**
   * The process watching it: while that one lives, no other re-arms it. A `notre mcp serve` boot that re-armed the
   * server's wake drove it with none of the server's live turns in view, beside one, and died with it (thread 77c9093f).
   */
  armedPid: Schema.optionalKey(Schema.Int),
})
type PendingWake = typeof PendingWake.Type

/** Where the run that shows a wake's wait stands. */
const waitPlaceOf = (wake: PendingWake) => ({ keeperId: wake.keeperId, ...(wake.runCli === undefined ? {} : { cli: wake.runCli }), after: wake.after })
const encodePendingWake = Schema.encodeSync(Schema.fromJsonString(PendingWake))
const decodePendingWake = Schema.decodeUnknownOption(Schema.fromJsonString(PendingWake))

/** A warm session's line after its turn that may mean background work reported: a task's end, or a result and the messages it answered. */
const decodeLateLine = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal('system'),
        subtype: Schema.Literal('task_notification'),
        task_id: Schema.optionalKey(Schema.String),
        tool_use_id: Schema.optionalKey(Schema.String),
        status: Schema.optionalKey(Schema.String),
        summary: Schema.optionalKey(Schema.NullOr(Schema.String)),
      }),
      Schema.Struct({ type: Schema.Literal('result'), user_message_uuids: Schema.optionalKey(Schema.Array(Schema.String)) }),
    ]),
  ),
)

/** Whether a late line is the answer to a message: the turn that sent the message posts it, in whichever server it runs. */
const answersMessage = (text: string) =>
  Option.exists(decodeLateLine(text), line => line.type === 'result' && line.user_message_uuids !== undefined && line.user_message_uuids.length > 0)

/**
 * Whether a late line wakes the session's thread: the CLI's own next result, or the end of a task the settled turn left
 * running. A task a subagent started for itself ends inside that subagent, and the CLI starts no turn for it, so a wake
 * on it waited for an answer that never came (owner 2026-12-14: "Working · Thinking" for minutes).
 */
const wakesOn = (taskIds: ReadonlyArray<string>) => (text: string) =>
  !answersMessage(text) && Option.exists(decodeLateLine(text), line => line.type === 'result' || line.task_id === undefined || taskIds.includes(line.task_id))

/**
 * The end of a task a person stopped between turns: the CLI starts no turn for it and tells its model with the next
 * message (`stop-one-task-2.1.354.ndjson`), so a wake on it would wait for an answer that never comes.
 */
const stoppedTask = (taskIds: ReadonlyArray<string>) => (text: string) =>
  Option.flatMap(decodeLateLine(text), line =>
    line.type === 'system' && line.status === 'stopped' && line.task_id !== undefined && taskIds.includes(line.task_id)
      ? Option.some({ taskId: line.task_id, callId: line.tool_use_id, summary: line.summary ?? null })
      : Option.none(),
  )

/**
 * The homes whose runs this process recovers. Kept outside the plugin's setup: a settings change sets it up again without
 * another recovery pass.
 */
const recoveringHomes = processState({ key: '@notrecode/agent-runtimes/plugin#recoveringHomes', make: () => new Set<string>() })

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

interface HeldClaim {
  threadId: string | undefined
  runId: string | undefined
}

/** After this agent claimed or started a run for the thread, a later call joins it instead of spawning a second CLI. */
/** Why a turn opens a new CLI session although the thread recorded one (`ExternalTurnInput.freshCause`). */
const freshCauseOf = (input: { readonly neverResumes: boolean; readonly asked: boolean; readonly copied: boolean; readonly dropped: boolean }) => {
  if (input.neverResumes) return 'never-resumes' as const
  if (input.asked) return 'asked' as const
  if (input.copied) return 'copied-thread' as const
  if (input.dropped) return 'model-changed' as const
  return undefined
}

/** What the follow-up of a stopped wake tells its CLI, whose session holds what the wake had read and done. */
const wakeGoesOnText =
  'Your last turn stopped because its account reached its limit, not because of the task. It was reading what a background task reported. Continue where it stopped; do not start over or repeat what is already done.'

/** Follow-ups in a row that got nothing done; one that worked, or a turn a person starts, begins a new chain. */
const maxQuotaResumes = 3

/**
 * The run id of the follow-up a quota failure starts, or null once the chain reached its cap: its place in the chain and the
 * turn a person started, so one failure never starts two.
 */
const quotaResumeOf = (failedRunId: string, worked: boolean) => {
  // A long job may cross more plans than the cap: it only ends a chain that gets nowhere.
  if (worked) return `${QuotaWait.resumePrefix}1-${failedRunId}`
  const chained = /^quota-resume-(?<depth>\d+)-(?<root>.+)$/u.exec(failedRunId)?.groups
  const depth = chained?.depth === undefined ? 0 : Number(chained.depth)
  const root = chained?.root ?? failedRunId
  return depth >= maxQuotaResumes ? null : `${QuotaWait.resumePrefix}${depth + 1}-${root}`
}

/**
 * The turns of a thread that wait for a spent plan's reset, of any external agent: a follow-up, and a turn that never
 * started because the only account it may use is spent.
 */
const parkedOnQuota = Effect.fn('turns parked on quota')(function* (threadId: string) {
  const kernel = yield* Kernel
  const waiting = yield* kernel
    .invoke(runsList, { threadId, states: ['waiting'], limit: 50 })
    .pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))

  return waiting.flatMap(run => (QuotaWait.holds(run) ? [run.runId] : []))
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

/** The binding a journaled turn runs as; undefined when it recorded none. */
const recordedExecution = Effect.fn('recorded execution')(function* (runId: string) {
  const kernel = yield* Kernel
  const detail = yield* kernel.invoke(runsGet, { runId }).pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))

  return Option.getOrUndefined(decodeTurnInput(detail.input))?.execution
})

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

/**
 * Why a turn naming no profile must not start as the thread's saved agent: the agent it names no longer exists, or it
 * runs on another CLI and its preset names a tool list this CLI cannot hold for it. `undefined` when the turn starts as
 * today: no saved agent, a plain CLI, the default agent without a harness, an agent on this CLI, another CLI's agent
 * whose preset names no list, or an `agents.get` failure other than `AgentNotFound` (left to the turn's own path).
 */
const savedAgentRefusal = Effect.fn('saved agent refusal')(function* (
  threadId: string,
  cli: { readonly id: string; readonly protocol: Pick<ExternalProtocol, 'id' | 'holdsToToolList'> },
): Effect.fn.Return<AgentLoopFailure | undefined, AgentLoopFailure | InvokeError, Kernel> {
  const saved = yield* resolveSetting({ key: 'agent-loop.agent', threadId, schema: Schema.String, threadOnly: true })
  if (Option.isNone(saved)) return undefined
  const kernel = yield* Kernel
  const read = yield* kernel.invoke(agentsGet, { id: saved.value }).pipe(
    Effect.map(info => ({ kind: 'found' as const, info })),
    Effect.catchTag('AgentNotFound', () => Effect.succeed({ kind: 'deleted' as const })),
    Effect.catchCause(() => Effect.succeed({ kind: 'failed' as const })),
  )
  if (read.kind === 'deleted')
    return new AgentLoopFailure({
      message: `the agent ${saved.value} of this thread was deleted, so the turn was not started. Choose another agent for this thread`,
      hint: `Pick one in the composer's agent select. Messages already in the thread are read by the next turn; a queued message goes out with Send now.`,
      refusal: 'saved-agent',
    })
  if (read.kind === 'failed') return undefined
  const found = read.info
  if (found.external === true) return undefined
  const harness = found.harness ?? undefined
  if (harness === undefined || harness === cli.id) return undefined
  const presetId = found.preset ?? undefined
  if (presetId === undefined) return undefined
  const preset = yield* resolveTurnPreset({ threadId, agentPreset: presetId }).pipe(
    Effect.catchTag('ExternalAgentFailure', failure => Effect.fail(new AgentLoopFailure({ message: failure.message, hint: failure.hint }))),
  )
  if (preset === undefined || heldToolList(preset) === undefined) return undefined
  const refused = cannotHoldAgentToolList({ threadId, agent: found.id, harness, preset: preset.id, protocol: cli.protocol })

  return refused === undefined ? undefined : new AgentLoopFailure({ message: refused.message, hint: refused.hint, refusal: 'saved-agent' })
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
        ? [agentExternalSessionsUnposted, agentExternalSessionsWake, agentExternalCacheWarmClaim]
        : isCodexProtocol(options.protocol)
          ? [agentCodexGuardHook]
          : [],
    setup: Effect.gen(function* () {
      // First statement: the claim closes when setup ends.
      const approvals = yield* claimApprovalIssuer
      const definition = yield* Schema.decodeUnknownEffect(ExternalAgentDefinitionSchema)(options)
      const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
      const bus = yield* EventBus
      // A CLI whose stream cannot name its session or its usage writes a report file instead: its directory and its
      // contents are the caller's filesystem, once per attempt.
      const fileSystem = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const host = yield* Host
      const forkScope = yield* Effect.scope
      // One claim list per loaded copy: the operation resolves to the current copy (cache-warm-check.ts).
      const cacheWarmClaim = cacheWarmClaimOf()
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
       * A model the CLI itself listed without a level takes none, when that protocol's CLI is one that names levels.
       */
      const effortFor = Effect.fn('effort fit')(function* (asked: ReasoningEffort | undefined, model: string) {
        if (asked === undefined) return undefined
        const kernel = yield* Kernel
        const catalog = Option.isNone(yield* Effect.option(kernel.operation(agentExternalModels.id)))
          ? null
          : yield* kernel.invoke(agentExternalModels, { agent: definition.id }).pipe(Effect.orElseSucceed(() => null))
        const choice = catalog?.choices.find(each => each.id === model || each.resolves === model)
        const listed = choice?.efforts ?? []
        if (listed.length === 0 && choice?.source === 'discovered' && protocol.efforts !== undefined) return undefined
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
        readonly makesWay: 'after-a-while' | 'at-once' | 'never'
        readonly once?: string | undefined
      }) =>
        Effect.gen(function* () {
          const reservation = yield* input.warm.reserve
          if (Option.isNone(reservation)) return Option.none()
          const kernel = yield* Kernel
          const before = yield* Clock.currentTimeMillis
          const message = yield* kernel
            .invoke(messagesSend, {
              thread: input.warm.threadId,
              ...(input.once === undefined ? {} : { once: input.once }),
              parts: [...input.parts, { _tag: 'Extension', kind: steeredPartKind, data: { runId: input.runId } }],
            })
            .pipe(
              // The steer asked about this thread, with all it carries.
              AskedAddress.partOf(messagesSend.id, input.warm.threadId),
              Effect.onExit(exit => (Exit.isSuccess(exit) ? Effect.void : reservation.value.release)),
            )
          // Stored by an earlier sender of the same thing, which also wrote it to its CLI: writing it again would ask twice.
          if (input.once !== undefined && message.at < before) {
            yield* reservation.value.release
            return Option.some({ runId: input.runId, messageSeq: message.seq, messageId: message.id, mode: input.mode, delivered: 'next-step' as const })
          }
          const progress = yield* reservation.value.expect(message.id)
          // A long paste steered in reads as its text, as in a turn's prompt (`ExternalThreadHistory.withTexts`).
          const [read] = yield* ExternalThreadHistory.withTexts([message], (id, maxChars) =>
            kernel.invokeEncoded('artifacts.get', { id, include: 'text', maxChars }),
          )
          const requestId = ClaudeSessions.newRequestId()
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
          const text = ExternalThreadHistory.steerLine(read ?? message, handed && protocol.images === true)
          const line = ClaudeSessions.takenInput({ text, images, uuid: message.id })
          const posted = { runId: input.runId, messageSeq: message.seq, messageId: message.id, mode: input.mode, delivered: 'next-step' as const }
          // A person stopped the turn meanwhile: the message is on its way to the queue and must not reach the CLI too.
          if (input.warm.stopping()) return Option.some(posted)
          yield* input.warm.keepLine(message.id, line)
          yield* input.warm.write(
            ClaudeSessions.steerInput({
              text,
              images,
              uuid: message.id,
              // The `now` line cuts the command: one that makes way is asked to move first.
              mode: input.makesWay === 'at-once' ? 'next-step' : input.mode,
              requestId,
            }),
          )
          const event = (state: 'queued' | 'delivered' | 'applied') =>
            publishAgentEvent(bus, {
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
          if (input.makesWay === 'after-a-while')
            yield* ClaudeSessions.makeWay({ warm: input.warm, messageId: message.id }).pipe(
              Effect.flatMap(tooOld => (tooOld ? UnreadNotice.tooOldToMove({ threadId: input.warm.threadId, agent: definition.id }) : Effect.void)),
              Effect.catchCause(cause => Effect.logWarning('the notice of an old CLI could not be posted', cause)),
              Effect.forkIn(forkScope),
            )
          if (input.makesWay === 'at-once') yield* Effect.forkIn(ClaudeSessions.readNow({ warm: input.warm, messageId: message.id, line }), forkScope)
          yield* Deferred.await(progress.delivered).pipe(
            Effect.andThen(event('delivered')),
            Effect.andThen(Deferred.await(progress.applied)),
            Effect.andThen(event('applied')),
            Effect.forkIn(forkScope),
          )

          return Option.some(posted)
        })
      /** Where a pending wake waits on disk, so a server that restarts while the task runs follows it again. */
      const wakeFile = (wake: { readonly keeperId: string; readonly after: number }) =>
        keeperHome === null ? null : path.join(path.dirname(KeeperClient.recordOf({ path, home: keeperHome, runId: 'any' })), WarmSpool.wakeFileOf(wake))
      /** The pending wake files this process follows now. */
      const watching = new Set<string>()
      /** The newest watch of each session: a later turn leaves its own, and the one that only idles before it ends. */
      const watches = new Map<string, Deferred.Deferred<void>>()
      /** The wakes with running jobs this process follows, as written down; one change of such a file at a time, so none comes back. */
      const working = new Map<string, PendingWake>()
      const wakeFiles = Semaphore.makeUnsafe(1)
      const dropWake = (file: string) =>
        wakeFiles.withPermits(1)(
          Effect.andThen(
            Effect.sync(() => working.delete(file)),
            fileSystem.remove(file).pipe(Effect.ignore),
          ),
        )
      /**
       * A warm turn settled while its CLI's background tasks run (S10): wait, attached to the session, for the first sign
       * of their end (a `task_notification`, or the CLI's own next result), then start a wake turn that reads the session
       * from that turn's last line and posts the late output on the thread. Gives up after `backgroundPinMs`. The pending
       * wake (its turn, the session line and the running task ids) is written down first and removed once the wake run
       * exists, and the wake run's id is fixed by the session line, so a restart re-arms it and never starts it twice.
       *
       * With no task running the session is watched too, quietly: no run shows it as working, it may end when it idles, and
       * the watch lasts until then. A report the CLI starts late still finds a reader (6 texts lost in an hour, 2026-12-25).
       *
       * A wake left for an earlier helper of the session is not followed in the present one, which never ran its jobs
       * (`EarlierHelper`): it waits for those jobs' processes and uses no helper meanwhile. The agent is told only of jobs that never reported.
       */
      const tellingLost = Semaphore.makeUnsafe(1)
      /**
       * The jobs of the session's other wakes that no report comes from either, so one message names them all: jobs that
       * have ended, and with a wait that is over also those nobody can look for. A wake whose report is in the session's
       * file, or that a person cancelled, is left to its own watch.
       */
      const lostBeside = Effect.fnUntraced(function* (wake: PendingWake, ended: boolean) {
        const own = wakeFile(wake)
        if (keeperHome === null || own === null) return []
        const directory = path.dirname(own)
        const names = (yield* fileSystem.readDirectory(directory)).filter(
          name => path.join(directory, name) !== own && Option.isSome(WarmSpool.wakePlaceOf(wake.keeperId, name)),
        )
        if (names.length === 0) return []
        const kernel = yield* Kernel
        const session = { home: keeperHome, runId: wake.keeperId }
        const present = yield* KeeperClient.find(session)
        const ends = yield* EarlierHelper.endsOf({ home: keeperHome, keeperId: wake.keeperId })
        const spool = Option.isSome(present) ? Option.none() : yield* KeeperClient.readSpool(session)
        const found = yield* Effect.forEach(names, name =>
          Effect.gen(function* () {
            // A wake its own watch closed meanwhile is gone.
            const read = yield* fileSystem.readFileString(path.join(directory, name)).pipe(Effect.option)
            const other = Option.getOrUndefined(Option.flatMap(read, decodePendingWake))
            if (other === undefined || other.taskIds.length === 0 || Option.exists(present, record => !EarlierHelper.isFor(other, Option.some(record), ends)))
              return []
            const state = yield* EarlierHelper.jobsOf(other, ends)
            if (state !== 'gone' && (ended || state !== 'unknown' || other.cli !== wake.cli)) return []
            if (Option.exists(spool, held => held.lines.some(line => line.seq > other.after && wakesOn(other.taskIds)(line.text)))) return []
            const run = yield* kernel.invoke(runsGet, { runId: BackgroundRuns.runIdOf(waitPlaceOf(other)) }).pipe(Effect.option)
            if (Option.exists(run, each => each.state === 'cancelled')) return []

            return [{ cli: other.cli, taskIds: other.taskIds, names: other.names, outputs: other.outputs, ended: state === 'gone' }]
          }),
        )

        return found.flat()
      })
      /** Tells the agent of jobs whose report never came, once and together, and starts the one turn that reads it. */
      const tellLost = Effect.fnUntraced(function* (wake: PendingWake, lost: LostJobs) {
        const told = yield* tellingLost.withPermits(1)(
          Effect.gen(function* () {
            const beside = yield* lostBeside(wake, lost.ended)

            return yield* EarlierHelper.tellLost({ turn: wake.turn, keeperId: wake.keeperId, lost: [lost, ...beside] })
          }),
        )
        if (told)
          yield* wakeThread(wake.turn.threadId).pipe(
            withInvocation(EarlierHelper.teller({ thread: wake.turn.threadId, user: wake.turn.user, about: `lost-jobs:${wake.keeperId}` })),
          )
      })
      const followFailed = (cause: Cause.Cause<unknown>) =>
        Effect.logWarning('a background task of a warm Claude Code session was not followed to its end', { cause })
      /** Writes the end of a task stopped between turns on the call that started it, once, with no turn. */
      const postStopped = Effect.fn('stopped background command post')(
        function* (input: { readonly wake: PendingWake; readonly taskId: string; readonly callId: string | undefined; readonly summary: string | null }) {
          if (input.callId === undefined) return
          const kernel = yield* Kernel
          const { threadId: thread, agent, user } = input.wake.turn
          const key = `background-command-stopped:${input.wake.keeperId}:${input.taskId}`
          yield* kernel
            .invoke(messagesSend, {
              thread,
              once: key,
              parts: [{ _tag: 'ToolResult', callId: input.callId, output: { status: 'stopped', summary: input.summary }, isError: true }],
            })
            .pipe(
              AskedAddress.ownRow(messagesSend.id, thread),
              withInvocation({ participant: { id: `agent:${agent}`, kind: 'agent', onBehalfOf: user }, scope: { thread }, correlationId: key }),
            )
        },
        Effect.catchCause(cause => Effect.logWarning('a stopped background command could not be written on its thread', { cause })),
      )
      const watchBackground = (wake: PendingWake, armedBy?: string): Effect.Effect<void, never, Kernel> => {
        const file = wakeFile(wake)
        // Re-armed at the start and at the end of every recovery pass: a wake this process already follows is not followed twice.
        if (keeperHome === null || file === null || watching.has(file)) return Effect.void
        watching.add(file)
        const quiet = wake.taskIds.length === 0
        const replaced = Deferred.makeUnsafe<void>()
        const release = Effect.sync(() => {
          watching.delete(file)
          working.delete(file)
          if (watches.get(wake.keeperId) === replaced) watches.delete(wake.keeperId)
        })
        return Effect.gen(function* () {
          const present = yield* KeeperClient.find({ home: keeperHome, runId: wake.keeperId })
          // A keeper that died before this watch attached leaves a record that still names its CLI and commands.
          const stale = Option.isSome(present) ? Option.none<KeeperRecord>() : yield* KeeperClient.recorded({ home: keeperHome, runId: wake.keeperId })
          const named = Option.isSome(stale) && (wake.cli === undefined || stale.value.pid === wake.cli) ? stale : present
          const earlier = EarlierHelper.isFor(wake, present, yield* EarlierHelper.endsOf({ home: keeperHome, keeperId: wake.keeperId }))
          if (!earlier) {
            const before = watches.get(wake.keeperId)
            watches.set(wake.keeperId, replaced)
            if (before !== undefined) Deferred.doneUnsafe(before, Effect.void)
          }
          const groups = earlier || quiet ? undefined : Option.getOrUndefined(Option.map(named, EarlierHelper.groupsOf))
          const written: PendingWake = { ...wake, ...(groups === undefined ? {} : { groups }), armedPid: host.pid }
          yield* fileSystem.writeFileString(file, encodePendingWake(written), { mode: 0o600 })
          if (!quiet && !earlier) working.set(file, written)
          for (const [index, taskId] of wake.taskIds.entries()) outputs?.follow(wake.turn, { taskId, name: wake.names?.[index], file: wake.outputs?.[taskId] })
          const kernel = yield* Kernel
          // Shown while the work runs; a re-armed wake finds its run already started (its id is fixed by the session line).
          // Started before the turn settles, so a delegation report of that turn sees the work still running.
          const work = { threadId: wake.turn.threadId, ...waitPlaceOf(wake), tasks: wake.taskIds.length, names: wake.names ?? [] }
          // A refused start means this process starts no run now (a handed-off `notre serve` while its successor is on
          // probation): the wake stays on disk for the server that does, re-armed by its recovery pass or by this one's
          // after a rollback, instead of being followed here into a wake run that is refused too.
          const leftPending = (denied: { readonly by: string }) =>
            Effect.logDebug('a pending wake of a warm Claude Code session is left to the server that starts runs', {
              keeperId: wake.keeperId,
              after: wake.after,
              by: denied.by,
            }).pipe(Effect.as(false))
          const startedHere =
            quiet ||
            (yield* kernel.invoke(runsStart, { kind: backgroundKind, runId: BackgroundRuns.runIdOf(work), input: work, threadId: work.threadId }).pipe(
              Effect.as(true),
              Effect.catchTag('OperationDenied', leftPending),
              Effect.catchCause(cause => Effect.as(backgroundStepFailed({ step: 'start', kind: backgroundKind, work })(cause), true)),
            ))
          if (!startedHere) return yield* release
          const report = (data: BackgroundReport) =>
            quiet
              ? Effect.void
              : kernel
                  .invoke(runsSignal, { event: BackgroundRuns.eventOf(work), runId: BackgroundRuns.runIdOf(work), data })
                  .pipe(Effect.catchCause(backgroundStepFailed({ step: 'signal', kind: backgroundKind, work })))
          const settled = report({ waitsFor: null })
          const runEnded = (runId: string) =>
            kernel.stream(runsWatch, { runId }).pipe(
              Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
              // An end from before a retry is in its past: only one that still stands frees the session.
              Stream.filterEffect(event => Effect.map(kernel.invoke(runsGet, { runId: event.runId }), run => RunStates.isTerminal(run.state))),
              Stream.runHead,
            )
          let unheard = false
          const wakeInput = {
            ...wake.turn,
            wake: armedBy === undefined ? { keeperId: wake.keeperId, after: wake.after } : { keeperId: wake.keeperId, after: wake.after, armedBy },
          }
          /**
           * Takes the session for this wake. While another wake reads it, this one stays on disk and its background run names
           * that wake: the other may end before the line this one is for. A server that dies meanwhile loses neither, since
           * the next one drives the other wake on and follows this one again.
           */
          const takeSession = Effect.fnUntraced(
            function* (gone: boolean) {
              while (true) {
                // A live turn of the thread already reads this session: the wake folds into it instead of attaching over it.
                // One that ended is read by nobody else: its file is the wake's.
                if (!gone && ClaudeSessions.liveBusy(wake.keeperId, armedBy)) return 'folded' as const
                const reading = yield* claimWake(wake, wakeInput)
                if (Option.isNone(reading)) return 'taken' as const
                yield* report({ waitsFor: reading.value })
                yield* runEnded(reading.value)
              }
            },
            Effect.catchTag('OperationDenied', denied => Effect.as(leftPending(denied), 'denied' as const)),
            Effect.tapCause(() => settled),
          )
          const unstopped = new Set(wake.taskIds)
          /** Whether a person stopped every task of this wake. A watch that knows no task by its id waits for any late line. */
          const allStopped = () => !quiet && unstopped.size === 0
          /** Whether a line ends this watch for a wake. A stopped task is written on its call instead, unless a live turn does so. */
          const wakes = Effect.fnUntraced(function* (text: string) {
            const stop = stoppedTask(wake.taskIds)(text)
            if (Option.isNone(stop)) return wakesOn(wake.taskIds)(text)
            unstopped.delete(stop.value.taskId)
            if (!ClaudeSessions.liveBusy(wake.keeperId, armedBy)) yield* postStopped({ wake, ...stop.value }).pipe(Effect.provideService(Kernel, kernel))

            return false
          })
          /**
           * The session's keeper is gone: whether its file still holds something for a wake, a task's end or text no turn
           * stored. With neither the file is removed here, unless another turn still settles from it.
           */
          const leftBehind = Effect.gen(function* () {
            // The turn that armed this watch posts its own lines and stores its receipt first.
            if (armedBy !== undefined) yield* runEnded(armedBy)
            const spool = yield* KeeperClient.readSpool({ home: keeperHome, runId: wake.keeperId })
            if (Option.isNone(spool)) return false
            // Another helper of this session took the file's name meanwhile: what it holds is that one's.
            if (Option.exists(yield* KeeperClient.find({ home: keeperHome, runId: wake.keeperId }), next => EarlierHelper.isFor(wake, Option.some(next), [])))
              return false
            if (WarmSpool.recoveredOf(spool.value).length > 0) return true
            const ends = yield* Effect.forEach(quiet ? [] : spool.value.lines.filter(line => line.seq > wake.after), line => wakes(line.text))
            if (ends.includes(true)) return true
            yield* SessionSpool.release({ home: keeperHome, keeperId: wake.keeperId, runId: WarmSpool.wakeRunIdOf(wake), threadId: wake.turn.threadId, kind })

            return false
          })
          /**
           * Waits until the jobs of a helper that is gone have ended, as long as jobs may take. Jobs that had reported need
           * no word; of the others the agent is told once. False when it could not be told: the wake and its run stay as they
           * are for the next recovery pass, as they do for the next server when this one stops meanwhile.
           */
          const jobsLeft = Effect.gen(function* () {
            const look = Effect.gen(function* () {
              const left = working.get(file) ?? written
              const state = yield* EarlierHelper.jobsOf(left, yield* EarlierHelper.endsOf({ home: keeperHome, keeperId: wake.keeperId }))
              const run = yield* kernel.invoke(runsGet, { runId: BackgroundRuns.runIdOf(work) }).pipe(Effect.option)

              return { state, run: Option.map(run, each => each.state) }
            })
            const { state, run } = yield* look.pipe(
              Effect.repeat({
                schedule: Schedule.min([
                  Schedule.exponential('100 millis'),
                  Schedule.spaced(Duration.millis(definition.claudeWakeCheckMs ?? claudeWakeCheckDefaultMs)),
                ]),
                // Its run ends by itself once the wait is over, counted from its start, over restarts too.
                while: each => (each.state === 'running' || each.state === 'unknown') && Option.exists(each.run, now => !RunStates.isTerminal(now)),
              }),
            )
            // A person who cancelled the wait knows.
            if (Option.contains(run, 'cancelled')) return true
            yield* Effect.logInfo('the background jobs of a session helper that is gone are no longer waited for', {
              threadId: wake.turn.threadId,
              keeperId: wake.keeperId,
              cli: wake.cli,
              tasks: wake.taskIds.length,
              state,
            })
            if (state !== 'reported')
              yield* tellLost(wake, {
                cli: wake.cli,
                taskIds: wake.taskIds.filter(taskId => unstopped.has(taskId)),
                names: wake.names?.filter((_, index) => unstopped.has(wake.taskIds[index] ?? '')),
                outputs: wake.outputs,
                ended: state === 'gone',
              })

            return true
          }).pipe(Effect.catch(error => Effect.as(followFailed(Cause.fail(error)), false)))
          /** The present helper keeps its reader, also when the earlier one's wake is all the last server left. */
          const readPresent = Effect.gen(function* () {
            if (Option.isNone(present) || watches.has(wake.keeperId) || ClaudeSessions.liveBusy(wake.keeperId, armedBy)) return
            const cli = present.value.pid
            const names = yield* fileSystem.readDirectory(path.dirname(file))
            if (names.some(name => Option.exists(WarmSpool.wakePlaceOf(wake.keeperId, name), place => place.cli === cli))) return
            const spool = yield* KeeperClient.scanSpool({ home: keeperHome, runId: wake.keeperId }, () => undefined)
            if (Option.isSome(spool))
              yield* watchBackground({ turn: wake.turn, keeperId: wake.keeperId, cli, after: spool.value.acked, taskIds: [], names: [] })
          })
          yield* Effect.gen(function* () {
            if (earlier) {
              yield* readPresent
              if (!quiet) {
                if (!(yield* jobsLeft)) return
                yield* settled
              }
              return yield* dropWake(file)
            }
            const record = yield* KeeperClient.find({ home: keeperHome, runId: wake.keeperId })
            // Its keeper is gone: the CLI its record names runs on under a pending task with nobody left to stop it.
            if (Option.isNone(record))
              yield* Effect.forkIn(
                KeeperClient.stopOrphaned({
                  home: keeperHome,
                  runId: wake.keeperId,
                  ...(wake.cli === undefined ? {} : { keeperPid: wake.cli }),
                }),
                forkScope,
              )
            let answeredHere = false
            let heard = false
            let gone = Option.isNone(record)
            const attached = Option.isNone(record)
              ? Option.none()
              : yield* KeeperClient.attach({
                  record: record.value,
                  reader: WarmSpool.wakeRunIdOf(wake),
                  authorize: Effect.void,
                  launch: { input: null, end: false },
                  after: wake.after,
                  // A watcher only reads: it never takes stdin control from a live turn of the session.
                  control: false,
                  watch: quiet ? 'quiet' : 'working',
                  onAttached: () => Effect.void,
                  // The thread hears it from its next turn, which starts at the mark; whoever runs the server hears it now.
                  onLine: line => {
                    if (outputs !== undefined) Option.map(SessionLines.decode(line.text), said => outputs.read(wake.turn, said))

                    return Option.match(LogNotice.read(line.text), {
                      onNone: () => Effect.void,
                      onSome: text => (line.replay ? Effect.void : Effect.logWarning(text, { threadId: wake.turn.threadId, keeperId: wake.keeperId })),
                    })
                  },
                  // The answer to a message ends the watch only while its turn runs here: that turn arms a watch of its own
                  // for the work still running. Answered by another server's turn, or by one that was cut, it changes nothing.
                  until: text =>
                    Effect.gen(function* () {
                      answeredHere = answersMessage(text) && ClaudeSessions.liveBusy(wake.keeperId, armedBy)
                      if (answeredHere) return true
                      heard = yield* wakes(text)

                      return heard || allStopped()
                    }),
                }).pipe(
                  Effect.scoped,
                  Effect.tapError(() => Effect.sync(() => (gone = true))),
                  // The watch of a later turn reads on from there, and a session that only idles ends by itself.
                  attach =>
                    quiet
                      ? Effect.raceFirst(Effect.asSome(attach), Effect.as(Deferred.await(replaced), Option.none()))
                      : Effect.timeoutOption(attach, Duration.millis(definition.claudeBackgroundPinMs ?? claudeBackgroundPinDefaultMs)),
                  Effect.option,
                  Effect.map(Option.flatten),
                )
            // Its CLI ended: the file is read once the keeper has left, which removes it when a turn stored every line.
            if (Option.isSome(attached) && !heard && !answeredHere && !allStopped() && Option.isSome(record)) {
              yield* KeeperClient.waitLeft(record.value)
              gone = true
            }
            const reported = gone ? yield* leftBehind : heard
            if (gone && !reported && !quiet && !allStopped() && !(yield* jobsLeft)) return
            const taken = reported ? yield* takeSession(gone) : 'folded'
            unheard = !quiet && !gone && (Option.isNone(attached) || (allStopped() && !reported))
            // The wake turn starts before the background run ends, so the thread never looks idle between the two.
            const leftOnDisk = yield* Effect.gen(function* () {
              if (taken !== 'taken') return taken === 'denied'
              const woken = yield* kernel
                .invoke(runsStart, { kind, runId: WarmSpool.wakeRunIdOf(wake), input: wakeInput, threadId: wake.turn.threadId })
                .pipe(AskedAddress.partOf(runsStart.id, wake.turn.threadId), Effect.as(true), Effect.catchTag('OperationDenied', leftPending))

              return !woken
            }).pipe(Effect.ensuring(settled))
            if (!leftOnDisk) yield* dropWake(file)
          }).pipe(
            Effect.catchCause(followFailed),
            Effect.ensuring(release),
            // Its tasks said nothing for as long as they may take, or a person stopped them all: the session itself is still followed.
            Effect.andThen(Effect.suspend(() => (unheard ? watchBackground({ ...wake, taskIds: [], names: [] }, armedBy) : Effect.void))),
            Effect.forkIn(forkScope),
          )
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, fileSystem),
          Effect.provideService(Path.Path, path),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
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
        contribute(agentExternalCacheWarmClaim).impl({
          name: definition.id,
          run: cacheWarmClaim,
        }),
        contribute(agentExternalSessionsWake).impl({
          name: definition.id,
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const spool = (yield* sessionSpools(input))[0]
              const keeperId = spool?.keeperId ?? input.keeperId ?? ''
              const after = spool?.spool.acked ?? 0
              const keeper = input.spool === undefined && keeperHome !== null ? yield* KeeperClient.find({ home: keeperHome, runId: keeperId }) : Option.none()
              const place = { keeperId, after, ...(Option.isSome(keeper) ? { cli: keeper.value.pid } : {}) }
              const mode = spool !== undefined && spool.spool.exit === null && Option.isSome(keeper) ? ('wake' as const) : ('recover' as const)
              const runId = mode === 'wake' ? WarmSpool.wakeRunIdOf(place) : null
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
                const texts = WarmSpool.recoveredOf(spool.spool)
                // Only a turn of the thread knows its subagents' threads: their texts stay in the file, and that is said.
                const helpers = texts.filter(answer => answer.parent !== undefined).length
                const posted = yield* Effect.forEach(
                  texts.filter(answer => answer.parent === undefined),
                  answer =>
                    Effect.gen(function* () {
                      const { key, once } = WarmSpool.postedAs(keeperId, spool.spool, answer)
                      const before = yield* Clock.currentTimeMillis
                      const message = yield* postOnce({
                        threadId: input.threadId,
                        parts: [{ _tag: 'Text', text: answer.text }],
                        key,
                        once,
                        as: { ...as, correlationId: key },
                      })

                      return message.at >= before
                    }),
                )
                const reason =
                  helpers === 0
                    ? null
                    : `Texts of subagents left in the session's file: ${String(helpers)}. Write to the thread: its next turn stores them in the subagents' threads, if the file is still this server's.`

                return { mode, runId, after, unposted, started: false, recovered: posted.filter(Boolean).length, reason }
              }
              const woken = { ...turn, threadId: input.threadId, wake: { keeperId, after } }
              const reading = yield* claimWake(place, woken)
              if (Option.isSome(reading))
                return refused(
                  `Run ${reading.value} reads this session now and posts what it printed: when it has ended, ask again if an answer is still missing.`,
                )
              yield* kernel
                .invoke(runsStart, { kind, runId: WarmSpool.wakeRunIdOf(place), input: woken, threadId: input.threadId })
                .pipe(AskedAddress.partOf(runsStart.id, input.threadId))

              return { mode, runId, after, unposted, started: true, recovered: 0, reason: null }
            }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideService(Path.Path, path), Effect.orDie),
        }),
      ]
      /** Whether another process that still runs watches this wake: its live turns are the ones the wake must fold into. */
      const watchedElsewhere = (wake: PendingWake) =>
        wake.armedPid === undefined || wake.armedPid === host.pid ? Effect.succeed(false) : host.isAlive(wake.armedPid)
      /** The wakes on disk this process does not follow, in the session's order: the newest watch of one replaces those before it. */
      const unfollowedWakes = Effect.gen(function* () {
        if (keeperHome === null) return []
        const directory = path.dirname(KeeperClient.recordOf({ path, home: keeperHome, runId: 'any' }))
        const names = yield* fileSystem.readDirectory(directory).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))
        const pending = yield* Effect.forEach(
          names.filter(name => name.endsWith('.wake.json') && !watching.has(path.join(directory, name))),
          name =>
            fileSystem.readFileString(path.join(directory, name)).pipe(
              Effect.map(decodePendingWake),
              Effect.orElseSucceed(() => Option.none<PendingWake>()),
            ),
        )

        return pending.flatMap(each => (Option.isSome(each) ? [each.value] : [])).toSorted((a, b) => a.after - b.after)
      })
      /** Keeps the process groups of each followed wake's jobs up to date: a command gets its own a moment after its turn ended. */
      const noteGroups = Effect.gen(function* () {
        if (keeperHome === null) return
        for (const [file, wake] of working) {
          const record = yield* KeeperClient.find({ home: keeperHome, runId: wake.keeperId })
          if (Option.isNone(record) || record.value.pid !== wake.cli) continue
          const noted: PendingWake = { ...wake, groups: EarlierHelper.groupsOf(record.value) }
          if (noted.groups?.join() === wake.groups?.join()) continue
          yield* wakeFiles.withPermits(1)(
            Effect.suspend(() => {
              if (!working.has(file)) return Effect.void
              working.set(file, noted)

              return fileSystem.writeFileString(file, encodePendingWake(noted), { mode: 0o600 })
            }),
          )
        }
      }).pipe(
        Effect.catchCause(cause => Effect.logWarning('the processes of background jobs could not be noted', { cause })),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.provideService(Path.Path, path),
      )
      const notRearmed = (cause: Cause.Cause<unknown>) => Effect.logWarning('the pending wakes of warm Claude Code sessions were not re-armed', { cause })
      /**
       * A server that starts while an older one still finishes its turns leaves that one's wakes to it, those it arms later
       * too. Once the older one ended nobody follows them, so what they wait for stayed unposted until the next start (20
       * texts, 2026-12-25). A wake this process armed itself and was refused stays with the recovery passes, and a process
       * that recovers no runs (a command) follows none.
       */
      const followEnded = Effect.gen(function* () {
        if (keeperHome === null || !recoveringHomes.has(keeperHome)) return
        for (const wake of yield* unfollowedWakes)
          if (wake.armedPid !== undefined && wake.armedPid !== host.pid && !(yield* host.isAlive(wake.armedPid))) yield* watchBackground(wake)
      }).pipe(Effect.catchCause(notRearmed))
      /** At boot: every wake a previous server of this home was waiting on, and that no live process watches, is followed again. */
      const rearmWakes = Effect.gen(function* () {
        if (keeperHome === null || protocol.id !== claudeCodeProtocolId) return
        recoveringHomes.add(keeperHome)
        yield* Effect.forEach(
          yield* unfollowedWakes,
          wake => Effect.flatMap(watchedElsewhere(wake), elsewhere => (elsewhere ? Effect.void : watchBackground(wake))),
          { discard: true },
        )
      }).pipe(Effect.catchCause(notRearmed))
      /** How to stop each CLI this process started, by run. */
      const kills = new Map<string, Pick<StartedCli, 'kill' | 'interrupt' | 'background'>>()
      /** Runs cancelled before their CLI registered a way to stop it, and whether by force: stopped as soon as it registers. */
      const stopOnRegister = new Map<string, boolean>()
      const runStop = yield* FiberSet.makeRuntime()
      /** Each CLI this process runs on this machine, by run: `harness.processes` names its thread to the host dashboard. */
      const cliProcesses = new Map<string, (typeof harnessProcesses.output.Type)[number]>()
      /** Whether each turn this process drives can change files, once it is known: who can still write is read from it. */
      const drives = new Map<string, boolean>()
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
      /** Drops a thread's claim only when it is still that claim's run: the journal owns it once the row exists. */
      const releaseClaim = (threadId: string, runId: string) => {
        if (claims.get(threadId)?.runId === runId) claims.delete(threadId)
      }
      const giveBack = (held: HeldClaim) => {
        if (held.threadId !== undefined && held.runId !== undefined) {
          releaseClaim(held.threadId, held.runId)
          stopOnRegister.delete(held.runId)
        }
        held.threadId = undefined
        held.runId = undefined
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
      const wakesTurn = (message: Message) => UnreadMail.wakes(message, ExternalThreadHistory.participantIdOf(definition.id))
      const backgroundKind = `${kind}.background`
      /** Held by the one wake run that reads a warm session at a time, whichever server started it: two would post its lines twice. */
      const wakeKeyOf = (keeperId: string) => `${kind}.wake:${keeperId}`
      /**
       * Writes a wake's run down under its session's key, driven by nobody yet, or answers the wake run that is in its way. One
       * that waits for a person or a quota gave the key up and still needs it to go on, so an open one is looked for first.
       */
      const claimWake = Effect.fnUntraced(function* (wake: Pick<PendingWake, 'keeperId' | 'cli' | 'after'>, turn: typeof ExternalTurnInput.Type) {
        const kernel = yield* Kernel
        const runId = WarmSpool.wakeRunIdOf(wake)
        const open = yield* kernel.invoke(runsList, { kind, threadId: turn.threadId, states: [...activeStates], limit: 1000 })
        const reading = open.find(run => run.runId !== runId && WarmSpool.isWakeOf(wake.keeperId, run.runId))
        if (reading !== undefined) return Option.some(reading.runId)
        // Noted before the run exists, so before anything can be steered into it. A wake already written down keeps its own.
        const newest = yield* kernel.invoke(messagesList, { thread: turn.threadId, order: 'desc', limit: 1 })
        const from = newest.messages[0]?.seq
        // The turn that armed the wake spent some itself since the total it started from: the wake counts from where that one ended.
        const marked = { threadId: turn.threadId, read: [], agent: turn.agent }
        const sessionId = turn.sessionId ?? (yield* ExternalThreadHistory.latestSession(marked))?.sessionId
        const spent = sessionId === undefined ? null : yield* ExternalThreadHistory.latestSpent({ ...marked, sessionId })
        const counting = spent === null ? turn : { ...turn, sessionSpent: spent }
        const written = yield* kernel
          .invoke(runsStart, {
            kind,
            runId,
            input: from === undefined ? counting : { ...counting, wake: { ...wake, ...turn.wake, from } },
            threadId: turn.threadId,
            exclusiveKey: wakeKeyOf(wake.keeperId),
            deferDrive: true,
          })
          .pipe(AskedAddress.partOf(runsStart.id, turn.threadId))

        return written.runId === runId ? Option.none<string>() : Option.some(written.runId)
      })
      const keeperHome = (yield* CliLedger).home
      /** The output files of this runtime's background commands; none is followed with the notice off. */
      const outputs =
        keeperHome === null || protocol.id !== claudeCodeProtocolId || definition.backgroundOutputNotice === false ? undefined : OutputGuard.of(keeperHome)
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
        if (protocol.id === claudeCodeProtocolId && host.isGone !== undefined) yield* Effect.forkIn(sweepEnded(directory, names, kind, host.isGone), forkScope)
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
       * A turn its account ended (a spent plan, a sign-in that ended) fails; with `quotaResume` on for its thread, one
       * follow-up reads the same input in strict quota mode and the same session, so it goes on now on an account that proves
       * headroom, or parks on the earliest reset the account plugin names, or until an account is signed in. It waits for the failed run to settle first, whichever drive settles it, and its run
       * id derives from that run, so one failure starts at most one follow-up.
       */
      const resumeAfterQuota = (spent: { readonly runId: string; readonly threadId: string }, runId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          yield* kernel.stream(runsWatch, { runId: spent.runId }).pipe(
            Stream.filter(event => event.event._tag === 'Lifecycle' && RunStates.isTerminal(event.event.state)),
            Stream.runHead,
          )
          const failed = yield* kernel.invoke(runsGet, { runId: spent.runId })
          if (failed.state !== 'failed') return
          const turn = decodeTurnInput(failed.input)
          const { model, callerReasoningEffort } = Option.getOrElse(turn, (): Partial<typeof ExternalTurnInput.Type> => ({}))
          const goesOn = (asks: Pick<typeof agentRun.input.Type, 'message' | 'retry'>) =>
            kernel
              .invoke(agentRun, {
                threadId: spent.threadId,
                agent: definition.id,
                runId,
                ...asks,
                ...profileOf(turn),
                ...(model === undefined ? {} : { model }),
                ...(callerReasoningEffort === undefined ? {} : { reasoningEffort: callerReasoningEffort }),
              })
              .pipe(AskedAddress.partOf(agentRun.id, spent.threadId))
          // `retry`: a turn stopped after it answered has read its message, so nothing is pending and its input goes again.
          if (Option.isNone(turn) || turn.value.wake === undefined) return yield* goesOn({ retry: true })
          // A wake read no message of its own: the thread's latest input was answered before it, and would be done twice.
          yield* goesOn({ message: { parts: [{ _tag: 'Text', text: wakeGoesOnText }], postWhenJoined: false } }).pipe(
            withInvocation({
              participant: { id: `limit:${definition.id}`, kind: 'automation', onBehalfOf: turn.value.user },
              scope: { thread: spent.threadId },
              correlationId: runId,
            }),
          )
        }).pipe(Effect.catchCause(cause => Effect.logWarning('the follow-up of a turn its account ended did not start', { cause })))
      /** Starts that follow-up beside the failing turn, and answers whether one starts. */
      const followQuota = (spent: { readonly runId: string; readonly threadId: string; readonly worked: boolean }) =>
        Effect.gen(function* () {
          if (!(yield* resumeQuotaIn(spent.threadId))) return false
          const runId = quotaResumeOf(spent.runId, spent.worked)
          if (runId === null) {
            yield* Effect.logWarning('a turn was refused by its account again after its follow-ups; no further follow-up starts', {
              runId: spent.runId,
              follow: maxQuotaResumes,
            })
            return false
          }
          yield* Effect.forkIn(resumeAfterQuota(spent, runId), forkScope)

          return true
        })
      // Before any turn of this boot: groups a killed server left running are stopped, and every new one is written down.
      const ledger = yield* makeCliLedger({ fs: fileSystem, path, runtime: definition.id, scope: forkScope })
      const piLimitMs = definition.piCommandLimitMs ?? piDefaultCommandLimitMs
      const launchIn = (home: string): Effect.Effect<LocalLaunch> => {
        if (protocol.id === claudeCodeProtocolId && definition.claudePassUnmatchedGlobs !== false)
          return ClaudeShellEnvironment.prepare({ fs: fileSystem, path, home })
        if (protocol.id === piProtocolId && piLimitMs > 0) return PiCommandLimit.prepare({ fs: fileSystem, path, home, limitMs: piLimitMs })

        return Effect.succeed(plainLaunch)
      }
      const localLaunch = keeperHome === null ? Effect.succeed(plainLaunch) : launchIn(keeperHome)
      // The keep-warm call a restored wait and a wake turn both make (cache-warm-restored.ts): one builder, wired into the turn's deps.
      const launchPriority = LaunchPriority.chosen(definition.launchPriority)
      const mcpGateway = yield* McpGateway
      const restoredCall = restoredCacheWarmCall({
        agent: definition.id,
        spawner,
        path,
        deps: Effect.map(currentCli, cli => ({
          binary: cli.binary,
          args: cli.args,
          protocol,
          localLaunch,
          launchPriority,
          keeperHome,
          mcpGateway,
          fileSystem,
        })),
      })
      const turnDeps: Omit<TurnDeps, 'binary' | 'args'> = {
        protocol,
        localLaunch,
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
        leftoverWaitMs: definition.antigravityWaitMs ?? leftoverDefaultWaitMs,
        keeperProgram: definition.keeperProgram,
        /** Ten by default on macOS and Linux (`agent-runtimes.processPriority`): the CLI and every command it starts. */
        launchPriority,
        queueAdd: agentQueueAdd,
        onTaskLine: (turn, line) => outputs?.read(turn, line),
        onBackground: wake =>
          watchBackground(
            {
              turn: wake.turn,
              keeperId: wake.keeperId,
              cli: wake.cli,
              runCli: wake.cli,
              after: wake.after,
              taskIds: [...wake.taskIds],
              names: [...wake.names],
              outputs: wake.outputs,
            },
            wake.runId,
          ),
        warmSessions:
          definition.claudeSessions === true && protocol.id === claudeCodeProtocolId
            ? {
                /** Ten minutes: dshfiles keeps 30, t3code 2, opencode 5 (plans/work/claude-runtime.md D1). */
                idleMs: definition.claudeIdleMs ?? 600_000,
                /** Four hours, as t3code pins a session that still runs background work. */
                backgroundPinMs: definition.claudeBackgroundPinMs ?? claudeBackgroundPinDefaultMs,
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
                call: restoredCall,
              }
            : null,
        globalInstructions: definition.globalInstructions ?? true,
        waitForSignIn: definition.waitForSignIn === true,
        goOn: followQuota,
        followsLimits: resumeQuotaIn,
        mcpGateway,
        plainChatRoot: yield* PlainChatRoot,
        projectDocBytes: definition.codexProjectDocBytes,
        publish: event => publishAgentEvent(bus, event),
        spawner,
        fileSystem,
        path,
        register: run => {
          const { kill, interrupt } = run.started
          kills.set(run.runId, run.started)
          const forced = stopOnRegister.get(run.runId)
          stopOnRegister.delete(run.runId)
          if (forced !== undefined) runStop(forced ? kill : (interrupt ?? kill))
          if (run.started.pid === null) return
          cliProcesses.set(run.runId, { pid: run.started.pid, agent: definition.id, thread: run.thread, runId: run.runId })
          // A keeper's CLI outlives this server on purpose: the next boot re-attaches to it, never stops it.
          if (run.started.kept !== true) ledger.record(run.started.pid, run.runId)
        },
        driving: drive => {
          drives.set(drive.runId, drive.writes)
        },
        keeperHome,
        remembered: yield* makeApprovalGrants,
        approvals: Option.getOrUndefined(approvals),
        unregister: runId => {
          const pid = cliProcesses.get(runId)?.pid
          if (pid !== undefined) ledger.forget(pid)
          kills.delete(runId)
          cliProcesses.delete(runId)
        },
      }
      /** Turns whose body ended in this process, whoever started them: `followSettled` reads what each left unread. */
      const turnsEnding = yield* Queue.unbounded<{ readonly runId: string; readonly turn: ExternalTurnInput }>()
      const resuming = new Set<string>()
      // With `handoverRetry: "auto"`, a failed turn is offered to the lost-turn resume, which reads the reason it settles with.
      const body = (input: ExternalTurnInput) =>
        Effect.flatMap(currentCli, cli => externalTurnBody({ ...turnDeps, ...cli })(input)).pipe(
          Effect.tapError(() =>
            definition.handoverRetry === 'auto' && input.isolation === undefined
              ? Effect.flatMap(RunScope, scope => {
                  // Noted before the run settles, so the thread's queue never sends ahead of the resume.
                  resuming.add(scope.runId)

                  return Effect.asVoid(Effect.forkIn(resumeAfterLoss(sources, { runId: scope.runId }), forkScope))
                })
              : Effect.void,
          ),
          Effect.ensuring(
            Effect.flatMap(RunScope, scope => {
              drives.delete(scope.runId)

              return scope.mode === 'forward' ? Queue.offer(turnsEnding, { runId: scope.runId, turn: input }) : Effect.void
            }),
          ),
        )

      /**
       * Starts the turn that reads `unread`: for whoever asks when every writer may join their turn, else for the writer who
       * may do least. When nobody's rights hold them all, the messages stay on the thread for the next turn a person starts.
       */
      const startReading = Effect.fn('runtime start turn for unread')(function* (
        unread: ReadonlyArray<Message>,
        input: typeof agentRun.input.Type,
        options?: { readonly asWriter?: boolean },
      ) {
        const kernel = yield* Kernel
        const current = yield* CurrentInvocation
        // A recovery pass acts for nobody: when the person did not write the unread input, the turn may not carry their name,
        // so it has no caller and runs for whom its writers' own rights answer (`TurnMessages.starterOf`, `answersAs`).
        const caller = options?.asWriter === true && !TurnMessages.wrote(unread, current.participant) ? undefined : current.participant
        const starter = yield* TurnMessages.starterOf(unread, {
          threadId: input.threadId,
          caller,
          selfId: ExternalThreadHistory.participantIdOf(definition.id),
        })
        if (Option.isSome(starter)) {
          const { value: participant } = starter
          // Someone who speaks for the writers picks what their turn runs on; the settled turn's agent was another's choice.
          const turn = participant === current.participant || TurnMessages.wrote(unread, participant) ? input : { threadId: input.threadId }

          return yield* kernel.invoke(agentRun, turn).pipe(AskedAddress.partOf(agentRun.id, input.threadId), withInvocation({ ...current, participant }))
        }
        yield* Effect.logInfo('no one writer may start a turn for all the unread messages, so none was started', { threadId: input.threadId })

        return { started: false }
      })
      /**
       * Once a turn of `threadId` settled, a person's message it never read starts the next one: a message that arrived
       * while that turn was finishing joined it after its prompt was read, and a wake run reads no new input (owner
       * 2026-12-11: such a message waited, unanswered, until the next message). Only input past the settled turn's prompt
       * (`through`) counts, so a turn that failed on its own prompt is not started again. A refused start goes on to
       * `resumeLatest`, which tells the thread why and keeps the input for the next try. An isolated turn is one turn:
       * nothing follows it, since what followed would run with the profile and the tools it was kept from.
       */
      const followUp = (settled: { readonly turn: ExternalTurnInput; readonly state: string; readonly at: number; readonly stopped: boolean }) =>
        Effect.gen(function* () {
          if (settled.turn.isolation !== undefined) return
          const { turn } = settled
          const messages = yield* liveGoalRounds(
            yield* ExternalThreadHistory.toFrontier({ threadId: turn.threadId, agent: definition.id, below: turn.through }),
          )
          const frontier = ExternalThreadHistory.lastOwnSeq(messages, definition.id)
          const pending = ExternalThreadHistory.pendingThrough(messages, { after: frontier, agent: definition.id })
          // Whoever sends while the run is open joins it, up to the moment it settles, also after its last answer; a message
          // posted later belongs to its sender, who starts the next turn. One somebody stopped is followed on what arrived
          // before the stop: the note about it lands on the thread at any time after, so it cannot mark that moment. A turn
          // that failed is followed only on what arrived before its last answer.
          const last =
            settled.state === 'completed' || settled.stopped
              ? messages.findLast(message => message.at <= settled.at)
              : messages.findLast(message => message.author.id === `agent:${definition.id}`)
          const unread = ExternalThreadHistory.pending(messages, { after: turn.through, through: last?.seq ?? 0, agent: definition.id })
          const waking = unread.filter(wakesTurn)
          if (pending === null || waking.length === 0) return
          if (yield* UnreadNotice.readElsewhere({ threadId: turn.threadId, kind, unread: waking })) return
          if (settled.state === 'cancelled' && (yield* waitsForRoom(turn.threadId))) return
          yield* startReading(unread, {
            threadId: turn.threadId,
            agent: definition.id,
            ...profileOf(Option.some(turn)),
            ...(unread.every(UnreadMail.isMail) ? UnreadMail.continuation(turn) : {}),
          })
        }).pipe(Effect.catchCause(() => resumeLatest(settled.turn.threadId)))
      const threadModel = (threadId: string) =>
        Effect.map(
          resolveSetting({ key: 'agent-loop.modelRoute', threadId, schema: ThreadModelRoute, threadOnly: true }),
          route => Option.getOrUndefined(route)?.model,
        )
      const forgetUnread = (threadId: string) => UnreadRetry.forget({ agent: definition.id, threadId })
      const unreadRefused = (threadId: string, cause: Cause.Cause<unknown>) =>
        Effect.gen(function* () {
          const reason = unreadRefusal(cause)
          if (reason === null) yield* forgetUnread(threadId)
          else if (yield* UnreadRetry.keep({ agent: definition.id, threadId, reason, model: null })) yield* unreadNotResumed({ threadId, cause })

          return false
        })
      /**
       * Whether unread input behind a stopped turn waits because every account the thread may use is spent: a turn started
       * now would fail at once and park a new resume in place of the one a person just stopped (2026-12-25: three times on
       * one thread). It stays unread, and the retry rounds start its turn once there is room.
       */
      const waitsForRoom = (threadId: string) =>
        Effect.gen(function* () {
          const { waitsUntil } = yield* roomFor(definition, threadId)
          if (waitsUntil === null || waitsUntil <= (yield* Clock.currentTimeMillis)) return false
          yield* UnreadRetry.keep({ agent: definition.id, threadId, reason: 'every account of the thread is spent', model: null })

          return true
        }).pipe(
          // Nobody can say: the turn starts as it always did, and its own limit answers.
          Effect.catchCause(cause => Effect.as(Effect.logDebug('the room for unread input could not be read', { threadId }, cause), false)),
        )
      /** Whether the native turn that ran a thread last waits for room, as the message queue answers for it (`agent.turn.room`). */
      const nativeWaits = (runId: string, threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const { waitsUntil } = yield* kernel.invoke(agentTurnRoom, { runId })
          if (waitsUntil === null || waitsUntil <= (yield* Clock.currentTimeMillis)) return false
          yield* UnreadRetry.keep({ agent: definition.id, threadId, reason: 'the agent of the last turn has no room', model: null })

          return true
        }).pipe(
          // Nobody can say: the turn starts as it always did.
          Effect.catchCause(cause => Effect.as(Effect.logDebug('the room of the native turn could not be read', { threadId, runId }, cause), false)),
        )
      /**
       * What the native turn that ran a thread last starts with. A thread with a saved model starts on it (`{ threadId }`),
       * as the composer chose. Without one, the agent, model, profile and route that turn ran on come from its stored input,
       * so the room asked for that turn and the start speak of the same agent. An unreadable input starts `{ threadId }`.
       */
      const nativeStartOf = (runId: string, threadId: string) =>
        Effect.gen(function* () {
          if ((yield* threadModel(threadId)) !== undefined) return { threadId }
          const kernel = yield* Kernel
          const detail = yield* kernel.invoke(runsGet, { runId })
          const read = Schema.decodeUnknownOption(agentRun.input)(detail.input)
          if (Option.isNone(read)) return { threadId }
          const { agent, model, profile, route } = read.value

          return {
            threadId,
            ...(agent === undefined ? {} : { agent }),
            ...(model === undefined ? {} : { model }),
            ...(profile === undefined ? {} : { profile }),
            ...(route === undefined ? {} : { route }),
          }
        }).pipe(Effect.catchCause(() => Effect.succeed({ threadId })))
      const mailSkips = definition.unreadMailSkips ?? unreadMailSkipsDefault
      /**
       * Whether the thread holds input its latest turn of this kind never read; if so, starts the turn that reads it.
       * `endedAt` is set by the pass at a server start alone, which leaves old mail where it is (`UnreadMail.isOld`).
       */
      const resumeThread = (latest: {
        readonly runId: string
        readonly threadId: string
        readonly state: string
        readonly endedAt?: number
        readonly thread?: Thread | undefined
      }) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const settled = Effect.as(forgetUnread(latest.threadId), false)
          const thread = latest.thread ?? (yield* kernel.invoke(threadsGet, { thread: latest.threadId }))
          // An archived thread refuses every turn, so reading it only failed again at each pass (2026-12-20).
          if (thread.archivedAt !== null) return yield* settled
          const nothingUnread = Effect.andThen(NothingUnread.keep({ agent: definition.id, runId: latest.runId, thread }), settled)
          const turn = decodeTurnInput((yield* kernel.invoke(runsGet, { runId: latest.runId })).input)
          if (Option.isNone(turn) || turn.value.isolation !== undefined) return yield* settled
          if (!(yield* ExternalThreadHistory.mayHaveInputPast({ threadId: latest.threadId, through: turn.value.through, agent: definition.id })))
            return yield* nothingUnread
          const read = yield* ExternalThreadHistory.toFrontier({ threadId: latest.threadId, agent: definition.id })
          const messages = yield* liveGoalRounds(read)
          // Input another agent answered since was read there: restarting this one on it replayed a thread that moved on (2026-12-20).
          const after = Math.max(
            ExternalThreadHistory.lastOwnSeq(messages, definition.id),
            ExternalThreadHistory.lastOtherAnswerSeq(messages, definition.id),
            turn.value.through,
          )
          const through = ExternalThreadHistory.pendingThrough(messages, { after, agent: definition.id })
          // A goal round left out counts again once its goal is live, which moves nothing on the thread: such a thread is read each time.
          if (through === null) return yield* messages.length === read.length ? nothingUnread : settled
          const unread = ExternalThreadHistory.pending(messages, { after, through, agent: definition.id })
          const waking = unread.filter(wakesTurn)
          if (waking.length === 0) return yield* settled
          const mailOnly = unread.every(UnreadMail.isMail)
          const old =
            latest.endedAt !== undefined &&
            UnreadMail.isOld(unread, {
              turnEndedAt: latest.endedAt,
              now: yield* Clock.currentTimeMillis,
              maxAgeMs: definition.unreadMailMaxAgeMs ?? unreadMailMaxAgeDefaultMs,
            })
          if (mailOnly && old) return yield* settled
          // Recovery visits the last turn of each runtime. Only the one still serving this thread may wake it.
          if (yield* UnreadNotice.readElsewhere({ threadId: latest.threadId, kind, unread: waking })) return yield* settled
          // The thread's last turn is a native one that finished before this input arrived (`readElsewhere` kept every CLI's turn
          // out): the native agent reads it, on the thread's own model, not this CLI's old route (2026-12-28: a CLI that ran there
          // earlier took the thread). It waits while the native agent has no room.
          const present = yield* UnreadNotice.latestTurn(latest.threadId)
          if (present !== undefined && present.kind === turnRunKind) {
            if (mailOnly && UnreadMail.startsByName(definition.id, mailSkips)) return yield* settled
            if (yield* nativeWaits(present.runId, latest.threadId)) return false
            const run = yield* startReading(unread, yield* nativeStartOf(present.runId, latest.threadId), { asWriter: true })
            yield* settled

            return run.started
          }
          const continuation: Pick<typeof agentRun.input.Type, 'route'> = mailOnly ? UnreadMail.continuation(turn.value) : {}
          const model = continuation.route?.model ?? (yield* threadModel(latest.threadId))
          if (model !== undefined && (yield* modelVerdict({ threadId: latest.threadId, model }))._tag === 'Deny') {
            // An agent's mail does not wait for a person: the turn that reads it runs on the thread's own model, as for a
            // mail that meets an idle thread (2026-12-25: a moved thread left four mails unread).
            if (unread.some(UnreadMail.isMail) && !old && !UnreadMail.startsByName(model, mailSkips)) {
              const moved = yield* Effect.exit(startReading(unread, { threadId: latest.threadId }, { asWriter: true }))
              if (Exit.isSuccess(moved)) {
                yield* settled
                return moved.value.started
              }
              yield* Effect.logWarning(
                'a mail a turn never read could not start one on the model of its thread',
                { threadId: latest.threadId, model },
                moved.cause,
              )
            }
            yield* lockFor(latest.threadId).withPermit(UnreadNotice.post({ turn: turn.value, agent: definition.id, model, unread }))
            yield* UnreadRetry.keep({ agent: definition.id, threadId: latest.threadId, reason: `the thread is set to ${model}`, model })
            return false
          }
          if (mailOnly && UnreadMail.startsByName(definition.id, mailSkips)) return yield* settled
          if (yield* waitsForRoom(latest.threadId)) return false
          const run = yield* startReading(unread, { threadId: latest.threadId, agent: definition.id, ...profileOf(turn), ...continuation }, { asWriter: true })
          yield* settled

          return run.started
        }).pipe(Effect.catchCause(cause => unreadRefused(latest.threadId, cause)))
      /** `resumeThread` for the thread's latest turn of this kind; one that still runs reads the input when it settles. */
      const resumeLatest = (threadId: string) =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const [latest] = yield* kernel.invoke(runsList, { threadId, kind, limit: 1 })
          if (latest !== undefined && RunStates.isTerminal(latest.state)) return yield* resumeThread({ runId: latest.runId, threadId, state: latest.state })
          yield* forgetUnread(threadId)

          return false
        }).pipe(Effect.catchCause(cause => unreadRefused(threadId, cause)))
      /**
       * Starts the turn that reads a message the runtime itself posted: this runtime's when it ran the thread's latest turn,
       * else the one the thread is set to now. An active turn reads the message itself. The message stays when none starts.
       */
      const wakeThread = (threadId: string) =>
        Effect.gen(function* () {
          const latest = yield* UnreadNotice.latestTurn(threadId)
          if (latest === undefined) return
          if (latest.kind === kind && RunStates.isTerminal(latest.state)) return yield* Effect.asVoid(resumeLatest(threadId))
          const kernel = yield* Kernel
          yield* kernel
            .invoke(agentRun, { threadId, ...(latest.kind === kind ? { agent: definition.id } : {}) })
            .pipe(AskedAddress.partOf(agentRun.id, threadId))
        }).pipe(
          Effect.catchCause(cause => Effect.logWarning('no turn started to read about lost background jobs; send the thread a message', { threadId, cause })),
        )
      const kernelHandle = yield* KernelHandle
      /**
       * The process that ran a turn follows it up, not the one that started it: a server also runs turns a command left to it
       * or that a restart recovered, and their starter is gone when they settle. On a fiber of its own, so the next turn
       * does not start on the settled run's pinned plugins.
       */
      const followSettled = ({ runId, turn }: { readonly runId: string; readonly turn: ExternalTurnInput }) =>
        Effect.gen(function* () {
          const kernel = yield* kernelHandle.ready
          const settled = yield* kernel.stream(runsWatch, { runId }).pipe(
            Stream.filterMap(entry =>
              entry.event._tag === 'Lifecycle' && RunStates.isTerminal(entry.event.state)
                ? Result.succeed({
                    turn,
                    state: entry.event.state,
                    at: entry.at,
                    stopped: entry.event.state === 'cancelled' && entry.event.stoppedBy !== undefined,
                  })
                : Result.failVoid,
            ),
            Stream.runHead,
          )
          if (Option.isSome(settled)) yield* followUp(settled.value).pipe(Effect.provideService(Kernel, kernel))
        }).pipe(
          withInvocation({ participant: turn.user, scope: { thread: turn.threadId }, correlationId: runId }),
          Effect.catchCause(cause => Effect.logWarning('a settled turn was not checked for unread messages; send the message again', { runId, cause })),
        )
      // A turn that parked or was retried ends its body more than once; one follower waits for its run to settle.
      const followed = new Set<string>()
      yield* Queue.take(turnsEnding).pipe(
        Effect.flatMap(ended => {
          if (followed.has(ended.runId)) return Effect.void
          followed.add(ended.runId)
          return followSettled(ended).pipe(Effect.ensuring(Effect.sync(() => followed.delete(ended.runId))), Effect.forkIn(forkScope))
        }),
        Effect.forever,
        Effect.forkIn(forkScope),
      )
      // The keep-warm waits a restart lost, re-armed from the facts each turn journaled (cache-warm-restore.ts): on the same
      // warmer as the live waits, forked into the plugin's scope so the start does not wait for it. A failure is one log line.
      if (turnDeps.cacheWarm !== null) {
        const warm = turnDeps.cacheWarm
        yield* Effect.forkIn(
          Effect.flatMap(kernelHandle.ready, kernel => {
            // The restored call reads the kernel; the warmer's call takes no requirement, so the kernel is provided here.
            const withKernel = <A, E>(effect: Effect.Effect<A, E, Kernel>) => effect.pipe(Effect.provideService(Kernel, kernel))
            return withKernel(
              restoreCacheWarm({
                agent: definition.id,
                warmer: warm.warmer,
                lifetimeMs: warm.lifetimeMs,
                durationMs: warm.durationMs,
                call: turn => withKernel(warm.call(turn)),
              }),
            )
          }).pipe(
            Effect.catchCause(cause =>
              Effect.logWarning('the keep-warm waits could not be restored after a start', { agent: definition.id, cause: Cause.pretty(cause) }),
            ),
          ),
          forkScope,
        )
      }
      const retryUnread = Effect.flatMap(kernelHandle.ready, kernel =>
        UnreadRetry.retryAll({ agent: definition.id, modelOf: threadModel, resume: resumeLatest }).pipe(Effect.provideService(Kernel, kernel)),
      )
      yield* Effect.forkIn(retryUnread.pipe(repeatWhileCurrent(kernelHandle, definition.unreadRetryMs ?? unreadRetryDefaultMs, { waitFirst: true })), forkScope)
      if (keeperHome !== null && protocol.id === claudeCodeProtocolId)
        yield* Effect.flatMap(kernelHandle.ready, kernel => Effect.andThen(noteGroups, Effect.provideService(followEnded, Kernel, kernel))).pipe(
          repeatWhileCurrent(kernelHandle, definition.claudeWakeCheckMs ?? claudeWakeCheckDefaultMs, { waitFirst: true }),
          Effect.forkIn(forkScope),
        )
      if (outputs !== undefined)
        yield* Effect.flatMap(kernelHandle.ready, kernel =>
          outputs
            .check({
              limits: OutputNotice.limitsOf(definition),
              quietMs: definition.claudeBackgroundPinMs ?? claudeBackgroundPinDefaultMs,
              freeBytes: freeDiskBytes,
              tell: OutputGuard.tell,
            })
            .pipe(Effect.provideService(Kernel, kernel), Effect.provideService(FileSystem.FileSystem, fileSystem), Effect.provideService(Path.Path, path)),
        ).pipe(
          repeatWhileCurrent(kernelHandle, definition.backgroundOutputCheckMs ?? OutputNotice.checkDefaultMs, { waitFirst: true }),
          Effect.forkIn(forkScope),
        )
      /**
       * A handed-off server refuses every `runs.start` while its own turns still settle (serve-handoff's drain gate), so the
       * follow-up of a turn that settled there, or a message sent to it then, was refused and nothing started it again: the
       * input waited until someone posted the next message. A thread idle since before the restart lost a message sent
       * during it the same way. Each recovery pass reads the threads whose latest turn of this kind settled, whenever it
       * settled, and starts a turn where input is left that turn never read (other agents' mail only while it is fresh); a turn still waiting on its owner is not
       * settled and is left alone. `agent.run` claims per thread, so a racing message or a second pass joins that turn or
       * finds nothing left to run. A start makes several passes (its own, one once the replaced server left, one per lease
       * that ran out): a thread an earlier one found nothing in is skipped until something is posted there (`NothingUnread`).
       */
      const resumeUnread = Effect.gen(function* () {
        const kernel = yield* Kernel
        const latest = yield* kernel.invoke(runsList, { kind, perThread: 1, limit: 200 })
        const settled = latest.flatMap(run =>
          run.threadId !== null && RunStates.isTerminal(run.state)
            ? [{ runId: run.runId, threadId: run.threadId, state: run.state, endedAt: run.updatedAt }]
            : [],
        )
        if (settled.length === 0) return
        // One list in place of one read per thread, taken before any thread is looked at: what is posted meanwhile moves its thread.
        const { threads } = yield* kernel.invoke(threadsList, { includeArchived: true, localOnly: true, limit: 200 })
        const byId = new Map(threads.map(thread => [thread.id, thread]))
        const rows = settled.map(run => ({ ...run, thread: byId.get(run.threadId) }))
        const toRead = yield* NothingUnread.without({ agent: definition.id, rows })
        const started = yield* Effect.forEach(toRead, resumeThread, { concurrency: 4 })
        yield* Effect.logInfo('resumed the input turns left unread across a handover', {
          kind,
          settled: settled.length,
          read: toRead.length,
          started: started.filter(Boolean).length,
        })
      }).pipe(Effect.catchCause(cause => Effect.logWarning('the input turns left unread across a handover were not resumed', { cause })))
      const start = (input: typeof agentRun.input.Type) =>
        Effect.suspend(() => {
          const heldClaim: HeldClaim = { threadId: undefined, runId: undefined }
          return startHolding(input, heldClaim).pipe(Effect.onExit(() => Effect.sync(() => giveBack(heldClaim))))
        })

      const startHolding = (input: typeof agentRun.input.Type, heldClaim: HeldClaim) =>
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
          // the mode the turn was claimed in, whatever the environment says by then. A turn that waits for a refill, or
          // replaces one that did, is always strict.
          const installationStrict = yield* Config.Boolean(externalQuotaHolds).pipe(
            Config.withDefault(false),
            Effect.orElseSucceed(() => false),
          )
          const followsUp = QuotaWait.followsUp(input.runId)
          const strictQuota = installationStrict || followsUp
          // The role this turn carries (`profile`, the composer's agent select), or the thread's saved agent when the
          // caller names none (a wake, mail, follow-up): its brief, accounts and preset ride on every turn of the thread.
          // A saved agent that was deleted, or runs on another CLI with a preset that names a tool list, refuses here,
          // before anything is posted, recorded or started.
          if (input.profile === undefined) {
            const refused = yield* savedAgentRefusal(thread.id, { id: definition.id, protocol })
            if (refused !== undefined) return yield* refused
          }
          const savedProfile =
            input.profile !== undefined
              ? Option.none<string>()
              : Option.map(yield* ThreadSettings.savedAgentFor(thread.id, definition.id), saved => saved.profile)
          const profileId = input.profile ?? Option.getOrUndefined(savedProfile)
          const profile =
            profileId === undefined
              ? undefined
              : yield* kernel.invoke(agentsGet, { id: profileId }).pipe(
                  Effect.catch(() =>
                    Effect.fail(
                      new AgentLoopFailure({
                        message: `the agent profile ${profileId} could not be read, so its brief and its account cannot ride on this turn`,
                        hint: "Pick the agent again in the composer's agent select (`notre agents list` names them), then send again.",
                      }),
                    ),
                  ),
                )
          // The caller's message is posted under the claim, once nothing refuses the turn: a refused run leaves no message.
          const post = (message: NonNullable<typeof input.message>) =>
            kernel.invoke(messagesSend, { thread: thread.id, parts: message.parts }).pipe(
              AskedAddress.partOf(messagesSend.id, thread.id),
              Effect.map(posted => ({ messageId: posted.id })),
            )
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
              // provider sends) replaces every turn still waiting for a plan's reset on the thread, this agent's or another
              // provider's: the turn it starts reads the same messages, and a refusal of it starts a chain of its own.
              // Joining the parked one would leave the switch waiting for a reset it no longer needs.
              const asksNow = !followsUp && (input.message !== undefined || input.retry === true || input.freshSession === true)
              // Send now on such a wait starts a follow-up of its own (`QuotaWait.resumePrefix`), which replaces the one still waiting:
              // under this lock, so what follows the ended turn joins this one instead of starting an ordinary turn first.
              const parked = asksNow || followsUp ? (yield* parkedOnQuota(thread.id)).filter(runId => runId !== input.runId) : []
              yield* Effect.forEach(
                parked,
                runId =>
                  kernel
                    .invoke(runsCancel, { runId, reason: 'a turn asked for since replaced this one, which waited for a spent plan' })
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
              // A fresh session or a retry with nothing pending resends the latest input, so it reads back to where that one
              // begins. Otherwise the newest messages settle the frontier; the session and its spend are found by their
              // markers, which on a long thread can sit thousands of messages back or not at all.
              const messages =
                input.freshSession === true || input.retry === true
                  ? yield* ExternalThreadHistory.toLastInput({ threadId: thread.id, agent: definition.id, live: liveGoalRounds })
                  : yield* liveGoalRounds(yield* ExternalThreadHistory.toFrontier({ threadId: thread.id, agent: definition.id }))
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
              const { ambientModel, storedRoute, kept } = yield* threadRoute({ threadId: thread.id, agent: definition.id })
              // A route this call names is exact.
              const stated = input.route === undefined ? undefined : RoutePick.stated({ route: input.route, kept: storedRoute, person: yield* callerIsPerson })
              const route =
                stated === undefined
                  ? input.model === undefined || input.model === storedRoute?.model
                    ? kept
                    : undefined
                  : stated === storedRoute
                    ? kept
                    : stated
              const selectedModel = route?.model ?? ambientModel
              // The first effort set wins, frozen with the turn like its model: the caller's, the route's, the thread's own
              // setting, the saved agent's, then the project's and the installation's setting only when the turn has no
              // route at all. A null one names nothing.
              const effortSetting = { key: 'agent-loop.reasoningEffort', threadId: thread.id, schema: ReasoningEffort }
              const askedEffort =
                input.reasoningEffort ??
                route?.effort ??
                Option.getOrUndefined(yield* resolveSetting({ ...effortSetting, threadOnly: true })) ??
                profile?.reasoningEffort ??
                (route === undefined ? Option.getOrUndefined(yield* resolveSetting(effortSetting)) : undefined)
              // What the caller named for the turn: its own effort, else the effort of a route it stated that is not the
              // thread's stored one (a route that repeats the stored one stays re-read by a follow-up).
              const callerEffort = input.reasoningEffort ?? (stated !== undefined && stated !== storedRoute ? (stated.effort ?? undefined) : undefined)

              const stored =
                !resumes || input.freshSession === true
                  ? null
                  : yield* ExternalThreadHistory.latestSession({ threadId: thread.id, read: messages, agent: definition.id })
              // A CLI that takes a model and an effort only when it opens a session (Vibe) keeps running the ones that session
              // started with: a different one starts a fresh session instead of running the previous one unasked.
              const asked = route?.model ?? input.model ?? selectedModel
              const requested = asked === undefined ? undefined : Option.getOrUndefined(cliModel(definition.id, asked))
              const runningModel = requested ?? stored?.model ?? definition.model ?? protocol.defaultModel
              const routeId = runningModel.includes('/') ? runningModel : `${definition.id}/${runningModel}`
              const defaults = yield* (yield* Kernel)
                .invoke(resolveModelDefaults, {
                  model: routeId,
                  provider: definition.id,
                  ...(route?.account ? { account: route.account } : {}),
                  ...(askedEffort ? { effort: askedEffort } : {}),
                })
                .pipe(Effect.orElseSucceed(() => null))
              const effort = yield* effortFor(askedEffort ?? defaults?.effort ?? undefined, runningModel)
              const switched = stored !== null && ((requested !== undefined && stored.model !== requested) || stored.effort !== (effort ?? null))
              // A copied thread holds its source's marker: only a copy of that session may continue here. An import may come
              // from another machine, so it starts from its messages.
              const inherited = stored !== null && ExternalThreadHistory.isInherited(stored, thread)
              const forkAt =
                inherited && thread.importedFrom === null && protocol.forksSession === true
                  ? ExternalThreadHistory.forkPoint(yield* ExternalThreadHistory.since({ threadId: thread.id, after: Math.min(stored.seq, frontier) - 1 }), {
                      agent: definition.id,
                      marker: stored.seq,
                    })
                  : null
              const session = (inherited && forkAt === null) || (switched && definition.protocol === vibeProtocolId) ? null : stored
              const freshCause = freshCauseOf({
                neverResumes: definition.resume === false,
                asked: input.freshSession === true,
                copied: inherited && session === null,
                dropped: stored !== null && session === null,
              })
              const sessionSpent =
                session === null
                  ? null
                  : yield* ExternalThreadHistory.latestSpent({ threadId: thread.id, read: messages, agent: definition.id, sessionId: session.sessionId })
              const newCompactWindow =
                protocol.id === claudeCodeProtocolId
                  ? yield* CompactWindowTrials.draw(definition.claudeCompactWindowTrial, requested ?? stored?.model ?? definition.model)
                  : undefined
              // Per turn, so a thread's own value reaches its launch; the installation's is the fallback.
              const summaryWords =
                protocol.id === claudeCodeProtocolId
                  ? yield* resolveSetting({ key: 'agent-runtimes.claudeSummaryWords', threadId: thread.id, schema: Schema.Number, threadOnly: true }).pipe(
                      Effect.map(Option.getOrElse((): number => definition.claudeSummaryWords ?? 0)),
                    )
                  : undefined
              // Per turn, like the summary words: the thread's own value wins. The other values are the turn's to decide per session
              // (`turn.ts`): the cap a session kept, the drawn one for a session the turn opens, else the installation's.
              const outputCapThread =
                protocol.id === claudeCodeProtocolId
                  ? yield* resolveSetting({ key: 'agent-runtimes.claudeOutputCap', threadId: thread.id, schema: Schema.Number, threadOnly: true }).pipe(
                      Effect.map(Option.getOrUndefined),
                    )
                  : undefined
              // Per turn, like the summary words: the thread's own value, else the installation's. A session that exists keeps
              // the value it was opened with (`skillNamesOnlyFor`, `turn.ts`).
              const skillNamesOnly =
                protocol.id === claudeCodeProtocolId
                  ? yield* resolveSetting({ key: 'agent-runtimes.claudeAiSkillsByName', threadId: thread.id, schema: Schema.Boolean, threadOnly: true }).pipe(
                      Effect.map(Option.getOrElse((): boolean => definition.claudeAiSkillsByName ?? true)),
                    )
                  : undefined
              // The trial stops drawing once the counts say the cut results are read again too often (`output-cap-counts.ts`).
              const outputCapCounts =
                protocol.id === claudeCodeProtocolId && keeperHome !== null
                  ? yield* readOutputCapCounts(keeperHome).pipe(
                      Effect.provideService(FileSystem.FileSystem, fileSystem),
                      Effect.provideService(Path.Path, path),
                    )
                  : undefined
              const outputCapStopped =
                outputCapCounts !== undefined &&
                trialStopped(outputCapCounts, {
                  minimumCuts: definition.claudeOutputCapTrialMinCuts ?? defaultTrialMinimumCuts,
                  readShare: definition.claudeOutputCapTrialReadShare ?? defaultTrialReadShare,
                })
              // Once per installation, posted to the thread whose turn saw the trial stop (`output-cap-notice.ts`).
              if (outputCapStopped && keeperHome !== null) {
                yield* postOutputCapStopped({ threadId: thread.id, home: keeperHome }).pipe(
                  Effect.provideService(FileSystem.FileSystem, fileSystem),
                  Effect.provideService(Path.Path, path),
                  Effect.catchCause(cause => Effect.logWarning('the output cap notice could not be posted', cause)),
                )
              }
              const outputCapTrial = protocol.id === claudeCodeProtocolId && !outputCapStopped ? definition.claudeOutputCapTrial : undefined
              const runId = input.runId ?? WallClock.randomId()
              // The claim is recorded before the lock is released, with the binding it runs as, so the next caller joins
              // this run id and this executor rather than the empty journal.
              claims.set(thread.id, { runId, execution: input.execution })
              heldClaim.threadId = thread.id
              heldClaim.runId = runId

              return {
                _tag: 'Claimed' as const,
                runId,
                posted,
                after,
                through,
                session,
                forkAt,
                freshCause,
                selectedModel,
                route,
                effort,
                callerEffort,
                spent: sessionSpent,
                contextCap: defaults?.contextCap,
                newCompactWindow,
                summaryWords,
                skillNamesOnly,
                outputCapThread,
                outputCapTrial,
                installationOutputCap: protocol.id === claudeCodeProtocolId ? (definition.claudeOutputCap ?? 0) : undefined,
              }
            }),
          )
          // Where this turn's events begin on the bus, read before it starts, as the native loop answers it.
          const eventsFrom = yield* bus.head
          if (claimed._tag === 'Joined') return { runId: claimed.runId, started: false, state: claimed.state, eventsFrom, ...claimed.posted }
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
            ...(claimed.session === null || claimed.forkAt === null ? {} : { forkAt: claimed.forkAt }),
          }
          const anyAccount: typeof ExternalTurnInput.Type = claimed.freshCause === undefined ? fromThread : { ...fromThread, freshCause: claimed.freshCause }
          // A route that names an account: the turn leases only that one.
          // With none, the agent's own account or accounts, while the turn runs on the CLI that agent runs on.
          const pinned = claimed.route?.account ?? null
          const ofProfile = input.execution === undefined ? accountsOfProfile(profile, definition.id, input.model) : {}
          const named: Partial<typeof ExternalTurnInput.Type> = pinned === null ? ofProfile : { account: pinned }
          // Whose choice the account is, so a turn cut off by its limit waits for that account or goes on elsewhere.
          const limited = ofProfile.account !== undefined || (ofProfile.accounts !== undefined && ofProfile.accounts.rest !== 'any')
          const pickedBy = claimed.route?.pickedBy ?? (limited ? 'agent' : undefined)
          const unbound: typeof ExternalTurnInput.Type = {
            ...anyAccount,
            ...named,
            ...(named.account === undefined || pickedBy === undefined ? {} : { accountPickedBy: pickedBy }),
          }
          // The account and worker this turn must run as, journaled with the turn so a replay reads the same binding.
          const opened: typeof ExternalTurnInput.Type = input.execution === undefined ? unbound : { ...unbound, execution: input.execution }
          // A CLI that refuses `--model` on a resume keeps running the alias the session was opened with: the turn
          // carries it, so its messages, its usage and the next marker name that alias and not the runtime's default.
          const session = claimed.session?.model
          const modelled = session === null || session === undefined ? opened : { ...opened, sessionModel: session }
          const kept = claimed.session?.compactWindow ?? null
          const windowed: typeof ExternalTurnInput.Type = {
            ...modelled,
            ...(claimed.contextCap == null ? {} : { contextCap: claimed.contextCap }),
            ...(kept === null ? {} : { sessionCompactWindow: kept }),
            ...(claimed.newCompactWindow === undefined ? {} : { newCompactWindow: claimed.newCompactWindow }),
            ...(claimed.summaryWords === undefined ? {} : { summaryWords: claimed.summaryWords }),
            ...(claimed.skillNamesOnly === undefined ? {} : { skillNamesOnly: claimed.skillNamesOnly }),
            ...(claimed.session?.skillNamesOnly === true ? { sessionSkillNamesOnly: true } : {}),
            ...(claimed.session?.outputCap == null ? {} : { sessionOutputCap: claimed.session.outputCap }),
            ...(claimed.outputCapThread === undefined ? {} : { outputCap: claimed.outputCapThread }),
            ...(claimed.outputCapTrial === undefined ? {} : { outputCapTrial: claimed.outputCapTrial }),
            ...(claimed.installationOutputCap === undefined ? {} : { installationOutputCap: claimed.installationOutputCap }),
          }
          const based = claimed.spent === null ? windowed : { ...windowed, sessionSpent: claimed.spent }
          const chosen: typeof ExternalTurnInput.Type = { ...based, ...choice }
          const plainTurn: typeof ExternalTurnInput.Type = {
            ...(claimed.effort === undefined ? chosen : { ...chosen, reasoningEffort: claimed.effort }),
            ...(claimed.callerEffort === undefined ? {} : { callerReasoningEffort: claimed.callerEffort }),
          }
          // The thread's project rides along so the usage it records is grouped under it.
          const basedTurn: typeof ExternalTurnInput.Type = thread.project === null ? plainTurn : { ...plainTurn, project: thread.project }
          const instructions = profile?.instructions ?? ''
          const roled: typeof ExternalTurnInput.Type = profileId === undefined ? basedTurn : { ...basedTurn, profile: profileId }
          const carried: typeof ExternalTurnInput.Type = input.movedFrom === undefined ? roled : { ...roled, movedFrom: input.movedFrom }
          const briefed: typeof ExternalTurnInput.Type = instructions === '' ? carried : { ...carried, instructions }
          const presetId = profile?.preset ?? undefined
          const listed: typeof ExternalTurnInput.Type = presetId === undefined ? briefed : { ...briefed, agentPreset: presetId }
          const held: typeof ExternalTurnInput.Type = input.isolation === undefined ? listed : { ...listed, isolation: input.isolation }
          const proven: typeof ExternalTurnInput.Type = strictQuota ? { ...held, strictQuota: true } : held
          const turn: typeof ExternalTurnInput.Type = input.retry === true ? { ...proven, asksAgain: true } : proven
          // A fan-out child (`swarm.run`'s task, a delegated child) is journaled under the caller's run, as a native turn is:
          // without it `runs.children` misses this turn and the thread list cannot nest it under its coordinator.
          const parent = input.parentRunId === undefined ? {} : { parentRunId: input.parentRunId }
          // The row is written before the turn is driven and before anyone is answered: a caller that does not wait reads
          // `started` as a journaled turn, and a refusal fails this call instead of a forked start that only logs it. The
          // claim above is this process's own, so the key settles a tie with another server of this home (`notre serve`
          // and `notre daemon` both start a turn for the same message): the journal takes one, and the other joins it.
          const journaled =
            (yield* TurnMessages.activeRuntime(thread.id).pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))) ??
            (yield* kernel
              .invoke(runsStart, {
                kind,
                input: turn,
                threadId: thread.id,
                runId: claimed.runId,
                exclusiveKey: TurnMessages.turnKeyOf(thread.id),
                deferDrive: true,
                ...parent,
              })
              .pipe(
                AskedAddress.partOf(runsStart.id, thread.id),
                Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))),
              ))
          if (journaled.runId !== claimed.runId) {
            giveBack(heldClaim)
            if (input.execution !== undefined) {
              const recorded = yield* recordedExecution(journaled.runId)
              if (!sameExecution(input.execution, recorded)) return yield* joinRefusal(journaled.runId, input.execution, recorded)
            }
            return { runId: journaled.runId, started: false, state: journaled.state, ...claimed.posted }
          }
          heldClaim.threadId = undefined
          heldClaim.runId = undefined
          const startRun = kernel.invoke(runsStart, { kind, input: turn, threadId: thread.id, runId: claimed.runId, ...parent }).pipe(
            AskedAddress.partOf(runsStart.id, thread.id),
            // The claim lives until the journal owns the turn: recorded, this run needs no claim (activeRun finds it), and a
            // refusal or an interrupt before that clears it so the next caller claims a new turn instead of joining nothing.
            Effect.ensuring(Effect.sync(() => releaseClaim(thread.id, claimed.runId))),
            Effect.ensuring(Effect.sync(() => stopOnRegister.delete(claimed.runId))),
          )
          if (input.wait !== true) {
            yield* Effect.forkIn(
              startRun.pipe(
                Effect.catchTag('StaleEpoch', continuedElsewhere),
                Effect.catchCause(cause => Effect.logWarning('external agent turn failed outside its run; inspect it with runs.get', cause)),
              ),
              forkScope,
            )
            return { runId: claimed.runId, started: true, state: 'queued' as const, eventsFrom, ...claimed.posted }
          }
          const run: RunSummary = yield* startRun.pipe(Effect.catchTag(runErrorTags, error => Effect.fail(runsFailure(error))))

          return { runId: run.runId, started: true, state: run.state, eventsFrom, ...claimed.posted }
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
        drives,
        modelVerdict,
        decodeTurnInput,
        runKind,
        awaitEvent,
        queueAdd: agentQueueAdd,
        start,
        body,
        steerLive,
        queuesSteering: definition.protocol === codexProtocolId || definition.protocol === codexAppServerProtocol.id,
        keepsWarm: definition.claudeSessions === true && protocol.id === claudeCodeProtocolId,
        commandsMakeWay: (options.protocol === claudeCodeProtocolId && definition.claudeDetachAfterMs !== 0) || protocol.steerServer !== undefined,
        resuming,
        kills,
        stopOnRegister: (runId, forced) => {
          stopOnRegister.set(runId, forced)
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
            guardHookPersonOnly,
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
