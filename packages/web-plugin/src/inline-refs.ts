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
/** `<https://…>`, CommonMark's autolink: the address without its brackets. */
const autolinkToken = /^<(https?:\/\/[^\s<>]+)>$/
const inlineToken = new RegExp(
  String.raw`(\x60[^\x60\n]+\x60|\*\*[^*\n]+\*\*|(?<![*\w])\*(?![\s*])[^*\n]+?(?<![\s*])\*(?![*\w])|(?<![_\w])_(?![\s_])[^_\n]+?(?<![\s_])_(?![_\w])|<https?:\/\/[^\s<>]+>|!?\[[^\]\n]*\]\(${target.replace('(<', '(?:<')}\))`,
)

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
/** A shell wildcard or brace: what makes a token a pattern to expand, never a file to read. */
const globPart = /[*?[\]{}]/u

/**
 * An http(s) address as prose, a log or JSON writes one, ending where GitHub ends it: before the sentence's punctuation
 * and an unmatched `)`, while `…/Foo_(bar)` keeps its own. A backslash ends it too: `\\n` follows an address in JSON.
 */
const urlPattern = String.raw`(?<![\w/])https?:\/\/(?:[^\s<>()\x60"'\\]|\([^\s<>()\x60"'\\]*\))*(?:[^\s<>()\x60"'\\.,:;!?*_~|\]}”’»…]|\([^\s<>()\x60"'\\]*\))`
const bareUrl = new RegExp(`(${urlPattern})`)
const wholeUrl = new RegExp(`^${urlPattern}$`)

/**
 * The refs a plain run of text holds, as one capturing group so `split` keeps them: an http(s) address (an image's or
 * a page's), an artifact uri, an image path, then a token. A path or token never starts inside a word, a path or a URL
 * (the look-behind), so `src/a.ts:12` stays text, and a token's value is never an address (`url:https://…`).
 */
const bareRef = new RegExp(
  String.raw`(${urlPattern}|(?<![\w/.:@-])artifact:(?:sha256:[0-9a-f]{8,64}\b|[\w-]{8,})|(?<![\w/.:@~-])(?:~|\.{1,2})?\/?(?:[\w@.-]+\/)*[\w@-][\w@.-]*\.(?:png|jpe?g|webp|gif)\b|(?<![\w/.:@-])[a-z][a-z0-9-]*:(?!https?:\/\/)[A-Za-z0-9](?:[\w.@/+-]*[\w@])?)`,
)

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
  // A shell glob or brace names candidates, not a file: only an expansion against the workspace may turn it into images.
  if (globPart.test(uri)) return null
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

/** `embedOf`, where an http(s) target with no known extension is a picture too: how a forge writes an attached one. */
const remoteEmbedOf = (alt: string, target: string): Embed | null => {
  const known = embedOf(alt, target)
  if (known !== null) return known
  const uri = targetOf(target)
  return uri !== undefined && /^https?:\/\//iu.test(uri) && URL.canParse(uri) ? { kind: 'image', uri, name: nameOf(uri), alt } : null
}

/**
 * A local image pattern a message names (`*.png`, `shots/{a,b}.png`): a shell wildcard or brace ending in an image
 * extension, never a URL or an artifact uri. The media index expands these against the workspace; whatever cannot
 * expand drops them rather than drawing an unreadable card.
 */
