import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { VersionProvider } from './version-contract.ts'
import { HarnessUpdateOutcome, HarnessUpdateTarget } from './harness-update-schema.ts'

/**
 * A target owner's permission for one other machine to ask this installation to update its CLIs. It names the recipient
 * principal, the machine it is valid on, when it expires and what it covers; revoking it stops queued work. A pair, an
 * enrollment token or a signed peer request is never a grant on its own.
 */
export const MaintenanceGrant = Schema.Struct({
  grantId: Schema.String,
  /** The installation the grant is valid on: a grant copied to another machine names the wrong one and is not valid. */
  machineId: Schema.String,
  /** The principal that may ask, as the calling installation's signed identity names it. */
  recipient: Schema.String,
  issuedAt: Schema.Number,
  expiresAt: Schema.Number,
  /** When the owner revoked it. A revoked grant never becomes valid again. */
  revokedAt: Schema.NullOr(Schema.Number),
  /** The CLIs it covers; `null` covers every provider this installation reports. */
  providers: Schema.NullOr(Schema.Array(VersionProvider)),
  note: Schema.String,
})
export type MaintenanceGrant = typeof MaintenanceGrant.Type

/** How a request stands against the grants this installation holds. `foreign` is a grant for another machine. */
export const GrantVerdict = Schema.Literals(['valid', 'missing', 'expired', 'revoked', 'foreign', 'uncovered'])
export type GrantVerdict = typeof GrantVerdict.Type

/**
 * One machine this installation may coordinate, as enrolled by its owner: a fleet worker or a paired `notre serve`. The
 * enrollment names who answers there; the grant that lets this installation ask lives on that machine, never here.
 */
export const MaintenancePeer = Schema.Struct({
  peerId: Schema.String,
  kind: Schema.Literals(['worker', 'server']),
  /** The principal this installation asks as, as the peer's channel authenticates it. */
  principal: Schema.String,
  /** The peer's own installation id, learned when it enrolled: a row naming another machine's id is not that machine. */
  machineId: Schema.String,
  /**
   * How to reach it: the address its `notre serve` listens on, and the token this installation authenticates with there as
   * a `secret:ALIAS` reference. Null when the enrollment named neither, which is a machine nothing is sent to.
   */
  endpoint: Schema.NullOr(
    Schema.Struct({
      url: Schema.String,
      tokenRef: Schema.String,
    }),
  ),
  addedAt: Schema.Number,
  note: Schema.String,
})
export type MaintenancePeer = typeof MaintenancePeer.Type

/** One machine in a fleet plan: reachable or not, granted or not, and the rows its own inventory reported. */
export const FleetMachine = Schema.Struct({
  peerId: Schema.String,
  kind: MaintenancePeer.fields.kind,
  principal: Schema.String,
  machineId: Schema.String,
  reachable: Schema.Boolean,
  grant: GrantVerdict,
  state: Schema.Literals(['ready', 'nothing-to-do', 'no-grant', 'unreachable', 'unsupported']),
  /** The plan the peer printed, which the fleet update dispatches: its own planId, never this machine's. */
  planId: Schema.NullOr(Schema.String),
  targets: Schema.Array(HarnessUpdateTarget),
  summary: Schema.Struct({ ready: Schema.Number, current: Schema.Number, manual: Schema.Number, missing: Schema.Number }),
  hint: Schema.String,
})
export type FleetMachine = typeof FleetMachine.Type

export const FleetPlan = Schema.Struct({
  planId: Schema.String,
  createdAt: Schema.Number,
  expiresAt: Schema.Number,
  /** The CLIs the person approved, kept so each dispatch asks for a plan over the same selection. */
  providers: Schema.NullOr(Schema.Array(VersionProvider)),
  /** The version the person chose, kept for the same reason; null means the registry's latest, per machine. */
  targetVersion: Schema.NullOr(Schema.String),
  machines: Schema.Array(FleetMachine),
  summary: Schema.Struct({ machines: Schema.Number, ready: Schema.Number }),
})
export type FleetPlan = typeof FleetPlan.Type

/** How one machine's update ended. `unknown-outcome` means the connection dropped mid-run: reconcile its receipt first. */
export const FleetMachineState = Schema.Literals(['updated', 'already-current', 'refused', 'unreachable', 'failed', 'unsupported', 'unknown-outcome'])
export type FleetMachineState = typeof FleetMachineState.Type

export const FleetOutcome = Schema.Struct({
  peerId: Schema.String,
  machineId: Schema.String,
  state: FleetMachineState,
  /** What the peer's own update reported, one row per CLI: the target machine's answer, not this one's guess. */
  outcomes: Schema.Array(HarnessUpdateOutcome),
  /** The durable receipt both sides keep for this dispatch, so a lost answer reconciles instead of replaying. */
  receiptId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
})
export type FleetOutcome = typeof FleetOutcome.Type

export const FleetReport = Schema.Struct({
  planId: Schema.String,
  batchId: Schema.String,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  outcomes: Schema.Array(FleetOutcome),
})
export type FleetReport = typeof FleetReport.Type

