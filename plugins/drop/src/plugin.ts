import { EventBus, type EventBusShape, EventTopic } from '@notrecode/events-bus'
import { contribute, contributeEach, Verdict } from '@notrecode/kernel/contribution'
import { callerIsPerson, CallerGrant, CallerOwner, callerRootedAtOwner, CurrentInvocation, Participants } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { definePlugin } from '@notrecode/kernel/plugin'
import { Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { Clock, Context, Effect, Layer, Option, Redacted, Schema, Stream } from 'effect'
import { type Aead, KeyAgreement, type Kdf, SecureRandom } from 'effect/crypto'
import { Base64Url } from 'effect/encoding'
import { SqlClient } from 'effect/sql'
import {
  type Drop,
  DropFailure,
  type DropWatchEvent,
  type OpenedPayload,
  type SealedEnvelope,
  dropAccept,
  dropAudit,
  dropChannelDeliver,
  dropDecline,
  dropKeysGet,
  dropKeysRegister,
  dropList,
  dropOpen,
  dropRevoke,
  dropSend,
  dropTargets,
  dropWatch,
  defaultMaxBytes,
  defaultTtlSeconds,
  maxPreviewChars,
  maxTtlSeconds,
  minTtlSeconds,
  operations,
  textLimitBytes,
} from './contracts.ts'
import { dropActivity, dropActivityKind, type ScanInput } from './audit.ts'
import { base64Bytes, riskyFileName, safeFileName } from './file-name.ts'
import { type DropNotice, publishDropNotice } from './notification.ts'
import { dropOutboxDrain, dropPeerDeliver, makeDropOutbox } from './outbox.ts'
import { DropCryptoLayer, openEnvelope, seal } from './seal.ts'
import { DropOptions } from './settings.ts'
import { makeDropStore, type DropStore, type StoredDrop, viewOf } from './store.ts'
import { type Caller, isDenied, isMissingImpl, isUnknownOperation, labelOf, listTargets, resolveTarget, type ResolvedTarget } from './targets.ts'
import { dropsPanel } from './ui-metadata.ts'
import { isGuestSubject } from '@notrecode/runtime-contracts/guests'

/* oxlint-disable antislop/no-export-bag -- this module is the plugin's seam: the runtime built-in (D3) and the tests share its options and factories. */
/**
 * Drop: text, files and sealed secrets between the owner's devices, the people of a thread and other installations.
 * Setup resolves the store, the bus, the runtime's `Secrets` and one crypto context; nothing is written until a call.
 * Sends are authorized by the target's existing policy (`devices.list`, `threads.access`), a secret is sealed to the
 * recipient's key and never stored in the clear, a one-time open is one `DELETE … RETURNING`, and expired rows are swept
 * with a bound. The same code serves a phone over the relay, a laptop on the LAN, a federation peer and a browser on the
 * served UI.
 */

const defaultPreview = false
const defaultAgentSecrets = false
const defaultReceiveFrom = 'known'
const defaultListLimit = 50
const sweepLimit = 100

export interface ResolvedDropOptions {
  readonly maxBytes: number
  readonly ttlSeconds: number
  readonly preview: boolean
  readonly receiveFrom: 'known' | 'ask' | 'off'
  readonly agentSecrets: boolean
}

const resolveDropOptions = (options: DropOptions): ResolvedDropOptions => ({
  maxBytes: options.maxBytes ?? defaultMaxBytes,
  ttlSeconds: options.ttlSeconds ?? defaultTtlSeconds,
  preview: options.preview ?? defaultPreview,
  receiveFrom: options.receiveFrom ?? defaultReceiveFrom,
  agentSecrets: options.agentSecrets ?? defaultAgentSecrets,
})

/** Host seams a test needs: a fixed clock and a fixed random source. Omitted, the runtime's are used. */
export interface DropPluginOptions extends DropOptions {
  readonly now?: Effect.Effect<number> | undefined
  readonly random?: SecureRandom.SecureRandom['Service'] | undefined
}

/** Tells every `drop.watch` follower in every process that a drop arrived for one recipient. */
const dropTopic = EventTopic.make({
  name: 'drop.arrived',
  schema: Schema.Struct({ id: Schema.String, recipient: Schema.String }),
})

const base32 = '0123456789abcdefghjkmnpqrstvwxyz'

const encodeBase32 = (bytes: Uint8Array): string => [...bytes].map(byte => base32[byte & 31]).join('')

const failure = (reason: DropFailure['reason'], message: string, hint: string) => new DropFailure({ reason, message, hint })

const notFound = (id: string) => failure('not-found', `no drop ${id} addressed to you`, 'List your drops with `notre drop list` and use one of those ids.')

const forbidden = (message: string, hint: string) => failure('forbidden', message, hint)

const invalid = (message: string, hint: string) => failure('invalid', message, hint)

const storageOf = (message: string, hint: string) => failure('storage', message, hint)

/** What paired-servers says when a machine refused or missed a call: its words, passed on as they are. */
const ServerRefusal = Schema.decodeUnknownOption(
  Schema.Struct({
    _tag: Schema.Literal('OperationFailed'),
    error: Schema.Struct({ _tag: Schema.Literal('WebServerFailure'), message: Schema.String, hint: Schema.String }),
  }),
)
/** The far side's own `drop.send` answer: the metadata it stored, so the sent row shows what arrived there. */
const SentAnswer = Schema.decodeUnknownOption(
  Schema.Struct({
    drop: Schema.Struct({ name: Schema.NullOr(Schema.String), size: Schema.Int, mediaType: Schema.NullOr(Schema.String), viewOnce: Schema.Boolean }),
  }),
)

const sizeBucket = (bytes: number): string => {
  if (bytes < 1_024) return '<1KiB'
  if (bytes < 65_536) return '<64KiB'
  if (bytes < 1_048_576) return '<1MiB'
  return '<20MiB'
}

const encoder = new TextEncoder()

/** The sealed payload's header, checked against the row before a secret is stored. */
const checkHeader = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      v: Schema.Literal(1),
      dropId: Schema.String,
      recipient: Schema.String,
      kind: Schema.Literal('secret'),
      expiresAt: Schema.Number,
    }),
  ),
)

