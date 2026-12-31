import { defineOperation, PlainOptIn } from '@notrecode/kernel/operation'
import { Schema } from 'effect'
import { minTtlSeconds, maxTtlSeconds } from './settings.ts'

/**
 * Drop: one directed item — text, a file or a sealed secret — sent to one device, one person in a thread, or another
 * installation. Every kind is authorized by an existing policy (paired devices, members, the team roster), and the core
 * works over the relay, a LAN address, a federation peer or the served UI; a channel plugin may add an extra transport
 * later. Secrets are sealed to the recipient's X25519 key, so the server and every agent see only an envelope.
 */

/** The HKDF `info` prefix in `seal.ts`: changing it makes every pending secret unreadable, so it is versioned. */
export const dropProtocolId = 'notrecode-drop-v1'

/** Text drops are capped at 64 KiB of UTF-8: a note, a password, a snippet, never a file. */
export const textLimitBytes = 64 * 1024

export { minTtlSeconds, maxTtlSeconds, defaultTtlSeconds, defaultMaxBytes } from './settings.ts'
const maxNoteLength = 280
/** How much of a text drop `preview: true` puts in a notification body, never for a secret. */
export const maxPreviewChars = 80

const Millis = Schema.Int

/** A base64url value: no padding, the alphabet `effect/encoding` uses. */
const Base64UrlText = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]+$/))

/** `drp_` and 16 characters of Crockford base32: lowercase, no `i`, `l`, `o` or `u`. */
export const DropId = Schema.String.check(Schema.isPattern(/^drp_[0-9a-hjkmnp-tv-z]{16}$/))
export type DropId = typeof DropId.Type

const SecretRef = Schema.String.check(Schema.isPattern(/^secret:[A-Za-z_][A-Za-z0-9_]*$/))
type SecretRef = typeof SecretRef.Type

/** A key or value long enough for any secret envelope; bounds the decode, not the secret's length. */
const EnvelopePart = Base64UrlText.check(Schema.isMaxLength(400_000))

/**
 * The header a sealed payload authenticates as additional data. Its encoded JSON is the AAD, so changing the drop, its
 * recipient, its kind or its expiry breaks decryption instead of moving the secret elsewhere.
 */
export const EnvelopeHeader = Schema.Struct({
  v: Schema.Literal(1),
  dropId: DropId,
  recipient: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  kind: Schema.Literal('secret'),
  expiresAt: Millis.check(Schema.isGreaterThan(0)),
})
export type EnvelopeHeader = typeof EnvelopeHeader.Type

/** Everything the recipient needs to open a secret: ephemeral X25519 key, HKDF salt, GCM nonce, ciphertext and header. */
export const SealedEnvelope = Schema.Struct({
  v: Schema.Literal(1),
  ephemeral: EnvelopePart,
  salt: EnvelopePart,
  nonce: EnvelopePart,
  ciphertext: EnvelopePart,
  /** base64url of the canonical JSON header: both the AAD and the fields the receiver checks. */
  header: EnvelopePart,
})
export type SealedEnvelope = typeof SealedEnvelope.Type

/** Where a drop goes. `kind` tags the union, so it decodes once at the boundary. */
const DeviceTarget = Schema.Struct({
  kind: Schema.Literal('device'),
  /** The relay device's id (`devices.list`). */
  deviceId: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
})
const ParticipantTarget = Schema.Struct({
  kind: Schema.Literal('participant'),
  /** The thread that authorizes the send: the caller needs `queue`, the recipient `read`. */
  thread: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  participant: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
})
const PeerTarget = Schema.Struct({
  kind: Schema.Literal('peer'),
  /** The other installation's did:key, as federation uses it. */
  installation: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  /** The person on that installation, when the send names one; absent sends to the installation itself. */
  participant: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))),
})
/** A transport another plugin delivers (`drop.channel.deliver`, keyed by `channel`): drop records it, never names it. */
const ChannelTarget = Schema.Struct({
  kind: Schema.Literal('channel'),
  channel: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/)),
  /** Where on that channel, in its own words (a tailnet host for Taildrop). */
  address: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
})
/**
 * One of the owner's own machines: a server this installation is paired with (`web.servers`), by its name. No share
 * step, as Taildrop treats one person's devices: the drop rides the link paired-servers keeps, and lands in the owner's
 * own inbox there.
 */
