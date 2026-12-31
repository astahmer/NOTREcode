import { Verdict, contribute, contributeEach } from '@notrecode/kernel/contribution'
import { type InvokeError, OperationDenied, WireError } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Participant, withInvocation } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { whenLoaded } from '@notrecode/kernel/when-loaded'
import { exposeTools } from '@notrecode/runtime-contracts/exposure'
import {
  type Message,
  type MessagesEvent,
  ThreadNotFound,
  type ThreadSearchHit,
  ThreadsStorageFailure,
  type ThreadsEvent,
  messagesFind,
  messagesList,
  messagesSend,
  messagesWatch,
  StartedBy,
  type StartedByCreator,
  Thread,
  type ThreadExport,
  threadExportFormat,
  threadsAdopt,
  threadsCreate,
  threadsExport,
  threadsGet,
  threadsList,
  threadsSearch,
  threadsWatch,
} from '@notrecode/threads/contracts'
import { migrate } from '@notrecode/storage'
import { Array, Cause, Clock, Deferred, Effect, FileSystem, Option, Path, Predicate, PubSub, Queue, Ref, Result, Schedule, Schema, Stream } from 'effect'
import { SecureRandom } from 'effect/crypto'
import { HttpClient, HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { SqlClient } from 'effect/sql'
import {
  type Capability,
  type CarriedSetting,
  FederatedOperationId,
  FederatedRequest,
  type FederationError,
  FederationStorageFailure,
  HostUnreachable,
  type HostLocation,
  type HostRecord,
  InvalidRecord,
  type Invitation,
  type Revocation,
  type SignedBundle,
  type SignedHostRecord,
  type SignedRevocation,
  ThreadBundle,
  UnknownResource,
  capabilitiesAccept,
  capabilitiesGrant,
  capabilitiesList,
  capabilitiesRevoke,
  type ExportDone,
  type ExportPreview,
  hostingExport,
  hostingImport,
  hostingProbe,
  identitiesEnsure,
  installationInfo,
  resourcesAnnounce,
  resourcesResolve,
  revocationsAccept,
} from './contracts.ts'
import { ThreadCarry } from './carry.ts'
import { catalogEntries as catalogRows, federationExposures } from './exposures.ts'
import { KeyIdentities } from '@notrecode/runtime-contracts/key-identity'
import { PeerClient, peerTimeoutDefaultMs } from './peer-client.ts'
import {
  peersAsk,
  peersAuthorize,
  peersCall,
  peersDiscover,
  peersOffers,
  peersOperations,
  peersRedact,
  peersWatch,
  remoteThreadsCached,
  remoteThreadsRecord,
} from './peer-contracts.ts'
import { type RedactionSettings, makeRedactor } from './redaction.ts'
import { peersThreadAct, peersThreadApprove, peersThreadManage, peersThreadRead, peersThreadRoom, peersThreadWatch } from './remote-thread-contracts.ts'
import { remoteThreadRoutes } from './remote-thread-routes.ts'
import { ownSignerProfiles } from './own-signers.ts'
import { sharingContributions } from './sharing.ts'
import {
  agentsRemoteDescribe,
  agentsRemoteEvents,
  agentsRemoteRun,
  agentsShare,
  federationSpread,
  redactionPreview,
  sharesAudit,
  sharesList,
  sharesRevoke,
  workersRemoteDescribe,
  workersRemoteRun,
  workersShare,
} from './sharing-contracts.ts'
import { Records } from './records.ts'
import { threadsCounts, threadsCountsChanges, threadsFacts } from '@notrecode/threads/facts'
import { ThreadPages } from '@notrecode/threads/page-merge'
import { ThreadTally } from '@notrecode/threads/thread-counts'
import { SharedThread } from './remote-thread-list.ts'
import { ResourceIds } from './resources.ts'
import { type FederationDeps, RemoteThreads } from './remote.ts'
import { FederationEvents, LocalInstallation } from './services.ts'
import { migrations, makeFederationStore } from './store.ts'
import { encodeSignedBundle, encodeSignedRevocation } from './wire.ts'

const decodeWireError = Schema.decodeUnknownOption(WireError)
const decodeFederationError = Schema.decodeUnknownOption(
  Schema.toCodecJson(Schema.Union([UnknownResource, HostUnreachable, InvalidRecord, FederationStorageFailure])),
)

const asThreadsFailure = (error: FederationStorageFailure) => new ThreadsStorageFailure({ message: error.message, hint: error.hint })

/**
 * Federation routes every thread and message call, so the local half of a route needs `@notrecode/threads` in the same
 * kernel. A missing plugin is a configuration an operator can fix, never a defect: a defect would trip plugin probation
 * and hide the recovery path.
 */
const requiresThreads = () =>
  new ThreadsStorageFailure({
    message: '@notrecode/federation needs @notrecode/threads in the same kernel to answer a local thread or message call',
    hint: 'Load the threads plugin in this installation (`notre plugins enable threads`) and retry; nothing was changed.',
  })

/** The title of a cached row a feed listed: the feed stores a title, and a `threads.get` answer carries one too. */
const decodeCachedTitle = Schema.decodeUnknownOption(Schema.Struct({ title: Schema.String }))

const decodeThread = Schema.decodeUnknownEffect(Schema.toCodecJson(Thread))
const encodeThread = Schema.encodeSync(Schema.toCodecJson(Thread))

/** `@notrecode/threads` `defaultPageSize`: the page size `threads.list` uses when the caller names none. */
const defaultThreadPageSize = 50

/** `@notrecode/threads` `defaultSearchLimit`: the hit count `threads.search` uses when the caller names none. */
const defaultSearchLimit = 20

/** How many of a shared thread's newest messages one remote search reads: a bound per thread, never on a local one. */
const remoteSearchMessageLimit = 200

/**
 * Floor of the cadence a `threads.watch` re-reads the shared threads at. The cadence is the remote cache's own TTL, so a
 * watcher never asks the owner more often than a list would; the floor keeps a zero TTL from spinning.
 */
const remoteWatchFloorMs = 250

/** A shared-thread watch's resume point: the local cursor and the digest of the shared rows it sent. */
const SharedCursor = Schema.fromJsonString(Schema.Struct({ local: Schema.optionalKey(Schema.String), shared: Schema.String }))
const decodeSharedCursor = Schema.decodeUnknownOption(SharedCursor)
const encodeSharedCursor = Schema.encodeSync(SharedCursor)
const rowsOf = (threads: ReadonlyArray<Thread>): ReadonlyMap<string, number> => new Map(threads.map(thread => [thread.id, thread.updatedAt]))

/** `plugins.builtin.federation` / `federation.*` in the installation file: what leaves this installation, and how. */
export interface FederationOptions {
  /** Redaction applied to everything leaving through federation. Default: on, built-in secret shapes plus the home path. */
  readonly redaction?: RedactionSettings | undefined
  /**
   * Remote threads in `threads.list`: the threads another installation shared with the calling participant appear
   * beside the local ones, marked by their owner-keyed `notre://` id and with `project: null`.
   */
  readonly remoteThreads?:
    | {
        /** Default: true. Off leaves the list purely local (the remote rows are never fetched). */
        readonly enabled?: boolean | undefined
        /** How long a cached `threads.get` answer is reused before it is fetched again. Default: 30 000 ms. */
        readonly ttlMs?: number | undefined
        /** How long one refresh call to an owner may take before the cached row is kept as it is. Default: 2 000 ms. */
        readonly timeoutMs?: number | undefined
      }
    | undefined
  /**
   * How long one request to another installation may take before it fails as unreachable, in milliseconds. Default:
   * 10 000; `plugins.builtin.federation.config.peerTimeoutMs` accepts 100–120 000. A call that declares its own budget in its input
   * (`workers.remote.run`'s `timeoutMs`) keeps that budget plus a margin, so a slow command is never cut here.
   */
  readonly peerTimeoutMs?: number | undefined
}

/**
 * Location transparency for threads: callers keep invoking `messages.*` with a thread id. A plain id stays local; an
 * owner-keyed `notre://…` id resolves to the current host, and only the host writes. The local `threads` writer stays the
 * implementation for local work, so federation never re-implements storage.
 */
export const makeFederationPlugin = (options: FederationOptions = {}) =>
  definePlugin({
    id: 'federation',
    version: '0.2.0',
    operations: [
      identitiesEnsure,
      capabilitiesGrant,
      capabilitiesRevoke,
      capabilitiesAccept,
      resourcesAnnounce,
      resourcesResolve,
      hostingExport,
      hostingImport,
      hostingProbe,
      revocationsAccept,
      installationInfo,
      capabilitiesList,
      peersOperations,
      peersAuthorize,
      peersRedact,
      peersCall,
      peersWatch,
      peersOffers,
      peersAsk,
      peersDiscover,
      remoteThreadsCached,
      remoteThreadsRecord,
      agentsShare,
      workersShare,
      sharesList,
      sharesRevoke,
      sharesAudit,
      agentsRemoteDescribe,
      agentsRemoteRun,
      agentsRemoteEvents,
      workersRemoteDescribe,
      workersRemoteRun,
      redactionPreview,
      federationSpread,
      peersThreadRead,
      peersThreadRoom,
      peersThreadWatch,
      peersThreadAct,
      peersThreadApprove,
      peersThreadManage,
    ],
    setup: Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient
      yield* migrate({ plugin: 'federation', migrations })
      const identities = yield* KeyIdentities
      const store = makeFederationStore({ sql, identities })
      const local = yield* LocalInstallation
      const self = local.identity
      const events = yield* FederationEvents
      const client = yield* HttpClient.HttpClient
      const random = yield* SecureRandom.SecureRandom
      const fs = yield* FileSystem.FileSystem
      const path = yield* Path.Path
      const redactor = yield* makeRedactor(options.redaction)
      const deps: FederationDeps = { store, identity: self, client, random, redactor }
      const threadRoutes = remoteThreadRoutes({ self, store, deps })
      /** Every peer request this installation makes, bounded so a wedged peer costs one deadline and not a session. */
      const peerTimeoutMs = options.peerTimeoutMs ?? peerTimeoutDefaultMs
      const now = Clock.currentTimeMillis

      const ConfigKeys = Schema.Struct({ plugins: Schema.Array(Schema.Struct({ settings: Schema.Array(Schema.Struct({ key: Schema.String })) })) })
      const ProbeAnswer = Schema.Struct({ known: Schema.Array(Schema.String) })
      const keysOf = (value: Schema.Json): ReadonlySet<string> =>
        Option.match(Schema.decodeUnknownOption(ConfigKeys)(value), {
          onNone: () => new Set<string>(),
          onSome: decoded => new Set(decoded.plugins.flatMap(plugin => plugin.settings.map(setting => setting.key))),
        })

      /**
       * Which of `settings` the installation at `url` knows, from its own settings registry (`hosting.probe`), signed as
       * this installation (not as the invoking participant, which may be app-local). A target that cannot answer fails the
       * move: without its answer nobody can say which settings it would keep.
       */
      const knownOnTarget = (options: {
        readonly url: string
        readonly settings: ReadonlyArray<string>
        readonly correlationId: string
      }): Effect.Effect<ReadonlySet<string>, HostUnreachable, Kernel> => {
        const unanswered = (reason: string) =>
          new HostUnreachable({
            url: options.url,
            reason: `the target did not answer hosting.probe: ${reason}`,
            hint: 'reach the target (check it is running and its URL), and update it if it lacks hosting.probe, then retry the move',
          })
        return options.settings.length === 0
          ? Effect.succeed(new Set<string>())
          : PeerClient.ask(deps, {
              url: options.url,
              operation: hostingProbe.id,
              input: { settings: [...options.settings] },
              participant: { id: self.did, kind: 'human' },
              correlationId: options.correlationId,
              timeoutMs: peerTimeoutMs,
            }).pipe(
              Effect.mapError(error => unanswered(error._tag)),
              Effect.flatMap(value =>
                Option.match(Schema.decodeUnknownOption(ProbeAnswer)(value.answer), {
                  onNone: () => Effect.fail(unanswered('an unreadable answer')),
                  onSome: (decoded): Effect.Effect<ReadonlySet<string>> => Effect.succeed(new Set(decoded.known)),
                }),
              ),
            )
      }

      /** The settings that move, and the keys the target does not know (they stay here). */
      const partitionSettings = (settings: ReadonlyArray<CarriedSetting>, known: ReadonlySet<string>) => ({
        moving: settings.filter(setting => known.has(setting.key)),
        unknown: settings.filter(setting => !known.has(setting.key)).map(setting => setting.key),
      })

      const signHostRecord = (record: HostRecord): Effect.Effect<SignedHostRecord> => Effect.map(self.sign(record), signature => ({ record, signature }))

      /** A threads operation that failed during a move, as the federation error the move's caller sees. */
      const threadsFailure =
        (doing: string) =>
        (error: { readonly _tag: string; readonly message?: string | undefined; readonly hint?: string | undefined }): FederationStorageFailure =>
          new FederationStorageFailure({
            message: `${doing} failed: ${error._tag}${error.message === undefined || error.message === '' ? '' : `: ${error.message}`}`,
            hint: error.hint ?? 'check that the threads plugin is enabled, then retry',
          })

      /** Whether this installation stores the thread with exactly this local id, asked through `threads.get`. */
      const storesThread = (thread: string): Effect.Effect<boolean, FederationStorageFailure, Kernel> =>
        Effect.flatMap(Kernel, kernel => kernel.invoke(threadsGet, { thread })).pipe(
          Effect.map(found => found.id === thread),
          Effect.catchTag('ThreadNotFound', () => Effect.succeed(false)),
          Effect.mapError(threadsFailure('reading the thread')),
        )

      /** The thread and every message, as `threads.export` writes them; undefined when this installation does not store it. */
      const exportThread = (thread: string): Effect.Effect<ThreadExport | undefined, FederationStorageFailure, Kernel> =>
        Effect.flatMap(Kernel, kernel => kernel.invoke(threadsExport, { threadId: thread })).pipe(
          Effect.catchTag('ThreadNotFound', () => Effect.succeed(undefined)),
          Effect.mapError(threadsFailure('exporting the thread for a move')),
        )

      const announceLocalThread = (resource: string): Effect.Effect<SignedHostRecord, FederationError, Kernel> =>
        Effect.gen(function* () {
          const parsed = ResourceIds.parse(resource)
          const owner = parsed === undefined ? undefined : ResourceIds.ownerOf(resource)
          if (parsed === undefined || owner !== self.did) {
            return yield* new UnknownResource({
              resource,
              reason: 'this installation does not own the resource, so it cannot sign a host record for it',
              hint: 'only the owner can announce or redirect a resource; ask the owner for an invitation',
            })
          }
          if (!(yield* storesThread(parsed.thread))) {
            return yield* new UnknownResource({
              resource,
              reason: 'the thread is not stored on this installation',
              hint: 'create the thread here, or accept an invitation from the installation that hosts it',
            })
          }
          const record: HostRecord = { resource, installation: self.did, url: local.url, version: 1, issuedAt: yield* now }
          const signed = yield* signHostRecord(record)
          yield* store.saveHostRecord(signed)

          return signed
        })

      const ensureHostRecord = (resource: string): Effect.Effect<SignedHostRecord, FederationError, Kernel> =>
        Effect.gen(function* () {
          const known = yield* store.hostRecord(resource)
          if (known !== undefined) return known
          if (ResourceIds.parse(resource) !== undefined) return yield* announceLocalThread(resource)
          // Agents and workers never move: the owner is the host, version 1, for good.
          const signed = yield* signHostRecord({ resource, installation: self.did, url: local.url, version: 1, issuedAt: yield* now })
          yield* store.saveHostRecord(signed)

          return signed
        })

      const hostRecordOf = (resource: string): Effect.Effect<SignedHostRecord | undefined, ThreadsStorageFailure> =>
        store.hostRecord(resource).pipe(Effect.mapError(asThreadsFailure))

      /** Local work, a peer call on this host, or a forward to the installation named by the newest owner-signed record. */
      const routeOf = (resource: string): Effect.Effect<'local' | 'remote' | 'other installation-only', ThreadsStorageFailure> =>
        Effect.gen(function* () {
          const parsed = ResourceIds.parse(resource)
          if (parsed === undefined) return 'local' as const
          const peer = Option.isSome(yield* Effect.serviceOption(FederatedRequest))
          if (peer) return 'other installation-only' as const
          const known = yield* hostRecordOf(resource)

          if (known !== undefined) return known.record.installation === self.did ? ('local' as const) : ('remote' as const)
          return parsed.owner === self.did ? ('local' as const) : ('remote' as const)
        })

      const peerRoute = (resource: string): Effect.Effect<'local' | 'refused', ThreadNotFound | ThreadsStorageFailure> =>
        Effect.gen(function* () {
          const parsed = ResourceIds.parse(resource)
          if (parsed === undefined) {
            return yield* new ThreadNotFound({
              thread: resource,
              hint: 'a federated call must name an owner-keyed resource id (notre://…/thread/…), not a local thread id',
            })
          }
          const known = yield* hostRecordOf(resource)

          if (known === undefined) return parsed.owner === self.did ? ('local' as const) : ('refused' as const)
          return known.record.installation === self.did ? ('local' as const) : ('refused' as const)
        })

      const localThread = (resource: string): string => ResourceIds.parse(resource)?.thread ?? resource

      /** A caller that used a resource id gets every answer in terms of that resource id, never the host's local id. */
      const resourceMessage = (resource: string, message: Message): Message => ({ ...message, thread: resource })
      const resourcePage = (resource: string, page: { readonly messages: ReadonlyArray<Message>; readonly next: number | null }) => ({
        messages: page.messages.map(message => resourceMessage(resource, message)),
        next: page.next,
      })
      const resourceEvent = (resource: string, event: MessagesEvent): MessagesEvent =>
        event._tag === 'Snapshot'
          ? { ...event, thread: resource, messages: event.messages.map(message => resourceMessage(resource, message)) }
          : { _tag: 'Delta', message: resourceMessage(resource, event.message), cursor: event.cursor }

      const capabilityGuard =
        (operation: FederatedOperationId) =>
        (input: { readonly thread: string }): Effect.Effect<Verdict, never, Kernel> =>
          Effect.gen(function* () {
            const request = yield* Effect.serviceOption(FederatedRequest)
            if (Option.isNone(request)) return Verdict.allow
            const invocation = yield* CurrentInvocation
            if (ResourceIds.parse(input.thread) === undefined) {
              return Verdict.deny('a federated call must name an owner-keyed resource id, not a local thread id')
            }
            const capability = request.value.capability
            if (capability === undefined) return Verdict.deny('the request carries no capability; accept an invitation for this thread first')
            const denial = yield* Records.capabilityDenial({
              identities,
              signed: capability,
              resource: input.thread,
              grantee: invocation.participant.id,
              operation,
              now: yield* now,
            })
            if (denial !== undefined) return Verdict.deny(denial)
            return yield* store.isRevoked(capability.capability.id).pipe(
              Effect.map(revoked => (revoked ? Verdict.deny('capability was revoked by the owner; ask the owner for a new invitation') : Verdict.allow)),
              Effect.catch(error => Effect.succeed(Verdict.deny(`federation could not read its revocation list: ${error.message}; ${error.hint}`))),
            )
          })

      const responseFailure = (response: HttpClientResponse.HttpClientResponse, host: string): Effect.Effect<never, FederationError | OperationDenied> =>
        Effect.gen(function* () {
          const json = yield* response.json.pipe(
            Effect.mapError(
              cause =>
                new HostUnreachable({
                  url: host,
                  reason: `reading the answer failed: ${String(cause)}`,
                  hint: 'check that the host is running and speaks the federation protocol, then retry',
                }),
            ),
          )
          const wire = decodeWireError(json)
          if (Option.isSome(wire)) {
            const error = wire.value
            if (error._tag === 'OperationDenied') {
              return yield* new OperationDenied({ operationId: error.operationId, reason: error.reason, by: `${host}:${error.by}`, hint: error.hint })
            }
            if (error._tag === 'OperationFailed') {
              const domain = decodeFederationError(error.error)
              if (Option.isSome(domain)) return yield* Effect.fail(domain.value)
            }
          }
          return yield* new HostUnreachable({
            url: host,
            reason: `the host answered ${response.status} with a body this client cannot decode: ${JSON.stringify(json).slice(0, 500)}`,
            hint: 'both installations must run the same federation contract; update the lagging one and retry',
          })
        })

      const postOwnerSigned = (options: { readonly url: string; readonly path: string; readonly body: unknown }) =>
        client.execute(HttpClientRequest.post(`${options.url}${options.path}`).pipe(HttpClientRequest.bodyJsonUnsafe(options.body))).pipe(
          Effect.mapError(
            cause =>
              new HostUnreachable({
                url: options.url,
                reason: cause.message,
                hint: 'check that the target installation is running at the url in its host record, then retry',
              }),
          ),
          Effect.withSpan('federation owner push', { attributes: { path: options.path } }),
        )

      const pushBundle = (options: { readonly host: HostRecord; readonly signed: SignedBundle }): Effect.Effect<void, FederationError | OperationDenied> =>
        Effect.gen(function* () {
          const response = yield* postOwnerSigned({ url: options.host.url, path: '/federation/import', body: encodeSignedBundle(options.signed) })
          if (response.status === 204) return
          return yield* responseFailure(response, options.host.url)
        })

      const pushRevocation = (options: {
        readonly host: HostRecord
        readonly signed: SignedRevocation
      }): Effect.Effect<void, FederationError | OperationDenied> =>
        Effect.gen(function* () {
          const response = yield* postOwnerSigned({ url: options.host.url, path: '/federation/revoke', body: encodeSignedRevocation(options.signed) })
          if (response.status === 204) return
          return yield* responseFailure(response, options.host.url)
        })

      /** The grants `participant` holds on other owners' threads now, and the key they are held under. */
      const heldShares = (participant: Participant) =>
        Effect.gen(function* () {
          const signer = yield* PeerClient.resolveSigner(deps, participant)
          if (signer === undefined) return undefined
          const at = yield* now
          const held = (yield* store.heldCapabilities()).filter(
            capacity =>
              capacity.capability.grantee === signer.key.did &&
              ResourceIds.parse(capacity.capability.resource) !== undefined &&
              capacity.capability.operations.includes('messages.list') &&
              capacity.capability.expiresAt > at,
          )

          return held.length === 0 ? undefined : { signer, held }
        })

      /** The shared threads as last read from their owners: what `threads.list` lists after its refresh. */
      const cachedShares = ({ signer, held }: NonNullable<Effect.Success<ReturnType<typeof heldShares>>>) =>
        Effect.gen(function* () {
          const heldResources = new Set(held.map(capacity => capacity.capability.resource))
          const rows = (yield* store.remoteThreads(signer.key.did)).filter(row => heldResources.has(row.resource))
          return yield* Effect.forEach(rows, row =>
            // One corrupt cached row drops itself, never the whole page.
            Effect.map(
              Effect.option(decodeThread(row.thread)),
              Option.map(thread => ({ ...thread, id: row.resource, project: null })),
            ),
          ).pipe(Effect.map(decoded => decoded.flatMap(Option.toArray)))
        })

      const remoteThreadsFor = (participant: Participant): Effect.Effect<ReadonlyArray<Thread>, never, Kernel> =>
        Effect.gen(function* () {
          const settings = options.remoteThreads ?? {}
          if (settings.enabled === false) return []
          const kernel = yield* Kernel
          const ttlMs = settings.ttlMs ?? 30_000
          const timeoutMs = settings.timeoutMs ?? 2_000
          const shares = yield* heldShares(participant)
          if (shares === undefined) return []
          const { signer, held } = shares
          const at = yield* now
          const cached = yield* store.remoteThreads(signer.key.did)
          // A row a feed listed carries a title only, so it never counts as this thread's own answer: that one is fetched.
          const threads = yield* Effect.forEach(cached, row => Effect.map(Effect.option(decodeThread(row.thread)), Option.isSome))
          const fetchedAt = new Map(cached.flatMap((row, index) => (threads[index] === true ? [[row.resource, row.fetchedAt] as const] : [])))
          const stale = held.filter(capacity => {
            const known = fetchedAt.get(capacity.capability.resource)
            return known === undefined || known + ttlMs < at
          })
          const refresh = (resource: string) =>
            Effect.gen(function* () {
              const thread = yield* kernel.invoke(threadsGet, { thread: resource })
              yield* store.saveRemoteThread({
                resource,
                grantee: signer.key.did,
                thread: encodeThread(thread),
                fetchedAt: yield* now,
              })
            }).pipe(
              Effect.timeout(timeoutMs),
              Effect.withSpan('federation remote-threads refresh'),
              Effect.catchCause(cause => Effect.as(Effect.logDebug(`federation remote-threads refresh of ${resource} failed`, { cause }), undefined)),
            )
          yield* Effect.forEach(stale, capacity => refresh(capacity.capability.resource), { concurrency: 4, discard: true })
          // Re-read: a concurrent refresh may have written rows this call has not seen.
          return yield* cachedShares(shares)
        }).pipe(
          Effect.catchCause(cause => Effect.map(Effect.logWarning('remote threads left out of threads.list', { cause }), (): ReadonlyArray<Thread> => [])),
        )

      /**
       * The shared threads the counts add (`threads.counts`): the rows the list last read, never a call to an owner, so a
       * peer that is down never holds back a count that runs again after each burst of changes.
       */
      const countedShares = (participant: Participant): Effect.Effect<ReadonlyArray<Thread>> =>
        options.remoteThreads?.enabled === false
          ? Effect.succeed([])
          : Effect.flatMap(heldShares(participant), shares => (shares === undefined ? Effect.succeed([]) : cachedShares(shares))).pipe(
              Effect.catchCause(cause =>
                Effect.map(Effect.logWarning('remote threads left out of threads.counts', { cause }), (): ReadonlyArray<Thread> => []),
              ),
            )

      /** The text of a message's `Text` parts: what the owner's index would have matched on this side. */
      const messageText = (message: Message): string => message.parts.flatMap(part => (part._tag === 'Text' ? [part.text] : [])).join(' ')

      /**
       * Hits for `threads.search` from the threads another owner shared with the caller: the newest messages of each are
       * read over the same `messages.list` grant `threads.list` merges on, and matched here, because the owner's index is
       * its own. A thread whose owner cannot answer contributes nothing, so a peer that is down never fails a local search.
       */
      /**
       * The shared rows `startedBy` keeps (multiplayer M77): it names creators as this installation does, a shared row as
       * its owner does, so the owner's own people are the owner's installation and ours read as this one.
       */
      const startedByShared = (threads: ReadonlyArray<Thread>, startedBy: ReadonlyArray<StartedByCreator> | undefined) =>
        startedBy === undefined
          ? threads
          : threads.filter(thread => {
              const owner = ResourceIds.ownerOf(thread.id)
              return owner !== undefined && StartedBy.keeps(thread.createdBy, startedBy, { owner, self: self.did })
            })

      const remoteSearchHits = (
        participant: Participant,
        input: { readonly query: string; readonly includeArchived: boolean; readonly startedBy: ReadonlyArray<StartedByCreator> | undefined },
      ): Effect.Effect<ReadonlyArray<ThreadSearchHit>, never, Kernel> =>
        Effect.gen(function* () {
          const kernel = yield* Kernel
          const threads = startedByShared(
            (yield* remoteThreadsFor(participant)).filter(thread => input.includeArchived || thread.archivedAt === null),
            input.startedBy,
          )
          const hits = yield* Effect.forEach(
            threads,
            thread =>
              Effect.gen(function* () {
                const page = yield* kernel.invoke(messagesList, { thread: thread.id, order: 'desc', limit: remoteSearchMessageLimit })

                const matched = SharedThread.match({ title: thread.title, messages: page.messages.map(messageText), query: input.query })
                return matched === undefined ? undefined : { thread, snippet: matched.snippet, matches: matched.matches }
              }).pipe(
                Effect.withSpan('federation remote-threads search', { attributes: { thread: thread.id } }),
                Effect.catchCause(cause => Effect.as(Effect.logDebug(`federation remote-threads search of ${thread.id} failed`, { cause }), undefined)),
              ),
            { concurrency: 4 },
          )

          return hits.filter((hit): hit is ThreadSearchHit => hit !== undefined)
        })

      const heldSharedThreads = (participant: Participant, includeArchived: boolean) =>
        Effect.map(remoteThreadsFor(participant), threads => threads.filter(thread => includeArchived || thread.archivedAt === null))

      /**
       * A `threads.watch` over the local threads plus the shared ones: the first `Snapshot` carries the remote rows, and
       * every later re-read of the owners publishes the `Upserted` and `Removed` an owner write (or a revocation) means.
       * The re-read runs at the remote cache's cadence, so a watcher never asks an owner more often than a list would; a
       * peer that cannot answer keeps what the watcher already has.
       */
      const watchSharedThreads = (
        local: Stream.Stream<ThreadsEvent, ThreadsStorageFailure | InvokeError, Kernel>,
        participant: Participant,
        includeArchived: boolean,
        /**
         * The watch resumed from a cursor and the local side sends no snapshot: the shared rows the watcher already holds,
         * which a re-read diffs against.
         */
        resumed: { readonly local: string | undefined; readonly shared: ReadonlyMap<string, number> } | undefined,
      ): Stream.Stream<ThreadsEvent, ThreadsStorageFailure | InvokeError, Kernel> =>
        Stream.unwrap(
          Effect.gen(function* () {
            const pollMs = Math.max(options.remoteThreads?.ttlMs ?? 30_000, remoteWatchFloorMs)
            const out = yield* Queue.unbounded<ThreadsEvent, ThreadsStorageFailure | InvokeError | Cause.Done>()
            const started = yield* Deferred.make<void>()
            const emitted = yield* Ref.make<ReadonlyMap<string, number>>(resumed?.shared ?? new Map())
            let localCursor = resumed?.local
            const held = heldSharedThreads(participant, includeArchived)
            const remember = (threads: ReadonlyArray<Thread>) => Ref.set(emitted, rowsOf(threads))
            // Every event names the local position and the shared rows sent so far: a reconnect resumes from both.
            const offer = (event: Exclude<ThreadsEvent, { readonly _tag: 'Gone' }>) =>
              Effect.flatMap(Ref.get(emitted), shared =>
                Queue.offer(out, {
                  ...event,
                  resumeCursor: encodeSharedCursor({ ...(localCursor === undefined ? {} : { local: localCursor }), shared: SharedThread.digest(shared) }),
                }),
              )
            const snapshot = (event: Extract<ThreadsEvent, { readonly _tag: 'Snapshot' }>) =>
              Effect.gen(function* () {
                const remote = yield* held
                yield* remember(remote)
                // Offer before signalling: a poll can never publish an event ahead of the snapshot it refines.
                yield* offer({
                  _tag: 'Snapshot' as const,
                  threads: SharedThread.snapshot({ local: event.threads, remote, includeArchived }),
                  ...(event.cursor === undefined ? {} : { cursor: event.cursor }),
                })
                yield* Deferred.succeed(started, void 0)
              })
            const reread = Effect.gen(function* () {
              yield* Deferred.await(started)
              const remote = yield* held
              const previous = yield* Ref.get(emitted)
              const changes = SharedThread.diff(previous, remote)
              yield* remember(remote)
              yield* Effect.forEach(changes.upserted, thread => offer({ _tag: 'Upserted' as const, thread }), { discard: true })
              yield* Effect.forEach(changes.removed, id => offer({ _tag: 'Removed' as const, thread: id }), { discard: true })
            })
            const relay = (event: ThreadsEvent) => {
              if (event._tag === 'Gone') return Queue.offer(out, event)
              localCursor = event.resumeCursor ?? event.cursor ?? localCursor
              return event._tag === 'Snapshot' ? snapshot(event) : offer(event)
            }
            if (resumed !== undefined) yield* Deferred.succeed(started, void 0)
            yield* Effect.gen(function* () {
              yield* Stream.fromSchedule(Schedule.spaced(pollMs)).pipe(
                Stream.runForEach(() =>
                  reread.pipe(Effect.catchCause(cause => Effect.as(Effect.logDebug('federation remote-threads watch re-read failed', { cause }), undefined))),
                ),
                Effect.forkScoped,
              )
              yield* local.pipe(
                Stream.runForEach(relay),
                // A typed failure reaches the watcher; a defect or an interrupt ends the watch instead of hanging it.
                Effect.catchCause(cause =>
                  Result.match(Cause.findFail(cause), {
                    onFailure: () => Queue.end(out),
                    onSuccess: failure => Queue.fail(out, failure.error),
                  }),
                ),
                // The local side ending ends the watch: the poll fiber goes with the queue.
                Effect.ensuring(Queue.end(out)),
              )
            }).pipe(Effect.forkScoped)

            return Stream.fromQueue(out)
          }),
        )

      /**
       * The threads this installation may ask an owner about, enumerated from the grants it accepted rather than from its
       * cache: a thread shared here and never listed is exactly the target a check must not miss, while a feed row nobody
       * granted is not a target at all. The checks are the ones the signed read makes (`peers.thread.read` rides the
       * `messages.list` grant, and a revocation this installation holds still forbids it); the owner enforces them again
       * when the check dials it. A matching cached row only lends the target its title, run, team and fetch time, so the
       * answer stays local and an uncached target is named by its resource id.
       */
      const probeTargetsOf = (options: {
        readonly grantee: string
        readonly at: number
      }): Effect.Effect<ReadonlyArray<(typeof remoteThreadsCached.output.Type)[number]>, FederationStorageFailure> =>
        Effect.gen(function* () {
          // One row per resource: two grants can name the same thread, and a target is dialled once. `parse` is thread
          // only, so an agent or worker grant never becomes a target to dial.
          const granted = new Map(
            (yield* store.heldCapabilities())
              .filter(capacity => capacity.capability.grantee === options.grantee && ResourceIds.parse(capacity.capability.resource) !== undefined)
              .map(capacity => [capacity.capability.resource, capacity] as const),
          )
          const cached = new Map((yield* store.remoteThreads(options.grantee)).map(row => [row.resource, row] as const))
          return yield* Effect.forEach([...granted], ([resource, signed]) =>
            Effect.gen(function* () {
              const parsed = ResourceIds.parse(resource)
              if (parsed === undefined) return Option.none<(typeof remoteThreadsCached.output.Type)[number]>()
              const denial = yield* Records.capabilityDenial({
                identities,
                signed,
                resource,
                grantee: options.grantee,
                operation: 'messages.list',
                now: options.at,
              })
              if (denial !== undefined) return Option.none()
              const revoked = yield* store.isRevoked(signed.capability.id).pipe(Effect.orElseSucceed(() => true))
              if (revoked) return Option.none()
              const row = cached.get(resource)
              const host = yield* store.hostRecord(resource)

              const cachedTitle = row === undefined ? Option.none<string>() : Option.map(decodeCachedTitle(row.thread), each => each.title)
              const answer: (typeof remoteThreadsCached.output.Type)[number] = {
                resource,
                title: Option.getOrElse(cachedTitle, () => resource),
                owner: parsed.owner,
                fetchedAt: row?.fetchedAt ?? options.at,
                run: row?.run ?? null,
                team: row?.team ?? null,
              }
              // A host record is a did to name, never an address to dial: the peer client resolves the url itself.
              return Option.some(host === undefined ? answer : { ...answer, host: host.record.installation })
            }),
          ).pipe(Effect.map(answers => answers.flatMap(Option.toArray)))
        })

      return [
        whenLoaded(exposeTools({ name: 'federation-catalog', defaults: true, entries: catalogRows })),
        contribute(identitiesEnsure).impl({
          name: 'store',
          strength: 'default',
          run: input => Effect.map(store.identity(`participant:${input.name}`), identity => ({ did: identity.did })),
        }),

        contribute(installationInfo).impl({
          name: 'local',
          strength: 'default',
          run: () => Effect.succeed({ did: self.did, url: local.url }),
        }),

        contribute(capabilitiesList).impl({
          name: 'store',
          strength: 'default',
          run: () =>
            Effect.gen(function* () {
              const held = yield* store.heldCapabilities()
              return yield* Effect.forEach(held, signed =>
                Effect.map(store.hostRecord(signed.capability.resource), host => ({
                  resource: signed.capability.resource,
                  operations: signed.capability.operations,
                  expiresAt: signed.capability.expiresAt,
                  host: host?.record.url ?? local.url,
                })),
              )
            }),
        }),

        // A shared agent works for a thread another installation records: that record's folder is a path on its machine, so
        // the tools here use this installation's own folder, which its owner shared the agent from. The caller never picks
        // it: the thread and any project in the scope are dropped. A workspace recorded here for the thread still wins, a
        // thread this installation hosts is refused like any other without a folder, and so is a peer's own direct call.
        contributeEach({
          select: operation => operation.id === 'workspace.root',
          build: () => ({
            phase: 'around',
            name: 'remote-thread-root',
            band: 'innermost',
            wrap: next => input => {
              const run = next(input)
              if (!Effect.isEffect(run)) return run
              return run.pipe(
                Effect.catchDefect(defect =>
                  Effect.gen(function* () {
                    const invocation = yield* CurrentInvocation
                    const { thread } = invocation.scope
                    if (thread === undefined || !Predicate.isTagged(defect, 'WorkspaceRootMissing')) return yield* Effect.die(defect)
                    if ((yield* routeOf(thread).pipe(Effect.orDie)) !== 'remote') return yield* Effect.die(defect)
                    const own = next(input)
                    return yield* Effect.isEffect(own) ? own.pipe(withInvocation({ ...invocation, scope: {} })) : Effect.die(defect)
                  }),
                ),
              )
            },
          }),
        }),

        // Secret sharing's machine picker, selected by id so federation never depends on it: every installation that
        // shared something here is a peer known by key, named by the host it publishes. Reachability is not probed.
        contributeEach({
          select: operation => operation.id === 'secrets.machines',
          build: () => ({
            phase: 'finalize',
            name: 'federation-other installations',
            map: (machines: ReadonlyArray<unknown>) =>
              Effect.gen(function* () {
                const held = yield* store.heldCapabilities()
                const byOwner = new Map<string, string>()
                for (const signed of held) {
                  const owner = ResourceIds.ownerOf(signed.capability.resource)
                  if (owner !== undefined && owner !== self.did && !byOwner.has(owner)) byOwner.set(owner, signed.capability.resource)
                }
                const peers = yield* Effect.forEach([...byOwner], ([did, resource]) =>
                  Effect.map(store.hostRecord(resource), host => ({
                    id: did,
                    name: URL.parse(host?.record.url ?? '')?.host ?? `…${did.slice(-8)}`,
                    kind: 'peer',
                    online: null,
                  })),
                )

                return [...machines, ...peers]
              }).pipe(Effect.orElseSucceed(() => machines)),
          }),
        }),

        // The threads this installation already holds: readable with the owner unreachable, and never a refresh.
        contribute(remoteThreadsCached).impl({
          name: 'cache',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              if (options.remoteThreads?.enabled === false) return []
              const invocation = yield* CurrentInvocation
              const signer = yield* PeerClient.resolveSigner(deps, invocation.participant)
              if (signer === undefined) return []
              const at = yield* now
              if (input.probeTargets === true) return yield* probeTargetsOf({ grantee: signer.key.did, at })
              const held = new Set(
                (yield* store.heldCapabilities())
                  .filter(
                    capacity =>
                      capacity.capability.grantee === signer.key.did &&
                      capacity.capability.operations.includes('messages.list') &&
                      capacity.capability.expiresAt > at,
                  )
                  .map(capacity => capacity.capability.resource),
              )
              // Only this caller's grantee: a cached row naming a resource its key does not hold stays invisible.
              const rows = yield* store.remoteThreads(signer.key.did)
              return yield* Effect.forEach(rows, row =>
                Effect.gen(function* () {
                  const parsed = ResourceIds.parse(row.resource)
                  if (parsed === undefined) return Option.none<(typeof remoteThreadsCached.output.Type)[number]>()
                  const answer = { resource: row.resource, owner: parsed.owner, fetchedAt: row.fetchedAt, run: row.run, team: row.team }
                  // A row a feed listed answers under the team it names; a shared thread still needs the caller's grant.
                  if (row.team !== null) {
                    if (input.team !== undefined && input.team !== row.team) return Option.none()
                    const title = decodeCachedTitle(row.thread)
                    return Option.map(title, each => ({ ...answer, title: each.title }))
                  }
                  if (!held.has(row.resource)) return Option.none()
                  // A cached row that no longer decodes is left out, never the whole answer.
                  const thread = yield* Effect.option(decodeThread(row.thread))

                  return Option.map(thread, each => ({ ...answer, title: each.title }))
                }),
              ).pipe(Effect.map(decoded => decoded.flatMap(Option.toArray)))
            }),
        }),

        // What a feed just listed, stored so a status screen reads one cache instead of asking every teammate again.
        contribute(remoteThreadsRecord).impl({
          name: 'cache',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const signer = yield* PeerClient.resolveSigner(deps, invocation.participant)
              if (signer === undefined) return { recorded: 0 }
              const recorded = yield* store.recordFeedRows({
                grantee: signer.key.did,
                team: input.team,
                rows: input.rows,
                fetchedAt: yield* now,
              })

              return { recorded }
            }),
        }),

        contribute(threadsCreate).finalize({
          name: 'sign-host-record',
          band: 'default',
          map: output =>
            Effect.gen(function* () {
              if (output.temporary === true) return output
              const record: HostRecord = {
                resource: ResourceIds.of({ owner: self.did, thread: output.id }),
                installation: self.did,
                url: local.url,
                version: 1,
                issuedAt: yield* now,
              }
              const signed = yield* signHostRecord(record)
              yield* store.saveHostRecord(signed).pipe(Effect.mapError(asThreadsFailure))

              return output
            }),
        }),

        contribute(resourcesResolve).impl({
          name: 'store',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const known = yield* store.hostRecord(input.resource)
              if (known !== undefined)
                return (known.record.installation === self.did ? { _tag: 'Local' as const } : { _tag: 'Remote' as const, host: known }) satisfies HostLocation
              const parsed = ResourceIds.parse(input.resource)
              if (parsed !== undefined && parsed.owner === self.did) {
                if (yield* storesThread(parsed.thread)) return { _tag: 'Local' as const } satisfies HostLocation
              }
              return yield* new UnknownResource({
                resource: input.resource,
                reason: 'no owner-signed host record is known for this resource',
                hint: 'ask its owner for an invitation and accept it here first',
              })
            }),
        }),

        contribute(resourcesAnnounce).impl({
          name: 'verify',
          strength: 'default',
          run: signed => Records.announceHostRecord({ identities, store, signed }),
        }),

        contribute(capabilitiesGrant).impl({
          name: 'sign',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* Records.requireOwner({ resource: input.resource, did: self.did })
              const host = yield* ensureHostRecord(input.resource)
              const capability: Capability = {
                id: yield* random.uuidV4(),
                resource: input.resource,
                issuer: self.did,
                grantee: input.grantee,
                operations: input.operations,
                expiresAt: (yield* now) + input.ttlMs,
              }

              return {
                capability: { capability, signature: yield* self.sign(capability) },
                host,
              } satisfies Invitation
            }),
        }),

        contribute(capabilitiesAccept).impl({
          name: 'verify',
          strength: 'default',
          run: invitation =>
            Effect.gen(function* () {
              const capability = invitation.capability.capability
              const [operation] = capability.operations
              if (operation === undefined) {
                return yield* new InvalidRecord({
                  reason: 'the capability lists no operations',
                  hint: 'ask the owner for a new invitation naming messages.send, messages.list or messages.watch',
                })
              }
              const denial = yield* Records.capabilityDenial({
                identities,
                signed: invitation.capability,
                resource: capability.resource,
                grantee: capability.grantee,
                operation,
                now: yield* now,
              })
              if (denial !== undefined) {
                return yield* new InvalidRecord({
                  reason: denial,
                  hint: 'ask the owner for a fresh invitation, then accept it before using the resource',
                })
              }
              if (invitation.host.record.resource !== capability.resource) {
                return yield* new InvalidRecord({
                  reason: 'the invitation host record names another resource',
                  hint: 'ask the owner for the invitation again; the host record and the capability must name the same resource',
                })
              }
              const holder = yield* store.identityByDid(capability.grantee)
              if (holder === undefined) {
                return yield* new InvalidRecord({
                  reason: `this installation holds no key for ${capability.grantee}`,
                  hint: "the invitation must be accepted on the installation that holds the grantee's key; create the participant here or have it accept there",
                })
              }
              yield* Records.announceHostRecord({ identities, store, signed: invitation.host })
              yield* store.holdCapability(invitation.capability)
            }),
        }),

        contribute(capabilitiesRevoke).impl({
          name: 'local',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* Records.requireOwner({ resource: input.resource, did: self.did })
              yield* store.revoke({ resource: input.resource, capabilityId: input.capabilityId })
              const host = yield* store.hostRecord(input.resource)
              if (host === undefined || host.record.installation === self.did) return
              const revocation: Revocation = {
                resource: input.resource,
                capabilityId: input.capabilityId,
                revokedAt: yield* now,
              }
              const signed: SignedRevocation = { revocation, signature: yield* self.sign(revocation) }
              yield* pushRevocation({ host: host.record, signed })
            }),
        }),

        contribute(revocationsAccept).impl({
          name: 'verify',
          strength: 'default',
          run: signed =>
            Effect.gen(function* () {
              const revocation = signed.revocation
              const owner = ResourceIds.ownerOf(revocation.resource)
              if (owner === undefined || !(yield* identities.verify({ did: owner, payload: revocation, signature: signed.signature }))) {
                return yield* new InvalidRecord({
                  reason: 'the revocation is not signed by the resource owner',
                  hint: 'only the owner can revoke a capability; ask the owner to send it again',
                })
              }
              yield* store.revoke({ resource: revocation.resource, capabilityId: revocation.capabilityId })
            }),
        }),

        contribute(hostingExport).impl({
          name: 'handoff',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              yield* Records.requireOwner({ resource: input.resource, did: self.did })
              if (input.to.installation === self.did) {
                return yield* new InvalidRecord({
                  reason: 'the thread already lives on this installation',
                  hint: 'choose another installation as the new host',
                })
              }
              const parsed = ResourceIds.parse(input.resource)
              if (parsed === undefined) {
                return yield* new UnknownResource({
                  resource: input.resource,
                  reason: 'the resource id is malformed',
                  hint: 'use an owner-keyed id of the form notre://<owner key>/thread/<thread id>',
                })
              }
              const exported = yield* exportThread(parsed.thread)
              const current = yield* store.hostRecord(input.resource)
              if (exported === undefined) {
                return yield* new UnknownResource({
                  resource: input.resource,
                  reason: 'this installation does not store the thread, so it cannot export it',
                  hint: 'export from the installation that currently hosts the thread',
                })
              }
              // A fence already naming the target is a move whose push had no clear answer: the retry resends that record.
              const resend = current !== undefined && current.record.installation === input.to.installation
              if (current !== undefined && current.record.installation !== self.did && !resend) {
                return yield* new UnknownResource({
                  resource: input.resource,
                  reason: 'this installation is no longer the host of the thread',
                  hint: 'export from the installation that currently hosts it',
                })
              }
              const lift = current === undefined ? store.clearHostRecord(input.resource) : store.saveHostRecord(current)
              // Fence before the snapshot: from then on peer calls route to the new host, so no write lands here unshipped.
              const host =
                input.confirm !== true
                  ? undefined
                  : resend && current !== undefined
                    ? current
                    : yield* Effect.gen(function* () {
                        const signedRecord = yield* signHostRecord({
                          resource: input.resource,
                          installation: input.to.installation,
                          url: input.to.url,
                          version: (current?.record.version ?? 0) + 1,
                          issuedAt: yield* now,
                        })
                        yield* store.saveHostRecord(signedRecord)

                        return signedRecord
                      })
              const liftUnlessResend = resend ? Effect.void : lift
              const prepared = yield* Effect.gen(function* () {
                const { thread, messages } = exported
                const revoked = yield* store.revokedFor(input.resource)
                const carried = yield* ThreadCarry.collect({ thread: parsed.thread, messages })
                const invocation = yield* CurrentInvocation
                const known = yield* knownOnTarget({
                  url: input.to.url,
                  settings: carried.settings.map(setting => setting.key),
                  correlationId: invocation.correlationId,
                })
                const split = partitionSettings(carried.settings, known)
                const shipped =
                  input.unredacted === true
                    ? { messages, settings: split.moving, redacted: [] }
                    : ThreadCarry.redact({ redactor, messages, settings: split.moving })
                const unknownHint =
                  split.unknown.length === 0
                    ? ''
                    : ` ${split.unknown.length} thread setting(s) won't move: unknown on target (its plugin is missing or older) — ${split.unknown.join(', ')}.`
                const redactedValues = shipped.redacted.reduce((sum, each) => sum + each.values, 0)
                const redactionHint =
                  input.unredacted === true
                    ? ' Redaction is off for this move: messages and thread settings leave as stored.'
                    : redactedValues === 0
                      ? ''
                      : ` ${redactedValues} value(s) will be redacted (${shipped.redacted.map(each => `${each.rule} ×${each.values}`).join(', ')}); pass unredacted: true (--unredacted) only if the person asked to move them as stored.`
                if (host === undefined)
                  return {
                    _tag: 'Preview',
                    resource: input.resource,
                    to: input.to,
                    messages: messages.length,
                    attachments: carried.attachments.length,
                    attachmentBytes: carried.attachmentBytes,
                    settings: split.moving.length,
                    credentialSettings: carried.credentialSettings,
                    unknownSettings: split.unknown,
                    redacted: shipped.redacted,
                    revokedCapabilities: revoked.length,
                    hint: `Nothing moved yet. Call hosting.export again with confirm: true (notre hosting export … --yes) to move the thread.${unknownHint}${redactionHint}`,
                  } satisfies ExportPreview
                const bundle: ThreadBundle = {
                  host,
                  thread,
                  messages: shipped.messages,
                  attachments: carried.attachments,
                  settings: shipped.settings,
                  revoked,
                }

                return { _tag: 'Ready' as const, split, shipped, signed: { bundle, signature: yield* self.sign(bundle) } satisfies SignedBundle }
              }).pipe(Effect.tapError(() => (host === undefined ? Effect.void : liftUnlessResend)))
              if (prepared._tag === 'Preview') return prepared
              const { split, shipped, signed } = prepared
              yield* pushBundle({ host: signed.bundle.host.record, signed }).pipe(
                // A refusal means the new host did not take over: lift the fence. A lost answer may hide a commit, so the fence
                // stays and the caller retries the same move.
                Effect.tapError(error => (error._tag === 'HostUnreachable' ? Effect.void : liftUnlessResend)),
              )
              yield* PubSub.publish(events.moved, signed.bundle.host)

              return {
                _tag: 'Exported',
                bundle: signed.bundle,
                signature: signed.signature,
                unknownSettings: split.unknown,
                redacted: shipped.redacted,
              } satisfies ExportDone
            }),
        }),

        contribute(hostingImport).impl({
          name: 'adopt',
          strength: 'default',
          run: signed =>
            Effect.gen(function* () {
              const record = yield* Records.verifyHostRecord(identities, signed.bundle.host)
              const owner = ResourceIds.ownerOf(record.resource)
              if (owner === undefined || !(yield* identities.verify({ did: owner, payload: signed.bundle, signature: signed.signature }))) {
                return yield* new InvalidRecord({
                  reason: 'the bundle is not signed by the resource owner',
                  hint: 'remove it and export again from the current host, which holds the owner-signed bundle',
                })
              }
              if (record.installation !== self.did) {
                return yield* new InvalidRecord({
                  reason: 'the bundle hands the thread to another installation',
                  hint: 'this installation is not the redirect target; push the bundle to the installation named in its host record',
                })
              }
              const parsed = ResourceIds.parse(record.resource)
              if (parsed === undefined || parsed.thread !== signed.bundle.thread.id) {
                return yield* new InvalidRecord({
                  reason: 'the bundle thread does not match the resource id it claims',
                  hint: 'the bundle is inconsistent; remove it and export again from the current host',
                })
              }
              const knownOwner = owner === self.did || (yield* store.heldCapabilities()).some(held => held.capability.issuer === owner)
              if (!knownOwner) {
                return yield* new InvalidRecord({
                  reason: 'the bundle owner is not a peer this installation knows',
                  hint: 'a thread moves here only from an owner this installation accepted an invitation from; accept one of its invitations, then move the thread again',
                })
              }
              const known = yield* store.hostRecord(record.resource)
              if (known !== undefined && known.record.version > record.version) {
                return yield* new InvalidRecord({
                  reason: `a newer host record (version ${known.record.version}) already exists`,
                  hint: 'the owner signed a newer redirect; apply that one instead',
                })
              }
              if (known !== undefined && known.record.version === record.version && known.signature !== signed.bundle.host.signature) {
                return yield* new InvalidRecord({
                  reason: `conflicting host records at version ${record.version}`,
                  hint: 'ask the owner to sign a newer redirect, then retry',
                })
              }
              // Replaying the bundle that made this installation the host must not roll the thread back to that snapshot.
              if (known !== undefined && known.record.version === record.version && known.record.installation === self.did) return
              if (yield* storesThread(signed.bundle.thread.id)) {
                return yield* new InvalidRecord({
                  reason: 'this installation already stores the thread',
                  hint: 'a move adopts a thread only on an installation that does not store it; move it to another installation',
                })
              }
              // Attachments and settings first: a thread whose rows landed must never reference content that did not.
              yield* ThreadCarry.restore({ thread: signed.bundle.thread.id, attachments: signed.bundle.attachments, settings: signed.bundle.settings })
              const document: ThreadExport = {
                format: threadExportFormat,
                version: 1,
                exportedAt: yield* now,
                thread: signed.bundle.thread,
                messages: signed.bundle.messages,
              }
              yield* Effect.flatMap(Kernel, kernel => kernel.invoke(threadsAdopt, { document })).pipe(
                Effect.mapError(threadsFailure('adopting the moved thread')),
              )
              yield* store.saveHostRecord(signed.bundle.host)
              yield* Effect.forEach(signed.bundle.revoked, capabilityId => store.revoke({ resource: record.resource, capabilityId }), {
                discard: true,
                concurrency: 1,
              })
            }),
        }),

        contribute(threadsGet).impl({
          name: 'route',
          strength: 'normal',
          run: (input, previous) =>
            Effect.gen(function* () {
              const parsed = ResourceIds.parse(input.thread)
              const route = yield* routeOf(input.thread)
              const local = (thread: string) =>
                Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next({ thread }),
                })
              if (route === 'other installation-only' && (yield* peerRoute(input.thread)) === 'refused') {
                return yield* new ThreadNotFound({
                  thread: input.thread,
                  hint: 'the thread moved; retry so the other installation follows the owner-signed redirect itself',
                })
              }
              if (route !== 'remote') {
                const thread = yield* local(parsed === undefined ? input.thread : parsed.thread)
                return parsed === undefined ? thread : { ...thread, id: input.thread }
              }
              const invocation = yield* CurrentInvocation
              const json = yield* PeerClient.call(deps, {
                resource: input.thread,
                operation: threadsGet.id,
                input: { thread: input.thread },
                participant: invocation.participant,
                correlationId: invocation.correlationId,
                timeoutMs: peerTimeoutMs,
              }).pipe(
                Effect.catchTag('UnknownResource', error => Effect.fail(new ThreadNotFound({ thread: input.thread, hint: error.hint }))),
                Effect.catchTag(['HostUnreachable', 'InvalidRecord', 'FederationStorageFailure', 'PeerCallFailed'], error =>
                  Effect.fail(
                    new ThreadsStorageFailure({
                      // Name the address the owner-signed record carried: the one fact a person needs to fix a dead host.
                      message: `reading the remote thread failed: ${error._tag}${'url' in error ? ` at ${error.url}` : ''}`,
                      hint: 'hint' in error ? error.hint : 'retry',
                    }),
                  ),
                ),
              )
              const thread = yield* decodeThread(json).pipe(
                Effect.mapError(
                  error =>
                    new ThreadsStorageFailure({
                      message: `the host answered threads.get with an unreadable thread: ${error.message}`,
                      hint: 'update the lagging installation',
                    }),
                ),
              )

              // The project is the owner's; tools here run in this installation's own workspace.
              return { ...thread, id: input.thread, project: null }
            }),
        }),

        contribute(threadsList).finalize({
          name: 'remote-threads',
          band: 'outermost',
          map: (output, input) =>
            Effect.gen(function* () {
              // A project filter is a local one: a remote thread carries no project of this installation's.
              if (
                options.remoteThreads?.enabled === false ||
                input.project !== undefined ||
                input.projects !== undefined ||
                input.parent !== undefined ||
                input.localOnly === true
              )
                return output
              if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return output
              const invocation = yield* CurrentInvocation
              const remote = startedByShared(yield* remoteThreadsFor(invocation.participant), input.startedBy)

              if (remote.length === 0) return output
              return ThreadPages.merge({
                local: output,
                remote,
                limit: input.limit ?? defaultThreadPageSize,
                cursor: input.cursor,
                includeArchived: input.includeArchived === true,
              })
            }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('remote threads left out of threads.list', { cause }), output))),
        }),

        contribute(threadsCounts).finalize({
          name: 'remote-threads',
          band: 'outermost',
          map: (output, input) =>
            Effect.gen(function* () {
              if (input.project !== undefined || input.localOnly === true) return output
              if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return output
              const threads = startedByShared(yield* countedShares((yield* CurrentInvocation).participant), input.startedBy)
              if (threads.length === 0) return output
              const kernel = yield* Kernel
              // The reader's own marks and runs on them, as the list's rows read them.
              const pages = yield* Effect.forEach(Array.chunksOf(threads, 100), chunk =>
                kernel.invoke(threadsFacts, { threads: chunk.map(thread => thread.id) }),
              )
              const shared = ThreadTally.ofShared({
                threads,
                facts: pages.flatMap(page => page.facts),
                open: input.open ?? [],
                now: yield* now,
                settleAfter: output.settleAfter,
                waitingAfter: output.waitingAfter,
              })

              return ThreadTally.merge(output, [{ name: 'Shared with you', counts: shared }])
            }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('remote threads left out of threads.counts', { cause }), output))),
        }),

        // The list's watch re-reads the owners at the cache's cadence; a shared row that came, moved or left is counted then.
        contribute(threadsCountsChanges).around({
          name: 'remote-threads',
          wrap: next => input =>
            Stream.unwrap(
              Effect.map(CurrentInvocation, invocation =>
                Stream.merge(
                  next(input),
                  Stream.fromSchedule(Schedule.spaced(Math.max(options.remoteThreads?.ttlMs ?? 30_000, remoteWatchFloorMs))).pipe(
                    Stream.mapEffect(() => Effect.map(countedShares(invocation.participant), threads => SharedThread.digest(rowsOf(threads)))),
                    Stream.changes,
                    Stream.as({}),
                  ),
                  { haltStrategy: 'left' },
                ),
              ),
            ),
        }),

        contribute(threadsSearch).finalize({
          name: 'remote-threads',
          band: 'outermost',
          map: (output, input) =>
            Effect.gen(function* () {
              // A project filter is a local one: a remote thread carries no project of this installation's.
              if (options.remoteThreads?.enabled === false || input.project !== undefined || input.thread !== undefined) return output
              if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return output
              const invocation = yield* CurrentInvocation
              const remote = yield* remoteSearchHits(invocation.participant, {
                query: input.query,
                includeArchived: input.includeArchived === true,
                startedBy: input.startedBy,
              })

              if (remote.length === 0) return output
              const known = new Set(output.hits.map(hit => hit.thread.id))
              const hits = [...output.hits, ...remote.filter(hit => !known.has(hit.thread.id))]
              return { ...output, hits: hits.slice(0, input.limit ?? defaultSearchLimit) }
            }).pipe(Effect.catchCause(cause => Effect.as(Effect.logWarning('remote threads left out of threads.search', { cause }), output))),
        }),

        contribute(threadsWatch).around({
          name: 'remote-threads',
          band: 'outermost',
          wrap: next => input =>
            Stream.unwrap(
              Effect.gen(function* () {
                if (options.remoteThreads?.enabled === false || input.project !== undefined || input.localOnly === true) return next(input)
                if (Option.isSome(yield* Effect.serviceOption(FederatedRequest))) return next(input)
                const invocation = yield* CurrentInvocation
                const includeArchived = input.includeArchived === true
                if (input.since === undefined) return watchSharedThreads(next(input), invocation.participant, includeArchived, undefined)
                // A cursor from before this wrapper stamped one names the local position and no shared row.
                const since = Option.getOrElse(decodeSharedCursor(input.since), () => ({ local: input.since, shared: SharedThread.digest(new Map()) }))
                const shared = rowsOf(yield* heldSharedThreads(invocation.participant, includeArchived))
                const { since: _since, ...fresh } = input
                // A shared row changed while away is not in any history here: start over from a snapshot.
                if (SharedThread.digest(shared) !== since.shared) return watchSharedThreads(next(fresh), invocation.participant, includeArchived, undefined)

                return watchSharedThreads(next(since.local === undefined ? fresh : { ...fresh, since: since.local }), invocation.participant, includeArchived, {
                  local: since.local,
                  shared,
                })
              }),
            ),
        }),

        contribute(messagesSend).admit({ name: 'capability', guard: capabilityGuard('messages.send') }),
        contribute(messagesList).admit({ name: 'capability', guard: capabilityGuard('messages.list') }),
        contribute(messagesFind).admit({ name: 'capability', guard: capabilityGuard('messages.list') }),
        contribute(messagesWatch).admit({ name: 'capability', guard: capabilityGuard('messages.watch') }),

        contribute(messagesSend).impl({
          name: 'route',
          strength: 'normal',
          run: (input, previous) =>
            Effect.gen(function* () {
              const parsed = ResourceIds.parse(input.thread)
              const route = yield* routeOf(input.thread)
              if (route === 'other installation-only') {
                const peer = yield* peerRoute(input.thread)
                if (peer === 'refused') {
                  return yield* new ThreadNotFound({
                    thread: input.thread,
                    hint: 'the thread moved; retry so the other installation follows the owner-signed redirect itself',
                  })
                }
                const message = yield* Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next({ ...input, thread: localThread(input.thread) }),
                })
                return resourceMessage(input.thread, message)
              }
              if (route === 'local') {
                const message = yield* Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next(parsed === undefined ? input : { ...input, thread: localThread(input.thread) }),
                })
                return parsed === undefined ? message : resourceMessage(input.thread, message)
              }
              const invocation = yield* CurrentInvocation
              return yield* RemoteThreads.send(deps, { input, participant: invocation.participant, correlationId: invocation.correlationId })
            }),
        }),

        contribute(messagesList).impl({
          name: 'route',
          strength: 'normal',
          run: (input, previous) =>
            Effect.gen(function* () {
              const parsed = ResourceIds.parse(input.thread)
              const route = yield* routeOf(input.thread)
              if (route === 'other installation-only') {
                const peer = yield* peerRoute(input.thread)
                if (peer === 'refused') {
                  return yield* new ThreadNotFound({
                    thread: input.thread,
                    hint: 'the thread moved; retry so the other installation follows the owner-signed redirect itself',
                  })
                }
                const page = yield* Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next({ ...input, thread: localThread(input.thread) }),
                })
                return resourcePage(input.thread, page)
              }
              if (route === 'local') {
                const page = yield* Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next(parsed === undefined ? input : { ...input, thread: localThread(input.thread) }),
                })
                return parsed === undefined ? page : resourcePage(input.thread, page)
              }
              const invocation = yield* CurrentInvocation
              return yield* RemoteThreads.list(deps, { input, participant: invocation.participant, correlationId: invocation.correlationId })
            }),
        }),

        contribute(messagesFind).impl({
          name: 'route',
          strength: 'normal',
          run: (input, previous) =>
            Effect.gen(function* () {
              const parsed = ResourceIds.parse(input.thread)
              const route = yield* routeOf(input.thread)
              if (route === 'other installation-only' && (yield* peerRoute(input.thread)) === 'refused') {
                return yield* new ThreadNotFound({
                  thread: input.thread,
                  hint: 'the thread moved; retry so the other installation follows the owner-signed redirect itself',
                })
              }
              if (route !== 'remote') {
                return yield* Option.match(previous, {
                  onNone: () => Effect.fail(requiresThreads()),
                  onSome: next => next(parsed === undefined ? input : { ...input, thread: localThread(input.thread) }),
                })
              }
              const invocation = yield* CurrentInvocation
              return yield* RemoteThreads.find(deps, { input, participant: invocation.participant, correlationId: invocation.correlationId })
            }),
        }),

        contribute(messagesWatch).impl({
          name: 'route',
          strength: 'normal',
          run: (input, previous) => {
            const localWatch = (thread: string): Stream.Stream<MessagesEvent, ThreadNotFound | ThreadsStorageFailure | InvokeError, Kernel> =>
              Option.match(previous, {
                onNone: () => Stream.fail(requiresThreads()),
                onSome: next => next({ ...input, thread }),
              })
            return Stream.unwrap(
              Effect.gen(function* () {
                const parsed = ResourceIds.parse(input.thread)
                const route = yield* routeOf(input.thread)
                if (route === 'other installation-only') {
                  const peer = yield* peerRoute(input.thread)
                  if (peer === 'refused') {
                    return Stream.fail(
                      new ThreadNotFound({
                        thread: input.thread,
                        hint: 'the thread moved; retry so the other installation follows the owner-signed redirect itself',
                      }),
                    )
                  }
                  return localWatch(localThread(input.thread)).pipe(Stream.map(event => resourceEvent(input.thread, event)))
                }
                if (route === 'local') {
                  const stream = localWatch(parsed === undefined ? input.thread : localThread(input.thread))
                  return parsed === undefined ? stream : stream.pipe(Stream.map(event => resourceEvent(input.thread, event)))
                }
                const invocation = yield* CurrentInvocation

                return RemoteThreads.watch(deps, { input, participant: invocation.participant, correlationId: invocation.correlationId })
              }),
            )
          },
        }),

        contribute(peersAsk).impl({
          name: 'signed-installation',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const invocation = yield* CurrentInvocation
              const answer = yield* PeerClient.ask(deps, {
                url: input.url,
                operation: input.operation,
                input: input.input,
                participant: { id: self.did, kind: 'human' },
                correlationId: invocation.correlationId,
                timeoutMs: peerTimeoutMs,
              })

              return answer.answer
            }),
        }),

        contribute(hostingProbe).impl({
          name: 'config-keys',
          strength: 'default',
          run: input =>
            Effect.gen(function* () {
              const kernel = yield* Kernel
              const raw = yield* Effect.option(kernel.invokeEncoded('config.schema', {}))

              const keys = Option.match(raw, {
                onNone: () => new Set<string>(),
                onSome: value =>
                  Option.match(Schema.decodeUnknownOption(Schema.Json)(value), {
                    onNone: () => new Set<string>(),
                    onSome: json => keysOf(json),
                  }),
              })
              return { known: input.settings.filter(setting => keys.has(setting)), unknown: input.settings.filter(setting => !keys.has(setting)) }
            }),
        }),

        ...sharingContributions({ self, store, deps, identities, redactor, fs, path }).map(contribution =>
          // `runs.body` / `runs.kinds` exist only when the runs plugin is loaded; without it federation.spread reports that.
          contribution.operationId.startsWith('runs.') ? whenLoaded(contribution) : contribution,
        ),
        // Runs, approvals, steering, agent events and the composer draft of a shared thread: only for the operations
        // actually loaded here (the draft routes select by id).
        ...threadRoutes.contributions.map(whenLoaded),
        ...threadRoutes.drafts,
        ...threadRoutes.presence,
        ...threadRoutes.marks,
        ...threadRoutes.agents.map(whenLoaded),
        ...threadRoutes.agentsById,
        // A person's own peer key, read back from a thread another installation hosts, names that person here (M54).
        ownSignerProfiles(store),
        // Exposure marks apply only when the mcp plugin (tools.exposed) is loaded.
        ...[exposeTools({ name: 'federation', entries: federationExposures })].map(whenLoaded),
      ]
    }),
  })

/** Federation with the default options: redaction on with the built-in rules. */
export const federationPlugin = makeFederationPlugin()
