import { Effect, Result } from 'effect'
import { Base64 } from 'effect/encoding'
import type { HttpClient } from 'effect/http'
import type { ArtifactRejected } from './contracts.ts'
import { Download, type Loaded } from './download.ts'

interface SourceInput {
  readonly path?: string | undefined
  readonly url?: string | undefined
  readonly base64?: string | undefined
  readonly text?: string | undefined
  readonly upload?: string | undefined
  readonly name?: string | undefined
  readonly mediaType?: string | undefined
}

/** `data:<type>;base64,<data>` or bare base64. */
const fromBase64 = (value: string, max: number) => {
  const match = /^data:([^;,]+)?(?:;[^,]*)?;base64,(.*)$/s.exec(value)
  const data = (match?.[2] ?? value).replace(/\s+/g, '')
  // Base64 is 4 characters per 3 bytes: refuse before decoding something far over the limit.
  if (Math.floor((data.length * 3) / 4) > max + 3) return Effect.fail(Download.tooLarge(`about ${Math.floor((data.length * 3) / 4)}`, max))
  const decoded = Base64.decode(data)
  if (Result.isFailure(decoded))
    return Effect.fail(Download.reject('invalid-source', 'base64 is not valid', 'Send standard base64 (or a data: URL) of the file bytes.'))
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
    return yield* Download.reject(
      'invalid-source',
      given.length === 0 ? 'no source was given' : `${given.length} sources were given`,
      'Pass exactly one of path, url, base64, text or upload.',
    )
  if (input.text !== undefined) {
    const bytes = new TextEncoder().encode(input.text)
    if (bytes.length > options.maxBytes) return yield* Download.tooLarge(bytes.length, options.maxBytes)
    return { bytes, name: input.name, declared: input.mediaType }
  }
  if (input.base64 !== undefined) {
    const decoded = yield* fromBase64(input.base64, options.maxBytes)
    if (decoded.bytes.length > options.maxBytes) return yield* Download.tooLarge(decoded.bytes.length, options.maxBytes)
    return { bytes: decoded.bytes, name: input.name, declared: input.mediaType ?? decoded.declared }
  }
  if (input.upload !== undefined) return { bytes: yield* options.takeUpload(input.upload), name: input.name, declared: input.mediaType }
  if (input.path !== undefined) {
    if (options.localSource === undefined)
      return yield* Download.reject(
        'blocked-path',
        'local file sources are unavailable on this host',
        'Send the file as base64 or text, or enable a local file source on the NOTREcode server.',
      )
    const loaded = yield* options.localSource.read({ path: input.path, maxBytes: options.maxBytes })
    if (loaded.bytes.length > options.maxBytes) return yield* Download.tooLarge(loaded.bytes.length, options.maxBytes)
    return { bytes: loaded.bytes, name: input.name ?? loaded.name, declared: input.mediaType }
  }
  const raw = input.url ?? ''
  const url = URL.canParse(raw) ? new URL(raw) : undefined
  if (url === undefined || (url.protocol !== 'http:' && url.protocol !== 'https:'))
    return yield* Download.reject('invalid-source', `${raw} is not an http(s) URL`, 'Pass an absolute http:// or https:// URL, or attach the file by path.')
  return yield* Download.fetchUrl({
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
