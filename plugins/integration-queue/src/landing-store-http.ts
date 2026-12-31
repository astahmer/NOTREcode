import { type Duration, Effect, type Redacted, Schema } from 'effect'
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
  /** How long one question may take: a connection that hangs must not stop the renewals of a running gate. */
  readonly timeout?: Duration.Input
}) {
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.filterStatusOk)

  const ask = <A, I>(what: string, schema: Schema.Codec<A, I>, request: HttpClientRequest.HttpClientRequest) =>
    request.pipe(
      HttpClientRequest.bearerToken(input.token),
      client.execute,
      Effect.flatMap(HttpClientResponse.schemaBodyJson(schema)),
      Effect.timeout(input.timeout ?? '15 seconds'),
      Effect.mapError(
        error =>
          new LandingStoreUnavailable({
            message: `The landing store at ${input.url} did not answer ${what}: ${error.message}`,
            hint: 'Check the store URL and that LANDING_STORE_TOKEN is that store’s token; a lease keeps running on the store while this machine retries.',
          }),
      ),
      Effect.withSpan('landing store http', { attributes: { command: what } }),
    )
  const call = <A, I>(schema: Schema.Codec<A, I>, command: Model.StoreCommand) =>
    ask(command._tag, schema, HttpClientRequest.post(`${input.url}/command`).pipe(HttpClientRequest.bodyJsonUnsafe(encodeCommand(command))))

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
        rows: request.rows,
        ...(request.fence === undefined ? {} : { fence: request.fence }),
      }),
    cancel: request => call(Model.CancelResult, { _tag: 'Cancel', key: request.key, by: request.by }),
    releaseTurn: request => call(Model.ReleaseTurnResult, { _tag: 'ReleaseTurn', lease: request.lease, host: request.host }),
    mark: request => call(Model.MarkResult, { _tag: 'Mark', seq: request.seq, branch: request.branch, state: request.state, detail: request.detail }),
    adopt: request => call(Model.AdoptResult, { _tag: 'Adopt', by: request.by, nextSeq: request.nextSeq, lines: request.lines }),
    events: after =>
      ask('events', Model.StoredEvents, HttpClientRequest.get(`${input.url}/events`).pipe(HttpClientRequest.setUrlParams({ after: String(after) }))),
    snapshot: call(Model.StoreSnapshot, { _tag: 'Snapshot' }),
  } satisfies LandingStore
})
