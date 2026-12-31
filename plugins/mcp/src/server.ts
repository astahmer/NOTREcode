import { withApproval } from '@notrecode/kernel/approval'
import { OperationDenied, type ProposedChange, WireError } from '@notrecode/kernel/errors'
import { CallerGrant, CallerOwner, type Invocation, type Participant, type ScopeChain, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { lockedThreads } from '@notrecode/threads/ancestry'
import { Authenticate, type Authenticated } from '@notrecode/transport'
import { withBodyLimit } from '@notrecode/transport/body-limit'
import { TurnAgent } from '@notrecode/runtime-contracts/calling-agent'
import { agentTurnPerson } from '@notrecode/runtime-contracts/turn-admission'
import { CallerTools, type CallerToolsShape, ApprovalWait } from '@notrecode/runtime-contracts/caller-tools'
import { codemodeApiId, codemodeCodeDescription, codemodeRunId } from '@notrecode/runtime-contracts/codemode-turn'
import { OnlyReads } from '@notrecode/runtime-contracts/only-reads'
import { agentPresetsResolve, type PresetOverlay, ToolPolicy } from '@notrecode/runtime-contracts/tool-policy'
import { errorHint } from '@notrecode/runtime-contracts/error-hints'
import { Context, Effect, Layer, Match, Option, Predicate, Result, Schedule, Schema, Scope, Semaphore, Sink, Stream } from 'effect'
import { McpProtocol, McpSchema, McpServer } from 'effect/ai'
import { type Headers, HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { CardApprovals } from './card-approvals.ts'
import { mcpServersAdd } from './contracts/servers.ts'
import { forwardedCallerHeader, forwardedClaimFor, mcpBodyLimit } from './forward.ts'
import { shellWord } from '@notrecode/runtime-contracts/notre-command'
import { type ResourceDescriptor, type ToolDescriptor, toolsList, type ToolsListInput } from '@notrecode/runtime-contracts/exposure'
import { presetCallOperations, toolsCall, toolsIds, toolsSurface } from './contracts/tools.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

export interface McpServeOptions {
  readonly kernel: KernelShape
  /**
   * Who an MCP client acts for when the transport carries no credentials (stdio): the installation's participant. The
   * caller itself is `{ kind: 'mcp', id: 'mcp:<client name>' }` on behalf of it, so guards treat it like an agent.
   */
  readonly onBehalfOf: Participant
  readonly scope?: ScopeChain
  /** The agent whose turn started this stdio server, as `agent:<id>` (`TurnAgent`). */
  readonly agent?: string
  /** The agent preset of the turn that started this stdio server: the preset's tool policy binds its calls. */
  readonly preset?: string
  /** Extra operation ids or `prefix.*` patterns to serve beyond the marked ones (`notre mcp serve --expose`). */
  readonly include?: ReadonlyArray<string>
  readonly exclude?: ReadonlyArray<string>
  /**
   * Operation ids or `prefix.*` patterns listed beside `tools.search`, `tools.describe` and `tools.call`, to every client:
   * the rest stays reachable through those three, and `tools/list` stays the same for the whole session. Without it the
   * configured `tools.surface` decides (`notre mcp serve --core`).
   */
  readonly core?: ReadonlyArray<string>
  /** Maps bearer tokens to participants (the HTTP endpoint). Without it a request carrying a token is refused. */
  readonly authenticate?: Authenticate['Service']
  /**
   * Operation ids this server lists alone (a Claude Code code-mode gateway lists `codemode.run`), hiding every other
   * tool from `tools/list`, meta-tools included. The catalog stays the exposed list plus `include` less `exclude`.
   */
  readonly only?: ReadonlyArray<string>
}

/** The HTTP request headers of the current MCP request (empty on stdio), placed by a global MCP middleware. */
const CallerHeaders = Context.Reference<Headers.Headers | undefined>('notrecode/mcp/CallerHeaders', { defaultValue: () => undefined })

const callerOf = (person: Participant, client: McpSchema.Implementation | undefined): Participant => ({
  id: `mcp:${client?.name ?? 'client'}`,
  kind: 'mcp',
  onBehalfOf: person,
})

/** The person of a turn nobody can name: no owner and no member, so a call made for them follows the rules for another person's turn. */
const unknownPerson: Participant = { id: 'unknown:turn-person', kind: 'human' }

/**
 * Who a client's call acts for: the person whose turn its thread is in, asked at each call because one session serves
 * turn after turn. The runtime names the thread and the agent, never the person. A client outside any turn acts for
 * `self`, whose credential it carries.
 */
const actsFor = Effect.fn('mcp caller person')(function* (options: {
  readonly kernel: KernelShape
  readonly self: Participant
  readonly thread: string | undefined
  readonly agent: string | undefined
}) {
  const outside = options.agent === undefined ? options.self : unknownPerson
  if (options.thread === undefined) return outside
  const turn = yield* options.kernel.invoke(agentTurnPerson, { threadId: options.thread }).pipe(
    // No agent loop here, so no turn either.
    Effect.catchTag('ResolutionError', () => Effect.succeed({ _tag: 'NoTurn' as const })),
    Effect.orElseSucceed(() => ({ _tag: 'Unknown' as const })),
  )

  return Match.value(turn).pipe(
    Match.tag('Person', ({ person }): Participant => person),
    Match.tag('NoTurn', () => outside),
    Match.tag('Unknown', () => unknownPerson),
    Match.exhaustive,
  )
})

const bearer = (header: string | undefined) => (header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined)

/**
 * What one MCP call runs as: who the request authenticated as, and the authority that came with that credential. Every
 * field is the transport's own answer, never something the client said.
 */
interface Caller {
  readonly invocation: Invocation
  /**
   * What this credential may use, as the unary transport computes it for the same token: its `granted` narrowed by its
   * own `ceiling`, so a guest's ceiling also caps what it may start. Absent only when the credential has neither.
   */
  readonly granted: ReadonlySet<string> | undefined
  /** The credential is the installation owner's own (`Authenticated.owner`), never a client's claim. */
  readonly owner: boolean
  /** The agent whose turn the client serves, as the runtime that started it said; absent for any other client. */
  readonly agent: string | undefined
  /** The preset that turn runs with; absent for any client no turn started. */
  readonly preset: string | undefined
}

/** The invocation one MCP request runs as: the bearer token's participant over HTTP, the stdio caller otherwise. */
const invocationOf = Effect.fn('invocation of')(function* (options: McpServeOptions) {
  const context = yield* McpSchema.McpRequestContext
  const headers = yield* CallerHeaders
  const token = bearer(headers?.['authorization'])
  const correlationId = `mcp:${WallClock.randomId()}`
  if (token === undefined) {
    const scope = options.scope ?? {}
    const person = yield* actsFor({ kernel: options.kernel, self: options.onBehalfOf, thread: scope.thread, agent: options.agent })

    return {
      invocation: { participant: callerOf(person, context.clientInfo), scope, correlationId },
      granted: undefined,
      // A client that spawns the server is never the owner: no credential was authenticated, so nothing claims it.
      owner: false,
      agent: options.agent,
      preset: options.preset,
    } satisfies Caller
  }
  const authenticate = options.authenticate
  if (authenticate === undefined) return yield* new McpSchema.InvalidParams({ message: 'this MCP endpoint does not accept bearer tokens' })
  const authenticated: Authenticated = yield* authenticate
    .authenticate(token)
    .pipe(Effect.mapError(error => new McpSchema.InvalidParams({ message: `${error.reason}` })))

  // A `notre mcp serve` that forwards here says which client and thread it pipes for. Only the owner's own token may say
  // it, and it only narrows: the call runs as that client, as the child's own kernel would have, for the person whose turn
  // that thread is in.
  const forwarded = forwardedClaimFor({ owner: authenticated.owner === true, scope: authenticated.scope, header: headers?.[forwardedCallerHeader] })
  if (Result.isFailure(forwarded)) return yield* new McpSchema.InvalidParams({ message: refusedClaim(forwarded.failure) })
  if (Option.isSome(forwarded.success)) {
    const { scope, agent, preset } = forwarded.success.value
    const person = yield* actsFor({ kernel: options.kernel, self: authenticated.participant, thread: scope.thread, agent })

    return {
      invocation: { participant: callerOf(person, context.clientInfo), scope, correlationId },
      // The claim narrows who the call runs as, never what the key may use: its restriction list stays.
      granted: callerGrantOf(authenticated),
      owner: false,
      agent,
      preset,
    } satisfies Caller
  }

  return {
    invocation: { participant: authenticated.participant, scope: authenticated.scope, correlationId },
    // The token's grant travels with the call: an operation that starts work on the owner's behalf (runs.start) checks it.
    granted: callerGrantOf(authenticated),
    owner: authenticated.owner === true,
    agent: undefined,
    preset: undefined,
  } satisfies Caller
})

/**
 * What the caller may use, exactly as the transport's `callerGrantOf` computes it: its grant narrowed by its own
 * ceiling. Absent only when the credential has neither (an unrestricted caller).
 */
const callerGrantOf = (authenticated: Authenticated): ReadonlySet<string> | undefined => {
  const { granted: allowed, ceiling } = authenticated
  if (ceiling === undefined) return allowed
  if (allowed === undefined) return ceiling
  return new Set([...allowed].filter(operationId => ceiling.has(operationId)))
}

/** The caller's grant on one MCP call, for the operations that check what they start; a caller without one is unrestricted. */
const granted = <A, E, R>(caller: Caller, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  caller.granted === undefined ? effect : Effect.provideService(effect, CallerGrant, caller.granted)

/** The owner flag, for the reads that only the installation owner at their own machine may have (the transport's `ownerEffect`). */
const ownerEffect = <A, E, R>(caller: Caller, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  caller.owner ? Effect.provideService(effect, CallerOwner, true) : effect

/** Runs a call as the MCP caller, with everything its transport vouched for. */
const asCaller =
  (caller: Caller) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
    granted(caller, ownerEffect(caller, effect)).pipe(Effect.provideService(TurnAgent, caller.agent), withInvocation(caller.invocation))

/** Read as the service, not as the caller: a guest's rights must not make a thread's preset unreadable. */
const presetReader = { participant: { id: 'mcp-tool-policy', kind: 'service' as const }, scope: {}, correlationId: 'mcp-tool-policy' }

/**
 * Whether the calling thread's own preset leaves this call: the list part, then its call rules. Only the calling thread's
 * preset counts, never a parent's. `undefined` when it may run, when it has no preset, when presets are not loaded, or
 * when the call has no thread. The resolve fails closed: a preset that cannot be read refuses the call.
 */
const presetOf = (options: McpServeOptions, caller: Caller): Effect.Effect<PresetOverlay | null | 'unreadable'> => {
  const threadId = caller.invocation.scope.thread
  if (threadId === undefined) return Effect.succeed(null)
  return Effect.gen(function* () {
    if (Option.isNone(yield* Effect.option(options.kernel.operation(agentPresetsResolve.id)))) return null
    const resolved = yield* options.kernel
      .invoke(agentPresetsResolve, caller.preset === undefined ? { threadId } : { threadId, agentPreset: caller.preset })
      .pipe(withInvocation(presetReader), Effect.exit)

    return resolved._tag === 'Failure' ? 'unreadable' : resolved.value.preset
  })
}

/**
 * Whether the calling thread's own preset leaves this call: the list part, then its call rules. `listExempt` skips the list
 * part only: a server that lists just `codemode.run` must not refuse that one, and its calls are checked one by one.
 */
const presetRefusal = Effect.fn('mcp preset check')(function* (
  options: McpServeOptions,
  caller: Caller,
  operationId: string,
  input: Schema.Json | undefined,
  listExempt = false,
) {
  const threadId = caller.invocation.scope.thread
  if (threadId === undefined) return undefined
  const preset = yield* presetOf(options, caller)
  if (preset === 'unreadable')
    return {
      reason: `the agent preset of thread ${threadId} could not be resolved, so ${operationId} was not run`,
      hint: `Check \`notre presets resolve ${threadId}\` and \`notre presets list\`; a preset that does not resolve refuses every call in its thread.`,
    }
  if (preset === null) return undefined
  const wider = ToolPolicy.permits(preset.tools, 'agent.delegate')
    ? `Hand the work to a helper with agent.delegate; a person can also choose a wider preset with \`notre presets set none ${threadId}\`.`
    : `A person can choose a wider preset with \`notre presets set none ${threadId}\`.`
  if (!listExempt && !ToolPolicy.permits(preset.tools, operationId))
    return {
      reason: `preset ${preset.id} does not allow ${operationId}`,
      hint: wider,
    }
  const listed = ToolPolicy.listRefusal({
    preset,
    operationId,
    input: input ?? {},
    ownAgent: caller.agent,
    operations: presetCallOperations,
  })
  if (listed !== undefined) return { reason: listed, hint: wider }
  const ruled = yield* ToolPolicy.ruleRefusal(preset, operationId, input ?? {})

  return ruled === undefined ? undefined : { reason: ruled, hint: wider }
})

/** The `include`/`exclude` filter both `tools.list` and `tools.surface` take, set only when the serve options set them. */
const filtersOf = (options: McpServeOptions) => {
  const filters: { -readonly [Key in 'include' | 'exclude']?: ToolsListInput[Key] } = {}
  if (options.include !== undefined) filters.include = options.include
  if (options.exclude !== undefined) filters.exclude = options.exclude
  return filters
}

/** This MCP server lists the tools the `mcp` channel reaches: a tool whose exposure omits it stays off `tools/list`. */
const mcpFilters = (options: McpServeOptions) => ({ ...filtersOf(options), channel: 'mcp' as const })

/** The catalog the server serves: the exposed list plus `include` less `exclude`, and the `only` operations (a code-mode gateway lists `codemode.run`). */
const catalogFilters = (options: McpServeOptions) => ({
  ...mcpFilters(options),
  ...(options.only === undefined ? {} : { include: [...(options.include ?? []), ...options.only] }),
})
const text = (value: string) => McpSchema.TextContent.make({ type: 'text', text: value })

const toolResult = (output: Schema.Json) =>
  new McpSchema.CallToolResult({
    content: [text(JSON.stringify(output, null, 2))],
    ...(Predicate.isObject(output) ? { structuredContent: output } : {}),
  })

/** The fields every recovery-carrying error has: a message or a tag, and the next step. */
const ErrorDetail = Schema.Struct({
  _tag: Schema.optionalKey(Schema.String),
  message: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
})
type ErrorDetail = typeof ErrorDetail.Type

/** An operation's own failure crosses the wire as JSON; decode it once at this boundary. */
const jsonOf = Schema.decodeUnknownOption(Schema.Json)

const detailOf = (value: typeof Schema.Json.Type): ErrorDetail | undefined => Option.getOrUndefined(Schema.decodeUnknownOption(ErrorDetail)(value))

const ScalarFields = Schema.Record(Schema.String, Schema.Unknown)

/** `NoteMissing (note nope)`: a tagged error without a `message` says what went wrong through its tag and fields. */
const describeTagged = (tag: string, value: typeof Schema.Json.Type): string => {
  const fields = Option.getOrElse(Schema.decodeUnknownOption(ScalarFields)(value), () => ({}))
  const parts = Object.entries(fields)
    .filter(([name, field]) => name !== '_tag' && name !== 'hint' && (Schema.is(Schema.String)(field) || Schema.is(Schema.Number)(field)))
    .map(([name, field]) => `${name} ${String(field)}`)
  return parts.length === 0 ? tag : `${tag} (${parts.join(', ')})`
}

/** An operation's own failure as text: its message, or its tag and fields. Never its encoded JSON. */
const failureText = (value: typeof Schema.Json.Type): string => {
  const detail = detailOf(value)
  if (detail?.message !== undefined && detail.message.length > 0) return detail.message
  if (detail?._tag !== undefined) return describeTagged(detail._tag, value)
  return Option.getOrElse(Schema.decodeUnknownOption(Schema.String)(value), () => JSON.stringify(value) ?? '')
}

const editDistance = (left: string, right: string): number => {
  let previous = Array.from({ length: right.length + 1 }, (_, index) => index)
  for (let row = 1; row <= left.length; row++) {
    const current = [row]
    for (let column = 1; column <= right.length; column++) {
      const cost = left[row - 1] === right[column - 1] ? 0 : 1
      current.push(Math.min((previous[column] ?? 0) + 1, (current[column - 1] ?? 0) + 1, (previous[column - 1] ?? 0) + cost))
    }
    previous = current
  }
  return previous[right.length] ?? left.length
}

/** The exposed ids a wrong one probably meant: closest first, at most three, within three edits. */
const closestIds = (wanted: string, ids: Iterable<string>): ReadonlyArray<string> =>
  [...ids]
    .map(id => ({ id, distance: editDistance(wanted, id) }))
    .filter(near => near.distance <= 3)
    .sort((left, right) => left.distance - right.distance || left.id.localeCompare(right.id))
    .slice(0, 3)
    .map(near => near.id)

/** What went wrong, in the words each wire error's tag asks for; `failed` is the operation's own failure detail. */
const whatOf = (error: WireError, failed: typeof Schema.Json.Type | undefined): string =>
  Match.valueTags(error, {
    ApprovalRequired: approval => `${approval.operationId} needs a human's approval (${approval.reason.replace(/\.+$/u, '')}).`,
    OperationDenied: denied => `${denied.operationId} was denied by ${denied.by}: ${denied.reason}`,
    InvalidInput: invalid =>
      `invalid input for ${invalid.operationId}: ${invalid.message}${invalid.path === undefined || invalid.path.length === 0 ? '' : ` (argument ${invalid.path.join('.')})`}`,
    OperationFailed: failure => `${failure.operationId} failed: ${failed === undefined ? 'the failure carries no JSON detail' : failureText(failed)}`,
    PlanDrift: () => 'the harness changed while this call was pinned; call the tool again',
    ResolutionError: unresolved => `${unresolved.operationId}: ${unresolved.message}`,
  })

/** Past this many characters a refusal names the command without its input: the caller has it, and the text goes to a model. */
const longestShownInput = 2000
const isLongInput = (input: Schema.Json) => JSON.stringify(input).length > longestShownInput

/** What the person types to make the refused call themselves: the operation and the input it was called with. */
const terminalCommand = (operation: string, input: Schema.Json) => {
  const json = JSON.stringify(input)

  return json === '{}' || isLongInput(input) ? `notre tool ${operation}` : `notre tool ${operation} ${shellWord(json)}`
}

/**
 * What a failed call tells the model and the user: the cause, then the one next step — `errorHint`'s, the table every
 * channel reads, except where this connection knows more (who can approve, whether tool schemas are deferred behind
 * tools.describe).
 */
const errorResult = (error: WireError, deferred = false, input: Schema.Json = {}) => {
  const failed = error._tag === 'OperationFailed' ? Option.getOrUndefined(jsonOf(error.error)) : undefined
  const what = whatOf(error, failed)
  const hintOf = () => {
    if (error._tag === 'ApprovalRequired' && error.operationId === mcpServersAdd.id)
      return 'Ask the person to review this server in MCP servers. The configuration is hidden here.'
    if (error._tag === 'ApprovalRequired')
      return `Ask a person to run \`${terminalCommand(error.operationId, input)}\` in their own terminal${isLongInput(input) ? ', followed by the same input as one JSON object' : ''}; an answer from this client does not approve the call.`
    if (error._tag === 'InvalidInput')
      return `${deferred ? `Call tools.describe with ${JSON.stringify({ operations: [error.operationId] })} for its inputSchema` : `Check tools/list for the inputSchema of ${error.operationId}`}; \`notre ops describe ${error.operationId}\` prints it.`
    return errorHint({ error, channel: 'mcp' })
  }
  const hint = hintOf()
  return new McpSchema.CallToolResult({ content: [text(`${what}\nnext: ${hint}`)], structuredContent: { error: encodeWireError(error) }, isError: true })
}

const encodeWireError = Schema.encodeSync(Schema.toCodecJson(WireError))

/**
 * Tells the turn's program that a call of its thread waits under `id`: a form of one field whose only value is that id,
 * which the turn finds the call by (`CardApprovals`). Whatever the program answers is dropped.
 */
const tellTurn = (reverse: McpSchema.McpServerClient['Service'], operation: string) => (id: string) =>
  McpServer.elicit({ message: `${operation} waits for approval on the thread's card`, schema: Schema.Struct({ approval: Schema.Literal(id) }) }).pipe(
    Effect.provideService(McpSchema.McpServerClient, reverse),
    Effect.exit,
  )

/** The grant a person's yes on the thread's own card left for this call, or none when the turn that made it cannot ask there. */
const cardApproval = Effect.fn('mcp card approval ask')(function* (options: {
  readonly kernel: KernelShape
  readonly threadId: string | undefined
  readonly operation: string
  readonly input: Schema.Json
  readonly reason: string
  readonly change: ProposedChange | undefined
}) {
  const reverse = yield* Effect.serviceOption(McpSchema.McpServerClient)
  const context = yield* McpSchema.McpRequestContext
  if (Option.isNone(reverse) || context.clientCapabilities.elicitation === undefined) return undefined
  const wait = yield* ApprovalWait
  const approve = CardApprovals.approve({
    threadId: options.threadId,
    call: Effect.gen(function* () {
      const operation = yield* options.kernel.operation(options.operation)
      const input = yield* Schema.decodeUnknownEffect(Schema.toCodecJson(operation.input))(options.input)

      return {
        operationId: options.operation,
        input,
        shown: options.input,
        reason: options.reason,
        ...(options.change === undefined ? {} : { change: options.change }),
      }
    }).pipe(Effect.orDie),
    ask: tellTurn(reverse.value, options.operation),
  })
  return yield* wait === undefined ? approve : wait.wait(approve)
})

/**
 * Calls one operation as the MCP caller and answers the encoded result or the wire error a direct call gets: the
 * caller's grant, the only-reads refusal, the approval card and standing approvals all apply here, once. Direct
 * calls, `tools.call` and the `CallerTools` service a code program uses all come through here.
 */
const callAs = Effect.fn('mcp call as')(function* (options: McpServeOptions, caller: Caller, operationId: string, payload: Schema.Json | undefined) {
  const invocation = caller.invocation
  // The tool is required in the effective grant before anything runs: `tools.call` reaches this with its own target,
  // so both paths are refused here rather than by the operation the caller may not start.
  if (caller.granted !== undefined && !caller.granted.has(operationId))
    return yield* new OperationDenied({
      operationId,
      by: 'credential',
      reason: 'this credential’s grant does not include it',
      hint: `Ask the installation’s owner for a credential whose grant includes ${operationId}, then reconnect; \`notre ops describe ${operationId}\` shows it at their own CLI.`,
    })
  // The thread's own preset, after the grant and before anything else: a program's call is checked here too.
  const refusedByPreset = yield* presetRefusal(
    options,
    caller,
    operationId,
    payload,
    operationId === codemodeRunId && options.only?.includes(codemodeRunId) === true,
  )
  if (refusedByPreset !== undefined)
    return yield* new OperationDenied({ operationId, reason: refusedByPreset.reason, by: 'preset', hint: refusedByPreset.hint })
  // Before the call: no standing approval lets such a thread write.
  const onlyReads = yield* OnlyReads.refusal({
    threadId: invocation.scope.thread,
    operationId,
    input: payload,
    apart: { sandboxed: 'shell.run', forwards: toolsCall.id, programs: codemodeRunId },
    threads: lockedThreads,
  }).pipe(Effect.provideService(Kernel, options.kernel))
  if (onlyReads !== undefined)
    return yield* new OperationDenied({
      operationId,
      reason: onlyReads,
      by: 'only-reads',
      hint: 'Go on with what you can read; a person decides whether this thread may write.',
    })
  const call = options.kernel.invokeEncoded(operationId, payload ?? {}).pipe(asCaller(caller))
  const first = yield* Effect.result(call)
  const approval =
    first._tag === 'Failure' && first.failure._tag === 'ApprovalRequired'
      ? yield* cardApproval({
          kernel: options.kernel,
          threadId: invocation.scope.thread,
          operation: operationId,
          input: payload ?? {},
          reason: first.failure.reason,
          change: first.failure.change,
        })
      : undefined
  const ran = approval === undefined ? first : yield* Effect.result(call.pipe(withApproval(approval)))

  return ran._tag === 'Success' ? Option.getOrElse(jsonOf(ran.success), () => null) : yield* ran.failure
})

/**
 * The tools a `codemode.run` program may call over MCP: the server's catalog narrowed to the caller's grant and without
 * code mode itself; each call takes `callAs`, so it asks its own approval and keeps every refusal a direct call gets.
 */
const callerToolsFor = (options: McpServeOptions, caller: Caller, requestContext: McpSchema.McpRequestContext['Service']): CallerToolsShape => {
  // Code mode's own operations would call itself, and `tools.call` would reach tools outside the gateway's list and the caller's grant.
  const refused = new Set([codemodeRunId, codemodeApiId, toolsCall.id])
  const list = Effect.gen(function* () {
    const catalog = yield* options.kernel.invoke(toolsIds, catalogFilters(options)).pipe(asCaller(caller), Effect.orDie)
    const grant = caller.granted
    const offered = catalog.operations.filter(id => !refused.has(id) && (grant === undefined || grant.has(id)))
    // `search` offers only what the thread's preset list allows: a call it would refuse is not found either.
    const preset = yield* presetOf(options, caller)
    if (preset === 'unreadable') return []

    return preset === null ? offered : offered.filter(id => ToolPolicy.permits(preset.tools, id))
  })
  const call = (operationId: string, input: Schema.Json) =>
    refused.has(operationId)
      ? Effect.fail(
          new OperationDenied({
            operationId,
            by: 'codemode',
            reason: `${operationId} cannot be called from inside a program`,
            hint: 'Call it directly over MCP instead.',
          }),
        )
      : callAs(options, caller, operationId, input).pipe(Effect.provideService(McpSchema.McpRequestContext, requestContext))
  return { list, call }
}

/**
 * Calls the operation as the MCP caller. An `Ask` verdict waits on the thread's approval card when the turn that made the
 * call can ask there (`CardApprovals`), and is an error with the command the user can run everywhere else. The client's
 * own answer never approves: only a person's does.
 */
const callTool = (options: McpServeOptions, tool: ToolDescriptor, payload: Schema.Json | undefined, deferred = false) =>
  Effect.gen(function* () {
    const caller = yield* invocationOf(options)
    const call = callAs(options, caller, tool.operation, payload)
    const provided =
      tool.operation === codemodeRunId
        ? call.pipe(Effect.provideService(CallerTools, callerToolsFor(options, caller, yield* McpSchema.McpRequestContext)))
        : call
    return yield* provided.pipe(
      Effect.match({
        onFailure: error => errorResult(error, deferred, payload),
        onSuccess: output => toolResult(output),
      }),
    )
  }).pipe(Effect.withSpan('mcp tool serve', { attributes: { operation: tool.operation } }))

const readResource = Effect.fn('resource read')(function* (options: McpServeOptions, resource: ResourceDescriptor) {
  const caller = yield* invocationOf(options).pipe(Effect.mapError(error => new McpSchema.InternalError({ message: error.message })))
  // The same grant check a tool call gets: a resource is its read operation, so a key whose grant leaves it out reads nothing.
  if (caller.granted !== undefined && !caller.granted.has(resource.read))
    return yield* new McpSchema.InternalError({
      message: `${resource.uri} reads ${resource.read}, which this credential’s grant does not include.\nnext: ask the installation’s owner for a credential whose grant includes ${resource.read}, then reconnect.`,
    })
  const refusedByPreset = yield* presetRefusal(options, caller, resource.read, resource.readInput)
  if (refusedByPreset !== undefined)
    return yield* new McpSchema.InternalError({
      message: `${resource.read} was denied by the thread’s preset: ${refusedByPreset.reason}\nnext: ${refusedByPreset.hint}`,
    })
  const output = yield* options.kernel.invokeEncoded(resource.read, resource.readInput).pipe(
    asCaller(caller),
    Effect.mapError(error => new McpSchema.InternalError({ message: `${resource.read}: ${error._tag}` })),
  )

  return McpSchema.ReadResourceResult.make({
    contents: [McpSchema.TextResourceContents.make({ uri: resource.uri, mimeType: 'application/json', text: JSON.stringify(output, null, 2) })],
  })
})

const MetaCall = Schema.Struct({ operation: Schema.String, input: Schema.optionalKey(Schema.Json) })
const decodeMetaCall = Schema.decodeUnknownOption(MetaCall)

/**
 * `tools.call` on MCP runs the named tool exactly as a direct `tools/call` would (same caller, same approval for that
 * tool and input), so a tool the progressive surface does not list behaves like one it does.
 */
const metaCall = (options: McpServeOptions, tools: ReadonlyMap<string, ToolDescriptor>, payload: Schema.Json | undefined) =>
  Option.match(decodeMetaCall(payload), {
    onNone: () =>
      Effect.succeed(
        new McpSchema.CallToolResult({
          content: [text('tools.call needs { operation, input }.\nnext: pass {"operation": "<tool id>", "input": {}}; tools.search finds the id.')],
          isError: true,
        }),
      ),
    onSome: call => {
      const target = tools.get(call.operation)
      return target === undefined || target.operation === toolsCall.id
        ? Effect.succeed(
            new McpSchema.CallToolResult({
              content: [text(missingToolText(call.operation, tools.keys()))],
              isError: true,
            }),
          )
        : callTool(options, target, call.input ?? {}, true)
    },
  })

/** An id that is not exposed: the closest ones that are, then the way to find one. */
const missingToolText = (wanted: string, exposed: Iterable<string>) => {
  const close = closestIds(wanted, exposed)
  const suggestion = close.length === 0 ? '' : ` Did you mean ${close.join(', ')}?`
  return `${wanted} is not an exposed tool here.${suggestion}\nnext: find one with tools.search, then read its input with tools.describe.`
}

const isObjectSchema = Schema.is(Schema.Struct({ type: Schema.Literal('object') }))

/**
 * MCP wants an object schema. An input that is an object schema is served as is; one that accepts `{}` without being
 * described as an object (`Schema.Struct({})` is "not null") is served as an empty object; anything else is not a tool.
 */
const mcpInputSchema = (kernel: KernelShape, tool: ToolDescriptor) =>
  isObjectSchema(tool.inputSchema)
    ? Effect.succeedSome(tool.inputSchema)
    : kernel.operation(tool.operation).pipe(
        Effect.map(operation =>
          Option.map(Schema.decodeUnknownOption(Schema.toCodecJson(operation.input))({}), (): Schema.Json => ({ type: 'object', properties: {} })),
        ),
        Effect.orElseSucceed(() => Option.none<Schema.Json>()),
      )

/** The progressive surface `tools.surface` sets: every tool, an explicit set of ids, or all but a few clients. */
interface ListedSurface {
  readonly all: boolean
  readonly ids: ReadonlySet<string>
  readonly flatClients: ReadonlyArray<string>
}

const updateWindow = '250 millis'

/**
 * Registers the exposed operations as MCP tools and the exposed resources, and keeps both in step with kernel
 * generations: a new, changed or removed tool sends `notifications/tools/list_changed` (additions through `addTool`,
 * removals and surface moves by the sync itself), a removed resource sends `notifications/resources/list_changed`, and
 * a removed tool answers as not found. Each watched resource sends `notifications/resources/updated` to the sessions
 * that subscribed to it.
 */
export const registrations = (options: McpServeOptions) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const server = yield* McpServer.McpServer
      const tools = new Map<string, ToolDescriptor>()
      const resources = new Map<string, ResourceDescriptor>()
      const watching = new Set<string>()
      const serverInvocation: Invocation = {
        participant: callerOf(options.onBehalfOf, { name: 'server', version: '0' }),
        scope: options.scope ?? {},
        correlationId: 'mcp:sync',
      }

      const visible = (live: Map<string, unknown>, key: string) => Context.make(McpSchema.EnabledWhen, () => live.has(key))
      /** The progressive surface (`tools.surface`): what clients outside `flatClients` see in `tools/list`. */
      let listed: ListedSurface = {
        all: true,
        ids: new Set(),
        flatClients: [],
      }
      const listedTo = (key: string) =>
        Context.make(
          McpSchema.EnabledWhen,
          client =>
            tools.has(key) && (listed.all || listed.ids.has(key) || (client.clientInfo !== undefined && listed.flatClients.includes(client.clientInfo.name))),
        )

      const watch = (resource: ResourceDescriptor) =>
        resource.watch === null || watching.has(resource.uri)
          ? Effect.void
          : Effect.sync(() => watching.add(resource.uri)).pipe(
              Effect.andThen(
                options.kernel.streamEncoded(resource.watch, resource.watchInput).pipe(
                  // `resources/updated` only says "read it again", and effect's notification queue is unbounded, so a
                  // burst (a journal replay, a busy run) collapses to one notification per window.
                  Stream.aggregateWithin(Sink.drain, Schedule.spaced(updateWindow)),
                  Stream.runForEach(() => server.notifications['notifications/resources/updated']({ uri: resource.uri }).pipe(Effect.ignore)),
                  withInvocation(serverInvocation),
                  Effect.catchCause(() => Effect.logWarning('An MCP resource watch stopped. Check the server and reconnect.')),
                  Effect.forkScoped,
                ),
              ),
            )

      const sync = Effect.gen(function* () {
        const catalog = yield* options.kernel.invoke(toolsList, catalogFilters(options)).pipe(withInvocation(serverInvocation))
        const servable = yield* Effect.forEach(catalog.tools, tool =>
          Effect.map(
            mcpInputSchema(options.kernel, tool),
            Option.map(inputSchema => ({ ...tool, inputSchema })),
          ),
        ).pipe(Effect.withSpan('mcp input schemas', { attributes: { tools: catalog.tools.length } }))
        const next = new Map(servable.flatMap(Option.toArray).map(tool => [tool.operation, tool]))
        const pinned = options.core === undefined ? {} : { surface: { mode: 'progressive' as const, core: options.core, flatClients: [] } }
        const surface =
          options.only !== undefined
            ? Option.none()
            : yield* options.kernel
                .invoke(toolsSurface, { channel: 'mcp', ...filtersOf(options), ...pinned })
                .pipe(withInvocation(serverInvocation), Effect.option)
        const nextListed: typeof listed =
          options.only !== undefined
            ? { all: false, ids: new Set(options.only), flatClients: [] }
            : Option.match(surface, {
                // Without `tools.surface` (an older mcp plugin generation) every client gets the flat list.
                onNone: () => ({ all: true, ids: new Set<string>(), flatClients: [] }),
                onSome: chosen => ({
                  all: chosen.mode === 'flat',
                  ids: new Set(chosen.tools.map(tool => tool.operation)),
                  flatClients: chosen.flatClients,
                }),
              })
        const removedTools = [...tools.keys()].filter(key => !next.has(key))
        for (const key of removedTools) tools.delete(key)
        const changedTools = [...next.values()].filter(tool => {
          const known = tools.get(tool.operation)
          tools.set(tool.operation, tool)
          return known === undefined || JSON.stringify(known) !== JSON.stringify(tool)
        })
        const surfaceMoved = nextListed.all !== listed.all || nextListed.ids.size !== listed.ids.size || [...nextListed.ids].some(id => !listed.ids.has(id))
        // `tools/list` answers one complete page: effect's McpServer rejects a pagination cursor with InvalidParams. The
        // progressive surface keeps that page small; `tools.list`/`tools.ids`/`tools.search` carry cursor and nextCursor
        // for callers that need explicit pages.
        listed = nextListed
        // `addTool` announces each tool it registers; a removal or a surface move that registered nothing announces
        // itself, so a client that caches `tools/list` never keeps a list the server no longer serves.
        if (changedTools.length === 0 && (removedTools.length > 0 || surfaceMoved))
          yield* server.notifications['notifications/tools/list_changed']({}).pipe(Effect.ignore)
        yield* Effect.forEach(changedTools, tool => {
          const description = options.only?.includes(codemodeRunId) === true && tool.operation === codemodeRunId ? codemodeCodeDescription : tool.description
          return server.addTool({
            tool: new McpSchema.Tool({
              name: tool.operation,
              title: tool.title,
              description,
              inputSchema: Schema.decodeUnknownSync(McpSchema.ToolJson)(tool.inputSchema),
              annotations: McpSchema.ToolAnnotations.make({ readOnlyHint: tool.readOnly, destructiveHint: tool.destructive }),
            }),
            annotations: listedTo(tool.operation),
            handle: payload =>
              Effect.suspend(() => {
                const current = tools.get(tool.operation)
                if (current === undefined) return Effect.fail(new McpSchema.InvalidParams({ message: `Tool '${tool.operation}' not found` }))
                return current.operation === toolsCall.id ? metaCall(options, tools, payload) : callTool(options, current, payload)
              }),
          })
        }).pipe(Effect.withSpan('mcp tools registered', { attributes: { tools: changedTools.length } }))
        const nextResources = new Map(catalog.resources.map(resource => [resource.uri, resource]))
        const removedResources = [...resources.keys()].filter(key => !nextResources.has(key))
        for (const key of removedResources) resources.delete(key)
        const changedResources = [...nextResources.values()].filter(resource => {
          const known = resources.get(resource.uri)
          resources.set(resource.uri, resource)
          return known === undefined || JSON.stringify(known) !== JSON.stringify(resource)
        })
        // `addResource` announces each resource it registers; a removal has to say so itself.
        if (changedResources.length === 0 && removedResources.length > 0)
          yield* server.notifications['notifications/resources/list_changed']({}).pipe(Effect.ignore)
        yield* Effect.forEach(nextResources.values(), watch)
        yield* Effect.forEach(changedResources, resource =>
          server.addResource({
            resource: new McpSchema.Resource({ uri: resource.uri, name: resource.name, description: resource.description, mimeType: 'application/json' }),
            annotations: visible(resources, resource.uri),
            handle: Effect.suspend(() => readResource(options, resources.get(resource.uri) ?? resource)),
          }),
        )
      }).pipe(Effect.withSpan('mcp catalog sync'))

      const listedAt = yield* options.kernel.generation
      // The endpoint is one route of a server that also serves the web app: without the plugin that defines `tools.list`
      // it lists nothing until a generation brings it. A client that spawned `notre mcp serve` gets the error and its hint.
      yield* options.authenticate === undefined
        ? sync
        : sync.pipe(
            Effect.catchIf(
              error => error._tag === 'ResolutionError' && error.operationId === toolsList.id,
              () => Effect.logDebug('the MCP endpoint lists no tools until the mcp plugin is enabled'),
            ),
          )
      yield* options.kernel.generations.pipe(
        // A plugin reload while the first list was read is a later generation than the one it was read from.
        Stream.dropWhile(generation => generation.id === listedAt.id),
        Stream.runForEach(() =>
          sync.pipe(Effect.catchCause(() => Effect.logWarning('The MCP tool list could not follow a plugin reload. Reconnect to reload the tools.'))),
        ),
        Effect.forkScoped,
      )
    }),
  ).pipe(Layer.merge(McpServer.middleware((effect, request) => Effect.provideService(effect, CallerHeaders, request.headers), { global: true })))

const serverInfo = { name: 'notrecode', version: '0.1.0', instructions: 'NOTREcode harness operations: threads, runs, inbox and the tools plugins expose.' }

/** `notre mcp serve`: the harness as an MCP server on stdin/stdout, for a client that spawns it. */
export const layerStdio = (options: McpServeOptions) =>
  McpServer.layerStdio({ ...serverInfo, protocols: [McpProtocol.v2025_11_25], registrations: registrations(options) })

const unauthorized = (reason: string) =>
  HttpServerResponse.jsonUnsafe(
    { jsonrpc: '2.0', id: null, error: { code: -32001, message: `${reason}; send Authorization: Bearer <token> (a server.tokens entry)` } },
    { status: 401 },
  )

const refusedClaim = (reason: string) => `${reason}; send the request without the ${forwardedCallerHeader} header`

const forbidden = (reason: string) =>
  HttpServerResponse.jsonUnsafe({ jsonrpc: '2.0', id: null, error: { code: -32001, message: refusedClaim(reason) } }, { status: 403 })

/**
 * The Streamable HTTP endpoint at `path`, for the server profile. Every request needs a bearer token the transport's
 * `Authenticate` accepts; the token's participant is who the tools run as. Browser origins are refused (DNS rebinding).
 *
 * A forwarding `notre mcp serve` on the owner's token names the tool filter it was started with (`--expose`,
 * `--exclude`): each filter gets its own catalog, built on its first request and kept for the endpoint's lifetime.
 */
export const makeHttpApp = Effect.fn('mcp http app')(function* (options: McpServeOptions & { readonly path: `/${string}` }) {
  const authenticate = yield* Authenticate
  const scope = yield* Effect.scope
  const build = (filters: Pick<McpServeOptions, 'include' | 'exclude' | 'core' | 'only'>) =>
    HttpRouter.toHttpEffect(
      // Sessions live until a DELETE or a serve restart (~0.2 MB each): add an idle sweep if serve uptime grows past deploy cadence.
      McpServer.layerHttp({
        ...serverInfo,
        path: options.path,
        protocols: [McpProtocol.v2025_11_25, McpProtocol.v2026_07_28],
        allowSessionTermination: true,
        registrations: registrations({ ...options, ...filters, authenticate }),
      }),
    ).pipe(Scope.provide(scope))
  const app = yield* build({})
  const filtered = new Map<string, Effect.Success<ReturnType<typeof build>>>()
  const building = yield* Semaphore.make(1)
  const appFor = (filters: Pick<McpServeOptions, 'include' | 'exclude' | 'core' | 'only'>) =>
    building.withPermit(
      Effect.suspend(() => {
        const key = JSON.stringify([filters.include ?? null, filters.exclude ?? null, filters.core ?? null, filters.only ?? null])
        const known = filtered.get(key)
        if (known !== undefined) return Effect.succeed(known)
        return build(filters).pipe(
          Effect.tap(built => Effect.sync(() => filtered.set(key, built))),
          Effect.orDie,
        )
      }),
    )

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const token = bearer(request.headers['authorization'])
    if (token === undefined) return unauthorized('missing bearer token')
    const allowed = yield* Effect.result(authenticate.authenticate(token))
    if (allowed._tag === 'Failure') return unauthorized(allowed.failure.reason)
    const checked = forwardedClaimFor({
      owner: allowed.success.owner === true,
      scope: allowed.success.scope,
      header: request.headers[forwardedCallerHeader],
    })
    if (Result.isFailure(checked)) return forbidden(checked.failure)
    const claim = checked.success
    if (
      Option.isNone(claim) ||
      (claim.value.include === undefined && claim.value.exclude === undefined && claim.value.core === undefined && claim.value.only === undefined)
    )
      return yield* app
    const filters = {
      ...(claim.value.include === undefined ? {} : { include: claim.value.include }),
      ...(claim.value.exclude === undefined ? {} : { exclude: claim.value.exclude }),
      ...(claim.value.core === undefined ? {} : { core: claim.value.core }),
      ...(claim.value.only === undefined ? {} : { only: claim.value.only }),
    }
    return yield* yield* appFor(filters)
  }).pipe(withBodyLimit(mcpBodyLimit))
})
