import { defineOperation } from '@notrecode/kernel/operation'
import { PluginNeeds } from '@notrecode/runtime-contracts/plugin-needs'
import { Schema } from 'effect'

/**
 * Portals (VISION §5.13): one local port of a thread owner's machine, reachable by everyone who may read the thread,
 * with an expiry, a revoke and an audit trail. Amp Portals parity without a central server. A portal is always
 * `127.0.0.1` on the owner's machine: a caller names a port, never a host.
 */

const Millis = Schema.Int
const Count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))

/** A local, unprivileged TCP port. Never a caller-chosen host, never a privileged port. */
const Port = Schema.Int.check(Schema.isBetween({ minimum: 1024, maximum: 65_535 }))
type Port = typeof Port.Type

/** One minute to one year: every TTL the operations accept; `portals.maxTtlSeconds` bounds the useful ones. */
const TtlSeconds = Schema.Int.check(Schema.isBetween({ minimum: 60, maximum: 31_536_000 }))

/** `expired` is derived on read (`expiresAt <= now`), so no sweeper has to run. */
export const PortalStatus = Schema.Literals(['open', 'closed', 'expired'])
export type PortalStatus = typeof PortalStatus.Type

/** What a portal carries. `owner` is the participant that opened it; `process` the name it resolved its port through. */
export const Portal = Schema.Struct({
  /** `ptl_` plus 12 base32 characters. */
  id: Schema.String,
  thread: Schema.String,
  owner: Schema.String,
  /** The local port on the owner's machine; always `127.0.0.1`. */
  port: Port,
  /** The `processes.list` name the port was resolved through, or `null` when the port was given. */
  process: Schema.NullOr(Schema.String),
  title: Schema.String,
  /** The URL a tunnel printed for this portal (`portals.publish`), `null` while it has no public link. */
  publicUrl: Schema.optionalKey(Schema.NullOr(Schema.String)),
  createdAt: Millis,
  expiresAt: Millis,
  closedAt: Schema.NullOr(Millis),
  status: PortalStatus,
})
export type Portal = typeof Portal.Type

/**
 * Where an open portal forwards now. A portal keeps its id, thread, expiry and grants; only its route moves, under the
 * worker epoch the service was restored in. The gateway forwards that epoch to the app, so a worker started for an
 * earlier move refuses a request meant for the service that is gone instead of answering it.
 */
export const PortalRoute = Schema.Struct({
  portal: Schema.String,
  /** The move epoch the target service was restored under; empty for a portal that never moved. */
  epoch: Schema.String,
  /** The owner's local port the portal forwards to now. */
  port: Port,
  /** 0 for a portal as it was opened, then one per move: a move is a compare-and-set on this number. */
  generation: Count,
  since: Millis,
})
export type PortalRoute = typeof PortalRoute.Type

/**
 * What `portals.list` shows a caller without the `manage` right: the portal and its state, never the owner's port or
 * process name (the same record, minus the two fields that reveal what runs on the owner's machine).
 */
