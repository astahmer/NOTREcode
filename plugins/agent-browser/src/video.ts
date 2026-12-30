import type { BrowserType } from 'playwright-core'
import { openFeed } from './encoder-feed.ts'
import { type VideoCodec, videoCodecs } from './protocol.ts'

/**
 * The page's pictures as a video. A picture of a sharp screen weighs 1 MB as a JPEG nearly without loss, and what changed
 * since the one before a thirtieth of that. The encoder is Chromium's own, in a second one beside the thread's, for a
 * browser that was only attached to and lends nothing; one started here makes its video itself (tab-video.ts).
 */

/** How coarse a picture is, from nearly without loss to one a slow link still carries at full speed. AV1 and VP9 count alike. */
export const quantizers = { fine: 14, start: 34, coarse: 56 }

/** A machine that takes this many milliseconds for a picture, on average, shows a page that moves better in light JPEGs. */
const SLOW = 100
/** Pictures it is judged by; the first ones start the encoder up. */
const JUDGED = 30

/** `folder` is the profile of the Chromium it opens, inside the thread's own: whatever ends that one's processes ends these. */
export const openEncoder = async (
  chromium: BrowserType,
  {
    folder,
    env,
    codec,
    onGone,
  }: { readonly folder: string; readonly env: Record<string, string | undefined>; readonly codec: VideoCodec; readonly onGone: () => void },
) => {
  const feed = await openFeed()
  const context = await chromium
    .launchPersistentContext(folder, { headless: true, env, handleSIGINT: false, handleSIGTERM: false, handleSIGHUP: false })
    .catch((error: unknown) => {
      feed.close()
      throw error
    })
  context.on('close', onGone)
  const close = async () => {
    context.off('close', onGone)
    feed.close()
    await context.close()
  }
  try {
    const page = context.pages()[0] ?? (await context.newPage())
    page.on('crash', onGone)
    await page.goto(feed.url)
    const encoder = await page.evaluateHandle(
      async ({ codec, name, pictures }) => {
        const settings = (width: number, height: number): VideoEncoderConfig => ({
          codec: name,
          width,
          height,
          framerate: 60,
          latencyMode: 'realtime',
          bitrateMode: 'quantizer',
          // A page is mostly text that scrolls: a third lighter, and half as heavy after a gap.
          contentHint: 'text',
        })
        const { supported } = await VideoEncoder.isConfigSupported(settings(1280, 800))
        if (supported !== true) throw new Error(`this Chromium makes no ${codec} video`)
        const asked: Array<{ readonly done: (made: { readonly data: string; readonly key: boolean }) => void; readonly fail: (error: unknown) => void }> = []
        const base64 = (chunk: EncodedVideoChunk) => {
          const bytes = new Uint8Array(chunk.byteLength)
          chunk.copyTo(bytes)
          return bytes.toBase64()
        }
        const encoder = new VideoEncoder({
          output: chunk => asked.shift()?.done({ data: base64(chunk), key: chunk.type === 'key' }),
          error: error => {
            for (const each of asked.splice(0)) each.fail(error)
          },
        })
        const { body } = await fetch(pictures)
        if (body === null) throw new Error('no picture comes to the encoder')
        const reader = body.getReader()
        let rest = new Uint8Array(0)
        const take = async (length: number) => {
          const taken = new Uint8Array(length)
          for (let at = 0; at < length;) {
            if (rest.length === 0) {
              const { value } = await reader.read()
              if (value === undefined) throw new Error('the pictures stopped')
              rest = value
            }
            const part = rest.subarray(0, length - at)
            taken.set(part, at)
            at += part.length
            rest = rest.subarray(part.length)
          }
          return taken
        }
        let reading: Promise<unknown> = Promise.resolve()
        const nextBytes = () => {
          const bytes = reading.then(() => take(4)).then(length => take(new DataView(length.buffer).getUint32(0)))
          reading = bytes.catch(() => undefined)
          return bytes
        }
        // Not `createImageBitmap`: this one leaves the picture in the colours a JPEG and a video both have, in a third of the time.
        const nextPicture = async () => {
          const decoder = new ImageDecoder({ type: 'image/jpeg', data: await nextBytes() })
          const { image } = await decoder.decode()
          decoder.close()
          return image
        }
        let size = ''
        let count = 0
        let last: Promise<VideoFrame> | undefined
        let line: Promise<unknown> = Promise.resolve()
        const encode = async (before: Promise<unknown>, coming: Promise<VideoFrame>, key: boolean, quantizer: number) => {
          await before
          const picture = await coming
          const now = `${picture.displayWidth}x${picture.displayHeight}`
          const isNew = now !== size
          if (isNew) encoder.configure(settings(picture.displayWidth, picture.displayHeight))
          size = now
          const frame = new VideoFrame(picture, { timestamp: (count += 1) * 16_667 })
          const options = { keyFrame: key || isNew, [codec]: { quantizer } }
          const made = new Promise<{ readonly data: string; readonly key: boolean }>((done, fail) => asked.push({ done, fail }))
          encoder.encode(frame, options)
          frame.close()
          return { made }
        }
        return {
          encode: async ({ isNew, key, quantizer }: { readonly isNew: boolean; readonly key: boolean; readonly quantizer: number }) => {
            // oxlint-disable-next-line antislop/no-passthrough-variable -- the picture before this one, closed once this one took its place
            const old = last
            const coming = isNew ? nextPicture() : old
            if (coming === undefined) throw new Error('there is no picture to encode again')
            last = coming
            const turn = encode(line, coming, key, quantizer)
            line = turn.catch(() => undefined)
            const { made } = await turn
            if (old !== undefined && old !== coming) void old.then(picture => picture.close())
            return made
          },
        }
      },
      { codec, name: videoCodecs[codec], pictures: `${feed.url}/pictures` },
    )

    let count = 0
    let average = 0

    return {
      codec,
      encode: async ({ jpeg, ...how }: { readonly jpeg?: Uint8Array; readonly key: boolean; readonly quantizer: number }) => {
        const from = performance.now()
        if (jpeg !== undefined) feed.send(jpeg)
        const made = await encoder.evaluate((maker, asked) => maker.encode(asked), { ...how, isNew: jpeg !== undefined })
        count += 1
        average += (performance.now() - from - average) / Math.min(count, JUDGED)
        if (count > JUDGED && average > SLOW) throw new Error(`a picture takes this machine ${Math.round(average)} ms to encode`)

        return { ...made, colours: 'jpeg' as const }
      },
      close,
    }
  } catch (error) {
    await close().catch(() => undefined)
    throw error
  }
}
