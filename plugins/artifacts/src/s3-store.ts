import { Effect, Layer, Option } from 'effect'
import { Digest, Mac } from 'effect/crypto'
import { HttpClient, HttpClientRequest } from 'effect/http'
import { ArtifactStore, BlobStoreFailure, noLocalFile } from './blob-store.ts'
import type { S3Target } from './options.ts'
import { signRequest } from './sigv4.ts'

/** Resolved credentials: the plugin reads `secret:` references, so a reference never reaches the store. */
interface S3Credentials {
  readonly accessKeyId: string
  readonly secretAccessKey: string
}

interface S3ArtifactStoreOptions extends S3Target {
  /** The resolved key pair. The plugin resolves the `secret:` references before it builds this layer. */
  readonly credentials: Effect.Effect<S3Credentials>
  /** The time a request is signed at. Default the wall clock; tests pass a fixed one. */
  readonly now?: (() => Date) | undefined
  /** What `ArtifactStore.kind` reports: `s3`, or the preset's name (`r2`) so diagnostics name the store the person picked. Default `s3`. */
  readonly kind?: string | undefined
}

/** The S3 API signs every request for the `s3` service; the region comes from the target. */
const service = 's3'

const failure = (operation: BlobStoreFailure['operation'], key: string, message: string) => new BlobStoreFailure({ operation, key, message })

const messageOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * Where one object lives. Path style addresses `<endpoint>/<bucket>/<key>`, which every S3 API store accepts; turning it off
 * moves the bucket into the host, `<bucket>.<endpoint host>/<key>`, as AWS recommends and R2's public hostnames require.
 */
export const s3ObjectUrl = (target: S3Target, key: string): string => {
  const object = `${target.prefix}${key.slice(key.indexOf(':') + 1)}`
  const endpoint = new URL(target.endpoint)
  const basePath = endpoint.pathname.replace(/\/+$/u, '')
  return target.pathStyle
    ? `${endpoint.protocol}//${endpoint.host}${basePath}/${target.bucket}/${object}`
    : `${endpoint.protocol}//${target.bucket}.${endpoint.host}${basePath}/${object}`
}

/**
 * Bytes in an S3-compatible bucket behind `ArtifactStore`, signed with SigV4 over `effect/crypto` and sent with `effect/http`.
 * One layer serves every S3 API store: AWS, MinIO, a garage or Ceph gateway, and Cloudflare R2 through its `r2` preset (the
 * same layer with `region: 'auto'` and the account's endpoint). Keys are content-addressed, so a write is a plain PUT and a
 * read is a GET by `<prefix><sha256 hex>`; a missing key reads as none and removes as already gone. A failure carries the
 * operation, the key and the status: never the response body, never the credentials.
 */
export const s3ArtifactStore = (options: S3ArtifactStoreOptions): Layer.Layer<ArtifactStore, never, HttpClient.HttpClient | Digest.Digest | Mac.Mac> =>
  Layer.effect(
    ArtifactStore,
    Effect.gen(function* () {
      const http = yield* HttpClient.HttpClient
      const digest = yield* Digest.Digest
      const mac = yield* Mac.Mac
      const credentials = yield* options.credentials
      const now = options.now ?? (() => new Date())
      const emptyPayloadHash = yield* digest.digestHex(Digest.sha256, new Uint8Array())

      /** Runs an operation with the services the layer was built with, so the exposed methods need nothing from a caller. */
      const withServices = <A, E>(effect: Effect.Effect<A, E, Digest.Digest | Mac.Mac | HttpClient.HttpClient>) =>
        effect.pipe(Effect.provideService(HttpClient.HttpClient, http), Effect.provideService(Digest.Digest, digest), Effect.provideService(Mac.Mac, mac))

      const send = Effect.fn('s3 send')(function* (
        operation: BlobStoreFailure['operation'],
        method: 'GET' | 'HEAD' | 'PUT' | 'DELETE',
        key: string,
        payloadHash: string,
        body?: Uint8Array | undefined,
      ) {
        const url = s3ObjectUrl(options, key)
        const signed = yield* signRequest({
          method,
          url,
          headers: { 'x-amz-content-sha256': payloadHash },
          payloadHash,
          region: options.region,
          service,
          ...credentials,
          now: now(),
        }).pipe(Effect.mapError(error => failure(operation, key, `the request could not be signed: ${messageOf(error)}`)))
        const unsignedBody = HttpClientRequest.make(method)(url).pipe(HttpClientRequest.setHeaders(signed.headers))
        const request = body === undefined ? unsignedBody : unsignedBody.pipe(HttpClientRequest.bodyUint8Array(body))
        return yield* http
          .execute(request)
          .pipe(Effect.mapError(error => failure(operation, key, `the S3 endpoint ${options.endpoint} could not be reached: ${messageOf(error)}`)))
      })

      return {
        kind: options.kind ?? 's3',
        write: (key, bytes) =>
          withServices(
            Effect.gen(function* () {
              const payloadHash = yield* digest.digestHex(Digest.sha256, bytes)
              const response = yield* send('write', 'PUT', key, payloadHash, bytes)
              if (response.status < 300) return
              return yield* failure('write', key, `the S3 endpoint ${options.endpoint} answered ${response.status} to a PUT`)
            }),
          ),
        read: key =>
          withServices(
            Effect.gen(function* () {
              const response = yield* send('read', 'GET', key, emptyPayloadHash)
              if (response.status === 404) return Option.none<Uint8Array>()
              if (response.status >= 300) return yield* failure('read', key, `the S3 endpoint ${options.endpoint} answered ${response.status} to a GET`)

              return Option.some(new Uint8Array(yield* response.arrayBuffer.pipe(Effect.mapError(error => failure('read', key, messageOf(error))))))
            }),
          ),
        has: key =>
          withServices(
            Effect.gen(function* () {
              const response = yield* send('read', 'HEAD', key, emptyPayloadHash)
              if (response.status === 404) return false
              if (response.status >= 300) return yield* failure('read', key, `the S3 endpoint ${options.endpoint} answered ${response.status} to a HEAD`)

              return true
            }),
          ),
        remove: key =>
          withServices(
            Effect.gen(function* () {
              const response = yield* send('delete', 'DELETE', key, emptyPayloadHash)
              if (response.status < 300 || response.status === 404) return
              return yield* failure('delete', key, `the S3 endpoint ${options.endpoint} answered ${response.status} to a DELETE`)
            }),
          ),
        locate: noLocalFile,
      }
    }),
  )
