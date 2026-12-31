import { AgentLoopFailure, agentEvents, agentInterrupt, agentSteer, agentsList } from '@notrecode/agent-loop/contracts'
import { type Contribution, contribute, contributeEach, type EachContribution } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { JournalError, runsApprove, runsGet, runsList, runsReject, type RunSummary, runsWatch } from '@notrecode/runs/contracts'
import {
  ForeignThread,
  ForkSource,
  ThreadArchived,
  ThreadNotFound,
  ThreadsStorageFailure,
  ThreadTitleChanged,
  type Presence,
  type Thread,
  type ThreadExport,
  presenceGet,
  threadsArchive,
  threadsArchiveHolds,
  threadsExport,
  threadsFork,
  threadsRename,
  threadsUnarchive,
} from '@notrecode/threads/contracts'
import { Clock, Effect, Match, Option, Result, Schema, Stream } from 'effect'
import { FederatedRequest } from './contracts.ts'
import { InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import type { KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { PeerClient } from './peer-client.ts'
import type { PeerError } from './peer-contracts.ts'
import type { Json } from './redaction.ts'
import { type FederationDeps, localAuthors } from './remote.ts'
import { agentFollowOperation, agentRunOperation, hostAgentCall, remoteAgentContributions } from './remote-agents.ts'
import { draftKeyedOperations, draftThreadOperation, remoteDraftContributions } from './remote-drafts.ts'
import {
  presenceFollowOperation,
  presenceLeaseOperations,
  presenceThreadOperations,
  presenceWatchOperation,
  remotePresenceContributions,
} from './remote-presence.ts'
import { RemoteRunIds } from './remote-run-ids.ts'
import {
  type ForwardedThreadCall,
  peersThreadAct,
  peersThreadApprove,
  peersThreadManage,
  peersThreadRead,
  peersThreadWatch,
} from './remote-thread-contracts.ts'
import { ResourceIds } from './resources.ts'
import { OwnWork } from './sharing.ts'
import type { FederationStore } from './store.ts'

/** Operations whose input names the thread itself; every other routed operation names a run of it. */
const threadKeyedOperations = new Set([runsList.id, agentEvents.id, threadsExport.id])

/** Operations whose input names the thread in its own `thread` field, so the host rewrites it and runs the call as-is. */
const threadFieldOperations = new Set([
  threadsRename.id,
  threadsArchive.id,
  threadsUnarchive.id,
  threadsArchiveHolds.id,
  presenceGet.id,
  draftThreadOperation,
  ...presenceThreadOperations,
])

/**
 * Draft operations a peer sends for writing in the composer (M49): they ride the send grant, like a message would.
 * Reading and following the draft (`drafts.get`, `drafts.watch`) travel over `peers.thread.read`/`.watch` but the host
 * asks for the send grant too, in `prepared`: the draft's Yjs state is the typed text as is, past the redactor.
 */
const draftWrites = new Set(['drafts.open', 'drafts.update', 'drafts.append', 'drafts.cursor', 'drafts.claim'])

/**
 * A claim's text leaves unredacted. D31 keys a revision by its position and its text, and the host compares the text a
 * peer's Send claims with the one its own people's Send claims: a redacted copy is another revision, so both would win
 * and the message would go twice. The text is the host's own draft at that position, already there raw in its Yjs
 * updates, so redacting it hides nothing.
 */
const draftClaimOperation = 'drafts.claim'
const claimedText: ReadonlyArray<ReadonlyArray<string>> = [['input', 'text']]

/**
 * The share a person needs for their tab's lease to live on the host (M49): writing in the thread, the composer being
 * the reason, and following it live. Anyone else keeps the lease here, as before.
 */
const coEditingOperations = ['messages.send', 'messages.watch'] as const

/** The share a person needs to read another installation's agents and follow them in its thread (M54): reading it live. */
const readingOperations = ['messages.list', 'messages.watch'] as const

/**
 * A person's own marks on a thread (M74, D174): pin, done, snooze, unread, the read place and its folder. They are what one reader
 * means for themselves, so on a thread another installation hosts they stay on the reader's installation, under the
 * resource id, and never travel: the host neither needs nor gets them. Selected by id, since they live in the threads
 * plugin's `/facts` and `/seen` contracts, which a plugin outside it does not import.
 */
const personalMarkOperations: ReadonlySet<string> = new Set(['threads.folders.place', 'threads.mark', 'threads.see', 'threads.seen'])

const decodeMarkedThread = Schema.decodeUnknownOption(Schema.Struct({ thread: Schema.String }))

/**
 * The share right that carries each peer operation a host can find missing, in the words of the share dialog and
 * `threads.share` (members' rights): what the caller asks the owner for. The wire name stays in the reason.
 */
const shareRightOf: ReadonlyArray<readonly [string, string]> = [
  [peersThreadManage.id, 'manage'],
  [peersThreadApprove.id, 'approve'],
  [peersThreadAct.id, 'steer'],
  ['messages.send', 'steer'],
  [peersThreadWatch.id, 'read'],
  ['messages.watch', 'read'],
  [peersThreadRead.id, 'read'],
  ['messages.list', 'read'],
]

/**
 * A host's refusal as the caller reads it (M74): the reason as the host gave it, which names the missing peer operation,
 * and a hint that says which right of a share to ask the owner for. A wider share is not pushed here: until this
 * installation takes it, a retry still signs the old capability and is refused again, so the hint says how to take it.
 * A refusal that names none is left as it came.
 */
const namedRefusal = (error: OperationDenied): OperationDenied => {
  const missing = shareRightOf.find(([operation]) => error.reason.includes(operation))
  if (missing === undefined) return error
  const [operation, right] = missing
  return new OperationDenied({
    operationId: error.operationId,
    reason: error.reason,
    by: error.by,
    hint: `the owner's share does not give you the ${right} right on this thread (${operation} over the wire); ask them to share it with ${right}, take the new share here (\`notre peers discover <their url> --accept\`, or \`notre accept\` the invitation they send), then retry`,
  })
}

/** The runs journal's own page size when a caller names none (`runs.list`). */
const defaultRunsPageSize = 100

/** `updated_at DESC, run_id`: the order the runs journal answers in, kept when two installations' rows join. */
const newestFirst = (left: RunSummary, right: RunSummary): number =>
  right.updatedAt - left.updatedAt || (left.runId < right.runId ? -1 : left.runId > right.runId ? 1 : 0)

/**
 * The runs of one shared thread, wherever they live: a loop can run here over a thread hosted elsewhere, and its run
 * rows are this installation's. The host's rows of the same thread join them by run id, newest first.
 */
export const mergeRunPages = (options: {
  readonly local: ReadonlyArray<RunSummary>
  readonly remote: ReadonlyArray<RunSummary>
  readonly limit: number
}): ReadonlyArray<RunSummary> => {
  const byId = new Map(options.local.map(run => [run.runId, run]))
  for (const run of options.remote) if (!byId.has(run.runId)) byId.set(run.runId, run)
  return [...byId.values()].sort(newestFirst).slice(0, options.limit)
}

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const decodeRunThread = Schema.decodeUnknownOption(Schema.Struct({ threadId: Schema.NullOr(Schema.String) }))
const decodeDraftThread = Schema.decodeUnknownOption(Schema.Struct({ draft: Schema.Struct({ thread: Schema.NullOr(Schema.String) }) }))

/** The thread id a resource id names inside its owner's installation. */
const localThreadOf = (resource: string): string => ResourceIds.parse(resource)?.thread ?? resource

/** A lineage pointer a peer can follow: one that already names an owner-keyed resource, never a host-local id guessed into one. */
const sharedPointer = (threadId: string): boolean => ResourceIds.parse(threadId) !== undefined

/** The thread of an export as the caller reads it: the shared resource id, and no pointer to a thread nobody shared. */
const sharedThread = (thread: Thread, resource: string): Thread => ({
  ...thread,
  id: resource,
  forkedFrom: thread.forkedFrom !== null && sharedPointer(thread.forkedFrom.threadId) ? thread.forkedFrom : null,
  importedFrom: thread.importedFrom !== null && sharedPointer(thread.importedFrom.threadId) ? thread.importedFrom : null,
})

/**
 * The host's export in the caller's terms: the thread and every message name the shared resource, so an import here can
 * record it as provenance without a local id ever standing in for it. The export is read, never adopted: no row of the
 * thread is written here, and the ids inside message parts are the host's own payload, not rewrite targets.
 */
const sharedExport = (document: ThreadExport, resource: string): ThreadExport => ({
  ...document,
  thread: sharedThread(document.thread, resource),
  messages: document.messages.map(message => ({ ...message, thread: resource })),
})

/** Presence of a shared thread, read here under the resource id: the host's own attendees, as its answer carries them. */
const sharedPresence = (presence: Presence, resource: string): Presence => ({ ...presence, thread: resource })

const encodeInput = <I>(codec: Schema.Codec<I, unknown>, input: I): Json => Schema.encodeSync(Schema.toCodecJson(codec))(input)

const decodeAnswer = <A>(codec: Schema.Codec<A, unknown>, json: Json): Effect.Effect<A, string> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(codec))(json).pipe(Effect.mapError(error => error.message))

const decodeOptional = <A>(codec: Schema.Codec<A, unknown>, json: Json): A | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Schema.toCodecJson(codec))(json))