const Artifact = Schema.decodeUnknownOption(
  Schema.Struct({ id: Schema.String, mediaType: Schema.String, size: Schema.Number, name: Schema.NullOr(Schema.String) }),
)
const SecretsSet = Schema.decodeUnknownOption(Schema.Struct({ alias: Schema.String, reference: Schema.String, store: Schema.String, location: Schema.String }))
const Me = Schema.decodeUnknownOption(Schema.Struct({ installationOwner: Schema.Boolean }))

const decodeSome = <A>(option: Option.Option<A>, what: string): Effect.Effect<A, DropFailure> =>
  Option.isSome(option)
    ? Effect.succeed(option.value)
    : Effect.fail(storageOf(`${what} answered an unexpected shape`, `Check that the ${what} plugin is up to date, then retry.`))

type DropCrypto = KeyAgreement.KeyAgreement | Kdf.Kdf | Aead.Aead | SecureRandom.SecureRandom

/** The `artifacts.put` input this plugin sends; optional properties are added only when present. */
interface ArtifactPutRequest {
  base64: string
  name: string
  holder: string
  ttlSeconds: number
  mediaType?: string
}

/** The `secrets.set` input this plugin sends; the alias is added only when accept names one. */
interface SecretSetRequest {
  value: string
  for: string
  replace: true
  alias?: string
}

export interface DropPluginDeps {
  readonly settings: ResolvedDropOptions
  readonly store: DropStore
  readonly bus: EventBusShape
  readonly secrets: SecretsShape
  readonly crypto: Context.Context<DropCrypto>
  readonly now: Effect.Effect<number>
  readonly random: SecureRandom.SecureRandom['Service']
}

