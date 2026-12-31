import { codexStateStoreHint } from '@notrecode/agent-runtime-contracts/codex-state-store'
import type { ExternalEvent } from '@notrecode/agent-runtime-contracts/events'
import { codexProtocolId } from '@notrecode/agent-runtime-contracts/ids'
import type { ExternalImage, ExternalProtocol, McpGatewayServer } from '@notrecode/agent-runtime-contracts/protocol'
import { ExternalAgentFailure } from '@notrecode/agent-runtime-contracts/turn'
import { ApprovalModes } from '@notrecode/runtime-contracts/approvals'
import { LaunchPriority } from '@notrecode/host'
import { ChildProcessSpawner } from 'effect/process'
import { Cause, Deferred, Effect, Fiber, FileSystem, Option, Path, Queue, Record, Ref, Schema, type Scope, Stream } from 'effect'
import type { CliAnswer, CliQuestion, PermissionRequest, ProcessRequest, StartedCli } from './process.ts'
import { answerServerRequest } from './codex-server-requests.ts'
import { codexConfigArgs } from './codex-config.ts'
import { ensureCodexHookTrust } from './codex-hook-trust.ts'
import { codexFailureMessage } from '@notrecode/agent-runtime-contracts/codex-failure'
import { CodexOwnServer } from './codex-own-server.ts'
import { lostSessionIn } from './lost-session.ts'
import { jsonOf, short } from '@notrecode/agent-runtime-contracts/protocol-lines'
import { Spend } from '@notrecode/agent-runtime-contracts/spend'
import { codexToolViews } from './tool-views.ts'

/**
 * Codex's app-server protocol: one `codex app-server` process per thread, JSON-RPC over stdio, `thread/start` once and
 * `turn/start` per turn, the stored thread id resumed on the next process.
 *
 * The message shapes are the ones this repository already records: the handshake (`initialize`, `initialized`,
 * `account/rateLimits/read`) in `plugins/ai-accounts/src/drivers.ts:328-336`, the rest (`thread/start`, `turn/start`,
 * `item/started|completed`, `turn/completed`, `error`, with camelCase items: `agentMessage`, `reasoning`,
 * `commandExecution`, `fileChange`, `mcpToolCall`, `webSearch`) mapped from t3code's `packages/effect-codex-app-server`
 * in `plugins/agent-runtimes/README.md`. `codex exec --json` stays the default protocol of the `codex`
 * runtime, which runs a local turn whose mode asks here instead (exec cannot ask mid-turn); a profile chooses this
 * one for every turn by naming `codex-app-server`, which resolves it from `builtinProtocols`.
 *
 * A turn of this protocol runs through `codexAppServerThread`, which owns one process per thread (an app-server outlives
 * the turn it ran, and `runExternalProcess` waits for its process to exit), while the descriptor below names the CLI and
 * decodes its notifications. Golden rule 7 holds either way: the server is the CLI the person signed into, and this module
 * never reads or passes a Codex token.
 *
 * Approvals: a turn that hands `permissions` asks the person about each call the server asks about, on the run's own
 * permission request card while the server waits (`ask` mode: `untrusted` and read-only; `auto-edit`: `on-request` and writable).
 * Without it the thread is opened with the policy that never asks, in a read-only sandbox unless the thread's mode is
 * `full-access`, and a request the server sends anyway is declined rather than left waiting.
 */
const codexAppServerProtocolId = 'codex-app-server'

const clientInfo = { name: 'notrecode', title: 'NOTREcode', version: '0.1.0' } as const

/** stderr kept for a failure's reason: enough for the server's own error, never the whole transcript. */
const stderrLines = 20
/** How long a stopped server's stderr is still read for its reason. */
const stderrWait = '2 seconds'

/**
 * The policy a thread opens with when nobody can answer: Codex's own default (`on-request`) asks before a command runs,
 * and an ask nobody answers would hang the turn. `never` runs the thread's commands inside its sandbox without asking,
 * which is what `codex exec` does for a turn.
 */
const approvalPolicy = 'never'

/**
 * The sandbox a thread opens in: read-only, exactly like `codex exec --sandbox read-only`, unless the thread's mode opted
 * out of asking (`full-access`): then nothing is sandboxed, like `codex exec --dangerously-bypass-approvals-and-sandbox`.
 * `workspace-write` alone would still ask to escalate a write outside the workspace, which nothing here answers.
 */
const sandbox = (fullAccess: boolean) => (fullAccess ? 'danger-full-access' : 'read-only')

const JsonRpcError = Schema.Struct({ code: Schema.optionalKey(Schema.Number), message: Schema.String })

/**
 * One line the server wrote: a reply (`id` and `result` or `error`), a notification (a `method`), or a server-initiated
 * request (an `id` and a `method`): an approval, a question or a form, each answered below (`answerServerRequest`).
 */
const ServerMessage = Schema.Struct({
  id: Schema.optionalKey(Schema.Union([Schema.Number, Schema.String])),
  method: Schema.optionalKey(Schema.String),
  params: Schema.optionalKey(Schema.Json),
  result: Schema.optionalKey(Schema.Json),
  error: Schema.optionalKey(JsonRpcError),
})
type ServerMessage = typeof ServerMessage.Type
const decodeServerMessage = Schema.decodeUnknownOption(ServerMessage)