export const PortalListed = Schema.Struct({
  ...Portal.fields,
  port: Schema.optionalKey(Port),
  process: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
export type PortalListed = typeof PortalListed.Type

/**
 * What the audit trail records: a portal opened, closed, extended, published, unpublished, found expired, connected to,
 * refused, or moved to the port a service was restored on. Its id, thread, expiry and grants stay; only its route changes.
 */
export const PortalEventKind = Schema.Literals(['opened', 'closed', 'extended', 'published', 'unpublished', 'expired', 'connected', 'refused', 'moved'])
export type PortalEventKind = typeof PortalEventKind.Type

/** How a viewer reached the owner (chunks C/E fill it; the plugin's own events leave it `null`). */
export const PortalCarrier = Schema.Literals(['lan', 'iroh-direct', 'iroh-relayed', 'relay', 'gateway'])
export type PortalCarrier = typeof PortalCarrier.Type

export const PortalEvent = Schema.Struct({
  id: Schema.Int,
  portal: Schema.String,
  thread: Schema.String,
  at: Millis,
  kind: PortalEventKind,
  /** The viewer's participant id on a connection or refusal; the caller on opened/closed/extended. */
  participant: Schema.NullOr(Schema.String),
  carrier: Schema.NullOr(PortalCarrier),
  streams: Count,
  bytesIn: Count,
  bytesOut: Count,
})
export type PortalEvent = typeof PortalEvent.Type

/**
 * Why a portal call failed, with the recovery path every refusal carries. `not-listening` is a port nobody answers on,
 * `reserved` notrecode's own server or transport port, `expired`/`closed` a dead portal, `forbidden` a missing right,
 * `members-off` a non-owner while membership is off, `invalid` a request the plugin cannot carry out (no port to
 * resolve, a TTL over the maximum).
 */
export const PortalRefusedReason = Schema.Literals(['not-listening', 'reserved', 'expired', 'closed', 'forbidden', 'members-off', 'invalid'])
export type PortalRefusedReason = typeof PortalRefusedReason.Type

export class PortalRefused extends Schema.TaggedError<PortalRefused>()('PortalRefused', {
  reason: PortalRefusedReason,
  message: Schema.String,
  hint: Schema.String,
  /** The plugin (and setting) the refusal waits on, so a client offers Enable and Set up… in place. */
  needs: Schema.optionalKey(PluginNeeds),
}) {}

/** No portal has that id (or the thread it names is not readable). */
export class PortalNotFound extends Schema.TaggedError<PortalNotFound>()('PortalNotFound', {
  id: Schema.String,
  hint: Schema.String,
}) {}

/** The row exists but the database refused or handed back something that does not decode. */
export class PortalStorageFailure extends Schema.TaggedError<PortalStorageFailure>()('PortalStorageFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** One error channel for every operation, so a carrier branches on `_tag` without guessing the subset. */
export const PortalsError = Schema.Union([PortalRefused, PortalNotFound, PortalStorageFailure])
export type PortalsError = typeof PortalsError.Type

export const portalsOpen = defineOperation({
  id: 'portals.open',
  kind: 'mutation',
  asksAs: 'makes a port of this machine reachable',
  exposure: ['ui'],
  description:
    'Open a portal: a local 127.0.0.1 port of this machine that everyone who may read the thread can reach, with an 8 hour lifetime by default. The port is probed first and refused when nothing listens on it. The agent may open one for a thread manager when a person asked. Runs only when the person asked.',
  input: Schema.Struct({
    thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)),
    /** The local port to carry. Omit it and name `process` to resolve the port from `processes.list`. */
    port: Schema.optionalKey(Port),
    /** A `processes.list` name whose exported port carries the portal (`port` wins when both are given). */
    process: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200))),
    /** The process's named port (`NOTRECODE_PORT_<NAME>`); the first one when omitted. */
    portName: Schema.optionalKey(Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(64))),
    title: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(200))),
    /** Lifetime in seconds; defaults to `portals.defaultTtlSeconds` (8 hours) and may not exceed `portals.maxTtlSeconds`. */
    ttlSeconds: Schema.optionalKey(TtlSeconds),
  }),
  output: Portal,
  error: PortalsError,
})

export const portalsClose = defineOperation({
  id: 'portals.close',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Close a portal at once for every viewer; closing a portal that is already closed changes nothing. Needs `confirm: true`. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)), confirm: Schema.Literal(true) }),
  output: Portal,
  error: PortalsError,
})

export const portalsExtend = defineOperation({
  id: 'portals.extend',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    'Push a portal’s expiry out to `ttlSeconds` from now (it never moves backwards). Past `portals.maxTtlSeconds` the call needs a person’s approval. Runs only when the person asked.',
  input: Schema.Struct({
    /** The portal id (`ptl_…`), as `portals.list` shows it. */
    portal: Schema.String.check(Schema.isMinLength(1)),
    ttlSeconds: TtlSeconds,
  }),
  output: Portal,
  error: PortalsError,
})

export const portalsList = defineOperation({
  id: 'portals.list',
  kind: 'query',
  exposure: ['ui', 'guest'],
  description:
    "A thread's portals, newest first, with their status (`open`, `closed` or `expired`). The owner's port and process name are left out for a caller without the `manage` right. Read-only.",
  input: Schema.Struct({ thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)) }),
  output: Schema.Array(PortalListed),
  error: PortalsError,
})

export const portalsTicket = defineOperation({
  id: 'portals.ticket',
  kind: 'mutation',
  exposure: ['ui', 'guest'],
  description:
    'Mint a single-use gateway ticket for one portal (valid 60 seconds) and return the `/__notre_portal/enter?t=…` URL a browser opens. Runs only when a viewer asked to open the portal in a browser.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ url: Schema.String }),
  error: PortalsError,
})

