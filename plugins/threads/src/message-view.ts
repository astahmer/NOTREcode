import type { Message, MessagePart, messagesList } from './contracts.ts'
import { quotePartKind } from './quotes.ts'

/** How much of a tool call's input or result the text view keeps. */
const toolBytes = 240

/**
 * How much of one string a tool payload body keeps on a page: what an opened row draws before the person opens it, and
 * what the page answer can afford. A file read of a long module or a command's stdout is one such string; everything
 * else the timeline reads (a picture's reference, a path, an exit code) is far under it and stays.
 */
const pageBodyBytes = 2_000

const encoder = new TextEncoder()
const decoder = new TextDecoder()

/** Cut on a code-point boundary: a character the byte cut split in half decodes to U+FFFD, which is dropped. */
const clip = (text: string) => {
  const bytes = encoder.encode(text)
  if (bytes.length <= toolBytes) return text
  return `${decoder.decode(bytes.subarray(0, toolBytes - 3)).replace(/\uFFFD$/u, '')}…`
}

/** The first `limit` bytes of `text`, on a code-point boundary, and the bytes that left out; undefined when it fits. */
const cutBytes = (text: string, limit: number) => {
  const bytes = encoder.encode(text)
  if (bytes.length <= limit) return undefined
  return { text: `${decoder.decode(bytes.subarray(0, limit - 1)).replace(/\uFFFD$/u, '')}…`, dropped: bytes.length - limit }
}

type ToolJson = Extract<Message['parts'][number], { readonly _tag: 'ToolCall' }>['input']

/** A payload as a compact view answers it, with the bytes it left out (`0` when it is whole). */
type CutPayload = {
  readonly value: ToolJson
  readonly dropped: number
}

const cutValue = (value: ToolJson): CutPayload => {
  if (typeof value === 'string') {
    const cut = value.startsWith('data:') ? undefined : cutBytes(value, pageBodyBytes)
    return cut === undefined ? { value, dropped: 0 } : { value: cut.text, dropped: cut.dropped }
  }
  if (Array.isArray(value)) {
    const clipped = value.map(cutValue)
    return { value: clipped.map(each => each.value), dropped: clipped.reduce((total, each) => total + each.dropped, 0) }
  }
  if (typeof value !== 'object' || value === null) return { value, dropped: 0 }
  let dropped = 0
  const cutEntries = Object.entries(value).map(([key, each]) => {
    const clipped = cutValue(each)
    dropped += clipped.dropped
    return [key, clipped.value] as const
  })

  return { value: Object.fromEntries(cutEntries), dropped }
}

/**
 * A tool part whose payload body a page keeps only up to `pageBodyBytes`, and which says how much it left out. The key
 * is written by this view alone: no stored part and no other view ever carries it.
 */
const pagePart = (part: MessagePart): MessagePart => {
  if (part._tag === 'ToolCall') {
    const clipped = cutValue(part.input)
    return clipped.dropped === 0 ? part : { ...part, input: clipped.value, dropped: clipped.dropped }
  }
  if (part._tag === 'ToolResult') {
    const clipped = cutValue(part.output)
    return clipped.dropped === 0 ? part : { ...part, output: clipped.value, dropped: clipped.dropped }
  }
  return part
}

const flat = (value: ToolJson) => clip(typeof value === 'string' ? value : JSON.stringify(value))

/**
 * A message as a reader catching up on the thread needs it: its text, quotes and attachments whole, a tool call's input
 * and a result clipped to one line, and the other extensions (reasoning, step stamps, markers) left out. A page of 500
 * messages of an agent's work weighed 1.3 MB in full, too much for an agent reading back what it did; a message left with
 * no part is left out.
 */
const text = (message: Message): Message | null => {
  const parts = message.parts.flatMap((part): Message['parts'] => {
    if (part._tag === 'ToolCall') return [{ ...part, input: flat(part.input) }]
    if (part._tag === 'ToolResult') return [{ ...part, output: flat(part.output) }]
    if (part._tag === 'Extension') return part.kind === quotePartKind ? [part] : []
    return [part]
  })
  return parts.length === 0 ? null : { ...message, parts }
}

/** One page of `messages.list`: the messages it carries and the cursor the next one starts at. */
type MessagePage = typeof messagesList.output.Type

/**
 * A message as the timeline draws it: every part whole but a tool payload body over `pageBodyBytes`, cut and counted
 * (`dropped`). A thread's newest page held eight 24 kB tool results, so the page answer was 232.6 kB; a tab draws a row's
 * body only when the person opens it, and reads that one message again for the whole body then.
 */
const page = (message: Message): Message => ({ ...message, parts: message.parts.map(pagePart) })

/**
 * A message as a reader that only asks "did the thread change, and how" needs it: who wrote it, when, and the kinds of
 * its extension parts. No text, no tool payload and no extension data: the timeline beside it already carries those.
 */
const outline = (message: Message): Message => ({
  ...message,
  parts: message.parts.flatMap((part): Message['parts'] => (part._tag === 'Extension' ? [{ ...part, data: null }] : [])),
})

/** Characters a drawn line holds at a desktop's reading width; a phone wraps earlier, so a page fills more of it. */
const lineWidth = 110

