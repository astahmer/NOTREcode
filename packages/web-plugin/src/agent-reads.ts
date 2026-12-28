import { ReasoningEffort } from '@notrecode/runtime-contracts/reasoning-effort'
import { RoutePickedBy } from '@notrecode/runtime-contracts/route-pick'
import type { StreamOptions, TransportClient } from '@notrecode/transport/client'
import { Effect, Schema, Stream } from 'effect'

/**
 * What the thread panel reads of the agent loop, as the page provides it (`apps/web/src/web/shell/agent-reads.ts`): the
 * operations it calls, the events it draws and the rows it names. The plugin that serves them (`@notrecode/agent-loop`)
 * depends on the threads plugin, so a panel inside `plugins/threads` cannot import its contracts (`agent-loop → threads`
 * would be a workspace cycle); the page is an app and may, and it hands these narrowed views through this module, the
 * `page-registry` shape.
 *
 * The views are the panel's own vocabulary, decoded by the plugin's real contracts: a field a view names is one the
 * plugin answers, and the page's provider is where a renamed or widened contract fails to compile.
 */

/** The model route a thread runs on, as Settings stores it: a model, who pays (or automatic) and a reasoning effort. */
export const ThreadModelRoute = Schema.Struct({
  model: Schema.String,
  account: Schema.NullOr(Schema.String),
  effort: Schema.NullOr(ReasoningEffort),
  /** Set when a person picked the account. */
  pickedBy: Schema.optionalKey(RoutePickedBy),
})
export type ThreadModelRoute = typeof ThreadModelRoute.Type

/** `next-step`: the message waits for the turn's next safe point; `now`: the model call in flight is cut. */
const SteerMode = Schema.Literals(['next-step', 'now'])
type SteerMode = typeof SteerMode.Type

/** One agent's progress in a turn, as the panel draws it: what a delta, a call or a stop changed. */
const EventBase = { runId: Schema.String, threadId: Schema.String, step: Schema.Number }

/** Who stopped a turn: a person, an agent, its deadline, its parent run or a service. */
const Stopped = Schema.Struct({
  id: Schema.String,
  as: Schema.Literals(['person', 'agent', 'timeout', 'parent', 'service']),
  via: Schema.optionalKey(Schema.String),
})

export const AgentEvent = Schema.Union([
  Schema.TaggedStruct('StepStarted', EventBase),
  Schema.TaggedStruct('TextDelta', { ...EventBase, delta: Schema.String }),
  Schema.TaggedStruct('ReasoningDelta', { ...EventBase, delta: Schema.String }),
  Schema.TaggedStruct('PartialDropped', EventBase),
  Schema.TaggedStruct('ToolCalled', { ...EventBase, callId: Schema.String, operationId: Schema.String, input: Schema.Json }),
  Schema.TaggedStruct('ToolFinished', { ...EventBase, callId: Schema.String, isError: Schema.Boolean }),
  Schema.TaggedStruct('ApprovalNeeded', { ...EventBase, callId: Schema.String, reason: Schema.String }),
  Schema.TaggedStruct('Compacted', { ...EventBase, pruned: Schema.Number, summarizedThrough: Schema.NullOr(Schema.Number) }),
  Schema.TaggedStruct('StepFinished', { ...EventBase, finishReason: Schema.String, messageSeq: Schema.NullOr(Schema.Number) }),
  Schema.TaggedStruct('TurnFinished', { ...EventBase, stopReason: Schema.Literals(['stop', 'max-steps', 'interrupted', 'rejected']) }),
  Schema.TaggedStruct('SteerDelivery', {
    ...EventBase,
    messageId: Schema.String,
    messageSeq: Schema.Number,
    mode: SteerMode,
    state: Schema.Literals(['queued', 'delivered', 'applied']),
  }),
  Schema.TaggedStruct('Interrupted', {
    ...EventBase,
    state: Schema.Literals(['cancelled', 'paused']),
    by: Stopped,
    reason: Schema.NullOr(Schema.String),
  }),
])
export type AgentEvent = typeof AgentEvent.Type