export const portalsLink = defineOperation({
  id: 'portals.link',
  kind: 'query',
  exposure: ['ui'],
  description: 'The `notre-portal:<id>` link another installation attaches to. Read-only.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ link: Schema.String }),
  error: PortalsError,
})

export const portalsPublish = defineOperation({
  id: 'portals.publish',
  kind: 'mutation',
  description:
    'Publish an open portal at a public URL by running the tunnel command `portals.publish.command` (for example `cloudflared tunnel --url {url}`); the URL is recorded on the portal and in the audit trail, and `portals.close`, expiry or `portals.unpublish` stops the tunnel. Off until that command is set. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)), confirm: Schema.Literal(true) }),
  output: Portal,
  error: PortalsError,
})

export const portalsUnpublish = defineOperation({
  id: 'portals.unpublish',
  kind: 'mutation',
  description:
    'Stop the tunnel of a published portal and remove its public URL; the portal itself stays open for its thread readers. Closing or expiring the portal stops the tunnel too. Needs `confirm: true`. Runs only when the person asked.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)), confirm: Schema.Literal(true) }),
  output: Portal,
  error: PortalsError,
})

export const portalsAudit = defineOperation({
  id: 'portals.audit',
  kind: 'query',
  exposure: ['admin'],
  description: "A thread's newest portal events (opened, closed, extended, connected, refused), at most 1000. Read-only; needs the `manage` right.",
  input: Schema.Struct({ thread: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(256)) }),
  output: Schema.Array(PortalEvent),
  error: PortalsError,
})

export const portalsConnect = defineOperation({
  id: 'portals.connect',
  kind: 'query',
  description:
    'The one access check every carrier runs as the viewer: where the portal forwards now — the port and the move epoch the service there was restored under — or a refusal when the portal is closed, expired, or the viewer may not read its thread. Internal: carriers call it, it is never a tool.',
  input: Schema.Struct({ id: Schema.String.check(Schema.isMinLength(1)) }),
  output: Schema.Struct({ port: Port, epoch: Schema.String, generation: Count }),
  error: PortalsError,
})

/** What `notre portals attach` prints once its loopback listener serves the portal, and keeps printing never: the stream lasts as long as the listener. */
export const PortalAttachEvent = Schema.Struct({
  /** The distinct origin a browser opens: `http://<id>.portal.localhost:<port>`. */
  url: Schema.String,
  /** The same listener on loopback, for curl and for Safari builds that do not resolve `*.localhost`. */
  address: Schema.String,
})
export type PortalAttachEvent = typeof PortalAttachEvent.Type

export const portalsAttach = defineOperation({
  id: 'portals.attach',
  kind: 'stream',
  description:
    'Serve one portal on this machine over the owner installation’s relay channel, at `http://<id>.portal.localhost:<port>` (and the loopback form it prints), until interrupted. Needs a `notre-portal:` link from the owner (`notre portals link <id>`) and a pairing with the owner installation. Runs only when the person asked.',
  input: Schema.Struct({
    /** The `notre-portal:…` link the owner installation printed. */
    link: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096)),
    /** The loopback port to listen on; 0 (a free port) by default. */
    port: Schema.optionalKey(Port),
  }),
  output: PortalAttachEvent,
  error: PortalsError,
})

export const portalsRoute = defineOperation({
  id: 'portals.route',
  kind: 'mutation',
  asksAs: 'points a portal at another port',
  description:
    'Point an open portal at the port a moved service answers on now, keeping its id, thread, expiry and every grant. The gateway and each carrier forward there from then on, carrying the move epoch so a worker from an earlier move refuses the request rather than answering for a service that is gone. Needs the receipt `processes.scratchRestore` answered: a route moves only to a service this installation restored and whose readiness port answered. Requires `confirm: true`. Runs only when the person asked.',
  input: Schema.Struct({
    id: Schema.String.check(Schema.isMinLength(1)),
    /** What `processes.scratchRestore` answered: the move epoch and the port that answered on it. */
    receipt: Schema.Struct({
      epoch: Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(200)),
      port: Port,
    }),
    confirm: Schema.Literal(true).annotate({ description: 'Must be true: every viewer’s next request reaches the new port.' }),
  }),
  output: PortalRoute,
  error: PortalsError,
})

export const operations = [
  portalsOpen,
  portalsClose,
  portalsExtend,
  portalsList,
  portalsTicket,
  portalsLink,
  portalsPublish,
  portalsUnpublish,
  portalsAudit,
  portalsConnect,
  portalsRoute,
  portalsAttach,
] as const