const CodexItem = Schema.Union([
  Schema.Struct({ id: Schema.String, type: Schema.Literal('agentMessage'), text: Schema.String }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('reasoning'),
    // `text` on a reconciled entry; `summary`/`content` on a live one.
    text: Schema.optionalKey(Schema.String),
    summary: Schema.optionalKey(Schema.Array(Schema.String)),
    content: Schema.optionalKey(Schema.Array(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('commandExecution'),
    command: Schema.String,
    aggregatedOutput: Schema.optionalKey(Schema.NullOr(Schema.String)),
    exitCode: Schema.optionalKey(Schema.NullOr(Schema.Number)),
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('fileChange'),
    changes: Schema.Json,
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({
    id: Schema.String,
    type: Schema.Literal('mcpToolCall'),
    server: Schema.String,
    tool: Schema.String,
    arguments: Schema.optionalKey(Schema.Json),
    result: Schema.optionalKey(Schema.Json),
    error: Schema.optionalKey(Schema.Json),
    status: Schema.optionalKey(Schema.NullOr(Schema.String)),
  }),
  Schema.Struct({ id: Schema.String, type: Schema.Literal('webSearch'), query: Schema.optionalKey(Schema.String) }),
])

const CodexUsage = Schema.Struct({
  inputTokens: Schema.Number,
  cachedInputTokens: Schema.optionalKey(Schema.Number),
  /** Part of `inputTokens`, like the cached reads; older CLIs leave it out. */
  cacheWriteInputTokens: Schema.optionalKey(Schema.Number),
  outputTokens: Schema.Number,
  reasoningOutputTokens: Schema.optionalKey(Schema.Number),
})

const ItemCompleted = Schema.Struct({ item: CodexItem })
/** The ask Codex sends before a command or a patch runs: the item it is about, and the command line when it has one. */
const CallAsked = Schema.Struct({ itemId: Schema.String, command: Schema.optionalKey(Schema.NullOr(Schema.String)) })
const decodeCallAsked = Schema.decodeUnknownOption(CallAsked)
const ThreadStarted = Schema.Struct({ threadId: Schema.String })
const TurnCompleted = Schema.Struct({
  turn: Schema.Struct({ id: Schema.optionalKey(Schema.String), status: Schema.optionalKey(Schema.String) }),
})
/** `total` is the whole thread's so far (a resumed thread included); `last` is the newest model response's own. */
const TokenUsageUpdated = Schema.Struct({
  tokenUsage: Schema.Struct({ last: CodexUsage, modelContextWindow: Schema.optionalKey(Schema.NullOr(Schema.Number)) }),
})
const decodeTokenUsageUpdated = Schema.decodeUnknownOption(TokenUsageUpdated)
const TurnError = Schema.Struct({ error: JsonRpcError })
/** The notice of an error the server retries itself: `willRetry` says the stream comes back, so the turn goes on. */
const decodeRetryNotice = Schema.decodeUnknownOption(Schema.Struct({ willRetry: Schema.Literal(true) }))
const ThreadReply = Schema.Struct({ thread: Schema.Struct({ id: Schema.String }) })

const decodeItemCompleted = Schema.decodeUnknownOption(ItemCompleted)
const decodeThreadStarted = Schema.decodeUnknownOption(ThreadStarted)
const decodeTurnCompleted = Schema.decodeUnknownOption(TurnCompleted)
const decodeTurnError = Schema.decodeUnknownOption(TurnError)
const decodeThreadReply = Schema.decodeUnknownOption(ThreadReply)
const decodeTurnStarted = Schema.decodeUnknownOption(Schema.Struct({ turn: Schema.Struct({ id: Schema.String }) }))

/** codex-cli 0.179 `MessagePhase`: the text that ends a turn says so, on the models that report it. */
const FinalAnswer = Schema.Struct({
  threadId: Schema.String,
  item: Schema.Struct({ type: Schema.Literal('agentMessage'), phase: Schema.Literal('final_answer') }),
})
const isFinalAnswer = Schema.is(FinalAnswer)
const decodeOnThread = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.String }))

/**
 * Whether a notification belongs to another thread of this server: an agent the turn spawned runs on its own thread
 * (codex-cli 0.177.1 `Thread.parentThreadId`), and its items, its `thread/started` and its `turn/completed` would
 * otherwise read as the turn's own rows, a second session or the turn's end. Its spend still counts: the turn paid it;
 * the size of its context does not, and `turnEvents` drops that.
 */
const onOtherThread = (message: ServerMessage, threadId: string) =>
  message.method !== 'thread/tokenUsage/updated' &&
  Option.match(decodeOnThread(message.params), { onNone: () => false, onSome: params => params.threadId !== threadId })
const nullableText = Schema.optionalKey(Schema.NullOr(Schema.String))
const decodeCollaboration = Schema.decodeUnknownOption(
  Schema.Struct({
    item: Schema.Union([
      Schema.Struct({
        type: Schema.Literal('subAgentActivity'),
        id: Schema.String,
        kind: Schema.String,
        agentThreadId: Schema.String,
        agentPath: nullableText,
        model: nullableText,
      }),
      Schema.Struct({
        type: Schema.Literal('collabAgentToolCall'),
        id: Schema.String,
        tool: Schema.String,
        status: Schema.String,
        receiverThreadIds: Schema.Array(Schema.String),
        prompt: nullableText,
        model: nullableText,
        agentsStates: Schema.Record(Schema.String, Schema.Struct({ status: Schema.String, message: nullableText })),
      }),
    ]),
  }),
)

const terminalState = (status: string) => {
  if (status === 'completed') return 'finished'
  if (status === 'interrupted' || status === 'shutdown') return 'cancelled'
  if (status === 'errored' || status === 'notFound') return 'failed'
  return null
}

/** Astra announces a spawn only as activity and sends its answer on the child thread. Other models
 * name the receiver on spawnAgent and return the answer in wait's state map. Both identify one child. */
const childReader = (threadId: string) => {
  const children = new Map<string, { callId: string; text: string | null; done: boolean }>()
  const finish = (id: string, status: string, text?: string | null): ExternalEvent[] => {
    const child = children.get(id)
    if (!child || child.done) return []
    const state = terminalState(status)
    if (state === null) return []
    child.done = true
    return [{ _tag: 'Subagent', parent: child.callId, activity: { _tag: 'Ended', state, text: text ?? child.text } }]
  }
  return (message: ServerMessage, ordinary: (message: ServerMessage) => ReadonlyArray<ExternalEvent>): ReadonlyArray<ExternalEvent> => {
    if (message.method !== 'item/started' && message.method !== 'item/completed') return ordinary(message)
    const source = Option.getOrUndefined(decodeOnThread(message.params))?.threadId ?? threadId
    const owner = children.get(source)
    if (source !== threadId && !owner) return []
    const underOwner = (event: ExternalEvent): ExternalEvent[] => {
      if (!owner) return [event]
      if (event._tag === 'Text') owner.text = event.text
      if (event._tag === 'Text' || event._tag === 'ToolCall' || event._tag === 'ToolResult')
        return [{ _tag: 'Subagent', parent: owner.callId, activity: event }]
      return []
    }
    const item = Option.getOrUndefined(decodeCollaboration(message.params))?.item
    if (!item) return ordinary(message).flatMap(underOwner)
    if (message.method !== 'item/completed') return []
    const events: ExternalEvent[] = []
    const activity = item.type === 'subAgentActivity'
    const receiver = activity ? item.agentThreadId : item.receiverThreadIds[0]
    const spawn = activity ? item.kind === 'started' : item.tool === 'spawnAgent'
    if (spawn && receiver && !children.has(receiver)) {
      const task = activity ? null : (item.prompt ?? null)
      const name = activity ? (item.agentPath?.split('/').at(-1) ?? null) : (task?.split('\n')[0] ?? null)
      children.set(receiver, { callId: item.id, text: null, done: false })
      events.push(...underOwner({ _tag: 'ToolCall', callId: item.id, tool: 'spawnAgent', input: { prompt: task, threadId: receiver } }), {
        _tag: 'Subagent',
        parent: item.id,
        activity: { _tag: 'Started', background: false, name, task, model: item.model ?? null },
      })
    }
    if (activity) return [...events, ...finish(item.agentThreadId, item.kind)]
    if (!spawn || !receiver)
      events.push(
        ...underOwner({
          _tag: 'ToolCall',
          callId: item.id,
          tool: item.tool,
          input: { receiverThreadIds: [...item.receiverThreadIds], prompt: item.prompt ?? null },
        }),
        ...underOwner({ _tag: 'ToolResult', callId: item.id, output: { status: item.status }, isError: item.status === 'failed' }),
      )
    for (const [id, state] of Object.entries(item.agentsStates)) events.push(...finish(id, state.status, state.message))
    return events
  }
}

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))

