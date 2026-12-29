import { Duration, Effect, PartitionedSemaphore } from 'effect'
import { IMAGE_BYTE_LIMIT } from '../../domain/pull-request-image.ts'
import type { PullRequestImage, PullRequestImageRefusal } from '../../domain/pull-request-image.ts'
import { pullRequestTargetKey } from '../../domain/pull-request-target.ts'
import type { PullRequestTarget } from '../../domain/pull-request-target.ts'
import { imageMediaTypeOf } from './github-image-bytes.ts'

const GITHUB_IMAGE_HOSTS: ReadonlySet<string> = new Set([
  'camo.githubusercontent.com',
  'cloud.githubusercontent.com',
  'private-user-images.githubusercontent.com',
  'raw.githubusercontent.com',
  'user-images.githubusercontent.com',
])

const MAX_REDIRECTS = 3
const MAX_DOWNLOADS_AT_ONCE = 6

const BOTH_ATTEMPTS_TIME_LIMIT_FROM_TURN = Duration.seconds(15)

type ImageRefusal = PullRequestImageRefusal

export type ImageDownload =
  | { readonly _tag: 'Downloaded'; readonly image: PullRequestImage }
  | { readonly _tag: 'Refused'; readonly reason: ImageRefusal; readonly status: number | null }

export type DownloadGitHubImage = <E>(
  pullRequest: PullRequestTarget,
  address: string,
  rereadExpiredAddress: Effect.Effect<string | null, E>,
) => Effect.Effect<ImageDownload, E>

const refused = (reason: ImageRefusal, status: number | null = null): ImageDownload => ({ _tag: 'Refused', reason, status })

const allowedAddress = (address: string, base?: URL): URL | null => {
  const url = URL.parse(address, base)
  return url !== null && url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && GITHUB_IMAGE_HOSTS.has(url.hostname)
    ? url
    : null
}

/** An attachment's address carries a signature that runs out 300 s after GitHub wrote it: it is then refused like one that never was. */
const mayHaveExpired = (address: string, download: ImageDownload): boolean =>
  download._tag === 'Refused' &&
  download.status !== null &&
  [401, 403, 404, 410].includes(download.status) &&
  URL.parse(address)?.hostname === 'private-user-images.githubusercontent.com'

const readWithinLimit = async (body: ReadableStream<Uint8Array>): Promise<Uint8Array | null> => {
  const reader = body.getReader()
  const chunks: Array<Uint8Array> = []
  let size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) {
      break
    }
    size += value.byteLength
    if (size > IMAGE_BYTE_LIMIT) {
      void reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    bytes.set(chunk, offset)
    offset += chunk.byteLength
  }
  return bytes
}

const discard = (response: Response): void => void response.body?.cancel().catch(() => undefined)

const isRedirect = (status: number): boolean => [301, 302, 303, 307, 308].includes(status)

export const makeGitHubImageDownload = Effect.fnUntraced(function* (options: { readonly fetch: typeof globalThis.fetch }) {
  const turns = yield* PartitionedSemaphore.make<string>({ permits: MAX_DOWNLOADS_AT_ONCE })

  const downloadNow = async (address: string, signal: AbortSignal): Promise<ImageDownload> => {
    let url = allowedAddress(address)
    for (let redirects = 0; url !== null; redirects += 1) {
      const response = await options.fetch(url.href, { method: 'GET', headers: { accept: 'image/*' }, redirect: 'manual', credentials: 'omit', signal })
      if (isRedirect(response.status)) {
        discard(response)
        if (redirects === MAX_REDIRECTS) {
          return refused('redirects')
        }
        url = allowedAddress(response.headers.get('location') ?? '', url)
        continue
      }
      if (response.status !== 200 || response.body === null) {
        discard(response)
        return refused('status', response.status)
      }
      const bytes = await readWithinLimit(response.body)
      if (bytes === null) {
        return refused('size')
      }
      const mediaType = imageMediaTypeOf(bytes)
      return mediaType === null ? refused('type') : { _tag: 'Downloaded', image: { mediaType, bytes } }
    }
    return refused('address')
  }

  const attempt = (address: string) => Effect.tryPromise(signal => downloadNow(address, signal)).pipe(Effect.orElseSucceed(() => refused('network')))

  const download: DownloadGitHubImage = (pullRequest, address, rereadExpiredAddress) =>
    turns.withPermit(pullRequestTargetKey(pullRequest))(
      Effect.gen(function* () {
        const first = yield* attempt(address)
        if (!mayHaveExpired(address, first)) {
          return first
        }
        const again = yield* rereadExpiredAddress

        return again === null ? first : yield* attempt(again)
      }).pipe(Effect.timeoutOrElse({ duration: BOTH_ATTEMPTS_TIME_LIMIT_FROM_TURN, orElse: () => Effect.succeed(refused('time')) })),
    )
  return download
})
