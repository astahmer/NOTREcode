import { CurrentInvocation } from '@notrecode/kernel/invocation'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { defineOperation } from '@notrecode/kernel/operation'
import { Effect, Option, Schema } from 'effect'
import { Drop, DropFailure, DropId, DropKind, SealedEnvelope, textLimitBytes } from './contracts.ts'
import { publishDropNotice } from './notification.ts'
import { type DropStore, type StoredDrop, viewOf } from './store.ts'
import { labelOf } from './targets.ts'

/* oxlint-disable antislop/no-export-bag -- this module is the peer-delivery seam: the plugin wires its operations and the tests drive its report shapes. */
/**
 * The peer half of a drop: what a send to another installation does once its row is `queued`, and what this installation
 * does when a peer hands it one.
 *
 * A queued row is delivered over the federation seam, never over a new transport: the sender asks the federation plugin
 * for the address a peer answers at (`capabilities.list`, which names the host of a resource that peer owns), then calls
 * the peer-facing `drop.peer.deliver` through `peers.ask`, a signed resource-free call. Both are invoked by id, so drop
 * never imports federation: an installation without it keeps a row queued and reports the one command that fixes that.
 *
 * Delivery is driven, never timed: `drop.send` delivers its own row inline, and `drop.outbox.drain` retries what is still
 * queued, so a test (or a person) decides when the outbox moves instead of a background timer.
 */

const peerOperation = 'drop.peer.deliver'
const maxNoteLength = 280
const drainLimit = 25
const peerAddressSuffix = 'capabilities.list'
const peerGrantsSuffix = 'shares.list'

/** The settings the outbox reads: the acceptance policy, and the size a file must fit in. */
interface OutboxSettings {
  readonly receiveFrom: 'known' | 'ask' | 'off'
  readonly maxBytes: number
}

interface OutboxDeps {
  readonly settings: OutboxSettings
  readonly store: DropStore
  readonly now: Effect.Effect<number>
  /** Tells every `drop.watch` follower here that a drop arrived for one recipient. */
  readonly announce: (arrival: { readonly id: string; readonly recipient: string }) => Effect.Effect<void>
}

/** What one delivery attempt did to its row: nothing, delivered, expired, or still queued with the reason it could not go. */
type DeliverOutcome =
  | { readonly status: 'delivered' }
  | { readonly status: 'expired' }
  | { readonly status: 'skipped' }
  | { readonly status: 'failed'; readonly reason: string; readonly hint: string }

const failure = (reason: DropFailure['reason'], message: string, hint: string) => new DropFailure({ reason, message, hint })

const storageOf = (message: string, hint: string) => failure('storage', message, hint)

const notAccepted = (message: string, hint: string) => failure('not-accepted', message, hint)

/** The `notre://<owner key>/…` prefix of every resource one installation owns, from its did:key. */
const ownerPrefix = (did: string) => `notre://${did.slice('did:key:'.length)}/`

const HeldCapability = Schema.Struct({ resource: Schema.String, operations: Schema.Array(Schema.String), expiresAt: Schema.Number, host: Schema.String })
const IssuedShare = Schema.Struct({ grantee: Schema.String, expiresAt: Schema.Number, revoked: Schema.Boolean })
const PeerAnswer = Schema.Struct({ drop: Schema.Struct({ id: Schema.String, status: Schema.String }) })
const MessageField = Schema.Struct({ message: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String) })
const HintField = Schema.Struct({ hint: Schema.optionalKey(Schema.String) })
const PeerFault = Schema.Struct({
  _tag: Schema.String,
  message: Schema.optionalKey(Schema.String),
  reason: Schema.optionalKey(Schema.String),
  hint: Schema.optionalKey(Schema.String),
  error: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({ message: Schema.optionalKey(Schema.String), reason: Schema.optionalKey(Schema.String), hint: Schema.optionalKey(Schema.String) }),
      Schema.String,
      Schema.Null,
    ]),
  ),
})

const decodeHeld = Schema.decodeUnknownOption(Schema.Array(HeldCapability))
const decodeIssued = Schema.decodeUnknownOption(Schema.Array(IssuedShare))
const decodeAnswer = Schema.decodeUnknownOption(PeerAnswer)
const decodeMessage = Schema.decodeUnknownOption(MessageField)
const decodeHint = Schema.decodeUnknownOption(HintField)
const decodeFault = Schema.decodeUnknownOption(PeerFault)

