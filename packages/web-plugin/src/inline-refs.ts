/**
 * What a message names inline, as data and with no framework or styles, so the thread view reads the images a message
 * names without loading the Markdown renderer: the inline Markdown tokens (code, strong, links), and the refs drawn
 * beside them (`markdown-view.ts`).
 */

/** A link's target: bare, or between `<…>` when it holds spaces (`[a](<shots/my shot.png>)`). */
const target = String.raw`(<[^<>\n]+>|[^()\s]+)(?:\s+"[^"]*")?`
const linkToken = new RegExp(String.raw`^\[([^\]\n]*)\]\(${target}\)$`)
/** `![alt](target)`: a picture or a video the text shows in place, not a link to one. */
const embedToken = new RegExp(String.raw`^!\[([^\]\n]*)\]\(${target}\)$`)
/** Splits plain text around each whole `![alt](target)`, kept by `split`: a person's message is drawn without Markdown. */
const embedPiece = new RegExp(String.raw`(!\[[^\]\n]*\]\(${target.replace('(<', '(?:<')}\))`)
const inlineToken = new RegExp(String.raw`(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|!?\[[^\]\n]*\]\(${target.replace('(<', '(?:<')}\))`)

const scheme = /^[a-z][a-z0-9+.-]*:/i

/**
 * What a message names inline beside its Markdown: a `<scheme>:<value>` token a plugin draws (`jj:kxqpmzvw`, the
 * timeline's `markdown.inline:<scheme>` slot), or an image — an `artifact:` uri, or a path or http(s) URL ending in an
 * image extension — whose preview and gallery the timeline owns.
 */
export type InlineRef =
  | { readonly _tag: 'Token'; readonly scheme: string; readonly value: string }
  | { readonly _tag: 'Image'; readonly uri: string; readonly name: string }

/** What `![alt](target)` shows in place: a picture, or a video the page plays with its controls. */
export interface Embed {
  readonly kind: 'image' | 'video'
  readonly uri: string
  readonly name: string
  readonly alt: string
}

const imageExtension = /\.(?:png|jpe?g|webp|gif)$/i
const videoExtension = /\.(?:mp4|webm|mov|m4v)$/i
/** `artifact:sha256:<hex>` as the store writes it, or any other id of eight or more word characters. */
const artifactUri = /^artifact:(?:sha256:[0-9a-f]{8,64}|[\w-]{8,})$/
const tokenRef = /^([a-z][a-z0-9-]*):([A-Za-z0-9](?:[\w.@/+-]*[\w@])?)$/

/**
 * The refs a plain run of text holds, as one capturing group so `split` keeps them: an image URL, an artifact uri, an
 * image path, then a token. A path or token never starts inside a word, a path or a URL (the look-behind), so
 * `src/a.ts:12` and the middle of `https://…` stay text.
 */
