import { Duration, Effect, Stream } from 'effect'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ArtifactRejected } from './contracts.ts'

/** The bytes of one source plus what it says about itself. */
export interface Loaded {
  readonly bytes: Uint8Array
  readonly name: string | undefined
  readonly declared: string | undefined
}

const reject = (reason: ArtifactRejected['reason'], message: string, hint: string) => new ArtifactRejected({ reason, message, hint })

const tooLarge = (size: number | string, max: number) =>
  reject('too-large', `the file is ${size} bytes, over the ${max}-byte limit`, `Attach a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.`)

const nameFromUrl = (url: URL) => {
  const last = url.pathname.split('/').filter(Boolean).at(-1)
  return last === undefined ? undefined : decodeURIComponent(last)
}

const redirectStatuses = new Set([301, 302, 303, 307, 308])

/**
 * One bounded download: redirects followed by hand so every hop passes the guard, then `content-length` first and a
 * stream that fails past `maxBytes`, all under one deadline.
 *
 * `http` is the client the guard's answer was built for. The runtime passes one whose resolver dials the address the
 * guard approved (`pinnedHttp`), so a name that answers public to the guard and private to the dial is refused instead
 * of connected; a host with no resolver keeps the platform client's guard-then-fetch order.
 */
const fetchUrl = (options: {
  readonly url: URL
  readonly maxBytes: number
  readonly http: HttpClient.HttpClient
  readonly guardUrl: (url: URL) => Effect.Effect<void, ArtifactRejected>
  readonly maxRedirects: number
  readonly fetchTimeoutSeconds: number
  readonly name: string | undefined
  readonly mediaType: string | undefined
  /** Sent to `url` alone: a redirect is asked without them, so a credential never follows one to another address. */
  readonly headers?: Readonly<Record<string, string>> | undefined
}): Effect.Effect<Loaded, ArtifactRejected> =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(options.http)
    let url = options.url
    const failed = (detail: string) => reject('fetch-failed', `${url.href} could not be downloaded: ${detail}`, 'Check the URL opens in a browser, then retry.')
    // Each hop is guarded before it is requested: a public URL may redirect to a private one.
    const hop = (target: URL, headers: Readonly<Record<string, string>> = {}) =>
      options.guardUrl(target).pipe(
        Effect.andThen(client.execute(HttpClientRequest.get(target, { headers }))),
        Effect.mapError(error => (error._tag === 'ArtifactRejected' ? error : failed(error.message))),
      )
    let response = yield* hop(url, options.headers)
    for (let redirects = 0; redirectStatuses.has(response.status) && response.headers['location'] !== undefined; redirects++) {
      if (redirects >= options.maxRedirects)
        return yield* reject(
          'fetch-failed',
          `${options.url.href} redirected more than ${options.maxRedirects} times`,
          `Attach the last URL directly (${url.href}), or raise plugins.builtin.artifacts.config.maxRedirects.`,
        )
      const location = response.headers['location'] ?? ''
      const next = URL.canParse(location, url) ? new URL(location, url) : undefined
      if (next === undefined || (next.protocol !== 'http:' && next.protocol !== 'https:'))
        return yield* failed(`it redirected to ${location}, which is not an http(s) URL`)
      url = next
      response = yield* hop(url)
    }
    if (response.status < 200 || response.status >= 300) return yield* failed(`HTTP ${response.status}`)
    const announced = Number(response.headers['content-length'] ?? Number.NaN)
    if (Number.isFinite(announced) && announced > options.maxBytes) return yield* tooLarge(announced, options.maxBytes)
    const chunks = yield* response.stream.pipe(
      Stream.mapError(error => failed(error.message)),
      Stream.runFoldEffect(
        () => ({ size: 0, parts: new Array<Uint8Array>() }),
        (acc, chunk) => {
          const size = acc.size + chunk.length
          if (size > options.maxBytes) return Effect.fail(tooLarge(`more than ${options.maxBytes}`, options.maxBytes))
          acc.parts.push(chunk)
          return Effect.succeed({ size, parts: acc.parts })
        },
      ),
    )

    const bytes = new Uint8Array(chunks.size)
    let offset = 0
    for (const part of chunks.parts) {
      bytes.set(part, offset)
      offset += part.length
    }
    const contentType = response.headers['content-type']?.split(';')[0]?.trim()
    return { bytes, name: options.name ?? nameFromUrl(url), declared: options.mediaType ?? contentType }
  }).pipe(
    Effect.scoped,
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: 'manual' }),
    Effect.timeoutOrElse({
      duration: Duration.seconds(options.fetchTimeoutSeconds),
      orElse: () =>
        Effect.fail(
          reject(
            'fetch-failed',
            `${options.url.href} gave no complete answer within ${options.fetchTimeoutSeconds} s`,
            'Retry, or download the file and attach it by path.',
          ),
        ),
    }),
    Effect.withSpan('artifact fetch', { attributes: { host: options.url.host } }),
  )

/** A bounded download and the refusals every source of a file shares. */
export class Download {
  static readonly fetchUrl = fetchUrl
  static readonly reject = reject
  static readonly tooLarge = tooLarge
}
