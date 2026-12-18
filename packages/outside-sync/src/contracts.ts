import { Schema } from 'effect'

/**
 * The data the sync engine reasons about (packages/outside-sync/README.md). Domain-free: a consumer maps
 * its own state to entities with field values, declares who owns each field, and runs the engine through its own kernel
 * operations; this package schedules nothing and calls no remote by itself.
 */

/**
 * Who may change a field: `local` pushes, `remote` applies, `create` is sent once with the create and then belongs to
 * the remote (applied, never pushed or proposed), `ignored` is never compared. Declared per field, explicitly.
 */
const Owner = Schema.Literals(['local', 'remote', 'create', 'ignored'])
export const Ownership = Schema.Record(Schema.String, Owner)
export type Ownership = typeof Ownership.Type

export const Fields = Schema.Record(Schema.String, Schema.Json)
export type Fields = typeof Fields.Type

/** An entity as the local side holds it at the scanned commit; `id` is stable across edits and moves. */
export const LocalEntity = Schema.Struct({ id: Schema.String, fields: Fields })
export type LocalEntity = typeof LocalEntity.Type

/** An entity as the remote returned it; `version` is the remote's change marker (`updatedAt`, an ETag). */
export const RemoteEntity = Schema.Struct({ remoteId: Schema.String, version: Schema.String, fields: Fields })
export type RemoteEntity = typeof RemoteEntity.Type

/**
 * What both sides last agreed on for one entity. `base` holds the agreed VALUE of every compared field (a hash could
 * only say that something moved, not what to propose); it is null until the first agreement.
 */
export const Link = Schema.Struct({
  localId: Schema.String,
  remoteId: Schema.NullOr(Schema.String),
  remoteVersion: Schema.NullOr(Schema.String),
  base: Schema.NullOr(Fields),
  archived: Schema.Boolean,
  /**
   * False for a link a person attached to an existing remote entity: its values are adopted as the base and its
   * differences listed, but nothing is pushed or archived until a person promotes it. Entities the engine created are
   * promoted from the start.
   */
  promoted: Schema.Boolean,
})
export type Link = typeof Link.Type

const IntentOp = Schema.Literals(['create', 'update', 'archive'])

/**
 * One logical remote write, frozen when it was enqueued: a run activity named after its generation sends `patch`
 * exactly, and confirms it with that generation. `pending` waits to be sent, `done` was confirmed, `cancelled` is no
 * longer wanted (a create planned again later reuses it, with its client id).
 */
const IntentState = Schema.Literals(['pending', 'done', 'cancelled'])

export const Intent = Schema.Struct({
  id: Schema.String,
  localId: Schema.String,
  op: IntentOp,
  remoteId: Schema.NullOr(Schema.String),
  patch: Fields,
  expectedBase: Fields,
  /** Generated at enqueue; a create sends it as the client id where the remote accepts one, so a lost answer is read back. */
  idempotencyKey: Schema.String,
  state: IntentState,
  /** Bumped each time a newer scan replaces the patch: the run activity that sends it is named after it. */
  generation: Schema.Int,
  lastError: Schema.NullOr(Schema.String),
})
export type Intent = typeof Intent.Type

/**
 * A remote edit to a local-owned field, waiting for a person. One per (entity, field) while open: a newer remote edit
 * updates it in place. `accepted` waits until a scanned commit holds the value, then becomes `applied`.
 */
const ProposalState = Schema.Literals(['open', 'accepted', 'applied', 'rejected', 'withdrawn'])

export const Proposal = Schema.Struct({
  id: Schema.String,
  localId: Schema.String,
  remoteId: Schema.String,
  field: Schema.String,
  from: Schema.Json,
  to: Schema.Json,
  remoteVersion: Schema.String,
  state: ProposalState,
  generation: Schema.Int,
  decidedBy: Schema.NullOr(Schema.String),
})
export type Proposal = typeof Proposal.Type

/** What the remote answered for a confirmed write: becomes the base, so its echo on the next pull plans nothing. */
export const Written = Schema.Struct({ remoteId: Schema.String, version: Schema.String, fields: Fields })
export type Written = typeof Written.Type

/**
 * What one reconcile decided, before anything is written: the dry-run of a sync. `settles` advance the base where both
 * sides already agree, `adopts` take an existing remote entity's values as the base on first link (differences listed,
 * nothing pushed or proposed), `withdrawals` close proposals whose remote edit was undone.
 */
export const Plan = Schema.Struct({
  creates: Schema.Array(Schema.Struct({ localId: Schema.String, patch: Fields })),
  updates: Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String, patch: Fields, expectedBase: Fields })),
  archives: Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String })),
  applies: Schema.Array(Schema.Struct({ localId: Schema.String, fields: Fields })),
  proposals: Schema.Array(
    Schema.Struct({ localId: Schema.String, remoteId: Schema.String, field: Schema.String, from: Schema.Json, to: Schema.Json, remoteVersion: Schema.String }),
  ),
  settles: Schema.Array(Schema.Struct({ localId: Schema.String, fields: Fields })),
  adopts: Schema.Array(
    Schema.Struct({ localId: Schema.String, remoteId: Schema.String, base: Fields, version: Schema.String, differences: Schema.Array(Schema.String) }),
  ),
  withdrawals: Schema.Array(Schema.Struct({ localId: Schema.String, field: Schema.String })),
  unpromoted: Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String, differences: Schema.Array(Schema.String) })),
  /** Linked issues a complete remote read no longer holds (deleted, archived, moved out of scope): a person decides. */
  remoteMissing: Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String })),
  /** Linked entities the consumer took out of sync scope: a person decides, nothing is archived. */
  leftScope: Schema.Array(Schema.Struct({ localId: Schema.String, remoteId: Schema.String })),
})
export type Plan = typeof Plan.Type

/**
 * The adapter port. A consumer exposes each backend as its own kernel operations taking these shapes (a seam selected
 * by the backend's kind), so guards, approvals and observers see every remote call; this package never calls one.
 */
/** One page of a pull; `cursor` resumes the pass, `complete` says the pass saw everything (only then may it count absences). */
export const PullPage = Schema.Struct({ items: Schema.Array(RemoteEntity), cursor: Schema.NullOr(Schema.String), complete: Schema.Boolean })
export type PullPage = typeof PullPage.Type

/** A frozen intent as sent: a create carries `idempotencyKey` as its client id where the remote accepts one. */
export const WriteRequest = Schema.Struct({ op: IntentOp, remoteId: Schema.NullOr(Schema.String), idempotencyKey: Schema.String, patch: Fields })
export type WriteRequest = typeof WriteRequest.Type

/** The answer to a write never arrived: whether it happened is unknown, so the write is read back before anything is sent again. */
export class SyncRemoteLost extends Schema.TaggedError<SyncRemoteLost>()('SyncRemoteLost', { message: Schema.String, hint: Schema.String }) {}

/** The remote already holds an entity with this client id: a create sent twice; read it back by that id instead. */
export class SyncRemoteDuplicate extends Schema.TaggedError<SyncRemoteDuplicate>()('SyncRemoteDuplicate', {
  remoteId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class SyncStoreFailure extends Schema.TaggedError<SyncStoreFailure>()('SyncStoreFailure', { message: Schema.String, hint: Schema.String }) {}