/** An inner answer as the JSON a peer operation returns; kernel answers are already the operation's encoded output. */
const asJson = (value: unknown): Effect.Effect<Json, InvalidRecord> =>
  Schema.decodeUnknownEffect(Schema.Json)(value).pipe(
    Effect.mapError(
      error => new InvalidRecord({ reason: `an inner answer is not JSON: ${error.message}`, hint: 'report this: a routed operation must answer with JSON' }),
    ),
  )

/** What a peer failure is, in words a caller of this installation can act on. */
const describePeerError = (error: PeerError): string =>
  Match.valueTags(error, {
    HostUnreachable: failure => `the host ${failure.url} could not be reached (${failure.reason})`,
    PeerCallFailed: failure => `${failure.operation} failed on ${failure.host}`,
    FederationStorageFailure: failure => `${failure._tag}: ${failure.message}`,
    UnknownResource: failure => `${failure._tag}: ${failure.reason}`,
    InvalidRecord: failure => `${failure._tag}: ${failure.reason}`,
  })

const failureEnvelopeHops = 4

const decodedFailure = <E>(codec: Schema.Codec<E, unknown> | undefined, failure: PeerCallFailed): E | undefined => {
  if (codec === undefined) return undefined
  let payload = failure.error
  for (let hop = 0; hop < failureEnvelopeHops; hop += 1) {
    const decoded = decodeOptional(codec, payload)
    if (decoded !== undefined) return decoded
    const nested = decodeOptional(PeerCallFailed, payload)
    if (nested === undefined) return undefined
    payload = nested.error
  }
  return undefined
}

