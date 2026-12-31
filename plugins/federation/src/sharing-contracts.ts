import { defineOperation } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { FederationStorageFailure, HostUnreachable, InvalidRecord, PeerCallFailed, ShareTargetMissing, UnknownResource } from './errors.ts'
import { Did, ResourceId } from './resources.ts'

const TtlMillis = Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 90 * 24 * 60 * 60 * 1_000 }))
const LocalName = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(100), Schema.isPattern(/^[A-Za-z0-9_:.-]+$/))
/**
 * The share id cannot name one grant: shorter than the prefix `shares.list` prints, or a prefix several grants share.
 * `shares.revoke` accepts the first 8+ characters `notre shares list` prints.
 */
export class CapabilityIdInvalid extends Schema.TaggedError<CapabilityIdInvalid>()('CapabilityIdInvalid', {
  /** What the caller passed, trimmed. */
  id: Schema.String,
  reason: Schema.Literals(['too-short', 'ambiguous']),
  /** The grants the prefix matches, newest first; empty when the prefix is too short to look one up. */
  matches: Schema.Array(Schema.String),
  message: Schema.String,
  hint: Schema.String,
}) {}

export const SharingError = Schema.Union([
  UnknownResource,
  HostUnreachable,
  InvalidRecord,
  FederationStorageFailure,
  PeerCallFailed,
  ShareTargetMissing,
  CapabilityIdInvalid,
])
export type SharingError = typeof SharingError.Type

/** `invoke`: the peer may run it and watch its runs. `observe`: the peer may describe it and watch runs only. */
const ShareScope = Schema.Literals(['invoke', 'observe'])
type ShareScope = typeof ShareScope.Type

const ShareInvitation = Schema.Struct({
  resource: ResourceId,
  capabilityId: Schema.String,
  operations: Schema.Array(Schema.String),
  expiresAt: Schema.Int,
  /** The JSON invitation to hand over; `peers.discover --accept` on the peer fetches it without copying. */
  invitation: Schema.Json,
})

export const agentsShare = defineOperation({
  id: 'federation.agents.share',
  kind: 'mutation',
  asksAs: 'shares an agent',
  description:
    'Shares one configured agent with a participant of another installation: signs a capability over `notre://<this installation>/agent/<agent>`. `invoke` lets the other installation run it (the loop, budgets and permission requests stay here) and watch its events; `observe` only describe and watch. Revoke with shares.revoke. Runs only when the person asked.',
  input: Schema.Struct({ agent: LocalName, with: Did, scope: ShareScope, ttlMs: Schema.optionalKey(TtlMillis) }),
  output: Schema.Struct({ ...ShareInvitation.fields, agentDid: Did }),
  error: SharingError,
})

export const workersShare = defineOperation({
  id: 'workers.share',
  kind: 'mutation',
  asksAs: 'shares a machine',
  description:
    'Shares one fleet worker connected to this coordinator with a participant of another installation: signs a capability over `notre://<this installation>/worker/<worker>`. `invoke` lets the other installation dispatch commands to it (shipped files, run here through fleet.run); `observe` only describe it. Revoke with shares.revoke. Runs only when the person asked.',
  input: Schema.Struct({ worker: LocalName, with: Did, scope: ShareScope, ttlMs: Schema.optionalKey(TtlMillis) }),
  output: ShareInvitation,
  error: SharingError,
})

export const IssuedShare = Schema.Struct({
  capabilityId: Schema.String,
  resource: ResourceId,
  kind: Schema.String,
  name: Schema.String,
  grantee: Did,
  operations: Schema.Array(Schema.String),
  grantedAt: Schema.Int,
  expiresAt: Schema.Int,
  revoked: Schema.Boolean,
})
export type IssuedShare = typeof IssuedShare.Type

export const sharesList = defineOperation({
  id: 'shares.list',
  kind: 'query',
  description:
    'Everything this installation granted to other installations (threads, agents, workers): grantee, operations, expiry and whether it was revoked.',
  input: Schema.Struct({ kind: Schema.optionalKey(Schema.String) }),
  output: Schema.Array(IssuedShare),
  error: SharingError,
})

