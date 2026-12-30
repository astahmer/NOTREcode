import { type BrowserFrame, type PictureColours, type VideoCodec, videoCodecs, videoColours } from '../protocol.ts'

/** A loop, not `Uint8Array.from` with a callback: that took ten times as long for a picture, sixty times a second. */
const bytesOf = (base64: string) => {
  const letters = atob(base64)
  const bytes = new Uint8Array(letters.length)
  for (let at = 0; at < letters.length; at += 1) bytes[at] = letters.charCodeAt(at)

  return bytes
}

const settingsOf = (codec: VideoCodec, colours: PictureColours): VideoDecoderConfig => ({
  codec: videoCodecs[codec],
  optimizeForLatency: true,
  colorSpace: videoColours(colours),
})

/** The video codecs this browser shows. None on a page without a secure address: it has no WebCodecs, and gets JPEGs. */
export const shownCodecs = async (): Promise<ReadonlyArray<VideoCodec>> => {
  if (!('VideoDecoder' in globalThis)) return []
  const answers = await Promise.all(
    (['av1', 'vp9'] as const).map(async codec => {
      const { supported } = await VideoDecoder.isConfigSupported(settingsOf(codec, 'bt601')).catch(() => ({ supported: false }))
      return supported === true ? [codec] : []
    }),
  )

  return answers.flat()
}

/**
 * Turns the pictures of `browser.view` into images, in the order they came. `onFailed`: this browser cannot go on with
 * the video, and the pictures after this one mean nothing to it.
 */
export const makePictureDecoder = <A extends BrowserFrame>({
  onImage,
  onFailed,
}: {
  /** The image is the caller's to close. */
  readonly onImage: (image: ImageBitmap | VideoFrame, frame: A) => void
  readonly onFailed: () => void
}) => {
  let decoder: VideoDecoder | undefined
  let configured = ''
  let count = 0
  let isClosed = false
  /** The pictures on their way through a decoder, by the number each was given: a video picture has it as its timestamp. */
  const coming = new Map<number, A>()
  let line: Promise<void> = Promise.resolve()

  const reset = () => {
    if (decoder !== undefined && decoder.state !== 'closed') decoder.close()
    decoder = undefined
    configured = ''
    coming.clear()
  }
  const fail = () => {
    reset()
    if (!isClosed) onFailed()
  }

  const addJpeg = (frame: A) => {
    const image = createImageBitmap(new Blob([bytesOf(frame.data)], { type: 'image/jpeg' })).catch(() => undefined)
    const number = (count += 1)
    coming.set(number, frame)
    line = line.then(async () => {
      const shown = await image
      const isWanted = coming.delete(number)
      // One that cannot be decoded is skipped: the next one shows the same page.
      if (shown === undefined) return
      if (isWanted) onImage(shown, frame)
      else shown.close()
    })
  }

  const addVideo = (codec: VideoCodec, frame: A) => {
    const wanted = `${codec} ${frame.colours}`
    if (decoder === undefined || configured !== wanted) {
      reset()
      // What comes before a picture that stands by itself was meant for a decoder that is gone.
      if (!frame.key) return
      decoder = new VideoDecoder({
        output: image => {
          const shown = coming.get(image.timestamp)
          coming.delete(image.timestamp)
          if (shown === undefined) image.close()
          else onImage(image, shown)
        },
        error: fail,
      })
      decoder.configure(settingsOf(codec, frame.colours))
      configured = wanted
    }
    count += 1
    coming.set(count, frame)
    decoder.decode(new EncodedVideoChunk({ type: frame.key ? 'key' : 'delta', timestamp: count, data: bytesOf(frame.data) }))
  }

  return {
    add: (frame: A) => {
      try {
        if (frame.codec === 'jpeg') addJpeg(frame)
        else addVideo(frame.codec, frame)
      } catch {
        fail()
      }
    },
    /** None of the pictures given so far is shown any more. The decoder stays: a later one may build on them. */
    forget: () => coming.clear(),
    close: () => {
      isClosed = true
      reset()
    },
  }
}
