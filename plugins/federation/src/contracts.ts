import { type ParticipantKind } from '@notrecode/kernel/invocation'
import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Message, Thread } from '@notrecode/threads/contracts'
import { Context, Schema } from 'effect'
import { FederationError } from './errors.ts'
import { Did, HostUrl, ResourceId } from './resources.ts'

export { Did, HostUrl, ResourceId, ResourceIds } from './resources.ts'

const participantKinds = ['human', 'agent', 'bot', 'service', 'webhook', 'mcp', 'automation', 'worker'] as const satisfies ReadonlyArray<ParticipantKind>

export interface FederatedParticipant {
  readonly id: string
  readonly kind: ParticipantKind
  readonly installation?: string | undefined
  readonly onBehalfOf?: FederatedParticipant | undefined
}

export const FederatedParticipant: Schema.Codec<FederatedParticipant> = Schema.Struct({
  id: Schema.String,
  kind: Schema.Literals(participantKinds),
  installation: Schema.optionalKey(Schema.String),
  onBehalfOf: Schema.optionalKey(Schema.suspend((): Schema.Codec<FederatedParticipant> => FederatedParticipant)),
})

/** The thread operations a thread invitation names. The full peer allowlist is `peers.operations` (`./peers.ts`). */
export const federatedOperations = ['messages.send', 'messages.list', 'messages.watch'] as const
export const FederatedOperationId = Schema.Literals(federatedOperations)
export type FederatedOperationId = typeof FederatedOperationId.Type

/** The thread operations: what `notre share` grants and what `messages.*` routing checks. */
export class FederatedOperations {
  static readonly includes = (value: string): value is FederatedOperationId => Schema.is(FederatedOperationId)(value)
}

/** A signed grant: one participant of another installation may use these operations on this resource until `expiresAt`. */
export const Capability = Schema.Struct({
  id: Schema.String,
  resource: ResourceId,
  issuer: Did,
  grantee: Did,
  /** Operation ids from `peers.operations` whose resource kind matches the resource; checked when granting. */
  operations: Schema.Array(Schema.NonEmptyString),
  expiresAt: Schema.Int,
})
export type Capability = typeof Capability.Type

export const SignedCapability = Schema.Struct({ capability: Capability, signature: Schema.String })
export type SignedCapability = typeof SignedCapability.Type

/** Owner-signed statement "this resource is currently hosted here". `version` is the fencing epoch: only newer wins. */
export const HostRecord = Schema.Struct({
  resource: ResourceId,
  installation: Did,
  url: HostUrl,
  version: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  issuedAt: Schema.Int,
})
export type HostRecord = typeof HostRecord.Type

export const SignedHostRecord = Schema.Struct({ record: HostRecord, signature: Schema.String })
export type SignedHostRecord = typeof SignedHostRecord.Type

/** An invitation travels out of band (a link, a chat message): the grant plus the address of the current host. */
export const Invitation = Schema.Struct({ capability: SignedCapability, host: SignedHostRecord })
export type Invitation = typeof Invitation.Type

/** Everything the new host needs to keep the same resource id serving the same thread. */
/**
 * An attachment a moved thread references: its bytes travel, and the target re-stores them under the same content hash.
 * `pinned` is the source's retention state; it is optional so a bundle written before this field still decodes (such an
 * attachment arrived pinned, which was the only behaviour then).
 */
export const CarriedAttachment = Schema.Struct({
  id: Schema.String,
  mediaType: Schema.String,
  name: Schema.NullOr(Schema.String),
  base64: Schema.String,
  pinned: Schema.optionalKey(Schema.Boolean),
})
export type CarriedAttachment = typeof CarriedAttachment.Type

/** A thread-scope setting a moved thread keeps; one holding a `secret:` reference never travels. */
export const CarriedSetting = Schema.Struct({ key: Schema.String, value: Schema.Json })
export type CarriedSetting = typeof CarriedSetting.Type

export const ThreadBundle = Schema.Struct({
  host: SignedHostRecord,
  thread: Thread,
  messages: Schema.Array(Message),
  attachments: Schema.Array(CarriedAttachment),
  settings: Schema.Array(CarriedSetting),
  /** Capability ids revoked while this installation hosted the thread; they travel with the data. */
  revoked: Schema.Array(Schema.String),
})
export type ThreadBundle = typeof ThreadBundle.Type

export const SignedBundle = Schema.Struct({ bundle: ThreadBundle, signature: Schema.String })
export type SignedBundle = typeof SignedBundle.Type