export const sharesRevoke = defineOperation({
  id: 'shares.revoke',
  kind: 'mutation',
  description:
    'Revokes one grant from shares.list; the host refuses its next call (an in-flight remote run finishes). Share again to reverse. Runs only when the person asked.',
  input: Schema.Struct({
    capabilityId: Schema.NonEmptyString.annotate({
      description: 'The full capability id, or any unique prefix of at least 8 characters that `notre shares list` prints.',
    }),
    confirm: Schema.Literal(true),
  }),
  output: IssuedShare,
  error: SharingError,
})

const AuditEntry = Schema.Struct({
  at: Schema.Int,
  resource: Schema.String,
  participant: Schema.String,
  operation: Schema.String,
  outcome: Schema.Literals(['granted', 'revoked', 'allowed', 'denied']),
  detail: Schema.String,
})
type AuditEntry = typeof AuditEntry.Type

export const sharesAudit = defineOperation({
  id: 'shares.audit',
  kind: 'query',
  description: 'The share audit trail, newest first: grants, revocations and every call to another installation (allowed or denied) with who made it.',
  input: Schema.Struct({
    resource: Schema.optionalKey(Schema.String),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 500 }))),
  }),
  output: Schema.Array(AuditEntry),
  error: SharingError,
})

export const RemoteAgent = Schema.Struct({
  resource: ResourceId,
  agent: Schema.String,
  description: Schema.String,
  model: Schema.NullOr(Schema.String),
  /** The participant key the agent acts as over federation; a thread owner grants it the thread for a remote turn. */
  did: Did,
})

export const agentsRemoteDescribe = defineOperation({
  id: 'federation.agents.remote.describe',
  kind: 'query',
  description: 'Describes a shared agent of another installation (or of this one, by resource id): its description, model and participant did.',
  input: Schema.Struct({ agent: ResourceId }),
  output: RemoteAgent,
  error: SharingError,
})

export const RemoteRun = Schema.Struct({
  runId: Schema.String,
  /** The thread the turn ran on: the owner's new thread, or the caller's own thread for a remote loop. */
  thread: ResourceId,
  state: Schema.String,
  /** The agent's last text after the turn, redacted; null while the run is still going. */
  reply: Schema.NullOr(Schema.String),
})
export type RemoteRun = typeof RemoteRun.Type

export const agentsRemoteRun = defineOperation({
  id: 'federation.agents.remote.run',
  kind: 'mutation',
  asksAs: 'runs an agent on another installation',
  description:
    "Runs a shared agent on the installation that owns it. With `text` only, the owner opens a thread for it; with `thread` (one of the caller's own `notre://` threads), the agent loop runs on the owner's machine with its tools in the owner's workspace while the thread and its messages stay with the caller, which grants the agent the thread for this turn. Budgets and permission requests apply on the owner. Spends the owner's model tokens: runs only when the person asked.",
  input: Schema.Struct({
    agent: ResourceId,
    text: Schema.optionalKey(Schema.NonEmptyString),
    thread: Schema.optionalKey(ResourceId),
    /** Wait for the turn to finish (default true); false returns the run id at once, follow it with federation.agents.remote.events. */
    wait: Schema.optionalKey(Schema.Boolean),
    /** Set by the caller's installation for a remote loop: the thread grant for the agent's key. */
    invitation: Schema.optionalKey(Schema.Json),
  }),
  output: RemoteRun,
  error: SharingError,
})

export const agentsRemoteEvents = defineOperation({
  id: 'federation.agents.remote.events',
  kind: 'subscription',
  description:
    'Live progress of a run of a shared agent, streamed from its owner, redacted: first `Subscribed { state }`, then the agent events (text deltas, tool calls, permission requests), and `RunEnded { state }` from the run journal when the run completes, fails or is cancelled.',
  input: Schema.Struct({ agent: ResourceId, runId: Schema.NonEmptyString }),
  output: Schema.Json,
  error: SharingError,
})

export const RemoteWorker = Schema.Struct({
  resource: ResourceId,
  worker: Schema.String,
  platform: Schema.String,
  slots: Schema.Number,
  tools: Schema.Array(Schema.String),
})

