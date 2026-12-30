import type { BrowserFrame, PictureCodec, PictureColours } from './protocol.ts'
import { quantizers } from './video.ts'

/** The page as the browser drew it last. */
export interface Source {
  /** None from an encoder that takes the picture from the page itself. */
  readonly jpeg?: Buffer
  readonly width: number
  readonly height: number
  /** What it counts itself: a sharp one has four for each of the page's. */
  readonly pixels: number
}

/** `key` also when none was asked for: a picture of another size than the one before starts anew. */
interface Encoded {
  readonly data: string
  readonly key: boolean
  readonly colours: PictureColours
  /** Of the page it shows, when that can be another picture than the one it was asked for: an encoder of its own takes the newest. */
  readonly width?: number
  readonly height?: number
}

/** Makes pictures of a video, each from what changed since the one before. */
export interface Encoder {
  readonly codec: Exclude<PictureCodec, 'jpeg'>
  /** Without `jpeg`, the last one again. Answers in the order it was asked. */
  readonly encode: (picture: { readonly jpeg?: Buffer; readonly key: boolean; readonly quantizer: number }) => Promise<Encoded>
}

/** One picture is encoded while the next one is on its way to the encoder. */
const AT_ONCE = 2
/** Pictures of 250 kB that need nothing before them come at most this often; a page's first one comes at once. */
const KEY_GAP = 1000
/** Letters of a picture of this many pixels, and in proportion of a larger one: below `light` there is room for a better one, above `heavy` a link has better use for them. */
const WEIGHT = { pixels: 2_000_000, light: 60_000, heavy: 130_000 }

/**
 * Which pictures of the page leave, and how good each is. Those who look give credit (`allow`): without it a picture is
 * kept back, and once there is some the newest one leaves, so nobody watches a line of old ones. With an encoder a picture
 * is as good as the link carries at full speed, and nearly without loss once the page is calm.
 */
export const makePictureFlow = ({
  send,
  isCalm,
  onEncoderFailed,
}: {
  readonly send: (frame: BrowserFrame) => void
  readonly isCalm: () => boolean
  readonly onEncoderFailed: (error: unknown) => void
}) => {
  let encoder: Encoder | undefined
  let newest: Source | undefined
  /** Whether `newest` has yet to leave. */
  let isFresh = false
  /** Whether what the viewers have of `newest` is less than nearly without loss. */
  let isRough = false
  let held = false
  let sent = 0
  let encoding = 0
  let credit = { upTo: 0, keys: 0 }
  /** How many of the asked keys were answered: the first picture is always one. */
  let keysDone = -1
  let keyAt = Number.NEGATIVE_INFINITY
  let keyTimer: NodeJS.Timeout | undefined
  let quantizer = quantizers.start

  const needsKey = () => keysDone < credit.keys

  const sendWhole = ({ jpeg, width, height }: Source) => {
    if (jpeg === undefined) return
    sent += 1
    send({ codec: 'jpeg', key: true, data: jpeg.toString('base64'), width, height, colours: 'jpeg', held })
    held = false
    isFresh = false
    keysDone = credit.keys
  }

  /** Better pictures as long as they are light and all of them leave; worse ones, faster, as soon as one was kept back. */
  const adapt = (letters: number, pixels: number, wasHeld: boolean) => {
    const size = Math.max(pixels / WEIGHT.pixels, 1)
    if (wasHeld) quantizer += 4
    else if (letters > WEIGHT.heavy * size) quantizer += 1
    else if (letters < WEIGHT.light * size) quantizer -= 0.5
    quantizer = Math.min(Math.max(quantizer, quantizers.fine), quantizers.coarse)
  }

  const encodeNewest = (by: Encoder, { jpeg, width, height, pixels }: Source, key: boolean) => {
    // One that is new goes as it comes, and once more without loss when nothing newer waits.
    const isFine = !isFresh && !key
    // oxlint-disable-next-line antislop/no-passthrough-variable -- what was held before this picture; `held` starts over for the next one
    const wasHeld = held
    const picture = { ...(isFresh && jpeg !== undefined ? { jpeg } : {}), key, quantizer: Math.round(isFine ? quantizers.fine : quantizer) }
    encoding += 1
    held = false
    isFresh = false
    isRough = picture.quantizer > quantizers.fine
    if (key) {
      keysDone = credit.keys
      keyAt = performance.now()
    }
    by.encode(picture).then(
      made => {
        if (encoder !== by) return
        encoding -= 1
        sent += 1
        send({ codec: by.codec, width, height, ...made, held: wasHeld })
        if (!made.key && !isFine) adapt(made.data.length, pixels, wasHeld)
        pump()
      },
      (error: unknown) => {
        if (encoder === by) onEncoderFailed(error)
      },
    )
  }

  const pump = (): void => {
    if (newest === undefined || sent + encoding >= credit.upTo) return
    if (encoder === undefined) {
      if (isFresh || needsKey()) sendWhole(newest)
      return
    }
    if (encoding >= AT_ONCE) return
    const wait = needsKey() ? keyAt + KEY_GAP - performance.now() : undefined
    clearTimeout(keyTimer)
    if (wait !== undefined && wait > 0) keyTimer = setTimeout(pump, wait)
    const key = wait !== undefined && wait <= 0
    if (key || isFresh || (isRough && isCalm())) encodeNewest(encoder, newest, key)
  }

  return {
    /** The page looks different. */
    came: (source: Source) => {
      newest = source
      isFresh = true
      if (sent + encoding >= credit.upTo) held = true
      pump()
    },
    /** What the viewers have room for, and how often they asked for a picture that needs none before it. */
    allow: (next: { readonly upTo: number; readonly keys: number }) => {
      credit = next
      pump()
    },
    /** The page stands still from now on: its last picture leaves again, as good as it gets. */
    calmed: () => pump(),
    /** From now on pictures are made by `next`, or go whole. What the one before was still at is not sent. */
    use: (next: Encoder | undefined) => {
      encoder = next
      encoding = 0
      keysDone = -1
      keyAt = Number.NEGATIVE_INFINITY
      quantizer = quantizers.start
      isFresh = newest !== undefined
      pump()
    },
    /** There is no page to show any more. */
    forget: () => {
      clearTimeout(keyTimer)
      newest = undefined
      isFresh = false
      isRough = false
      held = false
    },
  }
}