/**
 * A failed routed call as the run operations see it: their own error when the peer sent one, a journal failure naming
 * the host otherwise. A refusal passes through: it is already the caller's own kernel error.
 */
const asRunFailure =
  <E>(options: { readonly operation: string; readonly error?: Schema.Codec<E, unknown> | undefined }) =>
  (error: PeerError | OperationDenied): E | OperationDenied | JournalError =>
    error._tag === 'OperationDenied'
      ? error
      : ((error._tag === 'PeerCallFailed' ? decodedFailure(options.error, error) : undefined) ??
        new JournalError({
          operation: options.operation,
          message: `${options.operation} could not be answered by the installation hosting the thread: ${describePeerError(error)}`,
          hint: 'check that the owner installation is running and shares this thread with you (`notre threads remote list`), then retry',
        }))

/** The same, for the agent operations: their error channel names agent failures, not run journal ones. */
const asAgentFailure =
  <E>(options: { readonly operation: string; readonly error?: Schema.Codec<E, unknown> | undefined }) =>
  (error: PeerError | OperationDenied): E | OperationDenied | AgentLoopFailure =>
    error._tag === 'OperationDenied'
      ? error
      : ((error._tag === 'PeerCallFailed' ? decodedFailure(options.error, error) : undefined) ??
        new AgentLoopFailure({
          message: `${options.operation} could not be answered by the installation hosting the thread: ${describePeerError(error)}`,
          hint: 'check that the owner installation runs with the agent loop loaded and shares this thread with you, then retry',
        }))

/** The thread operations a peer manages on the host: each names its own thread failures. */
type ManagedThreadOperation = typeof threadsRename | typeof threadsArchive | typeof threadsUnarchive

/** The failures one managed thread operation's own contract names. */
type ManagedThreadFailure<O extends ManagedThreadOperation> = NonNullable<O['error']>['Type']

/**
 * The same, for the thread management operations (`threads.rename`, `threads.archive`, `threads.unarchive`): their
 * error channel names thread failures, so a host that cannot answer reads as a storage failure of the thread it hosts.
 */
const asThreadFailure =
  <E extends ThreadNotFound | ThreadArchived | ThreadsStorageFailure | ThreadTitleChanged>(options: {
    readonly operation: string
    readonly error?: Schema.Codec<E, unknown> | undefined
  }) =>
  (error: PeerError | OperationDenied): E | ThreadsStorageFailure | OperationDenied =>
    error._tag === 'OperationDenied'
      ? namedRefusal(error)
      : ((error._tag === 'PeerCallFailed' ? decodedFailure(options.error, error) : undefined) ??
        new ThreadsStorageFailure({
          message: `${options.operation} could not be answered by the installation hosting the thread: ${describePeerError(error)}`,
          hint: 'check that the owner installation is running and shares this thread with you (`notre threads remote list`), then retry',
        }))

/** What `remoteThreadRoutes` hands the plugin: its own contributions and the routes of each multiplayer surface. */
interface ThreadRoutes {
  readonly contributions: ReadonlyArray<Contribution>
  readonly drafts: ReadonlyArray<EachContribution>
  readonly presence: ReadonlyArray<EachContribution>
  readonly marks: ReadonlyArray<EachContribution>
  readonly agents: ReadonlyArray<Contribution>
  readonly agentsById: ReadonlyArray<EachContribution>
}

/**
 * Runs, approvals, steering, managing (rename, archive, restore), agent events and the composer draft (M49) of a shared
 * thread, answered by the installation that hosts it: the caller forwards each call to the owner's internal
 * `peers.thread.*` operations and reads the answer in resource terms. The run, its journal and the draft stay on the
 * owner, so its membership, budget and approval guards decide. `drafts` are selected by operation id (federation does
 * not depend on the drafts plugin); `contributions` name operations of packages it depends on.
 */
