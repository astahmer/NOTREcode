import { OperationDenied, WireError } from '@notrecode/kernel/errors'
import { type Participant } from '@notrecode/kernel/invocation'
import { Kernel } from '@notrecode/kernel/kernel-service'
import { Effect, Option, Schema, Stream } from 'effect'
import { HttpClientRequest, type HttpClientResponse } from 'effect/http'
import { type FederatedParticipant, type SignedCapability, type SignedHostRecord, resourcesAnnounce } from './contracts.ts'
import { type FederationStorageFailure, HostUnreachable, InvalidRecord, PeerCallFailed, UnknownResource } from './errors.ts'
import type { KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { ParticipantWire } from './participant.ts'
import type { PeerError } from './peer-contracts.ts'
import { type Json, withVerbatim } from './redaction.ts'
import type { FederationDeps } from './remote.ts'
import { Redirect, RequestWire, StreamLine } from './wire.ts'
import { WallClock } from '@notrecode/runtime-contracts/wall-clock'

const maxMoveHops = 3

const decodeRedirect = Schema.decodeUnknownOption(Redirect)
const decodeWireError = Schema.decodeUnknownOption(WireError)
const decodeStreamLine = Schema.decodeUnknownEffect(Schema.fromJsonString(StreamLine))
const decodeJson = Schema.decodeUnknownEffect(Schema.Json)
const decodeInfo = Schema.decodeUnknownEffect(Schema.Struct({ did: Schema.String }))

/** A peer's answer body as JSON: the one place the wire's body becomes the `Json` every decoder below reads. */
const asAnswer = (body: unknown): Json => Option.getOrElse(Schema.decodeUnknownOption(Schema.Json)(body), () => null)

/** The key a participant signs with here, and how it appears on the wire. */
interface PeerSigner {
  readonly key: KeyIdentity
  readonly wire: FederatedParticipant
}

/**
 * A did:key participant signs with its own key. Any other participant (`alice`, an agent's `agent:default`) signs with
 * the key `identities.ensure { name: <its id> }` created for it, and appears on the wire as that key's did, so app-local
 * ids can act across installations without inventing a second identity system. A plugin that calls as part of what
 * somebody asked of it (`Participants.asPartOf`) holds no key: the call goes out as theirs.
 */
const resolveSigner: (deps: FederationDeps, participant: Participant) => Effect.Effect<PeerSigner | undefined, FederationStorageFailure> = Effect.fn(
  'signer resolve',
)(function* (deps, participant) {
  const own = yield* deps.store.identityByDid(participant.id)
  if (own !== undefined) return { key: own, wire: ParticipantWire.toWire(participant, deps.identity.did) }
  const named = yield* deps.store.identityNamed(`participant:${participant.id}`)

  if (named === undefined && participant.kind === 'service' && participant.onBehalfOf !== undefined) return yield* resolveSigner(deps, participant.onBehalfOf)
  if (named === undefined) return undefined

  return { key: named, wire: ParticipantWire.toWire({ ...participant, id: named.did }, deps.identity.did) }
})

const unreachable = (url: string) => (cause: { readonly message: string }) =>
  new HostUnreachable({
    url,
    reason: cause.message,
    hint: 'check that the installation is running at the address in its owner-signed host record and that the network allows the call, then retry',
  })

/** How long one peer request may take before the host counts as unreachable. Default of `plugins.builtin.federation.config.peerTimeoutMs`. */
export const peerTimeoutDefaultMs = 10_000

/**
 * Slack added to a call that declares its own budget in its input (`workers.remote.run` ships its command's
 * `timeoutMs`): the peer deadline must never pre-empt a budget the call already carries, or a long command would be cut
 * at the peer timeout and then reported as an unreachable host.
 */
const declaredBudgetMarginMs = 5_000

const timedOut = (url: string, budgetMs: number) =>
  new HostUnreachable({
    url,
    reason: `the other installation did not answer within ${budgetMs} ms`,
    hint: `Is ${url} running \`notre serve\`? Raise plugins.builtin.federation.config.peerTimeoutMs for slow links.`,
  })

const decodeDeclaredBudget = Schema.decodeUnknownOption(Schema.Struct({ timeoutMs: Schema.Number }))

/** The budget a peer call runs under: the one it declares in its input, else the caller's, else the default. */
const budgetOf = (options: { readonly timeoutMs?: number | undefined; readonly input: Json }): number => {
  const declared = decodeDeclaredBudget(options.input)
  if (Option.isSome(declared)) return declared.value.timeoutMs + declaredBudgetMarginMs
  return options.timeoutMs ?? peerTimeoutDefaultMs
}

const noKey = (operation: string, participant: Participant) =>
  new OperationDenied({
    operationId: operation,
    reason: `participant ${participant.id} holds no key on this installation`,
    by: 'federation',
    hint: `Create one with identities.ensure { name: "${participant.id}" } (or act as a did:key participant), then share its did with the owner.`,
  })

/** JSON paths inside a request's input that leave unredacted: values the receiver already holds raw and compares exactly. */
type VerbatimPaths = ReadonlyArray<ReadonlyArray<string>>

interface SignOptions {
  readonly operation: string
  readonly input: Json
  readonly verbatim?: VerbatimPaths | undefined
  readonly participant: Participant
  readonly capability: SignedCapability | undefined
  readonly audience: string
  readonly correlationId: string
}

/**
 * Signs one request envelope; the input is redacted first, because it is about to leave this installation, except the
 * paths the caller names as verbatim (see `withVerbatim`).
 */
const signEnvelope = Effect.fn('sign envelope')(function* (
  deps: FederationDeps,
  options: SignOptions,
): Effect.fn.Return<SignedBody, OperationDenied | FederationStorageFailure> {
  const signer = yield* resolveSigner(deps, options.participant)
  if (signer === undefined) return yield* noKey(options.operation, options.participant)
  const base = {
    operation: options.operation,
    input: withVerbatim(deps.redactor.json(options.input), options.input, options.verbatim ?? []),
    participant: signer.wire,
    audience: options.audience,
    correlationId: options.correlationId,
    nonce: yield* deps.random.uuidV4(),
    issuedAt: WallClock.currentTimeMillis(),
  }

  const payload = RequestWire.encode(options.capability === undefined ? base : { ...base, capability: options.capability })
  return { payload, signature: yield* signer.key.sign(payload) }
})

/** A signed request as it goes out: the envelope and its signature. */
interface SignedBody {
  readonly payload: Json
  readonly signature: string
}

/** What a peer request carries: the signed envelope, or the empty body of a discovery call. */
type RequestBody = SignedBody | Readonly<Record<string, never>>

/**
 * One POST to a peer, bounded by `budgetMs`: a peer that accepts the connection and never answers fails as unreachable
 * instead of holding the caller for as long as the socket stays open.
 */
const post = (deps: FederationDeps, url: string, body: RequestBody, budgetMs: number) =>
  deps.client.execute(HttpClientRequest.post(url).pipe(HttpClientRequest.bodyJsonUnsafe(body))).pipe(
    Effect.mapError(unreachable(url)),
    Effect.timeout(budgetMs),
    Effect.catchTag('TimeoutError', () => Effect.fail(timedOut(url, budgetMs))),
    Effect.withSpan('federation peer request', { attributes: { url, timeoutMs: budgetMs } }),
  )

/** An answer body or a typed wire error a stream line carried: both are what a peer said when a call failed. */
type WireAnswer = Json | WireError

/** A host's typed refusal, as the local caller sees it: a denial names the host, a domain error keeps its JSON. */
const failWire = (operation: string, host: string, json: WireAnswer): Effect.Effect<never, PeerCallFailed | OperationDenied | HostUnreachable> => {
  const wire = decodeWireError(json)
  if (Option.isNone(wire)) {
    return Effect.fail(
      new HostUnreachable({
        url: host,
        reason: `the host answered ${operation} with a body this client cannot decode: ${JSON.stringify(json).slice(0, 300)}`,
        hint: 'both installations must run the same federation contract; update the lagging one and retry',
      }),
    )
  }
  const error = wire.value
  if (error._tag === 'OperationDenied') {
    return Effect.fail(new OperationDenied({ operationId: error.operationId, reason: error.reason, by: `${host}:${error.by}`, hint: error.hint }))
  }
  return decodeJson(error._tag === 'OperationFailed' ? error.error : error).pipe(
    Effect.orElseSucceed(() => null),
    Effect.flatMap(payload =>
      Effect.fail(
        new PeerCallFailed({
          operation,
          host,
          error: payload,
          hint:
            'hint' in error && typeof error.hint === 'string'
              ? error.hint
              : 'the owner installation refused the call with this error; fix the input or ask the owner',
        }),
      ),
    ),
  )
}

const knownHost = (deps: FederationDeps, resource: string): Effect.Effect<SignedHostRecord, UnknownResource | FederationStorageFailure> =>
  Effect.flatMap(deps.store.hostRecord(resource), record =>
    record === undefined
      ? Effect.fail(
          new UnknownResource({
            resource,
            reason: 'no owner-signed host record is known for this resource',
            hint: 'accept an invitation for it first (capabilities.accept, or peers.discover --accept)',
          }),
        )
      : Effect.succeed(record),
  )

interface PeerCallOptions {
  readonly resource: string
  readonly operation: string
  /** How long the peer request may take; a call whose input declares its own budget keeps it. Default: 10 000 ms. */
  readonly timeoutMs?: number | undefined
  readonly input: Json
  /** Input paths that leave unredacted; see `withVerbatim`. Default: none. */
  readonly verbatim?: VerbatimPaths | undefined
  readonly participant: Participant
  readonly correlationId: string
}

const prepared = Effect.fn('federation prepared')(function* (deps: FederationDeps, options: PeerCallOptions) {
  const host = yield* knownHost(deps, options.resource)
  if (host.record.installation === deps.identity.did) {
    return yield* new UnknownResource({
      resource: options.resource,
      reason: 'this installation hosts the resource; a call to another installation would loop back',
      hint: 'call the operation locally with the same resource id',
    })
  }
  const signer = yield* resolveSigner(deps, options.participant)
  if (signer === undefined) return yield* noKey(options.operation, options.participant)
  const capability = yield* deps.store.heldCapability({ resource: options.resource, grantee: signer.key.did })
  if (capability === undefined) {
    return yield* new OperationDenied({
      operationId: options.operation,
      reason: `no capability for ${options.resource} held by ${signer.key.did}`,
      by: 'federation',
      hint: `Ask the owner of ${options.resource} to share it with ${signer.key.did}, then accept the invitation here.`,
    })
  }
  const body = yield* signEnvelope(deps, { ...options, capability, audience: host.record.installation })

  return { host, body }
})

const announce = Effect.fn('federation announce')(function* (signed: SignedHostRecord) {
  const kernel = yield* Kernel
  yield* kernel.invoke(resourcesAnnounce, signed).pipe(Effect.ignore)
})

/** What a watch or a unary call is opening, for the move it may have to follow and the error it reports at the cap. */
interface MoveOptions {
  readonly resource: string
  readonly opening: 'call' | 'watch'
}

const movedTooOften = (options: MoveOptions) =>
  new UnknownResource({
    resource: options.resource,
    reason: `the resource moved more than ${maxMoveHops} times in one ${options.opening}`,
    hint: options.opening === 'watch' ? 're-resolve the resource and subscribe again' : 're-resolve the resource and retry',
  })

/**
 * One hop of the owner-signed redirect handshake a unary call and a watch share: a 409 carrying this resource's `Redirect`
 * is verified and stored here, so the next attempt resolves the new host and signs a fresh request for it. `true` means
 * another attempt may run; `false` means the answer is no redirect at all, which stays the caller's own error path.
 *
 * A signed record for another resource is never this resource's move: following it would make this caller sign a request
 * for an address it was never pointed at. The cap is the same one, so a host that keeps redirecting settles instead of
 * looping, and each attempt is one bounded request, never an unbounded retry.
 */
const followMove = Effect.fn('federation follow move')(function* (deps: FederationDeps, options: MoveOptions, hop: number, json: Json) {
  const redirect = decodeRedirect(json)
  if (Option.isNone(redirect)) return false
  const host = redirect.value.host
  if (host.record.resource !== options.resource) {
    return yield* new InvalidRecord({
      reason: `a 409 answer names a move of ${host.record.resource}, not of ${options.resource}`,
      hint: 'only the owner signs a move; re-resolve this resource, and ask that installation to export it again if it still redirects',
    })
  }
  if (hop >= maxMoveHops) return yield* movedTooOften(options)
  yield* announce(host)

  return true
})

/** One signed unary call to the installation hosting `resource`, following an owner-signed redirect. */
const peerCall = (deps: FederationDeps, options: PeerCallOptions): Effect.Effect<Json, PeerError | OperationDenied, Kernel> =>
  Effect.gen(function* () {
    const attempt = (hop: number): Effect.Effect<Json, PeerError | OperationDenied, Kernel> =>
      Effect.gen(function* () {
        const { host, body } = yield* prepared(deps, options)
        const response = yield* post(deps, `${host.record.url}/federation/call`, body, budgetOf(options))
        const json = asAnswer(yield* response.json.pipe(Effect.mapError(unreachable(host.record.url))))
        if (response.status === 200) return yield* decodeJson(json).pipe(Effect.mapError(error => unreachable(host.record.url)(error)))
        if (response.status === 409 && (yield* followMove(deps, { resource: options.resource, opening: 'call' }, hop, json))) {
          return yield* attempt(hop + 1)
        }
        return yield* failWire(options.operation, host.record.installation, json)
      })
    return yield* attempt(0)
  }).pipe(Effect.withSpan('federation peer call', { attributes: { operation: options.operation } }))

/** A signed subscription on the installation hosting `resource`; NDJSON lines become JSON elements. */
const peerWatch = (deps: FederationDeps, options: PeerCallOptions): Stream.Stream<Json, PeerError | OperationDenied, Kernel> =>
  Stream.unwrap(
    Effect.gen(function* () {
      const open = (
        hop: number,
      ): Effect.Effect<{ readonly host: SignedHostRecord; readonly response: HttpClientResponse.HttpClientResponse }, PeerError | OperationDenied, Kernel> =>
        Effect.gen(function* () {
          const { host, body } = yield* prepared(deps, options)
          const response = yield* post(deps, `${host.record.url}/federation/watch`, body, budgetOf(options))
          if (response.status === 200) return { host, response }
          const json = asAnswer(yield* response.json.pipe(Effect.mapError(unreachable(host.record.url))))
          // The record this installation held was stale: the old host answers with the owner-signed one, and the stream
          // opens on the host that holds the resource now.
          if (response.status === 409 && (yield* followMove(deps, { resource: options.resource, opening: 'watch' }, hop, json))) {
            return yield* open(hop + 1)
          }
          return yield* failWire(options.operation, host.record.installation, json)
        })
      const { host, response } = yield* open(0)

      return response.stream.pipe(
        Stream.mapError(unreachable(host.record.url)),
        Stream.decodeText,
        Stream.splitLines,
        Stream.filter(line => line.length > 0),
        Stream.mapEffect(line => decodeStreamLine(line).pipe(Effect.mapError(unreachable(host.record.url)))),
        Stream.mapEffect((line): Effect.Effect<Json, PeerError | OperationDenied, Kernel> => {
          if (line._tag === 'Element') return decodeJson(line.output).pipe(Effect.mapError(unreachable(host.record.url)))
          if (line._tag === 'Moved')
            return Effect.andThen(
              announce(line.host),
              Effect.fail(
                new UnknownResource({
                  resource: options.resource,
                  reason: 'the resource moved while it was watched',
                  hint: 'subscribe again; the new owner-signed host record is stored',
                }),
              ),
            )
          return failWire(options.operation, host.record.installation, line)
        }),
      )
    }),
  )

/**
 * A signed resource-free call: address `url` (its did comes from the public `/federation/info` route), sign the request
 * with no capability and audience-pin it, then return the host's JSON answer. Discovery and pre-move probes use it.
 */
const peerAsk = (
  deps: FederationDeps,
  options: {
    readonly url: string
    readonly operation: string
    readonly input: Json
    readonly participant: Participant
    readonly correlationId: string
    /** How long each request to `url` may take. Default: 10 000 ms. */
    readonly timeoutMs?: number | undefined
  },
): Effect.Effect<{ readonly installation: string; readonly answer: Json }, PeerError | OperationDenied, Kernel> =>
  Effect.gen(function* () {
    const infoResponse = yield* post(deps, `${options.url}/federation/info`, {}, budgetOf({ timeoutMs: options.timeoutMs, input: {} }))
    const info = yield* infoResponse.json.pipe(
      Effect.flatMap(decodeInfo),
      Effect.mapError(error => unreachable(options.url)({ message: `no federation identity at this url: ${error.message}` })),
    )
    const body = yield* signEnvelope(deps, {
      operation: options.operation,
      input: options.input,
      participant: options.participant,
      capability: undefined,
      audience: info.did,
      correlationId: options.correlationId,
    })
    const response = yield* post(deps, `${options.url}/federation/call`, body, budgetOf(options))
    const json = asAnswer(yield* response.json.pipe(Effect.mapError(unreachable(options.url))))
    if (response.status !== 200) return yield* failWire(options.operation, info.did, json)

    return { installation: info.did, answer: json }
  }).pipe(Effect.withSpan('federation peer ask', { attributes: { operation: options.operation } }))

/** Discovery: ask the installation at `url` what it shares with this participant (a resource-free signed request). */
const peerOffers = (deps: FederationDeps, options: { readonly url: string; readonly participant: Participant; readonly correlationId: string }) =>
  Effect.map(peerAsk(deps, { ...options, operation: 'peers.offers', input: {} }), answer => ({ installation: answer.installation, offers: answer.answer }))

/** Signed calls to other installations: who signs, the envelope, unary calls, subscriptions, discovery and bare asks. */
export class PeerClient {
  static readonly resolveSigner = resolveSigner
  static readonly signEnvelope = signEnvelope
  static readonly call = peerCall
  static readonly watch = peerWatch
  static readonly offers = peerOffers
  static readonly ask = peerAsk
}
