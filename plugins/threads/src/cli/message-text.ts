import {
  Interrupts,
  cutOffLine,
  cutOffPartKind,
  interruptPartKind,
  type Message,
  type MessagePart,
  ModelChanges,
  modelChangePartKind,
  quotePartKind,
  Quotes,
  RemoteStalls,
  remoteStallPartKind,
} from '@notrecode/threads/contracts'
import { DraftCoauthorParts, draftCoauthorsKind } from '@notrecode/drafts/contracts'
import { type CallerShape, type CliFailure, failure, isoTime } from '@notrecode/cli-plugin'
import { Effect, Match, Result, Schema } from 'effect'

/**
 * Extension kinds the loop writes as metadata only (`agent.step` carries `{ runId, step, promptThrough }`): the web and
 * the TUI timelines read them and draw nothing, so a transcript line leaves them out too.
 */
const stampKinds = new Set(['agent.step'])

/** One part as a terminal line fragment: text verbatim, everything else as a bracketed marker (a stamp prints nothing). */
const partText = (part: MessagePart): string =>
  Match.valueTags(part, {
    Text: text => text.text,
    ToolCall: call => `[tool ${call.tool}]`,
    ToolResult: result => `[${result.isError ? 'tool error' : 'tool result'} ${result.callId}]`,
    AttachmentRef: attachment => `[attachment ${attachment.name ?? attachment.uri}]`,
    Extension: extension => {
      if (stampKinds.has(extension.kind)) return ''
      // An annotation: the quoted passage and what the person said about it.
      if (extension.kind === quotePartKind)
        return Quotes.of([extension])
          .map(quote => {
            const at = Quotes.location(quote)
            const what = at === null ? `“${quote.text}”` : at
            return quote.comment === '' ? `[quote ${what}]` : `[quote ${what}: ${quote.comment}]`
          })
          .join(' ')
      const interrupt = extension.kind === interruptPartKind ? Interrupts.decode(extension.data) : undefined
      // A transcript is read in the CLI: the surface it names for a stop is the terminal, never "you".
      if (interrupt !== undefined) return `[${Interrupts.describe(interrupt, { channel: 'cli' })}]`
      // A co-typed send (M41): who typed it with its author, as the timeline's "with Lee"; nothing when unreadable.
      if (extension.kind === draftCoauthorsKind) {
        const people = DraftCoauthorParts.of([extension]).map(person => person.id)
        return people.length === 0 ? '' : `[with ${people.join(', ')}]`
      }
      if (extension.kind === cutOffPartKind) return `[${cutOffLine}]`
      const stall = extension.kind === remoteStallPartKind ? RemoteStalls.decode(extension.data) : undefined
      if (stall !== undefined) return `[${RemoteStalls.describe(stall)}]`
      const change = extension.kind === modelChangePartKind ? ModelChanges.decode(extension.data) : undefined
      if (change === undefined) return `[${extension.kind}]`
      // The first answer's receipt reads after the answer (`body`), as the web and TUI timelines draw it under it.
      return ModelChanges.receipt(change) === undefined ? `[${ModelChanges.describe(change)}]` : ''
    },
  })

/** Display names by participant id, resolved once per page by `participants.resolve`. */
export type AuthorNames = ReadonlyMap<string, string>

/** The most ids one `participants.resolve` call takes (its own input cap); a page is split into calls of at most this. */
const resolveBatch = 200

/**
 * The label a participant id prints without a profile: `agent:default` names `default`, every other id names itself.
 * The web and TUI timelines strip the same prefix, so a name equal to this label never changes a line.
 */
const labelOf = (id: string): string => id.replace(/^agent:/, '')

/**
 * `agent:default`, `human:alice`: an id that already starts with its kind is not prefixed twice (dogfooding F20:
 * `agent:agent:default`). With a resolved name that differs from today's label the name comes first and the kind:id
 * stays in reach: `Ada (human:local)`.
 */
const authorOf = (message: Message, names?: AuthorNames): string => {
  const tagged = message.author.id.startsWith(`${message.author.kind}:`) ? message.author.id : `${message.author.kind}:${message.author.id}`
  const name = names?.get(message.author.id)
  return name === undefined || name === labelOf(message.author.id) ? tagged : `${name} (${tagged})`
}

/** The first answer's receipt a message carries, as its closing marker: which machine, account and model answered. */
const receiptOf = (message: Message): ReadonlyArray<string> => {
  const change = ModelChanges.changeOf(message)
  const receipt = change === undefined ? undefined : ModelChanges.receipt(change)
  return receipt === undefined ? [] : [`[${receipt}]`]
}

/** The text of one message with its non-text parts as markers: the row's content, before any width applies. */
const body = (message: Message): string => [...message.parts.map(partText), ...receiptOf(message)].filter(fragment => fragment !== '').join(' ')

/**
 * The layout width every row here is designed for. A terminal is often wider, but a phone client and a pasted
 * transcript are not: a row that fits 80 cells fits anywhere, and a seq or an author never gives way to it.
 */
const narrowColumns = 80

/**
 * A combining mark, a zero-width joiner or a variation selector takes no cell of its own. The code point ranges are
 * tested one by one: a character class mixing combining marks with ranges is a data-loss trap in a regex.
 */
const zeroWidth = (character: string): boolean => {
  const code = character.codePointAt(0) ?? 0
  return /\p{Mn}|\p{Me}/u.test(character) || (code >= 0x200b && code <= 0x200f) || (code >= 0xfe00 && code <= 0xfe0f)
}

