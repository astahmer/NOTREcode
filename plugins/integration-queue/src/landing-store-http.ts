import { Effect, type Redacted, Schema } from 'effect'
import { HttpClient, HttpClientRequest, HttpClientResponse } from 'effect/http'
import { LandingStoreUnavailable, type LandingStore } from './landing-store.ts'
import * as Model from './landing-store-model.ts'

/**
 * The landing store over HTTP (plans/work/shared-landing-store.md S3): every command is one `POST <url>/command` with a
 * bearer token, answered by `landing-store-wire.ts` wherever it runs (the Cloudflare Durable Object in
 * apps/landing-store-worker, or any server that mounts the same handler). The server's clock decides every lease.
 */

const encodeCommand = Schema.encodeSync(Model.StoreCommand)

export const makeHttpLandingStore = Effect.fnUntraced(function* (input: {
  /** One queue's root, e.g. `https://notrecode-landing-store.<account>.workers.dev/queues/notrecode`. */
  readonly url: string
  readonly token: Redacted.Redacted
}) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)

  const call = <A, I>(schema: Schema.Codec<A, I>, command: Model.StoreCommand) =>
    HttpClientRequest.post(`${input.url}/command`).pipe(
      HttpClientRequest.bearerToken(input.token),
      HttpClientRequest.bodyJsonUnsafe(encodeCommand(command)),
      client.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.mapError(
        error =>
          new LandingStoreUnavailable({
            message: `The landing store at ${input.url} did not answer ${command._tag}: ${error.message}`,
            hint: 'Check the store URL and its token (LANDING_STORE_TOKEN); a lease keeps running on the store while this host retries.',
          }),
      ),
      Effect.withSpan('landing store http', { attributes: { command: command._tag } }),
    )

  return {
    enqueue: request => call(Model.EnqueueResult, { _tag: 'Enqueue', branch: request.branch, by: request.by }),
    claim: request =>
      call(Model.ClaimResult, {
        _tag: 'Claim',
        host: request.host,
        max: request.max,
        leaseMillis: request.leaseMillis,
        ...(request.seqs === undefined ? {} : { seqs: request.seqs }),
      }),
    renew: request => call(Model.RenewResult, { _tag: 'Renew', lease: request.lease, host: request.host, leaseMillis: request.leaseMillis }),
    pushTurn: request => call(Model.PushTurnResult, { _tag: 'PushTurn', lease: request.lease, host: request.host }),
    settle: request =>
      call(Model.SettleResult, {
        _tag: 'Settle',
        lease: request.lease,
        host: request.host,
        verdict: request.verdict,
        detail: request.detail,
        ...(request.fence === undefined ? {} : { fence: request.fence }),
      }),
    cancel: request => call(Model.CancelResult, { _tag: 'Cancel', key: request.key, by: request.by }),
    snapshot: call(Model.StoreSnapshot, { _tag: 'Snapshot' }),
  } satisfies LandingStore
})