const makeDrop = (deps: DropPluginDeps) => {
  const { settings, store, bus, secrets } = deps
  const provideCrypto = <A, E>(effect: Effect.Effect<A, E, DropCrypto>) => Effect.provideContext(effect, deps.crypto)

  const newId = Effect.map(deps.random.randomBytes(16), bytes => `drp_${encodeBase32(bytes)}`)

  /** Expired rows go on every drop call, bounded: one call never sweeps a whole table. */
  const sweep = (now: number) =>
    store.sweep({ now, limit: sweepLimit }).pipe(
      Effect.flatMap(expired =>
        Effect.forEach(
          expired,
          row =>
            Effect.gen(function* () {
              yield* store.appendEvent({ drop: row.id, at: now, event: 'expired', actor: 'system', targetKind: row.targetKind })
              yield* Effect.logDebug(`drop: expired ${row.id}`)
            }),
          { discard: true },
        ),
      ),
      Effect.withSpan('drop expire'),
    )

  const decodeHeader = (envelope: { readonly header: string }): Effect.Effect<{ dropId: string; recipient: string; expiresAt: number }, DropFailure> =>
    Effect.gen(function* () {
      const bytes = yield* Effect.fromResult(Base64Url.decode(envelope.header)).pipe(
        Effect.mapError(() => invalid('the sealed envelope header is not base64url', 'Seal the secret again with the recipient key from `drop.keys.get`.')),
      )
      return yield* decodeSome(checkHeader(new TextDecoder().decode(bytes)), 'the sealed envelope header')
    })

  const recipientKeyOf = (recipient: string, recipientKind: ResolvedTarget['recipientKind']) =>
    Effect.flatMap(store.keyOf(recipient), key => {
      if (key !== undefined) return Effect.succeed(key)
      const who = recipientKind === 'device' ? 'that device' : recipientKind === 'peer' ? 'that installation' : 'that person'
      return Effect.fail(
        failure(
          'no-recipient-key',
          `${who} has no drop key yet, so it cannot be sent a secret`,
          `Ask them to open notrecode once on that device (the browser registers its key then), or send the text instead.`,
        ),
      )
    })

  /** The installation's private key, read through the runtime `Secrets`; the value stays `Redacted` and never prints. */
  const installationKey = secrets.resolve('secret:DROP_KEY').pipe(
    Effect.mapError<{ readonly hint: string }, DropFailure>(error =>
      failure(
        'no-recipient-key',
        'this installation has no drop key yet, so it cannot open a secret here',
        `${error.hint} (the key is stored as secret:DROP_KEY)`,
      ),
    ),
    Effect.map(Redacted.value),
  )

  const notify = (options: {
    readonly drop: Drop
    readonly recipient: string
    readonly recipientKind: 'device' | 'human' | 'peer'
    readonly note: string | null
    readonly text: string | null
    readonly senderLabel: string
    readonly thread: string | null
  }) =>
    Effect.gen(function* () {
      if (options.recipientKind === 'peer') return
      const kindLabel = options.drop.kind === 'secret' ? 'a secret' : options.drop.kind === 'file' ? 'a file' : 'a text'
      const preview = settings.preview && options.drop.kind === 'text' && options.text !== null ? options.text.slice(0, maxPreviewChars) : undefined
      const notice: DropNotice = {
        participant: { id: options.recipient },
        title: `${options.senderLabel} sent you ${kindLabel}`,
        body: options.note ?? preview ?? 'Open it in notrecode.',
        url: `/?drop=${options.drop.id}`,
        thread: options.thread,
        drop: options.drop.id,
      }
      // Best effort by the neutral contract: the drop row is the record, and a center that refuses the event changes nothing.
      yield* publishDropNotice(notice)
    }).pipe(Effect.withSpan('drop notify', { attributes: { drop: options.drop.id } }))

  /**
   * The peer half: a queued row is delivered over the federation seam, and a peer's hand-over lands here as `delivered`.
   * The bus publish is the same topic `drop.watch` follows, so an arrival on this installation behaves like a local one.
   */
  const outbox = makeDropOutbox({
    settings,
    store,
    now: deps.now,
    announce: arrival => Effect.asVoid(bus.publish(dropTopic, arrival)),
  })

  /**
   * A channel send: the owner only, text or a file within the limits, handed to the plugin that delivers that channel
   * (`drop.channel.deliver`). The row keeps metadata only, since the bytes now live on the channel's side.
   */
  const sendToChannel = (options: {
    readonly input: typeof dropSend.input.Type
    readonly target: { readonly channel: string; readonly address: string }
    readonly caller: Caller
    readonly now: number
  }) =>
    Effect.gen(function* () {
      const { input, target, caller, now } = options
      const kernel = yield* Kernel
      if (caller.kind === 'agent')
        return yield* failure(
          'agent-refused',
          `an agent may not send over the ${target.channel} channel`,
          'Ask the person to send it (`notre drop send`), or drop it to the owner’s devices instead.',
        )
      if (isGuestSubject(caller.id) || ((yield* CallerGrant) !== undefined && !(yield* CallerOwner)))
        return yield* forbidden(`only the installation owner may send over the ${target.channel} channel`, 'Ask the installation owner to send it.')
      const payload = input.payload
      if (payload.kind === 'secret')
        return yield* invalid(
          `the ${target.channel} channel carries text and files, never a secret`,
          'Send the secret to a paired device or a thread participant instead.',
        )
      const size = payload.kind === 'text' ? encoder.encode(payload.text).length : base64Bytes(payload.base64)
      if (payload.kind === 'text' && size > textLimitBytes)
        return yield* failure(
          'too-large',
          `the text is ${size} bytes, above the ${textLimitBytes}-byte limit`,
          'Send it as a file instead (`notre drop send <target> <file>`).',
        )
      if (payload.kind === 'file' && size > settings.maxBytes)
        return yield* failure(
          'too-large',
          `the file is ${size} bytes, above this installation’s ${settings.maxBytes}-byte drop limit`,
          'Send a smaller file (compress it, or split it), or raise `drop.maxBytes` up to the artifacts limit in the plugin config.',
        )
      const id = input.id ?? (yield* newId)
      const name = payload.kind === 'file' ? safeFileName(payload.name) : null
      yield* kernel
        .invoke(dropChannelDeliver, {
          channel: target.channel,
          address: target.address,
          id,
          payload: payload.kind === 'text' ? { kind: 'text', text: payload.text } : { kind: 'file', base64: payload.base64, name: name ?? 'file' },
        })
        .pipe(
          Effect.catch(error =>
            Schema.is(DropFailure)(error)
              ? Effect.fail(error)
              : isUnknownOperation(error) || isMissingImpl(error)
                ? Effect.fail(
                    invalid(
                      `no enabled plugin delivers \`${target.channel}\``,
                      'See which plugins are on with `notre plugins list`, then enable the one for that channel.',
                    ),
                  )
                : Effect.fail(storageOf(`the ${target.channel} channel did not take the drop`, 'Run `notre doctor`, then retry.')),
          ),
        )
      const ttlSeconds = input.ttlSeconds ?? settings.ttlSeconds
      const stored: StoredDrop = {
        id,
        recipient: `channel:${target.channel}:${target.address}`,
        sender: caller.id,
        targetKind: 'channel',
        kind: payload.kind,
        name,
        size,
        risky: name !== null && riskyFileName(name),
        mediaType: null,
        thread: input.thread ?? null,
        note: input.note ?? null,
        status: 'delivered',
        viewOnce: false,
        text: null,
        artifact: null,
        envelope: null,
        createdAt: now,
        expiresAt: input.expiresAt ?? now + ttlSeconds * 1_000,
      }
      yield* store.insert(stored)
      yield* store.appendEvent({ drop: id, at: now, event: 'sent', actor: caller.id, targetKind: 'channel' })
      yield* store.appendEvent({ drop: id, at: now, event: 'delivered', actor: caller.id, targetKind: 'channel' })

      return { drop: viewOf(stored) }
    })

  /**
   * One of the owner's machines (`web.servers`): the drop is handed over the link paired-servers keeps, as
   * `drop.send { target: { kind: 'self' } }` there, so it lands in the owner's own inbox on that machine and its
   * notification fires there. No share step: a paired server is the owner's fleet (Taildrop's own-devices rule), and
   * paired-servers' own guard admits only a caller rooted at the owner. Text and files only until that machine has a
   * key to seal to (plans/work/drop-finish.md F5). The row here keeps metadata only; the payload lives on that machine.
   */
  const sendToServer = (options: { readonly input: typeof dropSend.input.Type; readonly server: string; readonly caller: Caller; readonly now: number }) =>
    Effect.gen(function* () {
      const { input, server, caller, now } = options
      const kernel = yield* Kernel
      if (!(yield* callerRootedAtOwner))
        return yield* forbidden(
          `only the owner may drop to their machine ${server}`,
          'Ask the owner to send it, or drop to a participant of a thread you share.',
        )
      const payload = input.payload
      if (payload.kind === 'secret')
        return yield* invalid(
          `a secret cannot go to ${server} yet: that machine has no drop key this installation can seal to`,
          'Send it as a text instead, or send it from that machine to a device paired there.',
        )
      const size = payload.kind === 'text' ? encoder.encode(payload.text).length : base64Bytes(payload.base64)
      if (payload.kind === 'text' && size > textLimitBytes)
        return yield* failure(
          'too-large',
          `the text is ${size} bytes, above the ${textLimitBytes}-byte limit`,
          'Send it as a file instead (`notre drop send <target> <file>`).',
        )
      if (payload.kind === 'file' && size > settings.maxBytes)
        return yield* failure(
          'too-large',
          `the file is ${size} bytes, above this installation’s ${settings.maxBytes}-byte drop limit`,
          'Send a smaller file (compress it, or split it), or raise `drop.maxBytes` up to the artifacts limit in the plugin config.',
        )
      const ttlSeconds = input.ttlSeconds ?? settings.ttlSeconds
      const expiresAt = input.expiresAt ?? now + ttlSeconds * 1_000
      if (expiresAt <= now || expiresAt > now + maxTtlSeconds * 1_000)
        return yield* invalid('the drop would expire now or live longer than a week', `Set \`ttlSeconds\` between ${minTtlSeconds} and ${maxTtlSeconds}.`)
      const id = input.id ?? (yield* newId)
      const name = payload.kind === 'file' ? safeFileName(payload.name) : null
      const remote = {
        target: { kind: 'self' as const },
        payload,
        expiresAt,
        ...(input.note === undefined ? {} : { note: input.note }),
        ...(input.viewOnce === undefined ? {} : { viewOnce: input.viewOnce }),
      }
      const answer = yield* kernel.invokeEncoded('web.serverInvoke', { server, operation: 'drop.send', input: remote }).pipe(
        Effect.catch((error: unknown) => {
          if (isUnknownOperation(error))
            return Effect.fail(
              invalid(
                'the paired-servers plugin is off, so no machine of yours can be reached',
                'Enable it with `notre plugins enable paired-servers`, then pair the machine with `notre servers add`.',
              ),
            )
          if (isDenied(error)) return Effect.fail(forbidden(`only the owner may drop to their machine ${server}`, 'Ask the owner to send it.'))
          const told = ServerRefusal(error)
          return Effect.fail(
            failure(
              'unreachable',
              Option.isSome(told) ? told.value.error.message : `${server} did not take the drop`,
              Option.isSome(told) ? told.value.error.hint : `Check that ${server} is running (\`notre web servers\`), then retry.`,
            ),
          )
        }),
      )
      const delivered = SentAnswer(answer)
      const stored: StoredDrop = {
        id,
        recipient: `server:${server}`,
        sender: caller.id,
        targetKind: 'server',
        kind: payload.kind,
        name: Option.isSome(delivered) ? delivered.value.drop.name : name,
        size: Option.isSome(delivered) ? delivered.value.drop.size : size,
        risky: name !== null && riskyFileName(name),
        mediaType: Option.isSome(delivered) ? delivered.value.drop.mediaType : null,
        thread: input.thread ?? null,
        note: input.note ?? null,
        status: 'delivered',
        viewOnce: Option.isSome(delivered) ? delivered.value.drop.viewOnce : false,
        text: null,
        artifact: null,
        envelope: null,
        createdAt: now,
        expiresAt,
      }
      yield* store.insert(stored)
      yield* store.appendEvent({ drop: id, at: now, event: 'sent', actor: caller.id, targetKind: 'server' })
      yield* store.appendEvent({ drop: id, at: now, event: 'delivered', actor: caller.id, targetKind: 'server' })

      return { drop: viewOf(stored) }
    }).pipe(Effect.withSpan('drop send server'))

  const send = (input: typeof dropSend.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const caller: Caller = invocation.participant
      const now = yield* deps.now
      const kernel = yield* Kernel
      yield* sweep(now)
      if (input.target.kind === 'channel') return yield* sendToChannel({ input, target: input.target, caller, now })
      if (input.target.kind === 'server') return yield* sendToServer({ input, server: input.target.server, caller, now })
      const resolved = yield* resolveTarget({ kernel, store, target: input.target, caller, now })

      const ttlSeconds = input.ttlSeconds ?? settings.ttlSeconds
      const expiresAt = input.expiresAt ?? now + ttlSeconds * 1_000
      if (expiresAt <= now)
        return yield* invalid('the drop would already be expired', `Pass a future expiry, or a TTL between ${minTtlSeconds} and ${maxTtlSeconds} seconds.`)
      if (expiresAt > now + maxTtlSeconds * 1_000)
        return yield* invalid('the drop would live longer than a week', `Set \`ttlSeconds\` to at most ${maxTtlSeconds} (7 days).`)
      const id = input.id ?? (yield* newId)
      const viewOnce = input.viewOnce ?? input.payload.kind === 'secret'

      let text: string | null = null
      let artifact: string | null = null
      let name: string | null = null
      let risky = false
      let mediaType: string | null = null
      let size = 0
      let envelope: SealedEnvelope | null = null

      if (input.payload.kind === 'text') {
        const bytes = encoder.encode(input.payload.text).length
        if (bytes > textLimitBytes)
          return yield* failure(
            'too-large',
            `the text is ${bytes} bytes, above the ${textLimitBytes}-byte limit`,
            'Send it as a file instead (`notre drop send <target> <file>`).',
          )
        text = input.payload.text
        size = bytes
      }

      if (input.payload.kind === 'file') {
        const bytes = base64Bytes(input.payload.base64)
        if (bytes > settings.maxBytes)
          return yield* failure(
            'too-large',
            `the file is ${bytes} bytes, above this installation’s ${settings.maxBytes}-byte drop limit`,
            'Send a smaller file (compress it, or split it), or raise `drop.maxBytes` up to the artifacts limit in the plugin config.',
          )
        name = safeFileName(input.payload.name)
        risky = riskyFileName(name)
        size = bytes
        const putInput: ArtifactPutRequest = {
          base64: input.payload.base64,
          name,
          holder: `drop:${id}`,
          ttlSeconds: Math.max(1, Math.ceil((expiresAt - now) / 1_000)),
        }
        if (input.payload.mediaType !== undefined) putInput.mediaType = input.payload.mediaType
        const put = yield* kernel.invokeEncoded('artifacts.put', putInput).pipe(
          Effect.catch(error => {
            if (isUnknownOperation(error))
              return Effect.fail(
                storageOf(
                  'the artifacts plugin is not loaded, so a file cannot be stored',
                  'Enable it with `notre plugins enable artifacts`, or send text instead.',
                ),
              )
            return Effect.fail(storageOf('the file could not be stored', 'Run `notre doctor`, or send a smaller file.'))
          }),
        )
        const stored = yield* decodeSome(Artifact(put), 'artifacts.put')
        artifact = stored.id
        mediaType = stored.mediaType
        size = stored.size
        if (stored.name !== null) name = stored.name
      }

      if (input.payload.kind === 'secret') {
        size = 0
        const secret = input.payload
        envelope =
          'envelope' in secret
            ? secret.envelope
            : yield* Effect.gen(function* () {
                if (isGuestSubject(caller.id) || ((yield* CallerGrant) !== undefined && !(yield* CallerOwner)))
                  return yield* forbidden(
                    'this session cannot send a secret from the installation’s secret store',
                    'Ask the installation owner to send it, or send a locally sealed secret instead.',
                  )
                if (input.approveSecret !== true && !(yield* callerIsPerson))
                  return yield* forbidden(
                    'a stored secret sent by anyone but the person needs their explicit permission for that call',
                    'Ask the person with a question, and pass `approveSecret: true` when they asked for this exact secret to be sent.',
                  )
                const recipientKey = yield* recipientKeyOf(resolved.recipient, resolved.recipientKind)
                const value = yield* secrets
                  .resolve(secret.ref)
                  .pipe(Effect.mapError(error => invalid(`the secret could not be resolved: ${error.message}`, error.hint)))
                return yield* provideCrypto(
                  seal({
                    recipientKey,
                    header: { v: 1, dropId: id, recipient: resolved.recipient, kind: 'secret', expiresAt },
                    plaintext: encoder.encode(Redacted.value(value)),
                  }),
                )
              })
        const header = yield* decodeHeader(envelope)
        if (header.dropId !== id || header.recipient !== resolved.recipient || header.expiresAt !== expiresAt)
          return yield* invalid(
            'the sealed envelope was made for another drop, recipient or expiry',
            'Seal it again with this drop’s id, its recipient and its expiry (`drop.keys.get`, then `seal()`).',
          )
      }

      const status: Drop['status'] = resolved.recipientKind === 'peer' ? 'queued' : 'delivered'
      const stored: StoredDrop = {
        id,
        recipient: resolved.recipient,
        sender: caller.id,
        targetKind: input.target.kind,
        kind: input.payload.kind,
        name,
        size,
        risky,
        mediaType,
        thread: resolved.thread ?? input.thread ?? null,
        note: input.note ?? null,
        status,
        viewOnce,
        text,
        artifact,
        envelope,
        createdAt: now,
        expiresAt,
      }
      yield* store.insert(stored)
      yield* store.appendEvent({ drop: id, at: now, event: 'sent', actor: caller.id, targetKind: stored.targetKind })
      if (status === 'delivered') yield* store.appendEvent({ drop: id, at: now, event: 'delivered', actor: caller.id, targetKind: stored.targetKind })
      if (resolved.recipientKind !== 'peer') yield* bus.publish(dropTopic, { id, recipient: resolved.recipient })

      // A peer target is queued first, then delivered here, so a send answers what actually happened to the row; a
      // failure leaves it queued with the reason in the drain's report, never a lost send.
      const attempted =
        status === 'queued'
          ? yield* outbox
              .deliver({ id, now })
              .pipe(Effect.catch(error => Effect.succeed({ status: 'failed' as const, reason: error.message, hint: error.hint })))
          : undefined
      const finalStatus: Drop['status'] = attempted?.status === 'delivered' ? 'delivered' : status

      const drop = viewOf({ ...stored, status: finalStatus })
      const senderLabel = yield* labelOf(kernel, caller.id)
      yield* notify({ drop, recipient: resolved.recipient, recipientKind: resolved.recipientKind, note: stored.note, text, senderLabel, thread: stored.thread })

      return { drop }
    }).pipe(
      Effect.withSpan('drop send', {
        attributes: {
          targetKind: input.target.kind,
          payloadKind: input.payload.kind,
          sizeBucket: sizeBucket(
            input.payload.kind === 'file' ? base64Bytes(input.payload.base64) : input.payload.kind === 'text' ? encoder.encode(input.payload.text).length : 0,
          ),
        },
      }),
    )

  const list = (input: typeof dropList.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      yield* sweep(now)
      const rows = yield* store.list({ owner: invocation.participant.id, box: input.box, now, limit: input.limit ?? defaultListLimit })

      return { drops: rows.map(viewOf) }
    })

  const open = (input: typeof dropOpen.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = invocation.participant.id
      const now = yield* deps.now
      const found = yield* store.find(input.id)
      if (found === undefined) return yield* notFound(input.id)
      if (found.recipient !== recipient)
        return yield* forbidden(`drop ${input.id} is not addressed to you`, 'Open your own drops (`notre drop list`); a drop belongs to one recipient.')
      if (found.expiresAt <= now) {
        yield* store.removeExpired({ id: found.id, now })
        yield* store.appendEvent({ drop: found.id, at: now, event: 'expired', actor: 'system', targetKind: found.targetKind })
        return yield* failure('expired', `drop ${input.id} expired at ${new Date(found.expiresAt).toISOString()}`, 'Ask the sender to send it again.')
      }
      if (found.status === 'revoked' || found.status === 'declined')
        return yield* failure('not-found', `drop ${input.id} was ${found.status}`, 'Ask the sender to send it again.')
      if (found.status === 'accepted')
        return yield* failure(
          'not-found',
          `drop ${input.id} was already accepted into this installation’s secret store`,
          'Find the value with `notre secrets list`, or ask the sender to send it again.',
        )
      if (found.kind === 'secret' && found.envelope === null)
        return yield* failure('not-found', `drop ${input.id} carries no secret envelope any more`, 'Ask the sender to send it again.')

      const consumed = found.viewOnce ? yield* store.consume({ id: found.id, recipient, now }) : undefined
      const row = consumed ?? found
      let payload: OpenedPayload
      if (row.kind === 'text') payload = { kind: 'text', text: row.text ?? '' }
      else if (row.kind === 'file')
        payload = {
          kind: 'file',
          artifact: row.artifact ?? '',
          name: row.name ?? 'file',
          mediaType: row.mediaType ?? 'application/octet-stream',
          size: row.size,
          risky: row.risky,
        }
      else {
        if (row.envelope === null)
          return yield* failure('not-found', `drop ${input.id} carries no secret envelope any more`, 'Ask the sender to send it again.')
        payload = { kind: 'secret', envelope: row.envelope }
      }
      if (consumed === undefined) yield* store.setStatus({ id: row.id, status: 'opened', clearPayload: false })
      yield* store.appendEvent({ drop: row.id, at: now, event: 'opened', actor: recipient, targetKind: row.targetKind })

      return { drop: { ...viewOf(row), status: 'opened' as const }, payload }
    }).pipe(Effect.withSpan('drop open', { attributes: { drop: input.id } }))

  const accept = (input: typeof dropAccept.input.Type) =>
    Effect.gen(function* () {
      if ((yield* CallerGrant) !== undefined && !(yield* CallerOwner))
        return yield* forbidden('this session cannot write to the installation’s secret store', 'Open the drop on the device that registered its key.')
      const invocation = yield* CurrentInvocation
      const recipient = invocation.participant.id
      const now = yield* deps.now
      const kernel = yield* Kernel
      const found = yield* store.find(input.id)
      if (found === undefined) return yield* notFound(input.id)
      if (found.recipient !== recipient) return yield* forbidden(`drop ${input.id} is not addressed to you`, 'Only its recipient can accept a drop.')
      if (found.expiresAt <= now) {
        yield* store.removeExpired({ id: found.id, now })
        yield* store.appendEvent({ drop: found.id, at: now, event: 'expired', actor: 'system', targetKind: found.targetKind })
        return yield* failure('expired', `drop ${input.id} expired at ${new Date(found.expiresAt).toISOString()}`, 'Ask the sender to send it again.')
      }
      if (found.kind !== 'secret' || found.envelope === null)
        return yield* invalid(`drop ${input.id} is not a secret with an envelope`, 'Use `notre drop open <id>` for a text or a file.')
      if (found.status === 'accepted')
        return yield* failure(
          'not-found',
          `drop ${input.id} was already accepted`,
          'Find the value with `notre secrets list`, or ask the sender to send it again.',
        )

      yield* sweep(now)
      const privateKey = yield* installationKey
      const plaintext = yield* provideCrypto(
        openEnvelope({ privateKey, envelope: found.envelope, expect: { dropId: found.id, recipient, expiresAt: found.expiresAt } }),
      )
      const value = new TextDecoder().decode(plaintext)
      const setInput: SecretSetRequest = { value, for: 'drop', replace: true }
      if (input.alias !== undefined) setInput.alias = input.alias
      const written = yield* Participants.asPartOf('drop')(kernel.invokeEncoded('secrets.set', setInput)).pipe(
        Effect.catch(error => {
          if (isUnknownOperation(error))
            return Effect.fail(
              failure(
                'no-secret-store',
                'no secret store is loaded, so the secret cannot be kept after this call; nothing was decrypted or lost',
                'Enable it with `notre plugins enable secret-stores` (or `notre secrets set DROP_KEY`) and accept again.',
              ),
            )
          return Effect.fail(
            storageOf(
              'the secret could not be written to this installation’s secret store',
              'Run `notre doctor` to check the secret stores, then accept again.',
            ),
          )
        }),
      )
      const stored = yield* decodeSome(SecretsSet(written), 'secrets.set')
      yield* store.clearEnvelope(found.id)
      yield* store.setStatus({ id: found.id, status: 'accepted', clearPayload: false })
      yield* store.appendEvent({ drop: found.id, at: now, event: 'accepted', actor: recipient, targetKind: found.targetKind })

      return {
        drop: { ...viewOf(found), status: 'accepted' as const },
        alias: stored.alias,
        reference: stored.reference,
        store: stored.store,
        location: stored.location,
      }
    }).pipe(Effect.withSpan('drop accept', { attributes: { drop: input.id } }))

  const decline = (input: typeof dropDecline.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      yield* sweep(now)
      const found = yield* store.find(input.id)
      if (found === undefined) return yield* notFound(input.id)
      if (found.recipient !== invocation.participant.id)
        return yield* forbidden(`drop ${input.id} is not addressed to you`, 'Only its recipient can decline it.')
      yield* store.setStatus({ id: found.id, status: 'declined', clearPayload: true })
      yield* store.appendEvent({ drop: found.id, at: now, event: 'declined', actor: invocation.participant.id, targetKind: found.targetKind })

      return { drop: { ...viewOf(found), status: 'declined' as const } }
    })

  const revoke = (input: typeof dropRevoke.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      yield* sweep(now)
      const found = yield* store.find(input.id)
      if (found === undefined) return yield* notFound(input.id)
      if (found.sender !== invocation.participant.id) return yield* forbidden(`drop ${input.id} was not sent by you`, 'Only its sender can revoke it.')
      if (found.status === 'opened' || found.status === 'accepted')
        return yield* forbidden(`drop ${input.id} was already ${found.status}, so it cannot be revoked`, 'Ask the recipient to delete it.')
      yield* store.setStatus({ id: found.id, status: 'revoked', clearPayload: true })
      yield* store.appendEvent({ drop: found.id, at: now, event: 'revoked', actor: invocation.participant.id, targetKind: found.targetKind })

      return { drop: { ...viewOf(found), status: 'revoked' as const } }
    })

  const keysRegister = (input: typeof dropKeysRegister.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      const raw = yield* Effect.fromResult(Base64Url.decode(input.key)).pipe(
        Effect.mapError(() => invalid('the key is not base64url', 'Send the X25519 public key as base64url, 32 bytes.')),
      )
      if (raw.length !== 32) return yield* invalid('the key is not a 32-byte X25519 public key', 'Send the X25519 public key as base64url, 32 bytes.')
      yield* KeyAgreement.publicKey(KeyAgreement.x25519, raw).pipe(
        Effect.provideContext(deps.crypto),
        Effect.mapError(() =>
          invalid('the key is not a valid X25519 public key', 'Register the public key your browser generated; it never leaves the device.'),
        ),
      )
      const canonical = Base64Url.encode(raw)
      const participant = invocation.participant.id
      yield* store.putKey({ participant, key: canonical, now })

      return { participant, key: canonical, registeredAt: now }
    }).pipe(Effect.withSpan('drop key register'))

  const keysGet = (input: typeof dropKeysGet.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      const resolved = yield* resolveTarget({ kernel: yield* Kernel, store, target: input.target, caller: invocation.participant, now })
      const key = yield* store.keyOf(resolved.recipient)

      return { participant: resolved.recipient, key: key ?? null }
    })

  const targets = (input: typeof dropTargets.input.Type) =>
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const now = yield* deps.now
      const found = yield* listTargets({
        kernel: yield* Kernel,
        store,
        caller: invocation.participant,
        now,
        query: input.query,
        thread: input.thread,
        limit: input.limit ?? defaultListLimit,
      })

      return { targets: found }
    })

  /** The installation owner: `members.me` when it answers, the local participant when no membership plugin is loaded. */
  const requireOwner = Effect.gen(function* () {
    const invocation = yield* CurrentInvocation
    const kernel = yield* Kernel
    const me = yield* kernel.invokeEncoded('members.me', {}).pipe(
      Effect.map(output => Me(output)),
      Effect.catch(error =>
        isUnknownOperation(error)
          ? Effect.succeed(Option.none<{ readonly installationOwner: boolean }>())
          : Effect.fail(storageOf('membership could not be checked', 'Check that the members plugin is up to date, then retry.')),
      ),
    )
    if (Option.isSome(me) && me.value.installationOwner) return
    if (Option.isNone(me) && invocation.participant.id === 'local' && Participants.actsAsPerson(invocation.participant)) return
    return yield* forbidden(
      'only the installation owner may read the drop audit trail',
      'Ask the owner to run `notre drop audit`, or check it from their session.',
    )
  })

  const audit = (input: typeof dropAudit.input.Type) =>
    Effect.gen(function* () {
      yield* requireOwner
      const events = yield* store.events({ drop: input.drop, limit: input.limit ?? 100 })

      return { events }
    })

  /**
   * The timeline's half: the newest audit rows as entries, metadata only. No owner check here — `activity.list` decides
   * who may read a kind, and a drop row never carries a payload to leak.
   */
  const scan = (input: ScanInput) => Effect.map(store.events({ limit: input.limit }), events => dropActivity(input, events))

  /** Subscribe first, then the snapshot: an arrival committed in between is in the snapshot or triggers a re-read. */
  const watch = Stream.unwrap(
    Effect.gen(function* () {
      const invocation = yield* CurrentInvocation
      const recipient = invocation.participant.id
      const notices = yield* bus.subscribe(dropTopic)
      const now = yield* deps.now
      yield* sweep(now)
      const pending = yield* store.list({ owner: recipient, box: 'inbox', now, limit: defaultListLimit })

      const snapshot: DropWatchEvent = { kind: 'snapshot', drops: pending.map(viewOf) }
      const arrivals = notices.pipe(
        Stream.filter(delivery => delivery._tag === 'Lagged' || delivery.value.recipient === recipient),
        Stream.mapEffect(notice =>
          Effect.gen(function* () {
            if (notice._tag === 'Lagged') {
              const rows = yield* store.list({ owner: recipient, box: 'inbox', now: yield* deps.now, limit: defaultListLimit })
              return { kind: 'snapshot' as const, drops: rows.map(viewOf) } satisfies DropWatchEvent
            }
            const row = yield* store.find(notice.value.id)

            return row === undefined || row.recipient !== recipient ? undefined : ({ kind: 'arrived' as const, drops: [viewOf(row)] } satisfies DropWatchEvent)
          }),
        ),
        Stream.filter((event): event is NonNullable<typeof event> => event !== undefined),
      )
      return Stream.concat(Stream.succeed(snapshot), arrivals)
    }),
  )

  return { send, list, watch, open, accept, decline, revoke, keysRegister, keysGet, targets, audit, scan, drain: outbox.drain, receive: outbox.receive }
}