const ServerTarget = Schema.Struct({
  kind: Schema.Literal('server'),
  server: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(80)),
})
/** The owner's own inbox on this installation: what a paired machine's drop names when it arrives here. */
const SelfTarget = Schema.Struct({ kind: Schema.Literal('self') })
export const Target = Schema.Union([DeviceTarget, ParticipantTarget, PeerTarget, ChannelTarget, ServerTarget, SelfTarget])
export type Target = typeof Target.Type
const targetKinds = ['device', 'participant', 'peer', 'channel', 'server', 'self'] as const
export const TargetKind = Schema.Literals(targetKinds)
export type TargetKind = typeof TargetKind.Type

const dropKinds = ['text', 'file', 'secret'] as const
export const DropKind = Schema.Literals(dropKinds)
export type DropKind = typeof DropKind.Type

/** What the sender hands over. A secret is either sealed by the sender or named by `secret:ALIAS` and sealed here. */
export const Payload = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal('text'),
    text: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(textLimitBytes)),
  }),
  Schema.Struct({
    kind: Schema.Literal('file'),
    /** The bytes, inline: `artifacts.put` still takes base64, and `drop.maxBytes` bounds it before any store is touched. */
    base64: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(96 * 1024 * 1024)),
    name: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(255)),
    /** A hint only: the artifact plugin sniffs the bytes and its answer wins. */
    mediaType: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(120))),
  }),
  Schema.Struct({ kind: Schema.Literal('secret'), envelope: SealedEnvelope }),
  Schema.Struct({ kind: Schema.Literal('secret'), ref: SecretRef }),
])
export type Payload = typeof Payload.Type

const dropStatuses = ['queued', 'delivered', 'opened', 'accepted', 'declined', 'revoked', 'expired'] as const
export const DropStatus = Schema.Literals(dropStatuses)
export type DropStatus = typeof DropStatus.Type

/** The metadata view of one drop: never its text, its envelope, its bytes or its filename's directory. */
export const Drop = Schema.Struct({
  id: DropId,
  /** The recipient participant id (a device's did, a person in a thread, or a peer's did). */
  from: Schema.String,
  to: Schema.String,
  kind: DropKind,
  name: Schema.NullOr(Schema.String),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  /** A file type that should never open by itself (an executable, a script, an archive…). */
  risky: Schema.Boolean,
  /**
   * The media type the artifact store sniffed for a file, `null` for a text or a secret: what tells a panel a picture
   * arrived, without opening the drop to find out.
   */
  mediaType: Schema.NullOr(Schema.String),
  /**
   * The stored file, so a panel can draw a picture's thumbnail from the bytes it already holds; `null` for a text, a
   * secret, and a `viewOnce` drop, whose bytes stay behind the one `drop.open` that consumes it.
   */
  artifact: Schema.NullOr(Schema.String),
  note: Schema.NullOr(Schema.String),
  thread: Schema.NullOr(Schema.String),
  status: DropStatus,
  createdAt: Millis,
  expiresAt: Millis,
  /** The recipient may open it once; after that this drop is gone. Default: secrets yes, anything else no. */
  viewOnce: Schema.Boolean,
})
export type Drop = typeof Drop.Type

export const OpenedPayload = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('text'), text: Schema.String }),
  Schema.Struct({
    kind: Schema.Literal('file'),
    artifact: Schema.String,
    name: Schema.String,
    mediaType: Schema.String,
    size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    risky: Schema.Boolean,
  }),
  Schema.Struct({ kind: Schema.Literal('secret'), envelope: SealedEnvelope }),
])
export type OpenedPayload = typeof OpenedPayload.Type

export const OpenedDrop = Schema.Struct({ drop: Drop, payload: OpenedPayload })
export type OpenedDrop = typeof OpenedDrop.Type

/** A send candidate, with why it is or is not ready for a secret. */
export const TargetCandidate = Schema.Struct({
  target: Target,
  label: Schema.String,
  /** Whether it answers now; `null` when nothing has checked yet (a machine this process has not reached), never a guess. */
  online: Schema.NullOr(Schema.Boolean),
  /** False when the recipient never registered a key: a secret fails `no-recipient-key` with the hint to open notrecode there. */
  secretCapable: Schema.Boolean,
})
export type TargetCandidate = typeof TargetCandidate.Type

const dropEventKinds = ['sent', 'delivered', 'opened', 'accepted', 'declined', 'revoked', 'expired', 'refused'] as const
export const DropEventKind = Schema.Literals(dropEventKinds)
export type DropEventKind = typeof DropEventKind.Type

export const DropEvent = Schema.Struct({
  id: Schema.Int,
  drop: DropId,
  at: Millis,
  event: DropEventKind,
  actor: Schema.String,
  targetKind: TargetKind,
})
export type DropEvent = typeof DropEvent.Type

const dropFailureReasons = [
  'forbidden',
  'not-found',
  'expired',
  'too-large',
  'no-recipient-key',
  'agent-refused',
  'not-accepted',
  'no-secret-store',
  'storage',
  'invalid',
  'unreachable',
] as const

