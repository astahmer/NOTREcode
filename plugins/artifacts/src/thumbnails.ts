import { Effect } from 'effect'
import type { Artifact } from './contracts.ts'
import { thumbnailOf } from './image.ts'
import { imageSizeOf } from './image-size.ts'

/** What one kind of small copy is: its longest side, the stored size it is not worth making for, and how many are kept. */
interface SmallCopy {
  readonly side: number
  /** A stored picture of at most this many bytes is sent as it is: resizing it would cost more than it saves. */
  readonly asStoredBytes: number
  readonly kept: number
}

/** A timeline tile or a media grid row never draws one larger; about 10 kB each, so 256 stay a few megabytes. */
export const thumbnailCopy: SmallCopy = { side: 256, asStoredBytes: 0, kept: 256 }

/** What a page draws before the whole picture: sharp in a 720 px column at 2x. A screenshot of one is 50 to 150 kB. */
export const previewCopy: SmallCopy = { side: 1440, asStoredBytes: 100_000, kept: 96 }

/** What a copy is made from: the digest of the bytes, and their type. */
type Source = Pick<Artifact, 'id' | 'mediaType'>

interface Thumbnail {
  readonly bytes: Uint8Array
  readonly facts: { readonly mediaType: string; readonly width: number | null; readonly height: number | null; readonly hint: string | null }
}

const original = (artifact: Source, bytes: Uint8Array, hint: string | null): Thumbnail => {
  const size = imageSizeOf(bytes)
  return { bytes, facts: { mediaType: artifact.mediaType, width: size?.width ?? null, height: size?.height ?? null, hint } }
}

/**
 * Small images for `artifacts.get` with `include: "thumbnail"`, a read handle opened as a preview and a workspace
 * picture read as one. An id is the digest of its bytes, so a copy never goes stale: each one is made once and kept by
 * id (least recently used out first). An image already within the side is sent as it is; one the image library cannot
 * read is sent whole, with the reason.
 */
export const makeThumbnails = (copy: SmallCopy) => {
  const cache = new Map<string, Thumbnail>()

  const remember = (id: string, thumbnail: Thumbnail) => {
    cache.delete(id)
    cache.set(id, thumbnail)
    for (const oldest of cache.keys()) {
      if (cache.size <= copy.kept) break
      cache.delete(oldest)
    }
    return thumbnail
  }

  const make = (input: { readonly artifact: Source; readonly bytes: Uint8Array }): Effect.Effect<Thumbnail> =>
    Effect.suspend(() => {
      if (!input.artifact.mediaType.startsWith('image/'))
        return Effect.succeed(original(input.artifact, input.bytes, `${input.artifact.mediaType} is not an image: these are the stored bytes.`))
      const size = imageSizeOf(input.bytes)
      const small = size !== undefined && size.width <= copy.side && size.height <= copy.side
      if (small || input.bytes.byteLength <= copy.asStoredBytes) return Effect.succeed(remember(input.artifact.id, original(input.artifact, input.bytes, null)))
      return thumbnailOf({ bytes: input.bytes, maxSide: copy.side }).pipe(
        Effect.map(resized =>
          remember(input.artifact.id, {
            bytes: resized.bytes,
            facts: { mediaType: resized.mediaType, width: resized.width, height: resized.height, hint: null },
          }),
        ),
        Effect.catch(error =>
          Effect.succeed(
            original(
              input.artifact,
              input.bytes,
              `this server could not resize the image (${error.detail}): these are the stored bytes; ${error.hint} for small thumbnails.`,
            ),
          ),
        ),
      )
    })

  /** The small copy of a picture; `read` fetches its stored bytes, and runs only when no copy is kept. */
  const of = <E, R>(input: { readonly artifact: Source; readonly read: Effect.Effect<Uint8Array, E, R> }): Effect.Effect<Thumbnail, E, R> =>
    Effect.suspend(() => {
      const cached = cache.get(input.artifact.id)
      if (cached !== undefined) return Effect.succeed(remember(input.artifact.id, cached))
      return Effect.flatMap(input.read, bytes => make({ artifact: input.artifact, bytes }))
    })

  return { of }
}
