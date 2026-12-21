import { agentInterrupt } from '@notrecode/agent-loop/contracts'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { type Message, messagesList, type MessagePart, threadsCreate, threadsGet, threadsList } from '@notrecode/threads/contracts'
import { Console, Effect, Match, type Path, Schema } from 'effect'
import { AcpRpcError, rpcErrorOf, type AcpNotificationHandler, type AcpPeer, type AcpRequestHandler } from './json-rpc.ts'
import { acpProgress, runAcpPrompt } from './prompt-turn.ts'
import {
  acpMethods,
  type AcpParams,
  CancelNotification,
  type ContentBlock,
  InitializeRequest,
  ListSessionsRequest,
  LoadSessionRequest,
  NewSessionRequest,
  protocolVersion,
  PromptRequest,
  type SessionUpdate,
} from './schema.ts'

const invalidParams = (issue: { readonly message: string }) => new AcpRpcError({ code: -32602, message: `invalid params: ${issue.message}` })

const notFoundSession = (sessionId: string) =>
  new AcpRpcError({ code: -32602, message: `no session ${sessionId}; list the sessions notrecode serves with session/list` })

const unsupportedContent = new AcpRpcError({
  code: -32602,
  message: "image prompts are not supported by NOTREcode's ACP agent yet; paste text or a file link",
})

export interface AcpAgentOptions {
  readonly kernel: KernelShape
  readonly project: string
  readonly agent: string | undefined
  readonly model: string | undefined
  /** Resolves once the peer exists: the handlers are built before it, and call back into it only for a prompt. */
  readonly peer: Effect.Effect<AcpPeer>
  readonly path: Path.Path
}

export interface AcpAgentHandlers {
  readonly requests: Record<string, AcpRequestHandler>
  readonly notifications: Record<string, AcpNotificationHandler>
}

/** True when `candidate` is `root` or a directory inside it, after resolving both against the current directory. */
const inside = (path: Path.Path, root: string, candidate: string): boolean => {
  const relative = path.relative(root, candidate)
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative))
}

/** ACP says agents MUST support stdio MCP servers; notrecode serves its own catalog, so v1 ignores the editor's list. */
const ignoreMcpServers = (servers: ReadonlyArray<Schema.Json>) =>
  servers.length === 0
    ? Effect.void
    : Console.error(
        `acp: ignoring ${servers.length} MCP server(s) the editor passed to session/new: notrecode serves its own tool catalog, and attaching editor servers per session needs a session-scoped seam in plugins/mcp (follow-up task)`,
      )

const initializeResponse = {
  protocolVersion,
  agentCapabilities: {
    loadSession: true,
    promptCapabilities: { image: false, audio: false, embeddedContext: true },
    sessionCapabilities: { list: {} },
  },
  agentInfo: { name: 'notrecode', title: 'NOTREcode', version: '0.1.0' },
  authMethods: [],
}

/** One `session/update` per stored message part, so `session/load` replays the history an editor shows. */
const updatesOf = (message: Message): ReadonlyArray<SessionUpdate> =>
  message.parts.flatMap(part => {
    return Match.value(part).pipe(
      Match.tags({
        Text: part => {
          const chunk: SessionUpdate = {
            sessionUpdate: message.author.kind === 'agent' ? 'agent_message_chunk' : 'user_message_chunk',
            content: { type: 'text', text: part.text },
          }
          return [chunk]
        },
        ToolCall: part => {
          const call: SessionUpdate = {
            sessionUpdate: 'tool_call',
            toolCallId: part.callId,
            title: acpProgress.titleOf(part.tool, part.input),
            kind: acpProgress.kindOf(part.tool),
            status: 'completed',
            rawInput: part.input,
          }
          return [call]
        },
        ToolResult: part => {
          const result: SessionUpdate = {
            sessionUpdate: 'tool_call_update',
            toolCallId: part.callId,
            status: part.isError ? 'failed' : 'completed',
          }
          return [result]
        },
      }),
      Match.orElse(() => []),
    )
  })

/** Replays one page of a thread, then the next one the cursor names, so history arrives oldest first. */
/**
 * How much of a thread one replay page carries: 100 messages under 80 kB. A replay draws text, tool names and statuses,
 * so it reads the clipped view; tool inputs and results whole answered 856 kB per page on a 40 × 20 kB thread.
 */
const replayLimit = 100
const replayBytes = 80_000

const replayPage = Effect.fn('page replay')(function* (
  kernel: KernelShape,
  sessionId: string,
  cursor: number | undefined,
  emit: (update: SessionUpdate) => Effect.Effect<void>,
): Effect.fn.Return<void, AcpRpcError> {
  const first: typeof messagesList.input.Type = { thread: sessionId, order: 'asc', limit: replayLimit, maxBytes: replayBytes, view: 'text' }
  const page = yield* kernel.invoke(messagesList, cursor === undefined ? first : { ...first, cursor }).pipe(Effect.mapError(rpcErrorOf))
  yield* Effect.forEach(page.messages, message => Effect.forEach(updatesOf(message), emit), { discard: true })
  if (page.next === null) return
  return yield* replayPage(kernel, sessionId, page.next, emit)
})

/** Replays every message of a thread, oldest first. */
const replay = (kernel: KernelShape, sessionId: string, emit: (update: SessionUpdate) => Effect.Effect<void>) => replayPage(kernel, sessionId, undefined, emit)

