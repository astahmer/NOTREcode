import { OperationDenied, WireError, InvalidInput } from '@notrecode/kernel/errors'
import { CurrentInvocation, type Invocation } from '@notrecode/kernel/invocation'
import { type KernelShape } from '@notrecode/kernel/kernel-service'
import { processState } from '@notrecode/kernel/process-state'
import { ByteSize, Clock, Effect, Option, Result, Schema, Semaphore, Stream } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { makeNodeHttpServer } from '@notrecode/transport'
import { bodyText, withBodyLimit } from '@notrecode/transport/body-limit'
import {
  type FederatedParticipant,
  type SignedHostRecord,
  FederatedRequest,
  hostingImport,
  peersAuthorize,
  peersRedact,
  resourcesResolve,
  revocationsAccept,
} from './contracts.ts'
import { ResourceIds } from './resources.ts'
import { KeyIdentities, type KeyIdentity } from '@notrecode/runtime-contracts/key-identity'
import { ParticipantWire } from './participant.ts'
import type { Json } from './redaction.ts'
import type { FederationEvents } from './services.ts'
import {
  type RequestPayload,
  encodeCapability,
  Redirect,
  SignedRequest,
  decodeSignedBundle,
  decodeSignedRevocation,
  RequestWire,
  encodeSignedBundle,
  encodeSignedRevocation,
  encodeStreamLine,
  movedLine,
  wireStatus,
} from './wire.ts'

const requestWindowMs = 60_000

const decodeSignedRequest = Schema.decodeUnknownEffect(Schema.fromJsonString(SignedRequest))
const decodeJson = Schema.decodeUnknownOption(Schema.Json)
const encodeWireError = Schema.encodeSync(WireError)
const encodeRedirect = Schema.encodeSync(Redirect)

const utf8 = new TextEncoder()

const invalid = (error: Schema.SchemaError) =>
  new InvalidInput({
    operationId: 'federation',
    by: 'federation',
    message: error.message,
    hint: 'Send a signed federation request envelope; other installations on another notrecode version must update to match.',
  })

const deny = (reason: string, by = 'federation') =>
  new OperationDenied({
    operationId: 'federation',
    reason,
    by,
    hint: 'Ask the resource owner for a capability (an invitation), accept it, and sign the request with that key.',
  })

/** A signed call carries one operation input, as a transport frame does (`server.maxFrameBytes`, 32 MiB by default). */
const callBodyLimit = ByteSize.mebibytes(32)

/** A thread move carries every stored attachment as base64, each up to 20 MiB: room for about nine of them. */
const moveBodyLimit = ByteSize.mebibytes(256)

const bodyTooLarge = (route: string, limit: ByteSize.ByteSize) =>
  new InvalidInput({
    operationId: 'federation',
    by: 'federation',
    message: `the ${route} body is over this installation's ${ByteSize.format(limit)} limit`,
    hint:
      route === '/federation/import'
        ? 'Remove the largest attachments from the thread, then move it again.'
        : 'Pass large content as an attachment or a file reference instead of in the input.',
  })

const errorResponse = (error: WireError) => HttpServerResponse.jsonUnsafe(encodeWireError(error), { status: wireStatus(error) })

const redirectResponse = (host: SignedHostRecord) => HttpServerResponse.jsonUnsafe(encodeRedirect({ _tag: 'Redirect', host }), { status: 409 })

/**
 * Nonces seen per installation did, shared by every peer app of that installation in this process (the HTTPS route and
 * the relay channel), so a signed request accepted on one path cannot be replayed on the other inside the window.
 */
const seenNoncesByInstallation = processState({
  key: '@notrecode/federation/server#seenNoncesByInstallation',
  make: () => new Map<string, Map<string, number>>(),
})

const seenNoncesOf = (did: string) => {
  const existing = seenNoncesByInstallation.get(did)
  if (existing !== undefined) return existing
  const created = new Map<string, number>()
  seenNoncesByInstallation.set(did, created)
  return created
}

export interface FederationServeOptions {
  readonly kernel: KernelShape
  readonly identities: KeyIdentities['Service']
  readonly installation: KeyIdentity
  readonly events: FederationEvents['Service']
  /** How far a signed request's `issuedAt` may drift. Defaults to 60 seconds. */
  readonly requestWindowMs?: number | undefined
}

/**
 * The peer-facing HTTP app: three signed routes (`call`, `watch`) plus two owner-signed artifact routes (`import`,
 * `revoke`). It authenticates and allowlists before the kernel sees a request, then dispatches through
 * `invokeEncoded` / `streamEncoded`, so it holds no per-operation code.
 *
 * The bearer-token/WebSocket transport cannot express a per-request signature over the operation and its input, so
 * federation carries its own envelope; both apps can be mounted on one `HttpServer`.
 */
