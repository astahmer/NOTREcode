import * as NodeHttpServer from '@effect/platform-node/NodeHttpServer'
import * as NodeServices from '@effect/platform-node/NodeServices'
import { makeKernel } from '@notrecode/kernel/kernel'
import { Kernel, type KernelShape } from '@notrecode/kernel/kernel-service'
import { backendSecretsLookup, type SecretBackend } from '@notrecode/runtime-contracts/secret-backends'
import { layerEnvSecrets, Secrets, type SecretsShape } from '@notrecode/runtime-contracts/secrets'
import { fileBackend, secretStoresPlugin } from '@notrecode/secret-stores'
import { Clock, ConfigProvider, Context, Deferred, Effect, Layer, Option, Redacted, Ref, type Scope } from 'effect'
import { HttpServer, HttpServerRequest, HttpServerResponse } from 'effect/http'
import { planResource, planScope, PlanError, type PlanEndpoints, type PlanSession, PlanVault } from '../../src/shared.ts'

/** Markers no answer, error, log, span or callback page may contain. Every one is minted here, never a real token. */
export const accessMarker = 'MARK-ACCESS-7d1f'
export const refreshMarker = 'MARK-REFRESH-9b2c'
export const idMarker = 'MARK-ID-4e8a'

/** The fixed time every token test runs at, passed in: no test reads the wall clock. */
export const T0 = 1_800_000_000_000

export const hostId = 'urn:uuid:0b6f6d2e-6f1c-4c9e-9a57-1d2f3a4b5c6d'

/** A session whose access token expired long ago, so the next bearer must renew it. */
export const expiredSession = (refresh = 'old-refresh'): PlanSession => ({
  clientId: 'oaiapp_fake_1',
  hostId,
  sub: 'fake-subject-1',
  email: null,
  tokens: { access: Redacted.make('old-access'), refresh: Redacted.make(refresh), expiresAt: 0, scopes: [planScope] },
})

/** A session whose access token is good for an hour from `T0`. */
export const freshSession = (): PlanSession => ({
  ...expiredSession(),
  tokens: { access: Redacted.make('fresh-access'), refresh: Redacted.make('fresh-refresh'), expiresAt: T0 + 3_600_000, scopes: [planScope] },
})

/**
 * An in-memory `PlanVault`: a test that is about the token logic, not the store, uses it. `failing` makes every write
 * fail with `not-stored`, and `landing` makes it fail after the store took the value; `unreadable` makes every read fail;
 * `writes` counts the attempts; `stored` resolves on the first write that lands.
 */
export const memoryVault = (initial: PlanSession | null) =>
  Effect.gen(function* () {
    const state = yield* Ref.make<PlanSession | null>(initial)
    const failing = yield* Ref.make(false)
    const landing = yield* Ref.make(false)
    const unreadable = yield* Ref.make(false)
    const writes = yield* Ref.make(0)
    const stored = yield* Deferred.make<void>()
    /** Resolves on the first read: a renewal has started under the lock and is past its caller's wait. */
    const reading = yield* Deferred.make<void>()
    /** Run by every read before it answers: a test holds a read here. */
    const beforeRead = yield* Ref.make<Effect.Effect<void>>(Effect.void)
    const layer = Layer.succeed(
      PlanVault,
      PlanVault.of({
        read: Deferred.succeed(reading, undefined).pipe(
          Effect.andThen(Effect.flatten(Ref.get(beforeRead))),
          Effect.andThen(Ref.get(unreadable)),
          Effect.flatMap(closed =>
            closed ? Effect.fail(new PlanError({ reason: 'not-readable', message: 'the store could not be read', hint: 'Unlock it.' })) : Ref.get(state),
          ),
        ),
        write: session =>
          Effect.gen(function* () {
            yield* Ref.update(writes, count => count + 1)
            if (yield* Ref.get(landing)) yield* Ref.set(state, session)
            if ((yield* Ref.get(failing)) || (yield* Ref.get(landing)))
              return yield* Effect.fail(
                new PlanError({
                  reason: 'not-stored',
                  message: 'the sign-in could not be stored',
                  hint: 'Check the secret store with `notre secrets backends`, then try again.',
                }),
              )
            yield* Ref.set(state, session)
            yield* Deferred.succeed(stored, undefined)
          }),
      }),
    )

    return { layer, state, failing, landing, unreadable, writes, stored, reading, beforeRead }
  })

export interface Answer {
  readonly status: number
  readonly body?: unknown
  readonly headers?: Readonly<Record<string, string>>
  /** Sent as it is, for the JSON that `JSON.stringify` cannot write (such as `1e999`). Takes the place of `body`. */
  readonly raw?: string
}

export interface TokenScript {
  /** Answers the nth `grant_type=refresh_token` request (1-based). */
  readonly refresh: (count: number) => Answer
  /** Answers the nth revocation request (1-based). */
  readonly revoke: (count: number) => Answer
  /** `without-revocation`: the discovery document names no revocation address. */
  readonly discovery?: 'without-revocation'
}

export interface RecordedRequest {
  readonly method: string
  readonly path: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string
}