/**
 * A normal end, which nobody needs to hear about: the owner closed the fiber (an interruption), or a producer finished
 * its stream and signaled `Cause.Done`, which is how an ended queue reads.
 */
const endedNormally = (cause: Cause.Cause<unknown>): boolean =>
  Cause.hasInterruptsOnly(cause) || cause.reasons.every(reason => Cause.isFailReason(reason) && Cause.isDone(reason.error))

/**
 * What a reader fiber of this session does with the cause that ended it. An end that is normal stays quiet; anything
 * else — a defect in a line handler, a stream that stopped, a failure carrying what the server said — would otherwise
 * vanish with the fiber, and the turn would wait on a reader that is gone for a reason nothing recorded. Logging is
 * best effort and never a new exit: the fiber's owner still decides whether the session ends.
 *
 * `Debug` is for the fiber whose failure is expected on every close: reading the exit code of a session the scope just
 * SIGTERMed fails as a `PlatformError`, and that is not a fact worth a warning on each turn.
 */
// oxlint-disable-next-line antislop/no-export-bag -- the one reader-cause seam: five session fibers end through it, and the test drives this guard, not a copy.
export const logUnlessNormalEnd =
  (what: string, level: 'Warn' | 'Debug' = 'Warn') =>
  <E>(cause: Cause.Cause<E>): Effect.Effect<void> =>
    endedNormally(cause) ? Effect.void : level === 'Debug' ? Effect.logDebug(what, cause) : Effect.logWarning(what, cause)

/** A completed item as the events it publishes: a call and its result together, never a call without an answer. */
const itemEvents = (item: typeof CodexItem.Type): ReadonlyArray<ExternalEvent> => {
  if (item.type === 'agentMessage') return [{ _tag: 'Text', text: item.text }]
  if (item.type === 'reasoning') return [{ _tag: 'Reasoning', text: item.text ?? [...(item.summary ?? []), ...(item.content ?? [])].join('\n') }]
  if (item.type === 'commandExecution')
    return [
      { _tag: 'ToolCall', callId: item.id, tool: 'shell', input: { command: item.command } },
      {
        _tag: 'ToolResult',
        callId: item.id,
        output: { output: item.aggregatedOutput ?? null, exitCode: item.exitCode ?? null, status: item.status ?? null },
        isError: item.exitCode !== undefined && item.exitCode !== null && item.exitCode !== 0,
      },
    ]
  if (item.type === 'fileChange')
    return [
      { _tag: 'ToolCall', callId: item.id, tool: 'file_change', input: fileChangeInput(item.changes) },
      { _tag: 'ToolResult', callId: item.id, output: { status: item.status ?? null }, isError: item.status === 'failed' },
    ]
  if (item.type === 'mcpToolCall')
    return [
      { _tag: 'ToolCall', callId: item.id, tool: `${item.server}/${item.tool}`, input: item.arguments ?? null },
      {
        _tag: 'ToolResult',
        callId: item.id,
        output: { result: item.result ?? null, error: item.error ?? null, status: item.status ?? null },
        // Codex writes `"error": null` on every call that succeeded.
        isError: (item.error !== undefined && item.error !== null) || item.status === 'failed',
      },
    ]
  return [{ _tag: 'ToolCall', callId: item.id, tool: 'web_search', input: { query: item.query ?? null } }]
}

const FileChanges = Schema.Array(Schema.Struct({ path: Schema.String, diff: Schema.optionalKey(Schema.String) }))
const decodeFileChanges = Schema.decodeUnknownOption(FileChanges)

/**
 * A patch's arguments as a row and a card read them: the files it touches (`path`) and one diff of them all (`diff`,
 * each file's own after its path), beside Codex's own `changes`.
 */
const fileChangeInput = (changes: Schema.Json): Record.ReadonlyRecord<string, Schema.Json> =>
  Option.match(decodeFileChanges(changes), {
    onNone: () => ({ changes }),
    onSome: files => ({
      path: files.map(file => file.path).join(', '),
      diff: files.map(file => `${file.path}\n${file.diff ?? ''}`).join('\n'),
      changes,
    }),
  })

/**
 * A started call as its row, before it runs: the command line or the patch (path, kind and diff per file), so the row
 * and the permission request card show what is asked, the way Claude's `tool_use` arrives before its permission prompt.
 */
const startedCall = (item: typeof CodexItem.Type): ExternalEvent | null => {
  if (item.type === 'commandExecution') return { _tag: 'ToolCall', callId: item.id, tool: 'shell', input: { command: item.command } }
  if (item.type === 'fileChange') return { _tag: 'ToolCall', callId: item.id, tool: 'file_change', input: fileChangeInput(item.changes) }
  return null
}

/** When a tool starts and ends, for the time the model did not work; what the model writes itself is no tool. */
const toolClock = (decoded: Option.Option<typeof ItemCompleted.Type>, running: boolean): ReadonlyArray<ExternalEvent> =>
  Option.match(decoded, {
    onNone: () => [],
    onSome: ({ item }) => (item.type === 'agentMessage' || item.type === 'reasoning' ? [] : [{ _tag: 'ToolClock', callId: item.id, running }]),
  })

