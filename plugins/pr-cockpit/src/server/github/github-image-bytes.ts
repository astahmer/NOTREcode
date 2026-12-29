import type { PullRequestImageMediaType } from '../../domain/pull-request-image.ts'
import { imageDimensionsOf } from './github-image-dimensions.ts'
import type { RasterMediaType } from './github-image-dimensions.ts'
import { isSvgQuickToDraw, withTextCharactersDecoded } from './github-svg-drawing-work.ts'

const MAX_SVG_BYTES = 64 * 1024
const MAX_IMAGE_PIXELS = 40_000_000

const startsWith = (bytes: Uint8Array, prefix: ReadonlyArray<number>, offset = 0): boolean => prefix.every((byte, index) => bytes[offset + index] === byte)

const asciiAt = (bytes: Uint8Array, offset: number, length: number): string => String.fromCodePoint(...bytes.subarray(offset, offset + length))

/** An ISO media file names its brands in its first box: the size, `ftyp`, the major brand, a version, then the others. */
const isAvif = (bytes: Uint8Array): boolean => {
  if (asciiAt(bytes, 4, 4) !== 'ftyp') {
    return false
  }
  const boxEnd = Math.min(new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0), bytes.length, 256)
  for (let offset = 8; offset + 4 <= boxEnd; offset += 4) {
    if (offset !== 12 && ['avif', 'avis'].includes(asciiAt(bytes, offset, 4))) {
      return true
    }
  }
  return false
}

const utf8TextOf = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

const NOT_SPACE = /\S/u
const DECLARED_ENCODING = /\sencoding\s*=\s*["'](?<encoding>[^"']*)["']/iu
const READ_ENCODING = /^(?:utf-8|us-ascii)$/iu
const MAX_DECLARATION_LENGTH = 200
const MAX_ROOT_NAME_LENGTH = 200

const skipSpace = (text: string, from: number): number => {
  let at = from
  while (at < text.length && !NOT_SPACE.test(text.charAt(at))) {
    at += 1
  }
  return at
}

const endOfDeclaration = (text: string): number | null => {
  const start = skipSpace(text, 0)
  const head = text.slice(start, start + MAX_DECLARATION_LENGTH)
  if (!/^<\?xml\s/iu.test(head)) {
    return start
  }
  const end = head.indexOf('?>')
  if (end === -1) {
    return null
  }
  const encoding = DECLARED_ENCODING.exec(head.slice(0, end))?.groups?.['encoding']
  return encoding === undefined || READ_ENCODING.test(encoding) ? start + end + 2 : null
}

const startsWithSvg = (text: string, from: number): boolean => {
  let at = skipSpace(text, from)
  while (text.startsWith('<!--', at)) {
    const end = text.indexOf('-->', at + 4)
    if (end === -1) {
      return false
    }
    at = skipSpace(text, end + 3)
  }
  return /^<(?:[^\s<>/:]+:)?svg[\s/>]/iu.test(text.slice(at, at + MAX_ROOT_NAME_LENGTH))
}

const UNKNOWN_ENTITY = /&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[\da-f]+);)/iu

const DOCTYPE_OR_ENTITY_DECLARATION = /<!(?:DOCTYPE|ENTITY)/iu
const SCRIPT_OR_HTML_ELEMENT = /[<:](?:script|foreignObject|iframe|embed|object)[\s/>]/iu
const HTML_NAMESPACE = /www\.w3\.org\/1999\/xhtml/iu
const EVENT_HANDLER = /[\s"'/:]on\w+\s*=/iu
const ANIMATED_EVENT_HANDLER = /attributeName\s*=\s*["']\s*(?:[^\s<>/:"'=]+:)?on/iu
const SCRIPT_ADDRESS = /javascript\s*:/iu

const REFUSED_IN_SVG: ReadonlyArray<RegExp> = [DOCTYPE_OR_ENTITY_DECLARATION, SCRIPT_OR_HTML_ELEMENT, HTML_NAMESPACE, EVENT_HANDLER, ANIMATED_EVENT_HANDLER]

const isShowableSvg = (text: string): boolean => {
  const drawingStart = endOfDeclaration(text)
  if (drawingStart === null || !startsWithSvg(text, drawingStart) || text.includes('<?', drawingStart) || UNKNOWN_ENTITY.test(text)) {
    return false
  }
  const decoded = withTextCharactersDecoded(text)
  return !REFUSED_IN_SVG.some(refused => refused.test(decoded)) && !SCRIPT_ADDRESS.test(decoded.replaceAll(/[\t\n\r]/gu, '')) && isSvgQuickToDraw(decoded)
}

const signedMediaTypeOf = (bytes: Uint8Array): RasterMediaType | null => {
  if (startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png'
  }
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg'
  }
  if (['GIF87a', 'GIF89a'].includes(asciiAt(bytes, 0, 6))) {
    return 'image/gif'
  }
  if (asciiAt(bytes, 0, 4) === 'RIFF' && asciiAt(bytes, 8, 4) === 'WEBP') {
    return 'image/webp'
  }
  if (bytes.length >= 12 && isAvif(bytes)) {
    return 'image/avif'
  }
  return null
}

const hasDrawableDimensions = (bytes: Uint8Array, mediaType: RasterMediaType): boolean => {
  const dimensions = imageDimensionsOf(bytes, mediaType)
  return dimensions !== null && dimensions.width > 0 && dimensions.height > 0 && dimensions.width * dimensions.height <= MAX_IMAGE_PIXELS
}

export const imageMediaTypeOf = (bytes: Uint8Array): PullRequestImageMediaType | null => {
  const signed = signedMediaTypeOf(bytes)
  if (signed !== null) {
    return hasDrawableDimensions(bytes, signed) ? signed : null
  }
  const text = bytes.length <= MAX_SVG_BYTES ? utf8TextOf(bytes) : null
  return text !== null && isShowableSvg(text) ? 'image/svg+xml' : null
}