/**
 * What one machine did for one batch, kept after the process that asked is gone: the state, the peer's own plan and
 * outcome rows. A reconnect reads it instead of replaying an update that may already have run.
 */
export const MaintenanceReceipt = Schema.Struct({
  receiptId: Schema.String,
  batchId: Schema.String,
  planId: Schema.String,
  peerId: Schema.String,
  machineId: Schema.String,
  state: FleetMachineState,
  startedAt: Schema.Number,
  finishedAt: Schema.Number,
  outcomes: Schema.Array(HarnessUpdateOutcome),
})
export type MaintenanceReceipt = typeof MaintenanceReceipt.Type

/** The caller is not this installation's owner: a local process, or an owner session, may grant and revoke. */
export class MaintenanceNotOwner extends Schema.TaggedError<MaintenanceNotOwner>()('MaintenanceNotOwner', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The consent store could not be read or written; nothing was granted, revoked or dispatched. */
export class MaintenanceStoreFailure extends Schema.TaggedError<MaintenanceStoreFailure>()('MaintenanceStoreFailure', {
  message: Schema.String,
  hint: Schema.String,
}) {}

/** A remote request no grant covers: expired, revoked, for another machine, or never issued. Nothing was updated. */
export class MaintenanceRefused extends Schema.TaggedError<MaintenanceRefused>()('MaintenanceRefused', {
  machineId: Schema.String,
  recipient: Schema.String,
  verdict: GrantVerdict,
  message: Schema.String,
  hint: Schema.String,
}) {}

export class FleetPlanStale extends Schema.TaggedError<FleetPlanStale>()('FleetPlanStale', {
  planId: Schema.String,
  message: Schema.String,
  hint: Schema.String,
}) {}

/** The two ways a consent write fails: a caller that is not the owner, or a store that could not answer. */
const MaintenanceConsentError = Schema.Union([MaintenanceNotOwner, MaintenanceRefused, MaintenanceStoreFailure])

const Providers = Schema.Array(VersionProvider)

const Confirm = Schema.Literal(true).annotate({
  description: "The person asked for this, having been shown what it changes. A model never supplies it on a person's behalf.",
})

export const harnessGrants = defineOperation({
  id: 'harness.grants',
  kind: 'query',
  exposure: ['admin'],
  description:
    "This installation's maintenance consent, read as plain rows: the machine id a grant is valid on, and every grant another machine's owner issued here, revoked ones included. Another installation reads it to see whether its request is covered; nothing is updated by reading.",
  input: Schema.Struct({}),
  output: Schema.Struct({ machineId: Schema.String, grants: Schema.Array(MaintenanceGrant) }),
  error: MaintenanceConsentError,
})

export const harnessGrant = defineOperation({
  id: 'harness.grant',
  kind: 'mutation',
  asksAs: 'lets another machine update the command-line agents here',
  exposure: ['admin'],
  description:
    'Owner only: let one other machine ask this installation to preview and update its agent CLIs. The grant names the recipient principal, expires on its own, may cover only some CLIs, and is revocable at any time (`harness.grantRevoke`). Runs only when the person asked: it needs confirm:true.',
  input: Schema.Struct({
    recipient: Schema.String.annotate({
      description: 'The principal the other machine authenticates as, for example `installation:did:key:…` or `agent:<id>`.',
    }),
    providers: Schema.optionalKey(Providers).annotate({ description: 'Only these CLIs. Default: every CLI this installation reports.' }),
    ttlMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 30 * 24 * 60 * 60 * 1000 }))).annotate({
      description: 'How long the grant lasts. Default: 12 hours, at most 30 days — a permission that never expires is not one to hand out.',
    }),
    note: Schema.optionalKey(Schema.String).annotate({ description: 'Why it was granted, shown in `notre harness grants`.' }),
    confirm: Confirm,
  }),
  output: MaintenanceGrant,
  error: MaintenanceConsentError,
})

export const harnessGrantRevoke = defineOperation({
  id: 'harness.grantRevoke',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    'Owner only: revoke a maintenance grant at once, so a queued or in-flight remote update is refused from its next check. Runs only when the person asked: it needs confirm:true.',
  input: Schema.Struct({
    grantId: Schema.String.annotate({ description: 'The grant `notre harness grants` prints.' }),
    confirm: Confirm,
  }),
  output: MaintenanceGrant,
  error: MaintenanceConsentError,
})

export const harnessReceipts = defineOperation({
  id: 'harness.receipts',
  kind: 'query',
  exposure: ['admin'],
  description:
    'What each machine did for each fleet update batch, newest first: the installation, the state, the versions it moved and the batch it belongs to. A durable record read after a restart or a dropped connection, so an unknown outcome is reconciled instead of replayed.',
  input: Schema.Struct({
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))).annotate({ description: 'How many receipts. Default: 20.' }),
  }),
  output: Schema.Array(MaintenanceReceipt),
  error: MaintenanceConsentError,
})