/** The approval asks about a command or a patch, whose call the turn shows before it asks. */
const callApprovals = new Set(['item/commandExecution/requestApproval', 'item/fileChange/requestApproval'])

/** How long a turn's last answer waits for the size Codex reports after it, when the server says nothing more. */
const answerWait = '500 millis'
/** How long an ask waits for its call's row; an older server that announces no row is asked about after it anyway. */
const rowGrace = '2 seconds'

/** How long a turn told to stop (`turn/interrupt`) gets to end itself before its server is killed. */
export const interruptGraceMs = 3_000

/** How long the server gets after SIGTERM before the kill is forced: Codex drains a running command on SIGTERM. */
export const killAfterMs = 1_000

/** stderr as a failure message carries it: the server's last lines, bounded. */
const tail = (lines: ReadonlyArray<string>) => short(lines.slice(-stderrLines).join('\n'), 2_000)

/**
 * What one server line says as runtime events, or null when it says nothing this protocol publishes (a reply, an
 * `item/started` the completed item will carry, a method a newer server added). A `turn/completed` that failed becomes
 * a `Failure`, so a turn the CLI refused is not silently empty.
 */
const notificationEvents = (message: ServerMessage): ReadonlyArray<ExternalEvent> | null => {
  if (message.method === 'thread/started') {
    const decoded = decodeThreadStarted(message.params)
    return Option.isSome(decoded) ? [{ _tag: 'Session', sessionId: decoded.value.threadId }] : null
  }
  if (message.method === 'item/completed') {
    const decoded = decodeItemCompleted(message.params)
    return Option.isSome(decoded) ? itemEvents(decoded.value.item) : null
  }
  // codex-cli 0.174 reports spend per model response, never on `turn/completed` (recorded 2026-12-07): each response's own
  // `last` adds up to the turn, where `total` would count every earlier turn of the thread again.
  if (message.method === 'thread/tokenUsage/updated') {
    const decoded = decodeTokenUsageUpdated(message.params)
    if (Option.isNone(decoded)) return null
    const { last: usage, modelContextWindow: window } = decoded.value.tokenUsage
    return [
      // The prompt of the newest response, cached part included, is what the conversation holds now.
      { _tag: 'Context', tokens: Math.trunc(usage.inputTokens), ...(window === undefined || window === null ? {} : { window: Math.trunc(window) }) },
      {
        _tag: 'Usage',
        provider: codexProtocolId,
        model: null,
        inputTokens: Math.trunc(usage.inputTokens),
        outputTokens: Math.trunc(usage.outputTokens),
        cachedTokens: Math.trunc(usage.cachedInputTokens ?? 0),
        ...Spend.cacheWrites(usage.cacheWriteInputTokens),
        costMicros: 0,
        time: { _tag: 'ToolsMarked' },
      },
    ]
  }
  if (message.method === 'turn/completed') {
    const decoded = decodeTurnCompleted(message.params)
    if (Option.isNone(decoded)) return null
    return decoded.value.turn.status === 'failed' ? [{ _tag: 'Failure', message: 'codex app-server reported the turn failed' }] : []
  }
  if (message.method === 'error') {
    if (retrying(message)) return []
    const decoded = decodeTurnError(message.params)
    return Option.isSome(decoded) ? [{ _tag: 'Failure', message: short(codexFailureMessage(decoded.value.error.message), 2_000) }] : null
  }
  return null
}

/** An error the server says it retries: the stream comes back and the turn goes on, so it ends nothing and fails nothing. */
const retrying = (message: ServerMessage) => message.method === 'error' && Option.isSome(decodeRetryNotice(message.params))

/** Whether a line ends the turn being read: its completion, or the final error the server reported instead. */
const endsTurn = (message: ServerMessage) => message.method === 'turn/completed' || (message.method === 'error' && !retrying(message))

/**
 * The protocol descriptor: the id a profile names, the CLI it launches and the decoding of its notifications. Its
 * `args` are the server's own command line; a turn is a `turn/start` on the running process, which is what
 * `codexAppServerThread` writes, so `stdin` carries nothing (`runExternalProcess` starts one process per turn and
 * waits for its exit, which an app-server never gives).
 */
export const codexAppServerProtocol: ExternalProtocol = {
  id: codexAppServerProtocolId,
  toolViews: codexToolViews,
  asksQuestions: true,
  binary: 'codex',
  defaultModel: 'codex',
  args: () => ['app-server'],
  appendsInstructions: true,
  stdin: () => null,
  images: true,
  promptOnSession: true,
  forksSession: true,
  holdsToReading: 'own-sandbox',
  parseLine: line =>
    Option.flatMap(jsonOf(line), json => Option.flatMap(decodeServerMessage(json), message => Option.fromNullishOr(notificationEvents(message)))),
}

export interface CodexAppServerOptions {
  readonly spawner: ChildProcessSpawner.ChildProcessSpawner['Service']
  /** The CLI to run, resolved on `PATH`; a runtime setting overrides it. */
  readonly binary: string
  /** Extra arguments, before the server's own `app-server`. */
  readonly extraArgs?: ReadonlyArray<string>
  /** The niceness the server starts at, and every command its turns start with it (`LaunchPriority`); null is this server's own. */
  readonly launchPriority?: number | null | undefined
  /** The thread's workspace: the server runs there, as `codex exec` does. */
  readonly cwd: string
  /** Selects the account's CLI profile: a string sets a variable, null removes an inherited one. */
  readonly environment?: Record.ReadonlyRecord<string, string | null>
  /** The model the runtime asks for; the CLI's own default when null. */
  readonly model?: string | null
  /** The thread id the last turn stored: the server resumes it. Null starts a thread. */
  readonly threadId?: string | null
  /** Continue in a copy of `threadId` that ends with this turn of it (`thread/fork`), never in the thread itself. */
  readonly forkAt?: string | undefined
  /**
   * The thread's permission mode lets every tool run unasked; only then may the thread open writable. Absent or false opens
   * read-only, because this transport cannot park a write for a person.
   */
  readonly fullAccess?: boolean
  /**
   * The person answers each call the server asks about, on the run's permission request card: the thread opens under a policy that
   * asks (`untrusted` and read-only, or `on-request` and writable when `edits` run unasked, t3code's mapping) instead of
   * one that never does. Absent keeps the never-asking, read-only thread.
   */
  readonly permissions?: { readonly ask: (request: PermissionRequest) => Effect.Effect<boolean>; readonly edits: boolean } | undefined
  /**
   * The person answers what the server asks that is not a call (`request_user_input`, an MCP server's form) as a notrecode
   * question. Absent answers nothing, and the server gets an empty answer instead of waiting.
   */
  readonly question?: ((questions: ReadonlyArray<CliQuestion>) => Effect.Effect<ReadonlyArray<CliAnswer>>) | undefined
  /** Asks the person about a NOTREcode call this server's turn made over MCP (`CardApprovals`). */
  readonly parkedCall?: ((id: string) => Effect.Effect<boolean | undefined>) | undefined
  /**
   * NOTREcode's own MCP server, for a thread whose `permissions` ask: it goes in when the thread opens, under a name no
   * other Codex settings use (`CodexOwnServer`). Any other thread gets it in `extraArgs`.
   */
  readonly ownServer?: McpGatewayServer | undefined
  /** Registers the way to stop the server (an interrupt); the release below drops it. */
  readonly register?: ((started: StartedCli) => void) | undefined
  readonly unregister?: () => void
}