/** East Asian wide and fullwidth forms, and the emoji blocks: two terminal cells for one character. */
const wide = (codePoint: number): boolean =>
  (codePoint >= 0x1100 && codePoint <= 0x115f) ||
  (codePoint >= 0x2e80 && codePoint <= 0x303e) ||
  (codePoint >= 0x3041 && codePoint <= 0x33ff) ||
  (codePoint >= 0x3400 && codePoint <= 0x4dbf) ||
  (codePoint >= 0x4e00 && codePoint <= 0x9fff) ||
  (codePoint >= 0xa000 && codePoint <= 0xa4cf) ||
  (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
  (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
  (codePoint >= 0xfe30 && codePoint <= 0xfe4f) ||
  (codePoint >= 0xff00 && codePoint <= 0xff60) ||
  (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
  (codePoint >= 0x1f300 && codePoint <= 0x1faff) ||
  (codePoint >= 0x20000 && codePoint <= 0x3fffd)

const sizeOf = (character: string): number => (zeroWidth(character) ? 0 : wide(character.codePointAt(0) ?? 0) ? 2 : 1)

/** How many terminal cells `text` occupies: a wide character two, a combining mark none. */
const cellWidth = (text: string): number => {
  let width = 0
  for (const character of text) width += sizeOf(character)
  return width
}

/**
 * `text` cut to `cells` terminal cells as one row: the `…` takes the last cell, the whitespace flattens, a cut lands on
 * a word boundary when one is close, and a surrogate pair or a combining mark is never split.
 */
const fitCells = (text: string, cells: number): string => {
  if (cells <= 0) return ''
  if (cellWidth(text) <= cells) return text
  const room = cells - 1
  let kept = ''
  let width = 0
  for (const character of text.replace(/\s+/gu, ' ').trim()) {
    const size = sizeOf(character)
    if (width + size > room) break
    kept += character
    width += size
  }
  const space = kept.lastIndexOf(' ')
  return `${(space > kept.length / 2 ? kept.slice(0, space) : kept).trimEnd()}…`
}

/**
 * `seq  kind:id  text`: the line `threads show`, `threads messages` and `threads tail` print per message. What a person
 * wrote is content, not a column, so it is printed whole and the terminal wraps it: only a title, which is prose about
 * the row, gives way to `narrowColumns`.
 */
const line = (message: Message, names?: AuthorNames): string => `${message.seq}\t${authorOf(message, names)}\t${body(message)}`

/** Like `line`, with the time first: a tail is read as it happens. */
const timedLine = (message: Message, names?: AuthorNames): string => `${isoTime(message.at)}\t${line(message, names)}`

/** What `participants.resolve` answers that a label needs; the operation's own Schema already validated the shapes. */
const ResolvedNames = Schema.Struct({
  profiles: Schema.Array(Schema.Struct({ participant: Schema.String, name: Schema.String })),
})

/** A resolve answer this CLI cannot read is reported, never dropped: the page then prints the labels it always printed. */
const decodeNames = (output: Schema.Json) =>
  Schema.decodeUnknownEffect(ResolvedNames)(output).pipe(
    Effect.mapError(() =>
      failure(
        'participants.resolve answered a shape the thread commands do not know',
        'Update the CLI or the participants plugin so their contracts match, then retry.',
      ),
    ),
  )

/**
 * The two answers that mean "the participants plugin is not installed here": an in-process kernel has no operation by
 * that id (`ResolutionError` kind `UnknownOperation`), and a server refuses an id it does not serve as unexposed (it
 * reports an unknown operation exactly like an unexposed one, so a caller cannot probe the registry). A `Caller` keeps
 * only the rendered failure, so the rendered wording is the trace it leaves. Any other failure is reported.
 */
const pluginOff = (failure: CliFailure): boolean =>
  (failure.code === 'not_found' && failure.message.startsWith('participants.resolve: UnknownOperation')) ||
  (failure.message.startsWith('participants.resolve was refused by transport') && failure.message.includes('is not exposed by this server'))

const uniqueIdsOf = (messages: ReadonlyArray<Message>): ReadonlyArray<string> => [...new Set(messages.map(message => message.author.id))]

const chunksOf = (ids: ReadonlyArray<string>): ReadonlyArray<ReadonlyArray<string>> => {
  const chunks: Array<ReadonlyArray<string>> = []
  for (let start = 0; start < ids.length; start += resolveBatch) chunks.push(ids.slice(start, start + resolveBatch))
  return chunks
}

/**
 * The display names of a page's authors, in calls of at most 200 ids. A kernel without the participants plugin answers
 * the empty map, so commands print exactly what they printed before the plugin existed; any other failure is reported.
 */
const authorNames = Effect.fn('author names')(function* (caller: CallerShape, messages: ReadonlyArray<Message>): Effect.fn.Return<AuthorNames, CliFailure> {
  const found = new Map<string, string>()
  const ids = uniqueIdsOf(messages)
  if (ids.length === 0) return found
  for (const batch of chunksOf(ids)) {
    const answer = yield* caller.invokeEncoded('participants.resolve', { ids: [...batch] }).pipe(Effect.result)
    if (Result.isFailure(answer)) {
      if (pluginOff(answer.failure)) return new Map()
      return yield* Effect.fail(answer.failure)
    }
    const resolved = yield* decodeNames(answer.success)
    for (const profile of resolved.profiles) found.set(profile.participant, profile.name)
  }

  return found
})

/** Message rendering shared by the thread commands. */
export const messageText = { authorNames, authorOf, cellWidth, fitCells, line, narrowColumns, partText, timedLine }
