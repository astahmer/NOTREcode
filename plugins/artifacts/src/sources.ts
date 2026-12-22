import { Duration, Effect, Result, Stream } from 'effect'
import { Base64 } from 'effect/encoding'
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http'
import { ArtifactRejected } from './contracts.ts'

/** The bytes of one source plus what it says about itself. */
export interface Loaded {
  readonly bytes: Uint8Array
  readonly name: string | undefined
  readonly declared: string | undefined
}

interface SourceInput {
  readonly path?: string | undefined
  readonly url?: string | undefined
  readonly base64?: string | undefined
  readonly text?: string | undefined
  readonly upload?: string | undefined
  readonly name?: string | undefined
  readonly mediaType?: string | undefined
}

const reject = (reason: ArtifactRejected['reason'], message: string, hint: string) => new ArtifactRejected({ reason, message, hint })

const tooLarge = (size: number | string, max: number) =>
  reject('too-large', `the file is ${size} bytes, over the ${max}-byte limit`, `Attach a smaller file, or raise plugins.builtin.artifacts.config.maxBytes.`)

const nameFromUrl = (url: URL) => {
  const last = url.pathname.split('/').filter(Boolean).at(-1)
  return last === undefined ? undefined : decodeURIComponent(last)
}

/** `data:<type>;base64,<data>` or bare base64. */
const fromBase64 = (value: string, max: number) => {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(value)
  const data = (match?.[2] ?? value).replace(/\s+/g, '')
  // Base64 is 4 characters per 3 bytes: refuse before decoding something far over the limit.
  if (Math.floor((data.length * 3) / 4) > max + 3) return Effect.fail(tooLarge(`about ${Math.floor((data.length * 3) / 4)}`, max))
  const decoded = Base64.decode(data)
  if (Result.isFailure(decoded)) return Effect.fail(reject('invalid-source', 'base64 is not valid', 'Send standard base64 (or a data: URL) of the file bytes.'))
  return Effect.succeed({ bytes: decoded.success, declared: match?.[1] })
}

/**
 * Reads exactly one source. Local reads go through the optional source adapter; URLs must be http(s),
 * every hop (redirects are followed by hand) passes `guardUrl`, and the body is read
 * as a bounded stream under one deadline, so a huge or endless body stops at `maxBytes`.
 */
export const loadSource = Effect.fn('source load')(function* <R>(options: {
  readonly input: SourceInput
  readonly maxBytes: number
  readonly localSource:
    | {
        readonly read: (input: {
          readonly path: string
          readonly maxBytes: number
        }) => Effect.Effect<{ readonly bytes: Uint8Array; readonly name: string }, ArtifactRejected, R>
      }
    | undefined
  /** The bytes of a file the caller sent in parts (`artifacts.putPart`). */
  readonly takeUpload: (upload: string) => Effect.Effect<Uint8Array, ArtifactRejected>
  readonly guardUrl: (url: URL) => Effect.Effect<void, ArtifactRejected>
  readonly http: HttpClient.HttpClient
  readonly maxRedirects: number
  readonly fetchTimeoutSeconds: number
}): Effect.fn.Return<Loaded, ArtifactRejected, R> {
  const input = options.input
  const given = [input.path, input.url, input.base64, input.text, input.upload].filter(value => value !== undefined)
  if (given.length !== 1)
    return yield* reject(
      'invalid-source',
      given.length === 0 ? 'no source was given' : `${given.length} sources were given`,
      'Pass exactly one of path, url, base64, text or upload.',
    )
  if (input.text !== undefined) {
    const bytes = new TextEncoder().encode(input.text)
    if (bytes.length > options.maxBytes) return yield* tooLarge(bytes.length, options.maxBytes)
    return { bytes, name: input.name, declared: input.mediaType }
  }
  if (input.base64 !== undefined) {
    const decoded = yield* fromBase64(input.base64, options.maxBytes)
    if (decoded.bytes.length > options.maxBytes) return yield* tooLarge(decoded.bytes.length, options.maxBytes)
    return { bytes: decoded.bytes, name: input.name, declared: input.mediaType ?? decoded.declared }
  }
  if (input.upload !== undefined) return { bytes: yield* options.takeUpload(input.upload), name: input.name, declared: input.mediaType }
  if (input.path !== undefined) {
    if (options.localSource === undefined)
      return yield* reject(
        'blocked-path',
        'local file sources are unavailable on this host',
        'Send the file as base64 or text, or enable a local file source on the host.',
      )
    const loaded = yield* options.localSource.read({ path: input.path, maxBytes: options.maxBytes })
    if (loaded.bytes.length > options.maxBytes) return yield* tooLarge(loaded.bytes.length, options.maxBytes)
    return { bytes: loaded.bytes, name: input.name ?? loaded.name, declared: input.mediaType }
  }
  const raw = input.url ?? ''
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    return yield* reject('invalid-source', `${raw} is not an http(s) URL`, 'Pass an absolute http:// or https:// URL, or attach the file by path.')
  return yield* fetchUrl({
    url,
    maxBytes: options.maxBytes,
    http: options.http,
    guardUrl: options.guardUrl,
    maxRedirects: options.maxRedirects,
    fetchTimeoutSeconds: options.fetchTimeoutSeconds,
    name: input.name,
    mediaType: input.mediaType,
  })
})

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
}): Effect.Effect<Loaded, ArtifactRejected> =>
  Effect.gen(function* () {
    const client = HttpClient.withScope(options.http)
    let url = options.url
    const failed = (detail: string) => reject('fetch-failed', `${url.href} could not be downloaded: ${detail}`, 'Check the URL opens in a browser, then retry.')
    // Each hop is guarded before it is requested: a public URL may redirect to a private one.
    const hop = (target: URL) =>
      options.guardUrl(target).pipe(
        Effect.andThen(client.execute(HttpClientRequest.get(target))),
        Effect.mapError(error => (error._tag === 'ArtifactRejected' ? error : failed(error.message))),
      )
    let response = yield* hop(url)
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