export const harnessPeers = defineOperation({
  id: 'harness.peers',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The machines this installation may coordinate: each enrolled fleet worker or paired server, who answers there, and the machine id that enrollment named. Being enrolled is not a permission: the update still needs a grant on that machine.',
  input: Schema.Struct({}),
  output: Schema.Array(MaintenancePeer),
  error: MaintenanceConsentError,
})

export const harnessPeerEnroll = defineOperation({
  id: 'harness.peerEnroll',
  kind: 'mutation',
  asksAs: 'adds a machine to update from here',
  exposure: ['admin'],
  description:
    'Owner only: name a machine this installation may ask to update its own CLIs — a fleet worker or a paired `notre serve`. Enrollment records who answers there; the machine still has to grant this installation (`harness.grant` on that machine). Runs only when the person asked: it needs confirm:true.',
  input: Schema.Struct({
    peerId: Schema.String.annotate({ description: 'The installation id the fleet or pairing surface lists.' }),
    kind: MaintenancePeer.fields.kind,
    principal: Schema.String.annotate({ description: 'The principal this installation is known as there, as its channel authenticates it.' }),
    machineId: Schema.String.annotate({ description: 'The other installation’s id (`notre harness grants --json` on that machine prints it).' }),
    url: Schema.optionalKey(Schema.String).annotate({
      description:
        'The address its `notre serve` listens on (`ws://host:port`, as `notre serve` prints it). Without it the machine is enrolled but unreachable.',
    }),
    tokenRef: Schema.optionalKey(Schema.String).annotate({
      description: 'The token this installation authenticates with there, as `secret:ALIAS`. Never the token itself: a credential stays a reference.',
    }),
    note: Schema.optionalKey(Schema.String).annotate({ description: 'A label a person recognizes (`the build box`).' }),
    confirm: Confirm,
  }),
  output: MaintenancePeer,
  error: MaintenanceConsentError,
})

export const harnessPeerRemove = defineOperation({
  id: 'harness.peerRemove',
  kind: 'mutation',
  exposure: ['admin'],
  description:
    "Owner only: stop coordinating one enrolled machine here, so no fleet plan lists it. The grant on that machine is that owner's to revoke (`harness.grantRevoke` there). Runs only when the person asked: it needs confirm:true.",
  input: Schema.Struct({
    peerId: Schema.String.annotate({ description: 'The enrolled installation this installation no longer coordinates.' }),
    confirm: Confirm,
  }),
  output: Schema.Struct({ removed: Schema.Boolean }),
  error: MaintenanceConsentError,
})

export const harnessFleetPlan = defineOperation({
  id: 'harness.fleetPlan',
  kind: 'query',
  exposure: ['admin'],
  description:
    "Preview updating the agent CLIs of every enrolled machine, in one plan: each machine's reachability, its own preview and whether its owner granted this installation. Changes nothing and installs nothing anywhere; an unreachable machine or a missing grant stays a visible row with the step that fixes it. Pass the printed planId to `harness.fleetUpdate`.",
  input: Schema.Struct({
    providers: Schema.optionalKey(Providers).annotate({ description: 'Only these CLIs, on every machine. Default: every CLI each machine reports.' }),
    targetVersion: Schema.optionalKey(Schema.String).annotate({ description: 'The version to install everywhere, when the registries are not the answer.' }),
    refresh: Schema.optionalKey(Schema.Boolean).annotate({
      description: 'Allow public registry lookups so a target version exists. Default: cached metadata only.',
    }),
  }),
  output: FleetPlan,
  error: MaintenanceStoreFailure,
})

export const harnessFleetUpdate = defineOperation({
  id: 'harness.fleetUpdate',
  kind: 'mutation',
  asksAs: 'updates command-line agents on other machines',
  exposure: ['admin'],
  description:
    'Run an approved fleet plan: ask each enrolled machine, one at a time, to run its own agent CLI update after re-checking the grant its owner issued here, and keep a durable receipt per machine. This installation never ships a credential and never runs an installer elsewhere; a refusal, an unreachable machine or a lost connection is reported as what it is. Runs only when the person asked: it needs the planId `harness.fleetPlan` printed and confirm:true.',
  input: Schema.Struct({
    planId: Schema.String.annotate({ description: 'The planId `harness.fleetPlan` printed for the changes the person approved.' }),
    peers: Schema.optionalKey(Schema.Array(Schema.String)).annotate({
      description: 'Only these enrolled machines, as a subset of the plan. Default: every machine the plan lists.',
    }),
    confirm: Confirm,
  }),
  output: FleetReport,
  error: Schema.Union([FleetPlanStale, MaintenanceStoreFailure]),
})

export const maintenanceOperations = [
  harnessGrants,
  harnessGrant,
  harnessGrantRevoke,
  harnessReceipts,
  harnessPeers,
  harnessPeerEnroll,
  harnessPeerRemove,
  harnessFleetPlan,
  harnessFleetUpdate,
] as const
