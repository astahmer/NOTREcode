import type { Page } from '@playwright/test'
import { Console, Effect, FileSystem, Path } from 'effect'
import { takePicture } from './picture.ts'

/**
 * A committed screenshot is evidence (golden rule 9), not a build output: a `NOTRECODE_SCREENSHOTS=1` run must not rewrite
 * a capture for a pixel of antialiasing, or `jj diff` after two runs of the same suite is noise. A new picture replaces the
 * old one only when at least 0.1 % of its pixels changed (or the page changed size): real UI drift moves far more,
 * font rendering on another machine far less.
 */
const pixelChangeThreshold = 0.001

/** Sharp, loaded on the first capture that needs pixels: a run that writes nothing never pays for the native module. */
const loadSharp = Effect.tryPromise(() => import('sharp').then(module => module.default))

/**
 * The switch a drift check sets beside `NOTRECODE_SCREENSHOTS=1` (`verification/src/checks/web-screenshots.ts`): a capture
 * that only has a committed PNG is compared against it, so an unchanged screen reports `kept` instead of being rewritten
 * under the new name. A refresh run leaves it unset and always creates the WebP.
 */
export const compareSwitch = 'NOTRECODE_COMPARE_SCREENSHOTS'

/** The verdict a writer reports under `NOTRECODE_SCREENSHOTS=1`: `kept` left the committed file alone. */
export interface Verdict {
  readonly keep: boolean
  /** The changed share of the pixels, `null` when the old file cannot be read as an image of the same size. */
  readonly ratio: number | null
  readonly reason: 'missing' | 'same-bytes' | 'same-size' | 'size-changed' | 'undecodable' | 'compared'
}

interface Decoded {
  readonly width: number
  readonly height: number
  /** Row-major RGBA, one byte per channel. */
  readonly pixels: Uint8Array
}

export const decodeScreenshot = async (bytes: Uint8Array): Promise<Decoded> => {
  const sharp = await Effect.runPromise(loadSharp)
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  return { width: info.width, height: info.height, pixels: data }
}

/** Whether a newly captured picture should replace `previous`; the share of pixels that differ is the whole rule. */
export const verdictFor = async (previous: Uint8Array | undefined, next: Uint8Array): Promise<Verdict> => {
  if (previous === undefined) return { keep: false, ratio: null, reason: 'missing' }
  if (previous.length === next.length && previous.every((byte, index) => byte === next[index])) return { keep: true, ratio: 0, reason: 'same-bytes' }
  const [before, after] = await Promise.all([decodeScreenshot(previous).catch(() => undefined), decodeScreenshot(next).catch(() => undefined)])
  if (before === undefined || after === undefined) return { keep: false, ratio: null, reason: 'undecodable' }
  if (before.width !== after.width || before.height !== after.height) return { keep: false, ratio: null, reason: 'size-changed' }
  let changed = 0
  const pixels = before.width * before.height
  for (let pixel = 0; pixel < pixels; pixel += 1) {
    const at = pixel * 4
    if (
      before.pixels[at] !== after.pixels[at] ||
      before.pixels[at + 1] !== after.pixels[at + 1] ||
      before.pixels[at + 2] !== after.pixels[at + 2] ||
      before.pixels[at + 3] !== after.pixels[at + 3]
    )
      changed += 1
  }
  const ratio = changed / Math.max(1, pixels)
  return { keep: ratio < pixelChangeThreshold, ratio, reason: 'compared' }
}

/** Writes a lossless WebP unless the committed picture is the same within the threshold; reports what it did. */
export const writeScreenshot = Effect.fn('screenshot write')(function* (options: { readonly file: string; readonly bytes: Uint8Array }) {
  const fs = yield* FileSystem.FileSystem
  const path = yield* Path.Path
  const file = options.file.replace(/\.png$/u, '.webp')
  const legacy = file.replace(/\.webp$/u, '.png')
  // A drift check reads the legacy baseline it still has; a refresh always creates the new format.
  const baseline = globalThis.process?.env[compareSwitch] === '1' && !(yield* fs.exists(file)) ? legacy : file
  const previous = (yield* fs.exists(baseline)) ? yield* fs.readFile(baseline) : undefined
  const verdict = yield* Effect.promise(() => verdictFor(previous, options.bytes))
  if (verdict.keep) return `kept ${path.basename(file)} (${(verdict.ratio ?? 0).toFixed(4)})`
  const sharp = yield* loadSharp
  const encoded = yield* Effect.tryPromise(() => sharp(options.bytes).webp({ lossless: true, effort: 6 }).toBuffer())
  // The first picture of a new folder: nothing else creates it.
  yield* fs.makeDirectory(path.dirname(file), { recursive: true })
  yield* fs.writeFile(file, encoded)

  return `rewritten ${path.basename(file)} (${verdict.ratio === null ? verdict.reason : verdict.ratio.toFixed(4)})`
})

/** Reports the verdict on the console (a recorded run says which captures it kept). */
export const writeScreenshotReported = (options: { readonly file: string; readonly bytes: Uint8Array }) =>
  writeScreenshot(options).pipe(
    Effect.tap(report => Console.log(report)),
    Effect.asVoid,
  )

/**
 * A writer of full-page screenshots into `directory` (or of the element `area` names), only under `NOTRECODE_SCREENSHOTS=1`
 * (golden rule 9): a normal run proves the screen and writes nothing. The pointer rests off the content first, so no row
 * shows a hover it was never given.
 */
export const shootInto = (options: { readonly directory: string }) => (page: Page, name: string, area?: string) =>
  Effect.gen(function* () {
    if (globalThis.process?.env.NOTRECODE_SCREENSHOTS !== '1') return
    const path = yield* Path.Path
    const bytes = yield* takePicture(page, area)
    yield* writeScreenshotReported({ file: path.join(options.directory, name), bytes })
  })