export const makeFederationApp = (
  options: FederationServeOptions,
): Effect.Effect<HttpServerResponse.HttpServerResponse, never, HttpServerRequest.HttpServerRequest> => {
  const seenNonces = seenNoncesOf(options.installation.did)
  const windowMs = options.requestWindowMs ?? requestWindowMs

  const invocationOf = (payload: { readonly participant: FederatedParticipant; readonly correlationId: string }, resource: string | null): Invocation => ({
    participant: ParticipantWire.fromWire(payload.participant),
    scope: resource !== null && ResourceIds.parse(resource) !== undefined ? { thread: resource } : {},
    correlationId: payload.correlationId,
  })

  const authenticate = (body: string): Effect.Effect<{ readonly payload: RequestPayload; readonly resource: string | null; readonly input: Json }, WireError> =>
    Effect.gen(function* () {
      const signed = yield* decodeSignedRequest(body).pipe(Effect.mapError(invalid))
      const payload = signed.payload
      if (!(yield* options.identities.verify({ did: payload.participant.id, payload: RequestWire.encode(payload), signature: signed.signature }))) {
        return yield* deny('the request signature does not match the participant key; sign with the participant key stored on your installation')
      }
      const forged = ParticipantWire.forgedHop(payload.participant, options.installation.did)
      if (forged !== undefined) {
        return yield* deny(
          `${forged}; another installation may only act on behalf of participants of its own installation (a chain across installations is not supported yet: call as the signed participant instead)`,
        )
      }
      if (payload.audience !== options.installation.did) {
        return yield* deny('the request is addressed to another installation; re-resolve the owner-signed host record and retry')
      }
      const now = yield* Clock.currentTimeMillis
      if (Math.abs(now - payload.issuedAt) > windowMs) {
        return yield* deny('the request is outside the freshness window; check the clocks and resend')
      }
      for (const [nonce, at] of seenNonces) if (now - at > windowMs) seenNonces.delete(nonce)
      if (seenNonces.has(payload.nonce)) return yield* deny('the request nonce was already used; resend with a new nonce')
      seenNonces.set(payload.nonce, now)
      const input = decodeJson(payload.input)
      if (Option.isNone(input)) return yield* deny('the request input is not JSON')
      const verdict = yield* options.kernel
        .invoke(peersAuthorize, {
          operation: payload.operation,
          input: input.value,
          participant: payload.participant.id,
          ...(payload.capability === undefined ? {} : { capability: encodeCapability(payload.capability) }),
        })
        .pipe(Effect.mapError(error => deny(`the host could not authorize the request: ${error._tag}`)))
      if (verdict._tag === 'Denied') return yield* deny(verdict.reason, 'federation/capability')

      return { payload, resource: verdict.resource, input: input.value }
    })

  const remoteHost = (resource: string | null): Effect.Effect<Option.Option<SignedHostRecord>> =>
    resource === null || ResourceIds.parse(resource) === undefined
      ? Effect.succeed(Option.none())
      : options.kernel.invoke(resourcesResolve, { resource }).pipe(
          Effect.option,
          Effect.map(location => (Option.isSome(location) && location.value._tag === 'Remote' ? Option.some(location.value.host) : Option.none())),
        )

  const peerContext = (payload: RequestPayload) => ({
    capability: payload.capability,
    installation: payload.participant.installation ?? payload.participant.id,
  })

  /** Every answer leaves through the redaction rules; a failed redaction never sends the unredacted value. */
  const redact = (value: Json) => options.kernel.invoke(peersRedact, { value }).pipe(Effect.orElseSucceed(() => null))

  /** Domain failures carry the host's own text (reasons, command output): they leave through the same rules. */
  const redactedError = (error: WireError) =>
    Effect.map(redact(Option.getOrElse(decodeJson(encodeWireError(error)), () => null)), body =>
      HttpServerResponse.jsonUnsafe(body, { status: wireStatus(error) }),
    )

  const call = (body: string) =>
    Effect.gen(function* () {
      const { payload, resource } = yield* authenticate(body)
      const remote = yield* remoteHost(resource)
      if (Option.isSome(remote)) return redirectResponse(remote.value)
      const output = yield* options.kernel
        .invokeEncoded(payload.operation, payload.input)
        .pipe(Effect.provideService(CurrentInvocation, invocationOf(payload, resource)), Effect.provideService(FederatedRequest, peerContext(payload)))

      return HttpServerResponse.jsonUnsafe(yield* redact(Option.getOrElse(decodeJson(output), () => null)))
    }).pipe(Effect.catch(redactedError))

  const watch = (body: string) =>
    Effect.gen(function* () {
      const { payload, resource, input } = yield* authenticate(body)
      const remote = yield* remoteHost(resource)
      if (Option.isSome(remote)) return redirectResponse(remote.value)
      const lock = yield* Semaphore.make(1)

      let denied: OperationDenied | undefined
      const recheck = lock.withPermits(1)(
        Effect.gen(function* () {
          if (denied !== undefined) return yield* denied
          const authorization = { operation: payload.operation, input, participant: payload.participant.id, recheck: true }
          const authorizationInput = payload.capability === undefined ? authorization : { ...authorization, capability: encodeCapability(payload.capability) }
          const verdict = yield* options.kernel
            .invoke(peersAuthorize, authorizationInput)
            .pipe(Effect.mapError(error => deny(`the host could not authorize the request: ${error._tag}`)))
          if (verdict._tag === 'Denied') {
            denied = deny(verdict.reason, 'federation/capability')
            return yield* denied
          }
        }),
      )
      const elements = options.kernel.streamEncoded(payload.operation, payload.input).pipe(
        Stream.mapEffect(output =>
          Effect.andThen(
            resource === null ? Effect.void : recheck,
            Effect.map(redact(Option.getOrElse(decodeJson(output), () => null)), redacted => encodeStreamLine({ _tag: 'Element', output: redacted })),
          ),
        ),
        Stream.map(line => utf8.encode(`${line}\n`)),
        Stream.provideService(CurrentInvocation, invocationOf(payload, resource)),
        Stream.provideService(FederatedRequest, peerContext(payload)),
      )
      const moved = Stream.fromPubSub(options.events.moved).pipe(
        Stream.filter(record => record.record.resource === resource),
        Stream.take(1),
        Stream.map(record => utf8.encode(`${movedLine(record)}\n`)),
      )
      const checked =
        resource === null
          ? elements
          : Stream.merge(elements, Stream.fromEffectRepeat(Effect.sleep('1 second').pipe(Effect.andThen(recheck))).pipe(Stream.drain), {
              haltStrategy: 'either',
            })
      const stream = Stream.merge(checked, moved, { haltStrategy: 'either' }).pipe(
        Stream.catch(error =>
          Stream.fromEffect(
            Effect.map(redact(Option.getOrElse(decodeJson(encodeWireError(error)), () => null)), body => utf8.encode(`${JSON.stringify(body)}\n`)),
          ),
        ),
      )
      return HttpServerResponse.stream(stream, { contentType: 'application/x-ndjson' })
    }).pipe(Effect.catch(error => Effect.succeed(errorResponse(error))))

  const importBundle = (body: string) =>
    Effect.gen(function* () {
      const signed = yield* decodeSignedBundle(body).pipe(Effect.mapError(invalid))
      const resource = signed.bundle.host.record.resource
      const owner = ResourceIds.ownerOf(resource)
      if (owner === undefined) return yield* deny('the bundle names no owner-keyed resource; export it again from its current host')
      const signer = { participant: { id: owner, kind: 'service' as const, installation: owner }, correlationId: `hosting.import ${resource}` }
      yield* options.kernel
        .invokeEncoded(hostingImport.id, encodeSignedBundle(signed))
        .pipe(
          Effect.provideService(CurrentInvocation, invocationOf(signer, resource)),
          Effect.provideService(FederatedRequest, { capability: undefined, installation: owner }),
        )

      return HttpServerResponse.empty({ status: 204 })
    }).pipe(Effect.catch(error => Effect.succeed(errorResponse(error))))

  const acceptRevocation = (body: string) =>
    Effect.gen(function* () {
      const signed = yield* decodeSignedRevocation(body).pipe(Effect.mapError(invalid))
      yield* options.kernel.invokeEncoded(revocationsAccept.id, encodeSignedRevocation(signed))

      return HttpServerResponse.empty({ status: 204 })
    }).pipe(Effect.catch(error => Effect.succeed(errorResponse(error))))

  return Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    yield* Effect.annotateCurrentSpan('path', request.url)
    if (request.method !== 'POST') return HttpServerResponse.jsonUnsafe({ error: 'POST only' }, { status: 405 })
    const limit = request.url === '/federation/import' ? moveBodyLimit : callBodyLimit
    const read = yield* bodyText(request).pipe(withBodyLimit(limit), Effect.result)
    if (Result.isFailure(read)) return HttpServerResponse.jsonUnsafe(encodeWireError(bodyTooLarge(request.url, limit)), { status: 413 })
    const body = read.success
    switch (request.url) {
      case '/federation/call':
        return yield* call(body)
      case '/federation/watch':
        return yield* watch(body)
      case '/federation/import':
        return yield* importBundle(body)
      case '/federation/revoke':
        return yield* acceptRevocation(body)
      case '/federation/info':
        return HttpServerResponse.jsonUnsafe({ did: options.installation.did })
      default:
        return HttpServerResponse.jsonUnsafe(
          { error: 'unknown route; use /federation/call, /federation/watch, /federation/import, /federation/revoke or /federation/info' },
          { status: 404 },
        )
    }
  }).pipe(Effect.withSpan('federation serve'), Effect.interruptible)
}

export interface BindOptions {
  readonly port?: number | undefined
  readonly host?: string | undefined
}

/**
 * Binds the peer-facing port before the kernel exists, so plugins can sign host records with the real url, then serves
 * once `serve` gets the kernel. Closing the scope stops the server.
 */
export const bindFederationServer = Effect.fn('federation bind')(function* (options?: BindOptions) {
  const server = yield* makeNodeHttpServer({
    port: options?.port ?? 0,
    host: options?.host ?? '127.0.0.1',
    gracefulShutdownTimeout: 0,
  })

  const url = HttpServer.formatAddress(server.address)
  const serve = (config: FederationServeOptions) => server.serve(makeFederationApp(config))
  return { url, serve }
})