export const remoteThreadRoutes = (options: { readonly self: KeyIdentity; readonly store: FederationStore; readonly deps: FederationDeps }): ThreadRoutes => {
  const { self, store, deps } = options

  /** An inner failure keeps its kernel shape (a denial stays a denial); a domain one travels as the peer's typed error. */
  const failedWire =
    (operation: string) =>
    (error: WireError): PeerError | InvokeError =>
      error._tag === 'OperationFailed'
        ? new PeerCallFailed({
            operation,
            host: self.did,
            error: error.error,
            hint: `${operation} failed on the installation hosting the thread; the error names the reason`,
          })
        : error

  /** The host's own operation and input, after the checks only it can make: it hosts the thread and owns the run. */
  const prepared = (
    call: ForwardedThreadCall,
  ): Effect.Effect<
    { readonly operation: string; readonly input: Record<string, Json>; readonly answer?: ((json: Json) => Json) | undefined },
    PeerError | InvokeError,
    Kernel
  > =>
    Effect.gen(function* () {
      const parsed = ResourceIds.parse(call.thread)
      if (parsed === undefined) {
        return yield* new InvalidRecord({
          reason: `the routed call names ${call.thread}, which is not an owner-keyed thread id`,
          hint: 'route thread operations with a notre://<owner>/thread/<id> id from an accepted invitation',
        })
      }
      const known = yield* store.hostRecord(call.thread).pipe(Effect.orElseSucceed(() => undefined))
      const hostedHere = known === undefined ? parsed.owner === self.did : known.record.installation === self.did
      if (!hostedHere) {
        return yield* new UnknownResource({
          resource: call.thread,
          reason: 'the thread is hosted elsewhere',
          hint: 'retry so the peer follows the redirect',
        })
      }
      const fields = decodeFields(call.input)
      if (Option.isNone(fields)) {
        return yield* new InvalidRecord({
          reason: `the input of ${call.operation} is not a JSON object`,
          hint: `call ${call.operation} with an object input; the peer app sends the caller's encoded input`,
        })
      }
      // This installation's own agents (M54): who they are, a message written to one, where one works in the thread.
      const request = yield* Effect.serviceOption(FederatedRequest)
      const writes = Option.isNone(request) || (request.value.capability?.capability.operations ?? []).includes('messages.send')
      const agentCall = yield* hostAgentCall({
        self: self.did,
        operation: call.operation,
        thread: parsed.thread,
        resource: call.thread,
        input: fields.value,
        writes,
        ownAgents: Effect.gen(function* () {
          const kernel = yield* Kernel
          const listed = yield* OwnWork.of(kernel.invokeEncoded(agentsList.id, {})).pipe(Effect.mapError(failedWire(agentsList.id)))
          return yield* asJson(listed)
        }),
      })
      if (agentCall !== undefined) return agentCall
      if (threadKeyedOperations.has(call.operation)) return { operation: call.operation, input: { ...fields.value, threadId: parsed.thread } }
      if (call.operation === presenceWatchOperation) {
        // A person from another installation keeps a lease here to co-edit, nothing more: presenting would offer everyone
        // on the host to follow a page it cannot see, and a take over would end a host person's presentation. The lease
        // reads as not presenting, the answer a guest gets, so the peer's page stops presenting by itself.
        const { takeOver: _takeOver, ...lease } = fields.value
        return { operation: call.operation, input: { ...lease, thread: parsed.thread, presenting: false } }
      }
      if (threadFieldOperations.has(call.operation)) return { operation: call.operation, input: { ...fields.value, thread: parsed.thread } }
      const kernel = yield* Kernel
      if (draftKeyedOperations.has(call.operation)) {
        // Reading or following the draft hands over its Yjs state, which the redactor cannot rewrite (base64 of the raw
        // text): only a co-editor, already trusted to write in the thread, gets it, never a share that only reads.
        const request = yield* Effect.serviceOption(FederatedRequest)
        const held = Option.isSome(request) ? (request.value.capability?.capability.operations ?? []) : undefined
        if (held !== undefined && !held.includes('messages.send')) {
          return yield* new OperationDenied({
            operationId: call.operation,
            reason: "the composer draft is for co-editors: the share needs messages.send, since the draft's state carries its text unredacted",
            by: 'federation',
            hint: 'ask the owner for a share that includes messages.send to co-edit the composer',
          })
        }
        const draftId = fields.value.draftId
        if (typeof draftId !== 'string' || draftId.length === 0) {
          return yield* new InvalidRecord({
            reason: `${call.operation} names no draft`,
            hint: `call it with the draftId drafts.open answered for ${call.thread}`,
          })
        }
        // The signed resource decides the thread: a draft of another thread is refused, whatever its id.
        const detail = yield* OwnWork.of(kernel.invokeEncoded('drafts.get', { draftId })).pipe(Effect.mapError(failedWire('drafts.get')))
        if (Option.getOrUndefined(decodeDraftThread(detail))?.draft.thread !== parsed.thread) {
          return yield* new OperationDenied({
            operationId: call.operation,
            reason: 'the draft belongs to another thread',
            by: 'federation',
            hint: `open the shared thread's composer draft (drafts.open on ${call.thread})`,
          })
        }
        return { operation: call.operation, input: fields.value }
      }
      const runId = fields.value.runId
      if (typeof runId !== 'string' || runId.length === 0) {
        return yield* new InvalidRecord({
          reason: `${call.operation} names no run`,
          hint: `call it with the runId of a run of this thread (${runsList.id} on ${call.thread} lists them)`,
        })
      }
      const detail = yield* OwnWork.of(kernel.invokeEncoded(runsGet.id, { runId })).pipe(Effect.mapError(failedWire(runsGet.id)))
      const thread = decodeRunThread(detail)
      if (Option.isNone(thread)) {
        return yield* new InvalidRecord({
          reason: `the answer of ${runsGet.id} for ${runId} does not name its thread`,
          hint: 'both installations must run the same @notrecode/runs contract; update the lagging one',
        })
      }
      if (thread.value.threadId !== parsed.thread) {
        return yield* new OperationDenied({
          operationId: call.operation,
          reason: 'the run belongs to another thread',
          by: 'federation',
          hint: `use a run of the shared thread (${runsList.id} on ${call.thread})`,
        })
      }

      return { operation: call.operation, input: fields.value }
    })

  const hostUnary = (call: ForwardedThreadCall) =>
    Effect.gen(function* () {
      const kernel = yield* Kernel
      const ready = yield* prepared(call)
      // As this installation's own work: the peer participant stays (its membership applies), the peer envelope does not.
      const answer = yield* OwnWork.of(kernel.invokeEncoded(ready.operation, ready.input)).pipe(Effect.mapError(failedWire(ready.operation)))
      const json = yield* asJson(answer)

      return ready.answer === undefined ? json : ready.answer(json)
    })

  const hostWatch = (call: ForwardedThreadCall) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const kernel = yield* Kernel
        const ready = yield* prepared(call)

        const shaped = ready.answer
        return OwnWork.stream(kernel.streamEncoded(ready.operation, ready.input)).pipe(
          Stream.mapError(failedWire(ready.operation)),
          Stream.mapEffect(asJson),
          Stream.map(json => (shaped === undefined ? json : shaped(json))),
        )
      }),
    )

  /** `remote` when the thread is owner-keyed, no peer request is in flight and its host record names another installation. */
  const routeOf = (resource: string): Effect.Effect<'local' | 'remote'> =>
    Effect.gen(function* () {
      if (ResourceIds.parse(resource) === undefined) return 'local' as const
      // A peer's own request is answered here: routing it back out would loop.
      if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return 'local' as const
      // A storage failure falls back to the owner check, like thread routing does: the call fails at the host either way.
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))

      if (known !== undefined) return known.record.installation === self.did ? ('local' as const) : ('remote' as const)
      return ResourceIds.ownerOf(resource) === self.did ? ('local' as const) : ('remote' as const)
    })

  const peerOperationOf = (operation: string): string => {
    if (draftWrites.has(operation) || presenceLeaseOperations.has(operation)) return peersThreadAct.id
    if (operation === presenceFollowOperation || operation === agentFollowOperation) return peersThreadWatch.id
    if (operation === agentRunOperation) return peersThreadAct.id
    switch (operation) {
      case runsApprove.id:
      case runsReject.id:
        return peersThreadApprove.id
      case threadsRename.id:
      case threadsArchive.id:
      case threadsUnarchive.id:
      case threadsArchiveHolds.id:
        return peersThreadManage.id
      case agentSteer.id:
      case agentInterrupt.id:
        return peersThreadAct.id
      case runsWatch.id:
      case agentEvents.id:
      case 'drafts.watch':
        return peersThreadWatch.id
      default:
        return peersThreadRead.id
    }
  }

  const forwarded = (call: ForwardedThreadCall) => ({
    resource: call.thread,
    operation: peerOperationOf(call.operation),
    input: { thread: call.thread, operation: call.operation, input: call.input },
    verbatim: call.operation === draftClaimOperation ? claimedText : undefined,
  })

  const callPeer = (call: ForwardedThreadCall): Effect.Effect<Json, PeerError | OperationDenied, Kernel> =>
    Effect.gen(function* () {
      const invocation: Invocation = yield* CurrentInvocation
      return yield* PeerClient.call(deps, { ...forwarded(call), participant: invocation.participant, correlationId: invocation.correlationId })
    })

  const watchPeer = (call: ForwardedThreadCall): Effect.Effect<Stream.Stream<Json, PeerError | OperationDenied, Kernel>, never, Kernel> =>
    Effect.map(CurrentInvocation, invocation =>
      PeerClient.watch(deps, { ...forwarded(call), participant: invocation.participant, correlationId: invocation.correlationId }),
    )

  /** A host answer with its run ids and thread id in resource terms. */
  const qualified = (json: Json, resource: string): Json => RemoteRunIds.qualify(json, { resource, localThread: localThreadOf(resource) })

  const unreadableRun = (operation: string) => (message: string) =>
    new JournalError({
      operation,
      message: `the installation hosting the thread answered with a value this installation cannot read: ${message}`,
      hint: 'both installations must run the same contracts; update the lagging one and retry',
    })

  const unreadableAgent = (operation: string) => (message: string) =>
    new AgentLoopFailure({
      message: `the installation hosting the thread answered ${operation} with a value this installation cannot read: ${message}`,
      hint: 'both installations must run the same agent contracts; update the lagging one and retry',
    })

  const unreadableThread = (operation: string) => (message: string) =>
    new ThreadsStorageFailure({
      message: `the installation hosting the thread answered ${operation} with a value this installation cannot read: ${message}`,
      hint: 'both installations must run the same threads contracts; update the lagging one and retry',
    })

  /** One routed unary call: the peer's answer as this operation's own output type. */
  const routed =
    <I, O, E>(operation: {
      readonly id: string
      readonly input: Schema.Codec<I, unknown>
      readonly output: Schema.Codec<O, unknown>
      readonly error?: Schema.Codec<E, unknown> | undefined
    }) =>
    (args: { readonly resource: string; readonly input: I }): Effect.Effect<O, E | OperationDenied | JournalError, Kernel> =>
      Effect.gen(function* () {
        const answer = yield* callPeer({ thread: args.resource, operation: operation.id, input: encodeInput(operation.input, args.input) }).pipe(
          Effect.mapError(asRunFailure({ operation: operation.id, error: operation.error })),
        )
        return yield* decodeAnswer(operation.output, qualified(answer, args.resource)).pipe(Effect.mapError(unreadableRun(operation.id)))
      })

  const runsGetRemote = routed(runsGet)
  const runsListRemote = routed(runsList)
  const runsApproveRemote = routed(runsApprove)
  const runsRejectRemote = routed(runsReject)

  /**
   * One routed read the host answers from the thread it holds: its export, who watches it there, why it is held back
   * from auto-archive. Each names the thread's own failures, and the caller reads the answer in resource terms. Nothing
   * is stored here, so no thread of that id shadows the host's.
   */
  const routedThread =
    <I, O, E extends ThreadNotFound | ThreadArchived | ThreadsStorageFailure>(operation: {
      readonly id: string
      readonly input: Schema.Codec<I, unknown>
      readonly output: Schema.Codec<O, unknown>
      readonly error?: Schema.Codec<E, unknown> | undefined
    }) =>
    (args: { readonly resource: string; readonly input: I }): Effect.Effect<O, E | ThreadsStorageFailure | OperationDenied, Kernel> =>
      Effect.gen(function* () {
        const answer = yield* callPeer({ thread: args.resource, operation: operation.id, input: encodeInput(operation.input, args.input) }).pipe(
          Effect.mapError(asThreadFailure({ operation: operation.id, error: operation.error })),
        )
        return yield* decodeAnswer(operation.output, answer).pipe(Effect.mapError(unreadableThread(operation.id)))
      })

  const exportRemote = routedThread(threadsExport)
  const presenceRemote = routedThread(presenceGet)
  const holdsRemote = routedThread(threadsArchiveHolds)

  /**
   * One routed thread management call (rename, archive, unarchive): the host changes its own row and answers it, read
   * here under the resource id the caller lists.
   */
  const manageRemote = <O extends ManagedThreadOperation>(args: {
    readonly operation: O
    readonly resource: string
    readonly input: O['input']['Type']
  }): Effect.Effect<O['output']['Type'] & { readonly id: string }, ManagedThreadFailure<O> | ThreadsStorageFailure | OperationDenied, Kernel> =>
    Effect.gen(function* () {
      const answer = yield* callPeer({ thread: args.resource, operation: args.operation.id, input: encodeInput(args.operation.input, args.input) }).pipe(
        Effect.mapError(asThreadFailure({ operation: args.operation.id, error: args.operation.error })),
      )
      const managed = yield* decodeAnswer(args.operation.output, answer).pipe(Effect.mapError(unreadableThread(args.operation.id)))

      return { ...managed, id: args.resource }
    })

  const runsWatchRemote = (args: { readonly resource: string; readonly input: typeof runsWatch.input.Type }) =>
    Stream.unwrap(
      Effect.gen(function* () {
        const stream = yield* watchPeer({ thread: args.resource, operation: runsWatch.id, input: encodeInput(runsWatch.input, args.input) })

        return stream.pipe(
          Stream.mapError(asRunFailure({ operation: runsWatch.id, error: runsWatch.error })),
          Stream.map(json => qualified(json, args.resource)),
          Stream.mapEffect(json => decodeAnswer(runsWatch.output, json).pipe(Effect.mapError(unreadableRun(runsWatch.id)))),
        )
      }),
    )

  const agentSteerRemote = (args: { readonly resource: string; readonly input: typeof agentSteer.input.Type }) =>
    Effect.gen(function* () {
      const answer = yield* callPeer({ thread: args.resource, operation: agentSteer.id, input: encodeInput(agentSteer.input, args.input) }).pipe(
        Effect.mapError(asAgentFailure({ operation: agentSteer.id, error: agentSteer.error })),
      )
      const json = qualified(answer, args.resource)
      return yield* decodeAnswer(agentSteer.output, json).pipe(Effect.mapError(unreadableAgent(agentSteer.id)))
    })

  const agentInterruptRemote = (args: { readonly resource: string; readonly input: typeof agentInterrupt.input.Type }) =>
    Effect.gen(function* () {
      const answer = yield* callPeer({ thread: args.resource, operation: agentInterrupt.id, input: encodeInput(agentInterrupt.input, args.input) }).pipe(
        Effect.mapError(asAgentFailure({ operation: agentInterrupt.id, error: agentInterrupt.error })),
      )
      const json = qualified(answer, args.resource)
      return yield* decodeAnswer(agentInterrupt.output, json).pipe(Effect.mapError(unreadableAgent(agentInterrupt.id)))
    })

  /** The resource `agent.events` should be routed to: the run's thread when the run id is remote, else the named thread. */
  const eventsResourceOf = (input: typeof agentEvents.input.Type): Effect.Effect<string | undefined> =>
    Effect.gen(function* () {
      const fromRun = input.runId === undefined ? undefined : RemoteRunIds.parse(input.runId)
      if (fromRun !== undefined && (yield* routeOf(fromRun.resource)) === 'remote') return fromRun.resource
      const threadId = input.threadId
      if (threadId === undefined || (yield* routeOf(threadId)) !== 'remote') return undefined

      return threadId
    })

  const agentEventsRemote = (
    input: typeof agentEvents.input.Type,
    resource: string,
  ): Stream.Stream<typeof agentEvents.output.Type, OperationDenied | InvokeError, Kernel> => {
    // The host rewrites the thread to its own id, so the resource only says which grant the caller acts under.
    const hostRunId = input.runId === undefined ? undefined : (RemoteRunIds.parse(input.runId)?.runId ?? input.runId)
    const forwardedInput: typeof agentEvents.input.Type = {
      threadId: resource,
      ...(hostRunId === undefined ? {} : { runId: hostRunId }),
      ...(input.detail === undefined ? {} : { detail: input.detail }),
    }
    return Stream.unwrap(
      Effect.gen(function* () {
        const stream = yield* watchPeer({ thread: resource, operation: agentEvents.id, input: encodeInput(agentEvents.input, forwardedInput) })

        const decoded: Stream.Stream<typeof agentEvents.output.Type, PeerError | OperationDenied, Kernel> = stream.pipe(
          Stream.map(json => qualified(json, resource)),
          Stream.map(json => decodeOptional(agentEvents.output, json)),
          Stream.filter((each): each is typeof agentEvents.output.Type => each !== undefined),
        )
        // agent.events has no error channel: a refusal is the only failure a caller here can be told about.
        return decoded.pipe(
          Stream.catchIf(
            (error): error is PeerError => error._tag !== 'OperationDenied',
            error =>
              Stream.fromEffect(Effect.logWarning('a remote agent.events stream stopped; runs.watch still follows the run', { error })).pipe(Stream.drain),
          ),
        )
      }),
    )
  }

  const contributions = [
    contribute(peersThreadRead).impl({ name: 'route', strength: 'default', run: hostUnary }),
    contribute(peersThreadWatch).impl({ name: 'route', strength: 'default', run: hostWatch }),
    contribute(peersThreadAct).impl({ name: 'route', strength: 'default', run: hostUnary }),
    contribute(peersThreadApprove).impl({ name: 'route', strength: 'default', run: hostUnary }),
    contribute(peersThreadManage).impl({ name: 'route', strength: 'default', run: hostUnary }),

    contribute(runsList).around({
      name: 'remote-runs.list',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const threadId = input.threadId
          if (threadId === undefined || (yield* routeOf(threadId)) !== 'remote') return yield* next(input)
          // The runs this installation holds for that thread stay readable: a loop running here over a thread hosted
          // elsewhere stores its rows here. The host's runs of the same thread join them.
          const local: ReadonlyArray<RunSummary> = yield* next(input)
          const remote = yield* Effect.result(runsListRemote({ resource: threadId, input }))
          if (Result.isSuccess(remote)) return mergeRunPages({ local, remote: remote.success, limit: input.limit ?? defaultRunsPageSize })
          // A refusal is the caller's business: it says the grant is missing or revoked. A host that cannot answer
          // (no runs plugin, or down) contributes nothing and the rows this installation holds are the answer.
          if (remote.failure._tag === 'OperationDenied') return yield* Effect.fail(remote.failure)
          yield* Effect.logWarning('a shared thread was listed from this installation only; its host did not answer', {
            cause: remote.failure,
          })

          return local
        }),
    }),

    contribute(runsGet).around({
      name: 'remote-runs.get',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const remote = RemoteRunIds.parse(input.runId)
          if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return yield* next(input)
          return yield* runsGetRemote({ resource: remote.resource, input: { runId: remote.runId } })
        }),
    }),

    contribute(runsWatch).around({
      name: 'remote-runs.watch',
      band: 'outermost',
      wrap: next => input =>
        Stream.unwrap(
          Effect.gen(function* () {
            const remote = input.runId === undefined ? undefined : RemoteRunIds.parse(input.runId)
            if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return next(input)

            return runsWatchRemote({ resource: remote.resource, input: { ...input, runId: remote.runId } })
          }),
        ),
    }),

    contribute(runsApprove).around({
      name: 'remote-runs.approve',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const remote = input.runId === undefined ? undefined : RemoteRunIds.parse(input.runId)
          if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return yield* next(input)
          return yield* runsApproveRemote({ resource: remote.resource, input: { ...input, runId: remote.runId } })
        }),
    }),

    contribute(runsReject).around({
      name: 'remote-runs.reject',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const remote = input.runId === undefined ? undefined : RemoteRunIds.parse(input.runId)
          if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return yield* next(input)
          return yield* runsRejectRemote({ resource: remote.resource, input: { ...input, runId: remote.runId } })
        }),
    }),

    contribute(agentSteer).around({
      name: 'remote-agent.steer',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const remote = RemoteRunIds.parse(input.runId)
          if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return yield* next(input)
          return yield* agentSteerRemote({ resource: remote.resource, input: { ...input, runId: remote.runId } })
        }),
    }),

    contribute(agentInterrupt).around({
      name: 'remote-agent.interrupt',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          const remote = RemoteRunIds.parse(input.runId)
          if (remote === undefined || (yield* routeOf(remote.resource)) !== 'remote') return yield* next(input)
          return yield* agentInterruptRemote({ resource: remote.resource, input: { ...input, runId: remote.runId } })
        }),
    }),

    contribute(agentEvents).around({
      name: 'remote-agent.events',
      band: 'outermost',
      wrap: next => input =>
        Stream.unwrap(
          Effect.gen(function* () {
            const resource = yield* eventsResourceOf(input)

            if (resource === undefined) return next(input)
            return agentEventsRemote(input, resource)
          }),
        ),
    }),

    contribute(threadsRename).around({
      name: 'remote-threads.rename',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.thread)) !== 'remote') return yield* next(input)
          return yield* manageRemote({ operation: threadsRename, resource: input.thread, input })
        }),
    }),

    contribute(threadsArchive).around({
      name: 'remote-threads.archive',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.thread)) !== 'remote') return yield* next(input)
          return yield* manageRemote({ operation: threadsArchive, resource: input.thread, input })
        }),
    }),

    contribute(threadsUnarchive).around({
      name: 'remote-threads.unarchive',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.thread)) !== 'remote') return yield* next(input)
          return yield* manageRemote({ operation: threadsUnarchive, resource: input.thread, input })
        }),
    }),

    contribute(threadsArchiveHolds).around({
      name: 'remote-threads.archiveHolds',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          // Reading why a thread is held is an operational detail of the installation that owns the work: it takes the
          // managing grant, never the read one a share carries.
          if ((yield* routeOf(input.thread)) !== 'remote') return yield* next(input)
          return yield* holdsRemote({ resource: input.thread, input })
        }),
    }),

    contribute(threadsExport).around({
      name: 'remote-threads.export',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)

          return sharedExport(yield* exportRemote({ resource: input.threadId, input }), input.threadId)
        }),
    }),

    contribute(threadsFork).around({
      name: 'remote-threads.fork',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)
          // A fork of a shared thread is the caller's own copy (D175): read from the host as the caller, through their
          // read share, then written here by the threads plugin's own fork. The host's project means nothing here. Its
          // authors read as the shared thread reads here (`messages.list`): the host's agent under its identity, so the
          // copy never hands its messages to this installation's agent of the same handle.
          const document = sharedExport(yield* exportRemote({ resource: input.threadId, input: { threadId: input.threadId } }), input.threadId)
          const source = { thread: { ...document.thread, project: null }, messages: yield* localAuthors(deps, document.messages) }
          return yield* next(input).pipe(Effect.provideService(ForkSource, source))
        }),
    }),

    contribute(presenceGet).around({
      name: 'remote-presence.get',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.thread)) !== 'remote') return yield* next(input)

          return sharedPresence(yield* presenceRemote({ resource: input.thread, input }), input.thread)
        }),
    }),
  ]

  /**
   * The caller holds a share of the thread that lets them write in it and follow it live; a lookup failure reads as no.
   * The share is held by the key the caller signs peer calls with, the one `PeerClient` resolves: their own did, or the
   * key kept under their app-local id (a person signed in to the web page as `bob`), whose did is what the owner shared to.
   */
  const coEditor = (resource: string): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      if (Option.isNone(invocation) || invocation.value.participant.kind !== 'human') return false
      const signer = yield* PeerClient.resolveSigner(deps, invocation.value.participant).pipe(Effect.orElseSucceed(() => undefined))
      if (signer === undefined) return false
      const held = yield* store.heldCapability({ resource, grantee: signer.key.did }).pipe(Effect.orElseSucceed(() => undefined))

      return held !== undefined && coEditingOperations.every(operation => held.capability.operations.includes(operation))
    })

  /** The installation a thread lives on: its host record's, else its owner's (a storage failure reads as the owner). */
  const hostOf = (resource: string): Effect.Effect<string> =>
    Effect.gen(function* () {
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))

      return known?.record.installation ?? ResourceIds.ownerOf(resource) ?? resource
    })

  /**
   * A thread `did` hosts that the caller's share lets them read live, by the key they sign peer calls with: where that
   * installation's agents are asked about (their profiles, where they work). None when nothing is shared with them.
   */
  const readableThreadOf = (did: string): Effect.Effect<string | undefined, never, Kernel> =>
    Effect.gen(function* () {
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      if (Option.isNone(invocation)) return undefined
      const signer = yield* PeerClient.resolveSigner(deps, invocation.value.participant).pipe(Effect.orElseSucceed(() => undefined))
      if (signer === undefined) return undefined
      const held = yield* store.heldCapabilities().pipe(Effect.orElseSucceed(() => []))
      const now = yield* Clock.currentTimeMillis
      for (const signed of held) {
        const capability = signed.capability
        if (capability.grantee !== signer.key.did || capability.expiresAt <= now) continue
        if (!readingOperations.every(operation => capability.operations.includes(operation))) continue
        if (ResourceIds.parse(capability.resource) === undefined || (yield* hostOf(capability.resource)) !== did) continue
        return capability.resource
      }

      return undefined
    })

  /**
   * The caller holds a live share of the thread, whatever it carries, by the key they sign peer calls with: what makes a
   * thread another installation hosts theirs to keep their own marks on. A lookup failure reads as no.
   */
  const shareHeld = (resource: string): Effect.Effect<boolean, never, Kernel> =>
    Effect.gen(function* () {
      const invocation = yield* Effect.serviceOption(CurrentInvocation)
      if (Option.isNone(invocation)) return false
      const signer = yield* PeerClient.resolveSigner(deps, invocation.value.participant).pipe(Effect.orElseSucceed(() => undefined))
      if (signer === undefined) return false
      const held = yield* store.heldCapability({ resource, grantee: signer.key.did }).pipe(Effect.orElseSucceed(() => undefined))

      return held !== undefined && held.capability.expiresAt > (yield* Clock.currentTimeMillis)
    })

  /** A person's own marks on a shared thread are kept here under its resource id (D174); without a share it is not found. */
  const personalMarks = contributeEach({
    select: operation => personalMarkOperations.has(operation.id),
    build: operation => ({
      phase: 'around',
      name: `remote-${operation.id}`,
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          // SAFETY: every personal mark operation is unary, so the kernel hands its around an effect; `Next` covers both kinds.
          const local = () => next(input) as Effect.Effect<unknown, unknown, Kernel>
          const thread = Option.getOrUndefined(decodeMarkedThread(input))?.thread
          if (thread === undefined || (yield* routeOf(thread)) !== 'remote' || !(yield* shareHeld(thread))) {
            return yield* local()
          }
          return yield* local().pipe(Effect.provideService(ForeignThread, thread))
        }),
    }),
  })

  const agents = remoteAgentContributions({ self: self.did, routeOf, hostOf, coEditor, readableThreadOf, callPeer, watchPeer, qualified })

  return {
    contributions,
    drafts: remoteDraftContributions({ routeOf, callPeer, watchPeer }),
    presence: remotePresenceContributions({ routeOf, coEditor, callPeer, watchPeer }),
    marks: [personalMarks],
    agents: agents.contributions,
    agentsById: agents.byId,
  }
}
