import { AskedAddress } from '@notrecode/runtime-contracts/asked-address'
import { countEvent, fullTextsNamedIn, markFirstRead } from './output-cap-counts.ts'
import { launchOutputCap, OutputCapTrials } from './output-cap.ts'
import { Host } from '@notrecode/host'
import { AskedHavingRead } from '@notrecode/agent-loop/question-contributions'
import { type AgentEvent, liveGoalRounds } from '@notrecode/agent-loop/contracts'
import { deliveryUncertain } from '@notrecode/agent-loop/delivery-uncertain'
import { postOnce } from '@notrecode/agent-loop/post-once'
import { ServerCalls } from '@notrecode/agent-loop/server-calls'
import { AskedForCall, AskedOnRunCard, questionsAsk, questionsList, QuestionStored, questionsWithdraw } from '@notrecode/agent-loop/questions'
import { type InvokeError } from '@notrecode/kernel/errors'
import { Participants, type Invocation, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import type { TerminalNotification } from '@notrecode/inbox/osc'
import { accountsSignedInEvent } from '@notrecode/runtime-contracts/accounts-sign-in'
import { QuotaWait } from '@notrecode/runtime-contracts/quota-wait'
import { usageRecord } from '@notrecode/runtime-contracts/usage'
import { ApprovalModes } from '@notrecode/runtime-contracts/approvals'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { agentPresetsResolve } from '@notrecode/runtime-contracts/tool-policy'
import { reportHealth } from '@notrecode/health/contracts'
import { activity, approvalDigest, type ApprovalGrantsShape, awaitApproval, RunScope, WaitRequests } from '@notrecode/runs/authoring'
import { runsRecord } from '@notrecode/runs/contracts'
import {
  type MessagePart,
  type ModelChange,
  modelChangePartKind,
  type ModelRef,
  messagesSend,
  remoteStallPartKind,
  threadsCreate,
  threadsGet,
  threadsLink,
  ThreadTitles,
} from '@notrecode/threads/contracts'
import type { ApprovalIssuerShape } from '@notrecode/kernel/approval'
import { CardApprovals, type ParkedCall } from '@notrecode/mcp/card-approvals'
import { lockedThreads } from '@notrecode/threads/ancestry'
import { ChangeAsks } from '@notrecode/threads/change-asks'
import { turnTriggerPartKind } from '@notrecode/threads/contracts/turn-triggers'
import { projectsList } from '@notrecode/threads/projects'
import { approvalsGetMode, type ApprovalMode, isFullAccess, workspaceRoot } from '@notrecode/tools-core/contracts'
import type { ChildProcessSpawner } from 'effect/process'
import { Cause, Clock, Deferred, Duration, Effect, Exit, Fiber, FileSystem, Match, Option, Path, Queue, Ref, Result, Schema, type Tracer } from 'effect'
import { Base64 } from 'effect/encoding'
import {
  AccountPick,
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalModelAllowed,
  agentExternalPlanCheck,
  agentExternalRateLimits,
  agentExternalSessionCarry,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
} from '@notrecode/agent-runtime-contracts/accounts'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import {
  codexProtocolId,
  externalTurnKindOf,
  sessionMarkerKind,
  sessionSpentKind,
  subagentNamedPartKind,
  subagentPartKind,
  subagentThreadPartKind,
  TurnMessageId,
  vibeProtocolId,
  unreadNoticeKind,
} from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalImage, ExternalProtocol, ExternalProtocolReport, McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure, ExternalProcessResult, type ExternalSpent, type ExternalTurnInput } from '@notrecode/agent-runtime-contracts/turn'
import { ClaudeSessions } from './claude-session.ts'
import {
  accountPickStep,
  externalStep,
  ExternalReceipt,
  ExternalTurnReceipt,
  type ExternalReportFile,
  type ExternalTurnIntent,
  type ExternalWarmTurn,
  intentStep,
  launchStep,
  codexHomeStep,
  reportStep,
  cacheWarmStep,
  warmStep,
} from './external-receipt.ts'
import { callBound } from './call-bound.ts'
import { ContributedInstructions, type SessionInstructions } from './contributed-instructions.ts'
import type { QueueAdd } from './contributions/sources.ts'
import { codexProjectDocNotice } from './codex-project-doc.ts'
import { CodexRollout } from './codex-rollout.ts'
import { Spend } from '@notrecode/agent-runtime-contracts/spend'
import { holdsLastLine, type LastStored, lastStoredLine } from './finished-lines.ts'
import { ExternalThreadHistory } from './history.ts'
import { type KeptSession, SessionKept } from './session-kept.ts'
import { SubagentLaunches, SubagentThreads } from './subagent-threads.ts'
import { callsAhead } from './calls-ahead.ts'
import { gatewayCalls } from './gateway-calls.ts'
import { McpGatewayServers } from './mcp-gateway.ts'
import { cannotHoldToolList, heldToolList, warmSessionSignature } from './tool-list.ts'
import { resolveSetting } from '@notrecode/runtime-contracts/config-resolve'
import { CodemodeCliTurns, codemodeRunId, codemodeTurnFor, measuredCodemodeTurn } from '@notrecode/runtime-contracts/codemode-turn'
import { cannotHold, planningNote, planningNoteInProgram } from './reading-hold.ts'
import { publishAgentOsc } from './notification.ts'
import { KeeperClient, type Spooled } from './keeper/client.ts'
import { type CliCacheWarmer, type PingUsage } from './cli-cache-warm.ts'
import { type CacheWarmFacts } from './cache-warm-facts.ts'
import { appendedAgain } from './cache-warm-restore.ts'
import { launchFactsOf, wakeFactsOf } from './cache-warm-wake.ts'
import { cacheWarmCall } from './cache-warm-call.ts'
import { sha256Hex } from '@notrecode/transport/sha256'
import {
  type CliAnswer,
  type CliQuestion,
  type CutTurn,
  heldContinuation,
  type KeeperOptions,
  type PermissionRequest,
  runExternalProcess,
  type StartedCli,
} from './process.ts'
import { type LocalLaunch, plainLaunch } from './launch-files.ts'
import { leftoverTool } from './leftover-work.ts'
import { type SessionLine, SessionLines } from './session-lines.ts'
import { type SessionReading, SessionReadings } from './session-reading.ts'
import { SessionSpool } from './session-spool.ts'
import { ShellFailures } from './shell-failures.ts'
import { cacheHolder, CacheMissTally } from './cache-misses.ts'
import { nearResetOf } from './near-reset.ts'
import { sameModel } from './model-names.ts'
import { ClaudeCliPolicy, cliModel } from './protocols.ts'
import { WarmSpool } from './warm-unposted.ts'
import { runCodexAppServerTurn } from './protocol-codex-app-server.ts'
import { vibeTurnEnvironment } from './protocol-vibe.ts'
import { RemoteTurnNotDispatched, runRemoteExternalProcess } from './remote-process.ts'
import { cliQuestionTool } from './tool-views.ts'
import { lostSessionIn } from './lost-session.ts'
import { LongPrompt } from './long-prompt.ts'
import { ModelTime } from './model-time.ts'
import { skillNamesOnlyFor } from './skill-names.ts'

const participantIdOf = (agent: string) => `agent:${agent}`

/** Reads a thread's preset as the runtime service: a caller's missing right to it never refuses every external turn. */
const presetReader = { participant: { id: 'agent-runtimes', kind: 'service' as const }, scope: {}, correlationId: 'agent-runtimes:preset' }

/**
 * The agent preset a turn runs under, read fresh: the thread's own preset counts, never a parent's, and `agentPreset`
 * (the one the turn's agent or profile names) applies only where the thread chose none. `undefined` when the presets
 * plugin is not loaded; a resolve that fails fails the turn.
 */
export const resolveTurnPreset = Effect.fn('turn preset resolve')(function* (input: { readonly threadId: string; readonly agentPreset?: string | undefined }) {
  const kernel = yield* Kernel
  if (Option.isNone(yield* Effect.option(kernel.operation(agentPresetsResolve.id)))) return undefined
  const resolved = yield* kernel
    .invoke(agentPresetsResolve, input.agentPreset === undefined ? { threadId: input.threadId } : { threadId: input.threadId, agentPreset: input.agentPreset })
    .pipe(
      withInvocation(presetReader),
      Effect.catchTag('PresetResolveFailed', error => Effect.fail(new ExternalAgentFailure({ message: error.message, hint: error.hint }))),
    )

  return resolved.preset ?? undefined
})

const AskedCommand = Schema.Struct({
  command: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  cwd: Schema.optionalKey(Schema.NullOr(Schema.String)),
})

/**
 * The sentence an ask parks with, which every terminal prints as the approval prompt and the run card leads with: a
 * command ask names the command line and where it runs (`codex wants to run shell — $ ls · in /work`), and a patch ask
 * names the file it edits and how many lines it adds and removes (`codex wants to run file_change — edit math.js (+1/-0)`),
 * because the arguments are never stored with the wait and a terminal has no row to read them from.
 */
const AskedPatch = Schema.Struct({ path: Schema.optionalKey(Schema.String), diff: Schema.optionalKey(Schema.String) })

const changedLines = (diff: string, sign: '+' | '-') =>
  diff.split('\n').filter(line => line.startsWith(sign) && !line.startsWith(`${sign}${sign}${sign}`)).length

const patchSentence = (input: Schema.Json): string | undefined => {
  const asked = Option.getOrUndefined(Schema.decodeUnknownOption(AskedPatch)(input))
  const path = asked?.path
  if (path === undefined || path === '') return undefined
  const diff = asked?.diff
  return diff === undefined ? `edit ${path}` : `edit ${path} (+${changedLines(diff, '+')}/-${changedLines(diff, '-')})`
}

const askedReason = (input: { readonly agent: string; readonly request: PermissionRequest; readonly root: string }) => {
  const head = `${input.agent} wants to run ${input.request.tool}`
  const asked = Option.getOrUndefined(Schema.decodeUnknownOption(AskedCommand)(input.request.input))
  const command = typeof asked?.command === 'string' ? asked.command : asked?.command?.join(' ')
  if (command === undefined || command.trim() === '') {
    const patch = patchSentence(input.request.input)
    return patch === undefined ? head : `${head} — ${patch}`
  }
  return `${head} — $ ${command.replaceAll(/\s+/gu, ' ').trim()} · in ${asked?.cwd ?? input.root}`
}

/** The longest input a card prints whole; a longer one says how much is missing. */
const shownCallInput = 2000

/** What the card says of a NOTREcode call: who wants it, the operation, its input and the guard's reason. */
const parkedCallReason = (input: { readonly agent: string; readonly call: ParkedCall; readonly later: ReadonlyArray<{ readonly input: Schema.Json }> }) => {
  const shown = [input.call.shown, ...input.later.map(call => call.input)].map(each => {
    const json = JSON.stringify(ServerCalls.historyInput(input.call.operationId, each))
    return json.length <= shownCallInput ? json : `${json.slice(0, shownCallInput)}… (${json.length - shownCallInput} more characters)`
  })
  const asks = `${input.agent} wants to run ${input.call.operationId}`
  if (shown.length === 1) return `${asks} — ${shown.join('')} · ${input.call.reason}`

  // The calls follow on lines of their own: the web card keeps the first line and draws each call itself.
  return [`${asks} — ${input.call.reason} · one answer for ${shown.length} calls`, ...shown].join('\n')
}

/**
 * The journal key of the sandbox policy a non-full-access external turn imposes, and the policy it names: a mode that
 * asks runs read-only, and `auto-edit` writes inside the workspace only (plus the store a workspace keeps outside it).
 */
const approvalPolicyProgressKey = 'external-approval-policy'
const approvalPolicyLabel = (mode: ApprovalMode | 'restricted') => (mode === 'auto-edit' ? 'workspace-write' : 'read-only')

/**
 * The agent loop's step stamp, `{ runId, step, promptThrough, model }`: the metadata every message a turn posts names its
 * model in, next to the loop's own messages, so `threads.model` reads a thread's model from any page of it.
 */
const stepPartKind = 'agent.step'

/** The account a usage row was paid by, left out when no account did: it then groups under "no account". */
const accountOf = (account: string | null) => (account === null ? {} : { account })

/** A CLI's report file, decoded once at the boundary: JSON first, then the protocol's own shape. */
const decodeReport = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Json))

/**
 * Where a turn on a worker asks its CLI to write its report, relative to the CLI's own working folder: `fleet.exec`
 * reads that path back from the run directory once the program ended, and the turn saves it here.
 */
const remoteReportDirectory = '.notrecode-report'

const isInterruptedOutput = (output: Schema.Json): boolean =>
  typeof output === 'object' && output !== null && !Array.isArray(output) && Object.getOwnPropertyDescriptor(output, 'status')?.value === 'interrupted'

/** The name a CLI's own compaction has in the run's journal: the operation that does the same for a native agent. */
const compactionTool = 'context.compact'

const partOf = (event: ExternalEvent): MessagePart | undefined => {
  return Match.value(event).pipe(
    Match.withReturnType<MessagePart | undefined>(),
    Match.tags({
      Text: event => (event.text.trim() === '' ? undefined : { _tag: 'Text', text: event.text }),
      Reasoning: event => ({ _tag: 'Extension', kind: 'agent.reasoning', data: { text: event.text } }),
      ToolCall: event => ({ _tag: 'ToolCall', callId: event.callId, tool: event.tool, input: ServerCalls.historyInput(event.tool, event.input) }),
      ToolResult: event => ({ _tag: 'ToolResult', callId: event.callId, output: event.output, isError: event.isError }),
      // Apart from the agent's own rows: the turn's subagent list reads it as that subagent's transcript.
      Subagent: event => ({ _tag: 'Extension', kind: subagentPartKind, data: { parent: event.parent, activity: event.activity } }),
    }),
    Match.orElse(() => undefined),
  )
}

/**
 * The way out of a refused guarded action on a CLI that cannot park a call for a person (no permission prompt, no
 * app-server): it runs without a way to ask and the write is denied, not queued. A CLI that asks (Claude Code's piped
 * prompt, Codex's app-server) waits on the permission request card instead, so this is never said of it. The hint names the native agent, never a wider mode:
 * widening permissions is the person's own decision, made on the permission mode panel, not a fix a failure suggests.
 */
const guardedActionRoute =
  ' A CLI turn cannot ask a person, so a guarded write is refused instead of parked. Run that action with the native agent on the same thread (agent.run without `agent`): it waits on the permission request card, and runs once you approve it.'

const failureHint = (input: {
  readonly binary: string
  readonly threadId: string
  readonly agent: string
  readonly fullAccess: boolean
  /** The turn asked a person before a guarded call, on the run's permission request card. */
  readonly asks: boolean
  readonly protocolHint: string | undefined
}) =>
  `Check that ${input.binary} is authenticated and can run in the workspace, read its stderr in the run reason, then call agent.run again. If the CLI says its session is gone, start a fresh one: \`notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${input.agent}","freshSession":true,"wait":true}'\` sends the thread's last message again in a new CLI session and waits for its answer.${input.protocolHint === undefined ? '' : ` ${input.protocolHint}`}${input.fullAccess || input.asks ? '' : guardedActionRoute}`

/**
 * The way out of a turn the account plugin's every account refused for quota: wait for the reset its message names, or
 * switch the thread's account or provider and run the turn again now (a retry replaces a quota follow-up still waiting).
 */
const quotaHint = (input: SpentTurn & { readonly goesOn: boolean }) =>
  input.goesOn
    ? `${capitalized(spentPlans(input))}. It ${goesOnText(input)} To run it sooner, ${switchRoute(input)}`
    : `${capitalized(spentPlans(input))}. With Auto-retry on (under the composer) it continues by itself at the reset. To go on before that, ${switchRoute(input)}`

/** What a turn stopped by quota does next when its thread lets it go on: nobody has to restart it. */
const goesOnText = (input: SpentTurn) =>
  input.only.length === 1
    ? `goes on by itself as soon as ${input.only.join('')} is refilled.`
    : `goes on by itself: on the same account when that is refilled within 15 minutes, else now on another account ${input.only.length === 0 ? 'this thread may use' : `of ${input.only.join(', ')}`} that has room, else as soon as one is refilled.`

const capitalized = (text: string) => `${text.charAt(0).toUpperCase()}${text.slice(1)}`

/** The way out of a turn stopped inside its plan: its session keeps the work, so running it again goes on from there. */
const planStopHint = (input: SpentTurn & { readonly goesOn: boolean }) =>
  input.goesOn
    ? `The work so far is kept, and the turn ${goesOnText(input)} To run it sooner, ${switchRoute(input)}`
    : `The work so far is kept. Wait for the reset and call agent.run again, or ${switchRoute(input)} To let this account go past its plan, allow extra usage on it in the Subscriptions panel: the provider bills it.`

/**
 * The way out of a turn whose CLI moved its own session onto a model this installation does not allow its account. The
 * move is the CLI's (Claude Code's fast mode switches a model that takes no fast mode to one that does, and its
 * `switchModelsOnFlag` moves a turn its safety check flags onto an older fallback model), so the turn ends on it: turn
 * the switch off, or bless the model in the installation's list for that CLI. The session is kept, so running the turn
 * again resumes it on the model the thread asked for.
 */
const modelStopHint = (input: SpentTurn & { readonly account: string | null }) =>
  `Nothing here picked that model, and the thread keeps the one it runs on. The switch is the CLI's own: Claude Code moves a turn to another model when fast mode is on, or when its safety check flags a request and \`switchModelsOnFlag\` lets it fall back to an older model. Both are off in every Claude profile NOTREcode manages unless \`ai-accounts.cli.claude.fastMode\` or \`ai-accounts.cli.claude.switchModelsOnFlag\` is true: set it back to false${
    input.account === null ? '' : `, which covers ${input.account} too`
  }. Or name the model in the installation's allow-list for that CLI (\`ai-accounts.cli.<kind>.only\`) if it should be allowed. The work so far is kept; ${switchRoute(input)}`

/**
 * The way out of a turn whose account is no longer signed in. It never names a limit: a parent that reads one starts the
 * turn again itself, beside the follow-up.
 */
const signInHint = (input: SpentTurn & { readonly goesOn: boolean; readonly worked: boolean; readonly account: string }) => {
  const kept = input.worked ? ' The work so far is kept.' : ''
  const again = `sign it in again with \`notre accounts sign-in ${input.account}\``
  if (!input.goesOn) return `The sign-in of ${input.account} ended.${kept} To go on, ${again} and call agent.run again, or ${switchRoute(input)}`
  const next =
    input.only.length === 1
      ? `as soon as ${input.only.join('')} is signed in again`
      : `now on another account ${input.only.length === 0 ? 'this thread may use' : `of ${input.only.join(', ')}`} that has room, else as soon as one has room or is signed in`

  return `The sign-in of ${input.account} ended.${kept} The turn goes on by itself: ${next}. To use ${input.account} again, ${again}.`
}

/** How long a running turn waits before it asks about its plan again when nobody answered. */
const planRecheckMs = 60_000

/** What a text about a spent plan names: the thread, its agent, and the only accounts the turn may run as, when it is limited to some. */
interface SpentTurn {
  readonly threadId: string
  readonly agent: string
  /** The route's, the agent's or the caller's accounts: the turn waits for those and never moves to another. Empty is any. */
  readonly only: ReadonlyArray<string>
  readonly model: string | undefined
  readonly effort: string | undefined
}

const onlyAccountsOf = (input: typeof ExternalTurnInput.Type): ReadonlyArray<string> => {
  const one = input.execution?.account ?? input.account
  if (one !== undefined) return [one]
  return input.accounts === undefined || input.accounts.rest === 'any' ? [] : input.accounts.ids
}

const spentTurnOf = (input: typeof ExternalTurnInput.Type): SpentTurn => ({
  threadId: input.threadId,
  agent: input.agent,
  only: onlyAccountsOf(input),
  model: input.model ?? input.selectedModel,
  effort: input.reasoningEffort,
})

/** A turn that ended: what goes on after it is free of an account that only its call named, and nobody picked. */
const endedTurnOf = (input: typeof ExternalTurnInput.Type): SpentTurn => {
  const spent = spentTurnOf(input)
  const freed = input.execution === undefined && input.account !== undefined && input.accountPickedBy === undefined

  return freed ? { threadId: spent.threadId, agent: spent.agent, model: spent.model, effort: spent.effort, only: [] } : spent
}

/**
 * How to run a turn blocked on quota now. A pin on the thread moves a turn that may use any account; one that is
 * limited to some accounts ignores the pin, so its command names the route itself.
 */
const switchRoute = (input: SpentTurn) => {
  const pick = 'switch now: pick an account with headroom in `notre accounts list`'
  if (input.only.length === 0)
    return `${pick}, pin it with \`notre ops run accounts.useForThread '{"thread":"${input.threadId}","account":"<account>"}'\` (or pick another provider in the composer), then run the turn again with \`notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${input.agent}","retry":true,"wait":true}'\`.`
  const route = JSON.stringify({ model: input.model ?? '<model>', account: '<account>', effort: input.effort ?? null })

  return `${pick}${input.model === undefined ? ' and a model in `notre models list`' : ''}, and run the turn on it with \`notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${input.agent}","retry":true,"route":${route},"wait":true}'\` (or pick another account or provider in the composer).`
}

/** Which plans are spent, in one clause: the only account the turn may use, or every one it could. */
const spentPlans = (input: SpentTurn) =>
  input.only.length === 0
    ? `every ${input.agent} account this turn could use is spent`
    : `the account${input.only.length === 1 ? '' : 's'} ${input.only.join(', ')} ${input.only.length === 1 ? 'is' : 'are'} spent, and this turn may run only as ${input.only.join(' or ')} (its route, its agent or its caller names ${input.only.length === 1 ? 'it' : 'them'})`

/** The key of every wait for an account to be signed in starts so. */
const signInWait = 'sign-in:'

/** The explained wait of a turn parked on a spent plan's reset: every surface draws it as "Quota spent · retrying in …". */
const quotaWaitSpec = (input: SpentTurn & { readonly until: number; readonly account: string | undefined }) => ({
  kind: 'timer' as const,
  until: input.until,
  event: null,
  reason: {
    label: 'Quota spent',
    // The line above it names the time in the reader's own clock (`RunWaits.line`).
    detail:
      input.account === undefined
        ? `${capitalized(spentPlans(input))}.`
        : `${input.account} is spent for a few more minutes, so this thread waits for it and keeps its session.`,
    hint: `It runs on its own at that reset. To run it sooner, ${switchRoute(input)} That replaces this wait.`,
    attempt: null,
    attempts: null,
    retryNow: null,
  },
})

/** Quota first: a provider's rate-limit text often also says "sign in to upgrade". */
export const refusalOf = (text: string): 'quota' | 'auth' | null => {
  if (
    /usage limit|rate[ _-]?limit|limit reached|hit your (?:\w+ )?limit|spend limit|quota|out of (?:credits|(?:\w+ )?allowance)|insufficient_quota|\b429\b/i.test(
      text,
    )
  )
    return 'quota'
  if (/not logged in|please run \/login|unauthori[sz]ed|authenticat|\b401\b|invalid api key|login required|not signed in/i.test(text)) return 'auth'
  return null
}

const noAccount: ExternalAccountLease = { account: null, environment: {} }

/**
 * How many sign-in waits one turn survives before it fails, so a signal that never frees an account cannot spin it. The
 * sign-in of any provider's account sends that signal, so a night of them must not use the waits up.
 */
const maxSignInWaits = 100

/**
 * How long a turn waits for a sign-in before it asks for an account again on its own. Another account may have room again,
 * or have answered its usage check since, and neither sends the sign-in signal. A hundred of these outlast a weekend.
 */
const signInRecheckMs = 30 * 60_000

/** Whether an account plugin's refusal says an account is signed out. Its hint is not read: that names the sign-in for any cause. */
const signedOutIn = (message: string) => /signed[ -]?out|not signed in/iu.test(message)

/** Whether a refusal is about sign-in, the one case a parked turn can resume once an account is signed in. */
const signInWaitable = (error: ExternalAccountUnavailable) =>
  /signed[ -]?out|not signed in|sign (?:it|the skipped accounts|an account|in)|accounts\.signIn/iu.test(`${error.message} ${error.hint}`)

const signInWaitSpec = (error: { readonly message: string; readonly hint: string }, now: number) => ({
  kind: 'event' as const,
  until: now + signInRecheckMs,
  event: accountsSignedInEvent,
  reason: {
    label: 'Waiting for sign-in',
    detail: error.message,
    hint: error.hint,
    attempt: null,
    attempts: null,
    retryNow: accountsSignedInEvent,
  },
})

export const artifactScheme = 'artifact:'

/** What `artifacts.get` answers with `include: "base64"`, read by id: the artifacts plugin is another plugin's. */
export const decodeArtifactBytes = Schema.decodeUnknownOption(Schema.Struct({ base64: Schema.NullOr(Schema.String) }))

/** `artifacts.get` for one stored file's text, up to `maxChars` characters, as `ExternalThreadHistory.withTexts` reads it. */
const readArtifactText = (as: Invocation) => (id: string, maxChars: number) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    return yield* kernel.invokeEncoded('artifacts.get', { id, include: 'text', maxChars }).pipe(withInvocation(as))
  })

/** A picture's file name inside the turn's directory: its own name's safe characters, numbered so two never clash. */
const imageFileName = (index: number, name: string | undefined) => `${index + 1}-${(name ?? 'image').replace(/[^\w.-]+/g, '_').slice(-80)}`

/**
 * What one strict quota admission committed: the account and host a check proved, the reset a spent plan holds the turn
 * for, or a fixed refusal with its way out. The lease's environment selects a CLI profile and is deliberately not here:
 * it is read again, by account id, immediately before the CLI starts.
 */
const QuotaAdmission = Schema.Union([
  Schema.TaggedStruct('ready', {
    account: Schema.String,
    host: Schema.String,
    quota: Schema.optionalKey(Schema.Literals(['unreported', 'unknown'])),
    // Kept here because the lease before the CLI starts asks for this account by name, which says nothing about the choice.
    pick: Schema.optionalKey(AccountPick),
  }),
  // `account`: only this one is spent, and the thread waits for it although another may have room.
  Schema.TaggedStruct('held', { until: Schema.Number, account: Schema.optionalKey(Schema.String) }),
  Schema.TaggedStruct('refused', {
    // A fixed tag, never the seam's own text: the journal keeps why, and the message it gave, apart.
    reason: Schema.Literals(['no-plugin', 'no-account']),
    message: Schema.String,
    hint: Schema.String,
  }),
])
type QuotaAdmission = typeof QuotaAdmission.Type