const messageOf = (error: unknown): string => {
  const decoded = decodeMessage(error)
  return Option.isSome(decoded) ? (decoded.value.message ?? decoded.value.reason ?? 'an error without a message') : 'an error without a message'
}

/**
 * The address a peer answers at, as this installation already knows it: a held capability names the resource a peer owns
 * and the host that serves it. No capability, no address: a drop to a stranger stays queued with the command that fixes it.
 */
const peerUrl = (options: { readonly kernel: KernelShape; readonly now: number; readonly did: string }): Effect.Effect<Option.Option<string>> =>
  options.kernel.invokeEncoded(peerAddressSuffix, {}).pipe(
    Effect.map(decoded =>
      Option.flatMap(decodeHeld(decoded), rows =>
        Option.fromNullishOr(rows.find(row => row.expiresAt > options.now && row.resource.startsWith(ownerPrefix(options.did)))?.host),
      ),
    ),
    // A kernel without federation has no address for anyone; that is a missing seam, never a failed send.
    Effect.catch(() => Effect.succeed(Option.none<string>())),
  )

/** A peer this installation already authorized: a share it granted that peer, still live and not revoked. */
const knownPeer = (options: { readonly kernel: KernelShape; readonly now: number; readonly did: string }): Effect.Effect<boolean> =>
  options.kernel.invokeEncoded(peerGrantsSuffix, {}).pipe(
    Effect.map(decoded =>
      Option.match(decodeIssued(decoded), {
        onNone: () => false,
        onSome: rows => rows.some(row => !row.revoked && row.expiresAt > options.now && row.grantee === options.did),
      }),
    ),
    Effect.catch(() => Effect.succeed(false)),
  )

const noAddressHint = (did: string) =>
  `Ask that installation to share something with ${did} (\`notre agents share <agent> --with ${did}\`, or accept its invitation here with \`notre peers discover <url> --accept\`), then run \`notre drop outbox drain\`.`

const unreachableHint =
  'Check that the installation answers at its published address, that this installation is still granted something there, then run `notre drop outbox drain`; the drop stays queued until it expires.'

/** What a peer's own refusal said, as the sender reads it: its reason and the next step it offers. */
const faultOf = (error: unknown) => {
  const decoded = decodeFault(error)
  if (Option.isNone(decoded)) return { reason: messageOf(error), hint: Option.getOrUndefined(Option.map(decodeHint(error), hint => hint.hint)) }
  const fault = decoded.value
  const inner = typeof fault.error === 'object' && fault.error !== null ? fault.error : undefined
  const text = typeof fault.error === 'string' ? fault.error : undefined
  return {
    reason: inner?.message ?? inner?.reason ?? fault.message ?? fault.reason ?? text ?? fault._tag,
    hint: inner?.hint ?? fault.hint,
  }
}

/** The payload as it travels: text inline, a sealed envelope as-is (never opened here), a file's bytes base64. */
type PeerPayload =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'file'; readonly artifactId: string; readonly base64: string; readonly mediaType: string }
  | { readonly kind: 'secret'; readonly envelope: SealedEnvelope }

/** One drop as another installation receives it: the row's metadata plus the payload that rides inline. */
export const PeerDrop = Schema.Struct({
  id: DropId,
  /** The recipient participant on that installation: a person there, or the installation's own did. */
  to: Schema.String.check(Schema.isNonEmpty(), Schema.isMaxLength(200)),
  kind: DropKind,
  name: Schema.NullOr(Schema.String.check(Schema.isMaxLength(255))),
  size: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  risky: Schema.Boolean,
  mediaType: Schema.NullOr(Schema.String.check(Schema.isMaxLength(120))),
  note: Schema.NullOr(Schema.String.check(Schema.isMaxLength(maxNoteLength))),
  thread: Schema.NullOr(Schema.String.check(Schema.isMaxLength(200))),
  viewOnce: Schema.Boolean,
  createdAt: Schema.Int,
  expiresAt: Schema.Int,
  payload: Schema.Union([
    Schema.Struct({ kind: Schema.Literal('text'), text: Schema.String.check(Schema.isMaxLength(textLimitBytes)) }),
    Schema.Struct({
      kind: Schema.Literal('file'),
      /** The sender's content digest: the recipient compares it with the id its own store computed. */
      artifactId: Schema.String.check(Schema.isNonEmpty()),
      base64: Schema.String,
      mediaType: Schema.String.check(Schema.isMaxLength(120)),
    }),
    Schema.Struct({ kind: Schema.Literal('secret'), envelope: SealedEnvelope }),
  ]),
})
export type PeerDrop = typeof PeerDrop.Type