/** One thread's live server: the thread it runs and the turns it answers. */
export interface CodexAppServerSession {
  readonly threadId: string
  /** One turn's events, which fail when the server died before it completed the turn. */
  readonly turn: (prompt: string, images?: ReadonlyArray<ExternalImage>) => Stream.Stream<ExternalEvent, ExternalAgentFailure>
  /** Stops the server: the process goes when the thread does. */
  readonly stop: Effect.Effect<void>
  /** The lines the server printed so far that this protocol could not decode: a newer server's shape shows here. */
  readonly unhandledLines: Effect.Effect<number>
}

/**
 * Starts (or resumes) the thread's app-server and keeps it until the scope closes, which kills the process: one
 * process per thread, not per turn. A second call for the same thread resumes the stored id on a new process.
 */
export const codexAppServerThread = (
  options: CodexAppServerOptions,
): Effect.Effect<CodexAppServerSession, ExternalAgentFailure, Scope.Scope | FileSystem.FileSystem | Path.Path> =>
  Effect.acquireRelease(
    Effect.gen(function* () {
      const spawner = options.spawner
      const couldNotStart = (error: { readonly message: string }) =>
        new ExternalAgentFailure({
          message: `could not start ${options.binary} app-server: ${error.message}`,
          hint: `Install Codex and make sure "${options.binary}" is on PATH, or point the agent CLI at it with { binary: "/absolute/path" }.`,
        })
      // The program is looked up before anything is spawned, so a name nothing installed fails here, with or without `nice`
      // in front (`LaunchPriority.launch`).
      const command = yield* LaunchPriority.launch({
        priority: options.launchPriority,
        binary: options.binary,
        args: [...(options.extraArgs ?? []), 'app-server'],
        options: {
          cwd: options.cwd,
          env: Record.map(options.environment ?? {}, value => value ?? undefined),
          stdin: 'pipe',
          stdout: 'pipe',
          stderr: 'pipe',
          extendEnv: true,
          forceKillAfter: '1 second',
        },
      }).pipe(Effect.mapError(couldNotStart))
      const handle = yield* spawner.spawn(command).pipe(Effect.mapError(couldNotStart))
      const scope = yield* Effect.scope
      const messages = yield* Queue.unbounded<ServerMessage, ExternalAgentFailure>()
      /** The calls each `item/started` announced, by item id: an ask about one of them reads the patch it would apply. */
      const startedItems = new Map<string, typeof CodexItem.Type>()
      const exitCode = yield* Ref.make<number | null>(null)
      const stderr = yield* Ref.make<ReadonlyArray<string>>([])
      const unhandled = yield* Ref.make(0)
      const failure = (what: string) =>
        Effect.gen(function* () {
          const code = yield* Ref.get(exitCode)
          const lines = yield* Ref.get(stderr)

          const stateStore = codexStateStoreHint({
            binary: options.binary,
            home: options.environment?.CODEX_HOME ?? '${CODEX_HOME:-$HOME/.codex}',
            reason: lines.join('\n'),
          })
          return new ExternalAgentFailure({
            message: `codex app-server ${what} (exit ${code === null ? 'unknown' : code})${lines.length === 0 ? '' : `: ${tail(lines)}`}`,
            hint:
              stateStore ??
              `Restart the turn with agent.run: an app-server stops with its thread, so the next turn starts a new process and resumes the stored thread id. Then check that ${options.binary} is signed in (\`codex login status\`) and can run in the thread's workspace.`,
          })
        })

      /** Serialises the writer: two turns never interleave their JSON on one stdin. */
      const writes = yield* Queue.unbounded<string>()
      const encoder = new TextEncoder()

      const write = (message: Schema.Json) => Queue.offer(writes, `${JSON.stringify(message)}\n`)

      // One run for the session's whole input: running a sink per line would close the server's stdin after the first,
      // and a server whose input closed stops before it answers the next request.
      yield* Effect.forkScoped(
        Stream.run(Stream.fromQueue(writes).pipe(Stream.map(line => encoder.encode(line))), handle.stdin).pipe(
          // A server that closed its input is already gone: its exit code and stderr decide the failure.
          Effect.catchCause(logUnlessNormalEnd('the codex app-server stopped reading its input')),
        ),
      )
      yield* Effect.forkScoped(
        handle.stdout.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(line =>
            Effect.gen(function* () {
              if (line.trim() === '') return
              const decoded = Option.flatMap(jsonOf(line), decodeServerMessage)
              // A line this protocol cannot decode is a diagnostic, not a failure: it is counted, as a newer server may add shapes.
              if (Option.isNone(decoded)) return yield* Ref.update(unhandled, count => count + 1)
              const message = decoded.value
              if (message.method === 'item/started') {
                const started = decodeItemCompleted(message.params)
                if (Option.isSome(started)) startedItems.set(started.value.item.id, started.value.item)
              }
              // A request (an `id` and a `method`) is answered before it is queued: the server's turn waits on the reply.
              if (message.id !== undefined && message.method !== undefined) {
                const asked = callApprovals.has(message.method) ? decodeCallAsked(message.params) : Option.none()
                const item = Option.isSome(asked) ? startedItems.get(asked.value.itemId) : undefined
                // A command is asked about before Codex starts its item: its row goes out first, so the card has a call to show.
                if (Option.isSome(asked) && item === undefined && typeof asked.value.command === 'string') {
                  const announced = { id: asked.value.itemId, type: 'commandExecution' as const, command: asked.value.command }
                  startedItems.set(announced.id, announced)
                  yield* Queue.offer(messages, {
                    method: 'item/started',
                    params: { ...Option.getOrElse(decodeOnThread(message.params), () => ({})), item: announced },
                  })
                }
                // A patch ask carries no patch: the one its `item/started` announced is what the person approves.
                const params =
                  item?.type === 'fileChange'
                    ? { ...Option.getOrElse(decodeFields(message.params), () => ({})), ...fileChangeInput(item.changes) }
                    : message.params
                yield* write({
                  id: message.id,
                  ...(yield* answerServerRequest(
                    { permission: options.permissions?.ask, question: options.question, parkedCall: options.parkedCall },
                    message.id,
                    message.method,
                    params,
                  )),
                })
              }
              yield* Queue.offer(messages, message)
            }),
          ),
          Effect.catchCause(logUnlessNormalEnd('the codex app-server reader stopped; the turn waits on it no longer')),
        ),
      )
      const stderrRead = yield* Effect.forkScoped(
        handle.stderr.pipe(
          Stream.decodeText(),
          Stream.splitLines,
          Stream.runForEach(line => Ref.update(stderr, lines => [...lines, line].slice(-stderrLines))),
          Effect.catchCause(logUnlessNormalEnd('the codex app-server stderr reader stopped; a failure reason misses it')),
        ),
      )
      // The exit code first, then the queue's failure: a reader woken by the server's death finds the reason recorded.
      yield* Effect.forkScoped(
        handle.exitCode.pipe(
          Effect.map(code => Number(code)),
          Effect.catchCause(cause =>
            Effect.andThen(
              logUnlessNormalEnd('the codex app-server exit code could not be read; the failure names it as unknown', 'Debug')(cause),
              Effect.succeed<number | null>(null),
            ),
          ),
          Effect.flatMap(code =>
            Effect.andThen(
              // Its last words can still be in the pipe; a process it started may hold that open, so the wait has an end.
              Effect.andThen(Ref.set(exitCode, code), Effect.timeoutOption(Fiber.await(stderrRead), stderrWait)),
              Effect.flatMap(failure('stopped before it completed the turn'), error => Queue.fail(messages, error)),
            ),
          ),
          Effect.asVoid,
        ),
      )

      /** One line from the server, or none once it is gone. */
      const takeMessage = Queue.take(messages).pipe(
        Effect.map(Option.some<ServerMessage>),
        Effect.catchCause(cause =>
          Effect.andThen(logUnlessNormalEnd('the codex app-server queue ended; no line answers the turn')(cause), Effect.succeed(Option.none<ServerMessage>())),
        ),
      )

      /** The reply to `id`, skipping notifications that arrive before it. */
      const replyTo = (id: number, method: string): Effect.Effect<Schema.Json, ExternalAgentFailure> =>
        Effect.flatMap(takeMessage, message =>
          Effect.gen(function* () {
            // The server is gone: no line will ever answer.
            if (Option.isNone(message)) {
              const error = yield* failure(`stopped before it answered ${method}`)
              return yield* error
            }
            const value = message.value
            if (value.method !== undefined || value.id !== id) return yield* replyTo(id, method)
            if (value.error !== undefined)
              return yield* new ExternalAgentFailure({
                message: `codex app-server refused ${method}: ${value.error.message}`,
                hint: 'Call agent.run again once the server accepts the request; `codex login status` says whether this profile can.',
              })

            return value.result ?? null
          }),
        )

      const ask = (id: number, method: string, params?: Schema.Json) =>
        Effect.andThen(write(params === undefined ? { id, method } : { id, method, params }), replyTo(id, method))

      yield* ask(1, 'initialize', { clientInfo })
      yield* write({ method: 'initialized' })
      const stored = options.threadId ?? null
      // Both open a thread under the same policy and sandbox: a resumed thread must not fall back to Codex's asking default.
      const asking = options.permissions !== undefined && options.fullAccess !== true
      const threadSandbox = asking && options.permissions?.edits === true ? 'workspace-write' : sandbox(options.fullAccess === true)
      const threadPolicy = asking ? (options.permissions?.edits === true ? 'on-request' : 'untrusted') : approvalPolicy
      // Named on a resume too: Codex then runs this turn's model and the effort of its launch, and without it goes on with
      // both as the session has them (codex-cli 0.179.0).
      const model = options.model == null ? {} : { model: options.model }
      const wanted = asking ? options.ownServer : undefined
      const otherNames = (id: number) =>
        ask(id, 'config/read', { includeLayers: true, cwd: options.cwd }).pipe(Effect.option, Effect.map(Option.flatMap(CodexOwnServer.namesIn)))
      // A Codex that does not name its layers gets the entry as before: it then asks about each call itself.
      const taken = wanted === undefined ? Option.none() : yield* otherNames(2)
      const ownName =
        wanted === undefined
          ? undefined
          : CodexOwnServer.openingName(
              wanted.name,
              Option.getOrElse(taken, () => new Set<string>()),
            )
      const own =
        wanted === undefined || ownName === undefined ? {} : { config: CodexOwnServer.config(wanted, { name: ownName, trusted: Option.isSome(taken) }) }
      const opened = { cwd: options.cwd, approvalPolicy: threadPolicy, sandbox: threadSandbox, ...model, ...own }
      const forks = stored !== null && options.forkAt !== undefined
      const opens = stored === null ? 'thread/start' : forks ? 'thread/fork' : 'thread/resume'
      // `excludeTurns`: Codex keeps the conversation; without it the answer carries every turn back, and nothing here reads them.
      const threadReply = yield* ask(
        3,
        opens,
        stored === null
          ? opened
          : options.forkAt !== undefined
            ? { ...opened, threadId: stored, lastTurnId: options.forkAt, excludeTurns: true }
            : { threadId: stored, approvalPolicy: threadPolicy, sandbox: threadSandbox, ...model, ...own, excludeTurns: true },
      )
      // Read again now that the thread holds its settings: a file written in between could have added to the entry.
      if (ownName !== undefined && Option.isSome(taken)) {
        const now = yield* otherNames(4)
        if (Option.isNone(now) || CodexOwnServer.freeName(ownName, now.value) !== ownName)
          return yield* new ExternalAgentFailure({
            message: `Codex's settings gained an MCP server named "${ownName}" while this turn was starting, so the turn was not started`,
            hint: 'Run the turn again: NOTREcode then takes another name for its own tools.',
          })
      }
      const started = decodeThreadReply(threadReply)
      // The server's own id when it said one; the resumed id it was asked for otherwise. A copy has only its own: the
      // stored one is the other thread's conversation.
      const threadId = Option.isSome(started) ? started.value.thread.id : forks ? null : stored
      if (threadId === null)
        return yield* new ExternalAgentFailure({
          message: `codex app-server answered ${opens} without a thread id`,
          hint: 'Update Codex (`npm i -g @openai/codex@latest`), then call agent.run again.',
        })

      const nextId = yield* Ref.make(4)
      /** The turn running now and the signal of its end, so a stop interrupts that turn before it kills the server. */
      const running = yield* Ref.make<{ readonly turnId: string; readonly ended: Deferred.Deferred<void> } | null>(null)
      /** Calls whose row went out when they started: their completion adds the result, never the call again. */
      const announced = new Set<string>()
      const readChild = childReader(threadId)
      const ownRow = wanted === undefined || ownName === undefined ? (event: ExternalEvent) => event : CodexOwnServer.rows(wanted.name, ownName)
      const turnEvents = (message: ServerMessage): ReadonlyArray<ExternalEvent> => {
        if (message.method === 'item/started') {
          const started = decodeItemCompleted(message.params)
          const begun = Option.isSome(started) ? startedCall(started.value.item) : null
          const call = begun === null ? null : ownRow(begun)
          const clock = toolClock(started, true)
          if (call === null || call._tag !== 'ToolCall' || announced.has(call.callId)) return clock
          announced.add(call.callId)
          return [call, ...clock]
        }
        const elsewhere = Option.exists(decodeOnThread(message.params), params => params.threadId !== threadId)
        const events = (notificationEvents(message) ?? [])
          .map(ownRow)
          .filter(event => (event._tag !== 'ToolCall' || !announced.has(event.callId)) && (event._tag !== 'Context' || !elsewhere))
        return message.method === 'item/completed' ? [...events, ...toolClock(decodeItemCompleted(message.params), false)] : events
      }

      /**
       * A step names the size known when it is posted, and Codex reports a response's size after its text: at most 69 ms
       * after 47 last answers recorded with codex-cli 0.177 and 0.179. A turn's last answer waits for whatever the server
       * says next, `answerWait` at most, so its step carries its own size; every other text goes out at once.
       */
      const sizedAnswers = () => {
        const held: ExternalEvent[] = []
        const release = () => held.splice(0)
        const read = (message: ServerMessage): ReadonlyArray<ExternalEvent> => {
          const events = readChild(message, turnEvents)
          const before = release()
          if (message.method === 'item/completed' && isFinalAnswer(message.params) && message.params.threadId === threadId) {
            held.push(...events)
            return before
          }
          if (before.length === 0) return events
          return [...events.filter(event => event._tag === 'Context'), ...before, ...events.filter(event => event._tag !== 'Context')]
        }
        // The wait ends as a line of the queue, so the answer keeps its place among what the server says.
        const waitEnds = Effect.andThen(Effect.sleep(answerWait), Queue.offer(messages, {}))
        const next = (message: ServerMessage) =>
          Effect.suspend(() => {
            const events = read(message)
            return held.length === 0 ? Effect.succeed(events) : Effect.as(Effect.forkIn(waitEnds, scope), events)
          })
        return { next, release }
      }

      const turn = (prompt: string, images: ReadonlyArray<ExternalImage> = []): Stream.Stream<ExternalEvent, ExternalAgentFailure> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const id = yield* Ref.updateAndGet(nextId, current => current + 1)
            // Each picture as the file the turn wrote into the workspace, the way `codex exec --image` takes it.
            const pictures = images.map(image => ({ type: 'localImage', path: image.path }))
            const reply = yield* ask(id, 'turn/start', { threadId, input: [{ type: 'text', text: prompt }, ...pictures] })
            const ended = yield* Deferred.make<void>()
            const turnId = Option.getOrNull(Option.map(decodeTurnStarted(reply), started => started.turn.id))
            if (turnId !== null) yield* Ref.set(running, { turnId, ended })
            const end = yield* Ref.make<'completed' | 'reported' | null>(null)

            const answers = sizedAnswers()
            const answered = Stream.fromQueue(messages).pipe(
              Stream.filter(message => message.method === 'item/started' || message.method === 'item/completed' || !onOtherThread(message, threadId)),
              Stream.tap(message =>
                message.method === 'turn/completed' ? Ref.set(end, 'completed') : endsTurn(message) ? Ref.set(end, 'reported') : Effect.void,
              ),
              Stream.takeUntil(endsTurn),
              Stream.mapEffect(answers.next),
              Stream.flattenIterable,
              Stream.ensuring(Effect.andThen(Ref.set(running, null), Deferred.succeed(ended, undefined))),
            )
            const stopped = Stream.fromIterableEffect(
              Effect.flatMap(Ref.get(end), (reason): Effect.Effect<ReadonlyArray<ExternalEvent>, ExternalAgentFailure> =>
                reason === null ? Effect.flatMap(failure('stopped before it completed the turn'), error => Effect.fail(error)) : Effect.succeed([]),
              ),
            )
            // The thread's id first, so a resumed thread records its marker again: the turn answers on that thread.
            const session: ExternalEvent = { _tag: 'Session', sessionId: threadId }
            // A server that went away after its last answer still gave it.
            const given = answered.pipe(Stream.catchCause(cause => Stream.concat(Stream.fromIterable(answers.release()), Stream.failCause(cause))))
            return Stream.make(session).pipe(Stream.concat(given), Stream.concat(stopped))
          }),
        )

      // Codex drains a running command on SIGTERM (a `sleep 90` kept its server alive 86 s): the kill is forced after a second.
      const kill = Effect.ignore(handle.kill({ forceKillAfter: killAfterMs }))
      /**
       * Stops the turn the way Codex's own Esc does: `turn/interrupt` makes the server kill the command it runs (its sandbox
       * included, which a signal to this process group does not reach) and end the turn; the server goes after that, or
       * after a short grace when it does not answer.
       */
      const interrupt = Effect.gen(function* () {
        const current = yield* Ref.get(running)
        if (current === null) return
        const id = yield* Ref.updateAndGet(nextId, value => value + 1)
        yield* write({ id, method: 'turn/interrupt', params: { threadId, turnId: current.turnId } })
        yield* Deferred.await(current.ended).pipe(Effect.timeout(interruptGraceMs), Effect.ignore)
      })
      const stop = Effect.andThen(
        Effect.sync(() => options.unregister?.()),
        kill,
      )
      options.register?.({ kill: Effect.andThen(interrupt, kill), pid: handle.pid })
      return { threadId, turn, stop, unhandledLines: Ref.get(unhandled) } satisfies CodexAppServerSession
    }),
    session => session.stop,
  )