const bareRef =
  /((?<![\w/.:@-])https?:\/\/[^\s<>()`"']+\.(?:png|jpe?g|webp|gif)\b|(?<![\w/.:@-])artifact:(?:sha256:[0-9a-f]{8,64}\b|[\w-]{8,})|(?<![\w/.:@~-])(?:~|\.{1,2})?\/?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:png|jpe?g|webp|gif)\b|(?<![\w/.:@-])[a-z][a-z0-9-]*:[A-Za-z0-9](?:[\w.@/+-]*[\w@])?)/

/** The last segment of a path or URL, decoded: what a preview and the gallery name an image by. */
const nameOf = (uri: string): string => {
  const last =
    uri
      .replace(/[?#].*$/u, '')
      .split('/')
      .at(-1) ?? uri
  try {
    return decodeURIComponent(last)
  } catch {
    return last
  }
}

/**
 * A link target as the file or address it names: `<…>` unwrapped, and a `file://` URL as the absolute path it encodes
 * (`file:///tmp/a%20b.png` is `/tmp/a b.png`). `undefined` for a `file:` URL of another host or one that does not decode.
 */
const targetOf = (raw: string): string | undefined => {
  const trimmed = raw.trim()
  const unwrapped = trimmed.startsWith('<') && trimmed.endsWith('>') ? trimmed.slice(1, -1).trim() : trimmed
  if (!/^file:/iu.test(unwrapped)) return unwrapped
  const match = /^file:\/\/(?:localhost)?(\/[^?#]*)$/iu.exec(unwrapped)
  if (match === null) return undefined
  try {
    return decodeURIComponent(match[1] ?? '')
  } catch {
    return undefined
  }
}

/** A local path, an http(s) URL or an artifact a target names as media of `extension`'s kind, or null. */
const mediaRefOf = (raw: string, extension: RegExp, spaces: boolean): { readonly uri: string; readonly name: string } | null => {
  // A space is only ever written inside `<…>`; a `file://` URL encodes its own as `%20`.
  if (!spaces && /\s/u.test(raw.trim())) return null
  const uri = targetOf(raw)
  if (uri === undefined || uri === '') return null
  if (artifactUri.test(uri)) return { uri, name: uri }
  if (!extension.test(uri.replace(/[?#].*$/u, ''))) return null
  if (/^https?:\/\//iu.test(uri)) return { uri, name: nameOf(uri) }
  // Any other scheme (`data:`, `javascript:`) is never read.
  return scheme.test(uri) ? null : { uri, name: nameOf(uri) }
}

/** An image a link target or a code span names, or null. A link's `<…>` target may hold spaces; a code span's may not. */
const imageRefOf = (target: string): Extract<InlineRef, { _tag: 'Image' }> | null => {
  const trimmed = target.trim()
  const ref = mediaRefOf(trimmed, imageExtension, trimmed.startsWith('<'))
  return ref === null ? null : { _tag: 'Image', ...ref }
}

/** What `![alt](target)` shows: a picture, or a video when the target names one; null for anything else. */
const embedOf = (alt: string, target: string): Embed | null => {
  const spaces = target.trim().startsWith('<')
  const image = mediaRefOf(target, imageExtension, spaces)
  if (image !== null) return { kind: 'image', ...image, alt }
  const video = mediaRefOf(target, videoExtension, spaces)
  return video === null || video.uri.startsWith('artifact:') ? null : { kind: 'video', ...video, alt }
}

/** What one code span or bare match is: an image, a `<scheme>:<value>` token, or nothing (it stays text). */
const inlineRefOf = (text: string): InlineRef | null => {
  const image = imageRefOf(text)
  if (image !== null) return image
  const token = tokenRef.exec(text)
  return token === null ? null : { _tag: 'Token', scheme: token[1] ?? '', value: token[2] ?? '' }
}

/**
 * Every image a message names, in the order it names them, once each: Markdown links, code spans and bare paths or
 * URLs. The thread view adds them to what the gallery walks.
 */
const imageRefsOf = (text: string): ReadonlyArray<{ readonly uri: string; readonly name: string }> => {
  const found = new Map<string, string>()
  const add = (ref: InlineRef | null) => {
    if (ref?._tag === 'Image' && !found.has(ref.uri)) found.set(ref.uri, ref.name)
  }
  for (const piece of text.split(inlineToken)) {
    if (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`')) add(inlineRefOf(piece.slice(1, -1)))
    else if (embedToken.test(piece)) add(imageRefOf(embedToken.exec(piece)?.[2] ?? ''))
    else if (linkToken.test(piece)) add(imageRefOf(linkToken.exec(piece)?.[2] ?? ''))
    // `split` puts the captured refs at the odd indexes.
    else piece.split(bareRef).forEach((part, index) => add(index % 2 === 1 ? inlineRefOf(part) : null))
  }
  return [...found].map(([uri, name]) => ({ uri, name }))
}

/** Every `![alt](target)` a text shows in place, in order, once per uri: what the thread view reads before it draws. */
const embedsOf = (text: string): ReadonlyArray<Embed> => {
  const found = new Map<string, Embed>()
  for (const piece of text.split(inlineToken)) {
    const match = embedToken.exec(piece)
    const embed = match === null ? null : embedOf(match[1] ?? '', match[2] ?? '')
    if (embed !== null && !found.has(embed.uri)) found.set(embed.uri, embed)
  }
  return [...found.values()]
}

/**
 * The files on the machine a text names as media, as written (relative or absolute): every image it names, and every
 * video it shows or links to. http(s) addresses and `artifact:` uris are left out: they are no local file.
 */
const localMediaOf = (text: string): ReadonlyArray<string> => {
  const local = (uri: string) => !/^https?:\/\//iu.test(uri) && !uri.startsWith('artifact:')
  const videos = text.split(inlineToken).flatMap(piece => {
    const match = embedToken.exec(piece) ?? linkToken.exec(piece)
    const video = match === null ? null : mediaRefOf(match[2] ?? '', videoExtension, (match[2] ?? '').trim().startsWith('<'))
    return video === null ? [] : [video.uri]
  })
  return [...new Set([...imageRefsOf(text).map(image => image.uri), ...videos].filter(local))]
}

/** The inline tokens and refs of a message, for the Markdown renderer and the thread view's gallery. */
export class InlineRefs {
  /** A whole Markdown link: its label and its target. */
  static readonly link = linkToken
  /** A whole `![alt](target)`: its alt text and its target. */
  static readonly embed = embedToken
  static readonly embedPiece = embedPiece
  static readonly embedOf = embedOf
  static readonly embedsOf = embedsOf
  static readonly localMediaOf = localMediaOf
  /** Splits a line into code spans, `**strong**` and links, kept by `split`. */
  static readonly inline = inlineToken
  static readonly bare = bareRef
  static readonly imageOf = imageRefOf
  static readonly of = inlineRefOf
  static readonly imagesOf = imageRefsOf
}