export interface TokenServer {
  /** The loopback origin, `http://127.0.0.1:<port>`. */
  readonly base: string
  readonly recorded: Array<RecordedRequest>
  readonly endpoints: PlanEndpoints
}

/**
 * A loopback OpenAI stand-in for the token endpoints only: discovery (revocation at its own origin), the refresh and the
 * revocation, each answered as the script says. Records every request it gets. Every stand-in is its own server on its
 * own port, closed with the scope: two stand-ins in one test never share a handler. Needs a scope.
 */
export const startTokenServer = (script: TokenScript): Effect.Effect<TokenServer, unknown, Scope.Scope> =>
  Effect.gen(function* () {
    const recorded: Array<RecordedRequest> = []
    const counts = { refresh: 0, revoke: 0 }
    const scope = yield* Effect.scope
    const server = Context.get(yield* Layer.buildWithScope(scope)(NodeHttpServer.layerTest), HttpServer.HttpServer)
    const base = HttpServer.formatAddress(server.address)
    yield* server.serve(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest
        const url = new URL(request.url, base)
        const body = yield* request.text.pipe(Effect.orElseSucceed(() => ''))
        recorded.push({ method: request.method, path: url.pathname, headers: { ...request.headers }, body })
        if (url.pathname === '/.well-known/openid-configuration')
          return HttpServerResponse.jsonUnsafe(
            script.discovery === 'without-revocation'
              ? { issuer: base, token_endpoint: `${base}/api/accounts/oauth/token` }
              : { issuer: base, token_endpoint: `${base}/api/accounts/oauth/token`, revocation_endpoint: `${base}/api/accounts/oauth/revoke` },
          )
        if (url.pathname === '/api/accounts/oauth/token') {
          counts.refresh += 1
          const answer = script.refresh(counts.refresh)
          if (answer.raw !== undefined)
            return HttpServerResponse.text(answer.raw, { status: answer.status, contentType: 'application/json', headers: answer.headers })
          return HttpServerResponse.jsonUnsafe(answer.body ?? {}, { status: answer.status, headers: answer.headers })
        }
        if (url.pathname === '/api/accounts/oauth/revoke') {
          counts.revoke += 1
          const answer = script.revoke(counts.revoke)
          return HttpServerResponse.jsonUnsafe(answer.body ?? {}, { status: answer.status, headers: answer.headers })
        }

        return HttpServerResponse.empty({ status: 404 })
      }),
    )

    return { base, recorded, endpoints: { auth: base, api: `${base}/v1` } }
  })

/** A good refresh answer: a new access token, a new refresh token, an ID token nobody may see. */
export const refreshed = (count: number): Answer => ({
  status: 200,
  body: {
    access_token: `${accessMarker}-${count}`,
    refresh_token: `${refreshMarker}-${count}`,
    id_token: `${idMarker}-${count}`,
    expires_in: 3600,
    scope: planScope,
    resource: planResource,
  },
})

/** The clock every token test reads: `T0`, the live clock otherwise unchanged. */
export const atT0 = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.clockWith(live => {
    const clock: Clock.Clock = Object.assign(Object.create(live), {
      currentTimeMillis: Effect.succeed(T0),
      unsafeCurrentTimeMillis: () => T0,
    })
    return effect.pipe(Effect.provideService(Clock.Clock, clock))
  })

/** Another store next to the plain file, in a state that keeps it from being read. It is empty and never answers. */
export const otherStore = (state: 'locked' | 'missing'): SecretBackend => ({
  id: 'other-store',
  label: 'Another store',
  kind: 'vault',
  order: 20,
  platforms: ['darwin'],
  probe: Effect.succeed({ state, location: 'elsewhere', next: 'other-store unlock' }),
  get: () => Effect.succeed(Option.none()),
  names: Effect.succeed([]),
})

/**
 * The real secret stores on a scratch home: the plain file backend, the way `plugins/secret-stores/test/harness.ts` builds
 * them. The kernel is what `secrets.set` runs on; `secrets` is what `Secrets.resolve` reads from.
 */
export const fileSecrets = (
  home: string,
  others: ReadonlyArray<SecretBackend> = [],
): Effect.Effect<
  { readonly kernel: KernelShape; readonly secrets: SecretsShape; readonly layer: Layer.Layer<Kernel | Secrets> },
  unknown,
  NodeServices.NodeServices | Scope.Scope
> =>
  Effect.gen(function* () {
    const kernel = yield* makeKernel([secretStoresPlugin({ home, platform: 'darwin', backends: [yield* fileBackend({ home }), ...others], writeTo: 'file' })])
    const lookup = backendSecretsLookup({ kernel: Effect.succeed(Option.some(kernel)) })
    const secretsLayer = layerEnvSecrets({ lookup }).pipe(Layer.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))))
    const secrets = yield* Effect.service(Secrets).pipe(Effect.provide(secretsLayer))
    const layer = Layer.mergeAll(Layer.succeed(Kernel, kernel), Layer.succeed(Secrets, secrets))

    return { kernel, secrets, layer }
  })