/**
 * One runtime turn on the thread's app-server, in the shape `runExternalProcess` returns: the server opens (or resumes
 * the stored thread), answers the turn's `turn/start`, and stops with the turn. A server killed by a cancel ends the turn
 * as a signal, which the run settles as cancelled instead of failed.
 */
export const runCodexAppServerTurn = Effect.fn('codex app server turn run')(function* <E>(
  spawner: ChildProcessSpawner.ChildProcessSpawner['Service'],
  request: ProcessRequest<E>,
): Effect.fn.Return<
  { readonly exitCode: number | null; readonly signal: string | null; readonly stderr: string; readonly unhandledLines: number; readonly events: number },
  E | ExternalAgentFailure,
  FileSystem.FileSystem | Path.Path
> {
  const killed = yield* Ref.make(false)
  const events = yield* Ref.make(0)
  const unhandled = yield* Ref.make(0)
  /** What the server said when it no longer holds the session (or the turn) it was asked to continue. */
  const lost = yield* Ref.make<string | null>(null)
  /** The calls whose row the thread has, by id: an ask about a command or a patch is posted after its row, never before. */
  const rows = new Map<string, Deferred.Deferred<void>>()
  const rowOf = (callId: string) => {
    const known = rows.get(callId)
    if (known !== undefined) return known
    const made = Deferred.makeUnsafe<void>()
    rows.set(callId, made)
    return made
  }
  const held = request.onlyReads !== undefined
  const fullAccess = ApprovalModes.allowsUnasked(request.approvalMode)
  const ask = request.askPermission
  const askAfterRow =
    ask === undefined
      ? undefined
      : (asked: PermissionRequest) =>
          asked.tool === 'shell' || asked.tool === 'file_change'
            ? Effect.andThen(Deferred.await(rowOf(asked.callId)).pipe(Effect.timeout(rowGrace), Effect.ignore), ask(asked))
            : ask(asked)
  /** The thread opens under a policy that asks, and with NOTREcode's own server in it (`CodexOwnServer`). */
  const asks = !held && !fullAccess && askAfterRow !== undefined
  const turn = Effect.scoped(
    Effect.gen(function* () {
      if (request.askCall !== undefined) yield* request.askCall.listen
      yield* ensureCodexHookTrust({
        spawner,
        binary: request.binary,
        extraArgs: request.extraArgs,
        gateway: request.mcpGateway,
        onlyReads: held,
        cwd: request.cwd,
        environment: Record.map(request.environment, value => value ?? undefined),
        extendEnv: true,
        ownsHome: request.ownsHome === true,
      })
      const server = yield* codexAppServerThread({
        spawner,
        binary: request.binary,
        extraArgs: [
          ...request.extraArgs,
          ...codexConfigArgs({
            gateway: request.mcpGateway,
            opensWithServer: asks,
            effort: request.effort,
            instructions: request.instructions,
            onlyReads: held,
            fullAccess,
            projectDocBytes: request.projectDocBytes,
            isolated: request.isolation != null,
          }),
        ],
        launchPriority: request.launchPriority,
        cwd: request.cwd,
        environment: { ...request.environment, ...request.turnEnvironment },
        model: request.model,
        threadId: request.sessionId,
        forkAt: request.forkAt,
        // Held, it runs in the sandbox that writes nothing and asks nobody to leave it, whatever the thread's mode.
        fullAccess: fullAccess && !held,
        permissions: asks ? { ask: askAfterRow, edits: request.editsAllowed === true } : undefined,
        ownServer: asks ? (request.mcpGateway ?? undefined) : undefined,
        question: request.askQuestion,
        parkedCall: request.askCall?.ask,
        register: started => request.register({ kill: Effect.andThen(Ref.set(killed, true), started.kill), pid: started.pid }),
        unregister: request.unregister,
      })
      yield* Stream.runForEach(server.turn(request.prompt, request.images ?? []), event =>
        Effect.andThen(
          Ref.update(events, count => count + 1),
          Effect.andThen(request.onEvents([event]), event._tag === 'ToolCall' ? Deferred.succeed(rowOf(event.callId), undefined) : Effect.void),
        ),
      ).pipe(Effect.ensuring(Effect.flatMap(server.unhandledLines, count => Ref.set(unhandled, count))))
    }),
  )
  // A turn the stop interrupted ends normally on the server's side; it is still a stopped turn, never an answered one.
  const stopped = yield* turn.pipe(
    Effect.andThen(Ref.get(killed)),
    // By class, not by tag: `onEvents` brings an error type of its own here, which a tag cannot tell apart.
    Effect.catchIf(Schema.is(ExternalAgentFailure), error =>
      Effect.gen(function* () {
        if (yield* Ref.get(killed)) return true
        if (request.sessionId === null || (yield* Ref.get(events)) > 0 || !lostSessionIn(error.message)) return yield* error
        yield* Ref.set(lost, error.message)

        return false
      }),
    ),
  )
  const lostSession = yield* Ref.get(lost)

  return {
    // Reported the way a CLI that exits on a lost session is: the turn then runs once more in a fresh one.
    exitCode: stopped ? null : lostSession === null ? 0 : 1,
    signal: stopped ? 'SIGTERM' : null,
    stderr: lostSession ?? '',
    unhandledLines: yield* Ref.get(unhandled),
    events: yield* Ref.get(events),
  }
})