/**
 * Vibe's export report replaces a provider failure with one fixed, bounded diagnostic (`vibeGatewayFailure` and
 * `vibeMalformedGateway` in protocol-vibe.ts), and the CLI's stderr for that failure is the gateway page itself. Only that
 * report produces these openings, so a report carrying one is already the whole message.
 */
const normalizedProviderFailure = (failure: string) =>
  failure.startsWith('Vibe provider temporarily unavailable (HTTP ') || failure.startsWith("Vibe's provider answered with an HTML page")

/** What a failed admission says: the seam's own message and its way out, never the profile environment it refused with. */
const admissionText = (failure: ExternalAccountUnavailable | InvokeError) => {
  const hint = failure.hint ?? 'Check the account plugin and the accounts it leases (`notre accounts list`), then call agent.run again.'
  if (failure._tag === 'ExternalAccountUnavailable' || failure._tag === 'ResolutionError' || failure._tag === 'InvalidInput')
    return { message: failure.message, hint }
  if (failure._tag === 'OperationDenied' || failure._tag === 'ApprovalRequired')
    return { message: `the account seam refused the quota check: ${failure.reason}`, hint }
  return { message: `the account seam failed: ${failure._tag}`, hint }
}

/** A CLI's end, with what its warm session still has to answer when it ended by itself mid-turn. */
type RanProcess = ExternalProcessResult & {
  readonly cut?: CutTurn | undefined
  readonly notCarried?: true | undefined
  /** The turn attached to a live CLI of its thread that another launch started (`process.ts`). */
  readonly otherLaunch?: true | undefined
}

/** What one account attempt did: an outcome, or the refusal that proves the worker never started it. */
type AttemptOutcome = { readonly _tag: 'Ran'; readonly result: RanProcess } | { readonly _tag: 'Absent'; readonly refusal: RemoteTurnNotDispatched }

export interface TurnDeps {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fileSystem: FileSystem.FileSystem
  readonly path: Path.Path
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly protocol: ExternalProtocol
  /** What a launch on this machine adds: options that follow `args`, and `ProcessRequest.localEnvironment`. Read before each one. */
  readonly localLaunch: Effect.Effect<LocalLaunch>
  readonly model: string | undefined
  /** Accounts tried per turn when the account plugin reports a refused one (quota, sign-in). */
  readonly accountAttempts: number
  readonly auth: 'cli' | 'oidc'
  /** Park a turn with no usable account as a durable wait for sign-in instead of failing. */
  readonly waitForSignIn: boolean
  /** Refuse a turn when no account plugin answers `accounts.list`, instead of running the CLI's own login. */
  readonly requiresAccountPlugin: boolean
  /**
   * Called once a drive settles a turn that its account ended (a spent plan, a sign-in that ended), before the turn fails:
   * the runtime decides there whether a strict follow-up goes on with it (`quotaResume`), and answers whether one does.
   * `worked` says the turn had already produced something.
   */
  readonly goOn: (ended: { readonly runId: string; readonly threadId: string; readonly worked: boolean }) => Effect.Effect<boolean, never, Kernel>
  /** Whether a turn of this thread that a limit ends gets such a follow-up (`quotaResume`). */
  readonly followsLimits: (threadId: string) => Effect.Effect<boolean, never, Kernel>
  /** A program run once on the worker, in the run directory, before a remote turn's CLI (`remoteSetup`); absent by default. */
  readonly remoteSetup: ReadonlyArray<string> | undefined
  /** How long a turn on a fleet worker may run before the worker kills its process group. */
  readonly remoteTurnTimeoutMs: number
  /** How long a turn on a fleet worker may stream nothing before its thread gets a stall line. */
  readonly remoteStallMs: number
  /** Whether a local CLI loads the person's own global instructions; false applies `protocol.withoutGlobalInstructions`. */
  readonly globalInstructions: boolean
  /** notrecode's MCP server, handed to each CLI turn that runs on this machine; absent when the gateway is off. */
  readonly mcpGateway: McpGatewayServer | undefined
  /** The root of the plain chats' own directories (`PlainChatRoot`); unset, a plain chat's turn is refused. */
  readonly plainChatRoot: string | undefined
  /** Codex only: the project AGENTS.md limit the setting names (`agent-runtimes.codexProjectDocBytes`); absent takes the default. */
  readonly projectDocBytes?: number | undefined
  readonly publish: (event: AgentEvent) => Effect.Effect<void>
  readonly register: (run: { readonly runId: string; readonly thread: string; readonly started: StartedCli }) => void
  readonly unregister: (runId: string) => void
  /** Told whether the CLI this drive starts can change files; absent where nobody lists who can (a test's own body). */
  readonly driving?: (drive: { readonly runId: string; readonly writes: boolean }) => void
  /**
   * "Allow for this thread": who approved a CLI's tool, keyed by thread, agent, tool and the person whose turn asked, as
   * stored rows (agent-loop's grants): the same tool then runs unasked, including after a server takeover.
   */
  readonly remembered: ApprovalGrantsShape
  /** Mints the grant a person's yes gives one call; absent where the kernel does not let this runtime hand approvals on. */
  readonly approvals?: ApprovalIssuerShape | undefined
  /**
   * The installation home a local CLI turn's keeper records itself under, or null to run the CLI in this process as
   * before (a runtime nobody gave a home: a test, a third-party boot).
   */
  readonly keeperHome: string | null
  /** How long a server waits for its keeper to listen, and a keeper for a server to attach (`keeperAttachTimeoutMs`). */
  readonly keeperAttachTimeoutMs: number
  /** The longest a running turn takes to notice that its keeper died (`keeperLostMs`). */
  readonly keeperLostMs: number | undefined
  /** How long a CLI whose agent answered waits for a command it left running (`antigravityWaitMs`); 0 has no limit. */
  readonly leftoverWaitMs: number
  /** The native keeper to start (`keeperProgram`); undefined starts the built-in one. */
  readonly keeperProgram: string | undefined
  /**
   * The niceness a local CLI starts at, and every command it starts with it (`agent-runtimes.processPriority`); null
   * leaves it at the server's own priority, as on a platform with no `nice`.
   */
  readonly launchPriority: number | null
  /**
   * Keeps an idle session's prompt cache warm after a local turn (`claudeCacheWarmMs`); null for a CLI that has none.
   * `call` is the one keep-warm call a restored wait makes (cache-warm-restored.ts): a wake turn arms its wait with the same
   * call, so the live, the restored and the wake waits share one call builder.
   */
  readonly cacheWarm: {
    readonly warmer: CliCacheWarmer
    readonly lifetimeMs: number
    readonly durationMs: number
    readonly call: (turn: {
      readonly facts: CacheWarmFacts
      readonly appended: string
      readonly call: number
    }) => Effect.Effect<PingUsage | undefined, never, Kernel>
  } | null
  /** Claude Code's warm sessions (`agent-runtimes.claudeSessions`): their limits, or null to run a CLI per turn. */
  readonly warmSessions: {
    readonly idleMs: number
    readonly backgroundPinMs: number
    readonly unansweredMs: number
    /** How long a wake turn waits for a CLI that starts no turn of its own; the process's default when unset. */
    readonly wakeIdleMs?: number | undefined
    readonly maxWarmIdle: number
  } | null
  /** Queues a message a person sent into a turn that ended without reading it, so the next turn asks it. */
  readonly queueAdd: QueueAdd
  /**
   * A warm turn settled while its CLI's background tasks still run: start watching that session from keeper line `after`,
   * so their late output reaches the thread in a wake turn (plans/work/claude-runtime.md S10).
   */
  readonly onBackground: (wake: {
    readonly turn: ExternalTurnInput
    /** The run of the turn that armed this watcher: it is not another live turn of the session. */
    readonly runId: string
    readonly keeperId: string
    /** The keeper process of the session's CLI. */
    readonly cli: number
    readonly after: number
    readonly taskIds: ReadonlyArray<string>
    /** What those tasks are, for the ones the CLI named. */
    readonly names: ReadonlyArray<string>
    /** The file each task's output goes to, by task id, for the ones the CLI said it of. */
    readonly outputs: Readonly<Record<string, string>>
  }) => Effect.Effect<void, never, Kernel>
  /** Hears the lines of a warm session that may start, name or end a background command (`OutputGuard`). */
  readonly onTaskLine: (turn: ExternalTurnInput, line: SessionLine) => void
}

/**
 * The directory a plain chat's CLI runs in (`PlainChatRoot`/<thread>), created on first use; undefined for a thread with a
 * folder, or when no root is wired. A thread that gets a folder later (`threads.setProject`) runs its next turn there.
 */
const plainChatDirectory = Effect.fn('plain chat directory')(function* (deps: TurnDeps, threadId: string, as: Invocation) {
  if (deps.plainChatRoot === undefined) return undefined
  const kernel = yield* Kernel
  const thread = yield* kernel.invoke(threadsGet, { thread: threadId }).pipe(withInvocation(as), Effect.option)
  if (Option.isNone(thread) || thread.value.folder !== 'none' || thread.value.project !== null) return undefined
  const directory = deps.path.join(deps.plainChatRoot, threadId)
  yield* deps.fileSystem.makeDirectory(directory, { recursive: true }).pipe(
    Effect.mapError(
      error =>
        new ExternalAgentFailure({
          message: `could not create the plain chat's own folder: ${error.message}`,
          hint: 'Check that the installation home is writable, or pick a folder for this thread (its folder chip, or notre threads set-project).',
        }),
    ),
  )

  return directory
})

/** What this turn's prompt opens with when the goals plugin is loaded; null leaves the prompt as it was. */
const GoalsBrief = Schema.Struct({ text: Schema.NullOr(Schema.String) })
const decodeGoalsBrief = Schema.decodeUnknownOption(GoalsBrief)

/**
 * `goals.brief` by operation id: the thread's open goal and its delegated threads' goals as one block. A runtime
 * depends on no goals plugin, so a kernel without it (or a read that fails, or an answer this version cannot read)
 * leaves the prompt alone: a turn never fails because its goals could not be read.
 */
const goalsBrief = (threadId: string, as: Invocation) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    if (Option.isNone(yield* Effect.option(kernel.operation('goals.brief')))) return null
    const answer = yield* kernel.invokeEncoded('goals.brief', { threadId }).pipe(withInvocation(as))

    return Option.getOrNull(Option.flatMap(decodeGoalsBrief(answer), brief => Option.fromNullishOr(brief.text)))
  }).pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug(`thread ${threadId}: goals.brief failed; the prompt carries no goals`, cause), null)))

/** `codemode.cliTurns`: whether Claude Code turns of Claude Opus 5.6 get the one-tool code mode, `measured` unless disabled. */
const cliTurns = (threadId: string) =>
  resolveSetting({ key: 'codemode.cliTurns', threadId, schema: CodemodeCliTurns }).pipe(
    Effect.map(setting => Option.getOrElse(setting, (): CodemodeCliTurns => 'measured')),
  )

/**
 * One `agent.external` run: spawn the CLI in the thread's workspace on the pending messages, journal the turn as one
 * activity, post its text/tool messages as the external agent, record reported usage, and store its session id.
 */