const ArtifactGet = Schema.decodeUnknownOption(Schema.Struct({ artifact: Schema.Struct({ mediaType: Schema.String }), base64: Schema.NullOr(Schema.String) }))
const ArtifactPut = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String, mediaType: Schema.String, size: Schema.Number, name: Schema.NullOr(Schema.String) }),
)

const decodeSome = <A>(option: Option.Option<A>, what: string): Effect.Effect<A, DropFailure> =>
  Option.isSome(option)
    ? Effect.succeed(option.value)
    : Effect.fail(storageOf(`${what} answered an unexpected shape`, `Check that the ${what} plugin is up to date, then retry.`))

/** The bytes of a stored file, read here so the recipient re-stores them under its own artifact store. */
const filePayload = Effect.fn('file payload')(function* (options: {
  readonly kernel: KernelShape
  readonly row: StoredDrop
}): Effect.fn.Return<PeerPayload, DropFailure> {
  if (options.row.artifact === null) return yield* failure('not-found', `drop ${options.row.id} carries no stored file any more`, 'Send the file again.')
  const answer = yield* options.kernel
    .invokeEncoded('artifacts.get', { id: options.row.artifact, include: 'base64' })
    .pipe(
      Effect.mapError(() =>
        storageOf(
          `the bytes of drop ${options.row.id} could not be read, so nothing was delivered`,
          'Check the artifacts plugin and its storage (`notre doctor`), then run `notre drop outbox drain`.',
        ),
      ),
    )
  const stored = yield* decodeSome(ArtifactGet(answer), 'artifacts.get')
  if (stored.base64 === null)
    return yield* failure('not-found', `the bytes of drop ${options.row.id} were pruned before they could be delivered`, 'Send the file again.')

  return { kind: 'file', artifactId: options.row.artifact, base64: stored.base64, mediaType: stored.artifact.mediaType }
})

const payloadOf = (options: { readonly kernel: KernelShape; readonly row: StoredDrop }): Effect.Effect<PeerPayload, DropFailure> => {
  if (options.row.kind === 'text') return Effect.succeed({ kind: 'text', text: options.row.text ?? '' })
  if (options.row.kind === 'secret')
    return options.row.envelope === null
      ? Effect.fail(failure('not-found', `drop ${options.row.id} carries no secret envelope any more`, 'Send the secret again.'))
      : Effect.succeed({ kind: 'secret', envelope: options.row.envelope })
  return filePayload(options)
}

/** The JSON body `drop.peer.deliver` decodes on the recipient: enumerated fields only, never the stored row whole. */
const wireOf = (options: { readonly row: StoredDrop; readonly payload: PeerPayload }) => ({
  id: options.row.id,
  to: options.row.recipient,
  kind: options.row.kind,
  name: options.row.name,
  size: options.row.size,
  risky: options.row.risky,
  mediaType: options.row.mediaType,
  note: options.row.note,
  thread: options.row.thread,
  viewOnce: options.row.viewOnce,
  createdAt: options.row.createdAt,
  expiresAt: options.row.expiresAt,
  payload: options.payload,
})