/** One refusal type: `reason` drives the caller's branch, `hint` is the command or action that recovers. */
export class DropFailure extends Schema.TaggedError<DropFailure>()('DropFailure', {
  reason: Schema.Literals(dropFailureReasons),
  message: Schema.String,
  hint: Schema.String,
}) {}

const RegisterKey = Base64UrlText.check(Schema.isMaxLength(120))

export const dropTargets = defineOperation({
  id: 'drop.targets',
  kind: 'query',
  exposure: ['default'],
  description:
    'Who the caller may drop to: the owner’s own paired machines (servers) first, then paired relay devices, people in a thread, and other installations, each with its label, whether it is online now and whether it can receive a sealed secret. `query` filters by name or id; ambiguous names come back as the candidates. Only targets the caller may send to are listed. Read-only.',
  input: Schema.Struct({
    query: Schema.optionalKey(Schema.Trimmed.check(Schema.isMaxLength(200))),
    thread: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ targets: Schema.Array(TargetCandidate) }),
  error: DropFailure,
})

export const dropSend = defineOperation({
  id: 'drop.send',
  kind: 'mutation',
  asksAs: 'sends a text, a file or a secret',
  exposure: ['default', 'guest'],
  description:
    "Send one text, file or sealed secret to one target: one of the owner’s own paired machines (`{ kind: 'server', server: <name> }`, text and files only; it lands in the owner’s inbox there), a paired device, a person in a thread the caller can queue on, or another installation. The recipient gets a notification and one inbox row; the payload never appears in either. Sending a secret needs the recipient’s key (`drop.keys.get`; a `secret:ALIAS` payload is sealed here and the value never leaves the server). An agent may send to the owner’s own devices and to thread participants, never a bare tailnet address, and a `secret:ALIAS` needs `approveSecret: true`. Runs only when the person asked.",
  input: Schema.Struct({
    target: Target,
    payload: Payload,
    note: Schema.optionalKey(Schema.Trimmed.check(Schema.isNonEmpty(), Schema.isMaxLength(maxNoteLength))),
    ttlSeconds: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: minTtlSeconds, maximum: maxTtlSeconds }))),
    /** Chosen with the client when it seals locally, so the header covers it; omitted means `now + ttlSeconds`. */
    expiresAt: Schema.optionalKey(Millis.check(Schema.isGreaterThan(0))),
    /** Client-chosen, so a locally sealed envelope's header names the row it belongs to. */
    id: Schema.optionalKey(DropId),
    viewOnce: Schema.optionalKey(Schema.Boolean),
    /** The chat this drop belongs to, so the inbox badge counts it there; a participant target already carries its thread. */
    thread: Schema.optionalKey(Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200))),
    /** An agent sending a `secret:ALIAS`: the explicit per-call opt-in, no default; its own flag, never set by `--yes`. */
    approveSecret: Schema.optionalKey(PlainOptIn),
  }),
  output: Schema.Struct({ drop: Drop }),
  error: DropFailure,
})

export const dropList = defineOperation({
  id: 'drop.list',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    "One page of the caller's drops, newest first: `inbox` is what arrived (any status), `outbox` what the caller sent. Metadata only, never text, bytes or a secret. Expired drops are swept first and left out. Read-only.",
  input: Schema.Struct({
    box: Schema.Literals(['inbox', 'outbox']),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ drops: Schema.Array(Drop) }),
  error: DropFailure,
})

export const dropWatchEvent = Schema.Struct({
  kind: Schema.Literals(['snapshot', 'arrived']),
  drops: Schema.Array(Drop),
})
export type DropWatchEvent = typeof dropWatchEvent.Type

export const dropWatch = defineOperation({
  id: 'drop.watch',
  kind: 'subscription',
  exposure: ['default', 'guest'],
  description:
    "Follow the caller's drops: the pending inbox first, then one event per arrival. Only the caller's own rows; keeps nothing running when nobody watches. Readers of their own drops only.",
  input: Schema.Struct({}),
  output: dropWatchEvent,
  error: DropFailure,
  onGenerationChange: 'restart',
})

export const dropOpen = defineOperation({
  id: 'drop.open',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    'Open one drop addressed to the caller: the text, the artifact and its name, or the sealed secret envelope to decrypt on this device. A one-time drop is deleted by the same statement that returns it, so a second call is `not-found`; a secret is never returned to an agent unless `drop.agentSecrets` is on. The recipient only, taken from the invocation. Runs only when the person asked.',
  input: Schema.Struct({ id: DropId }),
  output: OpenedDrop,
  error: DropFailure,
})