const imagePatternOf = (candidate: string): string | null => {
  const uri = candidate.trim()
  if (uri === '' || /\s/u.test(uri) || !globPart.test(uri)) return null
  if (artifactUri.test(uri) || /^[a-z][a-z0-9+.-]*:/iu.test(uri)) return null
  return imageExtension.test(uri.replace(/[?#].*$/u, '')) ? uri : null
}

/** What one code span or bare match is: an image, a `<scheme>:<value>` token, or nothing (it stays text). */
const inlineRefOf = (text: string): InlineRef | null => {
  const image = imageRefOf(text)
  if (image !== null) return image
  const token = tokenRef.exec(text)
  return token === null ? null : { _tag: 'Token', scheme: token[1] ?? '', value: token[2] ?? '' }
}

/** Each candidate an inline ref could name, in order: a code span's text, an embed's or a link's target, a bare token. */
const forEachCandidate = (text: string, visit: (candidate: string) => void): void => {
  for (const piece of text.split(inlineToken)) {
    if (piece.length > 2 && piece.startsWith('`') && piece.endsWith('`')) visit(piece.slice(1, -1))
    else if (embedToken.test(piece)) visit(embedToken.exec(piece)?.[2] ?? '')
    else if (linkToken.test(piece)) visit(linkToken.exec(piece)?.[2] ?? '')
    // `split` puts the captured refs at the odd indexes.
    else piece.split(bareRef).forEach((part, index) => (index % 2 === 1 ? visit(part) : undefined))
  }
}

/**
 * Every image a message names, in the order it names them, once each: Markdown links, code spans and bare paths or
 * URLs. The thread view adds them to what the gallery walks.
 */
const imageRefsOf = (text: string): ReadonlyArray<{ readonly uri: string; readonly name: string }> => {
  const found = new Map<string, string>()
  forEachCandidate(text, candidate => {
    const ref = inlineRefOf(candidate)
    if (ref?._tag === 'Image' && !found.has(ref.uri)) found.set(ref.uri, ref.name)
  })
  return [...found].map(([uri, name]) => ({ uri, name }))
}

/** Every local image pattern a message names, in order, once each: what the media index expands against the workspace. */
const imagePatternsOf = (text: string): ReadonlyArray<string> => {
  const found = new Set<string>()
  forEachCandidate(text, candidate => {
    const pattern = imagePatternOf(candidate)
    if (pattern !== null) found.add(pattern)
  })
  return [...found]
}

/** Every `<scheme>:<value>` token a text names in its prose or code spans, in order, once each. */
const tokensOf = (text: string): ReadonlyArray<Extract<InlineRef, { _tag: 'Token' }>> => {
  const found = new Map<string, Extract<InlineRef, { _tag: 'Token' }>>()
  forEachCandidate(text, candidate => {
    const ref = inlineRefOf(candidate)
    if (ref?._tag === 'Token' && !found.has(`${ref.scheme}:${ref.value}`)) found.set(`${ref.scheme}:${ref.value}`, ref)
  })
  return [...found.values()]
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

/** A folder a text names: an absolute or `~/` path that ends in `/` (`They are in ~/shots/:`). */
const folderRef = /(?<![\w/.:@~-])((?:~\/|\/)(?:[\w@.-]+\/)+)(?![\w@.-])/gu

/** Where a text first names `named` on its own, not as the tail of a longer path (`2.png` inside `/a/12.png`). */
const standaloneAt = (text: string, named: string): number =>
  new RegExp(`(?<![\\w@./~-])${named.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}`, 'u').exec(text)?.index ?? text.indexOf(named)

/**
 * Each local file a text names as media, with where it is: a bare or relative name (`4-board.png`) sits under the last
 * folder the text named before it, the way a person reads "They are in ~/shots/:" followed by a list of names. That
 * folder is one written as such (ending in `/`), or, for a bare name only, the folder of an absolute or `~/` picture the
 * text shows or writes (`![](/tmp/shots/1.png)` then `2.png`); a relative path (`shots/b.png`) stays under the workspace. A name with no folder before it, and an absolute or `~/` path, is where it says.
 */
const placedMediaOf = (text: string): ReadonlyArray<{ readonly named: string; readonly path: string }> => {
  const media = localMediaOf(text)
  const absolute = (named: string) => named.startsWith('/') || named.startsWith('~/')
  const folders = [
    ...[...text.matchAll(folderRef)].map(match => ({ at: match.index, folder: match[1] ?? '', bareOnly: false })),
    ...media.filter(absolute).map(named => ({ at: text.indexOf(named), folder: named.slice(0, named.lastIndexOf('/') + 1), bareOnly: true })),
  ].toSorted((left, right) => left.at - right.at)
  return media.map(named => {
    if (absolute(named)) return { named, path: named }
    const at = standaloneAt(text, named)
    const bare = !named.includes('/')
    const folder = folders.findLast(each => each.at < at && (bare || !each.bareOnly))?.folder
    return { named, path: folder === undefined ? named : `${folder}${named.replace(/^\.\//u, '')}` }
  })
}

/**
 * A bare short id as agents write one (`67cd6304`): eight hex characters with a digit and a letter, standing alone. A page
 * asks what it names and draws its chip only once a read found it; any other stays text.
 */
const shortId = /((?<![\w/.:@#-])(?=[0-9a-f]{0,7}[a-f])(?=[0-9a-f]{0,7}[0-9])[0-9a-f]{8}(?![\w-]))/u
const wholeShortId = /^(?=[0-9a-f]{0,7}[a-f])(?=[0-9a-f]{0,7}[0-9])[0-9a-f]{8}$/u

/**
 * A bare prefixed id as a plugin mints one, standing alone: a short lower-case prefix, `_`, then eight or more hex
 * characters (`trg_ae18f58e`), or the prefix then five to eight digits (`ask00003`); or a plan line's block anchor, a caret
 * then eight lower-case letters or digits (`^nvcqa71p`). Offered as an `id` token without its caret; a plugin whose
 * `markdown.inline:id` item matches it draws it.
 */
const prefixedId = /((?<![\w/.:@#^-])(?:[a-z]{2,8}_[0-9a-f]{8,32}|[a-z]{2,8}[0-9]{5,8}|\^[0-9a-z]{8})(?![\w-]))/u

/** Every bare short id a text's prose names, in order, once each; code spans, links and refs are left out. */
const shortIdsOf = (text: string): ReadonlyArray<string> => {
  const found = new Set<string>()
  for (const piece of text.split(inlineToken)) {
    if (piece.startsWith('`') || embedToken.test(piece) || linkToken.test(piece)) continue
    piece.split(bareRef).forEach((part, index) => {
      if (index % 2 === 1) return
      part.split(shortId).forEach((id, at) => (at % 2 === 1 ? found.add(id) : undefined))
    })
  }
  return [...found]
}

/** The inline tokens and refs of a message, for the Markdown renderer and the thread view's gallery. */
export class InlineRefs {
  /** A whole Markdown link: its label and its target. */
  static readonly link = linkToken
  /** A whole `![alt](target)`: its alt text and its target. */
  static readonly embed = embedToken
  static readonly embedPiece = embedPiece
  static readonly embedOf = embedOf
  static readonly remoteEmbedOf = remoteEmbedOf
  static readonly embedsOf = embedsOf
  static readonly localMediaOf = localMediaOf
  static readonly placedMediaOf = placedMediaOf
  /** Splits a line into code spans, `**strong**` and links, kept by `split`. */
  static readonly inline = inlineToken
  static readonly bare = bareRef
  /** Splits plain text around each http(s) address, kept by `split`. */
  static readonly url = bareUrl
  /** A text that is one http(s) address and nothing else: what a code span must be to open. */
  static readonly wholeUrl = wholeUrl
  /** A whole `<https://…>`: its address. */
  static readonly autolink = autolinkToken
  static readonly imageOf = imageRefOf
  static readonly of = inlineRefOf
  static readonly imagesOf = imageRefsOf
  static readonly tokensOf = tokensOf
  /** Splits plain text around its bare short ids, kept by `split` at the odd indexes. */
  static readonly shortId = shortId
  /** Splits plain text around its bare prefixed ids (`trg_ae18f58e`, `^ask00003`), kept by `split` at the odd indexes. */
  static readonly prefixedId = prefixedId
  /** A split prefixed id as its plugin knows it: without the caret a plan line anchors it with. */
  static readonly prefixedValue = (id: string) => id.replace(/^\^/u, '')
  /** Whether a whole code span is a short id. */
  static readonly isShortId = (text: string) => wholeShortId.test(text)
  static readonly shortIdsOf = shortIdsOf
  /** The local image patterns a message names, for an expansion against the workspace (the media index). */
  static readonly imagePatternsOf = imagePatternsOf
}
