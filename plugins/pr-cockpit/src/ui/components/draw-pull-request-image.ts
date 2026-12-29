import { Mount } from '@effect/ui'
import { KernelClient } from '@notrecode/web-plugin/client'
import { Effect, Schema } from 'effect'
import { Base64 } from 'effect/encoding'
import { prCockpitPullRequestsImage } from '../../contracts/pull-request-image-contract.ts'
import { PullRequestImageText } from '../../domain/pull-request-image.ts'
import type { PullRequestImage } from '../../domain/pull-request-image.ts'
import { PullRequestTarget } from '../../domain/pull-request-target.ts'

export const DrawnImage = Schema.Struct({ url: Schema.String, width: Schema.NullOr(Schema.String) })
export type DrawnImage = typeof DrawnImage.Type

const NEAR_SCREEN = '600px'

const nearScreen = (element: HTMLElement): Effect.Effect<void> =>
  Effect.callback<void>(resume => {
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          observer.disconnect()
          resume(Effect.void)
        }
      },
      { rootMargin: NEAR_SCREEN, scrollMargin: NEAR_SCREEN },
    )
    observer.observe(element)
    return Effect.sync(() => observer.disconnect())
  })

const MAX_CANVAS_WIDTH = 4096
const MAX_CANVAS_HEIGHT = 800
const MAX_CANVAS_AREA = 500_000
const SVG_DENSITY = 2

// oxlint-disable-next-line antislop/no-export-bag -- the image drawing seam: the pull request image component and changed image view plus the image tests share canvas sizing, widths, byte drawing and the drawing component
export const svgCanvasSize = (natural: { readonly width: number; readonly height: number }, shownWidth: number) => {
  const wanted = (shownWidth / natural.width) * SVG_DENSITY
  const scale = Math.min(
    wanted,
    MAX_CANVAS_WIDTH / natural.width,
    MAX_CANVAS_HEIGHT / natural.height,
    Math.sqrt(MAX_CANVAS_AREA / (natural.width * natural.height)),
  )
  return { width: Math.max(1, Math.floor(natural.width * scale)), height: Math.max(1, Math.floor(natural.height * scale)) }
}

const pixels = (length: string | null): number | null => (length !== null && /^\d+(?:\.\d+)?(?:px)?$/u.test(length) ? Number.parseFloat(length) : null)

export const shownWidthOf = (
  written: { readonly width: string | null; readonly height: string | null },
  natural: { readonly width: number; readonly height: number },
): string | null => {
  const height = pixels(written.height)
  return written.width ?? (height === null || natural.height === 0 ? null : String(Math.round((natural.width * height) / natural.height)))
}

const decoded = async (url: string): Promise<HTMLImageElement> => {
  const image = new Image()
  image.src = url
  await image.decode()
  return image
}

/**
 * Draws an SVG to a PNG. Only the detached image ever holds its `data:` address, and an image runs none of its scripts:
 * opened by itself, the same address would.
 */
const pngOfSvg = async (bytes: Uint8Array, written: { readonly width: string | null; readonly height: string | null }) => {
  const image = await decoded(`data:image/svg+xml;base64,${Base64.encode(bytes)}`)
  const natural = { width: image.naturalWidth, height: image.naturalHeight }
  if (natural.width === 0 || natural.height === 0) {
    throw new Error('The SVG has no size')
  }
  const width = shownWidthOf(written, natural) ?? String(natural.width)
  const canvas = document.createElement('canvas')
  Object.assign(canvas, svgCanvasSize(natural, pixels(width) ?? natural.width))
  canvas.getContext('2d')?.drawImage(image, 0, 0, canvas.width, canvas.height)
  const blob = await new Promise<Blob | null>(resolve => {
    canvas.toBlob(resolve, 'image/png')
  })
  if (blob === null) {
    throw new Error('The SVG could not be drawn')
  }
  return { blob, width, natural }
}

const showable = async (image: PullRequestImage, written: { readonly width: string | null; readonly height: string | null }) =>
  image.mediaType === 'image/svg+xml'
    ? await pngOfSvg(image.bytes, written)
    : { blob: new Blob([new Uint8Array(image.bytes)], { type: image.mediaType }), width: null, natural: null }

export interface DrawnImageSize {
  readonly url: string
  readonly width: number
  readonly height: number
}

export const drawImageBytes = (image: PullRequestImage): Effect.Effect<DrawnImageSize | null> =>
  Effect.suspend(() => {
    let handed = false
    return Effect.scoped(
      Effect.gen(function* () {
        const shown = yield* Effect.tryPromise(() => showable(image, { width: null, height: null }))
        const url = yield* Effect.acquireRelease(
          Effect.sync(() => URL.createObjectURL(shown.blob)),
          held =>
            Effect.sync(() => {
              if (!handed) {
                URL.revokeObjectURL(held)
              }
            }),
        )
        const decodedImage = yield* Effect.result(Effect.tryPromise(() => decoded(url)))

        if (decodedImage._tag === 'Failure') {
          return null
        }
        handed = true
        return {
          url,
          width: shown.natural?.width ?? decodedImage.success.naturalWidth,
          height: shown.natural?.height ?? decodedImage.success.naturalHeight,
        }
      }),
    )
  }).pipe(Effect.orElseSucceed(() => null))

const DrawPullRequestImageArgs = {
  pullRequest: PullRequestTarget,
  imageText: PullRequestImageText,
  address: Schema.String,
  width: Schema.NullOr(Schema.String),
  height: Schema.NullOr(Schema.String),
}
type DrawPullRequestImageArgs = Schema.Struct.Type<typeof DrawPullRequestImageArgs>

export const drawPullRequestImage = (place: HTMLElement, { pullRequest, imageText, address, width, height }: DrawPullRequestImageArgs) =>
  Effect.gen(function* () {
    yield* nearScreen(place)
    const client = yield* KernelClient
    const answer = yield* client.invoke(prCockpitPullRequestsImage, { pullRequest, text: imageText, address })
    if (answer._tag !== 'Found') {
      return null
    }
    const shown = yield* Effect.tryPromise(() => showable(answer, { width, height }))
    const url = yield* Effect.acquireRelease(
      Effect.sync(() => URL.createObjectURL(shown.blob)),
      held => Effect.sync(() => URL.revokeObjectURL(held)),
    )
    const image = yield* Effect.tryPromise(() => decoded(url))

    const drawn: DrawnImage = { url, width: shown.width ?? shownWidthOf({ width, height }, { width: image.naturalWidth, height: image.naturalHeight }) }
    return drawn
  }).pipe(Effect.orElseSucceed(() => null))

export const DrawPullRequestImage = Mount.make('DrawPullRequestImage', { args: DrawPullRequestImageArgs }, drawPullRequestImage)
