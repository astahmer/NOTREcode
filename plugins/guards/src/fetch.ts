import { Effect, Result, Schema, Stream } from 'effect'
import { FetchHttpClient, HttpClient } from 'effect/http'
import type { FetchRead } from './contracts.ts'

type Json = typeof Schema.Json.Type

const maxBodyBytes = 1_048_576
const defaultTimeoutSeconds = 30
const loopback = new Set(['localhost', '127.0.0.1', '[::1]'])

const parse = (url: string) => {
  try {
    return new URL(url)
  } catch {
    return null
  }
}

const decodeJson = Schema.decodeUnknownResult(Schema.fromJsonString(Schema.Json))

const resultOf = (read: FetchRead, body: string): Result.Result<Json, string> => {
  if (read.output === 'lines') return Result.succeed(body.split('\n').filter((line, index, lines) => line !== '' || index < lines.length - 1))
  return Result.mapError(decodeJson(body), () => 'body is not JSON')
}

/** The body as text, or `cut` once it passes the cap: a cut body proves nothing. */
const boundedBody = <E>(stream: Stream.Stream<Uint8Array, E>) => {
  let bytes = 0

  return stream.pipe(
    Stream.tap(chunk => {
      bytes += chunk.byteLength
      return bytes > maxBodyBytes ? Effect.fail('cut' as const) : Effect.void
    }),
    Stream.decodeText(),
    Stream.mkString,
  )
}

/**
 * A pinned URL a guard reads with GET (plan 32 §6.8 E2): `https`, or `http` to this machine, with no credentials and no
 * trace headers sent, no redirect followed, a timeout and a 1 MiB body cap. A person approves the exact URL; a changed one needs approval
 * again.
 */
export class Fetch {
  /** How the read shows in a verdict and an approval. */
  static readonly shown = (read: FetchRead) => `GET ${read.url}`

  /** Why the URL may not be read, or null. */
  static readonly problem = (read: FetchRead): string | null => {
    const url = parse(read.url)
    if (url === null) return `${read.as}: \`${read.url}\` is not a URL`
    if (url.username !== '' || url.password !== '') return `${read.as}: a URL carries no user or password; a guard reads without credentials`
    if (url.protocol === 'https:') return null
    if (url.protocol === 'http:' && loopback.has(url.hostname)) return null

    return `${read.as}: \`${read.url}\` is not https; plain http is read only from this machine (localhost, 127.0.0.1, [::1])`
  }

  /** The decoded body, or why there is none: a failed, redirected, timed out or cut response proves nothing. */
  static readonly run = Effect.fn('guard fetch')(function* (read: FetchRead, client: HttpClient.HttpClient) {
    const timeout = read.timeoutSeconds ?? defaultTimeoutSeconds
    const fetched = yield* Effect.gen(function* () {
      const response = yield* client.get(read.url, { headers: { accept: read.output === 'json' ? 'application/json' : 'text/plain' } })
      if (response.status < 200 || response.status > 299) return Result.fail(`status ${response.status}`)
      const body = yield* Effect.result(boundedBody(response.stream))
      if (Result.isFailure(body)) return Result.fail(body.failure === 'cut' ? `sent more than ${maxBodyBytes} bytes` : 'the body could not be read')

      return resultOf(read, body.success)
    }).pipe(
      Effect.scoped,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'error', credentials: 'omit' }),
      // A guard's trace ids are not the host's business.
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.catch(error => Effect.succeed(Result.fail(`could not fetch: ${error.message}`))),
      Effect.timeoutOrElse({ duration: `${timeout} seconds`, orElse: () => Effect.succeed(Result.fail(`timed out after ${timeout} seconds`)) }),
    )

    return fetched
  })
}