export const externalTurnBody = (deps: TurnDeps) => (input: ExternalTurnInput) =>
  Effect.gen(function* () {
    const kernel = yield* Kernel
    const scope = yield* RunScope
    const runId = scope.runId
    const as: Invocation = {
      participant: { id: participantIdOf(input.agent), kind: 'agent', onBehalfOf: input.user },
      scope: { thread: input.threadId },
      correlationId: runId,
    }
    const isolation = input.isolation
    const ownerThread = yield* kernel.invoke(threadsGet, { thread: input.threadId }).pipe(withInvocation(as), Effect.option)
    const temporary = Option.exists(ownerThread, found => found.temporary === true)
    if (isolation !== undefined && deps.protocol.isolated === undefined)
      return yield* new ExternalAgentFailure({
        message: `${deps.protocol.id} cannot run a turn apart from the skills and instructions of its profile, so this turn was not started`,
        hint: 'Run it on an account whose CLI can: Claude Code, Codex or OpenCode.',
      })
    /**
     * The model this turn runs, frozen when it was claimed: the caller's explicit choice, else the thread's own setting,
     * else the model this runtime's profile configures. A CLI takes one id of its own provider, so another provider's
     * model is a refusal with the way out, never a silent fallback to something the thread did not ask for.
     */
    const asked = input.model ?? input.selectedModel
    const cli = asked === undefined ? Option.none<string>() : cliModel(input.agent, asked)
    if (asked !== undefined && Option.isNone(cli))
      return yield* new ExternalAgentFailure({
        message: `${input.agent} cannot run ${asked}: it is another provider's model id`,
        hint: `Run it on the agent CLI its id names: notre ops run agent.run '{"threadId":"${input.threadId}","agent":"${asked.split('/', 1)[0] ?? ''}","model":"${asked}","wait":true}', or pick a ${input.agent} model (notre models list shows the ones this installation can reach).`,
      })
    if (asked !== undefined && deps.protocol.takesModel === false)
      return yield* new ExternalAgentFailure({
        message: `${deps.protocol.id} has no way to take a model, so the turn cannot run ${asked}`,
        hint: `Clear the model for this turn (agent.run without \`model\`), or run the model on an agent CLI whose CLI takes one (notre models list names them).`,
      })
    /**
     * The alias this turn runs. An explicit request wins; else the alias the session was opened with, because a CLI that
     * refuses `--model` on a resume (Vibe) keeps running that one; else what this runtime's profile configures. Naming
     * the session's alias keeps the turn's messages, its usage and its next marker on the model that really answered.
     */
    // `let`: a turn that names no model on a provider whose list is set runs one the list keeps, and the lease answers it
    // (below). The CLI's `--model`, the session marker and the usage rows all read it, so what ran is always nameable.
    let runModel = (asked === undefined ? (input.sessionModel ?? deps.model) : Option.getOrUndefined(cli)) ?? null
    const codemodeLoaded = Option.isSome(yield* Effect.option(kernel.operation(codemodeRunId)))
    /** The one-tool code mode for this runtime, model and thread setting, when the turn reaches its gateway locally. */
    const codeModeFor = (local: boolean, model: string | null) =>
      deps.mcpGateway !== undefined && codemodeLoaded && measuredCodemodeTurn({ runtime: deps.protocol.id, model })
        ? cliTurns(input.threadId).pipe(
            Effect.map(setting =>
              codemodeTurnFor({
                runtime: deps.protocol.id,
                model,
                setting,
                loaded: codemodeLoaded,
                local,
                isolated: isolation !== undefined,
                gateway: deps.mcpGateway !== undefined,
              }),
            ),
          )
        : Effect.succeed(false)
    // Also what the prompt texts read before a lease answers the final model; the attempt decides the gateway's list.
    const codeModeHint = yield* codeModeFor(true, runModel)
    // Only what the prompt reads: a turn's closures outlive it in a warm session's registration, and a whole thread held
    // there per turn grew the serve by hundreds of MB.
    // The agent's own messages since then are its last turn, tool results whole, and no prompt holds them.
    const othersSince = (after: number) =>
      ExternalThreadHistory.since({
        threadId: input.threadId,
        after,
        notBy: input.agent,
        why: 'a new CLI session is told what the thread said since its last one',
      }).pipe(Effect.flatMap(messages => ExternalThreadHistory.withTexts(messages, readArtifactText(as))))
    /**
     * Where this turn's own part of the thread starts. A wake keeps the range of the turn it came from, whose prompt was
     * answered long ago, and sends its CLI none of it: 741 of 1,896 turns were wakes, and walked 60 % of the messages turns
     * walked (2026-12-25). What is steered into it and what it posts come after it was claimed.
     */
    const from = input.wake?.from ?? input.after
    const history = yield* othersSince(from)
    /** What others wrote since the prompt the turn answers: read again only by a wake, for the few cases that look that far back. */
    const wholeRange = from === input.after ? Effect.succeed(history) : othersSince(input.after)
    const liveHistory = yield* liveGoalRounds(history)
    const range = { after: input.after, through: input.through, agent: input.agent }
    let prompt = ExternalThreadHistory.promptOf(liveHistory, { ...range, codeMode: codeModeHint })
    /** The pictures this CLI receives itself; a text-only CLI is told about each one in the prompt instead. */
    const pictures = deps.protocol.images === true ? ExternalThreadHistory.imagesOf(liveHistory, range) : []
    if (input.wake === undefined && prompt.trim() === '')
      return yield* new ExternalAgentFailure({
        message: `no pending messages for ${input.agent} on thread ${input.threadId}`,
        hint: 'Post a message with messages.send, then call agent.run.',
      })
    /**
     * A CLI gets no agent-loop context injection, and a goal only reached the native loop's turns: the brief opens every
     * turn, so a mail, a wake, a sweep or a person's message all carry the goal the thread is meant to be working on.
     */
    const goals = isolation === undefined ? yield* goalsBrief(input.threadId, as) : null
    if (goals !== null) prompt = `${goals}\n\n${prompt}`
    // As the agent, in the thread: a per-thread workspace plugin resolves this thread's directory, not the project's. A
    // plain chat has no folder, and its workspace refuses to name one; its CLI runs in the chat's own empty directory.
    const chatDirectory = yield* plainChatDirectory(deps, input.threadId, as)
    const root = chatDirectory === undefined ? yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(as)) : { root: chatDirectory }
    /**
     * The folders a person added to NOTREcode, which this CLI may reach beside the thread's own working folder: a CLI's
     * tools start confined to the directory it runs in, so a restricted thread could not even read a sibling project the
     * person added, and an agent had to be handed every file by hand (a file written in one project could not be read,
     * copied or shown from a thread in another). The person's own list decides — a folder never added to NOTREcode is
     * not handed over — and the thread's own root is left out, because the CLI already starts in it. A worker run gets
     * none of them: those paths live on this machine.
     */
    const projectDirectories =
      isolation === undefined
        ? yield* kernel.invoke(projectsList, { images: false }).pipe(
            withInvocation(as),
            Effect.map(listed => listed.projects.filter(project => project.path !== root.root).map(project => project.path)),
            Effect.orElseSucceed(() => []),
          )
        : []
    // Only a full-access thread lets the CLI pass its own auto-approve flag. Without the approvals plugin nothing is
    // approved, so a turn that needs a tool is refused instead of running unasked.
    const approvalsLoaded = Option.isSome(yield* Effect.option(kernel.operation(approvalsGetMode.id)))
    // The thread's own mode stands. A project's and a parent thread's count too, and never let a CLI do more unasked than the installation does:
    // asked without a thread and a project, the answer is the installation's.
    const threadMode = approvalsLoaded
      ? yield* Effect.gen(function* () {
          const project = input.project === undefined ? {} : { project: input.project }
          const set = yield* kernel.invoke(approvalsGetMode, { ...project, thread: input.threadId }).pipe(withInvocation(as))
          const installed =
            set.source === 'project' || set.source === 'parent' ? yield* kernel.invoke(approvalsGetMode, {}).pipe(withInvocation({ ...as, scope: {} })) : set

          return ApprovalModes.stricter(installed.mode, set.mode)
        })
      : 'restricted'
    /** The thread, or one above it, only reads, whatever its permission mode says, or it is in plan mode; an isolated turn without tools has nothing to write with. */
    const hold = yield* OnlyReads.holdOf(input.threadId, lockedThreads)
    const held = isolation !== 'no-tools' && hold.state !== 'free'
    const writes = isolation !== 'no-tools' && !held
    /**
     * The tool list the thread's agent preset holds this turn to, read fresh for every turn (a wake or a resume
     * included): the thread's own preset counts, never a parent's, and the profile's named preset applies only where the
     * thread chose none. A resolve that fails fails the turn before anything starts; a turn an earlier drive started
     * already (a restart cut that drive) is followed to its end first, and only a new CLI start is refused (`dispatch`).
     */
    const resolvedPreset = yield* resolveTurnPreset({ threadId: input.threadId, agentPreset: input.agentPreset }).pipe(Effect.result)
    const presetFailure = resolvedPreset._tag === 'Failure' ? resolvedPreset.failure : undefined
    if (presetFailure !== undefined) {
      const record = input.wake === undefined ? yield* kernel.invoke(runsRecord, { runId }).pipe(withInvocation(as), Effect.option) : Option.none()
      if (!Option.exists(record, each => each.entries.some(entry => entry.name === launchStep || entry.name === warmStep))) return yield* presetFailure
    }
    /**
     * A failure that says `delivery uncertain` also names a missing preset, so both reach the caller. The uncertainty stays,
     * because the message may have been acted on; the preset's hint is the one to follow, since asking again is refused
     * until the preset is repaired.
     */
    const alsoPreset = (failure: ExternalAgentFailure): ExternalAgentFailure => {
      if (presetFailure === undefined || !failure.message.includes(deliveryUncertain)) return failure
      return new ExternalAgentFailure({
        message: `${failure.message}. Also, ${presetFailure.message}, so no new CLI starts for this thread until that is repaired`,
        hint: presetFailure.hint ?? failure.hint,
      })
    }
    const preset = resolvedPreset._tag === 'Success' ? resolvedPreset.success : undefined
    const toolList = isolation === 'no-tools' || preset === undefined ? undefined : heldToolList(preset)
    const presetSignature = warmSessionSignature({ toolList, agentPreset: input.agentPreset })
    // Told at once: a lock set from here on comes too late for this turn, and nothing is journaled before its dispatch.
    // A held drive says so only at its dispatch: until then it may re-attach to a CLI that started before the lock.
    if (writes) deps.driving?.({ runId, writes })
    // An isolated turn takes no mode from its thread or the installation: it edits its own directory, or nothing, and asks nobody.
    const isolatedMode = isolation === 'workspace' ? 'auto-edit' : 'restricted'
    const mode = isolation === undefined ? threadMode : isolatedMode
    const fullAccess = mode !== 'restricted' && isFullAccess(mode)
    /**
     * The mode this turn hands the CLI, `null` when nothing named one: the one thing that tells a permission ask nobody
     * answers whether the thread lets the call run unasked (`full-access`) or must refuse it and say nobody was asked.
     */
    const approvalMode = mode === 'restricted' ? null : mode
    /**
     * The policy this turn starts its CLI under, journaled once before the process exists, under a key a reader can find:
     * a subscription turn cannot park a guarded action, so the mode that asks runs read-only, and `auto-edit` writes inside
     * the workspace only and refuses the rest. It is a `Progress` entry rather than a warning because a person never reads
     * the server log (quality-web-real finding 3). It is recorded settled: a fact, not a call the hung-call watchdog waits on.
     */
    if (!fullAccess) yield* scope.progress({ key: approvalPolicyProgressKey, label: approvalPolicyLabel(mode), phase: 'succeeded' })
    /** The card points at the call's row (its command or diff), as the agent loop's own approvals do. */
    const announceApproval = (callId: string, reason: string) =>
      Effect.flatMap(Ref.get(step), current => deps.publish({ _tag: 'ApprovalNeeded', runId, threadId: input.threadId, step: current + 1, callId, reason }))
    /**
     * A CLI that can ask mid-turn (the Codex app-server) asks the person on this run's own permission request card, live: its process
     * waits for the answer, which is journaled under the call and its digest, so a replay of the same call never asks
     * twice. A cancel while it waits answers no.
     */
    const askMissed =
      !approvalsLoaded || isolation !== undefined
        ? undefined
        : (request: PermissionRequest) =>
            Effect.gen(function* () {
              const asked = {
                tool: request.tool,
                input: request.input,
                cwd: root.root,
                agent: input.agent,
                account: (yield* Ref.get(currentAccount)) ?? input.execution?.account ?? input.account ?? input.sessionAccount ?? null,
              }
              const reason = askedReason({ agent: input.agent, request, root: root.root })
              const rememberKey = [input.threadId, input.agent, request.tool, input.user.id].join('\u0000')
              // "Allow for this thread" is a stored row: a server that took this thread over still honours it (R7).
              if ((yield* deps.remembered.find(rememberKey)) !== undefined) return true
              const decision = yield* Effect.andThen(
                announceApproval(request.callId, reason),
                awaitApproval(reason, {
                  key: `cli:${request.callId}:${approvalDigest(asked).slice(0, 12)}`,
                  request: { ...asked, callId: request.callId },
                  live: true,
                  // The CLI that asked died (its keeper was killed): the card is withdrawn instead of waiting for an answer that
                  // can reach nobody, and the turn reports the cut.
                  settledElsewhere:
                    request.gone === undefined
                      ? undefined
                      : Effect.as(request.gone, {
                          by: 'agent-runtimes',
                          rejected: `the ${input.agent} CLI that asked ended before anyone answered, so no answer can reach it`,
                        }),
                }),
              ).pipe(
                Effect.provideService(RunScope, scope),
                Effect.catch(() => Effect.succeed(undefined)),
              )
              if (decision?._tag !== 'Approved') return false
              if (decision.remember === 'thread') yield* deps.remembered.keep(rememberKey, decision.by)

              return true
            })
    /**
     * A NOTREcode call this turn's CLI made over MCP, which a guard says needs a person: asked on this run's own card, with
     * the call as the server decoded it. The yes mints a grant for that call with that input, never one for the thread.
     */
    const { approvals } = deps
    const ahead = callsAhead()
    const askCall =
      approvals === undefined || !approvalsLoaded || isolation !== undefined
        ? undefined
        : {
            listen: CardApprovals.listen(input.threadId),
            ask: (id: string, gone?: Effect.Effect<void>) =>
              Effect.gen(function* () {
                const at = { threadId: input.threadId, id }
                const call = CardApprovals.find(at)
                if (call === undefined) return undefined
                const asked = {
                  tool: call.operationId,
                  input: call.change === undefined ? call.shown : ServerCalls.historyInput(call.operationId, call.shown),
                  cwd: root.root,
                  agent: input.agent,
                  account: (yield* Ref.get(currentAccount)) ?? input.execution?.account ?? input.account ?? input.sessionAccount ?? null,
                }
                const { change } = call
                if (change !== undefined && (yield* ChangeAsks.refusal({ refusals: deps.remembered, threadId: input.threadId, change })) !== undefined)
                  return false
                const grantBy = (by: string) =>
                  CardApprovals.settle({ ...at, grant: approvals.issue({ operationId: call.operationId, input: call.input, change, by, person: true }) })
                const wrote = { operation: call.operationId, input: call.shown }
                const earlier = change === undefined ? ahead.take(wrote) : undefined
                if (earlier !== undefined) {
                  if (earlier.by === null) return false
                  yield* grantBy(earlier.by)

                  return true
                }
                const group = change === undefined ? yield* ahead.together(wrote, approvalMode ?? undefined) : undefined
                const later = group?.later ?? []
                const callId = group?.callId ?? id
                const reason = parkedCallReason({ agent: input.agent, call, later })
                const decision = yield* Effect.andThen(
                  announceApproval(callId, reason),
                  awaitApproval(reason, {
                    key: `call:${id}`,
                    request: { ...asked, callId, once: true, change, alike: later },
                    live: true,
                    settledElsewhere:
                      gone === undefined
                        ? undefined
                        : Effect.as(gone, {
                            by: 'agent-runtimes',
                            rejected: `the ${input.agent} CLI that asked ended before anyone answered, so no answer can reach it`,
                          }),
                  }),
                ).pipe(
                  Effect.provideService(RunScope, scope),
                  Effect.catch(() => Effect.succeed(undefined)),
                )
                if (change !== undefined && decision?._tag === 'Rejected' && decision.by !== WaitRequests.lapsed.by && decision.by !== 'agent-runtimes')
                  yield* ChangeAsks.refused({ refusals: deps.remembered, threadId: input.threadId, change })
                ahead.answer(later, decision?._tag === 'Approved' ? decision.by : null)
                if (decision?._tag !== 'Approved') return false
                yield* grantBy(decision.by)

                return true
              }).pipe(Effect.provideService(Kernel, kernel)),
          }
    /** A full-access thread lets a call run unasked; only a request no turn was there to answer still asks (`askMissed`). */
    const askPermission = fullAccess ? undefined : askMissed
    /** Whether this CLI can ask that person mid-turn: a permission prompt, an app-server, or Codex's app-server under a mode that asks. */
    const asks =
      askPermission !== undefined &&
      (deps.protocol.permissionPrompt !== undefined || deps.protocol.promptOnSession === true || deps.protocol.id === codexProtocolId)
    /**
     * A question the CLI asks mid-turn (Codex's `request_user_input`, an MCP server's one-field form) is a notrecode question
     * on this thread, and while it is open the run waits on its own permission request card, live, like a call the CLI asks
     * about: the run shows `waitingApproval` ("needs you") and goes back to `running` once the question is answered,
     * which approves that wait. Deciding the card instead withdraws the question and the CLI gets an empty answer.
     * Without the questions plugin nothing answers, and the CLI gets an empty answer instead of waiting.
     */
    const questionsLoaded = Option.isSome(yield* Effect.option(kernel.operation(questionsAsk.id)))
    const questionWaits = yield* Ref.make(0)
    const unanswered: CliAnswer = { selected: [], custom: null }
    // Mid-turn CLI replies have text fields only. Use the same text expansion and attachment references as a text-only turn.
    const cliReply = (entry: CliAnswer & { readonly attachments?: ReadonlyArray<Extract<MessagePart, { readonly _tag: 'AttachmentRef' }>> }) =>
      ExternalThreadHistory.withAttachmentTexts(entry.attachments ?? [], readArtifactText(as)).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.map((parts): CliAnswer => {
          const lines = parts.flatMap(part =>
            part._tag === 'Text' ? [part.text] : part._tag === 'AttachmentRef' ? [ExternalThreadHistory.attachmentLine(part, false)] : [],
          )
          return {
            selected: entry.selected,
            custom: lines.length === 0 ? entry.custom : [...(entry.custom === null ? [] : [entry.custom]), ...lines].join('\n'),
          }
        }),
      )
    const askQuestion =
      questionsLoaded && isolation === undefined
        ? (questions: ReadonlyArray<CliQuestion>, callId?: string, gone?: Effect.Effect<void>) =>
            Effect.gen(function* () {
              const single = questions.length === 1
              const specs = questions.map(question => ({
                // One question keeps the asker's name in the prompt the card and inbox show; a batch carries headers.
                question: single ? `${input.agent} asks: ${question.question}` : question.question,
                ...(question.header === undefined ? {} : { header: question.header }),
                options: question.options,
                ...(question.multiSelect === true ? { multiSelect: true } : {}),
                allowCustom: question.allowCustom,
                ...(question.preview === undefined ? {} : { preview: question.preview }),
              }))
              const asked = specs[0]?.question ?? `${input.agent} asks: question`
              const blank = questions.map((): CliAnswer => unanswered)
              const answer = yield* Deferred.make<ReadonlyArray<CliAnswer>>()
              const stored = yield* Deferred.make<void>()
              const storedQuestions = yield* Ref.make<ReadonlyArray<{ readonly id: string }>>([])
              const asking = yield* kernel.invoke(questionsAsk, { questions: specs, threadId: input.threadId }).pipe(
                Effect.provideService(QuestionStored, question =>
                  Ref.updateAndGet(storedQuestions, rows => [...rows, { id: question.id }]).pipe(
                    Effect.flatMap(rows => (rows.length < specs.length ? Effect.void : Deferred.succeed(stored, undefined))),
                  ),
                ),
                Effect.provideService(AskedOnRunCard, true),
                Effect.provideService(AskedForCall, callId),
                Effect.provideService(AskedHavingRead, input.through),
                withInvocation(as),
                Effect.flatMap(outcome => {
                  // A wholly withdrawn ask reads as no answer (the person skipped it); in a partly answered batch the rest are named.
                  const given = outcome.answers.some(entry => entry.status === 'answered')
                  return Effect.forEach(outcome.answers, entry =>
                    entry.status === 'withdrawn' ? Effect.succeed(given ? { selected: [], custom: null, withdrawn: true } : unanswered) : cliReply(entry),
                  )
                }),
                Effect.catch(() => Effect.succeed(blank)),
                Effect.flatMap(answered => Deferred.succeed(answer, answered)),
                Effect.forkChild,
              )
              // Park only once every question of the ask is stored: the card reads them as soon as the run waits, and reads them
              // once. Parked on the first, a card decided at once gave the later ones an empty answer instead of `withdrawn`.
              yield* Effect.raceFirst(Fiber.await(asking), Deferred.await(stored))
              const request = {
                tool: cliQuestionTool,
                input: { question: asked, options: (questions[0]?.options ?? []).map(option => option.label) },
                cwd: root.root,
                agent: input.agent,
                account: (yield* Ref.get(currentAccount)) ?? input.execution?.account ?? input.account ?? input.sessionAccount ?? null,
              }
              const wait = yield* Ref.updateAndGet(questionWaits, count => count + 1)
              // Skip approves the wait: the person decided the question, so its older identical asks go with it.
              const { skipped, undecided } = yield* awaitApproval(asked, {
                key: `cli-question:${wait}:${approvalDigest(request).slice(0, 12)}`,
                request,
                live: true,
                // A CLI that died takes its question with it: the wait ends unanswered, and the question is withdrawn below.
                settledElsewhere: Effect.raceFirst(
                  Effect.as(Deferred.await(answer), { by: 'question' }),
                  gone === undefined
                    ? Effect.never
                    : Effect.as(gone, {
                        by: 'agent-runtimes',
                        rejected: `the ${input.agent} CLI that asked ended before anyone answered, so no answer can reach it`,
                      }),
                ),
              }).pipe(
                Effect.provideService(RunScope, scope),
                Effect.map(decision => ({ skipped: decision._tag === 'Approved', undecided: false })),
                Effect.orElseSucceed(() => ({ skipped: false, undecided: true })),
              )
              const answered = yield* Deferred.poll(answer)
              if (Option.isSome(answered)) return yield* answered.value
              yield* Fiber.interrupt(asking)
              // Nobody decided: the turn was stopped, and the question stays open for an answer that starts the next turn.
              if (undecided) return blank
              const open = yield* kernel.invoke(questionsList, { threadId: input.threadId }).pipe(
                withInvocation(as),
                Effect.orElseSucceed(() => []),
              )
              // A withdrawal closes one question, so every open question of this ask is withdrawn.
              for (const left of open.filter(row => specs.some(spec => spec.question === row.question)))
                yield* kernel.invoke(questionsWithdraw, { id: left.id, skipped }).pipe(withInvocation(as), Effect.ignore)
              // What was already answered stands: the rest read as withdrawn, never as an empty answer that hides the answer given.
              const rows = yield* kernel.invoke(questionsList, { threadId: input.threadId, status: 'all' }).pipe(
                withInvocation(as),
                Effect.orElseSucceed(() => []),
              )
              const storedIds = yield* Ref.get(storedQuestions)

              const byId = new Map(rows.map(row => [row.id, row] as const))
              const settled: ReadonlyArray<CliAnswer> = yield* Effect.forEach(storedIds, storedRow =>
                Effect.gen(function* () {
                  const row = byId.get(storedRow.id)
                  if (row?.status === 'answered') return yield* cliReply(row.answer ?? unanswered)
                  if (row?.status === 'skipped') return { selected: [], custom: null }
                  if (row === undefined) return { selected: [], custom: null, withdrawn: true }

                  return { selected: [], custom: null, withdrawn: row.status === 'withdrawn' }
                }),
              )
              const given = settled.some(entry => entry.selected.length > 0 || entry.custom !== null)

              return specs.map((_, index) => {
                const entry = settled[index] ?? unanswered
                // A wholly withdrawn ask reads as no answer; in a partly answered batch the rest are named `withdrawn`.
                return given ? entry : entry.withdrawn === true ? unanswered : entry
              })
            })
        : undefined
    const sessionId = yield* Ref.make<string | null>(input.sessionId)
    // The thread's latest marker, read at every turn start: a session it names keeps what it says (its documents, window
    // and cap), and the session and account it names are the ones this turn starts on, over what the input says (a wake
    // of a session carried to another account is still on the account its marker names).
    const kept: KeptSession | null = yield* ExternalThreadHistory.latestSession({ threadId: input.threadId, read: [], agent: input.agent })
    const starting = SessionKept.startOf({ kept, sessionId: input.sessionId ?? null, sessionAccount: input.sessionAccount ?? null })
    /**
     * The session and account the turn last marked (its input's, until a marker is written): a change of either is marked again.
     * A turn that opens a new CLI session (a freshness cause) has marked none yet: the session it starts is not the stored one,
     * even when the CLI names it the same, so its first session line writes its own marker. A wake carries the input of the
     * turn that armed it, freshness cause included, but it goes on with the session its marker names: it marks what that is.
     */
    const opensFresh = input.freshCause !== undefined && input.wake === undefined
    const markedSession = yield* Ref.make<string | null>(opensFresh ? null : starting.session)
    const markedAccount = yield* Ref.make<string | null>(opensFresh ? null : starting.account)
    /**
     * The window a trial gave a session: the stored one's own, or the one drawn for a session this turn opens. The turn's
     * input holds both, so a resume, a wake and a replay after a restart all read the same one.
     */
    // The output cap a session keeps: the one it was opened with (its marker), a new session's is the one drawn for it.
    // SAFETY: a fresh record has no cap yet; `undefined` is the value a session that is not opened in this turn keeps.
    // A session that neither the input nor a marker names was opened by an earlier drive of this run: the run's input holds its value.
    const opened = {
      cap: undefined as number | undefined,
      skillNames: (input.sessionId ?? null) === null ? input.skillNamesOnly : input.sessionSkillNamesOnly,
    }
    const capOf = (session: string | null) =>
      SessionKept.capFor({ kept, session, sessionId: input.sessionId ?? null, sessionCap: input.sessionOutputCap, opened: opened.cap })
    /**
     * Whether a launch lists the claude.ai skills by name: the thread's value for a session this turn opens, else the value
     * the session was opened with (its marker). Changing it on an existing session would write its whole prompt cache again.
     */
    const skillNamesFor = (resumed: string | null) => {
      const opening = resumed === null
      if (opening) opened.skillNames = input.skillNamesOnly
      return skillNamesOnlyFor({
        opening,
        asked: input.skillNamesOnly,
        kept: SessionKept.skillNamesFor({
          kept,
          session: resumed,
          sessionId: input.sessionId ?? null,
          sessionSkillNamesOnly: input.sessionSkillNamesOnly,
          opened: opened.skillNames,
        }),
      })
    }
    /**
     * The output cap one launch runs with, decided per session: the thread's own value; else the cap the session kept (its
     * marker); else, for a session this turn opens (`resumed` null), the one drawn from `claudeOutputCapTrial`; else the
     * installation's; off by default. The cap a new session opened with is kept for the turn's later attempts. A launch
     * gets the folder of full texts only when `folderAllowed`: the thread's own folder, made before the CLI starts.
     */
    const outputCapFor = (resumed: string | null, folderAllowed: boolean) =>
      Effect.gen(function* () {
        const trial = input.outputCapTrial !== undefined
        // Only a session this turn opens draws, and only the marker keeps a drawn value: never the installation's.
        const drawn =
          resumed === null && input.outputCap === undefined && input.outputCapTrial !== undefined
            ? yield* OutputCapTrials.draw(input.outputCapTrial)
            : undefined
        if (resumed === null) opened.cap = drawn
        const stored = resumed === null ? undefined : capOf(resumed)
        const cap = launchOutputCap({ thread: input.outputCap, trial, stored, drawn, installation: input.installationOutputCap })
        if (cap === 0 || !folderAllowed || deps.keeperHome === null) return { cap, folder: undefined }
        const folder = deps.path.join(deps.keeperHome, 'output-cap', input.threadId)
        yield* deps.fileSystem.makeDirectory(folder, { recursive: true, mode: 0o700 })

        return { cap, folder }
      })
    const windowOf = (session: string | null) => {
      if (session !== null && session === input.sessionId) return input.sessionCompactWindow
      const match = SessionKept.keptFor(kept, session)
      return match === null ? input.newCompactWindow : (match.compactWindow ?? undefined)
    }
    const protocolOf = (session: string | null) => {
      const window = windowOf(session)
      const protocol = window === undefined ? deps.protocol : ClaudeCliPolicy.compactingAt(deps.protocol, window)
      return ClaudeCliPolicy.capped(protocol, input.contextCap)
    }
    /**
     * What the session marker stores: the account the session was opened under, and the model it was opened with, which a
     * CLI that refuses `--model` on a resume (Vibe) keeps running. A turn that selected no model leaves the key out, so
     * the next turn reads "unknown" and the marker stays the shape a turn without a model always had.
     */
    const markerData = (session: string, account: string | null, instructions: SessionInstructions | null) => {
      const window = windowOf(session)
      const cap = capOf(session)
      return {
        agent: input.agent,
        thread: input.threadId,
        sessionId: session,
        account,
        ...(runModel === null ? {} : { model: runModel }),
        ...(input.reasoningEffort === undefined ? {} : { effort: input.reasoningEffort }),
        ...(instructions === null ? {} : { instructions }),
        ...(window === undefined ? {} : { compactWindow: window }),
        ...(cap === undefined ? {} : { outputCap: cap }),
        ...(skillNamesFor(session) ? { skillNamesOnly: true } : {}),
      }
    }
    /** What the session this attempt runs was told of the documents plugins contribute, and whether its marker says so. */
    const sessionInstructions = yield* Ref.make<{ readonly state: SessionInstructions | null; readonly marked: boolean }>({ state: null, marked: true })
    const model = yield* Ref.make<string | null>(null)
    /**
     * Set when the CLI answered on a model this installation does not allow its account, which a CLI can do on its own
     * (Claude Code's fast mode moves a model that takes no fast mode to one that does). The turn keeps the model it asked
     * for and fails on the switch, so a person's thread never becomes the model nobody picked.
     */
    const modelStop = yield* Ref.make<string | null>(null)
    const failure = yield* Ref.make<string | null>(null)
    const failureCause = yield* Ref.make<string | null>(null)
    // Whether the stored failure is one the CLI may recover from (`Failure.recoverable`): only then a `Completed` takes it back.
    const failureRecoverable = yield* Ref.make(false)
    // The CLI's own context at its latest main-session request, stamped on the steps that follow it.
    const context = yield* Ref.make<Omit<Extract<ExternalEvent, { readonly _tag: 'Context' }>, '_tag' | 'call'> | null>(null)
    /** What the CLI wrote since that request, its subagents' output included; null until a result says. The next prompt holds the answer. */
    const answered = yield* Ref.make<number | null>(null)
    /** The size the session's next request finds, for the keep-warm call; undefined unless both parts were reported. */
    const sessionSize = Effect.gen(function* () {
      const size = yield* Ref.get(context)
      const answer = yield* Ref.get(answered)

      return size === null || answer === null ? undefined : size.tokens + answer
    })
    /** Reads that size where `codex exec` leaves it: its stream has none, the session's file does. Null for any other CLI. */
    let codexSizes: ReturnType<typeof CodexRollout.sizes> | null = null
    /** What caused the cache misses of the requests since the last usage row. */
    const misses = new CacheMissTally()
    /** Whether this wake turn already posted what started it (`turnTriggerPartKind`). */
    const triggered = yield* Ref.make(false)
    /** Whether the CLI waits for a command its agent left running, and how many such waits this turn had. */
    const leftover = yield* Ref.make<{ readonly waiting: boolean; readonly count: number }>({ waiting: false, count: 0 })
    /** The running compaction's progress key, and how many this turn had: each is one entry of the run's journal. */
    const compacting = yield* Ref.make<{ readonly key: string | null; readonly count: number }>({ key: null, count: 0 })
    /** The span of the compaction this drive recorded as started; null when none is open. */
    let compactSpan: Tracer.Span | null = null
    /** Ends that span with how it went, and says whether there was one. `unfinished`: the turn ended before the CLI said. */
    const endCompactSpan = (outcome: 'succeeded' | 'failed' | 'unfinished') =>
      Effect.map(Clock.currentTimeNanos, now => {
        if (compactSpan === null) return false
        compactSpan.attribute('compact.outcome', outcome)
        compactSpan.end(now, Exit.void)
        compactSpan = null

        return true
      })
    /**
     * The running totals the CLI last reported (`Usage.ledger`): its process's, from zero each process, and its session's,
     * from what the thread kept for the session this attempt resumes.
     */
    const noSpend: ExternalSpent = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, cacheWriteTokens: 0, costMicros: 0 }
    const processSpent = yield* Ref.make(noSpend)
    const sessionSpent = yield* Ref.make(noSpend)
    /** The running totals of the turn's last report: what a resume of its session restores, so a ping takes them off. */
    const lastReported = yield* Ref.make(noSpend)
    /**
     * When the span the next usage row covers began, and when its first part streamed: the row's duration and time to
     * first token. `started` is null once replayed lines (an earlier server's) fell in the span, whose start is unknown.
     */
    const spanTiming = yield* Ref.make<{ readonly started: number | null; readonly firstPartAt: number | null }>({
      started: yield* Clock.currentTimeMillis,
      firstPartAt: null,
    })
    /** The time the model worked for the next usage row, tools left out: what the row's speed divides by. */
    const modelTime = new ModelTime({ startedAt: yield* Clock.currentTimeMillis, total: input.sessionSpent?.modelTime })
    const toolCalls = yield* Ref.make(0)
    /** Content messages posted (not session markers): a refused account is retried only before any. */
    const produced = yield* Ref.make(0)
    const currentAccount = yield* Ref.make<string | null>(null)
    /** This turn runs on `account` from now: what it spends, asks and shows (the run list) names it. */
    const runOn = (account: string | null) => Effect.andThen(Ref.set(currentAccount, account), account === null ? Effect.void : scope.runsOn(account))
    /** The worker the leased profile lives on, `local` for this machine: the receipt's machine. */
    const currentHost = yield* Ref.make('local')
    const accountsLoaded = Option.isSome(yield* Effect.option(kernel.operation(agentExternalAccount.id)))
    const rateLimitsLoaded = Option.isSome(yield* Effect.option(kernel.operation(agentExternalRateLimits.id)))
    const planChecked = Option.isSome(yield* Effect.option(kernel.operation(agentExternalPlanCheck.id)))
    /** Whether an account plugin says which models this installation allows: without one, every reported model stands. */
    const modelsAllowed = Option.isSome(yield* Effect.option(kernel.operation(agentExternalModelAllowed.id)))
    /** Whether the account has to stop here. Null when nobody can say: losing one answer must not end a turn. */
    const planCheck = (account: string) =>
      Effect.flatMap(Ref.get(model), reported =>
        kernel.invoke(agentExternalPlanCheck, { agent: input.agent, threadId: input.threadId, account, model: reported ?? runModel }),
      ).pipe(
        withInvocation(as),
        Effect.catch(error =>
          Effect.as(Effect.logDebug('agent.external.planCheck did not answer', { agent: input.agent, account, error: String(error) }), null),
        ),
      )
    /** A rate-limit report of the running CLI was recorded: the plan is looked at again at once. */
    let atBoundary: (() => void) | undefined
    let pinNotice: string | undefined
    const limitsReported = yield* Queue.sliding<void>(1)
    /**
     * Runs one CLI and stops it once its account's plan is spent and extra usage is not allowed. The provider would not
     * refuse the turn, it would bill it. A CLI that ended its turn before the stop reached it keeps its answer.
     */
    const insidePlan = <E, R>(run: (register: (started: StartedCli) => void) => Effect.Effect<RanProcess, E, R>): Effect.Effect<RanProcess, E, R> =>
      Effect.gen(function* () {
        const begun = yield* Deferred.make<void>()
        // The latest one: a session whose keeper came back registers again.
        let cli: StartedCli | null = null
        let stop: string | null = null
        const watch = Effect.gen(function* () {
          yield* Deferred.await(begun)
          while (true) {
            // Read each time: a turn that joins a live session moves to that session's account.
            const account = yield* Ref.get(currentAccount)
            if (account === null) return
            const answer = yield* planCheck(account)
            if (answer !== null && answer.stop !== null) {
              if (answer.stop.atStep === true) {
                yield* Effect.callback<void>(resume => {
                  atBoundary = () => resume(Effect.void)
                  return Effect.sync(() => {
                    atBoundary = undefined
                  })
                })
                const checked = yield* planCheck(account)
                if (checked === null || checked.stop === null) continue
                stop = checked.stop.message
              } else stop = answer.stop.message
              yield* Effect.logWarning('stopping a running CLI on a plan check', { agent: input.agent, account })
              if (cli !== null) yield* cli.kill
              return
            }
            yield* Effect.raceFirst(Effect.sleep(answer?.nextCheckMs ?? planRecheckMs), Queue.take(limitsReported))
          }
        })
        const register = (started: StartedCli) => {
          cli = started
          deps.register({ runId, thread: input.threadId, started })
          Deferred.doneUnsafe(begun, Effect.void)
        }
        if (!planChecked) return yield* run(register)
        const exit = yield* Effect.scoped(Effect.andThen(Effect.forkScoped(watch), Effect.exit(run(register))))
        if (stop === null || (Exit.isSuccess(exit) && exit.value.exitCode === 0 && exit.value.signal === null)) return yield* exit
        // Interrupted from outside: the person's cancel says why it ended, not the plan.
        if (Exit.isFailure(exit)) {
          if (Cause.hasInterrupts(exit.cause)) return yield* exit
          return { exitCode: null, signal: 'stopped', unhandledLines: 0, events: 0, stderr: '', planStop: stop }
        }
        const { cut: _cut, ...ended } = exit.value

        return { ...ended, planStop: stop }
      })
    const warmAccount = cacheHolder(input.sessionSpent?.lastCall, {
      model: runModel,
      now: yield* Clock.currentTimeMillis,
      refreshedAt: deps.cacheWarm?.warmer.refreshedAt(input.threadId) ?? null,
    })
    /** The account request for this turn: the model it will ask for, when one is known, so only profiles listing it answer. */
    const accountRequest = (exclude: ReadonlyArray<string>) => {
      const named = { agent: input.agent, threadId: input.threadId, exclude: [...exclude] }
      const request = warmAccount === null ? named : { ...named, warmAccount }
      const modelled = runModel === null ? request : { ...request, model: runModel }
      // The agent's own set of accounts bounds every lease of this turn: the first, a retry's and a warm session's.
      return input.accounts === undefined ? modelled : { ...modelled, accounts: input.accounts }
    }
    /**
     * The account a strict turn proved ready, with the host it proved it on. Null outside strict mode, where the turn
     * leases whatever routing answers; in strict mode every lease names this account instead of a fresh choice.
     */
    let pinned: Extract<QuotaAdmission, { readonly _tag: 'ready' }> | null = null
    /**
     * The executor this turn was bound to, when its start named one: the account and the worker that profile lives on. A
     * bound turn is strict (it proves the account's headroom first), leases that account only, and refuses rather than run
     * another account, another worker or the CLI's ambient login.
     */
    const binding = input.execution
    // A turn that proves an account before it starts, or that was bound to one: its lease must be certified for the login
    // it will really run, never for another of the profile's sign-ins.
    const requiredAccount = binding?.account ?? input.account
    const boundTurn = input.strictQuota === true || requiredAccount !== undefined
    // An account only named to start on is let go once it is excluded: the turn goes on with another one.
    const accountHeld = binding !== undefined || input.accountPickedBy !== undefined
    /** The thread's own account when it refills within minutes: a turn free to change account waits for it. */
    const ownRefill = Effect.suspend(() =>
      requiredAccount === undefined
        ? nearResetOf({
            agent: input.agent,
            threadId: input.threadId,
            model: runModel,
            sessionAccount: input.sessionAccount ?? null,
            accounts: input.accounts,
          }).pipe(Effect.provideService(Kernel, kernel), withInvocation(as))
        : Effect.succeed(null),
    )
    /** Whether a turn refused before any output leaves its message to a follow-up that waits for this account. */
    const waitsFor = (account: string) =>
      Effect.gen(function* () {
        if (account !== input.sessionAccount || isolation !== undefined || (yield* ownRefill) === null) return false

        return yield* deps.followsLimits(input.threadId).pipe(Effect.provideService(Kernel, kernel))
      })
    /**
     * The Vibe login this turn runs, from the same `deps.auth` that builds the CLI environment below. Only a strict or
     * bound Vibe turn carries it: an unbound turn lets the CLI keep its own login, so it has no policy to prove.
     */
    const vibeAuth = deps.protocol.id === vibeProtocolId && boundTurn ? deps.auth : undefined
    /**
     * The account request a lease sends: the model this turn asks for, plus what strict quota adds — the rule itself, and
     * the account the turn proved. A turn without strict quota and without a binding sends exactly the request it always
     * sent.
     */
    const leaseRequest = (exclude: ReadonlyArray<string>) => {
      const request = accountRequest(exclude)
      const heldTo = accountHeld || !exclude.includes(requiredAccount ?? '') ? requiredAccount : undefined
      const policy = vibeAuth === undefined ? {} : { vibeAuth }
      if (heldTo !== undefined) return { ...request, ...policy, strictQuota: true, requiredAccount: heldTo }
      if (input.strictQuota !== true) return pinned === null ? { ...request, ...policy } : { ...request, ...policy, requiredAccount: pinned.account }
      return pinned === null ? { ...request, ...policy, strictQuota: true } : { ...request, ...policy, strictQuota: true, requiredAccount: pinned.account }
    }
    const lease = (exclude: ReadonlyArray<string>): Effect.Effect<ExternalAccountLease, ExternalAccountUnavailable | InvokeError | ExternalAgentFailure> =>
      Effect.gen(function* () {
        if (accountsLoaded) return yield* kernel.invoke(agentExternalAccount, leaseRequest(exclude)).pipe(withInvocation(as))
        if (boundTurn)
          return yield* new ExternalAgentFailure({
            message:
              binding === undefined
                ? `a strict ${input.agent} turn has no account plugin, so it cannot prove an account's quota headroom`
                : `${input.agent} was bound to ${binding.account} on ${binding.workerId}, and no account plugin is loaded, so that account cannot be leased`,
            hint: 'Load the account plugin (`notre plugins enable ai-accounts`), sign an account in (`notre accounts sign-in <account>`), then call agent.run again.',
          })
        if (input.accounts !== undefined)
          return yield* new ExternalAgentFailure({
            message: `this agent runs only as ${input.accounts.ids.join(', ')}, and no account plugin is loaded, so none of them can be leased`,
            hint: 'Load the account plugin (`notre plugins enable ai-accounts`), then call agent.run again.',
          })
        if (deps.requiresAccountPlugin)
          return yield* new ExternalAgentFailure({
            message: `${input.agent} needs an account plugin that answers accounts.list, and none is loaded, so it does not run on the CLI's own sign-in`,
            hint: 'Load the account plugin (`notre plugins enable ai-accounts`), add an account (`notre accounts add`), then call agent.run again.',
          })

        return noAccount
      })

    /** The lease of the account a session of this turn already lives in, or none when it may not run now (spent, disabled). */
    const leaseAgain = (account: string | null) =>
      account === null || !accountsLoaded
        ? lease([])
        : kernel.invoke(agentExternalAccount, { ...leaseRequest([]), requiredAccount: account }).pipe(withInvocation(as))

    /** Why this turn's CLI session is new, in the words the continuation brief opens with. */
    const freshSessionCause = (at: { readonly lost: boolean; readonly to: string | null }) => {
      if (at.lost) return `${deps.binary} could not find the earlier session`
      if (input.freshCause === 'asked') return 'a fresh session was asked for'
      if (input.freshCause === 'copied-thread') return 'this thread is a copy, and the session of the thread it came from stays with that thread'
      if (input.freshCause === 'model-changed') return 'another model or reasoning effort was asked for, which this CLI cannot switch inside a session'
      if (input.sessionId === null) return 'no earlier session could be resumed'
      return `the earlier session ran as ${input.sessionAccount ?? 'the default login'} and could not be carried to ${at.to ?? 'the default login'}`
    }
    const carryLoaded = Option.isSome(yield* Effect.option(kernel.operation(agentExternalSessionCarry.id)))
    /**
     * Whether the thread's session now lives in the profile of `account` too: the account plugin copies it there, so a
     * turn moved to another account (quota, timeout, sign-in, a person's pick) resumes the session instead of starting
     * blank. Any refusal or failure reads as not carried, and the turn starts a fresh session.
     */
    const carrySession = (account: string | null) =>
      input.sessionId === null || !carryLoaded
        ? Effect.succeed(false)
        : kernel
            .invoke(agentExternalSessionCarry, {
              agent: input.agent,
              threadId: input.threadId,
              sessionId: input.sessionId,
              from: input.sessionAccount ?? null,
              to: account,
            })
            .pipe(
              withInvocation(as),
              Effect.tap(result =>
                Effect.logInfo('carried the CLI session to another account', { agent: input.agent, threadId: input.threadId, to: account, ...result }),
              ),
              Effect.map(result => result.carried),
              Effect.catchCause(cause => Effect.as(Effect.logWarning('the CLI session could not be carried to another account', { cause }), false)),
            )

    /** The model the thread last recorded; undefined until the first answer of this turn reads it. */
    const recorded = yield* Ref.make<ModelRef | null | undefined>(undefined)
    /** Which message of this turn the next one is, for the step stamp that names its model. */
    const step = yield* Ref.make(0)
    /** The line a drive resuming this run starts working at again (`lastStoredLine`), until it reaches it. */
    let lastStored: LastStored | null = null
    /**
     * What the CLI last reported on this turn's stream, else the model this turn asked for. A model it switched to that
     * this installation does not allow the account is left out: the thread, its steps and a subagent's route keep the
     * model the turn asked for, and the turn fails on the switch (`modelStop`) instead of answering as the other model.
     */
    const reportedModel = () =>
      Effect.flatMap(Ref.get(modelStop), stopped =>
        stopped === null ? Effect.map(Ref.get(model), reported => reported ?? runModel) : Effect.succeed(runModel),
      )
    /** The model a message answers on: the reported or configured one, else the protocol's default. */
    const modelRefOf = (reported: string | null): ModelRef => ({
      model: reported ?? deps.protocol.defaultModel,
      provider: input.agent,
      effort: input.reasoningEffort ?? null,
    })
    /**
     * The change the CLI's model makes against the thread's, carried by the first message that answers on it: the model
     * the CLI reported, else the one this runtime was configured with, else its default (said so in `detail`).
     */
    const modelChange = Effect.gen(function* () {
      const reported = yield* reportedModel()
      const answering = modelRefOf(reported)
      const known = yield* Ref.get(recorded)
      const from =
        known !== undefined
          ? known
          : yield* ExternalThreadHistory.lastModel(input.threadId).pipe(
              withInvocation(as),
              Effect.provideService(Kernel, kernel),
              Effect.orElseSucceed(() => null),
            )
      // A CLI that named no model (a warm session's wake turn) did not change it: the thread keeps the one on record. Nor
      // did the alias this turn asked for (`opus`) before the CLI reported the model it resolved to (`claude-opus-5-5`):
      // naming the alias first flipped every turn's model to the alias and back (owner 2026-12-11). The effort is this
      // turn's own either way, so another effort is a change on the model on record, not one to the CLI's default.
      const named = yield* Ref.get(model)
      const keepsModel =
        from !== null && from.provider === answering.provider && (reported === null || (named === null && sameModel(from.model, answering.model)))
      const to = keepsModel ? { ...answering, model: from.model } : answering
      yield* Ref.set(recorded, to)
      if (pinNotice !== undefined) {
        const change: ModelChange = { from: from ?? to, to, reason: 'failover', by: null, detail: pinNotice, runId }
        pinNotice = undefined

        return change
      }
      const same = from !== null && from.provider === to.provider && sameModel(from.model, to.model)
      if (same && from.effort === to.effort) return undefined
      if (input.movedFrom !== undefined) {
        // Nobody picked this CLI: the agent's own routes had no room. The line names the account that runs it and why.
        const account = yield* Ref.get(currentAccount)
        const { model: own, why } = input.movedFrom
        const moved: ModelChange = {
          from: from ?? { model: own, provider: own.split('/')[0] ?? own, effort: null },
          to,
          reason: 'failover',
          by: null,
          detail: [account === null ? `runs on ${input.agent}` : `runs on ${account}`, why].filter(words => words !== '').join('; '),
          runId,
        }
        return moved
      }
      const change: ModelChange = {
        from,
        to,
        reason: from === null ? 'initial' : same ? 'effort' : 'selected',
        by: input.user.id,
        detail: reported === null ? `${deps.binary} did not report its model` : null,
        runId,
      }
      if (from !== null) return change
      // The first answer names who handled it (owner round 37): the machine the CLI ran on and the account leased for it.
      const ranOn = yield* Ref.get(currentHost)
      const machine = ranOn === 'local' ? ((yield* (yield* Host).hostname) ?? 'this machine') : ranOn

      return { ...change, via: { machine, account: yield* Ref.get(currentAccount) } }
    })

    /**
     * Each CLI subagent this thread launched, mirrored into a thread of its own linked under this one (owner 2026-12-14: a
     * subagent opens as any other thread, not a panel of its own). The launch call names it; a `SendMessage` resume is
     * that launch at work again, found through the agent id its launch answered with.
     */
    const subagentThreads = new Map<string, string>()
    const startedByLaunch = new Map<string, { readonly name: string | null; readonly model: string | null }>()
    const launches = new SubagentLaunches()
    const shellFailures = new ShellFailures()
    // Read once, the first time a subagent reports: a long thread's whole history is hundreds of MB of decoded parts, and
    // most turns launch no subagent.
    const launchedBefore = yield* Effect.cached(
      ExternalThreadHistory.each({
        threadId: input.threadId,
        why: 'a subagent reports, and the turn looks for the launches and subagent threads before it',
        visit: message => {
          for (const part of message.parts) {
            if (part._tag === 'ToolCall') launches.noteCall(part.callId, part.tool, part.input)
            if (part._tag === 'ToolResult') launches.noteResult(part.callId, part.output)
            if (part._tag === 'Extension' && part.kind === subagentThreadPartKind) {
              const data = SubagentThreads.decode(part.data)
              if (data !== undefined) subagentThreads.set(data.parent, data.threadId)
            }
          }
        },
      }).pipe(Effect.provideService(Kernel, kernel)),
    )
    /**
     * The thread a subagent is mirrored into, made (and linked under this thread) the first time it reports. It records
     * the route the subagent runs on, so its header and composer name this runtime, account and model, not a default.
     */
    const subagentThread = (
      launch: string,
      started: { readonly name: string | null; readonly model: string | null } | null,
      first: ReadonlyArray<MessagePart>,
    ) =>
      Effect.gen(function* () {
        const known = subagentThreads.get(launch)
        if (known !== undefined) return { threadId: known, made: false, named: null }
        const launchInput = launches.inputOf(launch)
        const title = SubagentThreads.title(started?.name ?? SubagentThreads.nameOf(launchInput), ThreadTitles.fromParts(first))
        const skill = started?.name == null ? SubagentThreads.skillOf(launchInput) : null
        const named = skill === null || skill.trim() === '' ? null : title
        const made = yield* kernel.invoke(threadsCreate, SubagentThreads.createInput({ title, project: input.project })).pipe(withInvocation(as))
        yield* kernel.invoke(threadsLink, { threadId: made.id, parentId: input.threadId, kind: 'subagent' }).pipe(withInvocation(as))
        subagentThreads.set(launch, made.id)
        const route = SubagentThreads.routeOf({
          agent: input.agent,
          launch: launchInput,
          started: started?.model ?? null,
          // The model the CLI reported for this turn, as the step stamps (and the parent's subagent rows) name it.
          turnModel: yield* reportedModel(),
          account: (yield* Ref.get(currentAccount)) ?? input.account ?? null,
        })
        if (route !== null)
          yield* Participants.asPartOf('agent-runtimes')(
            kernel.invokeEncoded('config.set', { key: 'agent-loop.modelRoute', value: route, scope: 'thread', thread: made.id }),
          ).pipe(
            withInvocation(as),
            Effect.catchCause(cause => Effect.logWarning("a subagent's thread could not record the model it runs on", { cause })),
          )

        return { threadId: made.id, made: true, named }
      })

    /**
     * Posts one message of the turn. `key` makes it once: a keeper line applied again after a crash, before the keeper
     * received its acknowledgement, finds the message it already posted under that key instead of posting it twice.
     * `once` makes it once for every reader of the session: a wake and a live turn, or two servers, read the same line.
     * Answers whether another run posted it first.
     */
    const post = (parts: ReadonlyArray<MessagePart>, key?: string, once?: string) => {
      const [first, ...rest] = parts
      if (first === undefined) return Effect.succeed(false)
      const nonEmpty: [MessagePart, ...Array<MessagePart>] = [first, ...rest]
      if (key !== undefined)
        return postOnce({ threadId: input.threadId, parts: nonEmpty, key: TurnMessageId.make(runId, key), once, as }).pipe(
          withInvocation(as),
          Effect.provideService(Kernel, kernel),
          Effect.map(posted => posted.correlationId !== TurnMessageId.make(runId, key)),
        )
      return Effect.as(
        kernel.invoke(messagesSend, { thread: input.threadId, parts: nonEmpty }).pipe(AskedAddress.partOf(messagesSend.id, input.threadId), withInvocation(as)),
        false,
      )
    }

    // Check once before account retries. Isolated turns deliberately ignore project instructions.
    if (deps.protocol.id === codexProtocolId && isolation === undefined && chatDirectory === undefined && input.wake === undefined) {
      const info = yield* Effect.option(deps.fileSystem.stat(deps.path.join(root.root, 'AGENTS.md')))
      if (Option.isSome(info) && info.value.type === 'File') {
        const notice = codexProjectDocNotice(input.threadId, Number(info.value.size), deps.projectDocBytes)
        if (notice !== undefined) {
          yield* post(
            [
              { _tag: 'Text', text: notice.text },
              { _tag: 'Extension', kind: unreadNoticeKind, data: { reason: 'codex-project-doc' } },
            ],
            'codex-project-doc',
            notice.once,
          ).pipe(Effect.catchCause(cause => Effect.logWarning('Could not post the AGENTS.md limit notice', { cause: Cause.pretty(cause) })))
        }
      }
    }

    /**
     * Who paid and which project the call belongs to, for the usage row: the lease this attempt ran under, and the
     * thread's project. Either is left out when unknown, so the row groups under "no account" / "no project".
     */
    const attribution = (account: string | null) =>
      temporary || input.project === undefined ? accountOf(account) : { ...accountOf(account), project: input.project }

    const throughGateway = gatewayCalls(deps.mcpGateway?.name)
    /**
     * The calls this drive recorded as started. Another reader of the session may take the line with the result first, so
     * it comes here as a replay: the call still ends in this run's record, or the 30-minute check would fail the run for it.
     */
    const openCalls = new Set<string>()
    /** The calls of the session with no result yet, replayed lines included: it can be cut only where none is left. */
    const unansweredCalls = new Set<string>()
    /**
     * Applies a CLI's events in stream order. `live` false replays lines an earlier server already applied (a re-attached
     * keeper): the turn's state is rebuilt, nothing is posted, published or recorded twice. `key` names the line under a
     * keeper, and each message it posts is keyed from it (`<line>/<n>`), so the line is applied once even across a crash.
     * `position` names it for every reader of the session: what another run posted and counted from it is left at that.
     */
    const applyEvents = (events: ReadonlyArray<ExternalEvent>, live: boolean, key?: string, position?: string) =>
      Effect.gen(function* () {
        const effect = <E, R>(each: Effect.Effect<void, E, R>) => (live ? each : Effect.void)
        if (live && lastStored !== null) {
          // The lines before were not posted again, so what only a post counts (a subagent's thread) is not in the count.
          if (lastStored.step !== null) yield* Ref.set(step, lastStored.step - 1)
          lastStored = null
        }
        let posted = 0
        let usages = 0
        // `kind` tells apart the messages of one line by what they are, not by their count: a marker is posted only by a
        // reader that did not know it yet.
        const postKeyed = (parts: ReadonlyArray<MessagePart>, kind: string) => {
          posted += 1
          return post(parts, key === undefined ? undefined : `${key}/${String(posted)}`, position === undefined ? undefined : `${position}/${kind}`)
        }
        const parts: Array<MessagePart> = []
        let reached: string | null = null
        if (!live) yield* Ref.set(spanTiming, { started: null, firstPartAt: null })
        if (!live) modelTime.lose()
        // Events are applied in stream order: a session marker or usage line must land before the parts on the same line.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const event of events.map(throughGateway)) {
          modelTime.see(event, yield* Clock.currentTimeMillis)
          if (event._tag === 'ToolClock') continue
          // The turn completed after a failure the CLI recovered from: that failure is not the turn's. Not a row, not a wait.
          if (event._tag === 'Completed') {
            if (yield* Ref.get(failureRecoverable)) {
              yield* Ref.set(failure, null)
              yield* Ref.set(failureRecoverable, false)
            }
            continue
          }
          // The CLI repeats its notice while it waits: one start, ended by whatever it says next.
          const left = yield* Ref.get(leftover)
          if (event._tag === 'Leftover' ? !left.waiting : left.waiting) {
            const count = left.waiting ? left.count : left.count + 1
            yield* Ref.set(leftover, { waiting: !left.waiting, count })
            yield* effect(
              scope.progress({
                key: `${leftoverTool}:${String(count)}`,
                label: left.waiting ? null : leftoverTool,
                phase: !left.waiting ? 'started' : event._tag === 'Failure' ? 'failed' : 'succeeded',
              }),
            )
          }
          if (event._tag === 'Leftover') continue
          if (event._tag === 'Session') {
            // A protocol may name its session on every line (opencode does): the marker records a change, not a line.
            const account = yield* Ref.get(currentAccount)
            yield* Ref.set(sessionId, event.sessionId)
            const told = yield* Ref.get(sessionInstructions)
            // A session the thread's latest marker names keeps what that marker says, its documents included.
            const state = SessionKept.keptInstructions({ kept, session: event.sessionId, state: told.state })
            const changed = SessionKept.markerChanged({
              session: event.sessionId,
              account,
              marked: { session: yield* Ref.get(markedSession), account: yield* Ref.get(markedAccount) },
            })
            if (changed || !told.marked)
              yield* effect(
                Effect.asVoid(
                  postKeyed(
                    [{ _tag: 'Extension', kind: sessionMarkerKind, data: markerData(event.sessionId, account, state) }],
                    // What the session was told is this reader's own knowledge: a marker that says more is kept beside.
                    `session/${account ?? ''}/${
                      state === null
                        ? ''
                        : Object.values(state.told)
                            .map(hash => hash.slice(0, 12))
                            .join('+')
                    }`,
                  ),
                ),
              )
            yield* Ref.set(markedSession, event.sessionId)
            yield* Ref.set(markedAccount, account)
            yield* Ref.set(sessionInstructions, { ...told, marked: true })
            continue
          }
          if (event._tag === 'Model') {
            // A CLI names its model on every answer: only a model it had not named yet is asked about.
            const named = yield* Ref.getAndSet(model, event.model)
            // Asked once per new model, and only while nobody refused one yet: a model this installation does not allow
            // the account is never adopted, and the turn ends on it (modelsAllowed is off in a test or an installation
            // whose account plugin registers nothing).
            if (modelsAllowed && named !== event.model && (yield* Ref.get(modelStop)) === null) {
              const account = yield* Ref.get(currentAccount)
              const answer = yield* kernel.invoke(agentExternalModelAllowed, { agent: input.agent, account, model: event.model }).pipe(
                withInvocation(as),
                Effect.catch(() => Effect.succeed(null)),
              )
              if (answer !== null && !answer.allowed) {
                yield* Ref.set(modelStop, answer.message)
                yield* Effect.logWarning('a CLI answered on a model this installation does not allow its account', {
                  agent: input.agent,
                  model: event.model,
                  account,
                })
              }
            }
            continue
          }
          if (event._tag === 'Reached') {
            reached = event.messageId
            continue
          }
          if (event._tag === 'Failure') {
            if (event.cause === true) yield* Ref.set(failureCause, event.message)
            yield* Ref.set(failureRecoverable, event.recoverable === true)
            const cause = yield* Ref.get(failureCause)
            yield* Ref.set(failure, cause === null || event.message.includes(cause) ? event.message : `${cause}. ${event.message}`)
            continue
          }
          if (event._tag === 'Context') {
            const { _tag, call, ...size } = event
            const cap = input.contextCap
            yield* Ref.set(answered, null)
            yield* Ref.set(
              context,
              cap === undefined
                ? size
                : {
                    ...size,
                    window: Math.min(size.window ?? cap, cap),
                    ...(size.compactAt === undefined ? {} : { compactAt: Math.min(size.compactAt, cap) }),
                  },
            )
            if (call !== undefined)
              misses.add(call.id, call.cached, {
                tokens: event.tokens,
                lifetimeMs: call.lifetimeMs,
                at: live ? yield* Clock.currentTimeMillis : null,
                account: yield* Ref.get(currentAccount),
                model: (yield* Ref.get(model)) ?? runModel,
              })
            continue
          }
          // Only a turn the person did not start says what started it, once: a turn they started reads their message.
          if (event._tag === 'Trigger') {
            if (input.wake !== undefined && !(yield* Ref.getAndSet(triggered, true)))
              parts.push({ _tag: 'Extension', kind: turnTriggerPartKind, data: { source: event.source, text: event.text } })
            continue
          }
          // In the run's journal, so a page opened while it lasts shows it too, with the time it really started.
          if (event._tag === 'Compacting') {
            const now = yield* Ref.get(compacting)
            if (event.active === (now.key !== null)) continue
            // A summary that had started and ended without failing took the messages the session had read: the marker empties
            // them, so the next message tells the session the documents again. It keeps the system text, the window and the cap.
            // A status line that is not a summary's end (`requesting`) never gets here.
            if (!event.active) {
              const session = yield* Ref.get(sessionId)
              // A wake launches nothing, so the state of this attempt is null there: the session's documents are the ones its
              // marker keeps (the Session branch reads them the same way), and a summary in a wake empties those.
              const told = (yield* Ref.get(sessionInstructions)).state
              const emptied = SessionKept.afterCompaction({
                state: session === null ? told : SessionKept.keptInstructions({ kept, session, state: told }),
                failed: event.failed === true,
              })
              if (session !== null && emptied !== null) {
                const account = yield* Ref.get(currentAccount)
                yield* Ref.set(sessionInstructions, { state: emptied, marked: true })
                yield* effect(
                  Effect.asVoid(
                    postKeyed(
                      [{ _tag: 'Extension', kind: sessionMarkerKind, data: markerData(session, account, emptied) }],
                      `compacted/${account ?? ''}/${Object.values(emptied.told)
                        .map(hash => hash.slice(0, 12))
                        .join('+')}`,
                    ),
                  ),
                )
              }
            }
            const key = now.key ?? `${compactionTool}:${String(now.count + 1)}`
            yield* Ref.set(compacting, event.active ? { key, count: now.count + 1 } : { ...now, key: null })
            if (event.active) {
              if (!live) continue
              const size = yield* Ref.get(context)
              compactSpan = yield* Effect.makeSpan('context compact', {
                attributes: {
                  runId,
                  agent: input.agent,
                  model: (yield* Ref.get(model)) ?? 'unknown',
                  account: (yield* Ref.get(currentAccount)) ?? 'none',
                  ...(size === null ? {} : { 'context.tokens': size.tokens }),
                },
              })
              yield* scope.progress({ key, label: compactionTool, phase: 'started' })
              continue
            }
            // Another reader of the session may take the end first, so it comes here as a replay: a start this drive
            // recorded still ends in this run's record, as a tool call's does (`openCalls`).
            const phase = event.failed === true ? 'failed' : 'succeeded'
            const recorded = yield* endCompactSpan(phase)
            if (recorded || live) yield* scope.progress({ key, label: null, phase })
            continue
          }
          if (event._tag === 'RateLimits') {
            const account = yield* Ref.get(currentAccount)
            if (account === null || !rateLimitsLoaded || !live) continue
            yield* kernel.invoke(agentExternalRateLimits, { agent: input.agent, threadId: input.threadId, account, windows: event.windows }).pipe(
              withInvocation(as),
              // A quota reading is a routing hint: losing one must not fail the turn.
              Effect.catch(error => Effect.logDebug('agent.external.rateLimits was not recorded', { agent: input.agent, account, error: String(error) })),
            )
            yield* Queue.offer(limitsReported, undefined)
            continue
          }
          if (event._tag === 'Usage') {
            const totals: ExternalSpent = {
              inputTokens: event.inputTokens,
              outputTokens: event.outputTokens,
              cachedTokens: event.cachedTokens,
              cacheWriteTokens: event.cacheWriteTokens ?? 0,
              costMicros: event.costMicros,
            }
            yield* Ref.set(lastReported, totals)
            const current = yield* Ref.get(sessionId)
            // A warm CLI process keeps its cumulative ledger across turns, so its baseline rides with the session's, as
            // a session ledger's does: without it every resumed turn records the whole process total again.
            const warmProcess = event.ledger === 'process' && deps.warmSessions !== null && current !== null
            // A running total counts only what it grew by since the previous one of the same process or session.
            const ledger = event.ledger === 'session' || warmProcess ? sessionSpent : event.ledger === 'process' ? processSpent : undefined
            const spent =
              ledger !== undefined
                ? yield* Ref.modify(ledger, before => {
                    // A warm process restarted with the same session starts from zero: its total fell below the baseline.
                    const base = warmProcess && totals.inputTokens < before.inputTokens ? noSpend : before
                    return [Spend.since(totals, base), totals]
                  })
                : totals
            yield* Ref.update(answered, before => (before ?? 0) + spent.outputTokens)
            const caused = misses.take(Math.max(0, spent.inputTokens - spent.cachedTokens))
            const outputMs = modelTime.take({ time: event.time, outputTokens: spent.outputTokens, at: yield* Clock.currentTimeMillis })
            const lastCall = misses.lastCall
            // The session's new total rides beside its marker, so the next turn resuming it records only its own spend. Its
            // last request rides there too, also for a CLI that reports each turn alone and so has no total to keep.
            const counted = event.ledger === 'session' || warmProcess
            const baseline = counted ? totals : yield* Ref.get(sessionSpent)
            if ((counted || lastCall !== null || modelTime.total !== undefined) && current !== null)
              yield* effect(
                Effect.asVoid(
                  postKeyed(
                    [
                      {
                        _tag: 'Extension',
                        kind: sessionSpentKind,
                        data: {
                          agent: input.agent,
                          sessionId: current,
                          spent: {
                            ...baseline,
                            ...(lastCall === null ? {} : { lastCall }),
                            ...(modelTime.total === undefined ? {} : { modelTime: modelTime.total }),
                          },
                        },
                      },
                    ],
                    `spent/${String(usages)}`,
                  ),
                ),
              )
            usages += 1
            if ((spent.inputTokens === 0 && spent.outputTokens === 0 && spent.costMicros === 0) || !live) continue
            const account = yield* Ref.get(currentAccount)
            const now = yield* Clock.currentTimeMillis
            const timing = yield* Ref.getAndSet(spanTiming, { started: now, firstPartAt: null })
            yield* kernel
              .invoke(usageRecord, {
                provider: event.provider,
                model: event.model ?? (yield* Ref.get(model)) ?? runModel ?? deps.protocol.defaultModel,
                ...(temporary ? {} : { thread: input.threadId }),
                ...attribution(account),
                inputTokens: spent.inputTokens,
                outputTokens: spent.outputTokens,
                cachedTokens: spent.cachedTokens,
                cacheWriteTokens: spent.cacheWriteTokens ?? 0,
                ...(caused === undefined ? {} : { cacheMisses: caused }),
                ...(event.modelCalls === undefined ? {} : { modelCalls: event.modelCalls }),
                costMicros: spent.costMicros,
                measured: true,
                purpose: 'agent',
                // Another reader of the session may have recorded this line's spend already.
                ...(position === undefined ? {} : { once: `${position}/usage/${String(usages)}` }),
                ...(timing.started === null ? {} : { durationMs: Math.max(0, now - timing.started) }),
                ...(outputMs === undefined ? {} : { outputMs }),
                ...(timing.started === null || timing.firstPartAt === null ? {} : { ttftMs: Math.max(0, timing.firstPartAt - timing.started) }),
              })
              .pipe(
                withInvocation(as),
                // The tokens are spent either way; a broken meter must not lose the answer.
                Effect.catch(error =>
                  Effect.andThen(
                    Effect.logWarning('usage.record failed; this external turn is not counted against budgets', { agent: input.agent, error: String(error) }),
                    reportHealth({
                      source: 'usage.record',
                      problem: 'an external agent turn was not recorded, so usage reports and budgets miss it',
                      hint: 'Check that the SQLite database under NOTRECODE_HOME is writable (usage.report shows what was recorded), then retry.',
                      error,
                    }),
                  ),
                ),
              )
            continue
          }
          // The step the message posted below will carry, so the web drops its streamed preview once that message lands.
          const base = { runId, threadId: input.threadId, step: (yield* Ref.get(step)) + 1 }
          if (event._tag === 'ToolCall') {
            unansweredCalls.add(event.callId)
            ahead.wrote(event)
            if (live) openCalls.add(event.callId)
            yield* effect(scope.progress({ key: event.callId, label: event.tool, phase: 'started', ...callBound(event.input) }))
            const shown = ServerCalls.historyInput(event.tool, event.input)
            yield* effect(deps.publish({ _tag: 'ToolCalled', ...base, callId: event.callId, operationId: event.tool, input: shown }))
          }
          if (event._tag === 'ToolResult') {
            const interrupted = isInterruptedOutput(event.output)
            unansweredCalls.delete(event.callId)
            ahead.ended(event.callId)
            if (openCalls.delete(event.callId) || live)
              yield* scope.progress({ key: event.callId, label: null, phase: event.isError && !interrupted ? 'failed' : 'succeeded' })
            yield* effect(
              deps.publish({ _tag: 'ToolFinished', ...base, callId: event.callId, isError: event.isError, ...(interrupted ? { interrupted: true } : {}) }),
            )
          }
          // A live reader (`notre chat`, `-p`) renders text from deltas only: without one the answer never reaches it.
          if (event._tag === 'Text' && event.text.trim() !== '') yield* effect(deps.publish({ _tag: 'TextDelta', ...base, delta: event.text }))
          const part = partOf(event)
          if (part !== undefined) parts.push(part)
          if (part !== undefined && live && (yield* Ref.get(spanTiming)).firstPartAt === null) {
            const at = yield* Clock.currentTimeMillis
            yield* Ref.update(spanTiming, timing => ({ ...timing, firstPartAt: at }))
          }
          if (event._tag === 'ToolCall') launches.noteCall(event.callId, event.tool, event.input)
          if (event._tag === 'ToolResult') launches.noteResult(event.callId, event.output)
          if (event._tag === 'ToolCall') shellFailures.noteCall(event.callId, event.tool)
          const shellFailure = event._tag === 'ToolResult' ? shellFailures.failureOf(event.callId, event.output, event.isError) : undefined
          if (shellFailure !== undefined)
            yield* effect(
              kernel.invokeEncoded('improve.record', { kind: 'failure', key: shellFailure.key, excerpt: shellFailure.label, operationId: 'shell' }).pipe(
                withInvocation(as),
                Effect.asVoid,
                // Self-improve can be disabled, and a count that was not kept must never touch the turn.
                Effect.catch(error => Effect.logDebug('a shell failure was not counted', { key: shellFailure.key, error: String(error) })),
              ),
            )
          if (event._tag === 'ToolCall') yield* Ref.update(toolCalls, count => count + 1)
          // A Bash or Read call that names a saved full text reads a cut result again: one number, no content.
          if (event._tag === 'ToolCall' && (event.tool === 'Bash' || event.tool === 'Read') && deps.keeperHome !== null) {
            const named = fullTextsNamedIn(JSON.stringify(event.input), deps.path.join(deps.keeperHome, 'output-cap'))
            // The counts take the turn's own file system and path: the stream's requirements stay what they were.
            const withFiles = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
              effect.pipe(Effect.provideService(FileSystem.FileSystem, deps.fileSystem), Effect.provideService(Path.Path, deps.path))
            for (const file of named) if (yield* withFiles(markFirstRead(file))) yield* withFiles(countEvent(deps.keeperHome, 'r'))
          }
        }
        // Each subagent's own thread: made the first time it has something to say (this message names it), then given
        // what it did. An event with no part (a start with no task, a background command, an end) opens no thread.
        const mirrored = new Map<string, Array<MessagePart>>()
        if (!live)
          for (const event of events)
            if (event._tag === 'Subagent' && event.activity._tag === 'Started')
              startedByLaunch.set(launches.launchOf(event.parent), { name: event.activity.name, model: event.activity.model })
        if (live)
          // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
          for (const event of events) {
            if (event._tag !== 'Subagent') continue
            yield* launchedBefore.pipe(Effect.catchCause(cause => Effect.logWarning('the subagents this thread launched before could not be read', { cause })))
            const launch = launches.launchOf(event.parent)
            if (event.activity._tag === 'Started') startedByLaunch.set(launch, { name: event.activity.name, model: event.activity.model })
            const own = SubagentThreads.partsOf(event.activity, launches.inputOf(launch))
            if (own.length === 0) continue
            const child = yield* subagentThread(launch, startedByLaunch.get(launch) ?? null, own).pipe(
              Effect.catchCause(cause => Effect.as(Effect.logWarning('a subagent could not get a thread of its own', { cause }), null)),
            )
            if (child === null) continue
            startedByLaunch.delete(launch)
            if (child.made) parts.push({ _tag: 'Extension', kind: subagentThreadPartKind, data: { parent: launch, threadId: child.threadId } })
            const marked =
              child.named === null ? own : [{ _tag: 'Extension', kind: subagentNamedPartKind, data: { title: child.named } } satisfies MessagePart, ...own]
            mirrored.set(child.threadId, [...(mirrored.get(child.threadId) ?? []), ...marked])
          }
        if (parts.length > 0) {
          yield* Ref.update(produced, count => count + 1)
          const change = yield* modelChange
          // Every message names the model it answers on, as the agent loop's steps do: a long thread read from its last
          // page, without the change part far above it, still says which model wrote it.
          if (live) yield* readCodexSize(events)
          const size = yield* Ref.get(context)
          const stamp: MessagePart = {
            _tag: 'Extension',
            kind: stepPartKind,
            data: {
              runId,
              step: yield* Ref.updateAndGet(step, count => count + 1),
              promptThrough: input.through,
              // The model `modelChange` just settled, so a stamp never contradicts the change it follows.
              model: (yield* Ref.get(recorded)) ?? modelRefOf(yield* reportedModel()),
              ...(size === null ? {} : { context: size }),
              // Where a fork of the thread may cut a copy of the CLI's session (`ExternalThreadHistory.forkPoint`).
              ...(reached === null || unansweredCalls.size > 0 ? {} : { reached }),
            },
          }
          parts.unshift(...(change === undefined ? [stamp] : [stamp, { _tag: 'Extension' as const, kind: modelChangePartKind, data: change }]))
        }
        yield* effect(Effect.asVoid(postKeyed(parts, 'parts')))
        atBoundary?.()
        let mirroredPosts = 0
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const [threadId, own] of mirrored) {
          const [first, ...rest] = own
          if (first === undefined) continue
          mirroredPosts += 1
          const send =
            key === undefined
              ? kernel.invoke(messagesSend, { thread: threadId, parts: [first, ...rest] }).pipe(withInvocation(as))
              : postOnce({
                  threadId,
                  parts: [first, ...rest],
                  key: TurnMessageId.make(runId, `${key}/subagent/${String(mirroredPosts)}`),
                  once: position === undefined ? undefined : `${position}/subagent`,
                  as,
                }).pipe(withInvocation(as), Effect.provideService(Kernel, kernel))
          yield* send.pipe(
            Effect.asVoid,
            Effect.catchCause(cause => Effect.logWarning('a subagent step could not reach its own thread', { cause })),
          )
        }
      })
    const onEvents = (events: ReadonlyArray<ExternalEvent>, key?: string, position?: string) => applyEvents(events, true, key, position)
    const onReplayed = (events: ReadonlyArray<ExternalEvent>) => applyEvents(events, false)
    /** Also in the server's own output: a disk too full for the keeper's log may refuse the thread's message as well. */
    const onKeeperNotice = Effect.fnUntraced(function* (text: string, key?: string, position?: string) {
      yield* Effect.logWarning(text, { threadId: input.threadId, runId })
      const parts: ReadonlyArray<MessagePart> = [
        { _tag: 'Text', text },
        { _tag: 'Extension', kind: unreadNoticeKind, data: { reason: 'keeper-log' } },
      ]
      yield* post(parts, key && `${key}/keeper-log`, position && `${position}/keeper-log`).pipe(
        Effect.catchCause(cause => Effect.logWarning('the notice about the keeper log was not posted', { cause: Cause.pretty(cause) })),
      )
    })

    /**
     * Which escape of this turn the next terminal notification is: one key per escape, not per turn. The counter spans
     * the whole run, so an escape printed again after a retried account does not reuse the key of the first attempt.
     */
    let escapeIndex = 0
    /** The CLI asked for attention with a terminal escape: one neutral event for the person, sourced to this agent and thread. */
    const onNotifications = (found: ReadonlyArray<TerminalNotification>) => {
      if (found.length === 0) return Effect.void
      const recipient = input.user.kind === 'human' ? input.user : null
      if (recipient === null) return Effect.void
      return Effect.forEach(
        found,
        notification =>
          publishAgentOsc({
            // The run is the source: two turns of the same agent are two occurrences, and a re-read is still one.
            execution: runId,
            agent: input.agent,
            thread: input.threadId,
            recipient,
            index: escapeIndex++,
            title: notification.title,
            body: notification.body,
          }).pipe(
            Effect.provideService(Kernel, kernel),
            Effect.catch(error =>
              Effect.logWarning('a terminal notification from the external agent was not recorded', { agent: input.agent, error: String(error) }),
            ),
          ),
        { discard: true },
      )
    }

    /**
     * What a CLI that reports in a file rather than on its stream said: the session to resume, the tokens it spent and
     * the failure text of a run that ended before answering. A missing or unreadable report leaves the turn's own outcome
     * intact (its answer is already posted), but this turn keeps no session and its usage is not counted: say so.
     */
    const readReport = (dir: string, report: ExternalProtocolReport, interrupted: boolean) =>
      Effect.gen(function* () {
        const file = deps.path.join(dir, report.file)
        const text = yield* Effect.option(deps.fileSystem.readFileString(file))
        // A CLI killed before it could write (an interrupt) writes none: that is the cancel, not a broken runtime.
        if (Option.isNone(text) && interrupted)
          return yield* Effect.logDebug('the interrupted CLI wrote no report; the cancelled turn keeps no session or usage', { file })
        if (Option.isNone(text))
          return yield* reportHealth({
            source: 'agent.external.report',
            problem: 'the external agent CLI wrote no report, so this turn kept no session to resume and its usage was not counted',
            hint: `Check that ${deps.binary} is version 3 or later and that the ${report.flag} folder is writable, then retry the turn.`,
          })
        const decoded = decodeReport(text.value)
        if (Option.isNone(decoded))
          return yield* reportHealth({
            source: 'agent.external.report',
            problem: `the external agent CLI wrote a report this agent CLI cannot read (${report.file})`,
            hint: 'Update NOTREcode and the CLI together: the report format is part of the version this agent CLI was written for.',
          })
        yield* onEvents(report.read(decoded.value))
      })

    /**
     * The spend a failed or killed `codex exec` turn never put on its stream, read from the session's rollout: recorded
     * through the same session ledger, so a turn whose `turn.completed` already counted it records nothing more.
     */
    const unreportedCodexSpend = (environment: Readonly<Record<string, string | null>>, exit: Exit.Exit<ExternalProcessResult, unknown>) =>
      Effect.gen(function* () {
        const codexHome = environment['CODEX_HOME']
        const session = yield* Ref.get(sessionId)
        const failed = Exit.isFailure(exit) || exit.value.exitCode !== 0 || exit.value.signal !== null || (yield* Ref.get(failure)) !== null
        if (codexHome === undefined || codexHome === null || session === null || !failed) return
        const spent = yield* CodexRollout.sessionSpent({ codexHome, sessionId: session }).pipe(withPlatform)
        if (Option.isSome(spent)) yield* onEvents([spent.value])
      })

    /**
     * The Codex turn that just answered, named beside the thread's messages with the session's total: a fork of the thread
     * copies the session up to it (`forkPoint`), and `codex exec` counts that copy's spend from there. Without it the fork
     * starts from the messages.
     */
    const recordCodexTurn = (environment: Readonly<Record<string, string | null>>, ran: { readonly exitCode: number | null; readonly signal: string | null }) =>
      Effect.gen(function* () {
        const codexHome = environment['CODEX_HOME']
        const session = yield* Ref.get(sessionId)
        const failed = ran.exitCode !== 0 || ran.signal !== null || (yield* Ref.get(failure)) !== null
        if (codexHome === undefined || codexHome === null || session === null || isolation !== undefined || failed) return
        const last = yield* CodexRollout.lastTurn({ codexHome, sessionId: session }).pipe(withPlatform)
        if (last === null) return
        const lastCall = misses.lastCall
        const spent: ExternalSpent = lastCall === null ? last.spent : { ...last.spent, lastCall }
        yield* post(
          [
            {
              _tag: 'Extension',
              kind: sessionSpentKind,
              data: { agent: input.agent, sessionId: session, spent, reached: last.turnId, through: input.through },
            },
          ],
          `turn/${last.turnId}`,
        )
      }).pipe(Effect.catchCause(cause => Effect.logWarning('the turn a fork could continue from was not recorded; a fork starts from the messages', { cause })))

    /** The size of the request that led to these events, for the step about to be posted. One that cannot be read never holds the turn up. */
    const readCodexSize = (events: ReadonlyArray<ExternalEvent>) =>
      Effect.gen(function* () {
        const session = yield* Ref.get(sessionId)
        if (codexSizes === null || session === null) return
        const answer = events.findLast(event => event._tag === 'Text')?.text ?? null
        const size = yield* codexSizes({ sessionId: session, answer }).pipe(withPlatform)
        if (size !== null) yield* Ref.set(context, size)
      }).pipe(Effect.catch(error => Effect.logDebug('the size of a Codex request could not be read', { error: String(error) })))

    const report = deps.protocol.report

    /** The filesystem this runtime was built with, for the CLI runners and the keeper client. */
    const withPlatform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(FileSystem.FileSystem, deps.fileSystem), Effect.provideService(Path.Path, deps.path))
    /** Directories a keeper removes once its CLI ended: the turn's own release leaves them, the CLI may outlive this server. */
    const keeperOwned = new Set<string>()
    /**
     * Directories this turn wrote a CLI report into, removed once the receipt is stored. A directory that holds a
     * report outlives its attempt on purpose: a drive that dies before it commits its receipt leaves it behind, and the
     * report inside is the only thing a later drive can settle from — so the attempt's own release keeps it and this
     * turn's settle, or the drive that reads it as proof, takes it. One whose report never appeared is removed by the
     * release like any other temporary directory.
     */
    const reportDirs = new Set<string>()
    const releaseReportDirs = () => Effect.forEach([...reportDirs], dir => Effect.ignore(deps.fileSystem.remove(dir, { recursive: true })), { discard: true })
    /** A directory for one attempt's CLI report. The CLI writes it there itself; none is asked for when the protocol
     * reports everything on its stream. */
    const withReportDir = <A, E, R>(local: boolean, use: (dir: string | null) => Effect.Effect<A, E, R>): Effect.Effect<A, E | ExternalAgentFailure, R> => {
      if (report === undefined) return use(null)
      // Under a keeper the CLI may outlive this server: its report goes beside the keeper's record, where the server that
      // re-attaches reads it. It stays while the keeper runs; the settled turn's `KeeperClient.finish` removes it.
      const home = deps.keeperHome
      if (home !== null && keptLocally(local)) {
        const dir = KeeperClient.reportOf({ path: deps.path, home, runId })
        return Effect.acquireUseRelease(
          deps.fileSystem.makeDirectory(dir, { recursive: true }).pipe(
            Effect.as(dir),
            Effect.mapError(
              error =>
                new ExternalAgentFailure({
                  message: `could not create a folder for the CLI's report: ${error.message}`,
                  hint: 'Check that the installation home is writable, then retry agent.run.',
                }),
            ),
          ),
          use,
          () =>
            KeeperClient.find({ home, runId }).pipe(
              withPlatform,
              Effect.flatMap(keeper => (Option.isSome(keeper) ? Effect.void : deps.fileSystem.remove(dir, { recursive: true }))),
              Effect.ignore,
            ),
        )
      }
      return Effect.acquireUseRelease(
        deps.fileSystem.makeTempDirectory({ prefix: 'notrecode-agent-runtimes-' }).pipe(
          Effect.mapError(
            error =>
              new ExternalAgentFailure({
                message: `could not create a folder for the CLI's report: ${error.message}`,
                hint: 'Check that the system temporary folder is writable (TMPDIR), then retry agent.run.',
              }),
          ),
        ),
        use,
        dir =>
          deps.fileSystem.exists(deps.path.join(dir, report.file)).pipe(
            Effect.flatMap(present => (present ? Effect.sync(() => reportDirs.add(dir)) : deps.fileSystem.remove(dir, { recursive: true }))),
            Effect.ignore,
          ),
      )
    }

    const isolated = deps.protocol.isolated
    const withoutGlobal = deps.globalInstructions ? undefined : deps.protocol.withoutGlobalInstructions
    const isolate = isolation === undefined || isolated === undefined ? withoutGlobal : (scratch: string) => isolated(isolation, scratch)
    // Its process ends with the turn: a session kept warm for the thread would be a CLI nobody uses again.
    const warmSessions = isolation === undefined ? deps.warmSessions : null

    /**
     * The environment that keeps a local CLI off the person's global instructions, in a directory removed however the
     * attempt ends; nothing when they load (the default), the CLI has no switch, or the turn runs on a worker.
     */
    const withInstructionScope = <A, E, R>(
      local: boolean,
      use: (environment: Readonly<Record<string, string>>, directory: string | null) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E | ExternalAgentFailure, R> =>
      isolate === undefined || !local
        ? use({}, null)
        : Effect.acquireUseRelease(
            deps.fileSystem.makeTempDirectory({ prefix: 'notrecode-agent-instructions-' }).pipe(
              Effect.mapError(
                error =>
                  new ExternalAgentFailure({
                    message: `could not create a folder to run the CLI without global instructions: ${error.message}`,
                    hint: 'Check that the system temporary folder is writable (TMPDIR), or run `notre config set plugins.builtin.agent-runtimes.config.globalInstructions true`, then retry agent.run.',
                  }),
              ),
            ),
            dir => use(isolate(dir), dir),
            dir => (keeperOwned.has(dir) ? Effect.void : Effect.ignore(deps.fileSystem.remove(dir, { recursive: true }))),
          )

    /** Where a message too long for its CLI's command line waits for it (`LongPrompt`), removed with the attempt. */
    const promptDirectory = deps.path.join(root.root, '.tmp', 'notrecode-prompt', runId)
    /**
     * The pending pictures, read from the artifact store and written into the thread workspace's `.tmp` for one local
     * attempt, removed however it ends. A worker cannot read this machine's files, and a picture that cannot be read
     * leaves the whole turn on the text prompt, which names every picture and the `vision.look` tool.
     */
    const withImages = <A, E, R>(
      local: boolean,
      pictures: ReturnType<typeof ExternalThreadHistory.imagesOf>,
      use: (images: ReadonlyArray<ExternalImage>) => Effect.Effect<A, E, R>,
    ): Effect.Effect<A, E, R | Kernel> => {
      if (!local || pictures.length === 0) return use([])
      const directory = deps.path.join(root.root, '.tmp', 'notrecode-images', runId)
      const written = Effect.gen(function* () {
        yield* deps.fileSystem.makeDirectory(directory, { recursive: true })
        return yield* Effect.forEach(pictures, (picture, index) =>
          Effect.gen(function* () {
            const answer = yield* kernel
              .invokeEncoded('artifacts.get', { id: picture.uri.slice(artifactScheme.length), include: 'base64' })
              .pipe(withInvocation(as))
            const base64 = Option.flatMapNullishOr(decodeArtifactBytes(answer), stored => stored.base64)
            if (Option.isNone(base64)) return yield* Effect.fail(`${picture.uri} has no stored bytes`)
            const bytes = Base64.decode(base64.value)
            if (Result.isFailure(bytes)) return yield* Effect.fail(`${picture.uri} is not valid base64`)
            const path = deps.path.join(directory, imageFileName(index, picture.name))
            yield* deps.fileSystem.writeFile(path, bytes.success)

            return { path, mediaType: picture.mediaType, base64: base64.value }
          }),
        )
      }).pipe(
        Effect.tapError(error =>
          Effect.logWarning('the pictures could not be handed to the external agent; its prompt names them instead', { error: String(error) }),
        ),
        Effect.option,
      )
      return Effect.acquireUseRelease(
        written,
        images => use(Option.getOrElse(images, () => [])),
        () => (keeperOwned.has(directory) ? Effect.void : Effect.ignore(deps.fileSystem.remove(directory, { recursive: true }))),
      )
    }

    /**
     * Whether this attempt runs on the thread's Codex app-server: a profile that names it, or a `codex exec` turn whose
     * mode asks. `codex exec` has no channel to ask mid-turn, so in `ask` and `auto-edit` its sandbox refusals and
     * escalation asks died inside the CLI and the run completed with nothing to approve (quality session 2026-12-09 #2);
     * the app-server parks each ask on this run's permission request card. Only on this machine: the app-server runner keeps a
     * process per thread, and a worker turn whose mode asks is refused before it starts. The turn that opens a copied
     * session runs there too: `codex exec fork` copies the whole session, never up to a turn.
     */
    const runsOnAppServer = (options: { readonly local: boolean }) =>
      deps.protocol.promptOnSession === true ||
      (deps.protocol.id === codexProtocolId && options.local && (askPermission !== undefined || (input.forkAt !== undefined && isolation === undefined)))

    /** Whether a local attempt's CLI runs under a keeper, so it outlives this server across a handover. */
    const keptLocally = (local: boolean) => local && !runsOnAppServer({ local })

    /**
     * The keeper a local CLI turn runs under (plans/03-harness.md, zero-downtime restart): its CLI then outlives this
     * server when the server hands its port over. Not for one that runs on an app-server (`runsOnAppServer`). A CLI that
     * writes a report file writes it beside the keeper's record (`withReportDir`), and a CLI that asks before a call runs
     * under it too: each answer is written to its stdin through the keeper.
     */
    /** Where a warm turn starts in its session's lines (`warmStep`): what a drive resuming the run reads it from. */
    const recordWarm = (at: {
      readonly keeperId: string
      readonly after: number
      readonly uuids: ReadonlyArray<string>
      readonly retry?: boolean | undefined
    }) =>
      Effect.flatMap(Ref.get(currentAccount), account =>
        scope.record(warmStep, { keeperId: at.keeperId, after: at.after, uuids: [...at.uuids], account, retry: at.retry === true }),
      )
    /**
     * Whether the thread's live session, running on `account` while this turn leased another, takes the turn: only an
     * unbound turn, and only if ranking with that warm session still selects it. A required account would bypass the thread pin.
     * Adopted, the turn runs and is counted on it.
     */
    const adoptWarm = (account: string | null) =>
      Effect.gen(function* () {
        if (account === null || !accountsLoaded || boundTurn) return false
        const leased = yield* kernel.invoke(agentExternalAccount, { ...accountRequest([]), warmAccount: account }).pipe(withInvocation(as), Effect.option)
        if (Option.isNone(leased) || leased.value.account !== account) return false
        yield* runOn(account)

        return true
      })
    /**
     * The messages a person sent into this turn that its CLI never read (it failed first, or they came as it ended) wait
     * in the thread's queue, so the next turn asks them. Queued under their own id: a drive that settles the turn again
     * queues nothing twice.
     */
    const onUnread = (uuids: ReadonlyArray<string>) =>
      Effect.gen(function* () {
        if (uuids.length === 0) return
        yield* Effect.forEach(
          yield* ExternalThreadHistory.named({ threadId: input.threadId, ids: uuids }).pipe(withInvocation(as)),
          message => {
            const attachments = message.parts.filter(part => part._tag === 'AttachmentRef')
            const { installation, ...author } = message.author
            return kernel
              .invoke(deps.queueAdd, {
                threadId: input.threadId,
                text: message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join('\n\n'),
                ...(attachments.length === 0 ? {} : { attachments }),
                clientId: message.id,
              })
              .pipe(withInvocation({ ...as, participant: installation === null ? author : { ...author, installation } }))
          },
          { discard: true },
        )
      }).pipe(
        Effect.catch(error =>
          Effect.logWarning('a message this turn did not read could not be queued: send it again', { threadId: input.threadId, uuids, error: error._tag }),
        ),
        Effect.provideService(Kernel, kernel),
      )
    const keeperFor = (options: {
      readonly local: boolean
      readonly account: string | null
      /** The pictures this attempt hands over, and their files in the same order (none when they could not be written). */
      readonly pictures: ReturnType<typeof ExternalThreadHistory.imagesOf>
      readonly images: ReadonlyArray<ExternalImage>
      readonly instructionsDirectory: string | null
      /** The message is in `promptDirectory`, too long for the command line. */
      readonly promptInFile: boolean
      /** Prefixes what the session reads before the message (contributed instructions, the continuation brief of a fresh one); the warm session's first line carries it. */
      readonly withContinuation: (text: string) => string
      /** The session whose CLI ended by itself under this turn, and the lines that ask it to go on. */
      readonly cut: { readonly keeper: CutTurn['keeper']; readonly lines: ReturnType<typeof ExternalThreadHistory.linesOf> } | null
      /** Another account's CLI had this turn first: the session carried from it may hold the message already. */
      readonly again: boolean
      readonly beforeStart: KeeperOptions['beforeStart']
      /** The turn's gateway lists only `codemode.run`, so texts name calls inside a program. */
      readonly codeMode: boolean
    }): KeeperOptions | undefined => {
      if (deps.keeperHome === null || !keptLocally(options.local)) return undefined
      const cleanup = [
        ...(options.images.length === 0 ? [] : [deps.path.join(root.root, '.tmp', 'notrecode-images', runId)]),
        ...(options.instructionsDirectory === null ? [] : [options.instructionsDirectory]),
        ...(options.promptInFile ? [promptDirectory] : []),
      ]
      for (const directory of cleanup) keeperOwned.add(directory)
      // A warm session answers each pending message on its own line; with none (a synthetic prompt) the turn runs alone.
      // The pictures were written in `pictures` order; each line takes back its own.
      const written = new Map(
        options.images.length === options.pictures.length ? options.pictures.map((picture, index) => [picture.uri, options.images[index]]) : [],
      )
      const wake = options.cut === null ? input.wake : undefined
      const asked = options.cut?.lines ?? (wake === undefined ? ExternalThreadHistory.linesOf(history, { ...range, codeMode: options.codeMode }) : [])
      const messages = (warmSessions === null ? [] : asked).map((line, index) => ({
        uuid: line.uuid,
        text: index === 0 ? options.withContinuation(line.text) : line.text,
        images: line.pictures.flatMap(picture => written.get(picture.uri) ?? []),
      }))
      const session =
        warmSessions === null || (messages.length === 0 && wake === undefined)
          ? undefined
          : {
              threadId: input.threadId,
              messages,
              ...warmSessions,
              wake,
              cut: options.cut === null ? undefined : { ...options.cut.keeper, wake: input.wake },
              asksAgain: input.asksAgain === true || options.again,
              onBackground: (at: {
                readonly keeperId: string
                readonly cli: number
                readonly after: number
                readonly taskIds: ReadonlyArray<string>
                readonly names: ReadonlyArray<string>
                readonly outputs: Readonly<Record<string, string>>
              }) => deps.onBackground({ turn: input, runId, ...at }).pipe(Effect.provideService(Kernel, kernel)),
              onTaskLine: (line: SessionLine) => deps.onTaskLine(input, line),
              // The late output a wake turn posts is tied to the tasks whose end it reported.
              onTasks: (taskIds: ReadonlyArray<string>) => scope.record('external-wake', { keeperId: input.wake?.keeperId ?? '', taskIds: [...taskIds] }),
              onStart: recordWarm,
              storeLeft: deps.keeperHome === null ? undefined : storeLeftHere(deps.keeperHome),
              onUnread,
              adopt: adoptWarm,
            }
      return {
        home: deps.keeperHome,
        runId,
        account: options.account,
        cleanup,
        attachTimeoutMs: deps.keeperAttachTimeoutMs,
        lostMs: deps.keeperLostMs,
        leftoverWaitMs: deps.leftoverWaitMs,
        program: deps.keeperProgram,
        authorize: authorizeLaunch,
        takenOver: scope.takenOver,
        steers: deps.protocol.steerServer === undefined ? undefined : { threadId: input.threadId, onUnread },
        beforeStart: options.beforeStart,
        session,
      }
    }

    const spoolTurnOf = (home: string, keeperId: string) => ({ home, keeperId, runId, threadId: input.threadId, kind: externalTurnKindOf(input.agent) })
    /**
     * Posts what a session whose keeper is gone printed and no turn stored: every text past the mark (up to `through`),
     * without the lines the thread's other turns settle from themselves. Each is posted under its line, once, a subagent's
     * in that subagent's thread. One that cannot be stored fails this: the mark stays and the file is kept.
     */
    const storeLeft = Effect.fnUntraced(function* (
      home: string,
      at: { readonly keeperId: string; readonly through?: number | undefined; readonly wake?: { readonly after: number } | undefined },
    ) {
      const spool = yield* KeeperClient.readSpool({ home, runId: at.keeperId }).pipe(withPlatform)
      if (Option.isNone(spool)) return
      const through = at.through ?? Number.POSITIVE_INFINITY
      const left = { ...spool.value, lines: spool.value.lines.filter(line => line.seq <= through) }
      // Told apart from the turn before as a live wake turn is: its trigger on the first answer, its tasks recorded.
      const woken = at.wake === undefined ? { taskIds: [], trigger: null } : WarmSpool.wokenOf(left, Math.max(left.acked, at.wake.after))
      if (woken.taskIds.length > 0) yield* scope.record('external-wake', { keeperId: at.keeperId, taskIds: [...woken.taskIds] })
      const unstored = WarmSpool.recoveredOf(left)
      if (unstored.length === 0) return
      const unclaimed = yield* SessionSpool.unclaimed(spoolTurnOf(home, at.keeperId), left, yield* wholeRange).pipe(withInvocation(as))
      const own = unstored.filter(answer => unclaimed(answer.seq))
      const ofMain = own.filter(answer => answer.parent === undefined)
      // The main thread first: a subagent whose thread cannot be made does not keep the agent's own words from it.
      yield* Effect.forEach(ofMain, (answer, index) => {
        const said: MessagePart = { _tag: 'Text', text: answer.text }
        const parts: readonly [MessagePart, ...MessagePart[]] =
          index === 0 && woken.trigger !== null
            ? [{ _tag: 'Extension', kind: turnTriggerPartKind, data: { source: 'task', text: woken.trigger } }, said]
            : [said]
        return postOnce({ threadId: input.threadId, parts, ...WarmSpool.postedAs(at.keeperId, left, answer), as })
      })
      if (ofMain.length === own.length) return
      yield* launchedBefore
      // A launch no turn stored either is known from the file alone.
      for (const event of left.lines.flatMap(line => Option.getOrElse(deps.protocol.parseLine(line.text), () => []))) {
        if (event._tag === 'ToolCall') launches.noteCall(event.callId, event.tool, event.input)
        if (event._tag === 'ToolResult') launches.noteResult(event.callId, event.output)
      }
      yield* Effect.forEach(own, answer =>
        Effect.gen(function* () {
          if (answer.parent === undefined) return
          const named = WarmSpool.postedAs(at.keeperId, left, answer)
          const launch = launches.launchOf(answer.parent)
          const said: MessagePart = { _tag: 'Text', text: answer.text }
          const child = yield* subagentThread(launch, null, [said])
          // The main thread names the thread it made, as a turn that reads the line does.
          if (child.made) {
            const link: MessagePart = { _tag: 'Extension', kind: subagentThreadPartKind, data: { parent: launch, threadId: child.threadId } }
            yield* postOnce({ threadId: input.threadId, parts: [link], key: `${named.key}/thread`, once: undefined, as })
          }
          const first: readonly [MessagePart, ...Array<MessagePart>] =
            child.named === null ? [said] : [{ _tag: 'Extension', kind: subagentNamedPartKind, data: { title: child.named } }, said]
          yield* postOnce({ threadId: child.threadId, parts: first, ...named, as })
        }),
      )
    })
    /** `storeLeft` for a turn that goes on when it fails: the file then goes with the next keeper, so it is said. */
    const storeLeftHere = (home: string) => (at: { readonly keeperId: string; readonly through?: number | undefined }) =>
      storeLeft(home, at).pipe(
        Effect.provideService(Kernel, kernel),
        Effect.as(true),
        Effect.catchCause(cause =>
          Effect.as(Effect.logWarning('what an ended Claude Code session printed last could not be stored', { keeperId: at.keeperId, cause }), false),
        ),
      )

    /**
     * The keeper a previous server left for this run, when one still runs: this drive re-attaches to it instead of
     * starting a CLI. The lines that server already applied are replayed to rebuild the turn's state, the rest are live.
     */
    const reattached = Effect.gen(function* () {
      const home = deps.keeperHome
      if (home === null) return Option.none<RanProcess>()
      // A warm-session turn whose server died (S11): read it again from where it started in its session's lines.
      const warmTurn = (yield* dispatchRecord).warm
      if (Option.isSome(warmTurn)) return Option.some(yield* resumedWarm(home, warmTurn.value))
      // A wake turn never recorded a warm step: `input.wake` names the session keeper and the line it starts after.
      if (input.wake !== undefined) {
        const keeper = yield* KeeperClient.find({ home, runId: input.wake.keeperId }).pipe(withPlatform)
        if (Option.isSome(keeper))
          return Option.some(
            yield* resumedWarm(home, { keeperId: input.wake.keeperId, after: input.wake.after, uuids: [], account: null, retry: false }, input.wake),
          )
        // The keeper is gone too: post what its spool still holds for this wake and settle quietly, never a failure for
        // a background notification.
        yield* storeLeft(home, { keeperId: input.wake.keeperId, wake: input.wake })
        yield* SessionSpool.release(spoolTurnOf(home, input.wake.keeperId)).pipe(withInvocation(as), withPlatform)

        return Option.some({ exitCode: 0, signal: null, unhandledLines: 0, events: 0, stderr: '', ranOn: 'local', account: null, failedAccounts: [] })
      }
      const record = yield* KeeperClient.find({ home, runId }).pipe(withPlatform)
      // No keeper runs, but one left its spool (its server and then it went away): the turn settles from that.
      const spool = Option.isSome(record) ? Option.none<Spooled>() : yield* KeeperClient.readSpool({ home, runId }).pipe(withPlatform)
      if (Option.isNone(record) && Option.isNone(spool)) return Option.none<ExternalProcessResult>()
      const account = Option.isSome(record) ? record.value.account : Option.getOrNull(Option.map((yield* dispatchRecord).launch, launch => launch.account))
      yield* runOn(account)
      yield* Ref.set(currentHost, 'local')
      const { codexHome } = yield* dispatchRecord
      codexSizes = codexHome === null ? null : CodexRollout.sizes(codexHome)
      const posted = deps.protocol.steerServer === undefined ? [] : ExternalThreadHistory.steeredFor(history, runId)
      const result = yield* insidePlan(register =>
        runExternalProcess(deps.spawner, {
          binary: deps.binary,
          extraArgs: deps.args,
          cwd: root.root,
          environment: {},
          protocol: protocolOf(input.sessionId),
          prompt,
          sessionId: null,
          launchPriority: deps.launchPriority,
          model: runModel,
          exportDir: null,
          approvalMode,
          // An ask the previous server left unanswered is asked here again, on the same card: the answer goes through the keeper.
          askPermission,
          askMissed,
          askQuestion,
          freshTurnHint: ExternalReceipt.freshTurnHint({ threadId: input.threadId, agent: input.agent }),
          register,
          unregister: () => deps.unregister(runId),
          onEvents,
          onReplayed,
          onNotifications,
          onKeeperNotice,
          keeper: {
            home,
            runId,
            account,
            cleanup: [],
            attachTimeoutMs: deps.keeperAttachTimeoutMs,
            lostMs: deps.keeperLostMs,
            program: deps.keeperProgram,
            existing: Option.getOrUndefined(record),
            spooled: Option.getOrUndefined(spool),
            authorize: authorizeLaunch,
            takenOver: scope.takenOver,
            steers: deps.protocol.steerServer === undefined ? undefined : { threadId: input.threadId, posted, onUnread },
          },
        }).pipe(withPlatform),
      )
      // The report the CLI wrote for the server that launched it (incident 2026-12-20: Vibe turns lost across a handover).
      if (report !== undefined) yield* readReport(KeeperClient.reportOf({ path: deps.path, home, runId }), report, result.signal !== null)

      return Option.some({ ...result, ranOn: 'local', account, failedAccounts: [] })
    })

    /**
     * What a drive that goes on with a warm turn asks of the session's spool, read once: the CLI session it names last,
     * where this run stopped working in it, the messages the CLI gave back, and what the turn itself reads of it.
     */
    const readSession = Effect.fnUntraced(function* (home: string, start: ExternalWarmTurn, token: string | undefined) {
      const spool = { home, runId: start.keeperId }
      const steers = ExternalThreadHistory.steeredFor(history, runId)
      const named = new Set<string>()
      const withdrawals = SessionReadings.withdrawals()
      const lines: Array<{ readonly seq: number; readonly parts: ReadonlyArray<MessagePart> }> = []
      let sessionId: string | undefined
      const reading = yield* SessionReadings.read({
        ...spool,
        uuids: [...start.uuids, ...steers],
        through: start.after,
        onLine: (line, decoded) => {
          for (const uuid of decoded === undefined ? [] : SessionLines.named(decoded)) named.add(uuid)
          // Only what this turn withdrew: one an earlier turn's Stop took back went to the queue.
          if (line.seq > start.after) withdrawals.see(line, decoded)
          // Before the turn only the session's name counts, and only a `system` line says it.
          if (line.seq <= start.after && decoded?.type !== 'system' && !line.text.includes('\n')) return
          const events = line.text.split('\n').flatMap(text => Option.getOrElse(deps.protocol.parseLine(text), () => []))
          for (const event of events) if (event._tag === 'Session') sessionId = event.sessionId
          if (line.seq > start.after) lines.push({ seq: line.seq, parts: events.flatMap(event => partOf(event) ?? []) })
        },
      }).pipe(withPlatform)
      if (Option.isNone(reading)) return { handed: {}, steered: [], withdrawn: [], sessionId: undefined, stored: null }
      const withdrawn = yield* withdrawals.left(spool).pipe(withPlatform)
      // `history` is what others wrote. Where this run stopped is in its own newest messages, which only a resumed turn
      // reads: from the thread's end, because a turn of several days wrote 39,695 (2026-12-27).
      const keys = { runId, prefix: start.retry === true ? 'retry:' : '' }
      const messages = yield* ExternalThreadHistory.newest({
        threadId: input.threadId,
        enough: read => (read[0]?.seq ?? 0) <= from + 1 || holdsLastLine({ ...keys, messages: read }),
      }).pipe(withInvocation(as))
      const stored = Option.getOrNull(lastStoredLine({ ...keys, messages, lines }))

      /** What the turn reads of the session's lines, only until it took them: the caller's frame lives as long as the turn. */
      const handed: { current?: { readonly token: string; readonly reading: SessionReading } } =
        token === undefined ? {} : { current: { token, reading: reading.value } }

      return { handed, steered: steers.filter(uuid => named.has(uuid)), withdrawn, sessionId: sessionId ?? reading.value.identity, stored }
    })

    /**
     * A warm-session turn resumed by a new drive: the session's keeper, if it still runs, is read from the line the turn
     * started after (each message it posts is keyed by its line, so nothing posts twice) up to the result that answers its
     * messages; a keeper that is gone too is read from its spool. Nothing is written to the CLI again, and no CLI starts
     * here: a turn the spool left unanswered comes back `cut`, and `attempts` resumes its session with a whole launch.
     */
    const resumedWarm = (
      home: string,
      start: ExternalWarmTurn,
      wake?: { readonly keeperId: string; readonly after: number; readonly armedBy?: string | undefined },
    ) =>
      Effect.gen(function* () {
        // Before the session is looked up and read: reading pauses, and no other turn of the thread may join it meanwhile.
        const starting = yield* ClaudeSessions.startLock(input.threadId)
        yield* starting.take
        const record = yield* KeeperClient.find({ home, runId: start.keeperId }).pipe(withPlatform)
        const account = Option.isSome(record) ? record.value.account : start.account
        yield* runOn(account)
        yield* Ref.set(currentHost, 'local')
        const limits = warmSessions ?? { idleMs: 600_000, backgroundPinMs: 1_800_000, unansweredMs: 900_000, maxWarmIdle: 1 }
        // A steer written into the running turn after it started is in the thread, not in the run's recorded line: this
        // drive waits for its answer too, or the steer's own answer is posted by no run (2026-12-12, a steer across a
        // restart). Only a steer the session actually read counts: a crash between posting it and writing it to the CLI
        // leaves one that will never be answered.
        // The CLI session the spool names: a turn whose keeper died unanswered resumes it, and never starts a fresh one.
        const { handed, steered, withdrawn, sessionId, stored } = yield* readSession(home, start, Option.getOrUndefined(record)?.token)
        const resume = steered.length === 0 ? start : { ...start, uuids: [...start.uuids, ...steered] }
        lastStored = stored
        const finishedBefore = lastStored?.seq
        // A wake sends nothing; one that ran its session again, and the messages the CLI gave back, look at the whole range.
        const others = wake === undefined || withdrawn.length > 0 ? yield* wholeRange : history
        const warmOutputCap = yield* outputCapFor(sessionId ?? null, true)
        const result = yield* insidePlan(register =>
          runExternalProcess(deps.spawner, {
            binary: deps.binary,
            extraArgs: deps.args,
            cwd: root.root,
            environment: {},
            protocol: protocolOf(sessionId ?? input.sessionId),
            prompt,
            sessionId: sessionId ?? null,
            launchPriority: deps.launchPriority,
            model: runModel,
            exportDir: null,
            approvalMode,
            toolList,
            summaryWords: input.summaryWords,
            skillNamesOnly: skillNamesFor(sessionId ?? null),
            projectDocBytes: deps.projectDocBytes,
            // A warm session runs on the keeper's machine, so it has the folder of its thread as a local turn does.
            ...(warmOutputCap.folder === undefined ? {} : { outputCap: { cap: warmOutputCap.cap, folder: warmOutputCap.folder } }),
            presetSignature,
            // The CLI may wait on a request it made before or during the restart, or make one in a turn of its own: without
            // these nobody answers it, and the turn waits until the watchdog stops it (2026-12-22, 59 minutes).
            askPermission,
            askMissed,
            askQuestion,
            freshTurnHint: ExternalReceipt.freshTurnHint({ threadId: input.threadId, agent: input.agent }),
            register,
            unregister: () => deps.unregister(runId),
            onEvents,
            onReplayed,
            onNotifications,
            onKeeperNotice,
            keeper: {
              home,
              runId,
              account,
              cleanup: [],
              attachTimeoutMs: deps.keeperAttachTimeoutMs,
              lostMs: deps.keeperLostMs,
              program: deps.keeperProgram,
              authorize: authorizeLaunch,
              takenOver: scope.takenOver,
              session: {
                threadId: input.threadId,
                // A resumed turn's messages were written by the drive that started it: none goes out again. A wake turn
                // wrote none at all.
                messages:
                  wake === undefined
                    ? ExternalThreadHistory.linesOf(others, { ...range, codeMode: codeModeHint }).map(line => ({
                        uuid: line.uuid,
                        text: line.text,
                        images: [],
                      }))
                    : [],
                ...limits,
                asksAgain: input.asksAgain,
                resume,
                finishedBefore,
                starting,
                takeReading: () => {
                  const taken = handed.current
                  delete handed.current

                  return taken
                },
                withdrawn: others
                  .filter(message => withdrawn.includes(message.id))
                  .map(message => ({ uuid: message.id, text: ExternalThreadHistory.steerLine(message, false, { codeMode: codeModeHint }) })),
                onStart: recordWarm,
                storeLeft: storeLeftHere(home),
                onUnread,
                // The wakes of this session post what is left of its spool: it stays until the last of them settled.
                releaseSpool: SessionSpool.release(spoolTurnOf(home, start.keeperId)).pipe(
                  Effect.provideService(Kernel, kernel),
                  withInvocation(as),
                  withPlatform,
                ),
                ...(wake === undefined
                  ? {}
                  : {
                      wake,
                      onTasks: (taskIds: ReadonlyArray<string>) => scope.record('external-wake', { keeperId: wake.keeperId, taskIds: [...taskIds] }),
                    }),
                onBackground: (at: {
                  readonly keeperId: string
                  readonly cli: number
                  readonly after: number
                  readonly taskIds: ReadonlyArray<string>
                  readonly names: ReadonlyArray<string>
                  readonly outputs: Readonly<Record<string, string>>
                }) => deps.onBackground({ turn: input, runId, ...at }).pipe(Effect.provideService(Kernel, kernel)),
                onTaskLine: (line: SessionLine) => deps.onTaskLine(input, line),
              },
            },
          }).pipe(withPlatform),
        )

        // A wake (or a turn found again after a restart) that ended well arms its keep-warm wait the way a turn does: the facts of
        // the turn that started its CLI session, carried on under this run (cache-warm-wake.ts), and the call a restored wait
        // makes. A temporary thread keeps no wait, as on a live turn. Nothing is armed when no journaled launch matches.
        const keepWarm = deps.cacheWarm
        const carried = sessionId ?? input.sessionId ?? null
        if (keepWarm !== null && !temporary && result.exitCode === 0 && result.signal === null && account !== null && carried !== null) {
          const launch = yield* launchFactsOf({ agent: input.agent, threadId: input.threadId, runId, sessionId: carried, account }).pipe(
            Effect.provideService(Kernel, kernel),
          )
          if (Option.isNone(launch)) {
            yield* Effect.logInfo('a wake armed no keep-warm call: no journaled turn of its session and account', { threadId: input.threadId, runId })
          } else {
            const appended = yield* appendedAgain(input.agent, launch.value.launchedBy ?? launch.value.runId, input.threadId, launch.value).pipe(
              Effect.provideService(Kernel, kernel),
            )
            if (Option.isSome(appended)) {
              const size = yield* Ref.get(context)
              const cachedAt = yield* Clock.currentTimeMillis
              const facts = wakeFactsOf(launch.value, {
                runId,
                session: yield* Ref.get(lastReported),
                promptTokens: yield* sessionSize,
                compactAt: size?.compactAt,
                cachedAt,
              })
              yield* scope.record(cacheWarmStep, facts)
              let pings = 0
              const ping = Effect.suspend(() => {
                pings += 1
                return keepWarm.call({ facts, appended: appended.value, call: pings }).pipe(Effect.provideService(Kernel, kernel))
              })
              yield* keepWarm.warmer.arm({
                threadId: input.threadId,
                ping,
                lifetimeMs: keepWarm.lifetimeMs,
                durationMs: keepWarm.durationMs,
                promptTokens: facts.promptTokens,
                compactAt: facts.compactAt,
              })
            }
          }
        }

        return { ...result, ranOn: 'local', account, failedAccounts: [] }
      }).pipe(Effect.scoped)

    /** Records that the provider refused this account, and answers whether another one may be tried. */
    const accountRefused = (refused: { readonly account: string; readonly reason: 'quota' | 'auth'; readonly message: string }) =>
      kernel.invoke(agentExternalAccountFailed, { ...refused, agent: input.agent, threadId: input.threadId, message: refused.message.slice(0, 500) }).pipe(
        withInvocation(as),
        // No plugin records refusals for this agent (a keyed runtime such as Command Code): the CLI's own failure stands.
        Effect.catchTag('ResolutionError', () => Effect.succeed({ retry: false })),
      )
    /**
     * What a turn this drive followed instead of launching (a wake, a turn found again after a restart) ended on. Its account
     * is judged as a launched turn's is: ten wake turns stopped by a spent plan never went on by themselves (2026-12-25).
     */
    const followedEnd = (followed: RanProcess) =>
      Effect.gen(function* () {
        const account = yield* Ref.get(currentAccount)
        if (account === null) return followed
        if (followed.planStop !== undefined) return { ...followed, account, failedAccounts: [account], refusal: 'quota' as const }
        // Only the CLI's own report counts: a working turn's stderr can say anything.
        const reported = yield* Ref.get(failure)
        const refusal = followed.signal === null && reported !== null ? refusalOf(reported) : null
        if (reported === null || refusal === null) return followed
        yield* accountRefused({ account, reason: refusal, message: reported })

        return { ...followed, account, failedAccounts: [account], refusal }
      })
    /**
     * One CLI process per account, until one is not refused or the attempts run out. A warm session whose CLI ended by
     * itself mid-turn (a crash, an out-of-memory kill) runs once more on the account it lives in, with the whole launch
     * of this turn, so its session goes on instead of the run failing. `ended` is that end when a drive that re-attached
     * to the session saw it, or found its keeper gone with the turn unanswered.
     */
    const attempts = Effect.fnUntraced(function* (ended: RanProcess | null) {
      let cut = ended
      /** What the resumed session is sent: the messages left unanswered, or to go on when the thread has none of them. */
      const cutLines = (turn: CutTurn) =>
        Effect.map(ExternalThreadHistory.linesNamed({ threadId: input.threadId, ids: turn.uuids, codeMode: codeModeHint }), lines =>
          lines.length > 0 ? lines : [{ uuid: `${globalThis.crypto.randomUUID()}`, text: heldContinuation, pictures: [] }],
        )
      const failed: Array<string> = []
      /**
       * A bound turn is one attempt: another account would be a different plan on a different worker than the one the
       * start named, so a refusal or an absent worker ends the turn instead of trying again.
       */
      const attemptLimit = requiredAccount === undefined ? deps.accountAttempts : 1
      /**
       * The absent-worker refusal this turn already hit, kept so a turn with no survivor names the missing worker: without
       * it, the next lease's own "no account available" would hide what really went wrong.
       */
      let notDispatched: RemoteTurnNotDispatched | null = null
      /** The CLI said the session it was asked to resume does not exist: the next attempt starts fresh, with the brief. */
      let sessionLost = false
      /** The accounts this turn's session could not be carried to: an attempt on one of them starts fresh, with the brief. */
      const uncarried = new Set<string | null>()
      /** The session `sessionSpent` counts: the one the attempt before this one resumed, null before the first. */
      let countedSession: string | null = null
      let refused: ExternalProcessResult | undefined
      let signInWaits = 0
      while (true) {
        // The CLI may be gone because its plan was spent and the server left before it could say so: the turn ends as one
        // its plan stopped, so its follow-up goes on where there is room, instead of asking a spent account again.
        const cutAccount = cut?.account ?? null
        const spent = cutAccount === null || !planChecked ? null : ((yield* planCheck(cutAccount))?.stop ?? null)
        if (cut !== null && cutAccount !== null && spent !== null) {
          const { cut: _cut, ...left } = cut
          return { ...left, planStop: spent.message, account: cutAccount, refusal: 'quota' as const, failedAccounts: [...failed, cutAccount] }
        }
        // Re-leased through the same request, so a caller's pinned account, the model and the quota rule stay as asked.
        const candidate = yield* (cut === null ? lease(failed) : leaseAgain(cut.account ?? null)).pipe(Effect.result)
        if (candidate._tag === 'Failure') {
          // The session lives in that account's profile: with it gone the turn ends as its CLI left it, and Retry resumes.
          if (cut !== null) return cut
          const error = candidate.failure
          if (
            deps.waitForSignIn &&
            refused === undefined &&
            error._tag === 'ExternalAccountUnavailable' &&
            signInWaitable(error) &&
            signInWaits < maxSignInWaits
          ) {
            signInWaits += 1
            yield* scope.wait(`${signInWait}${signInWaits}`, signInWaitSpec(error, yield* Clock.currentTimeMillis))
            continue
          }
          // The run reason carries only the message, so the way out goes in it too.
          const leaseFailure =
            error._tag === 'ExternalAccountUnavailable' ? new ExternalAgentFailure({ message: `${error.message}. ${error.hint}`, hint: error.hint }) : error
          const mapped =
            notDispatched === null
              ? leaseFailure
              : new ExternalAgentFailure({
                  message: notDispatched.message,
                  hint: `${notDispatched.hint} The next account could not take the turn either: ${leaseFailure.message}`,
                })
          if (refused === undefined) {
            // Refused before any CLI started, for accounts that come back (a sign-in, a reset): the follow-up waits for them.
            const comesBack =
              notDispatched === null && error._tag === 'ExternalAccountUnavailable' && (signedOutIn(error.message) || refusalOf(error.message) === 'quota')
            if (!comesBack || isolation !== undefined || !(yield* deps.goOn({ runId, threadId: input.threadId, worked: false }))) return yield* mapped

            return yield* new ExternalAgentFailure({
              message: `${error.message}. The turn goes on by itself as soon as one of them has room or is signed in`,
              hint: error.hint,
            })
          }
          // A failed fallback lease must not discard the completed CLI's receipt: Retry would see only a dispatch.
          if (refused.planStop !== undefined) return { ...refused, planStop: `${refused.planStop}. ${mapped.message}` }
          const reason = (yield* Ref.get(failure)) ?? refused.stderr
          yield* Ref.set(failure, `${reason}. ${mapped.message}`)
          return refused
        }
        const leased = candidate.success
        refused = undefined
        // A lease that answers a model decided it from the provider's list, because this turn named none: run it, and let
        // the marker, the plan check and the usage rows record it.
        if (runModel === null && leased.model !== undefined && leased.model !== null && leased.model !== '') runModel = leased.model
        // A strict turn runs the account it proved, on the host it proved it on: a lease that moved is a refusal, never a
        // start. This is also where the profile environment is read, so it never had to be journaled.
        if (pinned !== null && (leased.account !== pinned.account || (leased.host ?? 'local') !== pinned.host))
          return yield* new ExternalAgentFailure({
            message:
              leased.account === pinned.account
                ? `${input.agent} was proved ready on ${pinned.account} on ${pinned.host}, but that profile is now leased on ${leased.host ?? 'local'}, so this turn was not started`
                : `${input.agent} was proved ready on ${pinned.account}, but the account seam now leases ${leased.account ?? 'no account'}, so this turn was not started`,
            hint: 'Call agent.run again: it checks the account before it starts anything. `notre accounts list` shows where each account lives.',
          })
        // A lease naming a worker means the profile (and its quota) lives there: the CLI runs in that worker's snapshot.
        const host = leased.host
        const local = host === undefined || host === 'local'
        const codeMode = yield* codeModeFor(local, runModel)
        /** The session whose CLI ended by itself, and the lines that ask it to go on. */
        const resumes = cut?.cut === undefined ? null : { keeper: cut.cut.keeper, lines: yield* cutLines(cut.cut) }
        // Only a warm session can be asked to go on. Without one (`claudeSessions` or keepers disabled across a restart)
        // a plain CLI would get the whole prompt again: the turn ends as its CLI left it.
        const warmHere = warmSessions !== null && deps.keeperHome !== null && keptLocally(local)
        if (cut !== null && (!warmHere || resumes === null)) return cut
        /** The pictures this attempt hands over: the resumed messages' own, a steer's too. */
        const handed = resumes === null ? pictures : deps.protocol.images === true ? resumes.lines.flatMap(line => line.pictures) : []
        // A CLI session lives in the profile that created it: another account resumes it only once it is carried there. A
        // kept turn carries it when it starts a CLI (`beforeStart`): one that joins the thread's open session needs no copy.
        // A copy Codex cannot make here is neither resumed nor carried: that would write into the other thread's conversation.
        const copies = input.forkAt === undefined || deps.protocol.id !== codexProtocolId || runsOnAppServer({ local })
        const elsewhere = cut?.cut === undefined && input.sessionId !== null && leased.account !== (input.sessionAccount ?? null)
        const carriesLate = elsewhere && carryLoaded && deps.keeperHome !== null && keptLocally(local)
        const reachable =
          !sessionLost && copies && !uncarried.has(leased.account) && (!elsewhere || carriesLate || (local && (yield* carrySession(leased.account))))
        const resumable = cut?.cut !== undefined ? cut.cut.sessionId : reachable ? input.sessionId : null
        // A live session may have taken this turn onto its own account and closed before it read it: the CLI that starts
        // instead runs on the leased one.
        const beforeStart = carriesLate && resumable !== null ? Effect.andThen(runOn(leased.account), carrySession(leased.account)) : undefined
        /** The session is another thread's: continue in a copy, on every attempt that still names it. */
        const forkAt = resumable === input.sessionId ? input.forkAt : undefined
        // A fresh session on a thread the agent already worked in is told what it continues.
        const continuation =
          resumable === null && input.freshCause !== 'never-resumes'
            ? ExternalThreadHistory.continuationOf(yield* ExternalThreadHistory.forContinuation(input), {
                after: input.after,
                agent: input.agent,
                threadId: input.threadId,
                // A worker's run gets no gateway (see `mcpGateway` below), and its home holds no copy of the thread.
                reach: !local ? 'none' : deps.mcpGateway === undefined ? 'cli' : 'tools',
                codeMode,
                cause: freshSessionCause({ lost: sessionLost, to: leased.account }),
              })
            : null
        // Read from the thread at each attempt: an earlier attempt of this turn may have told the session already. A wake
        // sends the session no message to carry a change, so it keeps what the session knows and the next turn tells it.
        const known =
          resumable === null && input.wake === undefined
            ? null
            : yield* ExternalThreadHistory.latestSession({ threadId: input.threadId, read: [], agent: input.agent })
        const stored = resumable === null || known?.sessionId === resumable ? (known?.instructions ?? null) : null
        // A worker's CLI and an isolated one get no gateway (see `mcpGateway` below): text that asks for a tool stays out.
        const reachesTools = local && isolation === undefined
        const contributed =
          input.wake === undefined
            ? yield* ContributedInstructions.read({
                threadId: input.threadId,
                cwd: root.root,
                as,
                reachesTools,
                ...(runModel === null ? {} : { model: runModel }),
                ...(input.reasoningEffort === undefined ? {} : { reasoningEffort: input.reasoningEffort }),
              })
            : null
        const handedOver =
          contributed === null
            ? { system: stored?.system ?? null, message: null, state: stored, changed: false }
            : ContributedInstructions.plan({
                documents: contributed,
                stored,
                resumed: resumable !== null,
                appends: deps.protocol.appendsInstructions === true,
              })
        yield* Ref.set(sessionInstructions, { state: handedOver.state, marked: !handedOver.changed })
        const opening = [handedOver.message, continuation].filter(text => text !== null)
        // After the message, so one that starts with a command of the CLI still does. A wake turn sends nothing.
        const closing =
          held && hold.why === 'plan' && hold.state === 'held' && input.wake === undefined ? [codeMode ? planningNoteInProgram : planningNote] : []
        const withContinuation = (text: string) => [...opening, text, ...closing].join('\n\n')
        const appended = [input.instructions ?? '', handedOver.system ?? ''].filter(text => text !== '').join('\n\n---\n\n')
        yield* runOn(leased.account)
        if ('pinNotice' in leased && typeof leased.pinNotice === 'string' && leased.account !== input.sessionAccount) pinNotice = leased.pinNotice
        const pick = pinned?.pick ?? leased.pick
        // A session that only goes on was chosen for by the turn that started it.
        if (cut === null && leased.account !== null && pick !== undefined)
          yield* scope.record(accountPickStep, { account: leased.account, from: input.sessionAccount ?? null, ...pick })
        yield* Ref.set(currentHost, leased.host ?? 'local')
        yield* Ref.set(sessionId, resumable)
        // A session this turn already ran keeps the calls it saw; another one starts from what the thread kept of it.
        if (resumable === null) misses.start(null)
        else if (resumable === input.sessionId && !misses.seen) misses.start(input.sessionSpent?.lastCall)
        yield* Ref.set(failure, null)
        const producedBefore = yield* Ref.get(produced)
        const attempt = (
          exportDir: string | null,
          instructions: Readonly<Record<string, string>>,
          instructionsDirectory: string | null,
          images: ReadonlyArray<ExternalImage>,
        ) =>
          Effect.gen(function* () {
            yield* Ref.set(processSpent, noSpend)
            // A session a refused attempt already ran in keeps the totals that attempt reported: they are counted.
            const counting = resumable !== null && resumable === countedSession
            if (cut === null && !counting)
              yield* Ref.set(sessionSpent, resumable !== null && resumable === input.sessionId ? (input.sessionSpent ?? noSpend) : noSpend)
            countedSession = resumable
            const leasedEnvironment = deps.protocol.id === vibeProtocolId ? vibeTurnEnvironment(leased.environment, deps.auth) : leased.environment
            const added = local ? yield* deps.localLaunch : plainLaunch
            const whole = withContinuation(
              codeMode === codeModeHint
                ? images.length === 0
                  ? prompt
                  : ExternalThreadHistory.promptOf(history, { ...range, images: true, codeMode })
                : `${goals === null ? '' : `${goals}\n\n`}${ExternalThreadHistory.promptOf(history, { ...range, images: images.length > 0, codeMode })}`,
            )
            const promptInFile = !runsOnAppServer({ local }) && LongPrompt.tooLongFor(deps.protocol, whole)
            if (promptInFile && !local)
              return yield* new ExternalAgentFailure({
                message: `this message is ${whole.length} characters, more than ${input.agent} takes on a worker, so the turn was not started (account ${leased.account ?? 'none'} lives on ${host})`,
                hint: 'Send it to Claude Code or OpenCode, which take a message of any length there, or use an account signed in on the machine that serves notrecode.',
              })
            // The output cap applies to a local, not isolated turn under a keeper: a remote worker has no such folder, and an
            // isolated turn is kept apart. Its full texts go to the thread's folder, which every later turn of the thread reads.
            const outputCap = yield* outputCapFor(resumable, local && isolation === undefined)
            const request = {
              binary: deps.binary,
              extraArgs: [...deps.args, ...added.args],
              cwd: root.root,
              environment: { ...leasedEnvironment, ...instructions },
              ownsHome: leased.ownsHome === true,
              protocol: protocolOf(resumable),
              localEnvironment: added.environment,
              // A worker has another home, where this thread is unknown.
              turnEnvironment: local
                ? {
                    NOTRE_THREAD_ID: input.threadId,
                    NOTRE_AGENT_ID: `agent:${input.agent}`,
                    ...(deps.keeperHome === null ? {} : { NOTRE_HOME: deps.keeperHome }),
                  }
                : undefined,
              prompt: promptInFile
                ? yield* LongPrompt.put({ fs: deps.fileSystem, path: deps.path, directory: promptDirectory, prompt: whole }).pipe(
                    Effect.mapError(
                      error =>
                        new ExternalAgentFailure({
                          message: `this message is too long for the command line of ${input.agent}, and its file could not be written: ${error.message}`,
                          hint: `Make ${root.root} writable, then send the message again.`,
                        }),
                    ),
                  )
                : whole,
              images,
              sessionId: resumable,
              forkAt,
              approvalMode,
              // A worker's `notre mcp serve` would reach another installation: the remote runner never passes it on. A warm
              // session's CLI outlives this turn and is reused while its launch stays the same, so its gateway names the
              // thread only: a run id would change the launch every turn and be stale on the next one.
              mcpGateway:
                deps.mcpGateway === undefined || isolation !== undefined
                  ? undefined
                  : yield* McpGatewayServers.reachFrom(
                      deps.fileSystem,
                      McpGatewayServers.forTurn(deps.mcpGateway, {
                        threadId: input.threadId,
                        agent: input.agent,
                        ...(input.agentPreset === undefined ? {} : { preset: input.agentPreset }),
                        ...(codeMode ? { codeMode: true } : {}),
                        ...(warmSessions === null ? { runId } : {}),
                      }),
                      {
                        project: root.root,
                        threadId: input.threadId,
                        agent: input.agent,
                        ...(input.agentPreset === undefined ? {} : { preset: input.agentPreset }),
                      },
                    ),
              model: runModel,
              effort: input.reasoningEffort ?? null,
              instructions: appended === '' ? null : appended,
              // Only a local CLI is niced: a worker's turn runs on another machine (`LaunchPriority`).
              launchPriority: local ? deps.launchPriority : null,
              askPermission,
              askMissed,
              askQuestion,
              askCall,
              editsAllowed: mode === 'auto-edit',
              isolation: isolation ?? null,
              onlyReads: held ? { threadId: input.threadId, held: hold } : undefined,
              toolList,
              summaryWords: input.summaryWords,
              skillNamesOnly: skillNamesFor(resumable),
              projectDocBytes: deps.projectDocBytes,
              ...(outputCap.folder === undefined ? {} : { outputCap: { cap: outputCap.cap, folder: outputCap.folder } }),
              presetSignature,
              freshTurnHint: ExternalReceipt.freshTurnHint({ threadId: input.threadId, agent: input.agent }),
              exportDir,
              // A worker's snapshot has none of the projects this machine's person added.
              directories: local ? projectDirectories : [],
              unregister: () => deps.unregister(runId),
              onEvents,
              onNotifications,
              onKeeperNotice,
              keeper: keeperFor({
                local,
                account: leased.account,
                pictures: handed,
                images,
                instructionsDirectory,
                promptInFile,
                withContinuation,
                cut: resumes,
                again: failed.length > 0,
                beforeStart,
                codeMode,
              }),
            }
            const unheld = held ? cannotHold({ held: hold, protocol: request.protocol, local, isolated: isolation !== undefined }) : undefined
            if (unheld !== undefined) return yield* unheld
            const unheldList =
              toolList === undefined
                ? undefined
                : cannotHoldToolList({
                    threadId: input.threadId,
                    preset: toolList.preset,
                    protocol: request.protocol,
                    local,
                    gateway: deps.mcpGateway !== undefined && isolation === undefined,
                    isolation,
                  })
            if (unheldList !== undefined) return yield* unheldList
            if (!local && deps.protocol.promptOnSession === true)
              return yield* new ExternalAgentFailure({
                message: `${deps.protocol.id} requires a local session, which a worker cannot run for this turn (account ${leased.account ?? 'none'} lives on ${host})`,
                hint: 'Run this account on the machine that serves notrecode, or name the codex agent CLI (codex exec) for an account that lives on a worker.',
              })
            // `codex exec` on a worker has no way to ask either: under a mode that asks it would refuse every write and settle
            // the turn `completed` with nothing to approve, so nothing starts there.
            if (!local && deps.protocol.id === codexProtocolId && askPermission !== undefined)
              return yield* new ExternalAgentFailure({
                message: `${input.agent} cannot ask you about a call from a worker, so this ${mode} turn was not started (account ${leased.account ?? 'none'} lives on ${host})`,
                hint: 'Sign a Codex account in on the machine that serves notrecode (`notre accounts add`, then `notre accounts sign-in <account>`) or pin the turn to one that lives here: a local turn asks on its permission request card.',
              })
            if (!local && isolation !== undefined)
              return yield* new ExternalAgentFailure({
                message: `an isolated turn runs only on this machine, and account ${leased.account ?? 'none'} lives on ${host}, so it was not started`,
                hint: 'Use an account signed in on the machine that serves notrecode (`notre accounts list` shows where each one lives).',
              })
            const run = runsOnAppServer({ local }) && deps.protocol.stdioTurn === undefined ? runCodexAppServerTurn : runExternalProcess
            // Nothing starts behind a drive that cannot prove it is the one dispatching: the intent is journaled here,
            // after every pre-dispatch refusal and before the process exists.
            const fence = yield* dispatch({ fenced: request.keeper !== undefined, resumes: cut !== null })
            // Where this dispatch's CLI writes its report, journaled before it starts: the one artifact a drive that
            // resumes this turn could read as proof when the receipt never committed (run 61dc5a6c, thread 64a70294).
            if (report !== undefined && exportDir !== null)
              yield* scope.record(reportStep, { path: deps.path.join(exportDir, report.file), account: leased.account })
            // The report proved the turn answered before this drive was lost: the CLI is not started a second time.
            if (fence.proved !== null) return fence.proved
            const codexHome = local && run === runExternalProcess && deps.protocol.id === codexProtocolId ? request.environment['CODEX_HOME'] : undefined
            codexSizes = codexHome == null ? null : CodexRollout.sizes(codexHome)
            if (codexHome != null) yield* scope.record(codexHomeStep, { path: codexHome })
            if (deps.cacheWarm !== null) yield* deps.cacheWarm.warmer.disarm(input.threadId)
            // The report a CLI writes in its own directory on the worker: asked for by a relative path, and saved where
            // this turn reads a local one, so a remote turn keeps the session and usage its report names.
            const saved =
              report === undefined || exportDir === null
                ? undefined
                : {
                    path: `${remoteReportDirectory}/${report.file}`,
                    save: (text: string) => {
                      const file = deps.path.join(exportDir, report.file)
                      return deps.fileSystem.writeFileString(file, text).pipe(
                        Effect.catch(error =>
                          Effect.logWarning('the report a worker sent back could not be saved here; this turn keeps no session or usage', {
                            file,
                            error: String(error),
                          }),
                        ),
                      )
                    },
                  }
            const outcome = yield* insidePlan(register =>
              local
                ? run(deps.spawner, { ...request, register }).pipe(
                    withPlatform,
                    Effect.onExit(exit =>
                      run === runExternalProcess && deps.protocol.id === codexProtocolId ? unreportedCodexSpend(request.environment, exit) : Effect.void,
                    ),
                    Effect.tap(ran =>
                      run === runCodexAppServerTurn || deps.protocol.id === codexProtocolId ? recordCodexTurn(request.environment, ran) : Effect.void,
                    ),
                    Effect.map(ran => ({ ...ran, ranOn: 'local' })),
                  )
                : runRemoteExternalProcess({
                    ...request,
                    register,
                    workerId: host,
                    workspace: root.root,
                    setup: deps.remoteSetup,
                    timeoutMs: deps.remoteTurnTimeoutMs,
                    stallMs: deps.remoteStallMs,
                    // A line that could not be posted costs the person the hint, never the turn.
                    onStall: silentForMs =>
                      post([{ _tag: 'Extension', kind: remoteStallPartKind, data: { runId, workerId: host, silentForMs } }]).pipe(
                        Effect.catchCause(cause => Effect.logWarning('the stall line of a remote turn was not posted', { cause: Cause.pretty(cause) })),
                      ),
                    // Absent when this protocol reports nothing in a file, or when no directory was made for one.
                    report: saved,
                  }),
            )
            // The report lands after the process exits, and before the outcome is read: its failure text feeds the refusal check.
            // A remote turn's report was saved into the same directory by `fleet.exec`'s `Collected`, and read the same way.
            if (report !== undefined && exportDir !== null) yield* readReport(exportDir, report, outcome.signal !== null)
            // A temporary instructions directory is gone after this attempt: a ping without it would miss the cache.
            const warm = deps.cacheWarm
            const warmSession = yield* Ref.get(sessionId)
            // A turn that joined another live session's CLI reads that CLI's launch, which may name another tool list: a code-mode
            // turn of the measured pair then records no facts and arms no ping. The session's older facts stay for a later wake.
            const joinedOther = outcome.otherLaunch === true && measuredCodemodeTurn({ runtime: deps.protocol.id, model: runModel })
            if (
              warm !== null &&
              local &&
              !joinedOther &&
              outcome.exitCode === 0 &&
              outcome.signal === null &&
              instructionsDirectory === null &&
              warmSession !== null
            ) {
              const session = yield* Ref.get(lastReported)
              const cachedAt = yield* Clock.currentTimeMillis
              const size = yield* Ref.get(context)
              const windowFor = windowOf(warmSession)
              const facts: CacheWarmFacts = {
                agent: input.agent,
                threadId: input.threadId,
                runId,
                user: input.user,
                account: leased.account,
                ...(input.project === undefined ? {} : { project: input.project }),
                sessionId: warmSession,
                cwd: root.root,
                approvalMode,
                editsAllowed: mode === 'auto-edit',
                isolation: isolation ?? null,
                ownsHome: leased.ownsHome === true,
                directories: local ? projectDirectories : [],
                onlyReads: held ? hold : null,
                toolList: toolList ?? null,
                ...(codeMode ? { codeMode: true } : {}),
                presetSignature: presetSignature ?? null,
                agentPreset: input.agentPreset ?? null,
                model: runModel ?? null,
                effort: input.reasoningEffort ?? null,
                askPermission: askPermission !== undefined,
                askQuestion: askQuestion !== undefined,
                askCall: askCall !== undefined,
                askMissed: askMissed !== undefined,
                gatewayRunId: warmSessions === null,
                ...(windowFor === undefined ? {} : { compactWindow: windowFor }),
                ...(input.contextCap === undefined ? {} : { contextCap: input.contextCap }),
                ...(outputCap.folder === undefined ? {} : { outputCap: { cap: outputCap.cap, folder: outputCap.folder } }),
                ...(skillNamesFor(warmSession) ? { skillNamesOnly: true } : {}),
                instructionsRun: appended !== '',
                appendedHash: appended === '' ? null : yield* sha256Hex(appended, globalThis.crypto?.subtle),
                session,
                promptTokens: (yield* sessionSize) ?? 0,
                ...(size?.compactAt === undefined ? {} : { compactAt: size.compactAt }),
                cachedAt,
              }
              // A temporary thread's usage rows carry no thread, so a restart could not count its calls: it records no facts
              // and keeps its live wait only.
              if (!temporary) yield* scope.record(cacheWarmStep, facts)
              const account = leased.account
              // The warmer calls `ping` once per due call, so the call's number counts them. A ping is a billed call like any
              // other: none on an account whose plan is spent, and none once a newer turn of the thread ran (cache-warm-check.ts).
              const once = yield* cacheWarmCall({
                spawner: deps.spawner,
                deps,
                path: deps.path,
                facts,
                appended,
                environment: Effect.succeed(leasedEnvironment),
                as,
                plan: () =>
                  account === null || !planChecked ? Effect.succeed(true) : Effect.map(planCheck(account), answer => answer === null || answer.stop === null),
                thread: temporary ? undefined : input.threadId,
                attribution: attribution(leased.account),
                model: runModel,
              })
              let pings = 0
              const ping = Effect.suspend(() => {
                pings += 1
                return once(pings)
              })
              yield* warm.warmer.arm({
                threadId: input.threadId,
                ping,
                lifetimeMs: warm.lifetimeMs,
                durationMs: warm.durationMs,
                promptTokens: facts.promptTokens,
                compactAt: facts.compactAt,
              })
            }

            return outcome
          })
        const ran = yield* withReportDir(local, exportDir =>
          withInstructionScope(local, (instructions, instructionsDirectory) =>
            withImages(local, handed, images => attempt(exportDir, instructions, instructionsDirectory, images)),
          ),
        ).pipe(
          Effect.ensuring(
            Effect.suspend(() =>
              keeperOwned.has(promptDirectory) ? Effect.void : Effect.ignore(deps.fileSystem.remove(promptDirectory, { recursive: true })),
            ),
          ),
          Effect.map((result): AttemptOutcome => ({ _tag: 'Ran', result })),
          // Only the one positively classified refusal may re-lease: nothing ran, so nothing repeats.
          Effect.catchTag('RemoteTurnNotDispatched', refusal => Effect.succeed<AttemptOutcome>({ _tag: 'Absent', refusal })),
        )
        if (ran._tag === 'Absent') {
          const absent = leased.account
          if (absent === null || failed.length + 1 >= attemptLimit)
            return yield* new ExternalAgentFailure({ message: ran.refusal.message, hint: ran.refusal.hint })
          failed.push(absent)
          notDispatched = ran.refusal
          yield* Effect.annotateCurrentSpan({ 'account.fallback.from': absent, 'account.fallback.reason': 'worker-absent' })
          continue
        }
        const result = ran.result
        // Nothing started: the same account runs the turn in a fresh session told what it continues.
        if (result.notCarried === true) {
          uncarried.add(leased.account)
          continue
        }
        // The account the turn really ran on: the leased one, or the one of the live session it joined.
        const ranAccount = yield* Ref.get(currentAccount)
        const reported = yield* Ref.get(failure)
        const silent = (yield* Ref.get(produced)) === producedBefore
        if (result.planStop !== undefined) {
          const stopped = { ...result, account: ranAccount, refusal: 'quota' as const }
          // Nothing was produced yet: another account runs the turn, unless this turn is bound to the one it proved.
          if (ranAccount === null || !silent || failed.length + 1 >= attemptLimit || pinned !== null || cut !== null || (yield* waitsFor(ranAccount)))
            return { ...stopped, failedAccounts: ranAccount === null ? failed : [...failed, ranAccount] }
          failed.push(ranAccount)
          refused = { ...stopped, failedAccounts: failed }
          yield* Effect.annotateCurrentSpan({ 'account.fallback.from': ranAccount, 'account.fallback.reason': 'plan-spent' })
          continue
        }
        // Refused half way, by a spent plan or a sign-in that ended: only the CLI's own report counts (a working turn's stderr
        // can say anything), and the turn is not started over here. Its session keeps the work, so the follow-up goes on there.
        const refusedMidway = !silent && result.signal === null && reported !== null ? refusalOf(reported) : null
        const refusedAtStart =
          (reported !== null || result.exitCode !== 0) && silent && result.signal === null ? refusalOf(`${reported ?? ''}\n${result.stderr}`) : null
        const refusal = refusedMidway ?? refusedAtStart
        // Once per turn: a session that is gone (a carried copy the CLI cannot load, a profile wiped) is not a failure of the
        // turn, which runs again in a fresh session told what it continues.
        if (cut === null && resumable !== null && silent && result.signal === null && lostSessionIn(`${reported ?? ''}\n${result.stderr}`)) {
          sessionLost = true
          yield* Effect.logWarning('the CLI could not find the session it was asked to resume; starting a fresh one', {
            agent: input.agent,
            sessionId: resumable,
          })
          continue
        }
        // Once per turn: a session that ends by itself again fails the turn.
        if (cut === null && result.cut !== undefined && refusal === null) {
          yield* Effect.logWarning('the CLI ended by itself before the result line of its turn; resuming its session once', {
            agent: input.agent,
            sessionId: result.cut.sessionId,
            exitCode: result.exitCode,
            end: result.signal,
          })
          cut = { ...result, account: ranAccount, failedAccounts: failed }
          continue
        }
        if (ranAccount === null || refusal === null) return { ...result, account: ranAccount, failedAccounts: failed }
        const answer = yield* accountRefused({ account: ranAccount, reason: refusal, message: reported ?? result.stderr })
        // A strict turn keeps the account it proved: another CLI attempt inside this same started effect would spend an
        // account nobody checked. The refusal is still recorded, so routing knows the account it proved is spent.
        if (!answer.retry || refusedMidway !== null || failed.length + 1 >= attemptLimit || pinned !== null || cut !== null)
          return { ...result, account: ranAccount, failedAccounts: [...failed, ranAccount], refusal }
        if (refusal === 'quota' && (yield* waitsFor(ranAccount))) return { ...result, account: ranAccount, failedAccounts: [...failed, ranAccount], refusal }
        failed.push(ranAccount)
        refused = { ...result, account: ranAccount, failedAccounts: failed, refusal }
        yield* Effect.annotateCurrentSpan({ 'account.fallback.from': ranAccount, 'account.fallback.reason': refusal })
      }
    })

    /**
     * One strict admission, journaled under its own step name: the seam is asked what can run this turn now, and only its
     * decision is committed, so a replay (a restart included) reads what it already answered instead of asking again.
     */
    const admit = (step: number) =>
      activity(
        `quota-check:${step}`,
        (): Effect.Effect<QuotaAdmission> =>
          Effect.gen(function* () {
            if (!accountsLoaded)
              return {
                _tag: 'refused' as const,
                reason: 'no-plugin',
                message: `a strict ${input.agent} turn cannot prove an account's quota headroom: no account plugin is loaded`,
                hint: 'Load the account plugin (`notre plugins enable ai-accounts`), sign an account in (`notre accounts sign-in <account>`), then call agent.run again.',
              }
            const own = QuotaWait.followsUp(runId) ? yield* ownRefill : null
            if (own !== null) return { _tag: 'held' as const, ...own }
            // A bound turn proves the account it was bound to, not whichever account routing would pick. The login it
            // will run is proven here too: an admission for another sign-in certifies nothing.
            const policy = vibeAuth === undefined ? {} : { vibeAuth }
            const asked =
              requiredAccount === undefined
                ? { ...accountRequest([]), ...policy, strictQuota: true }
                : { ...accountRequest([]), ...policy, strictQuota: true, requiredAccount }
            const answer = yield* kernel.invoke(agentExternalAccount, asked).pipe(withInvocation(as), Effect.result)

            if (answer._tag === 'Failure') {
              // Only a confirmed finite quota hold names a reset: every other refusal is final, and nothing starts.
              if (answer.failure._tag === 'ExternalAccountUnavailable' && answer.failure.resetAt !== undefined)
                return { _tag: 'held' as const, until: answer.failure.resetAt }
              return { _tag: 'refused' as const, reason: 'no-account', ...admissionText(answer.failure) }
            }
            if (answer.success.account === null || (requiredAccount !== undefined && answer.success.account !== requiredAccount))
              return {
                _tag: 'refused' as const,
                reason: 'no-account',
                message: `a strict ${input.agent} turn was leased no account, so nothing proves its quota headroom`,
                hint: 'Check the account plugin routes this agent to an account (`notre accounts list`), then call agent.run again.',
              }
            // A profile living on a fleet worker is a different host: the turn runs there, so the pin keeps both.
            const { account, quota, pick, host = 'local' } = answer.success
            return { _tag: 'ready' as const, account, host, ...(quota === undefined ? {} : { quota }), ...(pick === undefined ? {} : { pick }) }
          }),
        { output: QuotaAdmission },
      )

    /** Eight resets in one turn, and never more than 35 days from its first check: a monthly window fits, a year does not. */
    const maxQuotaHolds = 8
    const quotaHorizonMs = 35 * 24 * 60 * 60 * 1_000

    /**
     * Strict quota, before anything is started: an account whose own reading proves headroom now, or a durable wait on the
     * reset a spent plan named. The run parks in `waiting` with the deadline in its journal and the timer wakes it, here or
     * in the next process; no CLI process exists while it waits, and no seat is spent.
     */
    if (boundTurn) {
      const firstCheck = yield* Clock.currentTimeMillis
      const holds = new Set<number>()
      let signInWaits = 0
      let check = 1
      while (pinned === null) {
        const admission: QuotaAdmission = yield* admit(check)
        if (admission._tag === 'ready') pinned = admission
        else if (admission._tag === 'refused') {
          if (
            admission.reason === 'no-account' &&
            // A follow-up exists to outlast its account, so it waits whatever the setting says for a turn a person starts.
            (QuotaWait.followsUp(runId)
              ? signedOutIn(admission.message)
              : deps.waitForSignIn &&
                /signed[ -]?out|not signed in|sign (?:it|the skipped accounts|an account|in)|accounts\.signIn/iu.test(
                  `${admission.message} ${admission.hint}`,
                )) &&
            signInWaits < maxSignInWaits
          ) {
            signInWaits += 1
            // As for a refill below: an open page leaves the turn that failed for this one.
            if (scope.mode !== 'replay') yield* deps.publish({ _tag: 'StepStarted', runId, threadId: input.threadId, step: (yield* Ref.get(step)) + 1 })
            yield* scope.wait(`${signInWait}${signInWaits}`, signInWaitSpec(admission, yield* Clock.currentTimeMillis))
            check += 1
            continue
          }
          return yield* new ExternalAgentFailure({ message: admission.message, hint: admission.hint })
        } else {
          // A reset this turn already waited through would spin a plan nobody refreshed: refuse instead of asking again.
          // Every other hold is one durable wait, so a deadline already due settles at once and costs one re-check.
          if (holds.has(admission.until))
            return yield* new ExternalAgentFailure({
              message: `${input.agent} is still spent at the reset it named (${new Date(admission.until).toISOString()}), so this turn was not started`,
              hint: 'Wait for a later reset, or add another account with accounts.add, then call agent.run again.',
            })
          if (holds.size >= maxQuotaHolds || admission.until - firstCheck > quotaHorizonMs)
            return yield* new ExternalAgentFailure({
              message: `${input.agent} has no account with headroom, and the resets it names are beyond what one turn waits for (${holds.size >= maxQuotaHolds ? `${maxQuotaHolds} resets` : '35 days from its first check'}), so this turn was not started`,
              hint: 'Add another account with accounts.add, or wait for a reset and call agent.run again.',
            })
          holds.add(admission.until)
          // An open page follows the wait from here: without this it stays on the turn that failed, whose text knows no refill.
          if (scope.mode !== 'replay') yield* deps.publish({ _tag: 'StepStarted', runId, threadId: input.threadId, step: (yield* Ref.get(step)) + 1 })
          yield* scope.wait(`${QuotaWait.resetKey}${check}`, quotaWaitSpec({ ...spentTurnOf(input), until: admission.until, account: admission.account }))
          check += 1
        }
      }
    }

    // A bound turn runs only where its account lives: a profile the seam proved on another worker is a refusal, never a
    // turn elsewhere, and this is the last word before any process could exist.
    if (binding !== undefined && pinned !== null && (pinned.account !== binding.account || pinned.host !== binding.workerId))
      return yield* new ExternalAgentFailure({
        message:
          pinned.account !== binding.account
            ? `${input.agent} was bound to ${binding.account}, and the account seam leases ${pinned.account}, so this turn was not started`
            : `${input.agent} runs ${binding.account} on ${pinned.host}, and this start named ${binding.workerId}, so this turn was not started`,
        hint: `Start it where the account lives (execution: { workerId: "${pinned.host}", account: "${pinned.account}" }), or move that account to ${binding.workerId} first (\`notre accounts list\` shows where each one lives). Nothing ran, so retrying repeats no work.`,
      })
    if (pinned?.quota !== undefined) yield* scope.record('quota-admission', { quota: pinned.quota, account: pinned.account, host: pinned.host })

    /**
     * The dispatch this drive recorded, and the fence every CLI start passes: one intent per drive, written before the
     * process exists. A drive that finds an intent it did not write is replaying a turn whose CLI may already have run,
     * so it reports that uncertainty instead of starting a second CLI — an absent report, a 502 or a dead pid prove
     * nothing about a side effect that already happened. A fenced intent with no committed launch is proof that nothing
     * ran: this drive dispatches again under a new intent, as the drive that died (a `notre ops run` that did not wait
     * exited with it, a restart stopped it) would have.
     */
    let dispatched: ExternalTurnIntent | null = null
    const dispatchRecord = kernel.invoke(runsRecord, { runId }).pipe(
      withInvocation(as),
      Effect.map(record => ({
        intent: Option.flatMap(Option.fromNullishOr(record.entries.find(entry => entry.name === intentStep)), entry => ExternalReceipt.readIntent(entry.data)),
        launch: Option.flatMap(Option.fromNullishOr(record.entries.find(entry => entry.name === launchStep)), entry => ExternalReceipt.readLaunch(entry.data)),
        warm: Option.flatMap(Option.fromNullishOr(record.entries.findLast(entry => entry.name === warmStep)), entry => ExternalReceipt.readWarm(entry.data)),
        codexHome: ExternalReceipt.readCodexHome(record.entries.findLast(entry => entry.name === codexHomeStep)?.data ?? null),
        report: Option.flatMap(Option.fromNullishOr(record.entries.findLast(entry => entry.name === reportStep)), entry =>
          ExternalReceipt.readReportFile(entry.data),
        ),
      })),
      // A record that cannot be read leaves the fence a guess, and a guess must not start a CLI: refuse instead.
      Effect.mapError(error => ExternalReceipt.unreadableDispatch({ runId, threadId: input.threadId, agent: input.agent, cause: error._tag })),
    )
    /**
     * The turn a lost drive's CLI finished before its receipt could commit, settled from the report that CLI wrote: the
     * session and the usage it names are applied as the dead drive would have applied them, and the turn is answered
     * instead of reading `delivery uncertain`. Only a report that says its turn finished, and names no failure, is proof
     * — anything else (no report, a failure, a stop) leaves the uncertainty standing, because nothing then shows the
     * turn delivered anything.
     */
    const provedByReport = ({ path, account }: ExternalReportFile) =>
      Effect.gen(function* () {
        const report = deps.protocol.report
        const finished = report?.finished
        // Read once, whether it proves the turn or not: this drive settles the dispatch, so the directory that drive
        // left is this drive's to take either way, and a report already read proves nothing to a third.
        const verdict = yield* Effect.gen(function* () {
          if (report === undefined || finished === undefined) return null
          const text = yield* Effect.option(deps.fileSystem.readFileString(path))
          if (Option.isNone(text)) return null
          const decoded = decodeReport(text.value)
          if (Option.isNone(decoded)) return null
          if (!finished(decoded.value)) return null
          // The report decides the failure the receipt would have carried: one it names is never proof of an answer.
          const events = report.read(decoded.value)
          if (events.some(event => event._tag === 'Failure')) return null
          yield* Effect.logInfo('the report a lost drive left proves its turn finished; the run settles with what it names', { runId, file: path })
          // This drive leased an account to start a CLI it does not start: the report's spend and session are the first one's.
          yield* runOn(account)
          yield* onEvents(events)
          const proved: ExternalProcessResult = {
            exitCode: 0,
            signal: null,
            unhandledLines: 0,
            events: events.length,
            stderr: '',
            ranOn: 'local',
            account,
            failedAccounts: [],
          }

          return proved
        })
        yield* Effect.ignore(deps.fileSystem.remove(deps.path.dirname(path), { recursive: true }))

        return verdict
      })
    const dispatch = (options: { readonly fenced: boolean; readonly resumes: boolean }) =>
      Effect.gen(function* () {
        if (dispatched !== null) {
          // A later attempt of this drive starts a CLI with no keeper: from here on, the intent alone means it may have run.
          if (dispatched.fenced && !options.fenced) {
            dispatched = { ...dispatched, fenced: false }
            yield* scope.record(intentStep, dispatched)
          }
          return { intent: dispatched, proved: null }
        }
        const earlier = yield* dispatchRecord
        // This drive followed that dispatch's CLI to its end: it goes on with it, and starts nothing it did not see end.
        if (options.resumes && Option.isSome(earlier.intent)) {
          if (presetFailure !== undefined) return yield* presetFailure
          dispatched = { ...earlier.intent.value, onlyReads: !writes }
          // The next CLI runs under the lock as it is now, not as it was for the one before.
          if (dispatched.onlyReads !== earlier.intent.value.onlyReads) yield* scope.record(intentStep, dispatched)
          deps.driving?.({ runId, writes })
          return { intent: dispatched, proved: null }
        }
        if (Option.isSome(earlier.intent) && ExternalReceipt.mayHaveRun({ intent: earlier.intent.value, launch: earlier.launch })) {
          // The one artifact that can still prove the turn delivered: the report its CLI wrote before the drive was lost.
          const proved =
            Option.isSome(earlier.report) && deps.protocol.report !== undefined && deps.protocol.report.finished !== undefined
              ? yield* provedByReport(earlier.report.value)
              : null
          if (proved !== null) return { intent: earlier.intent.value, proved }
          return yield* alsoPreset(ExternalReceipt.lostDispatch(earlier.intent.value))
        }
        // No CLI starts without the list its preset names: one that no longer resolves names none.
        if (presetFailure !== undefined) return yield* presetFailure
        const intent = ExternalReceipt.dispatch({ agent: input.agent, threadId: input.threadId, fenced: options.fenced, onlyReads: !writes })
        yield* scope.record(intentStep, intent)
        deps.driving?.({ runId, writes })

        dispatched = intent
        return { intent, proved: null }
      })
    /**
     * Commits that this run's dispatch may start its CLI, before its keeper is told to: read back, because a launch the
     * journal did not keep would let a later Retry start a second CLI. A drive that re-attached to a keeper another server
     * left did not dispatch, so the launch is that dispatch's.
     */
    const authorizeLaunch = Effect.gen(function* () {
      const recorded = (yield* dispatchRecord).intent
      const intent = dispatched === null ? recorded : Option.some(dispatched)
      if (Option.isNone(intent))
        return yield* ExternalReceipt.unreadableDispatch({ runId, threadId: input.threadId, agent: input.agent, cause: 'no dispatch intent' })
      // A later drive that dispatched again owns the turn: a drive still alive past its lease never launches beside it.
      if (!Option.exists(recorded, each => each.nonce === intent.value.nonce)) return yield* ExternalReceipt.lostDispatch(intent.value)
      yield* scope.record(launchStep, { nonce: intent.value.nonce, account: yield* Ref.get(currentAccount) })
      const kept = yield* dispatchRecord
      if (!Option.exists(kept.launch, launch => launch.nonce === intent.value.nonce))
        return yield* ExternalReceipt.unreadableDispatch({ runId, threadId: input.threadId, agent: input.agent, cause: 'the launch was not recorded' })
    })

    /**
     * The turn's own receipt: the process outcome and every field the turn decides from, committed once, before any of it
     * is interpreted. A replay answers `external` from this row, so the drive that resumes a run settles exactly as the
     * drive that ran it did — one usage row, one session, one failure, no second CLI.
     */
    // A page that did not send this turn follows it from its first step, as it follows a native turn's (web `StartedRun`).
    if (scope.mode !== 'replay') yield* deps.publish({ _tag: 'StepStarted', runId, threadId: input.threadId, step: (yield* Ref.get(step)) + 1 })
    const receipt: ExternalTurnReceipt = yield* activity(
      externalStep,
      () =>
        Effect.gen(function* () {
          const followed: RanProcess | null = Option.getOrNull(yield* reattached)
          const ran: RanProcess = yield* (followed === null || followed.cut !== undefined ? attempts(followed) : followedEnd(followed)).pipe(
            Effect.ensuring(endCompactSpan('unfinished')),
          )
          const { cut: _cut, ...result } = ran
          const stopped = yield* Ref.get(modelStop)

          return ExternalReceipt.of({
            intent: dispatched,
            result: stopped === null ? result : { ...result, modelStop: stopped },
            sessionId: yield* Ref.get(sessionId),
            toolCalls: yield* Ref.get(toolCalls),
            failure: yield* Ref.get(failure),
          })
        }),
      { output: ExternalTurnReceipt },
    )
    // The receipt is stored: only now may the keeper drop its spool and exit. A crash before this line leaves the keeper
    // (or its spool) for the next drive to settle the turn from; a replay of a settled turn finishes it again, harmlessly.
    // The reports this turn read are no longer proof of anything: the receipt carries what they named.
    yield* releaseReportDirs()
    if (deps.keeperHome !== null && scope.mode !== 'replay')
      yield* KeeperClient.finish({ home: deps.keeperHome, runId }).pipe(
        withPlatform,
        Effect.catchCause(cause => Effect.logWarning('the keeper of a settled turn was not finished; the boot sweep removes its spool', { cause })),
      )
    const settled = ExternalReceipt.read(receipt)
    if (Option.isNone(settled)) return yield* ExternalReceipt.unreadableReceipt({ runId, threadId: input.threadId, agent: input.agent })
    // A cancel that arrived while the CLI ran applies here, before its outcome is interpreted.
    yield* activity('settle', () => Effect.succeed({}), { output: Schema.Struct({}) })
    // Everything below reads the receipt and nothing else: the drive that replays this run filled no ref it could read.
    const outcome = settled.value.result
    const storedSession = settled.value.sessionId
    const reportedFailure = settled.value.failure
    const worked = (yield* Ref.get(produced)) > 0
    // What a worker's turn wrote stays on that worker: going on elsewhere would go on without it.
    const elsewhere = worked && (yield* Ref.get(currentHost)) !== 'local'
    const goesOn =
      outcome.refusal !== undefined && scope.mode === 'forward' && isolation === undefined && !elsewhere
        ? yield* deps.goOn({ runId, threadId: input.threadId, worked }).pipe(Effect.provideService(Kernel, kernel))
        : false

    const wayOut = () => {
      if (outcome.refusal === 'quota') return (worked ? planStopHint : quotaHint)({ ...endedTurnOf(input), goesOn })
      if (outcome.refusal === 'auth' && typeof outcome.account === 'string')
        return signInHint({ ...endedTurnOf(input), goesOn, worked, account: outcome.account })

      return failureHint({ binary: deps.binary, threadId: input.threadId, agent: input.agent, fullAccess, asks, protocolHint: deps.protocol.failureHint })
    }

    if (outcome.planStop !== undefined)
      return yield* new ExternalAgentFailure({ message: outcome.planStop, hint: planStopHint({ ...endedTurnOf(input), goesOn }) })
    // A CLI that moved the session to a model this installation does not allow its account: the switch is the CLI's own,
    // so the turn fails on it rather than taking it for the model a thread runs. Another account would switch too.
    if (outcome.modelStop !== undefined)
      return yield* new ExternalAgentFailure({ message: outcome.modelStop, hint: modelStopHint({ ...endedTurnOf(input), account: outcome.account ?? null }) })
    if (reportedFailure !== null) {
      // A normalized provider failure is already the whole message: the report replaced the gateway's page with one fixed
      // diagnostic, and the CLI's stderr for that failure is the page itself, so neither is appended and nothing restarts.
      if (normalizedProviderFailure(reportedFailure))
        return yield* new ExternalAgentFailure({
          message: reportedFailure,
          hint: 'The provider failed, not the turn: nothing is left running here. Call agent.run again once the provider answers (`notre doctor` shows the CLI versions), and check any effects the turn already ran.',
        })
      return yield* new ExternalAgentFailure({
        message: `the external agent reported a failure: ${reportedFailure}${outcome.stderr === '' ? '' : ` (stderr: ${outcome.stderr})`}`,
        hint: wayOut(),
      })
    }
    // The worker killed the turn at its limit: that is a timeout, not a crash, and the recovery path raises the limit.
    if (outcome.timedOutAfterMs !== undefined)
      return yield* new ExternalAgentFailure({
        message: `the external agent on ${outcome.ranOn ?? 'the worker'} timed out after ${Duration.format(Duration.millis(outcome.timedOutAfterMs))}; the worker stopped it and its edits there were not applied`,
        hint: 'Raise the limit with `notre config set plugins.builtin.agent-runtimes.config.remoteTurnTimeoutMs <ms>`, then call agent.run again.',
      })
    // An API-key login needs its key in the environment, and `oidc` (the built-in default) removes it: name the setting
    // rather than the sign-in this login does not need.
    if (deps.protocol.id === vibeProtocolId && deps.auth === 'oidc' && /Missing MISTRAL_API_KEY/i.test(outcome.stderr))
      return yield* new ExternalAgentFailure({
        message: `the external agent exited with ${outcome.exitCode === null ? 'a signal' : `code ${outcome.exitCode}`}${outcome.signal === null ? '' : ` (${outcome.signal})`} (stderr: ${outcome.stderr})`,
        hint: 'This Vibe sign-in has no browser sign-in, and `agent-runtimes.auth` oidc (the default) removes its API key from the turn. For the subscription, run `notre accounts sign-in <account>` (or `VIBE_CLI_OIDC_ENABLED=1 vibe --setup`) and choose browser sign-in; to keep paying with the CLI’s own API key, run `notre config set agent-runtimes.auth cli`. Then call agent.run again.',
      })
    // A CLI that traps the signal that stopped it ends the turn itself: it says so on its stderr and exits non-zero
    // (Vibe's `Stopped: terminated`, exit 3), so its exit code alone is not a failure. The report it wrote named no
    // failure — the branch above would have taken it — and a CLI whose stream carried its turn answered before it
    // stopped: that turn settles with what it did instead of reading failed (run 0e2208a5, thread 8d5f1805).
    const stopped = outcome.signal === null && outcome.exitCode !== 0 ? (deps.protocol.stoppedBy?.(outcome.stderr) ?? null) : null
    if (stopped !== null && outcome.events === 0)
      return yield* new ExternalAgentFailure({
        message: `the external agent was stopped before it answered (${stopped}), so this turn has no answer`,
        hint: failureHint({ binary: deps.binary, threadId: input.threadId, agent: input.agent, fullAccess, asks, protocolHint: deps.protocol.failureHint }),
      })
    if (outcome.exitCode !== 0 && stopped === null)
      return yield* alsoPreset(
        new ExternalAgentFailure({
          message: `the external agent exited with ${outcome.exitCode === null ? 'a signal' : `code ${outcome.exitCode}`}${outcome.signal === null ? '' : ` (${outcome.signal})`}${outcome.stderr === '' ? '' : ` (stderr: ${outcome.stderr})`}`,
          hint: wayOut(),
        }),
      )
    if (stopped !== null)
      yield* Effect.logInfo('the external agent stopped its turn after answering; the run settles with what it did', {
        runId,
        agent: input.agent,
        stopped,
        exitCode: outcome.exitCode,
      })
    // A live reader waits for this before it closes the answer it streamed (`notre chat`, `-p`), as for a native turn.
    yield* deps.publish({ _tag: 'TurnFinished', runId, threadId: input.threadId, step: yield* Ref.get(step), stopReason: 'stop' })

    const output = {
      sessionId: storedSession,
      exitCode: outcome.exitCode,
      toolCalls: settled.value.toolCalls,
      account: outcome.account ?? null,
      ranOn: outcome.ranOn ?? 'local',
    }
    const counted = outcome.unhandledLines === 0 ? output : { ...output, unhandledLines: outcome.unhandledLines }
    return pinned?.quota === undefined ? counted : { ...counted, quota: pinned.quota }
  })
