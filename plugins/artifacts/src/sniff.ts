/** Leading bytes of the formats a model or a browser treats specially; a match overrides the declared type. */
const signatures: ReadonlyArray<{ readonly mediaType: string; readonly bytes: ReadonlyArray<number | null>; readonly offset?: number }> = [
  { mediaType: 'image/png', bytes: [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] },
  { mediaType: 'image/jpeg', bytes: [0xff, 0xd8, 0xff] },
  { mediaType: 'image/gif', bytes: [0x47, 0x49, 0x46, 0x38] },
  // RIFF....WEBP
  { mediaType: 'image/webp', bytes: [0x52, 0x49, 0x46, 0x46, null, null, null, null, 0x57, 0x45, 0x42, 0x50] },
  { mediaType: 'application/pdf', bytes: [0x25, 0x50, 0x44, 0x46, 0x2d] },
  { mediaType: 'application/zip', bytes: [0x50, 0x4b, 0x03, 0x04] },
  { mediaType: 'application/gzip', bytes: [0x1f, 0x8b] },
]

const byExtension: ReadonlyMap<string, string> = new Map([
  ['png', 'image/png'],
  ['jpg', 'image/jpeg'],
  ['jpeg', 'image/jpeg'],
  ['gif', 'image/gif'],
  ['webp', 'image/webp'],
  ['svg', 'image/svg+xml'],
  ['pdf', 'application/pdf'],
  ['md', 'text/markdown'],
  ['txt', 'text/plain'],
  ['json', 'application/json'],
  ['csv', 'text/csv'],
  ['html', 'text/html'],
  ['css', 'text/css'],
  ['ts', 'text/x-typescript'],
  ['tsx', 'text/x-typescript'],
  ['js', 'text/javascript'],
  ['py', 'text/x-python'],
  ['rs', 'text/x-rust'],
  ['go', 'text/x-go'],
  ['yaml', 'application/yaml'],
  ['yml', 'application/yaml'],
  ['toml', 'application/toml'],
  ['sh', 'text/x-shellscript'],
  ['log', 'text/plain'],
  // A model that was printed as text by its generator (an ASCII STL, an OBJ) is still a model, not a note a reader opens
  // inline: the name's extension wins over the bytes looking like text, so it downloads instead of rendering.
  ['stl', 'model/stl'],
  ['3mf', 'model/3mf'],
  ['obj', 'model/obj'],
  ['zip', 'application/zip'],
])

const matches = (bytes: Uint8Array, signature: (typeof signatures)[number]) => {
  const start = signature.offset ?? 0
  return bytes.length >= start + signature.bytes.length && signature.bytes.every((expected, index) => expected === null || bytes[start + index] === expected)
}

/** The `ftyp` box's major brand, at byte 8 after the box size and `ftyp`: the four characters that name the format. */
const isoBrand = (bytes: Uint8Array): string | undefined =>
  bytes.length < 12 || ![0x66, 0x74, 0x79, 0x70].every((byte, index) => bytes[4 + index] === byte)
    ? undefined
    : Array.from(bytes.subarray(8, 12), byte => String.fromCharCode(byte)).join('')

/**
 * ISO base media file format brands that hold a still image or an image sequence: an AVIF or a HEIC opens with the same
 * `ftyp` box as a movie, so the brand alone tells them apart.
 */
const imageBrands: ReadonlyMap<string, string> = new Map([
  ['avif', 'image/avif'],
  ['avis', 'image/avif'],
  ['heic', 'image/heic'],
  ['heix', 'image/heic'],
  ['heim', 'image/heic'],
  ['heis', 'image/heic'],
  ['hevc', 'image/heic-sequence'],
  ['hevx', 'image/heic-sequence'],
  ['mif1', 'image/heif'],
  ['msf1', 'image/heif'],
])

/** An ISO box is `image/avif` and friends when its brand names an image, `video/mp4` for every other brand. */
const isoTypeOf = (bytes: Uint8Array): string | undefined => {
  const brand = isoBrand(bytes)
  return brand === undefined ? undefined : (imageBrands.get(brand.toLowerCase()) ?? 'video/mp4')
}

const ebmlMagic: ReadonlyArray<number> = [0x1a, 0x45, 0xdf, 0xa3]
/** The `DocType` element id, a four-byte value size, then `webm`: Matroska carries the same magic under another name. */
const webmDocType: ReadonlyArray<number> = [0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]
/** A real EBML header is far shorter than this, so the search stays bounded instead of scanning a whole video. */
const ebmlWindow = 64

/** EBML magic plus a `DocType` of `webm`: the two bytes a Matroska file keeps apart from WebM. */
const isWebm = (bytes: Uint8Array) => {
  if (!matches(bytes, { mediaType: 'video/webm', bytes: ebmlMagic })) return false
  const window = Math.min(bytes.length, ebmlWindow)
  for (let start = ebmlMagic.length; start + webmDocType.length <= window; start++)
    if (webmDocType.every((expected, index) => bytes[start + index] === expected)) return true
  return false
}

const fatalUtf8 = new TextDecoder('utf-8', { fatal: true })

/** Valid UTF-8 with no NUL in the first 8 KiB: treated as text. */
const looksLikeText = (bytes: Uint8Array) => {
  const head = bytes.subarray(0, 8192)
  if (head.includes(0)) return false
  try {
    // A multi-byte sequence cut at the 8 KiB boundary is not an error.
    fatalUtf8.decode(head.length === bytes.length ? head : head.subarray(0, Math.max(0, head.length - 4)))
    return true
  } catch {
    return false
  }
}

const extensionOf = (name: string | undefined) => {
  if (name === undefined) return undefined
  const dot = name.lastIndexOf('.')
  return dot < 0 ? undefined : name.slice(dot + 1).toLowerCase()
}

/**
 * The media type of stored bytes. A known binary signature wins over anything declared, so a `.png` that is really an
 * executable is not sent to a model as an image; then the declared type; then the name's extension; then text vs
 * `application/octet-stream`. A declared image, video or PDF type whose signature is absent is not trusted.
 */
export const sniffMediaType = (options: { readonly bytes: Uint8Array; readonly declared?: string | undefined; readonly name?: string | undefined }): string => {
  if (isWebm(options.bytes)) return 'video/webm'
  const iso = isoTypeOf(options.bytes)
  if (iso !== undefined) return iso
  const signature = signatures.find(candidate => matches(options.bytes, candidate))
  if (signature) return signature.mediaType
  const text = looksLikeText(options.bytes)
  const trusted = (mediaType: string | undefined) =>
    mediaType !== undefined &&
    !(mediaType.startsWith('image/') && mediaType !== 'image/svg+xml') &&
    !mediaType.startsWith('video/') &&
    mediaType !== 'application/pdf'
      ? mediaType
      : undefined
  const declared = trusted(options.declared?.toLowerCase())
  if (declared !== undefined) return declared
  const fromName = trusted(byExtension.get(extensionOf(options.name) ?? ''))
  if (fromName !== undefined && (text || !fromName.startsWith('text/'))) return fromName
  return text ? 'text/plain' : 'application/octet-stream'
}

/** True for types whose bytes are UTF-8 text a model can read inline. */
export const isTextual = (mediaType: string): boolean =>
  mediaType.startsWith('text/') ||
  ['application/json', 'application/yaml', 'application/toml', 'application/xml', 'image/svg+xml', 'application/javascript'].includes(mediaType)