export const makeDropOutbox = (deps: OutboxDeps) => {
  const { settings, store } = deps

  /** One queued row, delivered or left queued: the caller learns the reason, the audit trail keeps what changed. */
  const deliver = (options: { readonly id: string; readonly now: number }) =>
    Effect.gen(function* () {
      const row = yield* store.find(options.id)
      if (row === undefined || row.status !== 'queued' || row.targetKind !== 'peer') return { status: 'skipped' as const }
      if (row.expiresAt <= options.now) {
        yield* store.setStatus({ id: row.id, status: 'expired', clearPayload: true })
        yield* store.appendEvent({ drop: row.id, at: options.now, event: 'expired', actor: 'system', targetKind: 'peer' })
        return { status: 'expired' as const }
      }
      const kernel = yield* Kernel
      const url = yield* peerUrl({ kernel, now: options.now, did: row.recipient })
      if (Option.isNone(url)) return { status: 'failed' as const, reason: `no address is known for ${row.recipient}`, hint: noAddressHint(row.recipient) }
      const payload = yield* payloadOf({ kernel, row })
      const attempted = yield* kernel
        .invokeEncoded('peers.ask', { url: url.value, operation: peerOperation, input: wireOf({ row, payload }) })
        .pipe(Effect.result)
      if (attempted._tag === 'Failure') {
        const fault = faultOf(attempted.failure)
        return {
          status: 'failed' as const,
          reason: `${row.recipient} did not take drop ${row.id}: ${fault.reason}`,
          hint: fault.hint ?? unreachableHint,
        }
      }
      // The peer answered a drop view: an installation that knows the operation stored the row and says so.
      if (Option.isNone(decodeAnswer(attempted.success)))
        return {
          status: 'failed' as const,
          reason: `${row.recipient} answered a shape this version cannot read`,
          hint: 'Update NOTREcode on both installations, then run `notre drop outbox drain`.',
        }
      yield* store.setStatus({ id: row.id, status: 'delivered', clearPayload: false })
      yield* store.appendEvent({ drop: row.id, at: options.now, event: 'delivered', actor: row.sender, targetKind: 'peer' })

      return { status: 'delivered' as const }
    }).pipe(Effect.withSpan('drop outbox deliver', { attributes: { drop: options.id } }))

  /** Every row the caller still has queued for a peer, oldest first: the explicit retry the drain offers. */
  const drain = (input: { readonly limit?: number | undefined }) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      const rows = yield* store.queued({ owner: invocation.participant.id, now, limit: input.limit ?? drainLimit })
      const outcomes = yield* Effect.forEach(rows, row =>
        Effect.map(
          deliver({ id: row.id, now }).pipe(Effect.catch(error => Effect.succeed({ status: 'failed' as const, reason: error.message, hint: error.hint }))),
          outcome => ({ drop: row.id, outcome }),
        ),
      )

      const withStatus = (status: DeliverOutcome['status']) => outcomes.filter(each => each.outcome.status === status).map(each => each.drop)
      return {
        delivered: withStatus('delivered'),
        expired: withStatus('expired'),
        failed: outcomes.flatMap(each => (each.outcome.status === 'failed' ? [{ drop: each.drop, reason: each.outcome.reason, hint: each.outcome.hint }] : [])),
      }
    }).pipe(Effect.withSpan('drop outbox drain'))

  /**
   * A drop another installation handed over: stored as `delivered` for the recipient it names, after this installation's
   * `receiveFrom` policy decided whether a peer it does not know may put anything here. The sender is the authenticated
   * caller, never a field of the input, so a peer cannot post as somebody else.
   */
  const receive = (input: PeerDrop) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const sender = invocation.participant.id
      const now = yield* deps.now
      const kernel = yield* Kernel
      const refuse = (message: string, hint: string) =>
        Effect.as(
          store.appendEvent({ drop: input.id, at: now, event: 'refused', actor: sender, targetKind: 'peer' }).pipe(Effect.ignore),
          notAccepted(message, hint),
        )
      if (settings.receiveFrom === 'off')
        return yield* Effect.flatMap(
          refuse(
            `${sender} sent a drop, but this installation accepts none (drop.receiveFrom is off)`,
            'Its owner can accept drops from other installations again with `notre config set drop.receiveFrom known` (or `ask`), then ask the sender to retry.',
          ),
          Effect.fail,
        )
      if (settings.receiveFrom === 'known' && !(yield* knownPeer({ kernel, now, did: sender })))
        return yield* Effect.flatMap(
          refuse(
            `${sender} is not an installation this one works with, so its drop was not accepted`,
            'Share something with it here (`notre agents share <agent> --with <did>`), or accept drops from installations it does not know with `notre config set drop.receiveFrom ask`, then ask the sender to retry.',
          ),
          Effect.fail,
        )
      const existing = yield* store.find(input.id)
      if (existing !== undefined) return { drop: viewOf(existing) }
      if (input.expiresAt <= now) return yield* failure('expired', `drop ${input.id} expired before it arrived`, 'Ask the sender to send it again.')
      if (input.payload.kind !== input.kind)
        return yield* failure(
          'invalid',
          `drop ${input.id} carries a ${input.payload.kind} payload but calls itself a ${input.kind}`,
          'Send it again; the two sides disagree on the contract.',
        )

      let artifact: string | null = null
      let size = input.size
      if (input.payload.kind === 'file') {
        const put = yield* kernel
          .invokeEncoded('artifacts.put', {
            base64: input.payload.base64,
            name: input.name ?? 'file',
            holder: `drop:${input.id}`,
            ttlSeconds: Math.max(1, Math.ceil((input.expiresAt - now) / 1_000)),
            mediaType: input.payload.mediaType,
          })
          .pipe(
            Effect.mapError(() =>
              storageOf(
                `the file of drop ${input.id} could not be stored here`,
                'Enable the artifacts plugin here (`notre plugins enable artifacts`), then ask the sender to retry.',
              ),
            ),
          )
        const storedFile = yield* decodeSome(ArtifactPut(put), 'artifacts.put')
        if (storedFile.id !== input.payload.artifactId)
          return yield* failure(
            'invalid',
            `the file of drop ${input.id} arrived with different bytes than the sender stored (${input.payload.artifactId} sent, ${storedFile.id} received)`,
            'Send the file again; the bytes changed on the way.',
          )
        artifact = storedFile.id
        size = storedFile.size
      }

      const stored: StoredDrop = {
        id: input.id,
        recipient: input.to,
        sender,
        targetKind: 'peer',
        kind: input.kind,
        name: input.name,
        size,
        risky: input.risky,
        mediaType: input.mediaType,
        thread: input.thread,
        note: input.note,
        status: 'delivered',
        viewOnce: input.viewOnce,
        text: input.payload.kind === 'text' ? input.payload.text : null,
        artifact,
        envelope: input.payload.kind === 'secret' ? input.payload.envelope : null,
        createdAt: input.createdAt,
        expiresAt: input.expiresAt,
      }
      yield* store.insert(stored)
      yield* store.appendEvent({ drop: stored.id, at: now, event: 'delivered', actor: sender, targetKind: 'peer' })
      yield* deps.announce({ id: stored.id, recipient: stored.recipient })
      const senderLabel = yield* labelOf(kernel, sender)
      const kindLabel = stored.kind === 'secret' ? 'a secret' : stored.kind === 'file' ? 'a file' : 'a text'
      yield* publishDropNotice({
        participant: { id: stored.recipient },
        title: `${senderLabel} sent you ${kindLabel}`,
        body: stored.note ?? 'Open it in notrecode.',
        url: `/?drop=${stored.id}`,
        thread: stored.thread,
        drop: stored.id,
      })

      return { drop: viewOf(stored) }
    }).pipe(Effect.withSpan('drop peer receive', { attributes: { drop: input.id } }))

  return { deliver, drain, receive }
}