/** Owner-signed revocation: an owner can revoke a grant on whichever installation currently hosts the resource. */
export const Revocation = Schema.Struct({
  resource: ResourceId,
  capabilityId: Schema.String,
  revokedAt: Schema.Int,
})
export type Revocation = typeof Revocation.Type

export const SignedRevocation = Schema.Struct({ revocation: Revocation, signature: Schema.String })
export type SignedRevocation = typeof SignedRevocation.Type

export const HostLocation = Schema.Union([Schema.TaggedStruct('Local', {}), Schema.TaggedStruct('Remote', { host: SignedHostRecord })])
export type HostLocation = typeof HostLocation.Type

export { FederationError, FederationStorageFailure, HostUnreachable, InvalidRecord, UnknownResource } from './errors.ts'

const Name = Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(100))

const TtlMillis = Schema.Int.check(Schema.isBetween({ minimum: 1_000, maximum: 90 * 24 * 60 * 60 * 1_000 }))

export const identitiesEnsure = defineOperation({
  id: 'identities.ensure',
  kind: 'mutation',
  description:
    'Create or load the Ed25519 key of a participant of this installation, and return its did:key. The seed never leaves the database. Runs only when the person asked.',
  input: Schema.Struct({ name: Name }),
  output: Schema.Struct({ did: Did }),
  error: FederationError,
})

export const capabilitiesGrant = defineOperation({
  id: 'capabilities.grant',
  kind: 'mutation',
  asksAs: 'gives someone on another installation access',
  exposure: ['admin'],
  description:
    'Sign a capability letting one participant of another installation use the operations exposed to other installations (`peers.operations`) on a resource this installation owns. Returns an invitation to hand over out of band. Runs only when the person asked.',
  input: Schema.Struct({
    resource: ResourceId,
    grantee: Did,
    operations: Schema.NonEmptyArray(Schema.NonEmptyString),
    ttlMs: TtlMillis,
  }),
  output: Invitation,
  error: FederationError,
})

export const capabilitiesRevoke = defineOperation({
  id: 'capabilities.revoke',
  kind: 'mutation',
  description:
    'Revoke a capability; the current host denies it from its next call, and an owner that is not the host pushes the revocation to the host. Grant a new capability to reverse. Runs only when the person asked.',
  input: Schema.Struct({ resource: ResourceId, capabilityId: Schema.String, confirm: Schema.Literal(true) }),
  output: Schema.Void,
  error: FederationError,
})

export const capabilitiesAccept = defineOperation({
  id: 'capabilities.accept',
  kind: 'mutation',
  exposure: ['admin'],
  approval: true,
  description:
    'Verify and store an invitation received from a resource owner, so a participant whose key lives here can use it. Runs only when the person asked.',
  input: Invitation,
  output: Schema.Void,
  error: FederationError,
})

export const resourcesAnnounce = defineOperation({
  id: 'resources.announce',
  kind: 'mutation',
  description:
    'Record an owner-signed host record; an older or conflicting record is rejected and a newer one replaces it. Runs only when the person asked or the owner pushes the record.',
  input: SignedHostRecord,
  output: Schema.Void,
  error: FederationError,
})

export const resourcesResolve = defineOperation({
  id: 'resources.resolve',
  kind: 'query',
  description: 'Where a resource is hosted right now: here, or at the installation named by its newest owner-signed host record.',
  input: Schema.Struct({ resource: ResourceId }),
  output: HostLocation,
  error: FederationError,
})

/** One redaction rule and how many carried values (a message text, a string inside a tool call or result, a setting value) it changed. */
export const RedactedRule = Schema.Struct({ rule: Schema.String, values: Schema.Int })
export type RedactedRule = typeof RedactedRule.Type

/** What `hosting.export` would move, returned while `confirm` is absent: nothing changed yet. */
export const ExportPreview = Schema.TaggedStruct('Preview', {
  resource: ResourceId,
  to: Schema.Struct({ installation: Did, url: HostUrl }),
  messages: Schema.Int,
  /** Stored attachments those messages reference: their contents move and are re-stored on the target by content hash. */
  attachments: Schema.Int,
  attachmentBytes: Schema.Int,
  /** Thread-scope settings that move with the thread. */
  settings: Schema.Int,
  /** Thread-scope settings holding a `secret:` reference: credentials stay here; set them again on the target. */
  credentialSettings: Schema.Int,
  /** Thread-scope settings the target does not know (a plugin missing or older): they won't move and stay here. */
  unknownSettings: Schema.Array(Schema.String),
  /** What the redaction rules change in what leaves; empty with `unredacted: true`. */
  redacted: Schema.Array(RedactedRule),
  /** Revoked capability ids, which travel with the thread so the new host keeps refusing them. */
  revokedCapabilities: Schema.Int,
  hint: Schema.String,
})
export type ExportPreview = typeof ExportPreview.Type