/** Only a person opens or accepts a secret unless `drop.agentSecrets` is on: the guard runs before the store is touched. */
const secretGuardOf = (options: { readonly store: DropStore; readonly settings: ResolvedDropOptions }) => {
  const guard = (input: { readonly id: string }) =>
    Effect.gen(function* () {
      if (options.settings.agentSecrets || (yield* callerIsPerson)) return Verdict.allow
      const found = yield* options.store.find(input.id).pipe(Effect.option)

      if (Option.isNone(found) || found.value === undefined)
        return Verdict.deny('agent-refused: the drop could not be checked, so only a person may open it; ask the person to open it in the inbox')
      if (found.value.kind !== 'secret') return Verdict.allow
      return Verdict.deny('agent-refused: a person opens a secret; ask the person to open it in the inbox, or enable drop.agentSecrets')
    })
  return guard
}

export const makeDropPlugin = (options: DropPluginOptions = {}) =>
  definePlugin({
    id: 'drop',
    version: '0.1.0',
    operations: [...operations, dropPeerDeliver, dropOutboxDrain, dropChannelDeliver],
    setup: Effect.gen(function* () {
      const settings = resolveDropOptions(yield* Schema.decodeUnknownEffect(DropOptions)(options))
      const sql = yield* SqlClient.SqlClient
      const store = yield* makeDropStore(sql)
      const bus = yield* EventBus
      const secrets = yield* Secrets
      const crypto = yield* Layer.build(DropCryptoLayer)
      const random = Context.get(crypto, SecureRandom.SecureRandom)
      const now = options.now ?? Clock.currentTimeMillis
      const drop = makeDrop({ settings, store, bus, secrets, crypto, now, random })
      const guardSecret = secretGuardOf({ store, settings })

      return [
        contribute(dropSend).impl({ name: 'sqlite', strength: 'default', run: drop.send }),
        contribute(dropList).impl({ name: 'sqlite', strength: 'default', run: drop.list }),
        contribute(dropWatch).impl({ name: 'sqlite', strength: 'default', run: () => drop.watch }),
        contribute(dropOpen).admit({ name: 'no-agent-secrets', guard: guardSecret }),
        contribute(dropOpen).impl({ name: 'sqlite', strength: 'default', run: drop.open }),
        contribute(dropAccept).admit({ name: 'no-agent-secrets', guard: guardSecret }),
        contribute(dropAccept).impl({ name: 'sqlite', strength: 'default', run: drop.accept }),
        contribute(dropDecline).impl({ name: 'sqlite', strength: 'default', run: drop.decline }),
        contribute(dropRevoke).impl({ name: 'sqlite', strength: 'default', run: drop.revoke }),
        contribute(dropKeysRegister).impl({ name: 'sqlite', strength: 'default', run: drop.keysRegister }),
        contribute(dropKeysGet).impl({ name: 'sqlite', strength: 'default', run: drop.keysGet }),
        contribute(dropTargets).impl({ name: 'sqlite', strength: 'default', run: drop.targets }),
        contribute(dropAudit).impl({ name: 'sqlite', strength: 'default', run: drop.audit }),
        // Peer delivery (D5): the sender's drain, and the inbound hand-over the federation allowlist names below.
        contribute(dropOutboxDrain).impl({ name: 'sqlite', strength: 'default', run: drop.drain }),
        contribute(dropPeerDeliver).impl({ name: 'sqlite', strength: 'default', run: drop.receive }),
        // The inbound half is reachable only from another installation: one resource-free entry in the federation peer
        // allowlist, selected by id so drop loads without the federation plugin.
        contributeEach({
          select: operation => operation.id === 'peers.operations',
          build: () => ({
            phase: 'finalize',
            name: 'drop-peer',
            map: (entries: ReadonlyArray<unknown>) => Effect.succeed([...entries, { operation: 'drop.peer.deliver' }]),
          }),
        }),
        // The activity plugin is another plugin: `contributeEach` selects its seam by id, so drop loads without it.
        contributeEach({
          select: operation => operation.id === 'activity.scan',
          build: () => ({ phase: 'impl', name: 'drop', match: { keys: [dropActivityKind] }, run: drop.scan }),
        }),
        // Its panel (J2): selected by id, not through `@notrecode/docklayout/contracts`, so a kernel without the layout
        // plugin keeps this entry and drop never depends on the layout package.
        contributeEach({
          select: operation => operation.id === 'ui.contributions',
          build: () => ({
            phase: 'finalize',
            name: 'ui-drop',
            map: (entries: ReadonlyArray<unknown>, input: { readonly slot?: string | undefined }) =>
              Effect.succeed(input.slot === undefined ? [...entries, dropsPanel] : entries),
          }),
        }),
      ]
    }),
  })
