import { Option, Schema } from 'effect'

/**
 * The message format copy writes beside the Markdown (`application/x-notrecode-message`): the fields a paste into our own
 * composer puts back, which Markdown alone loses -- the files, as the artifact references the message carries, and the
 * passages it quotes with their comments. Every other editor ignores it and reads the Markdown.
 */
export const copiedMessageMime = 'application/x-notrecode-message'

/**
 * The same format under the name Chromium keeps custom web data under (`web ` prefixes them): `copyRich` writes both
 * where the browser takes them, and a paste reads whichever arrived.
 */
export const copiedMessageWebMime = `web ${copiedMessageMime}`

/** A file a message carried: what it takes to put the same file back in the composer. */
export const CopiedFile = Schema.Struct({
  /** An `artifact:` uri (`artifact:sha256:<hex>`), or another uri the page can read. */
  uri: Schema.String,
  name: Schema.String,
  mediaType: Schema.String,
  size: Schema.Number,
  /** The `@ImageN` the message's words name this picture by, when it had one: the restored picture answers to it again. */
  imageRef: Schema.optionalKey(Schema.String),
})
export type CopiedFile = typeof CopiedFile.Type

/** A passage a message quoted, with the person's comment: what the annotations' drafts take again. */
export const CopiedQuote = Schema.Struct({
  text: Schema.String,
  comment: Schema.String,
  /** The message the passage was selected in; `''` when unknown. */
  messageId: Schema.String,
  /** The workspace file the passage is from; absent for a passage of the thread. */
  path: Schema.optionalKey(Schema.String),
  startLine: Schema.optionalKey(Schema.Number),
  endLine: Schema.optionalKey(Schema.Number),
  /** `old`: the lines are the base's, removed by the thread's change; absent for the file as it is. */
  side: Schema.optionalKey(Schema.Literal('old')),
})
export type CopiedQuote = typeof CopiedQuote.Type

/** A copied message, machine-readable: its own words (no quotes, no references), its files and its quoted passages. */
export const CopiedMessage = Schema.Struct({
  /** The format's version: a page reads the one it knows, and leaves another format to its text. */
  version: Schema.Literal(1),
  text: Schema.String,
  files: Schema.Array(CopiedFile),
  quotes: Schema.Array(CopiedQuote),
})
export type CopiedMessage = typeof CopiedMessage.Type

const CopiedMessageJson = Schema.fromJsonString(CopiedMessage)

/** The clipboard's bytes for a copied message. */
const encodeCopiedMessage = (message: CopiedMessage): string => Schema.encodeSync(CopiedMessageJson)(message)

/** What a paste holds, as the page reads it: a `DataTransfer` at a browser, a test's stand-in. */
interface PastedData {
  readonly getData: (type: string) => string
}

/** The copied message a paste carries, or `null` for a paste from another app, of another version, or none at all. */
const copiedMessageOf = (data: PastedData | null | undefined): CopiedMessage | null => {
  const raw = data?.getData(copiedMessageWebMime) || data?.getData(copiedMessageMime) || ''
  if (raw === '') return null
  return Option.getOrNull(Schema.decodeUnknownOption(CopiedMessageJson)(raw))
}

/**
 * The copied-message format: its clipboard bytes, and what a paste carries back. Apart from `clipboard.ts` because the
 * composer reads a paste with the first load, while what writes the clipboard loads with the views that copy.
 */
export class CopiedMessages {
  static readonly encode = encodeCopiedMessage
  static readonly of = copiedMessageOf
}