/** One prompt content block as a message part. A resource link becomes `@<uri>`, the thread's own way of referencing it. */
const partOf = (block: ContentBlock): MessagePart => {
  switch (block.type) {
    case 'text':
      return { _tag: 'Text', text: block.text }
    case 'resource_link':
      return { _tag: 'Text', text: `@${block.uri}` }
    case 'resource':
      return { _tag: 'Text', text: block.resource.text ?? `@${block.resource.uri}` }
    case 'image':
    case 'audio':
      // Unreachable: `partsOf` refuses image and audio blocks before mapping any.
      return { _tag: 'Text', text: '' }
  }
}

/** The message parts an ACP prompt becomes; image and audio blocks are refused with a recovery path. */
const partsOf = Effect.fn('parts of')(function* (blocks: ReadonlyArray<ContentBlock>) {
  if (blocks.some(block => block.type === 'image' || block.type === 'audio')) return yield* unsupportedContent
  if (blocks.length === 0) return yield* new AcpRpcError({ code: -32602, message: 'a prompt needs at least one text or resource block' })

  return blocks.map(partOf)
})

/**
 * Builds the ACP method handlers for one connection. Sessions are notrecode threads, prompts are `messages.send` +
 * `agent.run` turns (see `prompt-turn.ts`), and every behavior runs as an existing kernel operation: ACP adds a channel,
 * not a business operation.
 */
export const makeAgentHandlers = (options: AcpAgentOptions): AcpAgentHandlers => {
  const project = options.path.resolve(options.project)
  /** The run each session drives now, read by `session/cancel`. */
  const active = new Map<string, string>()

  const emit = (sessionId: string, update: SessionUpdate) =>
    options.peer.pipe(
      Effect.flatMap(peer => peer.notify(acpMethods.sessionUpdate, { sessionId, update })),
      Effect.ignore,
    )

  const initialize = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(InitializeRequest)(params).pipe(Effect.mapError(invalidParams))
      if (request.protocolVersion !== protocolVersion)
        yield* Effect.logInfo(`acp: the client asked for protocol ${request.protocolVersion}; serving ${protocolVersion}`)

      return initializeResponse
    })

  const newSession = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(NewSessionRequest)(params).pipe(Effect.mapError(invalidParams))
      yield* ignoreMcpServers(request.mcpServers)
      const cwd = options.path.resolve(request.cwd)
      if (!inside(options.path, project, cwd))
        return yield* new AcpRpcError({
          code: -32602,
          message: `notrecode serves ${project}; start \`notre acp\` from ${project} or set NOTRECODE_PROJECT (the editor asked for ${cwd})`,
        })
      const thread = yield* options.kernel.invoke(threadsCreate, { title: 'ACP session', project }).pipe(Effect.mapError(rpcErrorOf))

      return { sessionId: thread.id }
    })

  const loadSession = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(LoadSessionRequest)(params).pipe(Effect.mapError(invalidParams))
      yield* ignoreMcpServers(request.mcpServers)
      yield* options.kernel
        .invoke(threadsGet, { thread: request.sessionId })
        .pipe(Effect.mapError(error => (error._tag === 'ThreadNotFound' ? notFoundSession(request.sessionId) : rpcErrorOf(error))))
      yield* replay(options.kernel, request.sessionId, update => emit(request.sessionId, update))

      return {}
    })

  const listSessions = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(ListSessionsRequest)(params).pipe(Effect.mapError(invalidParams))
      const cursor = request.cursor ?? undefined
      const first: typeof threadsList.input.Type = { project }
      const page = yield* options.kernel.invoke(threadsList, cursor === undefined ? first : { ...first, cursor }).pipe(Effect.mapError(rpcErrorOf))

      const sessions = page.threads.map(thread => ({
        sessionId: thread.id,
        cwd: thread.project ?? project,
        title: thread.title,
        updatedAt: new Date(thread.updatedAt).toISOString(),
      }))
      if (page.next !== null) return { sessions, nextCursor: page.next }
      return { sessions }
    })

  const prompt = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(PromptRequest)(params).pipe(Effect.mapError(invalidParams))
      const peer = yield* options.peer
      const parts = yield* partsOf(request.prompt)
      const stopReason = yield* runAcpPrompt({
        kernel: options.kernel,
        peer,
        sessionId: request.sessionId,
        parts,
        agent: options.agent,
        model: options.model,
        active,
      })

      return { stopReason }
    })

  const cancel = (params: AcpParams) =>
    Effect.gen(function* () {
      const request = yield* Schema.decodeUnknownEffect(CancelNotification)(params).pipe(Effect.mapError(invalidParams))
      const runId = active.get(request.sessionId)
      if (runId === undefined) return
      yield* options.kernel.invoke(agentInterrupt, { runId, reason: 'cancelled from the ACP client' }).pipe(Effect.ignore)
    })

  return {
    requests: {
      [acpMethods.initialize]: initialize,
      [acpMethods.newSession]: newSession,
      [acpMethods.loadSession]: loadSession,
      [acpMethods.listSessions]: listSessions,
      [acpMethods.prompt]: prompt,
    },
    notifications: { [acpMethods.cancel]: cancel },
  }
}