/** A call's own correlation id (a WebMCP press), so its traces name the press like the rest of its work. */
interface CallOptions {
  readonly correlationId?: string
}

/** The operation the panel's recorded progress is filed under (`agent.events`), as a replay archive names it. */
export const agentEventsOperation = 'agent.events'

/** One progress delivery, with the bus cursor it came from. */
interface AgentProgress {
  readonly cursor: number
  readonly event: AgentEvent
}

/** The server's event log began again: what the panel holds of the thread is stale, and events follow after `cursor`. */
interface AgentLogRestarted {
  readonly cursor: number
  readonly restarted: true
}

/** What a page that draws a thread acts on: an event, or the news that the log began again; undefined for a plain lag. */
export const agentReading = <Event>(
  output:
    | { readonly _tag: 'Delivery'; readonly cursor: number; readonly event: Event }
    | { readonly _tag: 'Lagged'; readonly resumeCursor: number; readonly restarted?: boolean | undefined },
): { readonly cursor: number; readonly event: Event } | AgentLogRestarted | undefined => {
  if (output._tag !== 'Lagged') return { cursor: output.cursor, event: output.event }

  return output.restarted === true ? { cursor: output.resumeCursor, restarted: true } : undefined
}

/** A configured agent, as the panel names it: its id and its identity. */
export interface AgentRow {
  readonly id: string
  readonly name?: string | undefined
  readonly model: string | null
  readonly isDefault: boolean
  /** True for an agent a CLI runs (`agent-runtimes`). */
  readonly external?: boolean | undefined
  readonly harness?: string | null | undefined
}

/** The agent a thread's next turn runs unless the caller names one: who it is, nothing it runs with. */
interface AgentIdentity {
  readonly id: string
  readonly name?: string | undefined
}

/** An AI account, as a route's chip names it: the account and what it is called. */
export interface AccountRow {
  readonly account: { readonly id: string; readonly displayName: string }
}

/** One part a queued message carries besides its text, as the composer gives it back (`attachment-io.ts`). */
export interface QueuedAttachment {
  readonly _tag: string
  readonly uri: string
  readonly name?: string | undefined
  readonly mediaType: string
  readonly size?: number | undefined
  readonly imageRef?: string | undefined
}

/** One queued message: its words, what it carries and where it is. */
export interface QueuedRow {
  readonly id: string
  readonly state: string
  readonly text: string
  readonly attachments: ReadonlyArray<QueuedAttachment>
}

/** What starting a turn answered: the run the thread's turn runs as. */
interface StartedRun {
  readonly runId: string
  /** The bus offset the turn's events begin after: `events` takes it as `after`, so a later reader misses none. */
  readonly eventsFrom?: number | undefined
}

/** What sending a message and starting its turn answered: the run, and the place in the thread the message was stored at. */
interface PromptedRun extends StartedRun {
  readonly seq: number
}

/** The message is in the thread and no turn reads it: `refused` is the error that kept the turn from starting. */
interface RefusedTurn {
  readonly refused: unknown
}

/** What runs a thread's turn: the composer's picks. */
interface TurnInput {
  readonly threadId: string
  readonly agent?: string
  readonly model?: string
  readonly route?: ThreadModelRoute | null
  /** The person chose the route's model in this composer; it did not open on it. */
  readonly modelPicked?: boolean
  readonly reasoningEffort?: ReasoningEffort
  /** The composer's send key: a repeat of one press answers the turn it already started. */
  readonly idempotencyKey?: string
}

/** What steering a turn answered: where the message is (posted at its next step, or queued for the next turn). */
interface SteerAnswer {
  readonly runId: string
  readonly delivered: string
  readonly messageId?: string | undefined
  readonly mode?: SteerMode
}