export const workersRemoteDescribe = defineOperation({
  id: 'workers.remote.describe',
  kind: 'query',
  description: 'Describes a shared fleet worker of another installation: platform, slots and tools, as its coordinator sees it now.',
  input: Schema.Struct({ worker: ResourceId }),
  output: RemoteWorker,
  error: SharingError,
})

/**
 * A peer-shipped path is workspace-relative: no absolute path, no `..` segment and no NUL, so every consumer that
 * resolves it against a root (a shared worker's temp directory, a spread's workspace) writes inside that root. It is a
 * check on the schema, not a test each consumer has to remember.
 */
const workspaceRelative = (file: string) => !file.startsWith('/') && !file.split(/[\\/]/).includes('..') && !file.includes('\0')

export const ShippedFile = Schema.Struct({
  path: Schema.String.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(500),
    Schema.makeFilter(workspaceRelative, { message: 'a shipped path stays inside the workspace: no leading /, no .. segment, no NUL' }),
  ),
  text: Schema.String,
})
export type ShippedFile = typeof ShippedFile.Type

export const RemoteCommandResult = Schema.Struct({
  worker: ResourceId,
  command: Schema.String,
  status: Schema.String,
  exitCode: Schema.NullOr(Schema.Number),
  stdout: Schema.String,
  stderr: Schema.String,
  ranOn: Schema.String,
  durationMs: Schema.Number,
})
export type RemoteCommandResult = typeof RemoteCommandResult.Type

export const workersRemoteRun = defineOperation({
  id: 'workers.remote.run',
  kind: 'mutation',
  asksAs: 'runs a command on another machine',
  description:
    "Dispatches one shell command to a shared fleet worker of another installation: the files travel with the call (redacted), the owner materializes them and runs the command on that worker through its own fleet.run. Spends the owner's machine time: runs only when the person asked.",
  input: Schema.Struct({
    worker: ResourceId,
    command: Schema.NonEmptyString,
    files: Schema.Array(ShippedFile).check(Schema.isMaxLength(2_000)),
    timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30 * 60 * 1_000 }))),
  }),
  output: RemoteCommandResult,
  error: SharingError,
})

export const redactionPreview = defineOperation({
  id: 'redaction.preview',
  kind: 'query',
  description:
    'Shows what the redaction rules (secrets, home paths, env values, patterns) would remove from a text before it leaves this installation, and which rules matched.',
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ text: Schema.String, redactions: Schema.Int, rules: Schema.Array(Schema.String) }),
})

export const SpreadResult = Schema.Struct({
  worker: ResourceId,
  exitCode: Schema.NullOr(Schema.Number),
  status: Schema.String,
  stdout: Schema.String,
  stderr: Schema.String,
  ranOn: Schema.String,
})

export const SpreadOutput = Schema.Struct({
  edited: Schema.Array(Schema.String),
  results: Schema.Array(SpreadResult),
  passed: Schema.Boolean,
})
export type SpreadOutput = typeof SpreadOutput.Type

export const SpreadInput = Schema.Struct({
  /** The workspace the edits land in, on this machine. */
  workspace: Schema.NonEmptyString,
  edits: Schema.Array(ShippedFile),
  command: Schema.NonEmptyString,
  /** Shared workers (`notre://…/worker/…`) of other installations; each runs the command on the edited workspace. */
  workers: Schema.NonEmptyArray(ResourceId).check(Schema.isMaxLength(32)),
  timeoutMs: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 30 * 60 * 1_000 }))),
})
export type SpreadInput = typeof SpreadInput.Type

/** The run kind `federation.spread` registers with the runs plugin. */
export const spreadRunKind = 'federation.spread'

export const federationSpread = defineOperation({
  id: 'federation.spread',
  kind: 'mutation',
  asksAs: 'runs a command on other machines',
  description:
    'One durable run across installations: writes the edits into a workspace here, then ships it to every named shared worker (other installations) and runs the command there in parallel; the results join in the run output. Each step is journaled, so a restart resumes without redoing committed ones. Runs only when the person asked.',
  input: SpreadInput,
  output: Schema.Struct({ runId: Schema.String, state: Schema.String, output: Schema.NullOr(SpreadOutput) }),
  error: SharingError,
})