export const dropAccept = defineOperation({
  id: 'drop.accept',
  kind: 'mutation',
  exposure: ['ui'],
  description:
    "Accept a secret into this installation's secret store with the person's consent (`confirm: true`): decrypt it with the installation key, store it through `secrets.set` and answer only the `secret:ALIAS` reference, never the value. Deletes the envelope; keeps the row metadata as accepted. The recipient only, and an agent is refused unless `drop.agentSecrets` is on. Runs only when the person asked.",
  input: Schema.Struct({
    id: DropId,
    alias: Schema.optionalKey(Schema.String.check(Schema.isPattern(/^[A-Za-z_][A-Za-z0-9_]*$/))),
    confirm: Schema.Literal(true),
  }),
  output: Schema.Struct({
    drop: Drop,
    alias: Schema.String,
    reference: Schema.String,
    store: Schema.String,
    location: Schema.String,
  }),
  error: DropFailure,
})

export const dropDecline = defineOperation({
  id: 'drop.decline',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Decline a drop addressed to the caller: clears its payload, marks it declined and keeps only the metadata. The recipient only. Runs only when the person asked.',
  input: Schema.Struct({ id: DropId, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ drop: Drop }),
  error: DropFailure,
})

export const dropRevoke = defineOperation({
  id: 'drop.revoke',
  kind: 'mutation',
  exposure: ['default'],
  description:
    'Revoke a drop the caller sent, before the recipient opened it: clears its payload and marks it revoked. Destructive, so it needs `confirm: true`; the sender only. Runs only when the person asked.',
  input: Schema.Struct({ id: DropId, confirm: Schema.Literal(true) }),
  output: Schema.Struct({ drop: Drop }),
  error: DropFailure,
})

export const dropKeysRegister = defineOperation({
  id: 'drop.keys.register',
  kind: 'mutation',
  exposure: ['default', 'guest'],
  description:
    "Register the caller's X25519 public key (base64url, 32 bytes), so senders can seal a secret only this participant can open. The participant is the invocation's, never a field; the private key never leaves the device. Registers one key per participant, replacing the previous one. Runs only when the person asked.",
  input: Schema.Struct({ key: RegisterKey }),
  output: Schema.Struct({ participant: Schema.String, key: RegisterKey, registeredAt: Millis }),
  error: DropFailure,
})

export const dropKeysGet = defineOperation({
  id: 'drop.keys.get',
  kind: 'query',
  exposure: ['default', 'guest'],
  description:
    'The public key to seal a secret for one target the caller may send to (checked with the same rules as `drop.send`). `null` when the recipient never opened notrecode with this feature; the hint is to open it once on that device. Read-only.',
  input: Schema.Struct({ target: Target }),
  output: Schema.Struct({ participant: Schema.String, key: Schema.NullOr(Schema.String) }),
  error: DropFailure,
})

export const dropAudit = defineOperation({
  id: 'drop.audit',
  kind: 'query',
  exposure: ['admin'],
  description:
    'The drop audit trail, newest first: sent, delivered, opened, accepted, declined, revoked, expired or refused, with the actor and the target kind, never the payload. The installation owner only. Read-only. Reveals what was sent to whom, so it is @admin.',
  input: Schema.Struct({
    drop: Schema.optionalKey(DropId),
    limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 200 }))),
  }),
  output: Schema.Struct({ events: Schema.Array(DropEvent) }),
  error: DropFailure,
})

export const dropChannelDeliver = defineOperation({
  id: 'drop.channel.deliver',
  kind: 'mutation',
  description:
    'Internal: hand one text or file drop to the plugin that delivers `channel` (Taildrop, for one). Called by drop.send after it authorized and bounded the send; implemented per channel. Runs only when the person asked (a send they made).',
  input: Schema.Struct({
    channel: Schema.String,
    address: Schema.String,
    /** The drop this delivery belongs to: a text becomes `note-<id>.txt` on a channel that only carries files. */
    id: DropId,
    payload: Schema.Union([
      Schema.Struct({ kind: Schema.Literal('text'), text: Schema.String }),
      /** `name` is already made safe by drop (`file-name.ts`). */
      Schema.Struct({ kind: Schema.Literal('file'), base64: Schema.String, name: Schema.String }),
    ]),
  }),
  output: Schema.Struct({}),
  error: DropFailure,
  matchKey: input => input.channel,
})

export const operations = [
  dropTargets,
  dropSend,
  dropList,
  dropWatch,
  dropOpen,
  dropAccept,
  dropDecline,
  dropRevoke,
  dropKeysRegister,
  dropKeysGet,
  dropAudit,
] as const