/** The queued message a change took out, for an edit to put back: its words, its files and where it stood. */
interface RemovedQueued {
  /** Number of consecutive quotes restored to drafts, starting at the first. */
  readonly restoredQuotes?: number
  readonly removed: {
    readonly text: string
    readonly attachments: ReadonlyArray<QueuedAttachment | { readonly _tag: 'Extension'; readonly kind: string; readonly data: unknown }>
  } | null
  readonly place: number | null
}

/** What Send now did: the turn it went to and, when that turn was already running, the posted message it holds. */
interface SentQueued {
  readonly sent: { readonly runId: string; readonly messageId?: string | undefined } | null
}

/** What sending the whole queue did: the messages that went, in order, and the first one that did not, with its reason. */
interface SentQueue {
  readonly sent: ReadonlyArray<{ readonly id: string; readonly runId: string; readonly messageId?: string | undefined }>
  readonly stopped: { readonly id: string; readonly reason: string; readonly hint: string } | null
}

/** A thread's queued messages (`agent.queue.*`). */
interface AgentQueueReads {
  list(client: TransportClient, input: { readonly threadId: string }): Effect.Effect<ReadonlyArray<QueuedRow>, unknown>
  /** Whether a message sent under `clientId` reached the thread; a server that cannot say fails. */
  find(
    client: TransportClient,
    input: { readonly threadId: string; readonly clientId: string },
  ): Effect.Effect<{ readonly state: 'queued' | 'posted' | 'missing' }, unknown>
  add(
    client: TransportClient,
    input: {
      readonly threadId: string
      readonly text: string
      readonly attachments?: ReadonlyArray<QueuedAttachment>
      readonly annotations?: ReadonlyArray<string>
      readonly clientId?: string
      /** Where an edited message stood before it was taken out (`RemovedQueued.place`): it goes back there. */
      readonly place?: number
    },
    options?: CallOptions,
  ): Effect.Effect<unknown, unknown>
  move(client: TransportClient, input: { readonly threadId: string; readonly id: string; readonly index: number }): Effect.Effect<unknown, unknown>
  remove(client: TransportClient, input: { readonly threadId: string; readonly id: string }): Effect.Effect<RemovedQueued, unknown>
  send(client: TransportClient, input: { readonly threadId: string; readonly id: string }): Effect.Effect<SentQueued, unknown>
  sendAll(client: TransportClient, input: { readonly threadId: string; readonly mode?: 'next' | 'split' }): Effect.Effect<SentQueue, unknown>
  pause(client: TransportClient, input: { readonly threadId: string }): Effect.Effect<unknown, unknown>
  resume(client: TransportClient, input: { readonly threadId: string }): Effect.Effect<unknown, unknown>
  transfer(client: TransportClient, input: { readonly threadId: string; readonly id: string; readonly toThreadId: string }): Effect.Effect<unknown, unknown>
}

/**
 * The agent operations the thread panel calls. Each one maps to the plugin's own operation with the same input: the
 * page's provider hands the real contract over, so the transport's drift check still sees it.
 */