/** `unknownSettings` is not signed: it reports what the source left behind after probing the target, never thread data. */
export const ExportDone = Schema.TaggedStruct('Exported', {
  ...SignedBundle.fields,
  unknownSettings: Schema.Array(Schema.String),
  redacted: Schema.Array(RedactedRule),
})
export type ExportDone = typeof ExportDone.Type

export const hostingExport = defineOperation({
  id: 'hosting.export',
  kind: 'mutation',
  asksAs: { does: 'moves a thread to another installation', onlyWith: ['confirm'] },
  description:
    'Hand a thread this installation hosts to another installation: fences local writes, pushes an owner-signed bundle, commits the owner-signed redirect. It takes the messages, the stored attachments (re-stored on the target by content hash, keeping pinned or unpinned) and the thread-scope settings; settings holding a secret: reference stay. A setting the target does not know (plugin missing or older) is listed as won’t move: unknown on target and the move proceeds without it. Message parts and thread-setting values pass the redaction rules of this installation (plugins.builtin.federation.config.redaction) and the preview counts what they change; `unredacted: true` ships them as stored and runs only when the person asked for it. Without `confirm` it changes nothing and returns a preview of what leaves (counts and bytes); `confirm: true` moves it. Only the owner key can sign the redirect. Reverse by exporting it back. Runs only when the person asked.',
  input: Schema.Struct({
    resource: ResourceId,
    to: Schema.Struct({ installation: Did, url: HostUrl }),
    confirm: Schema.optionalKey(Schema.Literal(true)),
    /** Its own flag (`--unredacted`), never set by `--yes`: that one confirms the move, not what it ships (M72, D171). */
    unredacted: Schema.optionalKey(PlainOptIn).annotate({
      description: 'Ship messages and thread settings as stored, skipping the redaction rules. Only when the person asked for an unredacted move.',
    }),
  }),
  output: Schema.Union([ExportPreview, ExportDone]),
  error: FederationError,
})

export const hostingImport = defineOperation({
  id: 'hosting.import',
  kind: 'mutation',
  description:
    'Become the host of a thread from an owner-signed bundle: verifies the owner and the target, refuses an owner this installation never accepted an invitation from and a thread it already stores, then adopts the rows as that owner. Runs only when the person asked.',
  input: SignedBundle,
  output: Schema.Void,
  error: FederationError,
})

export const installationInfo = defineOperation({
  id: 'federation.installation.info',
  kind: 'query',
  exposure: ['ui'],
  description:
    "This installation's Ed25519 identity (a did:key other installations can verify) and the URL it publishes in host records. Show it with `notre federation id`.",
  input: Schema.Struct({}),
  output: Schema.Struct({ did: Did, url: HostUrl }),
})

/** One capability another installation granted this one, as `notre threads remote list` shows it. */
export const HeldCapability = Schema.Struct({
  resource: ResourceId,
  operations: Schema.Array(Schema.String),
  expiresAt: Schema.Int,
  /** Where the resource is hosted now, from the newest owner-signed host record. */
  host: HostUrl,
})
export type HeldCapability = typeof HeldCapability.Type

export const capabilitiesList = defineOperation({
  id: 'capabilities.list',
  kind: 'query',
  exposure: ['default'],
  description:
    'Resources another installation shared with a participant whose key lives here: the capability, its operations, its expiry and the current host url.',
  input: Schema.Struct({}),
  output: Schema.Array(HeldCapability),
  error: FederationError,
})

export const revocationsAccept = defineOperation({
  id: 'revocations.accept',
  kind: 'mutation',
  description:
    'Apply an owner-signed revocation on this host; the owner pushes it here when it no longer hosts the thread. Runs only when the person asked or the owner pushes the revocation.',
  input: SignedRevocation,
  output: Schema.Void,
  error: FederationError,
})

export const operations = [
  identitiesEnsure,
  capabilitiesGrant,
  capabilitiesRevoke,
  capabilitiesAccept,
  resourcesAnnounce,
  resourcesResolve,
  hostingExport,
  hostingImport,
  revocationsAccept,
  installationInfo,
  capabilitiesList,
] as const

/** Present only while serving an authenticated request from another installation. Local calls never see it. */
export class FederatedRequest extends Context.Service<FederatedRequest, { readonly capability: SignedCapability | undefined; readonly installation: string }>()(
  'notrecode/federation/FederatedRequest',
) {}

export * from './peer-contracts.ts'
export * from './remote-thread-contracts.ts'
export * from './sharing-contracts.ts'