/** Lines a person's message draws before it folds behind "Show all". */
const foldedLines = 12

/** The lines a message's own words draw, its author's line included; 0 when it has none, such as a tool call. */
const drawnLines = (message: Message): number => {
  let lines = 0
  for (const part of message.parts)
    if (part._tag === 'Text' && part.text.trim() !== '') for (const line of part.text.split('\n')) lines += 1 + Math.floor(line.length / lineWidth)
  if (lines === 0) return 0
  return 1 + (message.author.kind === 'human' ? Math.min(lines, foldedLines) : lines)
}

/** How many of `messages`, nearest first, one side of a jump keeps: until `lines` are drawn or `bytes` are used. */
const filled = (messages: ReadonlyArray<Message>, bound: { readonly lines: number; readonly bytes: number }): number => {
  let lines = 0
  let bytes = 0
  let folding = false
  for (const [index, message] of messages.entries()) {
    if (lines >= bound.lines) return index
    if (bound.bytes !== Number.POSITIVE_INFINITY) bytes += encoder.encode(JSON.stringify(message)).length
    if (index > 0 && bytes > bound.bytes) return index
    const drawn = drawnLines(message)
    // Tool calls in a row are one row of the timeline, however many there are.
    lines += drawn > 0 ? drawn : folding ? 0 : 1
    folding = drawn === 0
  }
  return messages.length
}

/** How much of one text the short view keeps, in characters: past the 200 a line shows, so a redaction still sees whole keys. */
export const briefText = 2_000
/** The blank space the short view drops before a text: the four characters the statement gives `ltrim`. */
const leadingBlank = /^[ \t\r\n]+/u

/** The first `briefText` characters, counted as SQLite's `substr` counts them: a character is never cut in half. */
const briefCut = (value: string) =>
  Array.from(value.replace(leadingBlank, '').slice(0, 2 * briefText))
    .slice(0, briefText)
    .join('')

const briefData = (data: ToolJson): ToolJson =>
  typeof data === 'object' && data !== null && 'runId' in data && typeof data.runId === 'string' ? { runId: data.runId } : null

/**
 * A message as a reader that counts what happened needs it: who wrote it and when, the start of each text, which tools
 * were called without what they were given, and the run that stamped it. Results and attachments are left out. SQLite
 * cuts its rows the same way before they leave the statement (`briefParts` in `store.ts`), so this finds nothing left to
 * cut there; it is for the implementations that answer whole messages (a paired server's, a shared thread's).
 */
const brief = (message: Message): Message => ({
  ...message,
  parts: message.parts.flatMap((part): Message['parts'] => {
    if (part._tag === 'Text') return [{ ...part, text: briefCut(part.text) }]
    if (part._tag === 'ToolCall') return [{ _tag: 'ToolCall', callId: part.callId, tool: part.tool, input: null }]
    if (part._tag === 'Extension') return [{ ...part, data: briefData(part.data) }]
    return []
  }),
})

export class MessageViews {
  static readonly text = text
  static readonly brief = brief
  /** The views `messages.list` answers, by the name a caller gives; a view answers null for a message it leaves out. */
  static readonly byName = { full: (message: Message): Message | null => message, text, page, brief }

  /**
   * `page` cut to `maxBytes`: it always keeps one message, and the last one kept is where the reader continues, so a
   * thread read in bounded pages holds nothing twice and skips nothing.
   */
  static readonly bounded = (page: MessagePage, maxBytes: number): MessagePage => {
    let used = 0
    let kept = 0
    for (const message of page.messages) {
      const bytes = encoder.encode(JSON.stringify(message)).length
      if (kept > 0 && used + bytes > maxBytes) break
      used += bytes
      kept += 1
    }
    if (kept === page.messages.length) return page
    const messages = page.messages.slice(0, kept)
    return { ...page, messages, next: messages.at(-1)?.seq ?? page.next }
  }

  /**
   * The page around one message, cut from both ends to what a reader who jumps there needs: enough on each side to fill
   * the screen and some more, never the message itself. An agent's work folds into few rows, so a fixed number of
   * messages was one time a tenth of a screen and another time ten of them.
   */
  static readonly around = (
    page: MessagePage,
    {
      around,
      lines = Number.POSITIVE_INFINITY,
      maxBytes = Number.POSITIVE_INFINITY,
    }: { readonly around: string; readonly lines?: number; readonly maxBytes?: number },
  ): MessagePage => {
    const at = page.messages.findIndex(message => message.id === around)
    if (at === -1 || (lines === Number.POSITIVE_INFINITY && maxBytes === Number.POSITIVE_INFINITY)) return page
    const bound = { lines, bytes: maxBytes / 2 }
    const before = page.messages.slice(0, at).toReversed()
    // Nearest first, so the message before a heavy one is kept; the first of a side may be over the bound by itself.
    const from = at - filled(before, bound)
    const until = at + filled(page.messages.slice(at), bound)
    const messages = page.messages.slice(from, until)
    return { ...page, messages, next: until === page.messages.length ? page.next : (messages.at(-1)?.seq ?? page.next) }
  }
  static readonly page = page
  static readonly outline = outline
}
