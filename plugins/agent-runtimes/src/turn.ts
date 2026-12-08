import { Host } from '@maocode/host'
import type { AgentEvent } from '@maocode/agent-loop'
import { type Invocation, type InvokeError, Kernel, withInvocation } from '@maocode/kernel'
import type { TerminalNotification } from '@maocode/inbox/osc'
import { usageRecord } from '@maocode/runtime-contracts/usage'
import { reportHealth } from '@maocode/observability/health'
import { activity, approvalDigest, awaitApproval, RunScope, runsRecord } from '@maocode/runs'
import { type MessagePart, type ModelChange, modelChangePartKind, type ModelRef, messagesSend, threadsGet, threadsModel } from '@maocode/threads/contracts'
import { projectsList } from '@maocode/threads/projects'
import { approvalsGetMode, isFullAccess, workspaceRoot } from '@maocode/tools-core/contracts'
import type { ChildProcessSpawner } from 'effect/process'
import { Clock, Duration, Effect, FileSystem, Option, Path, Ref, Result, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import {
  agentExternalAccount,
  agentExternalAccountFailed,
  agentExternalRateLimits,
  type ExternalAccountLease,
  ExternalAccountUnavailable,
  ExternalAgentFailure,
  type ExternalEvent,
  type ExternalImage,
  type ExternalProtocol,
  type ExternalProtocolReport,
  ExternalProcessResult,
  type ExternalTurnInput,
  type McpGatewayServer,
  sessionMarkerKind,
  sessionSpentKind,
  type ExternalSpent,
  vibeProtocolId,
} from '@maocode/agent-runtime-contracts'
import { externalStep, ExternalReceipt, ExternalTurnReceipt, type ExternalTurnIntent, intentStep } from './external-receipt.ts'
import { ExternalThreadHistory } from './history.ts'
import { McpGatewayServers } from './mcp-gateway.ts'
import { publishAgentOsc } from './notification.ts'
import { KeeperClient } from './keeper/client.ts'
import { type KeeperOptions, type PermissionRequest, runExternalProcess, type StartedCli } from './process.ts'
import { cliModel } from './protocols.ts'
import { runCodexAppServerTurn } from './protocol-codex-app-server.ts'
import { vibeSubscriptionEnvironment } from './protocol-vibe.ts'
import { RemoteTurnNotDispatched, runRemoteExternalProcess } from './remote-process.ts'

const participantIdOf = (agent: string) => `agent:${agent}`

/** The journal key of the sandbox policy a non-full-access external turn imposes, and the policy it names. */
const approvalPolicyProgressKey = 'external-approval-policy'
const approvalPolicyLabel = 'read-only'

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
 * Where a turn on a worker asks its CLI to write its report, relative to the CLI's own working directory: `fleet.exec`
 * reads that path back from the run directory once the program ended, and the turn saves it here.
 */
const remoteReportDirectory = '.maocode-report'

const partOf = (event: ExternalEvent): MessagePart | undefined => {
  switch (event._tag) {
    case 'Text':
      return event.text.trim() === '' ? undefined : { _tag: 'Text', text: event.text }
    case 'Reasoning':
      return { _tag: 'Extension', kind: 'agent.reasoning', data: { text: event.text } }
    case 'ToolCall':
      return { _tag: 'ToolCall', callId: event.callId, tool: event.tool, input: event.input }
    case 'ToolResult':
      return { _tag: 'ToolResult', callId: event.callId, output: event.output, isError: event.isError }
    default:
      return undefined
  }
}

/**
 * The way out of a refused guarded action on a subscription runtime: this lane cannot park a call for a person, so the CLI
 * runs in a read-only sandbox and the write is denied, not queued. The hint names the native agent, never a wider mode:
 * widening permissions is the person's own decision, made on the approval-mode panel, not a fix a failure suggests.
 */
const guardedActionRoute =
  ' A CLI turn cannot ask a person, so the thread runs read-only and a guarded write is refused instead of parked. Run that action with the native agent on the same thread (agent.run without `agent`): it waits on the approval card, and runs once you approve it.'

const failureHint = (binary: string, fullAccess: boolean, protocolHint: string | undefined) =>
  `Check that ${binary} is authenticated and can run in the workspace, read its stderr in the run reason, then call agent.run again. If the CLI says its session is gone, start a fresh one: run the turn again with freshSession: true (\`mao ops run agent.run '{"threadId":"<id>","freshSession":true}'\`).${protocolHint === undefined ? '' : ` ${protocolHint}`}${fullAccess ? '' : guardedActionRoute}`

/** Quota first: a provider's rate-limit text often also says "sign in to upgrade". */
const refusalOf = (text: string): 'quota' | 'auth' | null => {
  if (/usage limit|rate[ _-]?limit|limit reached|hit your limit|quota|out of credits|insufficient_quota|\b429\b/i.test(text)) return 'quota'
  if (/not logged in|please run \/login|unauthori[sz]ed|authenticat|\b401\b|invalid api key|login required|not signed in/i.test(text)) return 'auth'
  return null
}

const noAccount: ExternalAccountLease = { account: null, environment: {} }

const artifactScheme = 'artifact:'

/** What `artifacts.get` answers with `include: "base64"`, read by id: the artifacts plugin is another plugin's. */
const decodeArtifactBytes = Schema.decodeUnknownOption(Schema.Struct({ base64: Schema.NullOr(Schema.String) }))

/** A picture's file name inside the turn's directory: its own name's safe characters, numbered so two never clash. */
const imageFileName = (index: number, name: string | undefined) => `${index + 1}-${(name ?? 'image').replace(/[^\w.-]+/g, '_').slice(-80)}`

/**
 * What one strict quota admission committed: the account and host a check proved, the reset a spent plan holds the turn
 * for, or a fixed refusal with its way out. The lease's environment selects a CLI profile and is deliberately not here:
 * it is read again, by account id, immediately before the CLI starts.
 */
const QuotaAdmission = Schema.Union([
  Schema.TaggedStruct('ready', { account: Schema.String, host: Schema.String, quota: Schema.optionalKey(Schema.Literal('unreported')) }),
  Schema.TaggedStruct('held', { until: Schema.Number }),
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
  const hint = failure.hint ?? 'Check the account plugin and the accounts it leases (`mao accounts list`), then call agent.run again.'
  if (failure._tag === 'ExternalAccountUnavailable' || failure._tag === 'ResolutionError' || failure._tag === 'InvalidInput')
    return { message: failure.message, hint }
  if (failure._tag === 'OperationDenied' || failure._tag === 'ApprovalRequired')
    return { message: `the account seam refused the quota check: ${failure.reason}`, hint }
  return { message: `the account seam failed: ${failure._tag}`, hint }
}

/** What one account attempt did: an outcome, or the refusal that proves the worker never started it. */
type AttemptOutcome = { readonly _tag: 'Ran'; readonly result: ExternalProcessResult } | { readonly _tag: 'Absent'; readonly refusal: RemoteTurnNotDispatched }

export interface TurnDeps {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  readonly fileSystem: FileSystem.FileSystem
  readonly path: Path.Path
  readonly binary: string
  readonly args: ReadonlyArray<string>
  readonly protocol: ExternalProtocol
  readonly model: string | undefined
  /** Accounts tried per turn when the account plugin reports a refused one (quota, sign-in). */
  readonly accountAttempts: number
  readonly auth: 'cli' | 'oidc'
  /** A program run once on the worker, in the run directory, before a remote turn's CLI (`remoteSetup`); absent by default. */
  readonly remoteSetup: ReadonlyArray<string> | undefined
  /** How long a turn on a fleet worker may run before the worker kills its process group. */
  readonly remoteTurnTimeoutMs: number
  /** Whether a local CLI loads the person's own global instructions; false applies `protocol.withoutGlobalInstructions`. */
  readonly globalInstructions: boolean
  /** maocode's MCP server, handed to each CLI turn that runs on this machine; absent when the gateway is off. */
  readonly mcpGateway: McpGatewayServer | undefined
  /** The root of the plain chats' own directories (`PlainChatRoot`); unset, a plain chat's turn is refused. */
  readonly plainChatRoot: string | undefined
  readonly publish: (event: AgentEvent) => Effect.Effect<void>
  readonly register: (run: { readonly runId: string; readonly thread: string; readonly started: StartedCli }) => void
  readonly unregister: (runId: string) => void
  /**
   * The installation home a local CLI turn's keeper records itself under, or null to run the CLI in this process as
   * before (a runtime nobody gave a home: a test, a third-party boot).
   */
  readonly keeperHome: string | null
}

/** How long a keeper waits for a server to re-attach before it stops its CLI: a takeover re-attaches within seconds. */
const keeperAttachTimeoutMs = 60_000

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
          message: `could not create the plain chat's own directory: ${error.message}`,
          hint: 'Check that the installation home is writable, or pick a folder for this thread (its folder chip, or mao threads set-project).',
        }),
    ),
  )
  return directory
})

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
        hint: `Run the turn on the runtime that serves that provider (agent.run { agent: "<provider>", model: "${asked}" }), or pick a ${input.agent} model (mao models list shows the ones this installation can reach).`,
      })
    if (asked !== undefined && deps.protocol.takesModel === false)
      return yield* new ExternalAgentFailure({
        message: `${deps.protocol.id} has no way to take a model, so the turn cannot run ${asked}`,
        hint: `Clear the model for this turn (agent.run without \`model\`), or run the model on a runtime whose CLI takes one (mao models list names them).`,
      })
    /**
     * The alias this turn runs. An explicit request wins; else the alias the session was opened with, because a CLI that
     * refuses `--model` on a resume (Vibe) keeps running that one; else what this runtime's profile configures. Naming
     * the session's alias keeps the turn's messages, its usage and its next marker on the model that really answered.
     */
    const runModel = (asked === undefined ? (input.sessionModel ?? deps.model) : Option.getOrUndefined(cli)) ?? null
    const history = yield* ExternalThreadHistory.messages(input.threadId)
    const range = { after: input.after, through: input.through, agent: input.agent }
    const prompt = ExternalThreadHistory.promptOf(history, range)
    /** The pictures this CLI receives itself; a text-only CLI is told about each one in the prompt instead. */
    const pictures = deps.protocol.images === true ? ExternalThreadHistory.imagesOf(history, range) : []
    if (prompt.trim() === '')
      return yield* new ExternalAgentFailure({
        message: `no pending messages for ${input.agent} on thread ${input.threadId}`,
        hint: 'Post a message with messages.send, then call agent.run.',
      })
    // As the agent, in the thread: a per-thread workspace plugin resolves this thread's directory, not the project's. A
    // plain chat has no folder, and its workspace refuses to name one; its CLI runs in the chat's own empty directory.
    const chatDirectory = yield* plainChatDirectory(deps, input.threadId, as)
    const root = chatDirectory === undefined ? yield* kernel.invoke(workspaceRoot, {}).pipe(withInvocation(as)) : { root: chatDirectory }
    /**
     * The folders a person added to maocode, which this CLI may reach beside the thread's own working directory: a CLI's
     * tools start confined to the directory it runs in, so a restricted thread could not even read a sibling project the
     * person added, and an agent had to be handed every file by hand (a file written in one project could not be read,
     * copied or shown from a thread in another). The person's own list decides — a folder never added to maocode is
     * not handed over — and the thread's own root is left out, because the CLI already starts in it. A worker run gets
     * none of them: those paths live on this machine.
     */
    const projectDirectories = yield* kernel.invoke(projectsList, {}).pipe(
      withInvocation(as),
      Effect.map(listed => listed.projects.filter(project => project.path !== root.root).map(project => project.path)),
      Effect.orElseSucceed(() => []),
    )
    // Only a full-access thread lets the CLI pass its own auto-approve flag. Without the approvals plugin nothing is
    // approved, so a turn that needs a tool is refused instead of running unasked.
    const approvalsLoaded = Option.isSome(yield* Effect.option(kernel.operation(approvalsGetMode.id)))
    const mode = approvalsLoaded ? (yield* kernel.invoke(approvalsGetMode, { thread: input.threadId }).pipe(withInvocation(as))).mode : 'restricted'
    const fullAccess = mode !== 'restricted' && isFullAccess(mode)
    /**
     * The policy this turn starts its CLI under, journaled once before the process exists, under a key a reader can find:
     * a subscription turn cannot park a guarded action, so a non-full-access thread runs read-only and the write is refused.
     * It is a `Progress` entry rather than a warning because a person never reads the server log (quality-web-real finding 3).
     */
    if (!fullAccess) yield* scope.progress({ key: approvalPolicyProgressKey, label: approvalPolicyLabel, phase: 'started' })
    /**
     * A CLI that can ask mid-turn (the Codex app-server) asks the person on this run's own approval card, live: its process
     * waits for the answer, which is journaled under the call and its digest, so a replay of the same call never asks
     * twice. A cancel while it waits answers no.
     */
    const askPermission =
      fullAccess || !approvalsLoaded
        ? undefined
        : (request: PermissionRequest) => {
            const asked = { tool: request.tool, input: request.input, cwd: root.root, agent: input.agent }
            return awaitApproval(`${input.agent} wants to run ${request.tool}`, {
              key: `cli:${request.callId}:${approvalDigest(asked).slice(0, 12)}`,
              request: asked,
              live: true,
            }).pipe(
              Effect.provideService(RunScope, scope),
              Effect.map(decision => decision._tag === 'Approved'),
              Effect.catch(() => Effect.succeed(false)),
            )
          }
    const sessionId = yield* Ref.make<string | null>(input.sessionId)
    /**
     * What the session marker stores: the account the session was opened under, and the model it was opened with, which a
     * CLI that refuses `--model` on a resume (Vibe) keeps running. A turn that selected no model leaves the key out, so
     * the next turn reads "unknown" and the marker stays the shape a turn without a model always had.
     */
    const markerData = (session: string, account: string | null) =>
      runModel === null ? { agent: input.agent, sessionId: session, account } : { agent: input.agent, sessionId: session, account, model: runModel }
    const model = yield* Ref.make<string | null>(null)
    const failure = yield* Ref.make<string | null>(null)
    /**
     * The running totals the CLI last reported (`Usage.ledger`): its process's, from zero each process, and its session's,
     * from what the thread kept for the session this attempt resumes.
     */
    const noSpend: ExternalSpent = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costMicros: 0 }
    const processSpent = yield* Ref.make(noSpend)
    const sessionSpent = yield* Ref.make(noSpend)
    const toolCalls = yield* Ref.make(0)
    /** Content messages posted (not session markers): a refused account is retried only before any. */
    const produced = yield* Ref.make(0)
    const currentAccount = yield* Ref.make<string | null>(null)
    /** The worker the leased profile lives on, `local` for this machine: the receipt's machine. */
    const currentHost = yield* Ref.make('local')
    const accountsLoaded = Option.isSome(yield* Effect.option(kernel.operation(agentExternalAccount.id)))
    const rateLimitsLoaded = Option.isSome(yield* Effect.option(kernel.operation(agentExternalRateLimits.id)))
    /** The account request for this turn: the model it will ask for, when one is known, so only profiles listing it answer. */
    const accountRequest = (exclude: ReadonlyArray<string>) => {
      const request = { agent: input.agent, threadId: input.threadId, exclude: [...exclude] }
      return runModel === null ? request : { ...request, model: runModel }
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
    const boundTurn = input.strictQuota === true || binding !== undefined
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
      const policy = vibeAuth === undefined ? {} : { vibeAuth }
      if (binding !== undefined) return { ...request, ...policy, strictQuota: true, requiredAccount: pinned === null ? binding.account : pinned.account }
      if (input.strictQuota !== true) return pinned === null ? { ...request, ...policy } : { ...request, ...policy, requiredAccount: pinned.account }
      return pinned === null ? { ...request, ...policy, strictQuota: true } : { ...request, ...policy, strictQuota: true, requiredAccount: pinned.account }
    }
    const lease = (exclude: ReadonlyArray<string>) =>
      accountsLoaded
        ? kernel.invoke(agentExternalAccount, leaseRequest(exclude)).pipe(
            withInvocation(as),
            // The run reason carries only the message, so the way out goes in it too.
            Effect.catchTag('ExternalAccountUnavailable', error =>
              Effect.fail(new ExternalAgentFailure({ message: `${error.message}. ${error.hint}`, hint: error.hint })),
            ),
          )
        : boundTurn
          ? Effect.fail(
              new ExternalAgentFailure({
                message:
                  binding === undefined
                    ? `a strict ${input.agent} turn has no account plugin, so it cannot prove an account's quota headroom`
                    : `${input.agent} was bound to ${binding.account} on ${binding.workerId}, and no account plugin is loaded, so that account cannot be leased`,
                hint: 'Load the account plugin (`mao plugins enable ai-accounts`), sign an account in (`mao accounts login <account>`), then call agent.run again.',
              }),
            )
          : Effect.succeed(noAccount)

    /** The model the thread last recorded; undefined until the first answer of this turn reads it. */
    const recorded = yield* Ref.make<ModelRef | null | undefined>(undefined)
    /** Which message of this turn the next one is, for the step stamp that names its model. */
    const step = yield* Ref.make(0)
    /** What the CLI last reported on this turn's stream, else the model this turn asked for. */
    const reportedModel = () => Effect.map(Ref.get(model), reported => reported ?? runModel)
    /** The model a message answers on: the reported or configured one, else the protocol's default. */
    const modelRefOf = (reported: string | null): ModelRef => ({ model: reported ?? deps.protocol.defaultModel, provider: input.agent, effort: null })
    /**
     * The change the CLI's model makes against the thread's, carried by the first message that answers on it: the model
     * the CLI reported, else the one this runtime was configured with, else its default (said so in `detail`).
     */
    const modelChange = Effect.gen(function* () {
      const reported = yield* reportedModel()
      const to = modelRefOf(reported)
      const known = yield* Ref.get(recorded)
      const from =
        known !== undefined
          ? known
          : yield* kernel.invoke(threadsModel, { thread: input.threadId }).pipe(
              withInvocation(as),
              Effect.map(report => report.current),
              Effect.orElseSucceed(() => null),
            )
      yield* Ref.set(recorded, to)
      if (from !== null && from.model === to.model && from.provider === to.provider) return undefined
      const change: ModelChange = {
        from,
        to,
        reason: from === null ? 'initial' : 'selected',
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

    const post = (parts: ReadonlyArray<MessagePart>) => {
      const [first, ...rest] = parts
      if (first === undefined) return Effect.void
      const nonEmpty: [MessagePart, ...Array<MessagePart>] = [first, ...rest]
      return Effect.asVoid(kernel.invoke(messagesSend, { thread: input.threadId, parts: nonEmpty }).pipe(withInvocation(as)))
    }

    /**
     * Who paid and which project the call belongs to, for the usage row: the lease this attempt ran under, and the
     * thread's project. Either is left out when unknown, so the row groups under "no account" / "no project".
     */
    const attribution = (account: string | null) => (input.project === undefined ? accountOf(account) : { ...accountOf(account), project: input.project })

    /**
     * Applies a CLI's events in stream order. `live` false replays lines an earlier server already applied (a re-attached
     * keeper): the turn's state is rebuilt, nothing is posted, published or recorded twice.
     */
    const applyEvents = (events: ReadonlyArray<ExternalEvent>, live: boolean) =>
      Effect.gen(function* () {
        const effect = <E, R>(each: Effect.Effect<void, E, R>) => (live ? each : Effect.void)
        const parts: Array<MessagePart> = []
        // Events are applied in stream order: a session marker or usage line must land before the parts on the same line.
        // oxlint-disable-next-line effect-antislop/no-sequential-effect-yield-in-loop
        for (const event of events) {
          if (event._tag === 'Session') {
            // A protocol may name its session on every line (opencode does): the marker records a change, not a line.
            const previous = yield* Ref.get(sessionId)
            yield* Ref.set(sessionId, event.sessionId)
            if (event.sessionId !== previous)
              yield* effect(post([{ _tag: 'Extension', kind: sessionMarkerKind, data: markerData(event.sessionId, yield* Ref.get(currentAccount)) }]))
            continue
          }
          if (event._tag === 'Model') {
            yield* Ref.set(model, event.model)
            continue
          }
          if (event._tag === 'Failure') {
            yield* Ref.set(failure, event.message)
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
            continue
          }
          if (event._tag === 'Usage') {
            // A running total counts only what it grew by since the previous one of the same process or session.
            const ledger = event.ledger === 'process' ? processSpent : event.ledger === 'session' ? sessionSpent : undefined
            const spent =
              ledger !== undefined
                ? yield* Ref.modify(ledger, before => [
                    {
                      inputTokens: Math.max(0, event.inputTokens - before.inputTokens),
                      outputTokens: Math.max(0, event.outputTokens - before.outputTokens),
                      cachedTokens: Math.max(0, event.cachedTokens - before.cachedTokens),
                      costMicros: Math.max(0, event.costMicros - before.costMicros),
                    },
                    { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cachedTokens: event.cachedTokens, costMicros: event.costMicros },
                  ])
                : event
            const current = yield* Ref.get(sessionId)
            // The session's new total rides beside its marker, so the next turn resuming it records only its own spend.
            if (event.ledger === 'session' && current !== null)
              yield* post([
                {
                  _tag: 'Extension',
                  kind: sessionSpentKind,
                  data: {
                    agent: input.agent,
                    sessionId: current,
                    spent: { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cachedTokens: event.cachedTokens, costMicros: event.costMicros },
                  },
                },
              ])
            if ((spent.inputTokens === 0 && spent.outputTokens === 0 && spent.costMicros === 0) || !live) continue
            const account = yield* Ref.get(currentAccount)
            yield* kernel
              .invoke(usageRecord, {
                provider: event.provider,
                model: event.model ?? (yield* Ref.get(model)) ?? runModel ?? deps.protocol.defaultModel,
                thread: input.threadId,
                ...attribution(account),
                inputTokens: spent.inputTokens,
                outputTokens: spent.outputTokens,
                cachedTokens: spent.cachedTokens,
                // A CLI runtime reports reads only; a write is its own cache's business.
                cacheWriteTokens: 0,
                costMicros: spent.costMicros,
                measured: true,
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
                      hint: 'Check that the SQLite database under MAOCODE_HOME is writable (usage.report shows what was recorded), then retry.',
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
            yield* effect(scope.progress({ key: event.callId, label: event.tool, phase: 'started' }))
            yield* effect(deps.publish({ _tag: 'ToolCalled', ...base, callId: event.callId, operationId: event.tool, input: event.input }))
          }
          if (event._tag === 'ToolResult') {
            yield* effect(scope.progress({ key: event.callId, label: null, phase: event.isError ? 'failed' : 'succeeded' }))
            yield* effect(deps.publish({ _tag: 'ToolFinished', ...base, callId: event.callId, isError: event.isError }))
          }
          // A live reader (`mao chat`, `-p`) renders text from deltas only: without one the answer never reaches it.
          if (event._tag === 'Text' && event.text.trim() !== '') yield* effect(deps.publish({ _tag: 'TextDelta', ...base, delta: event.text }))
          const part = partOf(event)
          if (part !== undefined) parts.push(part)
          if (event._tag === 'ToolCall') yield* Ref.update(toolCalls, count => count + 1)
        }
        if (parts.length > 0) {
          yield* Ref.update(produced, count => count + 1)
          const change = yield* modelChange
          // Every message names the model it answers on, as the agent loop's steps do: a long thread read from its last
          // page, without the change part far above it, still says which model wrote it.
          const stamp: MessagePart = {
            _tag: 'Extension',
            kind: stepPartKind,
            data: { runId, step: yield* Ref.updateAndGet(step, count => count + 1), promptThrough: input.through, model: modelRefOf(yield* reportedModel()) },
          }
          parts.unshift(...(change === undefined ? [stamp] : [stamp, { _tag: 'Extension' as const, kind: modelChangePartKind, data: change }]))
        }
        yield* effect(post(parts))
      })
    const onEvents = (events: ReadonlyArray<ExternalEvent>) => applyEvents(events, true)
    const onReplayed = (events: ReadonlyArray<ExternalEvent>) => applyEvents(events, false)

    /**
     * Which escape of this turn the next terminal notification is: one key per escape, not per turn. The counter spans
     * the whole run, so an escape printed again after a retried account does not reuse the key of the first attempt.
     */
    let escapeIndex = 0
    /** The CLI asked for attention with a terminal escape: one neutral event for the user, sourced to this agent and thread. */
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
            hint: `Check that ${deps.binary} is version 3 or later and that the ${report.flag} directory is writable, then retry the turn.`,
          })
        const decoded = decodeReport(text.value)
        if (Option.isNone(decoded))
          return yield* reportHealth({
            source: 'agent.external.report',
            problem: `the external agent CLI wrote a report this runtime cannot read (${report.file})`,
            hint: 'Update maocode and the CLI together: the report format is part of the version this runtime was written for.',
          })
        yield* onEvents(report.read(decoded.value))
      })

    const report = deps.protocol.report

    /**
     * A directory for one attempt's CLI report, removed however that attempt ends. The CLI writes it there itself; none is
     * asked for when the protocol reports everything on its stream.
     */
    /** The filesystem this runtime was built with, for the CLI runners and the keeper client. */
    const withPlatform = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provideService(FileSystem.FileSystem, deps.fileSystem), Effect.provideService(Path.Path, deps.path))
    /** Directories a keeper removes once its CLI ended: the turn's own release leaves them, the CLI may outlive this server. */
    const keeperOwned = new Set<string>()
    const withReportDir = <A, E, R>(use: (dir: string | null) => Effect.Effect<A, E, R>): Effect.Effect<A, E | ExternalAgentFailure, R> =>
      report === undefined
        ? use(null)
        : Effect.acquireUseRelease(
            deps.fileSystem.makeTempDirectory({ prefix: 'maocode-agent-runtimes-' }).pipe(
              Effect.mapError(
                error =>
                  new ExternalAgentFailure({
                    message: `could not create a directory for the CLI's report: ${error.message}`,
                    hint: 'Check that the system temporary directory is writable (TMPDIR), then retry agent.run.',
                  }),
              ),
            ),
            use,
            dir => Effect.ignore(deps.fileSystem.remove(dir, { recursive: true })),
          )

    const isolate = deps.globalInstructions ? undefined : deps.protocol.withoutGlobalInstructions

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
            deps.fileSystem.makeTempDirectory({ prefix: 'maocode-agent-instructions-' }).pipe(
              Effect.mapError(
                error =>
                  new ExternalAgentFailure({
                    message: `could not create a directory to run the CLI without global instructions: ${error.message}`,
                    hint: 'Check that the system temporary directory is writable (TMPDIR), or run `mao config set plugins.builtin.agent-runtimes.config.globalInstructions true`, then retry agent.run.',
                  }),
              ),
            ),
            dir => use(isolate(dir), dir),
            dir => (keeperOwned.has(dir) ? Effect.void : Effect.ignore(deps.fileSystem.remove(dir, { recursive: true }))),
          )

    /**
     * The pending pictures, read from the artifact store and written into the thread workspace's `.tmp` for one local
     * attempt, removed however it ends. A worker cannot read this machine's files, and a picture that cannot be read
     * leaves the whole turn on the text prompt, which names every picture and the `vision.look` tool.
     */
    const withImages = <A, E, R>(local: boolean, use: (images: ReadonlyArray<ExternalImage>) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R | Kernel> => {
      if (!local || pictures.length === 0) return use([])
      const directory = deps.path.join(root.root, '.tmp', 'maocode-images', runId)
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
     * The keeper a local CLI turn runs under (plans/03-harness.md, zero-downtime restart): its CLI then outlives this
     * server when the server hands its port over. Not for a CLI that writes a report file (the file is read from a
     * directory this attempt owns), one that keeps a session server (`promptOnSession`), or one that asks before a call:
     * the keeper takes the CLI's whole stdin up front and has no way to carry a later answer.
     */
    const keeperFor = (options: {
      readonly local: boolean
      readonly account: string | null
      readonly images: ReadonlyArray<ExternalImage>
      readonly instructionsDirectory: string | null
    }): KeeperOptions | undefined => {
      if (deps.keeperHome === null || !options.local || report !== undefined || deps.protocol.promptOnSession === true) return undefined
      if (askPermission !== undefined && deps.protocol.permissionPrompt !== undefined) return undefined
      const cleanup = [
        ...(options.images.length === 0 ? [] : [deps.path.join(root.root, '.tmp', 'maocode-images', runId)]),
        ...(options.instructionsDirectory === null ? [] : [options.instructionsDirectory]),
      ]
      for (const directory of cleanup) keeperOwned.add(directory)
      return { home: deps.keeperHome, runId, account: options.account, cleanup, attachTimeoutMs: keeperAttachTimeoutMs }
    }

    /**
     * The keeper a previous server left for this run, when one still runs: this drive re-attaches to it instead of
     * starting a CLI. The lines that server already applied are replayed to rebuild the turn's state, the rest are live.
     */
    const reattached = Effect.gen(function* () {
      if (deps.keeperHome === null) return Option.none<ExternalProcessResult>()
      // A turn that asks mid-turn never starts under a keeper: attaching would take a CLI whose stdin cannot be answered.
      if (askPermission !== undefined && deps.protocol.permissionPrompt !== undefined) return Option.none<ExternalProcessResult>()
      const record = yield* KeeperClient.find({ home: deps.keeperHome, runId }).pipe(withPlatform)
      if (Option.isNone(record)) return Option.none<ExternalProcessResult>()
      yield* Ref.set(currentAccount, record.value.account)
      yield* Ref.set(currentHost, 'local')
      const result = yield* runExternalProcess(deps.spawner, {
        binary: deps.binary,
        extraArgs: deps.args,
        cwd: root.root,
        environment: {},
        protocol: deps.protocol,
        prompt,
        sessionId: null,
        model: runModel,
        exportDir: null,
        fullAccess,
        register: (started: StartedCli) => deps.register({ runId, thread: input.threadId, started }),
        unregister: () => deps.unregister(runId),
        onEvents,
        onReplayed,
        onNotifications,
        keeper: { home: deps.keeperHome, runId, account: record.value.account, cleanup: [], attachTimeoutMs: keeperAttachTimeoutMs, existing: record.value },
      }).pipe(withPlatform)
      return Option.some({ ...result, ranOn: 'local', account: record.value.account, failedAccounts: [] })
    })

    /** One CLI process per account, until one is not refused or the attempts run out. */
    const attempts = Effect.gen(function* () {
      const failed: Array<string> = []
      /**
       * A bound turn is one attempt: another account would be a different plan on a different worker than the one the
       * start named, so a refusal or an absent worker ends the turn instead of trying again.
       */
      const attemptLimit = binding === undefined ? deps.accountAttempts : 1
      /**
       * The absent-worker refusal this turn already hit, kept so a turn with no survivor names the missing worker: without
       * it, the next lease's own "no account available" would hide what really went wrong.
       */
      let notDispatched: RemoteTurnNotDispatched | null = null
      while (true) {
        // Re-leased through the same request, so a caller's pinned account, the model and the quota rule stay as asked.
        const leased = yield* lease(failed).pipe(
          Effect.mapError(error =>
            notDispatched === null
              ? error
              : new ExternalAgentFailure({
                  message: notDispatched.message,
                  hint: `${notDispatched.hint} The next account could not take the turn either: ${error.message}`,
                }),
          ),
        )
        // A strict turn runs the account it proved, on the host it proved it on: a lease that moved is a refusal, never a
        // start. This is also where the profile environment is read, so it never had to be journaled.
        if (pinned !== null && (leased.account !== pinned.account || (leased.host ?? 'local') !== pinned.host))
          return yield* new ExternalAgentFailure({
            message:
              leased.account === pinned.account
                ? `${input.agent} was proved ready on ${pinned.account} on ${pinned.host}, but that profile is now leased on ${leased.host ?? 'local'}, so this turn was not started`
                : `${input.agent} was proved ready on ${pinned.account}, but the account seam now leases ${leased.account ?? 'no account'}, so this turn was not started`,
            hint: 'Call agent.run again: it checks the account before it starts anything. `mao accounts list` shows where each account lives.',
          })
        // A CLI session lives in the profile that created it: another account starts fresh.
        const resumable = leased.account === (input.sessionAccount ?? null) ? input.sessionId : null
        yield* Ref.set(currentAccount, leased.account)
        yield* Ref.set(currentHost, leased.host ?? 'local')
        yield* Ref.set(sessionId, resumable)
        yield* Ref.set(failure, null)
        const producedBefore = yield* Ref.get(produced)
        // A lease naming a worker means the profile (and its quota) lives there: the CLI runs in that worker's snapshot.
        const host = leased.host
        const local = host === undefined || host === 'local'
        const attempt = (
          exportDir: string | null,
          instructions: Readonly<Record<string, string>>,
          instructionsDirectory: string | null,
          images: ReadonlyArray<ExternalImage>,
        ) =>
          Effect.gen(function* () {
            yield* Ref.set(processSpent, noSpend)
            yield* Ref.set(sessionSpent, resumable !== null && resumable === input.sessionId ? (input.sessionSpent ?? noSpend) : noSpend)
            const leasedEnvironment =
              deps.protocol.id === vibeProtocolId && deps.auth === 'oidc' ? { ...leased.environment, ...vibeSubscriptionEnvironment } : leased.environment
            const request = {
              binary: deps.binary,
              extraArgs: deps.args,
              cwd: root.root,
              environment: { ...leasedEnvironment, ...instructions },
              protocol: deps.protocol,
              prompt: images.length === 0 ? prompt : ExternalThreadHistory.promptOf(history, { ...range, images: true }),
              images,
              sessionId: resumable,
              fullAccess,
              // A worker's `mao mcp serve` would reach another installation: the remote runner never passes it on.
              mcpGateway: deps.mcpGateway === undefined ? undefined : McpGatewayServers.forTurn(deps.mcpGateway, { threadId: input.threadId, runId }),
              model: runModel,
              effort: input.reasoningEffort ?? null,
              askPermission,
              editsAllowed: mode === 'auto-edit',
              exportDir,
              // A worker's snapshot has none of the projects this machine's person added.
              directories: local ? projectDirectories : [],
              register: (started: StartedCli) => deps.register({ runId, thread: input.threadId, started }),
              unregister: () => deps.unregister(runId),
              onEvents,
              onNotifications,
              keeper: keeperFor({ local, account: leased.account, images, instructionsDirectory }),
            }
            if (!local && deps.protocol.promptOnSession === true)
              return yield* new ExternalAgentFailure({
                message: `${deps.protocol.id} keeps a server per thread, which a worker cannot run for this turn (account ${leased.account ?? 'none'} lives on ${host})`,
                hint: 'Run this account on the machine that serves maocode, or name the codex runtime (codex exec) for an account that lives on a worker.',
              })
            const run = deps.protocol.promptOnSession === true ? runCodexAppServerTurn : runExternalProcess
            // Nothing starts behind a drive that cannot prove it is the one dispatching: the intent is journaled here,
            // after every pre-dispatch refusal and before the process exists.
            yield* dispatch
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
            const outcome = yield* local
              ? Effect.map(run(deps.spawner, request).pipe(withPlatform), ran => ({ ...ran, ranOn: 'local' }))
              : runRemoteExternalProcess({
                  ...request,
                  workerId: host,
                  workspace: root.root,
                  setup: deps.remoteSetup,
                  timeoutMs: deps.remoteTurnTimeoutMs,
                  // Absent when this protocol reports nothing in a file, or when no directory was made for one.
                  report: saved,
                })
            // The report lands after the process exits, and before the outcome is read: its failure text feeds the refusal check.
            // A remote turn's report was saved into the same directory by `fleet.exec`'s `Collected`, and read the same way.
            if (report !== undefined && exportDir !== null) yield* readReport(exportDir, report, outcome.signal !== null)
            return outcome
          })
        const ran = yield* withReportDir(exportDir =>
          withInstructionScope(local, (instructions, instructionsDirectory) =>
            withImages(local, images => attempt(exportDir, instructions, instructionsDirectory, images)),
          ),
        ).pipe(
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
        const reported = yield* Ref.get(failure)
        const silent = (yield* Ref.get(produced)) === producedBefore
        const refusal =
          (reported !== null || result.exitCode !== 0) && silent && result.signal === null ? refusalOf(`${reported ?? ''}\n${result.stderr}`) : null
        if (leased.account === null || refusal === null) return { ...result, account: leased.account, failedAccounts: failed }
        const answer = yield* kernel
          .invoke(agentExternalAccountFailed, {
            agent: input.agent,
            threadId: input.threadId,
            account: leased.account,
            reason: refusal,
            message: (reported ?? result.stderr).slice(0, 500),
          })
          .pipe(withInvocation(as))
        // A strict turn keeps the account it proved: another CLI attempt inside this same started effect would spend an
        // account nobody checked. The refusal is still recorded, so routing knows the account it proved is spent.
        if (!answer.retry || failed.length + 1 >= attemptLimit || pinned !== null)
          return { ...result, account: leased.account, failedAccounts: [...failed, leased.account] }
        failed.push(leased.account)
        yield* Effect.annotateCurrentSpan({ 'account.fallback.from': leased.account, 'account.fallback.reason': refusal })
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
                hint: 'Load the account plugin (`mao plugins enable ai-accounts`), sign an account in (`mao accounts login <account>`), then call agent.run again.',
              }
            // A bound turn proves the account it was bound to, not whichever account routing would pick. The login it
            // will run is proven here too: an admission for another sign-in certifies nothing.
            const policy = vibeAuth === undefined ? {} : { vibeAuth }
            const asked =
              binding === undefined
                ? { ...accountRequest([]), ...policy, strictQuota: true }
                : { ...accountRequest([]), ...policy, strictQuota: true, requiredAccount: binding.account }
            const answer = yield* kernel.invoke(agentExternalAccount, asked).pipe(withInvocation(as), Effect.result)
            if (answer._tag === 'Failure') {
              // Only a confirmed finite quota hold names a reset: every other refusal is final, and nothing starts.
              if (answer.failure._tag === 'ExternalAccountUnavailable' && answer.failure.resetAt !== undefined)
                return { _tag: 'held' as const, until: answer.failure.resetAt }
              return { _tag: 'refused' as const, reason: 'no-account', ...admissionText(answer.failure) }
            }
            if (answer.success.account === null)
              return {
                _tag: 'refused' as const,
                reason: 'no-account',
                message: `a strict ${input.agent} turn was leased no account, so nothing proves its quota headroom`,
                hint: 'Check the account plugin routes this agent to an account (`mao accounts list`), then call agent.run again.',
              }
            // A profile living on a fleet worker is a different host: the turn runs there, so the pin keeps both.
            const ready = { _tag: 'ready' as const, account: answer.success.account, host: answer.success.host ?? 'local' }
            return answer.success.quota === undefined ? ready : { ...ready, quota: answer.success.quota }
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
      let check = 1
      while (pinned === null) {
        const admission: QuotaAdmission = yield* admit(check)
        if (admission._tag === 'ready') pinned = admission
        else if (admission._tag === 'refused') return yield* new ExternalAgentFailure({ message: admission.message, hint: admission.hint })
        else {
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
          yield* scope.wait(`quota-reset:${check}`, { kind: 'timer', until: admission.until, event: null })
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
        hint: `Start it where the account lives (execution: { workerId: "${pinned.host}", account: "${pinned.account}" }), or move that account to ${binding.workerId} first (\`mao accounts list\` shows where each one lives). Nothing ran, so retrying repeats no work.`,
      })
    if (pinned?.quota === 'unreported') yield* scope.record('quota-admission', { quota: pinned.quota, account: pinned.account, host: pinned.host })

    /**
     * The dispatch this drive recorded, and the fence every CLI start passes: one intent per drive, written before the
     * process exists. A drive that finds an intent it did not write is replaying a turn whose CLI may already have run,
     * so it reports that uncertainty instead of starting a second CLI — an absent report, a 502 or a dead pid prove
     * nothing about a side effect that already happened.
     */
    let dispatched: ExternalTurnIntent | null = null
    const dispatch = Effect.gen(function* () {
      if (dispatched !== null) return dispatched
      const recorded = yield* kernel.invoke(runsRecord, { runId }).pipe(
        withInvocation(as),
        Effect.map(record => record.entries.find(entry => entry.name === intentStep)),
        // A record that cannot be read leaves the fence a guess, and a guess must not start a CLI: refuse instead.
        Effect.mapError(error => ExternalReceipt.unreadableDispatch({ runId, threadId: input.threadId, cause: error._tag })),
      )
      const earlier = recorded === undefined ? Option.none<ExternalTurnIntent>() : ExternalReceipt.readIntent(recorded.data)
      if (Option.isSome(earlier)) return yield* ExternalReceipt.lostDispatch(earlier.value)
      const intent = ExternalReceipt.dispatch({ agent: input.agent, threadId: input.threadId })
      yield* scope.record(intentStep, intent)
      dispatched = intent
      return intent
    })

    /**
     * The turn's own receipt: the process outcome and every field the turn decides from, committed once, before any of it
     * is interpreted. A replay answers `external` from this row, so the drive that resumes a run settles exactly as the
     * drive that ran it did — one usage row, one session, one failure, no second CLI.
     */
    const receipt: ExternalTurnReceipt = yield* activity(
      externalStep,
      () =>
        Effect.gen(function* () {
          const result = Option.getOrUndefined(yield* reattached) ?? (yield* attempts)
          return ExternalReceipt.of({
            intent: dispatched,
            result,
            sessionId: yield* Ref.get(sessionId),
            toolCalls: yield* Ref.get(toolCalls),
            failure: yield* Ref.get(failure),
          })
        }),
      { output: ExternalTurnReceipt },
    )
    const settled = ExternalReceipt.read(receipt)
    if (Option.isNone(settled)) return yield* ExternalReceipt.unreadableReceipt({ runId, threadId: input.threadId })
    // A cancel that arrived while the CLI ran applies here, before its outcome is interpreted.
    yield* activity('settle', () => Effect.succeed({}), { output: Schema.Struct({}) })
    // Everything below reads the receipt and nothing else: the drive that replays this run filled no ref it could read.
    const outcome = settled.value.result
    const storedSession = settled.value.sessionId
    const reportedFailure = settled.value.failure

    if (reportedFailure !== null) {
      // A normalized provider failure is already the whole message: the report replaced the gateway's page with one fixed
      // diagnostic, and the CLI's stderr for that failure is the page itself, so neither is appended and nothing restarts.
      if (normalizedProviderFailure(reportedFailure))
        return yield* new ExternalAgentFailure({
          message: reportedFailure,
          hint: 'The provider failed, not the turn: nothing is left running here. Call agent.run again once the provider answers (`mao doctor` shows the CLI versions), and check any effects the turn already ran.',
        })
      return yield* new ExternalAgentFailure({
        message: `the external agent reported a failure: ${reportedFailure}${outcome.stderr === '' ? '' : ` (stderr: ${outcome.stderr})`}`,
        hint: failureHint(deps.binary, fullAccess, deps.protocol.failureHint),
      })
    }
    // The worker killed the turn at its limit: that is a timeout, not a crash, and the recovery path raises the limit.
    if (outcome.timedOutAfterMs !== undefined)
      return yield* new ExternalAgentFailure({
        message: `the external agent on ${outcome.ranOn ?? 'the worker'} timed out after ${Duration.format(Duration.millis(outcome.timedOutAfterMs))}; the worker killed it and its edits there were not applied`,
        hint: 'Raise the limit with `mao config set plugins.builtin.agent-runtimes.config.remoteTurnTimeoutMs <ms>`, then call agent.run again.',
      })
    // An API-key login needs its key in the environment, and `oidc` (the built-in default) removes it: name the setting
    // rather than the sign-in this login does not need.
    if (deps.protocol.id === vibeProtocolId && deps.auth === 'oidc' && /Missing MISTRAL_API_KEY/i.test(outcome.stderr))
      return yield* new ExternalAgentFailure({
        message: `the external agent exited with ${outcome.exitCode === null ? 'a signal' : `code ${outcome.exitCode}`}${outcome.signal === null ? '' : ` (${outcome.signal})`} (stderr: ${outcome.stderr})`,
        hint: 'This Vibe login uses an API key, which `agent-runtimes.auth` oidc (the default) removes from the turn: run `mao config set agent-runtimes.auth cli`, then call agent.run again. For the subscription instead, sign in with `VIBE_CLI_OIDC_ENABLED=1 vibe --setup` (browser sign-in).',
      })
    if (outcome.exitCode !== 0)
      return yield* new ExternalAgentFailure({
        message: `the external agent exited with ${outcome.exitCode === null ? 'a signal' : `code ${outcome.exitCode}`}${outcome.signal === null ? '' : ` (${outcome.signal})`}${outcome.stderr === '' ? '' : ` (stderr: ${outcome.stderr})`}`,
        hint: failureHint(deps.binary, fullAccess, deps.protocol.failureHint),
      })
    // A live reader waits for this before it closes the answer it streamed (`mao chat`, `-p`), as for a native turn.
    yield* deps.publish({ _tag: 'TurnFinished', runId, threadId: input.threadId, step: yield* Ref.get(step), stopReason: 'stop' })
    const output = {
      sessionId: storedSession,
      exitCode: outcome.exitCode,
      toolCalls: settled.value.toolCalls,
      account: outcome.account ?? null,
      ranOn: outcome.ranOn ?? 'local',
    }
    return pinned?.quota === undefined ? output : { ...output, quota: pinned.quota }
  })
