import { Effect, Schema } from 'effect'

/** One encoding attempt: the square's side in pixels and the lossy quality. */
export interface ShrinkStep {
  readonly side: number
  readonly quality: number
}

/** The browser could not decode or encode the picked file as an image. */
export class PictureUnreadable extends Schema.TaggedError<PictureUnreadable>()('PictureUnreadable', {
  message: Schema.String,
  hint: Schema.String,
}) {}

const unreadable = (what: string) => (cause: unknown) =>
  new PictureUnreadable({
    message: `${what}: ${cause instanceof Error ? cause.message : String(cause)}`,
    hint: 'Pick a PNG, JPEG or WebP image, or another photo.',
  })

const KEPT_TYPES = new Set(['image/png', 'image/jpeg', 'image/webp'])

/**
 * A picked avatar too heavy for the server (a phone photo is megabytes; the default limit is 64 KiB) is shrunk in the
 * browser before it is sent, after Slack and Linear, which crop and resize any photo instead of refusing it. The
 * picture is drawn at most 64 px wide anywhere, so a 256 px centred square loses nothing anyone sees; re-encoding also
 * drops the photo's metadata (a phone's EXIF carries where it was taken).
 */
export class ShrinkPicture {
  /** The largest picture sent as is; anything heavier, or of another image type, is re-encoded. */
  static readonly targetBytes = 60 * 1024

  /** Tried in order until one fits: quality first, then size; the last is far under any limit for a photo. */
  static readonly steps: ReadonlyArray<ShrinkStep> = [
    { side: 256, quality: 0.86 },
    { side: 256, quality: 0.72 },
    { side: 192, quality: 0.72 },
    { side: 128, quality: 0.7 },
    { side: 96, quality: 0.6 },
  ]

  /** The file itself is sent when it is already small and of a type the server takes. */
  static readonly keepsAsIs = (file: { readonly size: number; readonly type: string }, targetBytes = ShrinkPicture.targetBytes) =>
    file.size <= targetBytes && KEPT_TYPES.has(file.type)

  /** The first step whose encoding fits, else the smallest one tried, which the server then judges against its limit. */
  static readonly firstThatFits = <E, R>(
    encode: (step: ShrinkStep) => Effect.Effect<Blob, E, R>,
    targetBytes = ShrinkPicture.targetBytes,
    steps: ReadonlyArray<ShrinkStep> = ShrinkPicture.steps,
  ) =>
    Effect.gen(function* () {
      let smallest: Blob | undefined
      for (const step of steps) {
        const blob = yield* encode(step)
        if (blob.size <= targetBytes) return blob
        if (smallest === undefined || blob.size < smallest.size) smallest = blob
      }

      return smallest
    })

  /**
   * The picture `participants.set` should carry: the file itself when small enough, else a 256 px (or smaller) square
   * re-encoded until it fits. Fails when the browser cannot decode the file as an image.
   */
  static readonly of = (file: File): Effect.Effect<Blob, PictureUnreadable> =>
    ShrinkPicture.keepsAsIs(file)
      ? Effect.succeed(file)
      : Effect.acquireUseRelease(
          Effect.tryPromise({ try: () => createImageBitmap(file), catch: unreadable('the image could not be decoded') }),
          bitmap =>
            Effect.flatMap(ShrinkPicture.firstThatFits(encodeSquare(bitmap)), blob =>
              blob === undefined ? Effect.fail(unreadable('the image could not be encoded')('no step ran')) : Effect.succeed(blob),
            ),
          bitmap => Effect.sync(() => bitmap.close()),
        )
}

/** Draws the centred square of the bitmap at `side` px and encodes it: WebP, or JPEG where the browser cannot (Safari). */
const encodeSquare = (bitmap: ImageBitmap) => (step: ShrinkStep) =>
  Effect.tryPromise({
    try: async () => {
      const crop = Math.min(bitmap.width, bitmap.height)
      const side = Math.max(1, Math.min(step.side, crop))
      const canvas = new OffscreenCanvas(side, side)
      const context = canvas.getContext('2d')
      if (context === null) throw new Error('no 2d canvas')
      context.imageSmoothingQuality = 'high'
      const draw = () => context.drawImage(bitmap, (bitmap.width - crop) / 2, (bitmap.height - crop) / 2, crop, crop, 0, 0, side, side)
      draw()
      const webp = await canvas.convertToBlob({ type: 'image/webp', quality: step.quality })
      if (webp.type === 'image/webp') return webp
      // JPEG has no transparency: a transparent PNG would turn black, so it sits on white.
      context.fillStyle = '#ffffff'
      context.fillRect(0, 0, side, side)
      draw()
      return canvas.convertToBlob({ type: 'image/jpeg', quality: step.quality })
    },
    catch: unreadable('the image could not be encoded'),
  })
