import { type Contribution, contribute } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, type WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { LineageVisibility } from '@notrecode/threads'
import {
  type Thread,
  ThreadDiff,
  ThreadHasNoParent,
  ThreadLinkCycle,
  ThreadParentRefused,
  ThreadNotFound,
  ThreadParent,
  ThreadTree,
  ThreadsStorageFailure,
  threadsDiff,
  threadsLink,
  threadsTree,
} from '@notrecode/threads/contracts'
import { Clock, Effect, Match, Option, Schema } from 'effect'
import { FederatedRequest } from './contracts.ts'
import { InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import type { KeyIdentities, KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { PeerError, allowPeerOperations, type PeerOperation } from './peer-contracts.ts'
import { PeerClient } from './peer-client.ts'
import type { Json } from './redaction.ts'
import { Records } from './records.ts'
import type { FederationDeps } from './remote.ts'
import { ResourceId, ResourceIds } from './resources.ts'
import { OwnWork } from './sharing.ts'
import type { FederationStore } from './store.ts'

/** What a caller forwards to the installation hosting the thread: the lineage operation to run there and its input. */
const ForwardedLineageCall = Schema.Struct({ thread: ResourceId, operation: Schema.String, input: Schema.Json })
type ForwardedLineageCall = typeof ForwardedLineageCall.Type

/**
 * The lineage reads a caller may ask a thread's host for (`threads.tree`, `threads.diff`), answered inside the graph the
 * caller holds a live grant on there. Internal: a peer calls it, and its grant needs `messages.list` on the thread it
 * names — the same grant the thread's own messages ride on, never a sideways step into a sibling row.
 */
export const peersThreadLineageRead = defineOperation({
  id: 'peers.thread.lineageRead',
  kind: 'query',
  description:
    'Reads the lineage a shared thread belongs to on the installation hosting it: its tree (threads.tree) and what two threads say since they split (`threads.diff`), with every thread and edge named by its owner-keyed id. Only the threads the calling participant holds a live grant on appear: a denied node is not walked, counted or named, and an explicit comparison of a thread it may not read answers exactly like a missing one. Internal: another installation calls it, and its grant needs messages.list on the thread it names.',
  input: Schema.Struct({ ...ForwardedLineageCall.fields, operation: Schema.Literals(['threads.tree', 'threads.diff']) }),
  output: Schema.Json,
  error: PeerError,
})

/**
 * The lineage write a caller may ask a thread's host for (`threads.link`): recording that one shared thread came from
 * another. Its own grant, at both endpoints, so sharing a thread never lets a peer graft it into a graph.
 */
export const peersThreadLineageLink = defineOperation({
  id: 'peers.thread.lineageLink',
  kind: 'mutation',
  description:
    'Records that a shared thread was made from another thread on the installation hosting it (threads.link), only when the calling participant holds a live peers.thread.lineageLink grant on the thread and on its parent; the host’s own cycle check still decides. The parent comes back as the owner-keyed id the caller named. Internal: another installation calls it, and it needs its own grant (peers.thread.lineageLink) at both endpoints, which sharing a thread does not include. Runs only when a participant of another installation asked.',
  input: Schema.Struct({ ...ForwardedLineageCall.fields, operation: Schema.Literal('threads.link') }),
  output: Schema.Json,
  error: PeerError,
})

/** The operations this module routes, and the peer operation each one travels as. */
const peerOperationOf = (operation: string): string => (operation === threadsLink.id ? peersThreadLineageLink.id : peersThreadLineageRead.id)

/** What the host answers for a lineage read: the branch it holds, never the shape of the rest of its graph. */
const lineagePeerOperations: ReadonlyArray<PeerOperation> = [
  { operation: peersThreadLineageRead.id, resourceKind: 'thread', resourceField: 'thread', requires: 'messages.list' },
  { operation: peersThreadLineageLink.id, resourceKind: 'thread', resourceField: 'thread' },
]

const decodeFields = Schema.decodeUnknownOption(Schema.Record(Schema.String, Schema.Json))
const encodeInput = <I>(codec: Schema.Codec<I, unknown>, input: I): Json => Schema.encodeSync(Schema.toCodecJson(codec))(input)
const decodeAnswer = <A>(codec: Schema.Codec<A, unknown>, json: Json): Effect.Effect<A, string> =>
  Schema.decodeUnknownEffect(Schema.toCodecJson(codec))(json).pipe(Effect.mapError(error => error.message))
const decodeOptional = <A>(codec: Schema.Codec<A, unknown>, json: Json): A | undefined =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Schema.toCodecJson(codec))(json))
/** A host answer this installation cannot read back: the two ends run different contracts, which is a report, not a denial. */
const unreadableAnswer = (operation: string) => (message: string) =>
  new InvalidRecord({
    reason: `the answer of ${operation} does not decode: ${message}`,
    hint: 'both installations must run the same @notrecode/threads contract; update the lagging one and retry',
  })

