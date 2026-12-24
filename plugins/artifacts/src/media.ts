import { InlineRefs } from '@notrecode/web-plugin/inline-refs'
import { type Message, type Thread } from '@notrecode/threads/contracts'
import { Option, Schema } from 'effect'
import type { MediaItem, MediaKind, MediaSender } from './contracts.ts'

/**
 * The media index behind `artifacts.media`, as pure functions over the messages `messages.list` returned: what each
 * message carries (attachments), what its tools stored or delivered (an `artifacts.put` or `artifacts.deliver` result), and the images its text names (the
 * same reading the timeline's gallery does, `InlineRefs.imagesOf`). The plugin adds pixel sizes and read handles.
 */

const imageTypes: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
const cardTypes: ReadonlySet<string> = new Set(['text/html', 'text/vnd.mermaid'])

/** Names a capture tool or a screenshot test writes: `Screenshot …`, CleanShot, `pasted`, `-desktop`/`-phone`, `-1280`/`-390`. */
const captureName = /screen ?shot|cleanshot|capture|^pasted|^image\.png$|[-_](?:desktop|phone|mobile|\d{3,4}(?:x\d{3,4})?)(?:[-_.]|$)/iu

const extensionTypes: ReadonlyArray<readonly [RegExp, string]> = [
  [/\.png$/iu, 'image/png'],
  [/\.jpe?g$/iu, 'image/jpeg'],
  [/\.gif$/iu, 'image/gif'],
  [/\.webp$/iu, 'image/webp'],
]

