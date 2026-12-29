import type { PullRequestImageMediaType } from '../../domain/pull-request-image.ts'

export type RasterMediaType = Exclude<PullRequestImageMediaType, 'image/svg+xml'>

export type ImageDimensions = { readonly width: number; readonly height: number }

const asciiAt = (view: DataView, offset: number, length: number): string => {
  let text = ''
  for (let at = offset; at < offset + length; at += 1) {
    text += String.fromCodePoint(view.getUint8(at))
  }
  return text
}

const largest = (all: ReadonlyArray<ImageDimensions>): ImageDimensions | null =>
  all.length === 0 ? null : { width: Math.max(...all.map(({ width }) => width)), height: Math.max(...all.map(({ height }) => height)) }

const pngDimensions = (view: DataView): ImageDimensions | null =>
  asciiAt(view, 12, 4) === 'IHDR' ? { width: view.getUint32(16), height: view.getUint32(20) } : null

const colorTableLength = (flags: number): number => ((flags & 0x80) === 0 ? 0 : 3 * 2 ** ((flags & 0x07) + 1))

const gifDimensions = (view: DataView): ImageDimensions | null => {
  let at = 13 + colorTableLength(view.getUint8(10))
  while (view.getUint8(at) === 0x21) {
    at += 2
    while (view.getUint8(at) !== 0) {
      at += 1 + view.getUint8(at)
    }
    at += 1
  }
  return view.getUint8(at) === 0x2c
    ? largest([
        { width: view.getUint16(6, true), height: view.getUint16(8, true) },
        { width: view.getUint16(at + 1, true) + view.getUint16(at + 5, true), height: view.getUint16(at + 3, true) + view.getUint16(at + 7, true) },
      ])
    : null
}

const isJpegFrame = (marker: number): boolean => marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)

const isSkippedJpegSegment = (marker: number): boolean => [0xc4, 0xcc, 0xdb, 0xdd, 0xfe].includes(marker) || (marker >= 0xe0 && marker <= 0xef)

const jpegDimensions = (view: DataView): ImageDimensions | null => {
  let at = 2
  while (view.getUint8(at) === 0xff) {
    const marker = view.getUint8(at + 1)
    if (isJpegFrame(marker)) {
      return { width: view.getUint16(at + 7), height: view.getUint16(at + 5) }
    }
    if (marker === 0xff) {
      at += 1
    } else if (isSkippedJpegSegment(marker)) {
      at += 2 + view.getUint16(at + 2)
    } else {
      return null
    }
  }
  return null
}

const uint24 = (view: DataView, offset: number): number => view.getUint16(offset, true) + view.getUint8(offset + 2) * 0x1_00_00

const webpDimensions = (view: DataView): ImageDimensions | null => {
  const format = asciiAt(view, 12, 4)
  if (format === 'VP8X') {
    return { width: 1 + uint24(view, 24), height: 1 + uint24(view, 27) }
  }
  if (format === 'VP8L') {
    const packed = view.getUint32(21, true)
    return { width: 1 + (packed & 0x3f_ff), height: 1 + ((packed >>> 14) & 0x3f_ff) }
  }
  return format === 'VP8 ' ? { width: view.getUint16(26, true) & 0x3f_ff, height: view.getUint16(28, true) & 0x3f_ff } : null
}

type Box = { readonly type: string; readonly start: number; readonly end: number }

const boxesOf = (view: DataView, from: number, to: number): ReadonlyArray<Box> => {
  const boxes: Array<Box> = []
  let at = from
  while (at < to) {
    const size = view.getUint32(at)
    if (size < 8 || at + size > to) {
      throw new RangeError('A box does not fit in the one that holds it')
    }
    boxes.push({ type: asciiAt(view, at + 4, 4), start: at + 8, end: at + size })
    at += size
  }
  return boxes
}

const FULL_BOX_HEADER = 4

const avifDimensions = (view: DataView): ImageDimensions | null => {
  const inside = (boxes: ReadonlyArray<Box>, type: string, header = 0) =>
    boxes.filter(box => box.type === type).flatMap(box => boxesOf(view, box.start + header, box.end))
  const metadata = inside(boxesOf(view, 0, view.byteLength), 'meta', FULL_BOX_HEADER)
  const properties = inside(inside(metadata, 'iprp'), 'ipco')
  return largest(properties.filter(({ type }) => type === 'ispe').map(({ start }) => ({ width: view.getUint32(start + 4), height: view.getUint32(start + 8) })))
}

const DIMENSIONS_OF = {
  'image/png': pngDimensions,
  'image/jpeg': jpegDimensions,
  'image/gif': gifDimensions,
  'image/webp': webpDimensions,
  'image/avif': avifDimensions,
} as const satisfies Readonly<Record<RasterMediaType, (view: DataView) => ImageDimensions | null>>

export const imageDimensionsOf = (bytes: Uint8Array, mediaType: RasterMediaType): ImageDimensions | null => {
  try {
    return DIMENSIONS_OF[mediaType](new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength))
  } catch {
    return null
  }
}