export const dropPeerDeliver = defineOperation({
  id: peerOperation,
  kind: 'mutation',
  description:
    'Stores one drop another installation handed over: text inline, a file re-stored here, a sealed secret as an envelope this installation never opens. The sender is the authenticated peer, and `drop.receiveFrom` decides whether a peer this installation does not know may put anything here. Internal: peers reach it over the signed federation channel (`peers.ask`); people never call it. Runs only when a peer delivers.',
  input: PeerDrop,
  output: Schema.Struct({ drop: Drop }),
  error: DropFailure,
})

const OutboxDrainReport = Schema.Struct({
  delivered: Schema.Array(DropId),
  expired: Schema.Array(DropId),
  failed: Schema.Array(Schema.Struct({ drop: DropId, reason: Schema.String, hint: Schema.String })),
})

export const dropOutboxDrain = defineOperation({
  id: 'drop.outbox.drain',
  kind: 'mutation',
  description:
    'Retries the drops to other installations still waiting in this caller’s outbox: each one is addressed from the capabilities held here and delivered over the signed federation channel, then marked delivered (or expired). A row that still cannot go stays in the outbox and comes back with the reason and the command that fixes it. Runs only when the person asked.',
  input: Schema.Struct({ limit: Schema.optionalKey(Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100 }))) }),
  output: OutboxDrainReport,
  error: DropFailure,
})