export interface AgentReads {
  /** Starts a turn on a thread's pending messages (`agent.run`), answering its run id. */
  run(client: TransportClient, input: TurnInput, options?: CallOptions): Effect.Effect<StartedRun, unknown>
  /**
   * Posts a message and starts the turn that answers it, in one call (`agent.prompt`). It fails only when the message was
   * not posted, or nobody knows: a posted message whose turn could not start is an answer (`refused`).
   */
  prompt(
    client: TransportClient,
    input: TurnInput & {
      readonly parts: ReadonlyArray<{ readonly _tag: 'Text'; readonly text: string } | QueuedAttachment>
      /** Ids of the draft annotations the message carries as quotes. */
      readonly annotations?: ReadonlyArray<string>
    },
    options?: CallOptions,
  ): Effect.Effect<PromptedRun | RefusedTurn, unknown>
  /** Posts a message to the running turn's thread (`agent.steer`). */
  steer(
    client: TransportClient,
    input: {
      readonly runId: string
      readonly text: string
      readonly attachments?: ReadonlyArray<QueuedAttachment>
      /** Ids of the draft annotations the message carries as quotes. */
      readonly annotations?: ReadonlyArray<string>
      readonly mode?: SteerMode
      readonly idempotencyKey?: string
    },
    options?: CallOptions,
  ): Effect.Effect<SteerAnswer, unknown>
  /** Stops a turn (`agent.interrupt`); `force` takes a hung one from its drive. Answers the run's state after the stop. */
  interrupt(
    client: TransportClient,
    input: { readonly runId: string; readonly force?: boolean },
  ): Effect.Effect<{ readonly runId: string; readonly state: string }, unknown>
  /** What a Force stop of the turn ends besides the turn (`agent.backgroundCommands`), as the sentence shown beside it. */
  backgroundCommands(client: TransportClient, input: { readonly runId: string }): Effect.Effect<{ readonly text: string }, unknown>
  /**
   * Takes a steering message the running turn already holds now (`agent.steer.deliver`): the command it is in is
   * interrupted, so the message it waits with is read next, without being posted again. `delivered: false` when the
   * turn's runtime reads a message only at the turn's end.
   */
  deliver(
    client: TransportClient,
    input: { readonly runId: string; readonly messageId: string },
  ): Effect.Effect<{ readonly delivered: boolean; readonly reason?: 'step-end' | 'turn-end' | 'not-answering' }, unknown>
  /**
   * A thread's live turn progress (`agent.events`), without the lag notices the panel draws nothing for; a log that began
   * again is said. `after` is the `cursor` of the last event the reader drew: everything since is delivered first.
   */
  events(
    client: TransportClient,
    input: { readonly threadId?: string; readonly runId?: string; readonly after?: number },
    options?: Pick<StreamOptions, 'linger'>,
  ): Stream.Stream<AgentProgress | AgentLogRestarted, unknown>
  /** The configured agents (`agents.list`), or with `model` only the CLI agents that run it. */
  agents(client: TransportClient, input: { readonly model?: string }): Effect.Effect<ReadonlyArray<AgentRow>, unknown>
  /** The agent a thread's next turn runs unless the caller names one (`agents.ofThread`). */
  ofThread(client: TransportClient, input: { readonly thread: string }): Effect.Effect<AgentIdentity, unknown>
  /** The installation's AI accounts (`accounts.list`). */
  accounts(client: TransportClient): Effect.Effect<ReadonlyArray<AccountRow>, unknown>
  readonly queue: AgentQueueReads
}

/** No page named the agent loop's views (a view drawn outside a page): the call says so instead of hanging. */
class AgentReadsUnavailable extends Schema.TaggedError<AgentReadsUnavailable>()('AgentReadsUnavailable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const unavailable = () =>
  Effect.fail(
    new AgentReadsUnavailable({ message: 'the agent loop is not connected', hint: 'open the thread from the page: its shell names the agent loop at boot' }),
  )

const never = () => Effect.succeed([])

const empty: AgentReads = {
  run: unavailable,
  prompt: unavailable,
  steer: unavailable,
  interrupt: unavailable,
  backgroundCommands: unavailable,
  deliver: unavailable,
  events: () => Stream.empty,
  agents: never,
  ofThread: unavailable,
  accounts: never,
  queue: {
    list: never,
    find: unavailable,
    add: unavailable,
    move: unavailable,
    remove: () => Effect.succeed({ removed: null, place: null }),
    send: unavailable,
    sendAll: unavailable,
    pause: unavailable,
    resume: unavailable,
    transfer: unavailable,
  },
}

let view: AgentReads = empty

/** The agent loop as a panel reads it, named by the shell at boot (`apps/web/src/web/shell/agent-reads.ts`). */
export const agentReads = {
  of: (): AgentReads => view,
  provide: (next: AgentReads): void => {
    view = next
  },
}