const kindOf = (input: { readonly mediaType: string | null; readonly name: string }): MediaKind => {
  const mediaType = input.mediaType ?? extensionTypes.find(([pattern]) => pattern.test(input.name.replace(/[?#].*$/u, '')))?.[1] ?? null
  if (mediaType !== null && cardTypes.has(mediaType)) return 'card'
  if (mediaType === null || !imageTypes.has(mediaType)) return 'file'
  return captureName.test(input.name) ? 'screenshot' : 'image'
}

const isPicture = (kind: MediaKind) => kind === 'image' || kind === 'screenshot'

/** A person writes the turn's prompt; every other kind (agent, automation, bot…) answers inside it. */
const senderOf = (kind: string): MediaSender => (kind === 'human' ? 'person' : 'agent')

/** An `artifacts.put` result a tool row carries: an `artifact:` uri, a media type and, when it has one, a name. */
const StoredResult = Schema.Struct({
  uri: Schema.String.check(Schema.isPattern(/^artifact:sha256:[0-9a-f]{64}$/u)),
  mediaType: Schema.String,
  name: Schema.optionalKey(Schema.NullOr(Schema.String)),
})
/** An `artifacts.deliver` result: the files it handed over, each under its own name. */
const DeliveredResult = Schema.Struct({ files: Schema.Array(StoredResult) })
const FileResult = Schema.Union([StoredResult, DeliveredResult])
const decodeFiles = Schema.decodeUnknownOption(FileResult)

/** Every stored file one tool result names. */
const storedResults = (result: Option.Option<typeof FileResult.Type>): ReadonlyArray<typeof StoredResult.Type> =>
  Option.match(result, { onNone: () => [], onSome: found => ('files' in found ? found.files : [found]) })

/** One item before the plugin fills in its size and handle. */
export type MediaDraft = Omit<MediaItem, 'width' | 'height' | 'src'>

const beforeAfter = /(?:^|[-_ .])(before|after)(?:[-_ .]|$)/iu

const sideOf = (name: string): 'before' | 'after' | null => {
  const side = beforeAfter.exec(name)?.[1]?.toLowerCase()
  return side === 'before' || side === 'after' ? side : null
}

/**
 * The pair sides of one message's pictures: pictures named `…before…` and `…after…` say their own side when the message
 * holds both; otherwise exactly two pictures are a pair, in the order sent unless one's name says its side. One
 * picture is no pair.
 */
const pairsOf = (items: ReadonlyArray<MediaDraft>): ReadonlyArray<MediaDraft> => {
  const pictures = items.filter(item => isPicture(item.kind))
  const sides = new Set(pictures.map(item => sideOf(item.name)))
  const named = sides.has('before') && sides.has('after')
  return items.map(item => {
    if (!isPicture(item.kind)) return item
    if (named) return { ...item, pair: sideOf(item.name) }
    if (pictures.length !== 2) return item
    const [first, second] = pictures
    const firstSide = sideOf(first?.name ?? '') ?? (sideOf(second?.name ?? '') === 'before' ? 'after' : 'before')
    return { ...item, pair: item === first ? firstSide : firstSide === 'before' ? 'after' : 'before' }
  })
}

/** What one message carries or names, in the order it does, once per uri. */
const itemsOf = (input: {
  readonly thread: Thread
  readonly message: Message
  readonly turn: number
  /** Workspace matches for the image patterns the message names, by the pattern as written. */
  readonly expand?: ReadonlyMap<string, ReadonlyArray<string>> | undefined
}): ReadonlyArray<MediaDraft> => {
  const message = input.message
  const seen = new Set<string>()
  const drafts: Array<MediaDraft> = []
  const add = (entry: { readonly uri: string; readonly name: string; readonly mediaType: string | null; readonly source: MediaDraft['source'] }) => {
    if (seen.has(entry.uri)) return
    seen.add(entry.uri)
    drafts.push({
      id: `${message.id}:${drafts.length}`,
      thread: input.thread.id,
      threadTitle: input.thread.title,
      messageId: message.id,
      seq: message.seq,
      turn: input.turn,
      at: message.at,
      sender: { id: message.author.id, kind: message.author.kind },
      kind: kindOf({ mediaType: entry.mediaType, name: entry.name }),
      source: entry.source,
      uri: entry.uri,
      name: entry.name,
      mediaType: entry.mediaType,
      pair: null,
    })
  }
  // A path the message carries a copy of is that copy: listed once, as the attachment.
  const copied = new Set(message.parts.flatMap(part => (part._tag === 'AttachmentRef' && part.named !== undefined ? [part.named] : [])))
  for (const part of message.parts) {
    if (part._tag === 'AttachmentRef') add({ uri: part.uri, name: part.name ?? part.uri, mediaType: part.mediaType, source: 'attachment' })
    if (part._tag === 'ToolResult' && !part.isError)
      for (const stored of storedResults(decodeFiles(part.output)))
        add({ uri: stored.uri, mediaType: stored.mediaType, name: stored.name ?? stored.uri, source: 'stored' })
    if (part._tag === 'Text') {
      for (const image of InlineRefs.imagesOf(part.text).filter(each => !copied.has(each.uri)))
        add({ uri: image.uri, name: image.name, mediaType: null, source: 'named' })
      // A glob or brace names the files it matches, never itself: only what the workspace actually holds becomes an item.
      for (const pattern of InlineRefs.imagePatternsOf(part.text))
        for (const path of input.expand?.get(pattern) ?? []) {
          const image = InlineRefs.imageOf(path)
          if (image !== null) add({ uri: image.uri, name: image.name, mediaType: null, source: 'named' })
        }
    }
  }
  return pairsOf(drafts)
}

/** A message that names or carries media, with only those parts, and its turn: the person messages up to it. */
export interface MediaMessage {
  readonly message: Message
  readonly turn: number
}

const namesMedia = (part: Message['parts'][number]) =>
  part._tag === 'AttachmentRef' ||
  (part._tag === 'ToolResult' && !part.isError && storedResults(decodeFiles(part.output)).length > 0) ||
  (part._tag === 'Text' && (InlineRefs.imagesOf(part.text).length > 0 || InlineRefs.imagePatternsOf(part.text).length > 0))

/**
 * The media messages among `messages` (oldest first, as read), counting turns on from `turn`: what an index keeps of a
 * thread between reads, so the next read adds only what landed since.
 */
const mediaMessages = (input: { readonly messages: ReadonlyArray<Message>; readonly turn: number }) => {
  let turn = input.turn
  const kept = input.messages.flatMap((message): ReadonlyArray<MediaMessage> => {
    if (message.author.kind === 'human') turn += 1
    const parts = message.parts.filter(namesMedia)
    return parts.length === 0 ? [] : [{ message: { ...message, parts }, turn }]
  })
  return { kept, turn }
}

/** Every item of one thread's media messages. */
const threadMedia = (input: {
  readonly thread: Thread
  readonly messages: ReadonlyArray<MediaMessage>
  readonly expand?: ReadonlyMap<string, ReadonlyArray<string>> | undefined
}): ReadonlyArray<MediaDraft> =>
  input.messages.flatMap(entry => itemsOf({ thread: input.thread, message: entry.message, turn: entry.turn, expand: input.expand }))

/** Newest message first; inside one message, the order it carries them. */
const newestFirst = (items: ReadonlyArray<MediaDraft>): ReadonlyArray<MediaDraft> =>
  items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => right.item.at - left.item.at || right.item.seq - left.item.seq || left.index - right.index)
    .map(entry => entry.item)

const keep = (input: { readonly kinds?: ReadonlyArray<MediaKind>; readonly sender?: MediaSender }) => (item: MediaDraft) =>
  (input.kinds === undefined || input.kinds.length === 0 || input.kinds.includes(item.kind)) &&
  (input.sender === undefined || senderOf(item.sender.kind) === input.sender)

/** One page of the sorted list after `cursor` (the id of the last item of the previous page; `''` for the first). */
const pageOf = (input: { readonly items: ReadonlyArray<MediaDraft>; readonly cursor: string; readonly limit: number }) => {
  const start = input.cursor === '' ? 0 : input.items.findIndex(item => item.id === input.cursor) + 1
  const items = input.items.slice(start, start + input.limit)
  const last = items.at(-1)
  return { items, next: start + input.limit < input.items.length && last !== undefined ? last.id : null }
}

/** The media index as `artifacts.media` runs it: read a thread's items, sort, filter, page. */
export class MediaIndex {
  static readonly mediaMessages = mediaMessages
  static readonly threadMedia = threadMedia
  static readonly newestFirst = newestFirst
  static readonly keep = keep
  static readonly pageOf = pageOf
}
