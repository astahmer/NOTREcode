import { contribute } from '@notrecode/kernel/contribution'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Schema } from 'effect'
import { FederationStorageFailure, HostUnreachable, InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import { Did, HostUrl, ResourceId } from './resources.ts'

/** What a peer call can fail with locally: no record or key, an unreachable host, or the host's typed error. */
export const PeerError = Schema.Union([UnknownResource, HostUnreachable, InvalidRecord, FederationStorageFailure, PeerCallFailed])
export type PeerError = typeof PeerError.Type

/**
 * One operation peers may call on this installation. `resourceField` names the input field that holds the owner-keyed
 * resource id the capability must cover; without it the operation is resource-free and only the request signature
 * authorizes it (discovery). `resourceKind` is what `capabilities.grant` checks the resource against. `requires` lets a
 * read ride on another grant (`threads.get` on a `messages.list` capability).
 */
export const PeerOperation = Schema.Struct({
  operation: Schema.NonEmptyString,
  resourceKind: Schema.optionalKey(Schema.NonEmptyString),
  resourceField: Schema.optionalKey(Schema.NonEmptyString),
  requires: Schema.optionalKey(Schema.NonEmptyString),
})
export type PeerOperation = typeof PeerOperation.Type

export const peersOperations = defineOperation({
  id: 'peers.operations',
  kind: 'query',
  description:
    'The operations other installations may call here, each with the resource kind and input field its capability covers. Plugins add entries with `allowPeerOperations` (a finalize contribution); anything not listed is refused before the kernel sees it.',
  input: Schema.Struct({}),
  output: Schema.Array(PeerOperation),
})

/** Adds operations to the peer allowlist. Put the result in a plugin setup, like `exposeTools`. */
export const allowPeerOperations = (options: { readonly name: string; readonly entries: ReadonlyArray<PeerOperation> }) =>
  contribute(peersOperations).finalize({ name: `allow-${options.name}`, map: known => Effect.succeed([...known, ...options.entries]) })

export const peersCall = defineOperation({
  id: 'peers.call',
  kind: 'mutation',
  asksAs: 'calls another installation',
  description:
    'Calls an operation of another installation on the installation hosting `resource`, signed as the calling participant with the capability it holds there. Input and output are the JSON forms; outgoing input passes the redaction rules. Runs only when the person asked or a plugin acts for them.',
  input: Schema.Struct({ resource: ResourceId, operation: Schema.NonEmptyString, input: Schema.Json }),
  output: Schema.Json,
  error: PeerError,
})

export const peersWatch = defineOperation({
  id: 'peers.watch',
  kind: 'subscription',
  description: 'Streams a subscription from another installation on the installation hosting `resource`, signed as the calling participant; elements are JSON.',
  input: Schema.Struct({ resource: ResourceId, operation: Schema.NonEmptyString, input: Schema.Json }),
  output: Schema.Json,
  error: PeerError,
})

const OfferKind = Schema.String
/** One thing another installation shares with a participant here: the resource, what may be called and until when. */
export const Offer = Schema.Struct({
  resource: ResourceId,
  kind: OfferKind,
  /** The agent id, worker id or thread id inside the owner installation. */
  name: Schema.String,
  operations: Schema.Array(Schema.String),
  expiresAt: Schema.Int,
  capabilityId: Schema.String,
  /** The signed invitation, accepted as-is with `capabilities.accept`. */
  invitation: Schema.Json,
})
export type Offer = typeof Offer.Type

export const peersOffers = defineOperation({
  id: 'peers.offers',
  kind: 'query',
  description:
    'What this installation shares with the calling participant of another installation: agents, workers and threads it holds an unrevoked, unexpired grant for. Other installations reach it through `peers.discover`.',
  input: Schema.Struct({}),
  output: Schema.Array(Offer),
})

/** The run a feed row reports: its id and state, and nothing of its input or output. */
export const CachedThreadRun = Schema.Struct({ id: Schema.String, status: Schema.String })
export type CachedThreadRun = typeof CachedThreadRun.Type

/** One row this installation already holds: a shared thread, or a thread a team feed listed here. */
const CachedRemoteThread = Schema.Struct({
  resource: ResourceId,
  title: Schema.String,
  owner: Did,
  /** When the owner last answered `threads.get` for this resource here, or when the feed last listed it. */
  fetchedAt: Schema.Int,
  /** The run a teammate reported, and nothing of its input or output; `null` for a thread with no feed row. */
  run: Schema.NullOr(CachedThreadRun),
  /** The team whose feed listed the row; `null` when it came from `threads.get` instead. */
  team: Schema.NullOr(Schema.String),
  /**
   * The installation a signed host record names for the resource, when this installation holds one: a did, never a url
   * and never a credential. Only a probe target carries it, because only a target is something to dial.
   */
  host: Schema.optionalKey(Did).annotate({ description: 'The installation the resource’s newest owner-signed host record names. Probe targets only.' }),
})

/**
 * The threads this installation already knows, read from its own cache: what a caller can name while the owner is
 * unreachable, since a cached title is enough to open or cite a thread. It never refreshes — asking an owner is
 * `threads.list`'s job — and it carries titles only, never messages.
 *
 * `probeTargets` answers a different question from the same tables: what a check may dial, enumerated from the grants
 * this installation accepted rather than from what a cache happens to hold, so a thread shared here and never listed is
 * still a target. It asks no peer either, and a feed row nobody granted stays out.
 */
export const remoteThreadsCached = defineOperation({
  id: 'federation.remoteThreads.cached',
  kind: 'query',
  exposure: ['default'],
  description:
    "The threads other installations shared with the calling participant and the rows a team feed already listed, read from this installation's own cache: resource id, title, owner, when the owner last answered, the run a teammate reported and the team whose feed listed it. Never asks an owner, so it answers the same with the other installation unreachable, and it holds titles only, never messages. With `probeTargets` it answers instead the threads the calling participant holds an unexpired, unrevoked grant on — one row per thread, the ones no cache names included — which is what a check may dial; a feed row nobody granted is never one of them.",
  input: Schema.Struct({
    team: Schema.optionalKey(Schema.NonEmptyString).annotate({ description: 'Only the rows one team’s feed listed; every cached row when omitted.' }),
    probeTargets: Schema.optionalKey(Schema.Boolean).annotate({
      description:
        'Answer the threads this participant holds a live grant on instead of the cache, one row per thread, titled by a cached title or by the resource id. The team filter does not apply.',
    }),
  }),
  output: Schema.Array(CachedRemoteThread),
  error: FederationStorageFailure,
})

/**
 * Records the rows a feed just listed, so a status screen and an offline read answer with what the last feed saw without
 * asking a peer again. One team's rows replace that team's rows whole: a thread the feed no longer shows leaves the
 * cache, and a row that already holds a `threads.get` answer keeps its title, gaining only the run and the team.
 */
export const remoteThreadsRecord = defineOperation({
  id: 'federation.remoteThreads.record',
  kind: 'mutation',
  description:
    'Stores the rows one team feed listed for the calling participant: the thread, its title and the run going on there, tagged with the team. One team’s rows replace that team’s rows whole. Internal: `team.feed` calls it for the rows it just showed. Runs only when a plugin acts for the caller.',
  input: Schema.Struct({
    team: Schema.NonEmptyString,
    rows: Schema.Array(Schema.Struct({ resource: ResourceId, title: Schema.String, run: Schema.NullOr(CachedThreadRun) })),
  }),
  output: Schema.Struct({ recorded: Schema.Int }),
  error: FederationStorageFailure,
})

export const peersDiscover = defineOperation({
  id: 'peers.discover',
  kind: 'mutation',
  description:
    'Asks the installation at `url` what it shares with the calling participant (agents, workers, threads), optionally filtered by kind. `accept: true` stores every offered invitation here so it can be used at once. Runs only when the person asked.',
  input: Schema.Struct({
    url: HostUrl,
    kind: Schema.optionalKey(OfferKind),
    accept: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Struct({ installation: Did, offers: Schema.Array(Offer), accepted: Schema.Int }),
  error: PeerError,
})

/**
 * A signed resource-free call to another installation: the operation must be in its `peers.operations` allowlist and no
 * capability is involved. Signed as this installation's key, so an app-local participant can still ask. Discovery and
 * pre-move probes reach peers this way; people never need it directly.
 */
export const peersAsk = defineOperation({
  id: 'peers.ask',
  kind: 'mutation',
  description:
    'Calls a resource-free operation of another installation on the installation at `url`, signed as this installation (no capability). The host must list the operation in peers.operations; the answer is untrusted JSON the caller verifies. Internal: discovery and pre-move probes use it. Runs only when the person asked.',
  input: Schema.Struct({ url: HostUrl, operation: Schema.NonEmptyString, input: Schema.Json }),
  output: Schema.Json,
  error: PeerError,
})

/**
 * Which of the given thread-setting keys the installation at the other end knows: a setting whose plugin is missing or
 * older there is left behind by a move instead of refusing it. Resource-free and answered from the settings registry,
 * never from values; `hosting.export` asks for it before a move. Internal: peers call it, people see its effect in the
 * export preview.
 */
export const hostingProbe = defineOperation({
  id: 'hosting.probe',
  kind: 'query',
  description:
    'Which of the given thread-setting keys this installation knows, so a move can leave the rest behind instead of refusing. A calls to other installations it before a move; without the config plugin every key is unknown.',
  input: Schema.Struct({ settings: Schema.Array(Schema.NonEmptyString) }),
  output: Schema.Struct({ known: Schema.Array(Schema.String), unknown: Schema.Array(Schema.String) }),
})

/**
 * The host's gate for one peer request, after the envelope checks: the operation is allowlisted, the resource is named,
 * the capability covers it and is not revoked. Records the outcome in the share audit. Internal: the peer app calls it.
 */
export const peersAuthorize = defineOperation({
  id: 'peers.authorize',
  kind: 'mutation',
  description:
    'Authorizes one signed request from another installation against the allowlist, its capability and the revocation list, and audits the outcome. Runs only when this installation received a signed request; never on its own.',
  input: Schema.Struct({
    operation: Schema.String,
    input: Schema.Json,
    participant: Schema.String,
    capability: Schema.optionalKey(Schema.Json),
    recheck: Schema.optionalKey(Schema.Boolean),
  }),
  output: Schema.Union([Schema.TaggedStruct('Allowed', { resource: Schema.NullOr(Schema.String) }), Schema.TaggedStruct('Denied', { reason: Schema.String })]),
})

/** Applies this installation's redaction rules to a JSON value about to leave it. Internal: the peer app calls it. */
export const peersRedact = defineOperation({
  id: 'peers.redact',
  kind: 'query',
  description: "Applies this installation's redaction rules to a JSON value about to leave it.",
  input: Schema.Struct({ value: Schema.Json }),
  output: Schema.Json,
})