const asJson = (value: unknown): Effect.Effect<Json, InvalidRecord> =>
  Schema.decodeUnknownEffect(Schema.Json)(value).pipe(
    Effect.mapError(
      error =>
        new InvalidRecord({ reason: `an inner lineage answer is not JSON: ${error.message}`, hint: 'report this: a lineaged operation must answer with JSON' }),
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

/** A stable JSON form of a lineage answer, projected, so one shape crosses the wire in both directions. */
const encodeAnswer = <A>(codec: Schema.Codec<A, unknown>, value: A): Json => Schema.encodeSync(Schema.toCodecJson(codec))(value)

/** A lineage pointer, projected only when its target is inside the caller's graph: a pointer to a denied thread is dropped. */
const projectPointer = <P extends { readonly threadId: string }>(pointer: P | null, owner: string, allowed: ReadonlySet<string>): P | null =>
  pointer === null || !allowed.has(pointer.threadId) ? null : { ...pointer, threadId: ResourceIds.of({ owner, thread: pointer.threadId }) }

/** The same for a thread row: its id becomes the resource id the caller reads, and its provenance stays only where granted. */
const projectThread = (thread: Thread, owner: string, allowed: ReadonlySet<string>): Thread => ({
  ...thread,
  id: ResourceIds.of({ owner, thread: thread.id }),
  forkedFrom: projectPointer(thread.forkedFrom, owner, allowed),
  importedFrom: projectPointer(thread.importedFrom, owner, allowed),
})

const projectParent = (parent: ThreadParent | null, owner: string, allowed: ReadonlySet<string>): ThreadParent | null =>
  parent === null || !allowed.has(parent.threadId) ? null : { ...parent, threadId: ResourceIds.of({ owner, thread: parent.threadId }) }

/** The host's tree in the caller's terms: every row and edge it may read, and nothing of the rest of the graph. */
const projectTree = (tree: ThreadTree, owner: string, allowed: ReadonlySet<string>): ThreadTree => ({
  rootId: ResourceIds.of({ owner, thread: tree.rootId }),
  focusId: ResourceIds.of({ owner, thread: tree.focusId }),
  nodes: tree.nodes.map(node => ({ ...node, thread: projectThread(node.thread, owner, allowed), parent: projectParent(node.parent, owner, allowed) })),
  truncated: tree.truncated,
})

/** One side of a diff, with its thread and its messages under the resource id. */
const projectSide = (side: ThreadDiff['left'], owner: string, allowed: ReadonlySet<string>): ThreadDiff['left'] => {
  const thread = projectThread(side.thread, owner, allowed)
  return { thread, messages: side.messages.map(message => ({ ...message, thread: thread.id })), after: side.after }
}

/** The host's diff in the caller's terms: both sides name the shared resource ids, never a host-local id. */
const projectDiff = (diff: ThreadDiff, owner: string, allowed: ReadonlySet<string>): ThreadDiff => ({
  left: projectSide(diff.left, owner, allowed),
  right: projectSide(diff.right, owner, allowed),
  relation: diff.relation,
  common: diff.common,
  commonSeq: diff.commonSeq,
})

export interface ThreadLineageOptions {
  readonly self: KeyIdentity
  readonly store: FederationStore
  readonly identities: KeyIdentities['Service']
  readonly deps: FederationDeps
}

/**
 * Lineage across a share: a caller reads the tree and the diffs of a thread it holds a grant on from the installation
 * that hosts it, and links two threads it holds grants on there. The host answers inside the graph the authenticated
 * signer may reach, built from the live grants it issued to that signer — an id the caller merely knows is never a
 * permission — and projects every row and edge into owner-keyed ids, dropping the pointers it may not follow.
 *
 * Routes only a qualified primary resource: a bare local id stays this installation's own row, and a qualified
 * secondary has to live on the same host, because lineage stays inside one owner's graph.
 */
export const remoteThreadLineage = (options: ThreadLineageOptions): ReadonlyArray<Contribution> => {
  const { self, store, identities, deps } = options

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

  /** The resource's owner and its thread id, once this installation is the one hosting it. */
  const hostedThread = (resource: string) =>
    Effect.gen(function* () {
      const parsed = ResourceIds.parse(resource)
      if (parsed === undefined) {
        return yield* new InvalidRecord({
          reason: `the routed lineage call names ${resource}, which is not an owner-keyed thread id`,
          hint: 'route lineage calls with a notre://<owner>/thread/<id> id from an accepted invitation',
        })
      }
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))
      const hostedHere = known === undefined ? parsed.owner === self.did : known.record.installation === self.did
      if (!hostedHere) {
        return yield* new UnknownResource({
          resource,
          reason: 'the thread is hosted elsewhere',
          hint: 'retry so the other installation follows the redirect',
        })
      }

      return parsed
    })

  /**
   * The threads one participant may reach on this installation for one operation: the grants this installation issued
   * to it that are not revoked, verify against the owner key, are still live and name that operation. A grant this
   * installation did not sign is no authority here, and knowing an id is never the same as holding one.
   */
  const grantedThreads = (request: { readonly owner: string; readonly participant: string; readonly operation: string }) =>
    Effect.gen(function* () {
      const at = yield* Clock.currentTimeMillis
      const issued = yield* store.issued({ grantee: request.participant })
      const allowed = new Set<string>()
      for (const record of issued) {
        if (record.revoked) continue
        const target = ResourceIds.parse(record.signed.capability.resource)
        // Another owner's thread is not this installation's to authorize: only its own key can vouch for it.
        if (target === undefined || target.owner !== request.owner) continue
        const denial = yield* Records.capabilityDenial({
          identities,
          signed: record.signed,
          resource: record.signed.capability.resource,
          grantee: request.participant,
          operation: request.operation,
          now: at,
        })
        if (denial === undefined) allowed.add(target.thread)
      }

      return allowed
    })

  /** The host's answer to a lineage read, restricted to the caller's graph and projected into resource terms. */
  const readHost = Effect.fn('federation lineage read host')(function* (call: ForwardedLineageCall) {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const parsed = yield* hostedThread(call.thread)
    const fields = decodeFields(call.input)
    if (Option.isNone(fields)) {
      return yield* new InvalidRecord({
        reason: `the input of ${call.operation} is not a JSON object`,
        hint: `call ${call.operation} with an object input; the app other installations call sends the caller's encoded input`,
      })
    }
    // The other side of a diff travels as the resource id the caller knows; a bare id is passed on untouched, so a
    // thread it was never granted answers as a missing one rather than being looked up here.
    const other = call.operation === threadsDiff.id && typeof fields.value.otherThreadId === 'string' ? fields.value.otherThreadId : undefined
    const otherThread = other === undefined ? undefined : ResourceIds.parse(other)
    if (otherThread !== undefined && otherThread.owner !== parsed.owner) {
      return yield* new OperationDenied({
        operationId: call.operation,
        reason: 'the two threads are hosted by different installations',
        by: 'federation/lineage',
        hint: 'lineage stays inside one owner’s graph; compare two threads that one installation hosts',
      })
    }
    const allowed = yield* grantedThreads({ owner: parsed.owner, participant: invocation.participant.id, operation: 'messages.list' })
    // The primary was authorized by this host's gate before the kernel saw the call: it is the thread being read.
    allowed.add(parsed.thread)
    const visibility = { visible: (threadId: string) => Effect.succeed(allowed.has(threadId)) }
    // The other side is rewritten to the host's own id here, once; a bare id was never a resource and passes on as it came.
    const input =
      otherThread === undefined ? { ...fields.value, threadId: parsed.thread } : { ...fields.value, threadId: parsed.thread, otherThreadId: otherThread.thread }
    const answer = yield* OwnWork.of(kernel.invokeEncoded(call.operation, input).pipe(Effect.provideService(LineageVisibility, visibility))).pipe(
      Effect.mapError(failedWire(call.operation)),
    )
    const json = yield* asJson(answer)
    if (call.operation === threadsDiff.id) {
      const diff = yield* decodeAnswer(ThreadDiff, json).pipe(Effect.mapError(unreadableAnswer(call.operation)))
      return encodeAnswer(ThreadDiff, projectDiff(diff, parsed.owner, allowed))
    }
    const tree = yield* decodeAnswer(ThreadTree, json).pipe(Effect.mapError(unreadableAnswer(call.operation)))

    return encodeAnswer(ThreadTree, projectTree(tree, parsed.owner, allowed))
  })

  /** The host's answer to a link: an edge only between two threads the caller holds the link grant on. */
  const linkHost = Effect.fn('federation lineage link host')(function* (call: ForwardedLineageCall) {
    const kernel = yield* Kernel
    const invocation = yield* CurrentInvocation
    const parsed = yield* hostedThread(call.thread)
    const fields = decodeFields(call.input)
    if (Option.isNone(fields)) {
      return yield* new InvalidRecord({
        reason: `the input of ${call.operation} is not a JSON object`,
        hint: `call ${call.operation} with an object input; the app other installations call sends the caller's encoded input`,
      })
    }
    const parentId = fields.value.parentId
    if (typeof parentId !== 'string' || parentId.length === 0) {
      return yield* new InvalidRecord({
        reason: `${call.operation} names no parent`,
        hint: 'call it with the parentId of the thread to hang this one under',
      })
    }
    const parent = ResourceIds.parse(parentId)
    if (parent !== undefined && parent.owner !== parsed.owner) {
      return yield* new OperationDenied({
        operationId: call.operation,
        reason: 'the two threads are hosted by different installations',
        by: 'federation/lineage',
        hint: 'lineage stays inside one owner’s graph; link two threads that one installation hosts',
      })
    }
    const parentThread = parent === undefined ? parentId : parent.thread
    // Two permissions, never one: the thread and its parent each need their own live link grant from this host.
    const allowed = yield* grantedThreads({ owner: parsed.owner, participant: invocation.participant.id, operation: peersThreadLineageLink.id })
    if (!allowed.has(parsed.thread) || !allowed.has(parentThread)) {
      const missing = allowed.has(parsed.thread) ? 'the parent thread' : 'the thread'
      return yield* new OperationDenied({
        operationId: peersThreadLineageLink.id,
        reason: `${missing} holds no live ${peersThreadLineageLink.id} grant`,
        by: 'federation/lineage',
        hint: `linking needs the grant at both endpoints; ask the owner for a ${peersThreadLineageLink.id} grant on each thread`,
      })
    }
    const answer = yield* OwnWork.of(kernel.invokeEncoded(threadsLink.id, { ...fields.value, threadId: parsed.thread, parentId: parentThread })).pipe(
      Effect.mapError(failedWire(threadsLink.id)),
    )
    const parentEdge = yield* decodeAnswer(ThreadParent, yield* asJson(answer)).pipe(Effect.mapError(unreadableAnswer(threadsLink.id)))

    return encodeAnswer(ThreadParent, { ...parentEdge, threadId: ResourceIds.of({ owner: parsed.owner, thread: parentEdge.threadId }) })
  })

  /** `remote` when the thread is owner-keyed, no peer request is in flight and its host record names another installation. */
  const routeOf = (resource: string): Effect.Effect<'local' | 'remote'> =>
    Effect.gen(function* () {
      if (ResourceIds.parse(resource) === undefined) return 'local' as const
      // A peer's own request is answered here: routing it back out would loop.
      if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return 'local' as const
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))

      if (known !== undefined) return known.record.installation === self.did ? ('local' as const) : ('remote' as const)
      return ResourceIds.ownerOf(resource) === self.did ? ('local' as const) : ('remote' as const)
    })

  /** The installation a resource names right now: its newest host record, or its owner key when none is known here. */
  const hostOf = (resource: string): Effect.Effect<string> =>
    Effect.gen(function* () {
      const known = yield* store.hostRecord(resource).pipe(Effect.orElseSucceed(() => undefined))

      if (known !== undefined) return known.record.installation
      return ResourceIds.ownerOf(resource) ?? resource
    })

  const callPeer = (call: ForwardedLineageCall): Effect.Effect<Json, PeerError | OperationDenied, Kernel> =>
    Effect.gen(function* () {
      const invocation: Invocation = yield* CurrentInvocation
      return yield* PeerClient.call(deps, {
        resource: call.thread,
        operation: peerOperationOf(call.operation),
        input: { thread: call.thread, operation: call.operation, input: call.input },
        participant: invocation.participant,
        correlationId: invocation.correlationId,
      })
    })

  /**
   * The host's own error, unwrapped from the peer envelopes it travelled in: the host wraps a domain failure once and the
   * caller's client once more, so a refusal reads as the thread failure it is instead of a transport failure.
   */
  const hostFailure = <E>(codec: Schema.Codec<E, unknown>, failure: PeerCallFailed): E | undefined => {
    let payload = failure.error
    for (let hop = 0; hop < 4; hop += 1) {
      const decoded = decodeOptional(codec, payload)
      if (decoded !== undefined) return decoded
      const nested = decodeOptional(PeerCallFailed, payload)
      if (nested === undefined) return undefined
      payload = nested.error
    }
    return undefined
  }

  /** The operation's own error when the peer sent one this installation knows, and a thread failure naming the host otherwise. */
  const lineageFailure =
    <E>(failure: { readonly operation: string; readonly error: Schema.Codec<E, unknown> }) =>
    (error: PeerError | OperationDenied): E | ThreadsStorageFailure | OperationDenied =>
      error._tag === 'OperationDenied'
        ? error
        : ((error._tag === 'PeerCallFailed' ? hostFailure(failure.error, error) : undefined) ??
          new ThreadsStorageFailure({
            message: `${failure.operation} could not be answered by the installation hosting the thread: ${describePeerError(error)}`,
            hint: 'check that the owner installation is running and shares this thread with you (`notre threads remote list`), then retry',
          }))

  const unreadable = (operation: string) => (message: string) =>
    new ThreadsStorageFailure({
      message: `the installation hosting the thread answered ${operation} with a value this installation cannot read: ${message}`,
      hint: 'both installations must run the same threads contracts; update the lagging one and retry',
    })

  /** A relation between threads of two installations has no tree to draw and no diff to run: one typed refusal, one hint. */
  const acrossHosts = (operation: string) =>
    new ThreadsStorageFailure({
      message: `${operation} was asked to compare threads of different installations`,
      hint: 'lineage stays inside one installation’s graph; read each thread from its own host, or compare two threads one installation holds',
    })

  return [
    contribute(peersThreadLineageRead).impl({ name: 'lineage', strength: 'default', run: readHost }),
    contribute(peersThreadLineageLink).impl({ name: 'lineage', strength: 'default', run: linkHost }),
    allowPeerOperations({ name: 'lineage', entries: lineagePeerOperations }),

    contribute(threadsTree).around({
      name: 'remote-threads.tree',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)
          const answer = yield* callPeer({ thread: input.threadId, operation: threadsTree.id, input: encodeInput(threadsTree.input, input) }).pipe(
            Effect.mapError(lineageFailure({ operation: threadsTree.id, error: Schema.Union([ThreadNotFound, ThreadsStorageFailure]) })),
          )
          return yield* decodeAnswer(ThreadTree, answer).pipe(Effect.mapError(unreadable(threadsTree.id)))
        }),
    }),

    contribute(threadsDiff).around({
      name: 'remote-threads.diff',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)
          const other = input.otherThreadId
          // A qualified second thread has to live on the same host: lineage never joins two installations' graphs.
          if (other !== undefined && ResourceIds.parse(other) !== undefined && (yield* hostOf(other)) !== (yield* hostOf(input.threadId))) {
            return yield* acrossHosts(threadsDiff.id)
          }
          const answer = yield* callPeer({ thread: input.threadId, operation: threadsDiff.id, input: encodeInput(threadsDiff.input, input) }).pipe(
            Effect.mapError(lineageFailure({ operation: threadsDiff.id, error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadHasNoParent]) })),
          )
          return yield* decodeAnswer(ThreadDiff, answer).pipe(Effect.mapError(unreadable(threadsDiff.id)))
        }),
    }),

    contribute(threadsLink).around({
      name: 'remote-threads.link',
      band: 'outermost',
      wrap: next => input =>
        Effect.gen(function* () {
          if ((yield* routeOf(input.threadId)) !== 'remote') return yield* next(input)
          if (ResourceIds.parse(input.parentId) !== undefined && (yield* hostOf(input.parentId)) !== (yield* hostOf(input.threadId))) {
            return yield* acrossHosts(threadsLink.id)
          }
          const answer = yield* callPeer({ thread: input.threadId, operation: threadsLink.id, input: encodeInput(threadsLink.input, input) }).pipe(
            Effect.mapError(
              lineageFailure({ operation: threadsLink.id, error: Schema.Union([ThreadNotFound, ThreadsStorageFailure, ThreadLinkCycle, ThreadParentRefused]) }),
            ),
          )
          return yield* decodeAnswer(ThreadParent, answer).pipe(Effect.mapError(unreadable(threadsLink.id)))
        }),
    }),
  ]
}
